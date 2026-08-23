import type { Ctx } from "./store.js";
import * as confer from "./confer.js";

/**
 * Operations the first tool set left to raw SQL.
 *
 * Every one of these was performed by hand against the database while setting
 * the tracker up -- dependencies linked, parity seeded, goals tidied. That
 * is the signal they belong in the tool surface: work done outside the tools is
 * work with no audit trail and no way for a session to repeat it.
 */

/**
 * Grouped by the primary key rather than by the selected columns: Postgres
 * recognises the functional dependency and lets every other `c.*` through, so
 * adding a column to the select list cannot break the group by again.
 */
export async function listGoals(ctx: Ctx) {
	const rows = await ctx.pool.query(
		`select c.name, c.prefix, c.priority, c.max_parallel, c.next_seq,
		        c.status, c.objective, c.done_means, c.refined_at,
		        count(f.id)::int as items,
		        count(f.id) filter (where f.status = 'done')::int as done,
		        count(f.id) filter (where f.status = 'in_progress')::int as in_progress
		   from goal c left join feature f on f.goal_id = c.id
		  group by c.id
		  order by c.priority asc, c.name asc`,
	);
	return rows.rows;
}

export async function setGoal(
	ctx: Ctx,
	name: string,
	patch: { priority?: number; maxParallel?: number },
) {
	const row = await ctx.pool.query(
		`update goal set
		   priority     = coalesce($2, priority),
		   max_parallel = coalesce($3, max_parallel)
		 where name = $1
		 returning name, prefix, priority, max_parallel`,
		[name, patch.priority ?? null, patch.maxParallel ?? null],
	);
	if (row.rowCount === 0) throw new Error(`No such goal: ${name}`);
	return row.rows[0];
}

/** Empty goals are clutter; ones with work must never be removed silently. */
export async function pruneGoals(ctx: Ctx, apply: boolean) {
	const empty = await ctx.pool.query<{ name: string }>(
		`select c.name from goal c
		  left join feature f on f.goal_id = c.id
		  where c.name <> 'Miscellaneous'
		  group by c.name having count(f.id) = 0`,
	);
	const names = empty.rows.map((r) => r.name);
	if (apply && names.length) {
		await ctx.pool.query("delete from goal where name = any($1)", [names]);
	}
	return { empty: names, removed: apply ? names.length : 0 };
}

export async function link(ctx: Ctx, featureId: string, dependsOnId: string, note?: string) {
	if (featureId === dependsOnId) throw new Error("A feature cannot depend on itself.");
	const exists = await ctx.pool.query("select id from feature where id = any($1)", [
		[featureId, dependsOnId],
	]);
	if (exists.rowCount !== 2) {
		throw new Error(`Both features must exist; found ${exists.rowCount} of 2.`);
	}
	await ctx.pool.query(
		`insert into feature_dependency (feature_id, depends_on_id, note)
		 values ($1,$2,$3) on conflict (feature_id, depends_on_id) do update set note = excluded.note`,
		[featureId, dependsOnId, note ?? null],
	);
	return { feature: featureId, dependsOn: dependsOnId };
}

export async function unlink(ctx: Ctx, featureId: string, dependsOnId: string) {
	const row = await ctx.pool.query(
		"delete from feature_dependency where feature_id = $1 and depends_on_id = $2 returning feature_id",
		[featureId, dependsOnId],
	);
	return { removed: row.rowCount ?? 0 };
}

/**
 * What is ready to work: not done, and nothing it depends on is outstanding.
 * Priority order is meaningless without this -- the top item by priority may be
 * blocked, and handing it to a worker wastes the worker.
 */
