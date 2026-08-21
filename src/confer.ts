import type { PoolClient } from "pg";
import type { Ctx } from "./store.js";

/**
 * Conferral: the record of Claude working a question out with a peer model.
 *
 * The problem this solves is not "Claude might be wrong". It is that a single
 * reasoner cannot find its own blind spot, and the principal cannot always
 * supply one -- when the question is a derivation they would have to take on
 * trust, asking them is not review, it is transfer of an unread liability.
 *
 * So the peer is not a rubber stamp bolted on after the fact. It is the second
 * party, and oz refuses work product that arrives without one, because a
 * mechanism that merely recommends conferral is a mechanism that gets skipped.
 * The `actor` column has accepted the value 'chat' since the first commit and
 * has never once held it; that is the evidence.
 */

export type Outcome =
	| "converged"
	| "converged_after_revision"
	| "stalemate"
	| "regression"
	| "unresolved_context";

/** Outcomes where the pair settled it and the principal need not be involved. */
const SETTLED: Outcome[] = ["converged", "converged_after_revision"];

/** Outcomes that end the loop without settling it. These become hard gates. */
export const UNSETTLED: Outcome[] = ["stalemate", "regression", "unresolved_context"];

export type SubjectKind = "goal" | "feature" | "gate" | "study" | "checkpoint" | "diff";

export interface ConferralInput {
	peer?: string;
	thread_id?: string;
	rounds: number;
	outcome: Outcome;
	/** The framing put to the peer, verbatim. Kept because steering hides here. */
	asked: string;
	claude_position?: string;
	peer_position: string;
	/** What the pair settled on. Required when the outcome converged. */
	resolution?: string;
	/** What Claude actually changed as a result. Required after revision. */
	incorporated?: string;
	/** What the peer said it was missing, in its own words. */
	lacked?: string;
	actor?: string;
	/** Wall clock the exchange took. Makes channel cost measurable. */
	duration_ms?: number;
}

export function settled(outcome: Outcome): boolean {
	return SETTLED.includes(outcome);
}

async function settingOf(ctx: Ctx, key: string, fallback: string): Promise<string> {
	const r = await ctx.pool.query<{ value: string }>("select value from setting where key = $1", [key]);
	return r.rows[0]?.value ?? fallback;
}

export async function roundCap(ctx: Ctx): Promise<number> {
	return Number.parseInt(await settingOf(ctx, "conferral_round_cap", "4"), 10);
}

export async function conferralRequired(ctx: Ctx): Promise<boolean> {
	return (await settingOf(ctx, "require_conferral", "true")) === "true";
}

/**
 * Validates a conferral before anything is written.
 *
 * Every check here is one the caller could have satisfied by writing plausible
 * text, so none of them prove the conferral happened. What they do is make the
 * shortcuts explicit: a converged outcome must name what was settled, and a
 * revision must name what changed. Claiming the peer moved you while recording
 * nothing that moved is the failure this refuses.
 */
export async function validate(ctx: Ctx, c: ConferralInput | undefined, what: string): Promise<ConferralInput> {
	if (!c) {
		throw new Error(
			`${what} needs a conferral. Work the question through with the peer first — put your ` +
				`draft and your reasoning to it, settle whatever context it says it lacked, and keep ` +
				`going while it is still converging. Then record the exchange with this call. If the ` +
				`loop ended without converging, raise it as a gate instead; do not record a convergence ` +
				`that did not happen.`,
		);
	}
	if (settled(c.outcome) && !c.resolution?.trim()) {
		throw new Error(`A '${c.outcome}' conferral must state the resolution the pair reached.`);
	}
	if (c.outcome === "converged_after_revision" && !c.incorporated?.trim()) {
		throw new Error(
			"A conferral that converged after revision must state what was incorporated. Feedback " +
				"recorded beside an unchanged draft changes nothing and reads as diligence — if the " +
				"peer moved you, the artifact being recorded should already reflect it.",
		);
	}
	if (UNSETTLED.includes(c.outcome)) {
		throw new Error(
			`A '${c.outcome}' conferral did not settle the question, so it cannot be recorded as ` +
				`work product. Raise it with gate_raise, which will carry both positions to the principal.`,
		);
	}
	const cap = await roundCap(ctx);
	if (c.rounds > cap) {
		throw new Error(
			`${c.rounds} rounds exceeds the cap of ${cap}. Past the cap the pair is not converging — ` +
				`record it as a stalemate and raise a gate.`,
		);
	}
	if (!c.asked?.trim() || !c.peer_position?.trim()) {
		throw new Error("A conferral must carry both the framing put to the peer and what it said back.");
	}
	return c;
}

