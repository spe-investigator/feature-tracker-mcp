import type { Ctx } from "./store.js";
import { findSimilar } from "./store.js";

/**
 * Derived feature checklists, and the record of what was turned down.
 *
 * Defining a goal has to produce something. Oz reads the documentation and the
 * existing features, derives what the goal implies, and the result lands
 * straight in the backlog as real features at `proposed` -- which is exactly
 * what that status already means: recorded, not yet agreed.
 *
 * They are NOT held in a parallel review queue. Work waiting in a side table
 * disappears when a review is abandoned halfway, and it forces every other tool
 * to know about two kinds of feature.
 *
 * Rejection is where most of the value is, and it means two different things.
 * "Not for this goal" is a routing error: the feature is wanted and gets
 * reassigned. "Not wanted" is a decision about the project. Only the second
 * suppresses re-derivation -- treating a mis-file as a refusal is how good work
 * disappears without anyone deciding to remove it.
 *
 * And every rejection keeps its rationale, not just its category. Accumulated,
 * those rationales are a definition of what this project is NOT, which is
 * reasoning input rather than an audit trail: the difference between "no" and
 * "no, because we decided X" is what stops the same idea being re-derived in a
 * slightly different shape next month.
 */

export interface Candidate {
	title: string;
	body?: string;
	kind?: string;
	acceptance?: string;
	priority?: number;
	sourceRef?: string;
}

async function event(ctx: Ctx, id: string, kind: string, actor: string | undefined, detail: unknown) {
	await ctx.pool.query(
		`insert into feature_event (feature_id, kind, actor, detail, git_commit, git_branch, git_dirty, cwd)
		 values ($1,$2,$3,$4,$5,$6,$7,$8)`,
		[id, kind, actor ?? "unknown", JSON.stringify(detail ?? {}),
		 ctx.git.commit, ctx.git.branch, ctx.git.dirty, ctx.git.root],
	);
}

/** Creates the derived features directly in the backlog, at `proposed`. */
export async function derive(
	ctx: Ctx,
	input: { goal: string; candidates: Candidate[]; source?: string; note?: string; actor?: string },
) {
	const client = await ctx.pool.connect();
	try {
		await client.query("begin");
		const p = await client.query<{ id: string }>(
			"insert into proposal (goal, source, note, created_by, git_commit) values ($1,$2,$3,$4,$5) returning id",
			[input.goal, input.source ?? null, input.note ?? null, input.actor ?? "unknown", ctx.git.commit],
		);
		const proposalId = p.rows[0].id;

		const g = await client.query<{ id: number; prefix: string }>(
			"select id, prefix from goal where name = $1",
			[input.goal],
		);
		if (g.rowCount === 0) throw new Error(`No such goal: ${input.goal}`);

		const created: { id: string; title: string }[] = [];
		const alreadyTracked: { title: string; existing: string }[] = [];

		for (const c of input.candidates) {
			const similar = await findSimilar(ctx, c.title);
			if (similar.length) {
				alreadyTracked.push({ title: c.title, existing: similar[0].id });
				continue;
			}
			const seqRow = await client.query<{ seq: number }>(
				"update goal set next_seq = next_seq + 1 where id = $1 returning next_seq - 1 as seq",
				[g.rows[0].id],
			);
			const seq = seqRow.rows[0].seq;
			const id = `${g.rows[0].prefix}-${seq}`;

			await client.query(
				`insert into feature (id, goal_id, seq, title, body, kind, priority, acceptance, proposal_id, source_ref)
				 values ($1,$2,$3,$4,$5,coalesce($6,'feature'),coalesce($7,100),$8,$9,$10)`,
				[id, g.rows[0].id, seq, c.title, c.body ?? null, c.kind ?? null,
				 c.priority ?? null, c.acceptance ?? null, proposalId, c.sourceRef ?? null],
			);
			await client.query(
				`insert into feature_event (feature_id, kind, actor, detail, git_commit, git_branch, git_dirty, cwd)
				 values ($1,'derived',$2,$3,$4,$5,$6,$7)`,
				[id, input.actor ?? "unknown",
				 JSON.stringify({ proposal: proposalId, goal: input.goal, source_ref: c.sourceRef ?? null }),
				 ctx.git.commit, ctx.git.branch, ctx.git.dirty, ctx.git.root],
			);
			created.push({ id, title: c.title });
		}

		await client.query("commit");
		return {
			proposal: proposalId,
			backlogged: created.length,
			features: created,
			already_tracked: alreadyTracked,
			note: "Created at 'proposed' — in the backlog, not yet agreed. Review promotes or drops them.",
		};
	} catch (error) {
		await client.query("rollback").catch(() => undefined);
		throw error;
	} finally {
		client.release();
	}
}

/** A page of a proposal's features still awaiting review. */
export async function page(
	ctx: Ctx,
	proposalId: number,
	opts: { page?: number; perPage?: number; includeDecided?: boolean } = {},
) {
	const perPage = opts.perPage ?? 8;
	const pageNo = Math.max(1, opts.page ?? 1);
	const offset = (pageNo - 1) * perPage;
	const where = opts.includeDecided ? "" : "and f.status = 'proposed'";

	const total = await ctx.pool.query<{ n: number }>(
		`select count(*)::int n from feature f where f.proposal_id = $1 ${where}`,
		[proposalId],
	);
	const rows = await ctx.pool.query(
		`select f.id, f.title, f.body, f.kind, f.acceptance, f.priority, f.status,
		        f.source_ref, g.name as goal
		   from feature f join goal g on g.id = f.goal_id
		  where f.proposal_id = $1 ${where}
		  order by f.seq limit $2 offset $3`,
		[proposalId, perPage, offset],
	);
	const tallies = await ctx.pool.query(
		"select status, count(*)::int n from feature where proposal_id = $1 group by status",
		[proposalId],
	);

	return {
		proposal: proposalId,
		page: pageNo,
		per_page: perPage,
		remaining: total.rows[0].n,
		pages: Math.max(1, Math.ceil(total.rows[0].n / perPage)),
		tallies: tallies.rows,
		items: rows.rows,
	};
}

