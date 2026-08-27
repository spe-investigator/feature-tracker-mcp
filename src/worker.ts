import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { Ctx } from "./store.js";

/**
 * Coordination between concurrent sessions.
 *
 * Sessions cannot see each other, so everything here goes through the database
 * rather than through messages: a message is lost if its recipient is not
 * running, and unauditable afterwards. The database is the bus, and messaging
 * is at most a doorbell.
 */

function git(args: string[], cwd: string, timeoutMs = 30_000): Promise<string> {
	return new Promise((resolve) => {
		execFile(
			"git",
			args,
			{ cwd, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
			(error, stdout) => resolve(error ? "" : stdout.trim()),
		);
	});
}

async function setting(ctx: Ctx, key: string, fallback: number): Promise<number> {
	const row = await ctx.pool.query<{ value: string }>(
		"select value from setting where key = $1",
		[key],
	);
	const n = Number.parseInt(row.rows[0]?.value ?? "", 10);
	return Number.isFinite(n) ? n : fallback;
}

/**
 * Refreshes liveness from the fact that a call arrived, rather than from the
 * worker remembering to say so.
 *
 * An in-band heartbeat measures the wrong thing. `worker_heartbeat` is a call
 * the worker must choose to make, so silence means "made no tracker calls" --
 * which is exactly what a worker deep in an edit/build cycle looks like. The
 * result was backwards: staleness fired hardest on the workers doing the most
 * work. Observed 2026-08-27: claude-dip reported stale at 8 minutes idle while
 * holding DIP-12 and actively writing the file it had claimed.
 *
 * Every tool call already carries the cwd it came from, and a worker already
 * records the worktree it runs in. So any call arriving from a worker's own
 * worktree is proof that worker is alive, without it having to assert anything.
 * Called from the one place every tool passes through.
 *
 * Deliberately silent and non-fatal: liveness bookkeeping must never be the
 * reason a real tool call fails.
 */
export async function touchByTree(ctx: Ctx, root: string) {
	if (!root) return;
	try {
		await ctx.pool.query(
			`update worker set heartbeat_at = now()
			  where worktree = $1 and status = 'running'`,
			[root],
		);
	} catch {
		/* liveness is an observation, not a precondition */
	}
}

/**
 * Takes a feature, if nobody else holds it.
 *
 * The claim is a lease with an expiry rather than a flag. A worker that dies
 * holding a flag blocks its feature forever; a lease simply runs out and the
 * work returns to the pool. The insert is conditional in SQL rather than
 * checked-then-written, so two workers racing cannot both win.
 */
export async function claim(
	ctx: Ctx,
	featureId: string,
	worker: string,
	leaseMinutes?: number,
) {
	const minutes = leaseMinutes ?? (await setting(ctx, "lease_minutes", 20));
	const row = await ctx.pool.query(
		`insert into claim (feature_id, worker, lease_until)
		 values ($1, $2, now() + ($3 || ' minutes')::interval)
		 on conflict (feature_id) do update
		   set worker = excluded.worker,
		       claimed_at = now(),
		       lease_until = excluded.lease_until,
		       released_at = null
		 where claim.released_at is not null or claim.lease_until < now()
		 returning feature_id, worker, lease_until`,
		[featureId, worker, String(minutes)],
	);

	if (row.rowCount === 0) {
		const held = await ctx.pool.query<{ worker: string; lease_until: string }>(
			"select worker, lease_until from claim where feature_id = $1",
			[featureId],
		);
		return {
			claimed: false as const,
			heldBy: held.rows[0]?.worker ?? "unknown",
			until: held.rows[0]?.lease_until ?? null,
		};
	}
	return { claimed: true as const, ...row.rows[0] };
}

export async function release(ctx: Ctx, featureId: string, worker: string) {
	const row = await ctx.pool.query(
		"update claim set released_at = now() where feature_id = $1 and worker = $2 and released_at is null returning feature_id",
		[featureId, worker],
	);
	return { released: (row.rowCount ?? 0) > 0 };
}

/** Extends the lease and proves the worker is alive. Silence is what stale means. */
export async function heartbeat(
	ctx: Ctx,
	worker: string,
	opts: { goal?: string; sessionId?: string; worktree?: string } = {},
) {
	await ctx.pool.query(
		`insert into worker (name, goal, session_id, worktree, heartbeat_at)
		 values ($1,$2,$3,$4, now())
		 on conflict (name) do update set
		   heartbeat_at = now(),
		   goal   = coalesce(excluded.goal, worker.goal),
		   session_id = coalesce(excluded.session_id, worker.session_id),
		   worktree   = coalesce(excluded.worktree, worker.worktree),
		   status = case when worker.status = 'dead' then 'running' else worker.status end`,
		// worktree defaults to the tree the call came from. It used to be stored
		// only when passed explicitly, so it was usually null -- and a null
		// worktree cannot be matched by touchByTree, which would leave passive
		// liveness silently doing nothing for exactly the workers that need it.
		[worker, opts.goal ?? null, opts.sessionId ?? null, opts.worktree ?? ctx.git.root ?? null],
	);
	const minutes = await setting(ctx, "lease_minutes", 20);
	await ctx.pool.query(
		`update claim set lease_until = now() + ($2 || ' minutes')::interval
		  where worker = $1 and released_at is null`,
		[worker, String(minutes)],
	);
	return { worker, ok: true };
}

export async function workers(ctx: Ctx) {
	// The lease is the system's own statement of how long silence is acceptable:
	// claim() hands out a 20-minute lease, so a worker that has said nothing for
	// 10 minutes still legitimately holds its feature. Reporting that worker as
	// stale contradicts the lease the same module just issued -- and the shipped
	// defaults did exactly that, staleness at 5 against a lease of 20. Take the
	// lease as the floor so the two cannot disagree, whatever the settings say.
	const configured = await setting(ctx, "stale_after_minutes", 5);
	const lease = await setting(ctx, "lease_minutes", 20);
	const stale = Math.max(configured, lease);
	const rows = await ctx.pool.query(
		`select w.name, w.goal, w.worktree, w.status,
		        w.heartbeat_at,
		        (now() - w.heartbeat_at) > ($1 || ' minutes')::interval as stale,
		        round(extract(epoch from (now() - w.heartbeat_at))/60.0, 1)::float8 as idle_minutes,
		        (select count(*) from claim c where c.worker = w.name and c.released_at is null
		           and c.lease_until > now())::int as holding
		   from worker w order by w.heartbeat_at desc`,
		[String(stale)],
	);
	return { stale_after_minutes: stale, workers: rows.rows };
}

// ------------------------------------------------------------------ directives

export async function directive(
	ctx: Ctx,
	kind: "stop" | "pause" | "resume" | "rescan",
	opts: { scope?: string; note?: string; actor?: string } = {},
) {
	const row = await ctx.pool.query<{ id: string }>(
		"insert into directive (kind, scope, note, issued_by) values ($1,$2,$3,$4) returning id",
		[kind, opts.scope ?? null, opts.note ?? null, opts.actor ?? "user"],
	);
	return { id: row.rows[0].id, kind };
}

/**
 * Directives a worker has not yet acknowledged.
 *
 * Broadcast rather than addressed, so a worker that starts after a stop was
 * issued still sees it -- the case a point-to-point message silently misses.
 */
export async function pendingDirectives(ctx: Ctx, worker: string, goal?: string) {
	const rows = await ctx.pool.query(
		`select d.id, d.kind, d.scope, d.note, d.issued_at
		   from directive d
		  where not exists (select 1 from directive_ack a where a.directive_id = d.id and a.worker = $1)
		    and (d.scope is null or d.scope = $2)
		  order by d.issued_at asc`,
		[worker, goal ?? null],
	);
	return rows.rows;
}

export async function ackDirective(ctx: Ctx, id: number, worker: string) {
	await ctx.pool.query(
		"insert into directive_ack (directive_id, worker) values ($1,$2) on conflict do nothing",
		[id, worker],
	);
	return { acknowledged: id, worker };
}

// -------------------------------------------------------------------- standup

/**
 * Cross-track state.
 *
 * Deliberately reads the working tree of every worktree, not just commits.
 * Measured on this project: all worktrees reported zero commits ahead while two
 * of them held real uncommitted work -- a new crate in one, four untracked
 * source files in another. A standup built on git history alone would have
 * called both idle.
 */
export async function standup(ctx: Ctx) {
	const root = ctx.git.root;
	const list = await git(["worktree", "list", "--porcelain"], root);
	const trees: { path: string; branch: string }[] = [];
	let current: { path?: string; branch?: string } = {};
	for (const line of list.split(/\r?\n/)) {
		if (line.startsWith("worktree ")) current = { path: line.slice(9) };
		else if (line.startsWith("branch ")) current.branch = line.slice(7).replace("refs/heads/", "");
		else if (line === "" && current.path) {
			trees.push({ path: current.path, branch: current.branch ?? "(detached)" });
			current = {};
		}
	}
	if (current.path) trees.push({ path: current.path, branch: current.branch ?? "(detached)" });

	const treeState = await Promise.all(
		trees.map(async (t) => {
			const status = await git(["status", "--porcelain"], t.path);
			const changed = status ? status.split(/\r?\n/).filter(Boolean).length : 0;
			const ahead = await git(["rev-list", "--count", "@{u}..HEAD"], t.path);
			return {
				worktree: t.path.split(/[\\/]/).pop() ?? t.path,
				branch: t.branch,
				uncommitted_files: changed,
				commits_ahead: Number.parseInt(ahead || "0", 10) || 0,
			};
		}),
	);

	const [counts, gates, w, blockedRows] = await Promise.all([
		ctx.pool.query(
			`select count(*)::int as tracked,
			        count(*) filter (where status = 'done')::int as done,
			        count(*) filter (where status = 'in_progress')::int as in_progress
			   from feature`,
		),
		ctx.pool.query("select count(*)::int as n from gate where status = 'pending'"),
		workers(ctx),
		ctx.pool.query(
			`select count(distinct f.id)::int as n
			   from feature f join feature_dependency d on d.feature_id = f.id
			   join feature p on p.id = d.depends_on_id and p.status <> 'done'
			  where f.status <> 'done'`,
		),
	]);

	return {
		// Two numbers, never a ratio: a growing denominator means work was found.
		done: counts.rows[0].done,
		tracked: counts.rows[0].tracked,
		in_progress: counts.rows[0].in_progress,
		blocked: blockedRows.rows[0].n,
		pending_gates: gates.rows[0].n,
		workers: w.workers,
		stale_workers: w.workers.filter((x: { stale: boolean }) => x.stale).length,
		worktrees: treeState,
		uncommitted_total: treeState.reduce((s, t) => s + t.uncommitted_files, 0),
	};
}

/** Worktrees present on disk that git no longer tracks — where work hides. */
export async function orphanWorktrees(ctx: Ctx) {
	const root = ctx.git.root;
	const list = await git(["worktree", "list", "--porcelain"], root);
	const known = new Set(
		list
			.split(/\r?\n/)
			.filter((l) => l.startsWith("worktree "))
			.map((l) => l.slice(9).split(/[\\/]/).pop()),
	);
	const dir = join(root, ".claude", "worktrees");
	let entries: string[] = [];
	try {
		entries = await readdir(dir);
	} catch {
		return [];
	}
	return entries.filter((e) => !known.has(e));
}