/** Writes one conferral row. Batch callers write one per subject, sharing the thread. */
export async function record(
	q: Pick<PoolClient, "query">,
	ctx: Ctx,
	kind: SubjectKind,
	subjectId: string,
	c: ConferralInput,
): Promise<number> {
	const r = await q.query<{ id: number }>(
		`insert into conferral
		   (subject_kind, subject_id, peer, thread_id, rounds, outcome, asked,
		    claude_position, peer_position, resolution, incorporated, lacked, actor, git_commit,
		    duration_ms)
		 values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
		 returning id`,
		[
			kind,
			subjectId,
			c.peer ?? "chatgpt",
			c.thread_id ?? null,
			c.rounds,
			c.outcome,
			c.asked,
			c.claude_position ?? null,
			c.peer_position,
			c.resolution ?? null,
			c.incorporated ?? null,
			c.lacked ?? null,
			c.actor ?? "claude",
			ctx.git.commit,
			c.duration_ms ?? null,
		],
	);
	return r.rows[0].id;
}

/** Validates then writes, for the common single-subject case. */
export async function require_(
	ctx: Ctx,
	kind: SubjectKind,
	subjectId: string,
	c: ConferralInput | undefined,
	what: string,
	q: Pick<PoolClient, "query"> = ctx.pool,
): Promise<number | null> {
	if (!(await conferralRequired(ctx))) return c ? await record(q, ctx, kind, subjectId, c) : null;
	const valid = await validate(ctx, c, what);
	return await record(q, ctx, kind, subjectId, valid);
}

/**
 * Whether a feature's diff has been through a peer.
 *
 * Checked against the database rather than taken as an argument, so a worker
 * cannot mark its own work done in the same breath it claims it was reviewed.
 * The review has to have been recorded as its own act, first.
 */
export async function diffReviewed(ctx: Ctx, featureId: string): Promise<boolean> {
	const r = await ctx.pool.query(
		`select 1 from conferral
		  where subject_kind = 'diff' and subject_id = $1
		    and outcome in ('converged','converged_after_revision') limit 1`,
		[featureId],
	);
	return r.rowCount! > 0;
}

/** Everything a subject has been through, newest first. */
export async function history(ctx: Ctx, kind?: SubjectKind, subjectId?: string, limit = 50) {
	const r = await ctx.pool.query(
		`select id, subject_kind, subject_id, peer, rounds, outcome, resolution,
		        incorporated, lacked, at, actor, git_commit
		   from conferral
		  where ($1::text is null or subject_kind = $1)
		    and ($2::text is null or subject_id = $2)
		  order by at desc limit $3`,
		[kind ?? null, subjectId ?? null, limit],
	);
	return r.rows;
}

/**
 * Where the peer changed the outcome, and where it could not.
 *
 * The first list is the case for the channel; the second is its cost. Reporting
 * only one of them would make this unfalsifiable.
 */
export async function digest(ctx: Ctx) {
	const byOutcome = await ctx.pool.query(
		"select outcome, count(*)::int n from conferral group by outcome order by n desc",
	);
	const moved = await ctx.pool.query(
		`select subject_kind, subject_id, incorporated, at from conferral
		  where outcome = 'converged_after_revision' order by at desc limit 20`,
	);
	const escalated = await ctx.pool.query(
		`select g.id, g.kind, g.question, g.promoted_reason, c.rounds, c.peer_position
		   from gate g join conferral c on c.id = g.conferral_id
		  where g.class = 'hard' and g.status = 'pending' order by g.raised_at asc`,
	);
	const total = byOutcome.rows.reduce((a, r) => a + r.n, 0);
	// Channel choice was folklore until this existed. ask-claude at max effort
	// over two rounds is right for checking a derivation line by line and wrong
	// for deriving an objective from a document that already states it -- and
	// telling those apart needs the measurement, not the argument.
	const byPeer = await ctx.pool.query(
		`select peer, count(*)::int n, sum(rounds)::int rounds,
		        round(avg(duration_ms) / 1000.0)::int avg_seconds,
		        round(max(duration_ms) / 1000.0)::int worst_seconds
		   from conferral where duration_ms is not null
		  group by peer order by avg_seconds desc nulls last`,
	);

	return {
		total,
		by_outcome: byOutcome.rows,
		cost_by_channel: byPeer.rows,
		peer_changed_the_answer: moved.rows,
		could_not_settle: escalated.rows,
		note:
			total === 0
				? "No conferrals recorded. Every judgement in the tracker so far is one model's."
				: "peer_changed_the_answer is the case for the channel; could_not_settle is its cost.",
	};
}
