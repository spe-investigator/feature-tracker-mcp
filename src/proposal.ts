import type { Ctx } from "./store.js";
import { findSimilar } from "./store.js";

/**
 * Derived feature checklists.
 *
 * Defining a goal has to produce something. Oz reads the documentation and the
 * existing features, derives what the goal implies, and the principal accepts
 * or rejects it a page at a time -- rather than being handed an objective and
 * left to invent the work themselves.
 *
 * Two properties do the work:
 *
 * Rejections are kept. "We considered this and said no" is what stops the same
 * candidate being re-derived from the same documents next month; without it,
 * every derivation pass re-proposes everything already declined.
 *
 * Every candidate carries where it came from. A derived list is only useful if
 * the reader can check the derivation instead of redoing it, and a candidate
 * with no source is indistinguishable from one that was invented.
 */

export interface Candidate {
	title: string;
	body?: string;
	kind?: string;
	acceptance?: string;
	priority?: number;
	sourceRef?: string;
}

export async function create(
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
		const id = p.rows[0].id;

		let seq = 0;
		const skipped: { title: string; existing: string }[] = [];
		for (const c of input.candidates) {
			// A candidate that already exists as a feature is not a candidate. Say
			// so rather than making the principal notice it on page three.
			const similar = await findSimilar(ctx, c.title);
			if (similar.length) {
				skipped.push({ title: c.title, existing: similar[0].id });
				continue;
			}
			seq += 1;
			await client.query(
				`insert into proposal_item (proposal_id, seq, title, body, kind, acceptance, priority, source_ref)
				 values ($1,$2,$3,$4,coalesce($5,'feature'),$6,$7,$8)`,
				[id, seq, c.title, c.body ?? null, c.kind ?? null, c.acceptance ?? null, c.priority ?? null, c.sourceRef ?? null],
			);
		}
		await client.query("commit");
		return { proposal: id, candidates: seq, already_tracked: skipped };
	} catch (error) {
		await client.query("rollback").catch(() => undefined);
		throw error;
	} finally {
		client.release();
	}
}

/** One page of undecided candidates. Small by default — a long list is skimmed, not read. */
export async function page(
	ctx: Ctx,
	proposalId: number,
	opts: { page?: number; perPage?: number; includeDecided?: boolean } = {},
) {
	const perPage = opts.perPage ?? 8;
	const pageNo = Math.max(1, opts.page ?? 1);
	const offset = (pageNo - 1) * perPage;

	const where = opts.includeDecided ? "" : "and decision = 'pending'";
	const total = await ctx.pool.query<{ n: number }>(
		`select count(*)::int n from proposal_item where proposal_id = $1 ${where}`,
		[proposalId],
	);
	const rows = await ctx.pool.query(
		`select seq, title, body, kind, acceptance, priority, source_ref, decision, note
		   from proposal_item where proposal_id = $1 ${where}
		  order by seq limit $2 offset $3`,
		[proposalId, perPage, offset],
	);
	const counts = await ctx.pool.query(
		"select decision, count(*)::int n from proposal_item where proposal_id = $1 group by decision",
		[proposalId],
	);

	return {
		proposal: proposalId,
		page: pageNo,
		per_page: perPage,
		remaining: total.rows[0].n,
		pages: Math.max(1, Math.ceil(total.rows[0].n / perPage)),
		tallies: counts.rows,
		items: rows.rows,
	};
}

/**
 * Accept or reject candidates by sequence number.
 *
 * A rejection wants its reason more than an acceptance does: the reason is what
 * a later derivation pass reads to know not to propose it again.
 */
export async function decide(
	ctx: Ctx,
	proposalId: number,
	decisions: { seq: number; decision: "accepted" | "rejected"; note?: string }[],
) {
	let changed = 0;
	for (const d of decisions) {
		const r = await ctx.pool.query(
			`update proposal_item set decision = $3, note = coalesce($4, note), decided_at = now()
			  where proposal_id = $1 and seq = $2 returning seq`,
			[proposalId, d.seq, d.decision, d.note ?? null],
		);
		changed += r.rowCount ?? 0;
	}
	const counts = await ctx.pool.query(
		"select decision, count(*)::int n from proposal_item where proposal_id = $1 group by decision",
		[proposalId],
	);
	return { updated: changed, tallies: counts.rows };
}

