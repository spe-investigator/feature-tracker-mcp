import type pg from "pg";
import { dbFor } from "./db.js";
import { gitContext, projectSlug, type GitContext } from "./git.js";

export interface Ctx {
	pool: pg.Pool;
	git: GitContext;
	slug: string;
	ozDir: string;
	port: number;
}

export async function contextFor(cwd: string): Promise<Ctx> {
	const git = await gitContext(cwd);
	const slug = projectSlug(git);
	// The tracker belongs to the project, so it is keyed on the project root --
	// every worktree of the same project shares one, which is what makes
	// cross-track collision detection possible at all.
	const db = await dbFor(git.root, slug);
	return { pool: db.pool, git, slug, ozDir: db.ozDir, port: db.port };
}

/** Category names become id prefixes: "DIP" -> DIP, "opening gap" -> OG. */
function derivePrefix(name: string): string {
	const cleaned = name.trim();
	if (/^[A-Za-z0-9]{1,6}$/.test(cleaned)) return cleaned.toUpperCase();
	const initials = cleaned
		.split(/[^A-Za-z0-9]+/)
		.filter(Boolean)
		.map((w) => w[0])
		.join("")
		.toUpperCase();
	return (initials || cleaned.replace(/[^A-Za-z0-9]/g, "")).slice(0, 6).toUpperCase();
}

/** Categories are created as features are logged, never configured up front. */
async function ensureCategory(
	client: pg.PoolClient,
	name: string,
): Promise<{ id: number; prefix: string; created: boolean }> {
	const found = await client.query<{ id: number; prefix: string }>(
		"select id, prefix from category where name = $1",
		[name],
	);
	if (found.rowCount) return { ...found.rows[0], created: false };

	let prefix = derivePrefix(name);
	// Prefixes are unique; disambiguate rather than fail.
	for (let n = 2; ; n++) {
		const clash = await client.query("select 1 from category where prefix = $1", [prefix]);
		if (clash.rowCount === 0) break;
		prefix = `${derivePrefix(name).slice(0, 4)}${n}`;
	}

	const created = await client.query<{ id: number; prefix: string }>(
		"insert into category (name, prefix) values ($1, $2) returning id, prefix",
		[name, prefix],
	);
	return { ...created.rows[0], created: true };
}

async function record(
	client: pg.PoolClient,
	ctx: Ctx,
	featureId: string | null,
	kind: string,
	actor: string,
	detail: unknown,
): Promise<void> {
	await client.query(
		`insert into feature_event (feature_id, kind, actor, detail, git_commit, git_branch, git_dirty, cwd)
		 values ($1,$2,$3,$4,$5,$6,$7,$8)`,
		[
			featureId,
			kind,
			actor,
			JSON.stringify(detail ?? {}),
			ctx.git.commit,
			ctx.git.branch,
			ctx.git.dirty,
			ctx.git.root,
		],
	);
}

export interface ProposeInput {
	category: string;
	title: string;
	body?: string;
	kind?: string;
	priority?: number;
	actor?: string;
	/** Record even if something similar is already tracked. */
	force?: boolean;
}

export interface DuplicateCandidate {
	id: string;
	title: string;
	status: string;
	similarity: number;
}

/**
 * Trigram search for anything already tracked that says the same thing.
 *
 * Sessions cannot see each other, so the same missing constraint gets noticed
 * independently more than once -- routinely, not rarely. Left unchecked the
 * backlog fills with near-duplicates and becomes the thing nobody reads, which
 * is the failure this tracker exists to prevent.
 *
 * The threshold is measured, not guessed. Real restatements of the same item
 * score 0.45 to 0.63; unrelated titles score below 0.10. An earlier guess of
 * 0.45 let a genuine duplicate through at 0.449, so the cut sits at 0.30 --
 * inside the empty band between the two populations, where it is insensitive
 * to exact wording.
 */
export async function findSimilar(
	ctx: Ctx,
	title: string,
	threshold = 0.3,
): Promise<DuplicateCandidate[]> {
	const rows = await ctx.pool.query<DuplicateCandidate>(
		`select id, title, status, round(similarity(title, $1)::numeric, 3)::float8 as similarity
		   from feature
		  where status <> 'dropped' and similarity(title, $1) > $2
		  order by similarity desc limit 5`,
		[title, threshold],
	);
	return rows.rows;
}

