import type { Ctx } from "./store.js";

/**
 * Studies: investigations whose deliverable is a document and a decision.
 *
 * Kept separate from features on purpose. A feature has acceptance criteria and
 * a build; a study has a question and may answer it with "do not build this" --
 * which is a good outcome, and one a feature tracker would have to record as
 * `dropped`, i.e. as failure.
 *
 * The outcome links are the point. A study's real product is usually "this
 * created four features and killed two", and that provenance is what is lost
 * today the moment the conversation scrolls away.
 */

export async function open(
	ctx: Ctx,
	input: { question: string; context?: string; actor?: string },
) {
	const row = await ctx.pool.query<{ id: string }>(
		`insert into study (question, context, opened_by, git_commit, cwd)
		 values ($1,$2,$3,$4,$5) returning id`,
		[input.question, input.context ?? null, input.actor ?? "unknown", ctx.git.commit, ctx.git.root],
	);
	return { id: row.rows[0].id, status: "open" };
}

export async function list(ctx: Ctx, status?: string) {
	const rows = await ctx.pool.query(
		`select s.id, s.question, s.status, s.recommendation, s.document_path,
		        s.opened_at, s.concluded_at,
		        count(o.feature_id) filter (where o.relation = 'spawned')::int as spawned,
		        count(o.feature_id) filter (where o.relation = 'killed')::int   as killed,
		        count(o.feature_id) filter (where o.relation = 'informed')::int as informed
		   from study s left join study_outcome o on o.study_id = s.id
		  where ($1::text is null or s.status = $1)
		  group by s.id order by s.opened_at desc`,
		[status && status !== "all" ? status : null],
	);
	return rows.rows;
}

export async function setStatus(ctx: Ctx, id: string, status: string) {
	const row = await ctx.pool.query(
		"update study set status = $2 where id = $1 returning id, status",
		[id, status],
	);
	if (row.rowCount === 0) throw new Error(`No such study: ${id}`);
	return row.rows[0];
}

/**
 * Concludes a study. `abandoned` is a legitimate ending, and so is a
 * recommendation of "do not build this" -- neither is a failed study.
 */
export async function conclude(
	ctx: Ctx,
	id: string,
	input: {
		recommendation: string;
		documentPath?: string;
		status?: "concluded" | "abandoned";
		actor?: string;
	},
) {
	const row = await ctx.pool.query(
		`update study set
		   status = coalesce($4,'concluded'),
		   recommendation = $2,
		   document_path = coalesce($3, document_path),
		   concluded_at = now(),
		   concluded_by = $5
		 where id = $1
		 returning id, status, recommendation, document_path`,
		[id, input.recommendation, input.documentPath ?? null, input.status ?? null, input.actor ?? "unknown"],
	);
	if (row.rowCount === 0) throw new Error(`No such study: ${id}`);

	const outcomes = await ctx.pool.query(
		`select relation, count(*)::int as n from study_outcome where study_id = $1 group by relation`,
		[id],
	);
	return { ...row.rows[0], outcomes: outcomes.rows };
}

/**
 * Records what a study did to a feature.
 *
 * `killed` matters as much as `spawned`. A study that closes work off is doing
 * its job, and without the link the reason a feature was dropped disappears --
 * leaving it to be re-proposed by someone who never saw the study.
 */
export async function outcome(
	ctx: Ctx,
	studyId: string,
	featureId: string,
	relation: "spawned" | "killed" | "informed",
	note?: string,
) {
	const exists = await ctx.pool.query("select 1 from feature where id = $1", [featureId]);
	if (exists.rowCount === 0) throw new Error(`No such feature: ${featureId}`);

	await ctx.pool.query(
		`insert into study_outcome (study_id, feature_id, relation, note)
		 values ($1,$2,$3,$4)
		 on conflict (study_id, feature_id) do update set relation = excluded.relation, note = excluded.note`,
		[studyId, featureId, relation, note ?? null],
	);
	return { study: studyId, feature: featureId, relation };
}

/** One study with everything it touched — the provenance view. */
export async function show(ctx: Ctx, id: string) {
	const s = await ctx.pool.query("select * from study where id = $1", [id]);
	if (s.rowCount === 0) throw new Error(`No such study: ${id}`);
	const o = await ctx.pool.query(
		`select o.relation, o.feature_id, f.title, f.status, o.note
		   from study_outcome o join feature f on f.id = o.feature_id
		  where o.study_id = $1 order by o.relation, o.feature_id`,
		[id],
	);
	return { study: s.rows[0], outcomes: o.rows };
}