/**
 * Turns accepted candidates into real features, in one transaction.
 *
 * Ids are allocated the same way as anywhere else, so nothing about having come
 * from a proposal makes a feature different afterwards -- except that its
 * origin is recorded, which is worth keeping.
 */
export async function commit(ctx: Ctx, proposalId: number, actor?: string) {
	const client = await ctx.pool.connect();
	const created: { id: string; title: string }[] = [];
	try {
		await client.query("begin");
		const p = await client.query<{ goal: string }>("select goal from proposal where id = $1", [proposalId]);
		if (p.rowCount === 0) throw new Error(`No such proposal: ${proposalId}`);

		const items = await client.query<{
			seq: number; title: string; body: string | null; kind: string;
			acceptance: string | null; priority: number | null;
		}>(
			"select seq, title, body, kind, acceptance, priority from proposal_item where proposal_id = $1 and decision = 'accepted' and feature_id is null order by seq",
			[proposalId],
		);

		for (const item of items.rows) {
			const g = await client.query<{ id: number; prefix: string }>(
				"select id, prefix from goal where name = $1",
				[p.rows[0].goal],
			);
			if (g.rowCount === 0) throw new Error(`No such goal: ${p.rows[0].goal}`);

			const seqRow = await client.query<{ seq: number }>(
				"update goal set next_seq = next_seq + 1 where id = $1 returning next_seq - 1 as seq",
				[g.rows[0].id],
			);
			const id = `${g.rows[0].prefix}-${seqRow.rows[0].seq}`;

			await client.query(
				`insert into feature (id, goal_id, seq, title, body, kind, priority, acceptance)
				 values ($1,$2,$3,$4,$5,$6,coalesce($7,100),$8)`,
				[id, g.rows[0].id, seqRow.rows[0].seq, item.title, item.body, item.kind, item.priority, item.acceptance],
			);
			await client.query(
				"update proposal_item set feature_id = $3 where proposal_id = $1 and seq = $2",
				[proposalId, item.seq, id],
			);
			await client.query(
				`insert into feature_event (feature_id, kind, actor, detail, git_commit, git_branch, git_dirty, cwd)
				 values ($1,'from_proposal',$2,$3,$4,$5,$6,$7)`,
				[id, actor ?? "unknown", JSON.stringify({ proposal: proposalId, seq: item.seq }),
				 ctx.git.commit, ctx.git.branch, ctx.git.dirty, ctx.git.root],
			);
			created.push({ id, title: item.title });
		}
		await client.query("commit");

		const rejected = await ctx.pool.query<{ n: number }>(
			"select count(*)::int n from proposal_item where proposal_id = $1 and decision = 'rejected'",
			[proposalId],
		);
		return {
			created: created.length,
			features: created,
			rejected_kept: rejected.rows[0].n,
			note: "Rejected candidates are retained so a later derivation pass does not propose them again.",
		};
	} catch (error) {
		await client.query("rollback").catch(() => undefined);
		throw error;
	} finally {
		client.release();
	}
}

/** Previously rejected titles for a goal — what a new derivation must not re-propose. */
export async function rejected(ctx: Ctx, goal: string) {
	const rows = await ctx.pool.query(
		`select i.title, i.note, p.created_at
		   from proposal_item i join proposal p on p.id = i.proposal_id
		  where p.goal = $1 and i.decision = 'rejected' order by p.created_at desc`,
		[goal],
	);
	return rows.rows;
}

export async function list(ctx: Ctx, goal?: string) {
	const rows = await ctx.pool.query(
		`select p.id, p.goal, p.source, p.created_at,
		        count(i.seq)::int as candidates,
		        count(i.seq) filter (where i.decision = 'pending')::int  as pending,
		        count(i.seq) filter (where i.decision = 'accepted')::int as accepted,
		        count(i.seq) filter (where i.decision = 'rejected')::int as rejected
		   from proposal p left join proposal_item i on i.proposal_id = p.id
		  where ($1::text is null or p.goal = $1)
		  group by p.id order by p.created_at desc`,
		[goal ?? null],
	);
	return rows.rows;
}
