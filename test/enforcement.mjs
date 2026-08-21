import * as store from "../dist/store.js";
import * as manage from "../dist/manage.js";
import * as confer from "../dist/confer.js";
import { closeAll } from "../dist/db.js";

// Runs against a real tracker and cleans up after itself. Pass the project
// directory as an argument; defaults to the current one.
const ctx = await store.contextFor(process.argv[2] ?? process.cwd());
const out = [];
const t = async (name, fn) => {
	try {
		await fn();
		out.push(`  PASS  ${name}`);
	} catch (e) {
		out.push(`  FAIL  ${name}\n        ${e.message.slice(0, 200)}`);
	}
};
const rejects = async (name, fn, wants) => {
	try {
		await fn();
		out.push(`  FAIL  ${name} — it was ACCEPTED, and should not have been`);
	} catch (e) {
		if (wants && !e.message.includes(wants)) {
			out.push(`  FAIL  ${name} — rejected for the wrong reason: ${e.message.slice(0, 120)}`);
		} else out.push(`  PASS  ${name}`);
	}
};

const ok = {
	peer: "chatgpt",
	thread_id: "t-test",
	rounds: 2,
	outcome: "converged",
	asked: "framing, verbatim",
	claude_position: "mine",
	peer_position: "theirs",
	resolution: "what we settled",
};

await rejects("refineGoals with no conferral is refused", () =>
	manage.refineGoals(ctx, [{ name: "SAT", objective: "x" }], "test"), "needs a conferral");

await rejects("a convergence with no resolution is refused", () =>
	manage.refineGoals(ctx, [{ name: "SAT" }], "test", { ...ok, resolution: undefined }), "resolution");

await rejects("a revision that incorporated nothing is refused", () =>
	manage.refineGoals(ctx, [{ name: "SAT" }], "test",
		{ ...ok, outcome: "converged_after_revision", incorporated: "" }), "incorporated");

await rejects("a stalemate cannot be recorded as work product", () =>
	manage.refineGoals(ctx, [{ name: "SAT" }], "test",
		{ ...ok, outcome: "stalemate", resolution: undefined }), "gate_raise");

await rejects("exceeding the round cap is refused", () =>
	manage.refineGoals(ctx, [{ name: "SAT" }], "test", { ...ok, rounds: 9 }), "cap");

await rejects("a soft gate with no conferral is refused", () =>
	store.raiseGate(ctx, { kind: "architectural", question: "test?" }), "soft");

await t("a soft gate that converged settles without the principal", async () => {
	const g = await store.raiseGate(ctx, {
		kind: "architectural", question: "TEST — settled by the pair?", conferral: ok, actor: "test",
	});
	if (g.status !== "settled" || g.reaches_principal) throw new Error(`got ${JSON.stringify(g)}`);
});

await t("a stalemate promotes the gate to the principal", async () => {
	const g = await store.raiseGate(ctx, {
		kind: "architectural", question: "TEST — promoted?", actor: "test",
		conferral: { ...ok, outcome: "stalemate", resolution: undefined, peer_position: "still disagrees" },
	});
	if (g.class !== "hard" || !g.reaches_principal) throw new Error(`got ${JSON.stringify(g)}`);
	if (!g.promoted_reason?.includes("stalemate")) throw new Error("no reason recorded");
});

await t("a spend gate stays the principal's even on agreement", async () => {
	const g = await store.raiseGate(ctx, {
		kind: "spend", question: "TEST — spend?", costUsd: 40, conferral: ok, actor: "test",
	});
	if (g.class !== "hard" || !g.reaches_principal) throw new Error(`got ${JSON.stringify(g)}`);
});

await rejects("a feature cannot reach done without a reviewed diff", () =>
	store.update(ctx, "SAT-1", { status: "done", actor: "test" }), "has not been through a peer");

await t("it can once the diff has been through a peer", async () => {
	await confer.record(ctx.pool, ctx, "diff", "SAT-1", { ...ok, asked: "here is the diff" });
	const r = await store.update(ctx, "SAT-1", { status: "done", actor: "test" });
	if (r.status !== "done") throw new Error("still not done");
});

console.log(out.join("\n"));
console.log(`\n${out.filter((l) => l.startsWith("  PASS")).length}/${out.length} passed`);

// Leave the tracker as it was found.
await ctx.pool.query("delete from gate where question like 'TEST — %'");
await ctx.pool.query("delete from conferral where thread_id = 't-test'");
await ctx.pool.query("update feature set status='proposed' where id='SAT-1' and status='done'");
await ctx.pool.query("delete from feature_event where actor='test'");
await ctx.pool.query("update goal set objective=null where name='SAT' and objective='x'");
console.log("cleaned up");
await closeAll();