/**
 * Allocates an id and stores the feature in one transaction.
 *
 * The counter lives in the category row and is incremented inside the
 * transaction, so two sessions proposing at the same moment cannot both take
 * the same number -- the failure that produces duplicate migration numbers when
 * the next id is read from a file instead.
 */
export async function propose(ctx: Ctx, input: ProposeInput) {
	if (!input.force) {
		const similar = await findSimilar(ctx, input.title);
		if (similar.length) {
			// Refuse rather than insert. The caller decides: update the existing
			// item, or re-propose with force when it genuinely is distinct.
			return { duplicates: similar, recorded: false as const };
		}
	}

	const client = await ctx.pool.connect();
	try {
		await client.query("begin");
		const category = await ensureCategory(client, input.category);

		const seqRow = await client.query<{ seq: number }>(
			"update category set next_seq = next_seq + 1 where id = $1 returning next_seq - 1 as seq",
			[category.id],
		);
		const seq = seqRow.rows[0].seq;
		const id = `${category.prefix}-${seq}`;

		await client.query(
			`insert into feature (id, category_id, seq, title, body, kind, priority)
			 values ($1,$2,$3,$4,$5,coalesce($6,'feature'),coalesce($7,100))`,
			[id, category.id, seq, input.title, input.body ?? null, input.kind ?? null, input.priority ?? null],
		);

		await record(client, ctx, id, "proposed", input.actor ?? "unknown", {
			title: input.title,
			kind: input.kind ?? "feature",
			category: input.category,
		});

		await client.query("commit");
		return { id, category: input.category, categoryCreated: category.created, recorded: true as const };
	} catch (error) {
		await client.query("rollback").catch(() => undefined);
		throw error;
	} finally {
		client.release();
	}
}

/**
 * Inserts a feature under an id that already exists in the world.
 *
 * Ids like DIP-16 and GLG-1 are cited in commit messages and worktree names, so
 * importing an existing tracker must preserve them. Allocating fresh ones would
 * orphan every commit that names one. The category counter is then advanced
 * past the highest imported number, so ids handed out later cannot collide with
 * ids already in use.
 */
export async function importFeature(
	ctx: Ctx,
	input: {
		id: string;
		categoryName: string;
		prefix: string;
		seq: number;
		title: string;
		body?: string;
		kind?: string;
		status: string;
	},
) {
	const client = await ctx.pool.connect();
	try {
		await client.query("begin");
		await client.query(
			`insert into category (name, prefix) values ($1, $2)
			 on conflict (name) do nothing`,
			[input.categoryName, input.prefix],
		);
		const cat = await client.query<{ id: number }>(
			"select id from category where name = $1",
			[input.categoryName],
		);
		const categoryId = cat.rows[0].id;

		await client.query(
			`insert into feature (id, category_id, seq, title, body, kind, status)
			 values ($1,$2,$3,$4,$5,coalesce($6,'feature'),$7)
			 on conflict (id) do update set
			   title = excluded.title, body = excluded.body, status = excluded.status`,
			[input.id, categoryId, input.seq, input.title, input.body ?? null, input.kind ?? null, input.status],
		);

		await client.query(
			"update category set next_seq = greatest(next_seq, $2) where id = $1",
			[categoryId, input.seq + 1],
		);

		await record(client, ctx, input.id, "imported", "import", {
			source: "docs/feature_tracking.md",
		});
		await client.query("commit");
		return { id: input.id };
	} catch (error) {
		await client.query("rollback").catch(() => undefined);
		throw error;
	} finally {
		client.release();
	}
}

export async function list(
	ctx: Ctx,
	filter: { status?: string; category?: string; kind?: string; limit?: number },
) {
	const rows = await ctx.pool.query(
		`select f.id, c.name as category, f.title, f.kind, f.status, f.priority,
		        f.updated_at
		   from feature f join category c on c.id = f.category_id
		  where ($1::text is null or f.status = $1)
		    and ($2::text is null or c.name = $2)
		    and ($3::text is null or f.kind = $3)
		  order by f.priority asc, f.id asc
		  limit coalesce($4, 200)`,
		[filter.status ?? null, filter.category ?? null, filter.kind ?? null, filter.limit ?? null],
	);
	return rows.rows;
}

