#!/usr/bin/env node
// Watches the project's tracker and prints one line per thing that needs the
// principal. Each line becomes a notification in the session that started it.
//
// Deliberately narrow. A watcher that reports activity trains you to ignore it;
// this reports only what is waiting on a human, so a line appearing always
// means the same thing.
import { contextFor } from "../dist/store.js";
import { closeAll } from "../dist/db.js";

const cwd = process.argv[2] ?? process.cwd();
const intervalMs = Number.parseInt(process.argv[3] ?? "30000", 10);

// Re-announce a gate that has been waiting this long, so a question raised
// while you were away does not sit silently after the first notification.
const NAG_HOURS = Number.parseFloat(process.env.OZ_WATCH_NAG_HOURS ?? "4");

const ctx = await contextFor(cwd);
const seen = new Map(); // gate id -> last announced age bucket

function line(s) {
  process.stdout.write(`${s}\n`);
}

async function poll() {
  const { rows } = await ctx.pool.query(
    `select id, kind, question, goal, recommendation, cost_usd,
            coalesce(array_length(blocks, 1), 0) as blocking,
            round(extract(epoch from (now() - raised_at))/3600.0, 1)::float8 as age_hours
       from gate where status = 'pending' order by raised_at asc`,
  );

  const live = new Set();
  for (const g of rows) {
    live.add(g.id);
    const bucket = Math.floor(g.age_hours / NAG_HOURS);
    if (seen.get(g.id) === bucket) continue; // already announced at this age
    const first = !seen.has(g.id);
    seen.set(g.id, bucket);

    const bits = [
      first ? "NEW QUESTION" : `STILL OPEN ${g.age_hours}h`,
      `[${g.kind}]`,
      g.goal ? `${g.goal}:` : null,
      g.question,
      g.blocking ? `— blocks ${g.blocking}` : null,
      g.cost_usd ? `— $${g.cost_usd}` : null,
      g.recommendation ? `— suggests: ${g.recommendation.slice(0, 90)}` : null,
    ].filter(Boolean);
    // No "run /oz questions" hint: the watching session answers the round
    // itself. Telling the principal to go run a command is the drift.
    line(bits.join(" "));
  }

  // Announce clearance too: knowing the queue emptied is worth one line.
  for (const id of [...seen.keys()]) {
    if (!live.has(id)) seen.delete(id);
  }
  if (rows.length === 0 && seen.size === 0 && globalThis.__ozHadGates) {
    globalThis.__ozHadGates = false;
    line("All questions answered — nothing pending.");
  }
  if (rows.length > 0) globalThis.__ozHadGates = true;
}

process.on("SIGINT", () => void closeAll().finally(() => process.exit(0)));
process.on("SIGTERM", () => void closeAll().finally(() => process.exit(0)));

line(`watching ${ctx.ozDir} for pending questions (every ${Math.round(intervalMs / 1000)}s)`);
for (;;) {
  try {
    await poll();
  } catch (error) {
    // A transient database blip must not kill a session-length watch.
    line(`watch error: ${error instanceof Error ? error.message : String(error)}`);
  }
  await new Promise((r) => setTimeout(r, intervalMs));
}
