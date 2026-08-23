import type { Ctx } from "./store.js";
import * as confer from "./confer.js";
import { findSimilar } from "./store.js";

/**
 * Gap analysis: what the project needs that nothing tracks.
 *
 * Distinct from `derive_features`, and the difference is the whole point.
 * Derivation is goal-scoped -- it asks what THIS objective implies, one goal at
 * a time, and so it can only ever find work that falls inside a goal somebody
 * already wrote. Work that falls between two goals, or outside all of them, is
 * invisible to it by construction.
 *
 * That is also the class of gap that costs most. A missed feature inside a goal
 * surfaces the next time anyone reads the goal; a missing goal never surfaces at
 * all, because nothing is looking from far enough back.
 */

export interface FeatureGap {
	title: string;
	body?: string;
	goal: string;
	kind?: string;
	acceptance?: string;
	priority?: number;
	/** What it was noticed against -- a doc section, a done-means clause, a file. */
	evidence?: string;
}

export interface GoalGap {
	name: string;
	objective: string;
	rationale: string;
	/** Work already tracked that would belong here, if any. */
	orphans?: string[];
	evidence?: string;
}

/**
 * Everything needed to reason about coverage, in one read.
 *
 * Deliberately returns the goals' own words rather than a summary. A gap is
 * found by noticing that a done-means clause implies work nothing tracks, or
 * that two objectives leave a seam between them -- neither survives being
 * condensed into counts, which is what a status view would give.
 */
export async function frame(ctx: Ctx) {
	const goals = await ctx.pool.query(
		`select g.name, g.objective, g.done_means, g.non_goals, g.constraints, g.doc_ref,
		        count(f.id)::int as tracked,
		        count(f.id) filter (where f.status = 'done')::int as done
		   from goal g left join feature f on f.goal_id = g.id
		  group by g.name, g.objective, g.done_means, g.non_goals, g.constraints, g.doc_ref, g.priority
		  order by g.priority, g.name`,
	);

	// Refusals bound what may be proposed as much as the objectives do. A gap
	// analysis that re-proposes a settled refusal teaches the principal that the
	// queue does not learn, which costs more than the gap it found.
	const refused = await ctx.pool.query(
		`select f.id, g.name as goal, f.title, f.reject_reason, f.reject_rationale
		   from feature f join goal g on g.id = f.goal_id
		  where f.status = 'dropped' and f.reject_reason in ('not_wanted','duplicate','superseded')
		  order by f.updated_at desc limit 100`,
	);

	// A goal holding nothing is either unstarted or not a goal. Both are worth
	// seeing here rather than discovering later.
	const empty = goals.rows.filter((g) => g.tracked === 0).map((g) => g.name);

	return {
		goals: goals.rows,
		refused: refused.rows,
		empty_goals: empty,
		how_to_read: [
			"Look for three things, in this order.",
			"1. A done_means clause that cannot be satisfied by anything currently tracked — that is a feature gap inside an existing goal.",
			"2. A seam between two objectives: work both assume and neither claims.",
			"3. Something the project plainly needs that no objective covers at all — that is a goal gap, and it is the one nothing else in oz can find.",
			"Check every candidate against `refused` before proposing it. A settled refusal is a decision, not an oversight.",
			"A non_goal is not a gap. It is the answer.",
		].join(" "),
	};
}

/**
 * Records what the analysis found.
 *
 * Feature gaps land in the backlog at 'proposed' under one proposal, so the
 * existing review pager works on them unchanged. Goal gaps become hard gates.
 *
 * Goal gaps are hard deliberately, and not because the pair cannot judge them.
 * Auto-settling is safe only because gate_reopen reverses it, and that stops
 * being true here: once a goal exists and features route into it, reopening the
 * gate leaves a reversed decision and an orphaned goal holding real work.
 * Creating a goal also reshapes the thing every feature hangs off and every id
 * prefix comes from. Same line as spend and irreversible -- not a judgement
 * about competence, a judgement about what can be undone.
 */