export async function update(
	ctx: Ctx,
	id: string,
	patch: { status?: string; title?: string; body?: string; priority?: number; note?: string; actor?: string },
) {
	const client = await ctx.pool.connect();
	try {
		await client.query("begin");
		const before = await client.query("select * from feature where id = $1", [id]);
		if (before.rowCount === 0) throw new Error(`No such feature: ${id}`);

		await client.query(
			`update feature set
			   status   = coalesce($2, status),
			   title    = coalesce($3, title),
			   body     = coalesce($4, body),
			   priority = coalesce($5, priority),
			   updated_at = now()
			 where id = $1`,
			[id, patch.status ?? null, patch.title ?? null, patch.body ?? null, patch.priority ?? null],
		);

		await record(client, ctx, id, patch.status ? "status_change" : "edited", patch.actor ?? "unknown", {
			from: before.rows[0].status,
			to: patch.status ?? before.rows[0].status,
			note: patch.note ?? null,
		});

		await client.query("commit");
		return { id, status: patch.status ?? before.rows[0].status };
	} catch (error) {
		await client.query("rollback").catch(() => undefined);
		throw error;
	} finally {
		client.release();
	}
}

export async function history(ctx: Ctx, id?: string, limit = 50) {
	const rows = await ctx.pool.query(
		`select feature_id, at, kind, actor, detail, git_commit, git_branch, git_dirty
		   from feature_event
		  where ($1::text is null or feature_id = $1)
		  order by at desc limit $2`,
		[id ?? null, limit],
	);
	return rows.rows;
}

export async function raiseGate(
	ctx: Ctx,
	input: { kind: string; question: string; context?: string; costUsd?: number; actor?: string },
) {
	const row = await ctx.pool.query<{ id: string }>(
		`insert into gate (kind, question, context, cost_usd, raised_by, git_commit, cwd)
		 values ($1,$2,$3,$4,$5,$6,$7) returning id`,
		[
			input.kind,
			input.question,
			input.context ?? null,
			input.costUsd ?? null,
			input.actor ?? "unknown",
			ctx.git.commit,
			ctx.git.root,
		],
	);
	return { id: row.rows[0].id };
}

export async function listGates(ctx: Ctx, status = "pending") {
	const rows = await ctx.pool.query(
		`select id, kind, question, context, cost_usd, status, raised_by, raised_at
		   from gate where ($1::text is null or status = $1) order by raised_at asc`,
		[status === "all" ? null : status],
	);
	return rows.rows;
}

export async function decideGate(ctx: Ctx, id: number, decision: "approved" | "rejected", note?: string) {
	const row = await ctx.pool.query(
		`update gate set status = $2, decided_at = now(), decision_note = $3
		  where id = $1 and status = 'pending' returning id, kind, question, status`,
		[id, decision, note ?? null],
	);
	if (row.rowCount === 0) throw new Error(`Gate ${id} is not pending (already decided, or no such gate).`);
	return row.rows[0];
}

export async function summary(ctx: Ctx) {
	const byStatus = await ctx.pool.query(
		"select status, count(*)::int as n from feature group by status",
	);
	const byCategory = await ctx.pool.query(
		// count(f.id), not count(*): over a LEFT JOIN the latter counts the
		// unmatched category row itself, so an empty category reports one item.
		`select c.name, count(f.id)::int as n,
		        count(f.id) filter (where f.status = 'done')::int as done
		   from category c left join feature f on f.category_id = c.id
		  group by c.name order by c.name`,
	);
	const gates = await ctx.pool.query(
		"select count(*)::int as n from gate where status = 'pending'",
	);
	const total = await ctx.pool.query("select count(*)::int as n from feature");
	const done = await ctx.pool.query("select count(*)::int as n from feature where status = 'done'");

	return {
		tracker: ctx.ozDir,
		tree: ctx.git.root,
		commit: ctx.git.commit?.slice(0, 8) ?? null,
		branch: ctx.git.branch,
		dirty: ctx.git.dirty,
		// Reported as two numbers, never a ratio: the denominator growing is
		// healthy, and a percentage would read that as regression.
		done: done.rows[0].n,
		tracked: total.rows[0].n,
		pending_gates: gates.rows[0].n,
		by_status: byStatus.rows,
		by_category: byCategory.rows,
	};
}
