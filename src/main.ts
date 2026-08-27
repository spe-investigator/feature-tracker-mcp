#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import * as backup from "./backup.js";
import { closeAll } from "./db.js";
import * as confer from "./confer.js";
import * as gaps from "./gaps.js";
import * as manage from "./manage.js";
import * as scan from "./scan.js";
import * as derive from "./derive.js";
import * as stash from "./stash.js";
import * as store from "./store.js";
import * as study from "./study.js";
import * as work from "./worker.js";

const server = new McpServer({ name: "feature-tracker", version: "0.1.0" });

function result(value: unknown, isError = false): CallToolResult {
	const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
	return { content: [{ type: "text", text }], isError };
}

/**
 * Every tool resolves its context from cwd, so a worktree gets the tree it is
 * actually in. The tracker database itself is shared across a project's
 * worktrees -- tracks are meant to see each other's features; that is the whole
 * point of cross-track collision detection.
 */
const CWD = z
	.string()
	.optional()
	.describe(
		"Directory identifying the project and the tree. Defaults to this session's working directory, which in a git worktree is that worktree.",
	);

async function withCtx<T>(cwd: string | undefined, fn: (ctx: store.Ctx) => Promise<T>) {
	const ctx = await store.contextFor(cwd ?? process.cwd());
	// A call arriving from a worker's own worktree is proof that worker is alive.
	// Taking liveness from that, rather than from an explicit worker_heartbeat,
	// is what stops a busy worker being reported stale -- see touchByTree.
	await work.touchByTree(ctx, ctx.git.root);
	return fn(ctx);
}

function fail(error: unknown): CallToolResult {
	return result(error instanceof Error ? error.message : String(error), true);
}


/**
 * The record of an exchange with a peer model, required before oz accepts work
 * product. Every field is one a caller could fabricate, so none of them prove
 * the conferral happened -- what they do is make the shortcut explicit and
 * leave it on the record where the principal can find it.
 */
const CONFERRAL = z
	.object({
		peer: z
			.string()
			.optional()
			.describe(
				"Which channel: chatgpt, claude-hard, deepseek. Defaults to chatgpt, and chatgpt is almost always right — it reads the files itself in one pass. claude-hard runs at max effort over two rounds with a 600s timeout PER ROUND, so reach for it only when a derivation needs checking line by line, and pass rounds:1 unless the second pass is the point.",
			),
		thread_id: z.string().optional().describe("The peer thread, so the exchange stays resumable and auditable."),
		rounds: z
			.number()
			.int()
			.min(1)
			.describe(
				"How many exchanges it took. One round is a single shot and rarely settles anything real; the cap is a setting, and hitting it means stalemate, not persistence.",
			),
		outcome: z
			.enum(["converged", "converged_after_revision", "stalemate", "regression", "unresolved_context"])
			.describe(
				"How the loop ended. converged: same place. converged_after_revision: the peer moved you and you APPLIED the change. stalemate: circling. regression: a round contradicted what both had settled earlier. unresolved_context: it named something it needed that could not be supplied. The last three do not settle anything — raise a gate with them instead.",
			),
		asked: z
			.string()
			.describe(
				"The framing you put to the peer, verbatim — not a summary of it. This is where steering hides: a peer fed a leading question agrees, and without the framing on record that is indistinguishable from independent agreement.",
			),
		claude_position: z.string().optional().describe("What you held going in."),
		peer_position: z.string().describe("What the peer actually said, including where it still disagrees."),
		resolution: z.string().optional().describe("What the pair settled on. Required when the outcome converged."),
		incorporated: z
			.string()
			.optional()
			.describe(
				"What you changed as a result. Required after a revision — and the artifact being recorded in this same call should already reflect it. Feedback logged beside an unchanged draft changes nothing.",
			),
		lacked: z
			.string()
			.optional()
			.describe("What the peer said it was missing, in its own words. The tell for a thin brief."),
		duration_ms: z
			.number()
			.int()
			.optional()
			.describe(
				"Wall clock the exchange took, in milliseconds. Record it — channel choice stays folklore until the cost is measured, and confer_digest reports it per channel.",
			),
		actor: z.string().optional(),
	})
	.optional();