export async function record(
	ctx: Ctx,
	input: {
		featureGaps?: FeatureGap[];
		goalGaps?: GoalGap[];
		scope?: "all" | "features" | "goals";
		note?: string;
		actor?: string;
		conferral?: confer.ConferralInput;
	},
) {
	const c = (await confer.conferralRequired(ctx))
		? await confer.validate(ctx, input.conferral, "Recording a gap analysis")
		: input.conferral;

	// Scope bounds what is RECORDED, never what was examined. Both kinds of gap
	// come out of one reading of the same frame -- you cannot tell whether
	// something is a missing feature or a missing goal until you have decided
	// whether an existing objective covers it, and that decision is the analysis.
	// So a scoped run still reads everything; it just declines to file half of
	// what it saw, and says so rather than dropping it silently.
	const scope = input.scope ?? "all";
	if (scope === "features" && input.goalGaps?.length) {
		throw new Error(
			`Scope is 'features', but ${input.goalGaps.length} goal gap(s) were passed. Those are the ` +
				`finding nothing else can produce — do not discard them. Re-run with scope 'all', or ` +
				`record them separately with scope 'goals'.`,
		);
	}
	if (scope === "goals" && input.featureGaps?.length) {
		throw new Error(
			`Scope is 'goals', but ${input.featureGaps.length} feature gap(s) were passed. Record them ` +
				`with scope 'all' or 'features' rather than throwing away work already found.`,
		);
	}

	const featureGaps = input.featureGaps ?? [];
	const goalGaps = input.goalGaps ?? [];
	if (!featureGaps.length && !goalGaps.length) {
		return {
			backlogged: 0,
			gates_raised: 0,
			note: "No gaps found. That is a real outcome and worth recording as one — say so rather than manufacturing candidates.",
		};
	}

	const client = await ctx.pool.connect();
	const created: { id: string; title: string; goal: string }[] = [];
	const alreadyTracked: { title: string; existing: string }[] = [];
	let proposalId: string | null = null;

	try {
		await client.query("begin");

		if (featureGaps.length) {
			const p = await client.query<{ id: string }>(
				`insert into proposal (goal, source, note, created_by, git_commit)
				 values (null,'gap-analysis',$1,$2,$3) returning id`,
				[input.note ?? "project-wide gap analysis", input.actor ?? "claude", ctx.git.commit],
			);
			proposalId = p.rows[0].id;
			if (c) await confer.record(client, ctx, "checkpoint", `proposal:${proposalId}`, c);

			for (const g of featureGaps) {
				const similar = await findSimilar(ctx, g.title);
				if (similar.length) {
					alreadyTracked.push({ title: g.title, existing: similar[0].id });
					continue;
				}
				const goalRow = await client.query<{ id: number; prefix: string }>(
					"select id, prefix from goal where name = $1",
					[g.goal],
				);
				if (goalRow.rowCount === 0) throw new Error(`No such goal: ${g.goal}`);

				const seqRow = await client.query<{ seq: number }>(
					"update goal set next_seq = next_seq + 1 where id = $1 returning next_seq - 1 as seq",
					[goalRow.rows[0].id],
				);
				const id = `${goalRow.rows[0].prefix}-${seqRow.rows[0].seq}`;

				await client.query(
					`insert into feature (id, goal_id, seq, title, body, kind, priority, acceptance,
					                      proposal_id, source_ref)
					 values ($1,$2,$3,$4,$5,coalesce($6,'feature'),coalesce($7,100),$8,$9,$10)`,
					[id, goalRow.rows[0].id, seqRow.rows[0].seq, g.title, g.body ?? null, g.kind ?? null,
					 g.priority ?? null, g.acceptance ?? null, proposalId, g.evidence ?? null],
				);
				await client.query(
					`insert into feature_event (feature_id, kind, actor, detail, git_commit, git_branch, git_dirty, cwd)
					 values ($1,'derived',$2,$3,$4,$5,$6,$7)`,
					[id, input.actor ?? "claude",
					 JSON.stringify({ proposal: proposalId, via: "gap-analysis", evidence: g.evidence ?? null }),
					 ctx.git.commit, ctx.git.branch, ctx.git.dirty, ctx.git.root],
				);
				created.push({ id, title: g.title, goal: g.goal });
			}
		}

		await client.query("commit");
	} catch (error) {
		await client.query("rollback").catch(() => undefined);
		throw error;
	} finally {
		client.release();
	}

	// Raised outside the transaction: a gate is a question, and a question that
	// survives a rolled-back proposal is still worth asking.
	const gates: { id: string; name: string }[] = [];
	for (const g of goalGaps) {
		const exists = await ctx.pool.query("select 1 from goal where name = $1", [g.name]);
		if (exists.rowCount) continue;

		const row = await ctx.pool.query<{ id: string }>(
			`insert into gate (kind, question, context, options, recommendation, raised_by, class,
			                   status, promoted_reason, git_commit, cwd)
			 values ('architectural',$1,$2,$3,$4,$5,'hard','pending',$6,$7,$8) returning id`,
			[
				`Should the project have a goal "${g.name}"? — ${g.objective}`,
				[
					g.rationale,
					g.evidence ? `Noticed against: ${g.evidence}` : null,
					g.orphans?.length ? `Work already tracked that would belong here: ${g.orphans.join(", ")}` : null,
				].filter(Boolean).join("\n\n"),
				"Create it, and route the work named above into it — or decline, in which case say where that work does belong, because it is currently uncovered either way.",
				`Create it. ${g.rationale}`,
				input.actor ?? "claude",
				"creating a goal reshapes what every feature hangs off and gate_reopen cannot unwind it once work routes in",
				ctx.git.commit,
				ctx.git.root,
			],
		);
		gates.push({ id: row.rows[0].id, name: g.name });
	}

	return {
		proposal: proposalId,
		backlogged: created.length,
		features: created,
		already_tracked: alreadyTracked,
		gates_raised: gates.length,
		candidate_goals: gates,
		conferral: c ? { peer: c.peer ?? "chatgpt", rounds: c.rounds, outcome: c.outcome } : null,
		note:
			`${created.length} in the backlog at 'proposed' — review with derive_page/derive_review. ` +
			`${gates.length} candidate goal(s) raised as hard gates: creating a goal is not cleanly ` +
			`reversible, so it stays the principal's however well the pair agrees.`,
	};
}
