import type { Ctx } from "./store.js";

/**
 * Operations the first tool set left to raw SQL.
 *
 * Every one of these was performed by hand against the database while setting
 * the tracker up -- dependencies linked, parity seeded, categories tidied. That
 * is the signal they belong in the tool surface: work done outside the tools is
 * work with no audit trail and no way for a session to repeat it.
 */

export async function listCategories(ctx: Ctx) {
	const rows = await ctx.pool.query(
		`select c.name, c.prefix, c.priority, c.max_parallel, c.next_seq,
		        count(f.id)::int as items,
		        count(f.id) filter (where f.status = 'done')::int as done,
		        count(f.id) filter (where f.status = 'in_progress')::int as in_progress
		   from category c left join feature f on f.category_id = c.id
		  group by c.name, c.prefix, c.priority, c.max_parallel, c.next_seq
		  order by c.priority asc, c.name asc`,
	);
	return rows.rows;
}

export async function setCategory(
	ctx: Ctx,
	name: string,
	patch: { priority?: number; maxParallel?: number },
) {
	const row = await ctx.pool.query(
		`update category set
		   priority     = coalesce($2, priority),
		   max_parallel = coalesce($3, max_parallel)
		 where name = $1
		 returning name, prefix, priority, max_parallel`,
		[name, patch.priority ?? null, patch.maxParallel ?? null],
	);
	if (row.rowCount === 0) throw new Error(`No such category: ${name}`);
	return row.rows[0];
}

/** Empty categories are clutter; ones with work must never be removed silently. */
export async function pruneCategories(ctx: Ctx, apply: boolean) {
	const empty = await ctx.pool.query<{ name: string }>(
		`select c.name from category c
		  left join feature f on f.category_id = c.id
		  where c.name <> 'Miscellaneous'
		  group by c.name having count(f.id) = 0`,
	);
	const names = empty.rows.map((r) => r.name);
	if (apply && names.length) {
		await ctx.pool.query("delete from category where name = any($1)", [names]);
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
export async function ready(ctx: Ctx, category?: string, limit = 20) {
	const rows = await ctx.pool.query(
		`select f.id, c.name as category, f.title, f.status, f.priority
		   from feature f
		   join category c on c.id = f.category_id
		  where f.status in ('proposed','agreed')
		    and ($1::text is null or c.name = $1)
		    and not exists (
		      select 1 from feature_dependency d
		        join feature p on p.id = d.depends_on_id
		       where d.feature_id = f.id and p.status <> 'done'
		    )
		  order by c.priority asc, f.priority asc, f.id asc
		  limit $2`,
		[category ?? null, limit],
	);
	return rows.rows;
}

/** The mirror of ready(): what is blocked, and by what. */
export async function blocked(ctx: Ctx, category?: string) {
	const rows = await ctx.pool.query(
		`select f.id, c.name as category, f.title,
		        array_agg(d.depends_on_id order by d.depends_on_id) as waiting_on
		   from feature f
		   join category c on c.id = f.category_id
		   join feature_dependency d on d.feature_id = f.id
		   join feature p on p.id = d.depends_on_id and p.status <> 'done'
		  where f.status <> 'done'
		    and ($1::text is null or c.name = $1)
		  group by f.id, c.name, f.title
		  order by c.name, f.id`,
		[category ?? null],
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
export async function parityGaps(ctx: Ctx, category?: string) {
	const rows = await ctx.pool.query(
		`select p.dimension,
		        count(*) filter (where p.state = 'unknown')::int   as unknown,
		        count(*) filter (where p.state = 'missing')::int   as missing,
		        count(*) filter (where p.state = 'partial')::int   as partial,
		        count(*) filter (where p.state = 'satisfied')::int as satisfied
		   from feature_parity p
		   join feature f on f.id = p.feature_id
		   join category c on c.id = f.category_id
		   join parity_dimension d on d.name = p.dimension and d.active
		  where ($1::text is null or c.name = $1)
		  group by p.dimension, d.ord order by d.ord`,
		[category ?? null],
	);
	return rows.rows;
}