server.registerTool(
	"feature_propose",
	{
		description:
			"Record a feature, guardrail, schema change, risk or mitigation so it is not lost. " +
			"The goal is created if it does not exist, and the id is allocated atomically by the " +
			"database, so concurrent sessions cannot collide on a number. Only record what would " +
			"otherwise be lost, is actionable, and is not already tracked -- check feature_list first.",
		inputSchema: {
			goal: z.string().describe("Grouping, e.g. 'DIP'. Created on first use; becomes the id prefix."),
			title: z.string().describe("One line, specific enough to act on."),
			body: z.string().optional().describe("Why it is needed and what done looks like."),
			kind: z
				.enum(["feature", "guardrail", "schema", "risk", "mitigation", "data_source", "decision"])
				.optional()
				.describe("Defaults to feature."),
			priority: z.number().int().optional().describe("Lower runs first. Defaults to 100."),
			actor: z.string().optional().describe("Who proposed it: claude, chat, or user."),
			force: z
				.boolean()
				.optional()
				.describe(
					"Record even if similar items already exist. Without it, a propose that looks like a duplicate returns the candidates instead of inserting, so near-identical rows do not accumulate.",
				),
			cwd: CWD,
		},
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) =>
				result(await store.propose(ctx, { ...a })),
			);
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"feature_list",
	{
		description:
			"List tracked items, lowest priority number first. Use before proposing, to avoid duplicates.",
		inputSchema: {
			status: z.enum(["proposed", "agreed", "in_progress", "done", "dropped"]).optional(),
			goal: z.string().optional(),
			kind: z.enum(["feature", "guardrail", "schema", "risk", "mitigation", "data_source", "decision"]).optional(),
			limit: z.number().int().positive().optional(),
			cwd: CWD,
		},
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) => result(await store.list(ctx, a)));
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"feature_update",
	{
		description:
			"Change a tracked item: status, title, body or priority. Every change is recorded in the " +
			"append-only history, stamped with the git commit it was made against.",
		inputSchema: {
			id: z.string().describe("e.g. DIP-17"),
			status: z.enum(["proposed", "agreed", "in_progress", "done", "dropped"]).optional(),
			title: z.string().optional(),
			body: z.string().optional(),
			priority: z.number().int().optional(),
			acceptance: z.string().optional().describe("What done looks like, concretely enough to test."),
			note: z.string().optional().describe("Why it changed."),
			actor: z.string().optional(),
			cwd: CWD,
		},
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) => result(await store.update(ctx, a.id, a)));
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"feature_history",
	{
		description:
			"The append-only record: what changed, when, by whom, and against which git commit. " +
			"This is the audit trail that replaces git history for the tracker itself.",
		inputSchema: {
			id: z.string().optional().describe("Omit for the whole project."),
			limit: z.number().int().positive().optional(),
			cwd: CWD,
		},
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) => result(await store.history(ctx, a.id, a.limit)));
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"gate_raise",
	{
		description:
			"Raise a decision the working session must not take alone: an architectural choice, an " +
			"install, a spend, or anything irreversible. The session should stop and wait -- this is " +
			"how 'this costs $40, are you good with that' becomes a queued question rather than a " +
			"message someone had to be present to catch.",
		inputSchema: {
			kind: z.enum(["architectural", "install", "spend", "irreversible"]),
			question: z.string().describe("The decision, asked so it can be answered yes or no."),
			context: z.string().optional().describe("What it unblocks, and what happens either way."),
			cost_usd: z.number().optional().describe("For spend gates."),
			goal: z.string().optional().describe("Which goal this blocks."),
			blocks: z
				.array(z.string())
				.optional()
				.describe("Feature ids stalled by this. Age plus what it blocks is what makes a gate urgent."),
			options: z
				.string()
				.optional()
				.describe("The alternatives, stated so they can be chosen between."),
			conferral: CONFERRAL.describe(
				"Required for soft gates (architectural, install): they are forks two specialists settle, " +
					"so raising one without having conferred is refused. A converged conferral closes the " +
					"gate without troubling the principal; a stalemate or regression promotes it to them with " +
					"both positions attached. spend and irreversible gates are always the principal's and this " +
					"is optional on them.",
			),
			recommendation: z
				.string()
				.optional()
				.describe(
					"What you would do, and why. A gate that only asks gets deferred; one that recommends can be answered in seconds.",
				),
			actor: z.string().optional(),
			cwd: CWD,
		},
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) =>
				result(await store.raiseGate(ctx, { ...a, costUsd: a.cost_usd })),
			);
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"gate_list",
	{
		description: "Decisions awaiting a human. Read-only; costs no work.",
		inputSchema: {
			status: z.enum(["pending", "approved", "rejected", "all"]).optional(),
			cwd: CWD,
		},
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) => result(await store.listGates(ctx, a.status)));
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"gate_decide",
	{
		description: "Approve or reject a pending gate, unblocking the session that raised it.",
		inputSchema: {
			id: z.number().int(),
			decision: z.enum(["approved", "rejected"]),
			note: z.string().optional(),
			cwd: CWD,
		},
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) =>
				result(await store.decideGate(ctx, a.id, a.decision, a.note)),
			);
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"tracker_status",
	{
		description:
			"Counts by status and goal, pending gates, and which database and tree were read. " +
			"Progress is two numbers -- done and tracked -- never a ratio: the denominator growing " +
			"means real work was found, and a percentage would report that as regression.",
		inputSchema: { cwd: CWD },
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) => result(await store.summary(ctx)));
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"goal_list",
	{
		description:
			"Categories with their priority, parallelism cap, and item counts. Every feature must " +
			"belong to one — an uncategorised item is one nobody picks up. Check here before " +
			"proposing, so a near-duplicate goal is not created alongside an existing one.",
		inputSchema: { cwd: CWD },
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) => result(await manage.listGoals(ctx)));
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"goal_set",
	{
		description:
			"Set a goal's priority and how many of its features may be worked at once. " +
			"Parallelism is capped per goal rather than by token budget: the limit that matters " +
			"is how many things are changing simultaneously.",
		inputSchema: {
			name: z.string(),
			priority: z.number().int().optional().describe("Lower is worked first."),
			max_parallel: z.number().int().positive().optional(),
			cwd: CWD,
		},
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) =>
				result(await manage.setGoal(ctx, a.name, { priority: a.priority, maxParallel: a.max_parallel })),
			);
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"goal_prune",
	{
		description:
			"List categories holding no features, and optionally remove them. Defaults to a dry run: " +
			"a goal with work is never removed, and Miscellaneous is always kept.",
		inputSchema: {
			apply: z.boolean().optional().describe("Omit for a dry run."),
			cwd: CWD,
		},
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) => result(await manage.pruneGoals(ctx, a.apply ?? false)));
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"feature_link",
	{
		description:
			"Record that one feature depends on another. Priority order is meaningless without this: " +
			"the highest-priority item may be blocked, and handing it to a worker wastes the worker.",
		inputSchema: {
			id: z.string().describe("The dependent feature, e.g. DIP-20"),
			depends_on: z.string().describe("What it waits for, e.g. DIP-19"),
			note: z.string().optional(),
			cwd: CWD,
		},
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) => result(await manage.link(ctx, a.id, a.depends_on, a.note)));
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"feature_unlink",
	{
		description: "Remove a dependency between two features.",
		inputSchema: { id: z.string(), depends_on: z.string(), cwd: CWD },
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) => result(await manage.unlink(ctx, a.id, a.depends_on)));
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"feature_ready",
	{
		description:
			"What can be worked right now: not done, nothing it depends on outstanding, and no gate " +
			"open on it — in goal-priority then feature-priority order. This is what a worker pulls from. " +
			"Returns skipped_pending_a_gate ALONGSIDE the ready list: a gate clears only when the " +
			"principal answers it, so the worker skips those and works the rest rather than stalling a " +
			"whole goal on one question — but it must SAY SO out loud, because silently working around " +
			"a blocked item looks exactly like having finished the goal.",
		inputSchema: {
			goal: z.string().optional(),
			limit: z.number().int().positive().optional(),
			cwd: CWD,
		},
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) => result(await manage.ready(ctx, a.goal, a.limit)));
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"feature_blocked",
	{
		description: "What is waiting, and on what. The mirror of feature_ready.",
		inputSchema: { goal: z.string().optional(), cwd: CWD },
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) => result(await manage.blocked(ctx, a.goal)));
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"parity_set",
	{
		description:
			"Record whether a feature is covered in one dimension — code, unit tests, functional " +
			"tests, documentation, builds, infrastructure. Work is only done when it is done in " +
			"every dimension; tracking code alone lets the rest drift silently.",
		inputSchema: {
			id: z.string(),
			dimension: z.enum([
				"code",
				"tests_unit",
				"tests_functional",
				"documentation",
				"screens",
				"builds",
				"infrastructure",
				"features",
			]),
			state: z.enum(["unknown", "missing", "partial", "satisfied", "not_applicable"]),
			detail: z.string().optional().describe("What was checked, and how."),
			actor: z.string().optional(),
			cwd: CWD,
		},
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) =>
				result(await manage.setParity(ctx, a.id, a.dimension, a.state, a.detail, a.actor)),
			);
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"parity_gaps",
	{
		description:
			"Coverage by dimension: how many features are unknown, missing, partial or satisfied. " +
			"The cheap probe's target list — it decides where to spend effort, and is not itself the fix.",
		inputSchema: { goal: z.string().optional(), cwd: CWD },
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) => result(await manage.parityGaps(ctx, a.goal)));
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"parity_scan",
	{
		description:
			"Run the cheap probe for one dimension across every feature and record the result. " +
			"parity_gaps only reads; this is what makes the states real. A probe decides where to " +
			"spend effort and is not itself the fix, so it is deliberately narrow: it records what " +
			"was checked in each row's detail, because 'the id is not mentioned' must never be " +
			"mistaken for 'the work is not done'. Probes exist for documentation and code; the " +
			"others need a real check — a build, an applied migration — rather than a reference search.",
		inputSchema: {
			dimension: z.enum(["documentation", "code"]),
			actor: z.string().optional(),
			cwd: CWD,
		},
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) =>
				result(await scan.scanDimension(ctx, a.dimension, a.actor)),
			);
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"feature_claim",
	{
		description:
			"Take a feature to work on, if nobody else holds it. The claim is a LEASE with an expiry, " +
			"not a flag: a worker that dies holding a flag blocks its feature forever, whereas a lease " +
			"runs out and the work returns to the pool. Claim before starting, or two workers take the " +
			"same item and you find out via a merge conflict.",
		inputSchema: {
			id: z.string(),
			worker: z.string().describe("Who is taking it — the worker or session name."),
			lease_minutes: z.number().int().positive().optional(),
			cwd: CWD,
		},
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) =>
				result(await work.claim(ctx, a.id, a.worker, a.lease_minutes)),
			);
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"feature_release",
	{
		description: "Give up a claim, returning the feature to the pool.",
		inputSchema: { id: z.string(), worker: z.string(), cwd: CWD },
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) => result(await work.release(ctx, a.id, a.worker)));
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"worker_heartbeat",
	{
		description:
			"Report that a worker is alive and extend its leases. Silence is what 'stale' means, so a " +
			"worker that stops heartbeating has its claims expire and its work picked up by someone else. " +
			"Call this every few minutes while working.",
		inputSchema: {
			worker: z.string(),
			goal: z.string().optional(),
			session_id: z.string().optional(),
			worktree: z.string().optional(),
			cwd: CWD,
		},
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) =>
				result(
					await work.heartbeat(ctx, a.worker, {
						goal: a.goal,
						sessionId: a.session_id,
						worktree: a.worktree,
					}),
				),
			);
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"worker_list",
	{
		description:
			"Workers, how long since each was heard from, whether it is stale, and how many features it " +
			"holds. An idle worker and a working one look identical without this.",
		inputSchema: { cwd: CWD },
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) => result(await work.workers(ctx)));
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"directive_issue",
	{
		description:
			"Broadcast stop, pause, resume or rescan to every worker. Broadcast rather than addressed, " +
			"so a worker that starts after the directive was issued still sees it — the case a " +
			"point-to-point message silently misses. Scope it to a goal, or omit for all.",
		inputSchema: {
			kind: z.enum(["stop", "pause", "resume", "rescan"]),
			scope: z.string().optional().describe("Category name, or omit for every worker."),
			note: z.string().optional(),
			actor: z.string().optional(),
			cwd: CWD,
		},
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) =>
				result(await work.directive(ctx, a.kind, { scope: a.scope, note: a.note, actor: a.actor })),
			);
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"directive_poll",
	{
		description:
			"Directives this worker has not acknowledged. Poll between units of work and obey what comes " +
			"back: stop means finish the current step and stop, pause means stop and wait for resume.",
		inputSchema: { worker: z.string(), goal: z.string().optional(), cwd: CWD },
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) =>
				result(await work.pendingDirectives(ctx, a.worker, a.goal)),
			);
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"directive_ack",
	{
		description: "Acknowledge a directive so it stops being returned to this worker.",
		inputSchema: { id: z.number().int(), worker: z.string(), cwd: CWD },
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) => result(await work.ackDirective(ctx, a.id, a.worker)));
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"standup",
	{
		description:
			"Cross-track state in one call: counts, blocked, pending gates, worker liveness, and every " +
			"worktree's uncommitted work. Reads working trees, not just commits — measured on this " +
			"project, every worktree reported zero commits ahead while two held real uncommitted work, " +
			"so a standup built on git history alone calls active tracks idle.",
		inputSchema: { cwd: CWD },
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) => result(await work.standup(ctx)));
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"study_open",
	{
		description:
			"Open an investigation whose deliverable is a document and a decision, not code. Use when a " +
			"question needs real analysis before anything can sensibly be built — whether an effect is " +
			"real, which of two designs survives contact with the data, whether something is worth doing " +
			"at all. A study is NOT a feature: it has no acceptance criteria, and it may correctly " +
			"conclude 'do not build this'.",
		inputSchema: {
			question: z.string().describe("The question, stated so it can actually be answered."),
			context: z.string().optional().describe("What prompted it, and what decision waits on it."),
			actor: z.string().optional(),
			cwd: CWD,
		},
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) => result(await study.open(ctx, a)));
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"study_list",
	{
		description:
			"Studies with what each spawned, killed or informed. Check before opening one — an " +
			"already-answered question does not need answering twice.",
		inputSchema: {
			status: z.enum(["open", "in_progress", "concluded", "abandoned", "all"]).optional(),
			cwd: CWD,
		},
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) => result(await study.list(ctx, a.status)));
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"study_show",
	{
		description: "One study and every feature it touched — the provenance view.",
		inputSchema: { id: z.string(), cwd: CWD },
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) => result(await study.show(ctx, a.id)));
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"study_conclude",
	{
		description:
			"Record a study's recommendation and the document it produced. 'Do not build this' is a " +
			"successful conclusion, not a failure; so is 'abandoned' when the question stopped mattering. " +
			"Link the features it spawned or killed with study_outcome before concluding.",
		inputSchema: {
			id: z.string(),
			recommendation: z.string().describe("What to do, and why. State it even if the answer is 'do nothing'."),
			document_path: z.string().optional().describe("The write-up, e.g. docs/price_lead_study.md"),
			status: z.enum(["concluded", "abandoned"]).optional(),
			actor: z.string().optional(),
			cwd: CWD,
		},
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) =>
				result(
					await study.conclude(ctx, a.id, {
						recommendation: a.recommendation,
						documentPath: a.document_path,
						status: a.status,
						actor: a.actor,
					}),
				),
			);
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"study_outcome",
	{
		description:
			"Record that a study spawned, killed or informed a feature. 'killed' matters as much as " +
			"'spawned': a study that closes work off is doing its job, and without the link the reason a " +
			"feature was dropped disappears — leaving it to be re-proposed by someone who never saw the study.",
		inputSchema: {
			study_id: z.string(),
			feature_id: z.string(),
			relation: z.enum(["spawned", "killed", "informed"]),
			note: z.string().optional(),
			cwd: CWD,
		},
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) =>
				result(await study.outcome(ctx, a.study_id, a.feature_id, a.relation, a.note)),
			);
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"study_status",
	{
		description: "Move a study between open, in_progress, concluded and abandoned.",
		inputSchema: {
			id: z.string(),
			status: z.enum(["open", "in_progress", "concluded", "abandoned"]),
			cwd: CWD,
		},
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) => result(await study.setStatus(ctx, a.id, a.status)));
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"checkpoint",
	{
		description:
			"Record everything agreed in one design session, in a single transaction. A design " +
			"conversation produces features, risks, data sources and decisions together and they only " +
			"make sense together; recording them one call at a time leaves a half-captured design if " +
			"anything fails, and nothing afterwards can tell which rows came from that sitting. " +
			"Duplicates are reported rather than skipped or forced — being told 'three of your fourteen " +
			"already exist' is information the design session should see.",
		inputSchema: {
			items: z
				.array(
					z.object({
						goal: z.string().describe("Which goal this belongs to. Created if new."),
						title: z.string(),
						body: z.string().optional(),
						kind: z
							.enum([
								"feature",
								"guardrail",
								"schema",
								"risk",
								"mitigation",
								"data_source",
								"decision",
							])
							.optional(),
						priority: z.number().int().optional(),
						acceptance: z.string().optional().describe("What done looks like, concretely enough to test."),
					}),
				)
				.min(1)
				.describe("Everything the session agreed on — not just the features."),
			goal: z.string().optional().describe("The goal the session was about, if it was about one."),
			note: z.string().optional().describe("What the session concluded, in a sentence or two."),
			actor: z.string().optional(),
			conferral: CONFERRAL.describe(
				"Required. One conferral for the sitting. A design is argued as a whole — whether the pieces fit, what it left out — not item by item.",
			),
			cwd: CWD,
		},
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) =>
				result(
					await store.checkpoint(ctx, a.items, {
						goal: a.goal,
						note: a.note,
						actor: a.actor,
						conferral: a.conferral,
					}),
				),
			);
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"goal_refine",
	{
		description:
			"Record a goal's objective after a refinement session with the principal. A goal carrying " +
			"only a name and a priority is a filing label: nothing in it says what is being attempted, " +
			"so a worker cannot judge whether a feature actually serves it. Do NOT call this mid-" +
			"discussion — record once, when consensus is reached.",
		inputSchema: {
			name: z.string(),
			objective: z
				.string()
				.optional()
				.describe("What is actually being achieved, in the principal's terms, not the code's."),
			rationale: z.string().optional().describe("Why it matters, and what happens if it is not done."),
			done_means: z
				.string()
				.optional()
				.describe("How anyone can tell the goal is finished rather than merely worked on."),
			non_goals: z
				.string()
				.optional()
				.describe(
					"What is deliberately excluded. The part people skip and the part that matters: goal drift is rarely someone pursuing the wrong objective, it is someone pursuing a defensible neighbouring one.",
				),
			constraints: z.string().optional().describe("What must hold — budget, latency, compatibility."),
			doc_ref: z
				.string()
				.optional()
				.describe(
					"Where the objective was lifted from — file plus heading, e.g. \"docs/feature_tracking.md#go-live-gates-glg\". Record it even when the document was thin, so a later reader can tell a lifted objective from an invented one, and so the next pass reads one section instead of re-grepping the whole file.",
				),
			status: z.enum(["active", "paused", "achieved", "abandoned"]).optional(),
			priority: z.number().int().optional().describe("Lower is worked first."),
			actor: z.string().optional(),
			cwd: CWD,
		},
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) =>
				result(
					await manage.refineGoal(ctx, a.name, {
						objective: a.objective,
						rationale: a.rationale,
						doneMeans: a.done_means,
						nonGoals: a.non_goals,
						constraints: a.constraints,
						docRef: a.doc_ref,
						status: a.status,
						priority: a.priority,
						actor: a.actor,
					}),
				),
			);
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"goal_show",
	{
		description:
			"One goal in full — objective, what done means, what is explicitly excluded, constraints — " +
			"with its item counts. A worker should read this before starting, so it can tell whether " +
			"what it is about to build actually serves the goal.",
		inputSchema: { name: z.string(), cwd: CWD },
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) => result(await manage.showGoal(ctx, a.name)));
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"goal_unrefined",
	{
		description:
			"Goals with no objective or no definition of done, ordered by how much work they already " +
			"hold. These cannot be reasoned about: work under them is being ordered without anything " +
			"saying what it is for. Refine the ones holding the most first. Each row carries its doc_ref where one is known, so the refine pass reads that section rather than searching the tracker markdown for it once per goal.",
		inputSchema: { cwd: CWD },
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) => result(await manage.unrefinedGoals(ctx)));
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"study_design",
	{
		description:
			"Record the method agreed with the principal, BEFORE execution. This is pre-registration " +
			"and it is the point of the design phase: a method chosen after seeing the data can be " +
			"selected — consciously or not — for the answer it produces. Call this once, at consensus, " +
			"and do not execute a study that has no method recorded. Revising a method later is allowed " +
			"and is counted, because a silently revised method is indistinguishable from a fitted one.",
		inputSchema: {
			id: z.string(),
			method: z
				.string()
				.describe("How the question will actually be answered — the data, the comparison, the unit."),
			decisive_evidence: z
				.string()
				.optional()
				.describe("What result would settle it, in either direction, agreed in advance."),
			falsifier: z
				.string()
				.optional()
				.describe(
					"What would show the expected answer is wrong. A study with no stated way to be wrong is advocacy with citations.",
				),
			actor: z.string().optional(),
			conferral: CONFERRAL.describe(
				"Required. The peer DRAFTS here rather than checks. A method is attacked best by whoever did not write it, and the falsifier is the part a single reasoner is least able to test, because it asks how its own expected answer could be wrong.",
			),
			cwd: CWD,
		},
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) =>
				result(
					await study.design(ctx, a.id, {
						method: a.method,
						decisiveEvidence: a.decisive_evidence,
						falsifier: a.falsifier,
						actor: a.actor,
						conferral: a.conferral,
					}),
				),
			);
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"goal_define",
	{
		description:
			"Create a goal that does not exist yet, at the END of a definition session. The name comes " +
			"out of the conversation rather than going into it — nobody should have to invent an " +
			"identifier before working out what the thing is. Follow immediately with goal_refine to " +
			"record its objective. Check goal_list first: a near-duplicate goal fragments the queue.",
		inputSchema: { name: z.string(), cwd: CWD },
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) => result(await manage.defineGoal(ctx, a.name)));
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"goal_membership",
	{
		description:
			"Everything filed under a goal, for re-testing membership once its objective is agreed. " +
			"Imported features inherited their goal from which document heading they sat under — a " +
			"filing location, not a judgement that the item serves the objective, because at import " +
			"time there was no objective to test against. Run this after refining a goal that already " +
			"holds work.",
		inputSchema: { name: z.string(), cwd: CWD },
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) => result(await manage.goalMembership(ctx, a.name)));
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"feature_reassign",
	{
		description:
			"Move a feature to a different goal. The id never changes, so anything citing it in a " +
			"commit message or worktree name still resolves; the move is recorded in the history with " +
			"its reason. Use when a refined objective shows an item does not belong where it was filed.",
		inputSchema: {
			id: z.string(),
			goal: z.string().describe("The goal it should belong to."),
			note: z.string().optional().describe("Why it does not belong where it was."),
			actor: z.string().optional(),
			cwd: CWD,
		},
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) =>
				result(await manage.reassign(ctx, a.id, a.goal, a.note, a.actor)),
			);
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"gate_queue",
	{
		description:
			"Every pending decision, oldest first, shaped to be answered in one sitting rather than as " +
			"interruptions. Carries age, what each gate blocks, the options and the raiser's " +
			"recommendation — a gate that only asks is a gate that gets deferred. Use this for the " +
			"periodic question round; it records that each gate was put to the principal.",
		inputSchema: {
			goal: z.string().optional().describe("Limit to one goal's gates."),
			cwd: CWD,
		},
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) => result(await store.gateQueue(ctx, a.goal)));
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"gate_decide_batch",
	{
		description:
			"Answer several gates at once, after a question round. Each decision applies independently " +
			"and is reported separately: answering nine of eleven is a normal outcome, and one bad id " +
			"must not throw away eight good answers.",
		inputSchema: {
			answers: z
				.array(
					z.object({
						id: z.number().int(),
						decision: z.enum(["approved", "rejected"]),
						note: z.string().optional().describe("The reasoning, which outlives the decision."),
					}),
				)
				.min(1),
			cwd: CWD,
		},
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) => result(await store.decideGates(ctx, a.answers)));
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"derive_features",
	{
		description:
			"Derive a feature checklist for a goal from the documentation and existing features, and put " +
			"it straight in the backlog at 'proposed' — recorded, not yet agreed. Defining a goal must " +
			"produce work, not just an objective. Call project_boundaries FIRST: re-proposing something " +
			"already refused wastes a review round and teaches the principal that the queue does not learn. " +
			"Candidates matching an existing feature are reported rather than created.",
		inputSchema: {
			goal: z.string(),
			candidates: z
				.array(
					z.object({
						title: z.string(),
						body: z.string().optional(),
						kind: z
							.enum(["feature", "guardrail", "schema", "risk", "mitigation", "data_source", "decision"])
							.optional(),
						acceptance: z.string().optional(),
						priority: z.number().int().optional(),
						source_ref: z
							.string()
							.optional()
							.describe("Where this came from — a doc section, feature id or file, so the derivation can be checked rather than redone."),
					}),
				)
				.min(1),
			source: z.string().optional().describe("What was read to derive these."),
			note: z.string().optional(),
			actor: z.string().optional(),
			cwd: CWD,
		},
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) =>
				result(await derive.derive(ctx, {
					goal: a.goal,
					candidates: a.candidates.map((c) => ({ ...c, sourceRef: c.source_ref })),
					source: a.source, note: a.note, actor: a.actor,
				})),
			);
		} catch (e) { return fail(e); }
	},
);