export async function ready(ctx: Ctx, goal?: string, limit = 20) {
	// Two reasons a feature is not workable, and they behave differently.
	// A dependency clears when the other feature is done, which a worker can go
	// and cause. A pending gate clears only when a human answers it, which the
	// worker cannot influence at all -- so it must skip and say so rather than
	// stall the whole goal waiting on one question.
	//
	// gate.blocks was written from the first commit and read by nothing until
	// now, which meant a feature whose blocking question was unanswered was
	// still handed out and coded straight past.
	const blockedByGate = `
		  and not exists (
		      select 1 from gate g
		       where g.status = 'pending' and f.id = any(g.blocks)
		  )`;

	const rows = await ctx.pool.query(
		`select f.id, c.name as goal, f.title, f.status, f.priority
		   from feature f
		   join goal c on c.id = f.goal_id
		  where f.status in ('proposed','agreed')
		    and ($1::text is null or c.name = $1)
		    and not exists (
		      select 1 from feature_dependency d
		        join feature p on p.id = d.depends_on_id
		       where d.feature_id = f.id and p.status <> 'done'
		    )${blockedByGate}
		  order by c.priority asc, f.priority asc, f.id asc
		  limit $2`,
		[goal ?? null, limit],
	);

	// Reported alongside, not hidden. A worker that silently works around a
	// blocked item looks identical to one that finished the goal, and the
	// principal cannot tell that four items are waiting on a question they
	// could answer in a minute.
	const gated = await ctx.pool.query(
		`select f.id, c.name as goal, f.title, g.id as gate, g.question,
		        round(extract(epoch from (now() - g.raised_at))/3600.0, 1)::float8 as gate_age_hours
		   from feature f
		   join goal c on c.id = f.goal_id
		   join gate g on g.status = 'pending' and f.id = any(g.blocks)
		  where f.status in ('proposed','agreed')
		    and ($1::text is null or c.name = $1)
		  order by g.raised_at asc, f.priority asc`,
		[goal ?? null],
	);

	return {
		ready: rows.rows,
		skipped_pending_a_gate: gated.rows,
		note: gated.rowCount
			? `${gated.rowCount} item(s) skipped: a gate is open on them and only the principal can clear it. ` +
				"Say so out loud and work the rest — then re-check with feature_ready once the gate is answered."
			: undefined,
	};
}

/**
 * Features a just-answered gate has released.
 *
 * Answering a gate changes a gate row and nothing else, so the work it was
 * holding stays invisible unless something looks. This is what a worker calls
 * on resuming: the gates decided since it last asked, and what each freed.
 */
export async function unblockedByGates(ctx: Ctx, sinceHours = 24) {
	const rows = await ctx.pool.query(
		`select g.id as gate, g.status, g.question, g.decision_note, g.decided_at,
		        f.id as feature, f.title, f.status as feature_status, c.name as goal
		   from gate g
		   join feature f on f.id = any(g.blocks)
		   join goal c on c.id = f.goal_id
		  where g.status in ('approved','rejected','settled')
		    and g.decided_at > now() - ($1 || ' hours')::interval
		    and f.status in ('proposed','agreed')
		    and not exists (
		      select 1 from gate g2 where g2.status = 'pending' and f.id = any(g2.blocks)
		    )
		  order by g.decided_at desc, f.priority asc`,
		[String(sinceHours)],
	);
	return {
		count: rows.rowCount,
		released: rows.rows,
		note: rows.rowCount
			? "These were blocked and are not any more. Read each gate's decision_note before starting — it is the answer the work was waiting on."
			: "No gates answered recently freed anything still open.",
	};
}

/** The mirror of ready(): what is blocked, and by what. */
export async function blocked(ctx: Ctx, goal?: string) {
	const rows = await ctx.pool.query(
		`select f.id, c.name as goal, f.title,
		        array_agg(d.depends_on_id order by d.depends_on_id) as waiting_on
		   from feature f
		   join goal c on c.id = f.goal_id
		   join feature_dependency d on d.feature_id = f.id
		   join feature p on p.id = d.depends_on_id and p.status <> 'done'
		  where f.status <> 'done'
		    and ($1::text is null or c.name = $1)
		  group by f.id, c.name, f.title
		  order by c.name, f.id`,
		[goal ?? null],
	);
	return rows.rows;
}

export async function setParity(
	ctx: Ctx,
	featureId: string,
	dimension: string,
	state: string,
	detail?: string,
	actor?: string,
) {
	const row = await ctx.pool.query(
		`insert into feature_parity (feature_id, dimension, state, detail, checked_at, checked_by)
		 values ($1,$2,$3,$4, now(), $5)
		 on conflict (feature_id, dimension) do update set
		   state = excluded.state, detail = excluded.detail,
		   checked_at = excluded.checked_at, checked_by = excluded.checked_by
		 returning feature_id, dimension, state`,
		[featureId, dimension, state, detail ?? null, actor ?? "unknown"],
	);
	return row.rows[0];
}