/** Promote to `agreed`, reassign, or drop with a reason and a rationale. */
export async function review(
	ctx: Ctx,
	decisions: {
		id: string;
		decision: "accepted" | "rejected";
		reason?: "wrong_goal" | "not_wanted" | "duplicate" | "unclear" | "superseded";
		rerouteGoal?: string;
		rationale?: string;
		note?: string;
	}[],
	actor?: string,
) {
	const accepted: string[] = [];
	const dropped: string[] = [];
	const rerouted: { id: string; to: string }[] = [];
	const failed: { id: string; reason: string }[] = [];

	for (const d of decisions) {
		try {
			if (d.decision === "accepted") {
				const r = await ctx.pool.query(
					"update feature set status = 'agreed', updated_at = now() where id = $1 returning id",
					[d.id],
				);
				if (r.rowCount === 0) throw new Error(`No such feature: ${d.id}`);
				await event(ctx, d.id, "reviewed", actor, { to: "agreed", note: d.note ?? null });
				accepted.push(d.id);
				continue;
			}

			if (d.reason === "wrong_goal") {
				if (!d.rerouteGoal) {
					throw new Error(
						"rejected as wrong_goal but no reroute_goal given. A mis-filed feature is still wanted — say where it belongs, or reject it as not_wanted.",
					);
				}
				const g = await ctx.pool.query<{ id: number }>("select id from goal where name = $1", [d.rerouteGoal]);
				if (g.rowCount === 0) throw new Error(`No such goal: ${d.rerouteGoal}`);
				await ctx.pool.query("update feature set goal_id = $2, updated_at = now() where id = $1", [d.id, g.rows[0].id]);
				await event(ctx, d.id, "reassigned", actor, { to: d.rerouteGoal, rationale: d.rationale ?? null, from_review: true });
				rerouted.push({ id: d.id, to: d.rerouteGoal });
				continue;
			}

			// A refusal without a rationale is a dead end: it stops the item being
			// re-derived but teaches nothing about why, so the same idea returns in
			// a slightly different shape and has to be refused again.
			if (!d.rationale) {
				throw new Error(
					`Rejecting ${d.id} needs a rationale. Accumulated rationales are how the project defines what it is not; "no" without a reason cannot be reasoned from.`,
				);
			}
			const r = await ctx.pool.query(
				`update feature set status = 'dropped', reject_reason = $2, reject_rationale = $3, updated_at = now()
				  where id = $1 returning id`,
				[d.id, d.reason ?? "not_wanted", d.rationale],
			);
			if (r.rowCount === 0) throw new Error(`No such feature: ${d.id}`);
			await event(ctx, d.id, "reviewed", actor, {
				to: "dropped", reason: d.reason ?? "not_wanted", rationale: d.rationale,
			});
			dropped.push(d.id);
		} catch (error) {
			failed.push({ id: d.id, reason: error instanceof Error ? error.message : String(error) });
		}
	}

	return {
		accepted: accepted.length,
		dropped: dropped.length,
		rerouted,
		failed,
		note: "Only not_wanted, duplicate and superseded suppress re-derivation. Rerouted features were kept and moved; unclear ones may return once stateable.",
	};
}

/**
 * What this project is NOT — every refusal with its reasoning.
 *
 * Read this before deriving anything. It is the accumulated negative
 * definition: the boundaries nobody wrote into a goal statement but which were
 * decided one refusal at a time. Re-proposing across one of them wastes a
 * review round and teaches the principal that the queue does not learn.
 */
export async function boundaries(ctx: Ctx, goal?: string) {
	const refusals = await ctx.pool.query(
		`select f.id, g.name as goal, f.title, f.reject_reason, f.reject_rationale, f.updated_at
		   from feature f join goal g on g.id = f.goal_id
		  where f.status = 'dropped'
		    and f.reject_reason in ('not_wanted','duplicate','superseded')
		    and ($1::text is null or g.name = $1)
		  order by f.updated_at desc`,
		[goal ?? null],
	);
	const revisit = await ctx.pool.query(
		`select f.id, g.name as goal, f.title, f.reject_rationale
		   from feature f join goal g on g.id = f.goal_id
		  where f.status = 'dropped' and f.reject_reason = 'unclear'
		    and ($1::text is null or g.name = $1)
		  order by f.updated_at desc`,
		[goal ?? null],
	);
	const nonGoals = await ctx.pool.query(
		"select name, non_goals from goal where non_goals is not null and ($1::text is null or name = $1)",
		[goal ?? null],
	);

	return {
		stated_non_goals: nonGoals.rows,
		refused: refusals.rows,
		revisit_when_stateable: revisit.rows,
		note: "stated_non_goals were decided up front; refused accumulated one decision at a time. Both bound what may be proposed.",
	};
}

export async function list(ctx: Ctx, goal?: string) {
	const rows = await ctx.pool.query(
		`select p.id, p.goal, p.source, p.created_at,
		        count(f.id)::int as derived,
		        count(f.id) filter (where f.status = 'proposed')::int as awaiting_review,
		        count(f.id) filter (where f.status = 'agreed')::int   as accepted,
		        count(f.id) filter (where f.status = 'dropped')::int  as dropped
		   from proposal p left join feature f on f.proposal_id = p.id
		  where ($1::text is null or p.goal = $1)
		  group by p.id order by p.created_at desc`,
		[goal ?? null],
	);
	return rows.rows;
}