server.registerTool(
	"derive_page",
	{
		description:
			"A page of a derivation still awaiting review. Deliberately small — a long list gets " +
			"skimmed, and a skimmed checklist is worse than none because it looks reviewed.",
		inputSchema: {
			id: z.number().int(),
			page: z.number().int().positive().optional(),
			per_page: z.number().int().positive().optional().describe("Default 8."),
			include_decided: z.boolean().optional(),
			cwd: CWD,
		},
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) =>
				result(await derive.page(ctx, a.id, { page: a.page, perPage: a.per_page, includeDecided: a.include_decided })),
			);
		} catch (e) { return fail(e); }
	},
);

server.registerTool(
	"derive_review",
	{
		description:
			"Review backlogged features: promote to 'agreed', reassign, or drop. Rejection means two " +
			"different things — 'wrong_goal' is a routing error and the feature is still wanted, so it " +
			"is MOVED not dropped; 'not_wanted' is a decision about the project. A rejection REQUIRES a " +
			"rationale: accumulated rationales are how the project defines what it is not, and 'no' " +
			"without a reason cannot be reasoned from.",
		inputSchema: {
			decisions: z
				.array(
					z.object({
						id: z.string(),
						decision: z.enum(["accepted", "rejected"]),
						reason: z
							.enum(["wrong_goal", "not_wanted", "duplicate", "unclear", "superseded"])
							.optional(),
						reroute_goal: z.string().optional().describe("Required with reason 'wrong_goal'."),
						rationale: z
							.string()
							.optional()
							.describe("Required when rejecting. WHY — this becomes part of the project's negative definition."),
						note: z.string().optional(),
					}),
				)
				.min(1),
			actor: z.string().optional(),
			cwd: CWD,
		},
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) =>
				result(await derive.review(ctx, a.decisions.map((d) => ({ ...d, rerouteGoal: d.reroute_goal })), a.actor)),
			);
		} catch (e) { return fail(e); }
	},
);