/** Where coverage is missing, by dimension — the cheap probe's target list. */
export async function parityGaps(ctx: Ctx, goal?: string) {
	const rows = await ctx.pool.query(
		`select p.dimension,
		        count(*) filter (where p.state = 'unknown')::int   as unknown,
		        count(*) filter (where p.state = 'missing')::int   as missing,
		        count(*) filter (where p.state = 'partial')::int   as partial,
		        count(*) filter (where p.state = 'satisfied')::int as satisfied
		   from feature_parity p
		   join feature f on f.id = p.feature_id
		   join goal c on c.id = f.goal_id
		   join parity_dimension d on d.name = p.dimension and d.active
		  where ($1::text is null or c.name = $1)
		  group by p.dimension, d.ord order by d.ord`,
		[goal ?? null],
	);
	return rows.rows;
}


/**
 * Records a goal's objective after a refinement session.
 *
 * `non_goals` earns its place: most goal drift is not someone pursuing the
 * wrong objective, it is someone pursuing a defensible neighbouring one. Naming
 * what is deliberately excluded is the only part of a goal statement that
 * reliably stops that, and it is the part people skip.
 *
 * `done_means` is what lets a goal be finished rather than merely worked on.
 */
export async function refineGoal(
	ctx: Ctx,
	name: string,
	patch: {
		objective?: string;
		rationale?: string;
		doneMeans?: string;
		nonGoals?: string;
		constraints?: string;
		status?: string;
		priority?: number;
		/** Where the objective was lifted from — file plus heading. */
		docRef?: string;
		actor?: string;
	},
) {
	const row = await ctx.pool.query(
		`update goal set
		   objective   = coalesce($2, objective),
		   rationale   = coalesce($3, rationale),
		   done_means  = coalesce($4, done_means),
		   non_goals   = coalesce($5, non_goals),
		   constraints = coalesce($6, constraints),
		   status      = coalesce($7, status),
		   priority    = coalesce($8, priority),
		   doc_ref     = coalesce($10, doc_ref),
		   refined_at  = now(),
		   refined_by  = $9,
		   refined_commit = $11
		 where name = $1
		 returning name, prefix, status, priority, objective, done_means, non_goals, doc_ref, refined_at, refined_commit`,
		[
			name,
			patch.objective ?? null,
			patch.rationale ?? null,
			patch.doneMeans ?? null,
			patch.nonGoals ?? null,
			patch.constraints ?? null,
			patch.status ?? null,
			patch.priority ?? null,
			patch.actor ?? "unknown",
			patch.docRef ?? null,
			ctx.git.commit,
		],
	);
	if (row.rowCount === 0) throw new Error(`No such goal: ${name}`);
	return row.rows[0];
}

