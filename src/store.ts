import type pg from "pg";
import { dbFor } from "./db.js";
import { gitContext, projectSlug, type GitContext } from "./git.js";
import * as confer from "./confer.js";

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

/** Goal names become id prefixes: "DIP" -> DIP, "opening gap" -> OG. */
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

/** Goals are created as features are logged, never configured up front. */
async function ensureGoal(
	client: pg.PoolClient,
	name: string,
): Promise<{ id: number; prefix: string; created: boolean }> {
	const found = await client.query<{ id: number; prefix: string }>(
		"select id, prefix from goal where name = $1",
		[name],
	);
	if (found.rowCount) return { ...found.rows[0], created: false };

	let prefix = derivePrefix(name);
	// Prefixes are unique; disambiguate rather than fail.
	for (let n = 2; ; n++) {
		const clash = await client.query("select 1 from goal where prefix = $1", [prefix]);
		if (clash.rowCount === 0) break;
		prefix = `${derivePrefix(name).slice(0, 4)}${n}`;
	}

	const created = await client.query<{ id: number; prefix: string }>(
		"insert into goal (name, prefix) values ($1, $2) returning id, prefix",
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
	goal: string;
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
 * The counter lives in the goal row and is incremented inside the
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
		const goal = await ensureGoal(client, input.goal);

		const seqRow = await client.query<{ seq: number }>(
			"update goal set next_seq = next_seq + 1 where id = $1 returning next_seq - 1 as seq",
			[goal.id],
		);
		const seq = seqRow.rows[0].seq;
		const id = `${goal.prefix}-${seq}`;

		await client.query(
			`insert into feature (id, goal_id, seq, title, body, kind, priority)
			 values ($1,$2,$3,$4,$5,coalesce($6,'feature'),coalesce($7,100))`,
			[id, goal.id, seq, input.title, input.body ?? null, input.kind ?? null, input.priority ?? null],
		);

		await record(client, ctx, id, "proposed", input.actor ?? "unknown", {
			title: input.title,
			kind: input.kind ?? "feature",
			goal: input.goal,
		});

		await client.query("commit");
		return { id, goal: input.goal, categoryCreated: goal.created, recorded: true as const };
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
 * orphan every commit that names one. The goal counter is then advanced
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
			`insert into goal (name, prefix) values ($1, $2)
			 on conflict (name) do nothing`,
			[input.categoryName, input.prefix],
		);
		const cat = await client.query<{ id: number }>(
			"select id from goal where name = $1",
			[input.categoryName],
		);
		const categoryId = cat.rows[0].id;

		await client.query(
			`insert into feature (id, goal_id, seq, title, body, kind, status)
			 values ($1,$2,$3,$4,$5,coalesce($6,'feature'),$7)
			 on conflict (id) do update set
			   title = excluded.title, body = excluded.body, status = excluded.status`,
			[input.id, categoryId, input.seq, input.title, input.body ?? null, input.kind ?? null, input.status],
		);

		await client.query(
			"update goal set next_seq = greatest(next_seq, $2) where id = $1",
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
	filter: { status?: string; goal?: string; kind?: string; limit?: number },
) {
	const rows = await ctx.pool.query(
		`select f.id, c.name as goal, f.title, f.kind, f.status, f.priority,
		        f.updated_at
		   from feature f join goal c on c.id = f.goal_id
		  where ($1::text is null or f.status = $1)
		    and ($2::text is null or c.name = $2)
		    and ($3::text is null or f.kind = $3)
		  order by f.priority asc, f.id asc
		  limit coalesce($4, 200)`,
		[filter.status ?? null, filter.goal ?? null, filter.kind ?? null, filter.limit ?? null],
	);
	return rows.rows;
}

export async function update(
	ctx: Ctx,
	id: string,
	patch: { status?: string; title?: string; body?: string; priority?: number; acceptance?: string; note?: string; actor?: string },
) {
	const client = await ctx.pool.connect();
	try {
		await client.query("begin");
		const before = await client.query("select * from feature where id = $1", [id]);
		if (before.rowCount === 0) throw new Error(`No such feature: ${id}`);

		// Done is the claim that costs most to be wrong about, and it is the one
		// an unattended worker makes about its own work. The diff must have been
		// through a peer first, checked against the database rather than taken as
		// an argument here -- so the review is its own recorded act, not a
		// sentence a worker can add to the call that marks its work complete.
		if (patch.status === "done" && (await confer.conferralRequired(ctx))) {
			if (!(await confer.diffReviewed(ctx, id))) {
				throw new Error(
					`${id} cannot be marked done: its diff has not been through a peer. Put the actual ` +
						`diff to the peer, work through what it raises, incorporate what holds, and record ` +
						`that with confer_record(subject_kind:'diff', subject_id:'${id}'). Then mark it done.`,
				);
			}
		}

		await client.query(
			`update feature set
			   status   = coalesce($2, status),
			   title    = coalesce($3, title),
			   body     = coalesce($4, body),
			   priority = coalesce($5, priority),
			   acceptance = coalesce($6, acceptance),
			   updated_at = now()
			 where id = $1`,
			[id, patch.status ?? null, patch.title ?? null, patch.body ?? null, patch.priority ?? null, patch.acceptance ?? null],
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

/**
 * Gate kinds that stay the principal's however well the pair agrees.
 *
 * Two models concurring is not authorisation to spend someone's money, and it
 * is not consent to do something with no undo. Both are covered by standing
 * rules that a conferral does not get to override, so the classification is
 * made here rather than left to the judgement of the session raising the gate.
 */
const ALWAYS_HARD = ["spend", "irreversible"];

/**
 * Raises a gate, and decides whether the principal ever sees it.
 *
 * A soft gate is a fork two specialists can settle, so it must arrive having
 * been through them: raising one with no conferral is refused, because that is
 * exactly the habit -- escalate rather than think -- that made the queue
 * unreadable. If the loop converged, the gate is closed as 'settled' and the
 * principal is never interrupted. If it did not, the gate is promoted to hard
 * and carries both positions and the round count, so the question arrives with
 * the argument already had rather than cold.
 */
export async function raiseGate(
	ctx: Ctx,
	input: {
		kind: string;
		question: string;
		context?: string;
		costUsd?: number;
		actor?: string;
		goal?: string;
		blocks?: string[];
		options?: string;
		recommendation?: string;
		conferral?: confer.ConferralInput;
	},
) {
	const forcedHard = ALWAYS_HARD.includes(input.kind);
	const c = input.conferral;
	const required = await confer.conferralRequired(ctx);

	if (!forcedHard && required && !c) {
		throw new Error(
			`A '${input.kind}' gate is soft: work it through with the peer before raising it. Put ` +
				`the options and your recommendation to it, settle whatever context it says it lacked, ` +
				`and keep going while it is still converging. Record that exchange here as 'conferral'. ` +
				`If it converged, this closes without troubling the principal; if it stalemated or ` +
				`regressed, say so and it is promoted to them with both positions attached.`,
		);
	}

	const converged = c ? confer.settled(c.outcome) : false;
	const cls = forcedHard || !converged ? "hard" : "soft";
	const status = cls === "soft" ? "settled" : "pending";
	const promoted =
		forcedHard && c
			? `${input.kind} gates are always the principal's, regardless of agreement`
			: c && !converged
				? `conferral ended in ${c.outcome} after ${c.rounds} round(s)`
				: null;

	const client = await ctx.pool.connect();
	try {
		await client.query("begin");

		let conferralId: number | null = null;
		if (c) {
			// Recorded verbatim whatever the outcome -- an unsettled exchange is
			// the most useful thing the principal can be handed, so it must not be
			// filtered out by the validation that guards work product.
			conferralId = await confer.record(client, ctx, "gate", "pending", c);
		}

		const row = await client.query<{ id: string }>(
			`insert into gate (kind, question, context, cost_usd, raised_by, goal, blocks, options,
			                   recommendation, git_commit, cwd, class, status, conferral_id,
			                   promoted_reason, decided_at, decision_note)
			 values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) returning id`,
			[
				input.kind,
				input.question,
				input.context ?? null,
				input.costUsd ?? null,
				input.actor ?? "unknown",
				input.goal ?? null,
				input.blocks ?? null,
				input.options ?? null,
				input.recommendation ?? null,
				ctx.git.commit,
				ctx.git.root,
				cls,
				status,
				conferralId,
				promoted,
				status === "settled" ? new Date() : null,
				status === "settled" ? `settled by Claude and ${c?.peer ?? "peer"}: ${c?.resolution}` : null,
			],
		);

		if (conferralId !== null) {
			await client.query("update conferral set subject_id = $1 where id = $2", [
				String(row.rows[0].id),
				conferralId,
			]);
		}

		await client.query("commit");
		return {
			id: row.rows[0].id,
			class: cls,
			status,
			reaches_principal: status === "pending",
			promoted_reason: promoted,
			note:
				status === "settled"
					? "Settled by the pair. Recorded, reopenable with gate_reopen, and not put to the principal."
					: "This one is the principal's. It will appear in the next question round.",
		};
	} catch (error) {
		await client.query("rollback").catch(() => undefined);
		throw error;
	} finally {
		client.release();
	}
}

/**
 * Re-checks a pending gate against the tree as it is now, rather than as it was
 * when the gate was raised.
 *
 * A gate freezes a question at raised_at. Work lands afterwards, and nothing
 * re-reads the question against it -- so a gate asking whether to build a thing
 * goes on asking after the thing is built, and the options it offers describe a
 * repository that no longer exists. The principal is then asked to decide
 * something the codebase already decided, which teaches them that the queue is
 * noise and costs more than the gate ever saved.
 *
 * Two exits, and the difference matters:
 *
 * - 'moot'   -- the tree answers it. Closed as 'settled', never as
 *               approved/rejected: nobody decided it, so recording a decision
 *               would put words in the principal's mouth, and 'settled' is the
 *               status gate_reopen can pull back.
 * - 'repose' -- a decision is still needed but the premise moved. The question
 *               is rewritten, asked_count resets because the new question has
 *               never been asked, and prior_question keeps what it used to say.
 *
 * Both demand evidence naming a path or a commit. Without that requirement
 * "reconcile" becomes a way for an agent to make an inconvenient question
 * disappear, which is strictly worse than the staleness it fixes -- a stale
 * gate wastes a minute, a silently dismissed one loses the decision.
 */
export async function reconcileGate(
	ctx: Ctx,
	input: {
		id: number;
		verdict: "moot" | "repose";
		evidence: string;
		question?: string;
		context?: string;
		options?: string;
		recommendation?: string;
	},
) {
	const evidence = input.evidence?.trim() ?? "";
	// Mechanical, because "I checked" is exactly the claim that needs backing:
	// a path or a sha is something the next reader can go and look at.
	if (!/[A-Za-z0-9_.-]+\.[a-z]{1,4}|[0-9a-f]{7,40}|[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+/.test(evidence) || evidence.length < 30) {
		throw new Error(
			"Reconciling needs evidence that names what was read -- a file path, a directory, or a " +
				"commit sha -- not an assertion that a check happened. What you cite is what the next " +
				"person re-reads when they ask why this stopped being a question.",
		);
	}
	if (input.verdict === "repose" && !input.question?.trim()) {
		throw new Error("Reposing a gate needs the new question. Without it the old framing simply survives.");
	}

	const git = ctx.git;
	const stamp = git.commit ? `${evidence} (checked at ${git.commit}${git.dirty ? ", tree dirty" : ""})` : evidence;

	if (input.verdict === "moot") {
		const row = await ctx.pool.query(
			`update gate
			    set status = 'settled', decided_at = now(), reconciled_at = now(),
			        reconciled_evidence = $2,
			        decision_note = 'moot on reconcile: ' || $2
			  where id = $1 and status = 'pending'
			  returning id, kind, question, decision_note`,
			[input.id, stamp],
		);
		if (row.rowCount === 0) throw new Error(`Gate ${input.id} is not pending, so there is nothing to reconcile.`);
		return {
			...row.rows[0],
			now: "settled as moot -- not a decision the principal took. gate_reopen pulls it back if the tree is read wrong",
		};
	}

	const row = await ctx.pool.query(
		`update gate
		    set question = $2,
		        context = coalesce($3, context),
		        options = coalesce($4, options),
		        recommendation = coalesce($5, recommendation),
		        prior_question = question,
		        asked_count = 0,
		        reconciled_at = now(),
		        reconciled_evidence = $6
		  where id = $1 and status = 'pending'
		  returning id, kind, question, prior_question, asked_count`,
		[input.id, input.question, input.context ?? null, input.options ?? null, input.recommendation ?? null, stamp],
	);
	if (row.rowCount === 0) throw new Error(`Gate ${input.id} is not pending, so there is nothing to reconcile.`);
	return { ...row.rows[0], now: "re-posed against the current tree; it will be asked as if new" };
}

/**
 * Reopens a gate the pair settled.
 *
 * Auto-settling is only safe because it is reversible. Two models can be
 * confidently wrong together, and the principal finding that out later needs a
 * way to pull the decision back rather than an argument about why it was fine.
 */
export async function reopenGate(ctx: Ctx, id: number, note?: string) {
	const row = await ctx.pool.query(
		`update gate set status = 'pending', class = 'hard', decided_at = null,
		        promoted_reason = coalesce($2, 'reopened by the principal')
		  where id = $1 and status = 'settled'
		  returning id, kind, question, decision_note as was_settled_as`,
		[id, note ?? null],
	);
	if (row.rowCount === 0) throw new Error(`Gate ${id} was not settled by the pair, so there is nothing to reopen.`);
	return { ...row.rows[0], now: "pending — it will appear in the next question round" };
}

/**
 * The pending gates, shaped for one sitting rather than one interruption.
 *
 * Ordered oldest first and carrying age, because a gate that has been open for
 * days is blocking work that has been stalled for days -- and that is invisible
 * from the question alone. asked_count records how many times it has been put
 * to the principal without being answered: a question asked three times and
 * still open is usually badly posed, not merely awkward.
 */
export async function gateQueue(ctx: Ctx, goal?: string) {
	const rows = await ctx.pool.query(
		`select g.id, g.kind, g.question, g.context, g.options, g.recommendation,
		        g.cost_usd, g.goal, g.blocks, g.raised_by, g.raised_at, g.asked_count,
		        g.promoted_reason,
		        round(extract(epoch from (now() - g.raised_at))/3600.0, 1)::float8 as age_hours,
		        coalesce(array_length(g.blocks, 1), 0) as blocking,
		        c.peer, c.rounds, c.outcome as conferral_outcome,
		        c.claude_position, c.peer_position, c.lacked
		   from gate g
		   left join conferral c on c.id = g.conferral_id
		  where g.status = 'pending' and ($1::text is null or g.goal = $1)
		  order by g.raised_at asc`,
		[goal ?? null],
	);
	// What the pair closed since the principal last looked. Not asked, but shown:
	// decisions taken on their behalf must be visible, or 'settled' becomes
	// indistinguishable from 'never surfaced'.
	const settledRecently = await ctx.pool.query(
		`select g.id, g.kind, g.question, g.decision_note, g.decided_at, c.peer, c.rounds
		   from gate g left join conferral c on c.id = g.conferral_id
		  where g.status = 'settled' and ($1::text is null or g.goal = $1)
		    and g.decided_at > now() - interval '7 days'
		  order by g.decided_at desc`,
		[goal ?? null],
	);
	if (rows.rowCount) {
		await ctx.pool.query(
			"update gate set asked_count = asked_count + 1 where id = any($1)",
			[rows.rows.map((r) => r.id)],
		);
	}
	return {
		pending: rows.rowCount ?? 0,
		oldest_hours: rows.rows[0]?.age_hours ?? null,
		gates: rows.rows,
		settled_by_the_pair: settledRecently.rows,
		note:
			`${rows.rowCount ?? 0} needing you; ${settledRecently.rowCount ?? 0} settled by Claude and ` +
			`the peer in the last 7 days — shown, not asked. Pull any of them back with gate_reopen.`,
	};
}

/**
 * Answers several gates at once.
 *
 * Each decision is applied independently and reported: answering nine of eleven
 * is a normal and useful outcome, and failing the whole batch because one id was
 * wrong would throw away eight good answers.
 */
export async function decideGates(
	ctx: Ctx,
	answers: { id: number; decision: "approved" | "rejected"; note?: string }[],
) {
	const decided: unknown[] = [];
	const failed: { id: number; reason: string }[] = [];
	for (const a of answers) {
		try {
			decided.push(await decideGate(ctx, a.id, a.decision, a.note));
		} catch (error) {
			failed.push({ id: a.id, reason: error instanceof Error ? error.message : String(error) });
		}
	}
	const remaining = await ctx.pool.query("select count(*)::int n from gate where status = 'pending'");
	return { decided: decided.length, failed, still_pending: remaining.rows[0].n };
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
		// unmatched goal row itself, so an empty goal reports one item.
		`select c.name, count(f.id)::int as n,
		        count(f.id) filter (where f.status = 'done')::int as done
		   from goal c left join feature f on f.goal_id = c.id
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


export interface CheckpointItem {
	goal: string;
	title: string;
	body?: string;
	kind?: string;
	priority?: number;
	acceptance?: string;
}

/**
 * Records everything agreed in one design session, in one transaction.
 *
 * A design conversation produces features, risks, data sources and decisions
 * together, and they only make sense together. Recording them one call at a
 * time means a failure halfway leaves a half-captured design, and nothing
 * afterwards can tell which rows came from that sitting. The checkpoint id is
 * the grouping, so the batch is recoverable as a unit.
 *
 * Duplicates are reported rather than silently skipped or forced: the caller
 * agreed to these items, so being told "three of your fourteen already exist"
 * is information, not an error.
 */
export async function checkpoint(
	ctx: Ctx,
	items: CheckpointItem[],
	opts: { goal?: string; note?: string; actor?: string; conferral?: confer.ConferralInput } = {},
) {
	// One conferral for the sitting, not one per item. A design session is
	// argued as a whole -- whether the pieces fit, what it left out -- and that
	// argument does not decompose into an item-by-item review.
	const c = (await confer.conferralRequired(ctx))
		? await confer.validate(ctx, opts.conferral, "Recording a design checkpoint")
		: opts.conferral;

	const client = await ctx.pool.connect();
	const recorded: { id: string; title: string; kind: string }[] = [];
	const duplicates: { title: string; existing: string }[] = [];
	try {
		await client.query("begin");
		const cp = await client.query<{ id: string }>(
			"insert into checkpoint (goal, note, actor, git_commit) values ($1,$2,$3,$4) returning id",
			[opts.goal ?? null, opts.note ?? null, opts.actor ?? "unknown", ctx.git.commit],
		);
		const checkpointId = cp.rows[0].id;
		if (c) await confer.record(client, ctx, "checkpoint", String(checkpointId), c);

		for (const item of items) {
			const similar = await findSimilar(ctx, item.title);
			if (similar.length) {
				duplicates.push({ title: item.title, existing: similar[0].id });
				continue;
			}
			const g = await ensureGoal(client, item.goal);
			const seqRow = await client.query<{ seq: number }>(
				"update goal set next_seq = next_seq + 1 where id = $1 returning next_seq - 1 as seq",
				[g.id],
			);
			const seq = seqRow.rows[0].seq;
			const id = `${g.prefix}-${seq}`;
			await client.query(
				`insert into feature (id, goal_id, seq, title, body, kind, priority, acceptance, checkpoint_id)
				 values ($1,$2,$3,$4,$5,coalesce($6,'feature'),coalesce($7,100),$8,$9)`,
				[id, g.id, seq, item.title, item.body ?? null, item.kind ?? null, item.priority ?? null, item.acceptance ?? null, checkpointId],
			);
			await record(client, ctx, id, "checkpoint", opts.actor ?? "unknown", {
				checkpoint: checkpointId,
				kind: item.kind ?? "feature",
			});
			recorded.push({ id, title: item.title, kind: item.kind ?? "feature" });
		}
		await client.query("commit");
		return { checkpoint: checkpointId, recorded, duplicates, counts: { recorded: recorded.length, duplicates: duplicates.length } };
	} catch (error) {
		await client.query("rollback").catch(() => undefined);
		throw error;
	} finally {
		client.release();
	}
}
