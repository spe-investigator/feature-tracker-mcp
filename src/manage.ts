import type { Ctx } from "./store.js";

/**
 * Operations the first tool set left to raw SQL.
 *
 * Every one of these was performed by hand against the database while setting
 * the tracker up -- dependencies linked, parity seeded, goals tidied. That
 * is the signal they belong in the tool surface: work done outside the tools is
 * work with no audit trail and no way for a session to repeat it.
 */

export async function listGoals(ctx: Ctx) {
	const rows = await ctx.pool.query(
		`select c.name, c.prefix, c.priority, c.max_parallel, c.next_seq,
		        c.status, c.objective, c.done_means, c.refined_at,
		        count(f.id)::int as items,
		        count(f.id) filter (where f.status = 'done')::int as done,
		        count(f.id) filter (where f.status = 'in_progress')::int as in_progress
		   from goal c left join feature f on f.goal_id = c.id
		  group by c.name, c.prefix, c.priority, c.max_parallel, c.next_seq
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
		    )
		  order by c.priority asc, f.priority asc, f.id asc
		  limit $2`,
		[goal ?? null, limit],
	);
	return rows.rows;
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
		   refined_at  = now(),
		   refined_by  = $9
		 where name = $1
		 returning name, prefix, status, priority, objective, done_means, non_goals, refined_at`,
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
		],
	);
	if (row.rowCount === 0) throw new Error(`No such goal: ${name}`);
	return row.rows[0];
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

/** Goals with no objective recorded — they cannot be reasoned about yet. */
export async function unrefinedGoals(ctx: Ctx) {
	const rows = await ctx.pool.query(
		`select c.name, count(f.id)::int as items
		   from goal c left join feature f on f.goal_id = c.id
		  where c.objective is null or c.done_means is null
		  group by c.name order by count(f.id) desc`,
	);
	return rows.rows;
}