server.registerTool(
	"project_boundaries",
	{
		description:
			"What this project is NOT: goals' stated non-goals, plus every refusal with its reasoning. " +
			"The accumulated negative definition — boundaries nobody wrote into a goal statement but " +
			"which were decided one refusal at a time. Read before deriving or proposing anything.",
		inputSchema: { goal: z.string().optional(), cwd: CWD },
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) => result(await derive.boundaries(ctx, a.goal)));
		} catch (e) { return fail(e); }
	},
);

server.registerTool(
	"derive_list",
	{
		description: "Derivations and how far each review has got.",
		inputSchema: { goal: z.string().optional(), cwd: CWD },
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) => result(await derive.list(ctx, a.goal)));
		} catch (e) { return fail(e); }
	},
);

server.registerTool(
	"goal_refine_batch",
	{
		description:
			"Refine several goals in one call. Drafting is derivable from each goal's own " +
			"documentation, so the expensive part is the handful of genuine decisions, not a sitting " +
			"per goal. Read the source document ONCE and slice it by heading — re-reading it per " +
			"goal is the same file four times. Draft the lot, record the lot with doc_ref so the " +
			"next pass has a pointer instead of a search, and raise the questions that remain as gates.",
		inputSchema: {
			goals: z
				.array(
					z.object({
						name: z.string(),
						objective: z.string().optional(),
						rationale: z.string().optional(),
						done_means: z.string().optional(),
						non_goals: z.string().optional(),
						constraints: z.string().optional(),
						priority: z.number().int().optional(),
						doc_ref: z.string().optional().describe(
							"Where the objective was lifted from — file plus heading, e.g. \"docs/feature_tracking.md#go-live-gates-glg\". Record it even when the document was thin, so a later reader can tell a lifted objective from an invented one, and so the next pass reads one section instead of re-grepping the whole file.",
						),
					}),
				)
				.min(1),
			actor: z.string().optional(),
			conferral: CONFERRAL.describe(
				"Required. ONE conferral and ONE peer call for the whole batch — not one per goal, which multiplies the wall clock by the batch size and asks a worse question each time. The pair argues about the SET of objectives — whether they overlap, whether one swallows another — and that argument does not decompose into one review per goal.",
			),
			cwd: CWD,
		},
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) =>
				result(
					await manage.refineGoals(
						ctx,
						a.goals.map((g) => ({
							name: g.name,
							objective: g.objective,
							rationale: g.rationale,
							doneMeans: g.done_means,
							nonGoals: g.non_goals,
							constraints: g.constraints,
							priority: g.priority,
							docRef: g.doc_ref,
						})),
						a.actor,
						a.conferral,
					),
				),
			);
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"feature_refine_batch",
	{
		description:
			"Set acceptance criteria on many features at once. Most are derivable from the body, the " +
			"code and the docs, so doing them one at a time spends a round trip per item on work that " +
			"needed no decision. Anything genuinely undecidable should become a gate rather than a guess.",
		inputSchema: {
			items: z
				.array(
					z.object({
						id: z.string(),
						acceptance: z.string().optional().describe("What done looks like, concretely enough to test."),
						body: z.string().optional(),
						priority: z.number().int().optional(),
						note: z.string().optional(),
					}),
				)
				.min(1),
			actor: z.string().optional(),
			conferral: CONFERRAL.describe(
				"Required. ONE conferral and ONE peer call for the whole batch, not one per feature. Acceptance criteria are argued as a set — whether they are testable, whether they would let a worker call something done that is not.",
			),
			cwd: CWD,
		},
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) => result(await manage.refineFeatures(ctx, a.items, a.actor, a.conferral)));
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"feature_unrefined",
	{
		description:
			"Open features with no acceptance criteria — the work list for a refine pass. Until a " +
			"feature says what done looks like, 'done' is whoever-built-it's opinion.",
		inputSchema: {
			goal: z.string().optional(),
			limit: z.number().int().positive().optional(),
			cwd: CWD,
		},
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) => result(await manage.unrefinedFeatures(ctx, a.goal, a.limit)));
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"db_backup",
	{
		description:
			"Dump the project's tracker to .oz/backups and verify it. Take one before any bulk change — " +
			"a refine pass, a restore, a migration. A dump restores anywhere, unlike a copy of the data " +
			"directory, and the dump is checked before being reported as a backup: an unverified backup " +
			"is a file, not a backup.",
		inputSchema: {
			label: z.string().optional().describe("Why it was taken, e.g. 'pre-refine'."),
			cwd: CWD,
		},
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) => result(await backup.backup(ctx, a.label)));
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"db_backups",
	{
		description: "Backups on disk, newest first.",
		inputSchema: { cwd: CWD },
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) => result(await backup.list(ctx)));
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"db_restore",
	{
		description:
			"Restore a backup over the live tracker. DESTRUCTIVE and irreversible: it takes a safety " +
			"backup first and refuses without confirm: true. Restoring the wrong file over a working " +
			"tracker is the mistake with no undo.",
		inputSchema: {
			name: z.string().describe("The backup filename, from db_backups."),
			confirm: z.boolean().describe("Must be true. This overwrites everything currently tracked."),
			cwd: CWD,
		},
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) => result(await backup.restore(ctx, a.name, a.confirm)));
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"confer_record",
	{
		description:
			"Record an exchange with a peer model as its own act. Use for a diff review before a " +
			"feature is marked done — a worker cannot both review its own work and close it in one " +
			"call, so the review has to exist first — and for any conferral worth keeping that is not " +
			"attached to another write. The subject must already exist.",
		inputSchema: {
			subject_kind: z
				.enum(["goal", "feature", "gate", "study", "checkpoint", "diff"])
				.describe("'diff' is the code review that gates a feature reaching done."),
			subject_id: z.string().describe("The feature id, goal name, study id, or gate id it concerns."),
			conferral: CONFERRAL,
			cwd: CWD,
		},
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) => {
				const c = await confer.validate(ctx, a.conferral, "Recording a conferral");
				const id = await confer.record(ctx.pool, ctx, a.subject_kind, a.subject_id, c);
				return result({ id, subject: `${a.subject_kind}:${a.subject_id}`, outcome: c.outcome });
			});
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"confer_history",
	{
		description:
			"What a subject has been through with a peer, newest first. Omit both filters for the " +
			"whole project. Read this before re-litigating something — an argument already had and " +
			"settled is on the record here.",
		inputSchema: {
			subject_kind: z.enum(["goal", "feature", "gate", "study", "checkpoint", "diff"]).optional(),
			subject_id: z.string().optional(),
			limit: z.number().int().optional(),
			cwd: CWD,
		},
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) =>
				result(await confer.history(ctx, a.subject_kind, a.subject_id, a.limit)),
			);
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"confer_digest",
	{
		description:
			"Whether the peer channel is earning its place: where it changed the answer, and where " +
			"it could not settle something. Both halves are reported, because showing only the " +
			"first would make the mechanism unfalsifiable.",
		inputSchema: { cwd: CWD },
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) => result(await confer.digest(ctx)));
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"gate_reconcile",
	{
		description:
			"Re-check a pending gate against the tree as it is now. A gate freezes its question at the " +
			"moment it was raised and nothing re-reads it, so work that lands afterwards can answer it, " +
			"invalidate its premise, or build the very thing it asks whether to build -- and it goes on " +
			"being asked, because the row still says pending. Run this over every pending gate before " +
			"putting any of them to the principal. 'moot' closes it as settled (never as a decision they " +
			"did not take, and reversible with gate_reopen); 'repose' rewrites the question and resets " +
			"asked_count. Both require evidence naming a path or a commit.",
		inputSchema: {
			id: z.number().int(),
			verdict: z
				.enum(["moot", "repose"])
				.describe("moot: the tree answers it. repose: still a decision, but the premise moved."),
			evidence: z
				.string()
				.describe("What you read that settles or changes it -- paths, or a commit. Not 'I checked'."),
			question: z.string().optional().describe("repose: the new question, against the tree as it is."),
			context: z.string().optional(),
			options: z.string().optional().describe("repose: the options as they now stand."),
			recommendation: z.string().optional(),
			cwd: CWD,
		},
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) => result(await store.reconcileGate(ctx, a)));
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"gate_reopen",
	{
		description:
			"Pull back a gate the pair settled. Auto-settling is only safe because it is reversible: " +
			"two models can be confidently wrong together, and the principal finding that out later " +
			"needs a lever, not an argument. Reopened gates come back as hard.",
		inputSchema: {
			id: z.number().int(),
			note: z.string().optional().describe("Why it is being reopened. Outlives the decision."),
			cwd: CWD,
		},
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) => result(await store.reopenGate(ctx, a.id, a.note)));
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"gap_scan",
	{
		description:
			"Everything needed to reason about coverage, in one read: every goal's objective, " +
			"done-means, non-goals and constraints in its own words, what each holds, and every " +
			"settled refusal. Read-only. This is the input to gap analysis — derive_features asks " +
			"what ONE goal implies and so can only find work inside a goal somebody already wrote; " +
			"this asks what the whole set fails to cover, which is the only way a MISSING goal is " +
			"ever found. Returned unsummarised on purpose: a gap is noticed by reading the actual " +
			"wording, and does not survive being condensed into counts.",
		inputSchema: { cwd: CWD },
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) => result(await gaps.frame(ctx)));
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"derive_gaps",
	{
		description:
			"Record what a gap analysis found. Feature gaps land in the backlog at 'proposed' under " +
			"one proposal, so derive_page/derive_review work on them unchanged. Goal gaps become " +
			"HARD gates: creating a goal reshapes what every feature hangs off, and gate_reopen " +
			"cannot unwind it once work routes in, so it stays the principal's however well the pair " +
			"agrees. Call gap_scan first and check every candidate against the refusals it returns — " +
			"a settled refusal is a decision, not an oversight. Finding nothing is a real outcome; " +
			"record it as one rather than manufacturing candidates.",
		inputSchema: {
			feature_gaps: z
				.array(
					z.object({
						title: z.string(),
						goal: z.string().describe("Which existing goal it belongs to. Must already exist."),
						body: z.string().optional(),
						kind: z
							.enum(["feature", "guardrail", "schema", "risk", "mitigation", "data_source", "decision"])
							.optional(),
						acceptance: z.string().optional(),
						priority: z.number().int().optional(),
						evidence: z
							.string()
							.optional()
							.describe(
								"What it was noticed against — a done-means clause, a doc section, a file. Without it the next reader cannot tell a derived gap from an invented one.",
							),
					}),
				)
				.optional(),
			goal_gaps: z
				.array(
					z.object({
						name: z.string().describe("Short, and a real name — it becomes the id prefix."),
						objective: z.string().describe("What would be achieved, in the principal's terms."),
						rationale: z.string().describe("Why it matters, and what happens if it is not done."),
						orphans: z
							.array(z.string())
							.optional()
							.describe("Feature ids already tracked that would belong here — the strongest evidence a goal is missing."),
						evidence: z.string().optional(),
					}),
				)
				.optional()
				.describe(
					"Work the project needs that NO existing objective covers. This is the finding nothing else in oz can produce, and the one that should be rarest — a non-goal is not a gap, it is the answer.",
				),
			scope: z
				.enum(["all", "features", "goals"])
				.optional()
				.describe(
					"What to record; defaults to all. Scope bounds what is FILED, never what was examined — both kinds of gap come out of one reading of the same frame, since you cannot tell a missing feature from a missing goal until you have decided whether an existing objective covers it, and that decision IS the analysis. Passing gaps outside the scope is refused rather than dropped: a finding already made must not be discarded to satisfy a filter.",
				),
			note: z.string().optional(),
			actor: z.string().optional(),
			conferral: CONFERRAL.describe(
				"Required. ONE conferral for the whole analysis. Coverage is argued over the set — whether a seam between two objectives is real, whether something is genuinely uncovered or merely undocumented — and that argument does not decompose per candidate.",
			),
			cwd: CWD,
		},
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) =>
				result(
					await gaps.record(ctx, {
						featureGaps: a.feature_gaps,
						goalGaps: a.goal_gaps,
						scope: a.scope,
						note: a.note,
						actor: a.actor,
						conferral: a.conferral,
					}),
				),
			);
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"feature_unblocked",
	{
		description:
			"What a recently answered gate has released. Answering a gate changes a gate row and " +
			"nothing else, so work it was holding stays invisible unless something looks — this is " +
			"what a worker calls on resuming. Read each decision_note before starting: it is the " +
			"answer the work was waiting on.",
		inputSchema: {
			since_hours: z.number().int().positive().optional().describe("Default 24."),
			cwd: CWD,
		},
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) => result(await manage.unblockedByGates(ctx, a.since_hours)));
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"oz_shutdown",
	{
		description:
			"Wind the project down and leave it resumable. Broadcasts stop, then stashes every " +
			"uncommitted change in every worktree — untracked files included — and records where, " +
			"tying each stash to the feature it belongs to. Does NOT wait for workers: waiting on one " +
			"that may not poll again turns a wind-down into a vigil, and anything written afterwards " +
			"is caught by the next run. Use force:true to also release every open claim, which is the " +
			"'kill it' form — deliberate, because releasing a live worker's claim invites two workers " +
			"onto one feature.",
		inputSchema: {
			force: z
				.boolean()
				.optional()
				.describe("Also release every open claim. For when processes are being killed rather than asked to stop."),
			note: z.string().optional().describe("Why, recorded on the directive."),
			actor: z.string().optional(),
			cwd: CWD,
		},
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) =>
				result(await stash.shutdown(ctx, { force: a.force, note: a.note, actor: a.actor })),
			);
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"stash_list",
	{
		description:
			"Work interrupted by a shutdown and not yet restored, newest first. Each names the " +
			"worktree it came from — a stash only applies in the tree it was taken in.",
		inputSchema: {
			include_restored: z.boolean().optional(),
			cwd: CWD,
		},
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) => result(await stash.list(ctx, a.include_restored)));
		} catch (e) {
			return fail(e);
		}
	},
);

server.registerTool(
	"stash_restore",
	{
		description:
			"Put interrupted work back. Applied by sha rather than by position, and the stash entry " +
			"is applied rather than dropped — so a restore that conflicts can be retried or abandoned " +
			"without the work having evaporated. Refuses if the target worktree is already dirty: " +
			"stacking a stash on top mixes two sets of half-finished work with no way to separate " +
			"them afterwards.",
		inputSchema: {
			id: z.number().int(),
			cwd: CWD,
		},
	},
	async (a) => {
		try {
			return await withCtx(a.cwd, async (ctx) => result(await stash.restore(ctx, a.id)));
		} catch (e) {
			return fail(e);
		}
	},
);

async function main() {
	await server.connect(new StdioServerTransport());
	console.error("feature-tracker MCP server running on stdio");
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.on(signal, () => {
		void closeAll().finally(() => process.exit(0));
	});
}

main().catch((error) => {
	console.error("feature-tracker failed to start:", error);
	process.exit(1);
});
