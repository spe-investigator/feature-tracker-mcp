#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { closeAll } from "./db.js";
import * as store from "./store.js";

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
	return fn(ctx);
}

function fail(error: unknown): CallToolResult {
	return result(error instanceof Error ? error.message : String(error), true);
}

server.registerTool(
	"feature_propose",
	{
		description:
			"Record a feature, guardrail, schema change, risk or mitigation so it is not lost. " +
			"The category is created if it does not exist, and the id is allocated atomically by the " +
			"database, so concurrent sessions cannot collide on a number. Only record what would " +
			"otherwise be lost, is actionable, and is not already tracked -- check feature_list first.",
		inputSchema: {
			category: z.string().describe("Grouping, e.g. 'DIP'. Created on first use; becomes the id prefix."),
			title: z.string().describe("One line, specific enough to act on."),
			body: z.string().optional().describe("Why it is needed and what done looks like."),
			kind: z
				.enum(["feature", "guardrail", "schema", "risk", "mitigation"])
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
			category: z.string().optional(),
			kind: z.enum(["feature", "guardrail", "schema", "risk", "mitigation"]).optional(),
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
			"Counts by status and category, pending gates, and which database and tree were read. " +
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