/** Derives an id prefix the same way feature_propose does, so both agree. */
function prefixFor(name: string): string {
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

/**
 * Creates a goal that does not exist yet, so a definition session can name it
 * at the end rather than requiring an identifier before anyone knows what the
 * thing is. Returns whether it was created, because the two conversations
 * differ afterwards: a newly defined goal has no items to reconcile, while a
 * refined one does.
 */
export async function defineGoal(ctx: Ctx, name: string) {
	const existing = await ctx.pool.query("select name from goal where name = $1", [name]);
	if (existing.rowCount) return { name, created: false as const };

	let prefix = prefixFor(name);
	for (let n = 2; ; n++) {
		const clash = await ctx.pool.query("select 1 from goal where prefix = $1", [prefix]);
		if (clash.rowCount === 0) break;
		prefix = `${prefixFor(name).slice(0, 4)}${n}`;
	}
	await ctx.pool.query("insert into goal (name, prefix) values ($1,$2)", [name, prefix]);
	return { name, prefix, created: true as const };
}

/**
 * Items filed under a goal, for re-testing membership after its objective is
 * agreed. The 75 imported features inherited their goal from which markdown
 * heading they sat under -- a filing location, not a judgement that the item
 * serves the objective. Nothing tested that, because at import time goals had
 * no objective to test against.
 */
export async function goalMembership(ctx: Ctx, name: string) {
	const rows = await ctx.pool.query(
		`select f.id, f.title, f.kind, f.status
		   from feature f join goal g on g.id = f.goal_id
		  where g.name = $1 and f.status <> 'dropped'
		  order by f.id`,
		[name],
	);
	return rows.rows;
}

/** Moves a feature to another goal. The id never changes, so citations survive. */
export async function reassign(ctx: Ctx, featureId: string, toGoal: string, note?: string, actor?: string) {
	const g = await ctx.pool.query<{ id: number }>("select id from goal where name = $1", [toGoal]);
	if (g.rowCount === 0) throw new Error(`No such goal: ${toGoal}`);

	const before = await ctx.pool.query<{ name: string }>(
		"select g.name from feature f join goal g on g.id = f.goal_id where f.id = $1",
		[featureId],
	);
	if (before.rowCount === 0) throw new Error(`No such feature: ${featureId}`);

	await ctx.pool.query("update feature set goal_id = $2, updated_at = now() where id = $1", [featureId, g.rows[0].id]);
	await ctx.pool.query(
		`insert into feature_event (feature_id, kind, actor, detail, git_commit, git_branch, git_dirty, cwd)
		 values ($1,'reassigned',$2,$3,$4,$5,$6,$7)`,
		[featureId, actor ?? "unknown", JSON.stringify({ from: before.rows[0].name, to: toGoal, note: note ?? null }),
		 ctx.git.commit, ctx.git.branch, ctx.git.dirty, ctx.git.root],
	);
	return { feature: featureId, from: before.rows[0].name, to: toGoal };
}

/** One goal in full, with what it holds — what a worker should read before starting. */
export async function showGoal(ctx: Ctx, name: string) {
	const g = await ctx.pool.query("select * from goal where name = $1", [name]);
	if (g.rowCount === 0) throw new Error(`No such goal: ${name}`);
	const counts = await ctx.pool.query(
		`select f.status, count(*)::int as n from feature f
		   join goal c on c.id = f.goal_id where c.name = $1 group by f.status`,
		[name],
	);
	return { goal: g.rows[0], counts: counts.rows };
}

/**
 * Goals not yet fit to order work against, worst first.
 *
 * Two things disqualify a goal, and conflating them would hide the second. An
 * objective nobody wrote is the obvious one. An objective one model wrote and
 * nobody argued with is the other: it reads as finished, so nothing surfaces it
 * again, and the judgement it encodes was never tested. Both belong on the same
 * work list because one pass fixes both -- but they are reported apart, because
 * "never written" and "never challenged" want different drafting.
 */
export async function unrefinedGoals(ctx: Ctx) {
	const rows = await ctx.pool.query(
		`select c.name, c.doc_ref, count(f.id)::int as items,
		        case when c.objective is null or c.done_means is null
		             then 'no_objective' else 'no_conferral' end as reason,
		        c.refined_by, c.refined_at
		   from goal c
		   left join feature f on f.goal_id = c.id
		  where c.objective is null
		     or c.done_means is null
		     or not exists (
		          select 1 from conferral x
		           where x.subject_kind = 'goal' and x.subject_id = c.name
		        )
		  group by c.name, c.doc_ref, c.objective, c.done_means, c.refined_by, c.refined_at
		  order by count(f.id) desc`,
	);
	return rows.rows;
}

/**
 * Refines many goals in one call.
 *
 * Refining goals one conversation at a time was the wrong shape: the drafting
 * is derivable from each goal's own documentation, so the expensive part is the
 * handful of genuine decisions, not the four sittings around them. Draft the
 * lot, record the lot, and let the questions that remain go to the principal as
 * a round.
 */
export async function refineGoals(
	ctx: Ctx,
	goals: {
		name: string;
		objective?: string;
		rationale?: string;
		doneMeans?: string;
		nonGoals?: string;
		constraints?: string;
		priority?: number;
		docRef?: string;
	}[],
	actor?: string,
	conferral?: confer.ConferralInput,
) {
	// Validated once for the batch rather than once per goal: the pair argues
	// about the SET of objectives -- whether they overlap, whether one swallows
	// another -- and that argument does not decompose into four separate ones.
	const c = (await confer.conferralRequired(ctx))
		? await confer.validate(ctx, conferral, "Refining goals")
		: conferral;

	const refined: string[] = [];
	const failed: { name: string; reason: string }[] = [];
	for (const g of goals) {
		try {
			await refineGoal(ctx, g.name, { ...g, actor });
			if (c) await confer.record(ctx.pool, ctx, "goal", g.name, c);
			refined.push(g.name);
		} catch (error) {
			failed.push({ name: g.name, reason: error instanceof Error ? error.message : String(error) });
		}
	}
	const remaining = await unrefinedGoals(ctx);
	return {
		refined: refined.length,
		goals: refined,
		failed,
		still_unrefined: remaining,
		conferral: c ? { peer: c.peer ?? "chatgpt", rounds: c.rounds, outcome: c.outcome } : null,
	};
}

/**
 * Sets acceptance criteria on many features at once.
 *
 * Most of these are derivable from the body, the code and the docs, so doing
 * them individually spends a round trip per item on work that needed no
 * decision. Anything genuinely undecidable should become a gate instead of a
 * guess.
 */
export async function refineFeatures(
	ctx: Ctx,
	items: { id: string; acceptance?: string; body?: string; priority?: number; note?: string }[],
	actor?: string,
	conferral?: confer.ConferralInput,
) {
	const c = (await confer.conferralRequired(ctx))
		? await confer.validate(ctx, conferral, "Refining features")
		: conferral;

	const updated: string[] = [];
	const failed: { id: string; reason: string }[] = [];
	for (const i of items) {
		try {
			const r = await ctx.pool.query(
				`update feature set
				   acceptance = coalesce($2, acceptance),
				   body       = coalesce($3, body),
				   priority   = coalesce($4, priority),
				   updated_at = now()
				 where id = $1 returning id`,
				[i.id, i.acceptance ?? null, i.body ?? null, i.priority ?? null],
			);
			if (r.rowCount === 0) throw new Error("no such feature");
			await ctx.pool.query(
				`insert into feature_event (feature_id, kind, actor, detail, git_commit, git_branch, git_dirty, cwd)
				 values ($1,'refined',$2,$3,$4,$5,$6,$7)`,
				[i.id, actor ?? "unknown", JSON.stringify({ note: i.note ?? null, set_acceptance: Boolean(i.acceptance) }),
				 ctx.git.commit, ctx.git.branch, ctx.git.dirty, ctx.git.root],
			);
			if (c) await confer.record(ctx.pool, ctx, "feature", i.id, c);
			updated.push(i.id);
		} catch (error) {
			failed.push({ id: i.id, reason: error instanceof Error ? error.message : String(error) });
		}
	}
	const without = await ctx.pool.query<{ n: number }>(
		"select count(*)::int n from feature where acceptance is null and status not in ('done','dropped')",
	);
	return {
		updated: updated.length,
		ids: updated,
		failed,
		still_without_acceptance: without.rows[0].n,
		conferral: c ? { peer: c.peer ?? "chatgpt", rounds: c.rounds, outcome: c.outcome } : null,
	};
}

/**
 * Open features with no acceptance criteria — the refine-features work list.
 *
 * Flags the ones whose goal has no objective yet, because acceptance criteria
 * written under an unrefined goal are written against nothing: "done" can only
 * mean something relative to what the goal is for. Refining those first is not
 * tidiness, it is the difference between derivable criteria and invented ones.
 */
export async function unrefinedFeatures(ctx: Ctx, goal?: string, limit = 500) {
	const rows = await ctx.pool.query(
		`select f.id, g.name as goal, f.title, f.body, f.kind, f.status, f.priority,
		        (g.objective is null or g.done_means is null) as goal_unrefined
		   from feature f join goal g on g.id = f.goal_id
		  where f.acceptance is null and f.status not in ('done','dropped')
		    and ($1::text is null or g.name = $1)
		  order by g.priority, f.priority, f.id limit $2`,
		[goal ?? null, limit],
	);
	const blocked = rows.rows.filter((r) => r.goal_unrefined);
	return {
		count: rows.rowCount,
		features: rows.rows,
		under_unrefined_goals: blocked.length,
		note: blocked.length
			? `${blocked.length} of these sit under a goal with no objective. Refine the goals first — ` +
				"acceptance criteria written under an unrefined goal are written against nothing."
			: undefined,
	};
}
