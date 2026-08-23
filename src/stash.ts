import { execFile } from "node:child_process";
import type { Ctx } from "./store.js";
import * as worker from "./worker.js";

/**
 * Winding down without losing partial work.
 *
 * The failure this exists to stop is mundane and expensive: a session is killed
 * at the end of a day, its worktree holds half a feature, and the next session
 * finds either a dirty tree it did not create and does not trust, or nothing at
 * all. Both end the same way -- the work is redone.
 *
 * So a shutdown stashes what is in flight and records WHERE it stashed it. The
 * stash ref alone is not enough: `git stash list` is per-worktree, positional,
 * and renumbers itself, so a bare "stash@{0}" stops meaning anything the moment
 * anyone else stashes. The commit sha is stable, and the row ties it to the
 * feature it belongs to, which is the part git cannot know.
 */

function git(args: string[], cwd: string, timeoutMs = 60_000): Promise<{ ok: boolean; out: string; err: string }> {
	return new Promise((resolve) => {
		execFile("git", args, { cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 32 * 1024 * 1024 },
			(error, stdout, stderr) =>
				resolve({ ok: !error, out: (stdout ?? "").trim(), err: (stderr ?? "").trim() }));
	});
}

/** Every worktree of this project, including the main checkout. */
async function worktrees(ctx: Ctx): Promise<{ path: string; branch: string }[]> {
	const r = await git(["worktree", "list", "--porcelain"], ctx.git.root);
	if (!r.ok) return [{ path: ctx.git.root, branch: ctx.git.branch ?? "?" }];
	const out: { path: string; branch: string }[] = [];
	let path = "";
	for (const line of r.out.split(/\r?\n/)) {
		if (line.startsWith("worktree ")) path = line.slice(9).trim();
		else if (line.startsWith("branch ")) out.push({ path, branch: line.slice(7).replace("refs/heads/", "").trim() });
		else if (line === "detached" && path) out.push({ path, branch: "(detached)" });
	}
	return out.length ? out : [{ path: ctx.git.root, branch: ctx.git.branch ?? "?" }];
}

async function dirty(path: string): Promise<string[]> {
	const r = await git(["status", "--porcelain"], path);
	return r.ok ? r.out.split(/\r?\n/).filter(Boolean) : [];
}

/**
 * Stashes what is uncommitted in one worktree and records it.
 *
 * `--include-untracked` deliberately: a half-built feature is usually new files,
 * and a stash that silently leaves them behind is worse than no stash, because
 * the tree looks clean and the work is still there to be clobbered.
 */
async function capture(
	ctx: Ctx,
	wt: { path: string; branch: string },
	reason: string,
	actor: string,
) {
	const changed = await dirty(wt.path);
	if (!changed.length) return null;

	// Which feature this belongs to, if a claim says so. Best effort: an
	// unclaimed dirty tree is still worth stashing, just less explicable later.
	const claim = await ctx.pool.query<{ feature_id: string; worker: string }>(
		`select c.feature_id, c.worker from claim c
		   join worker w on w.name = c.worker
		  where c.released_at is null and w.worktree = $1
		  order by c.claimed_at desc limit 1`,
		[wt.path],
	);
	const featureId = claim.rows[0]?.feature_id ?? null;
	const who = claim.rows[0]?.worker ?? null;

	const message = `oz:${reason}${featureId ? ` ${featureId}` : ""} ${new Date().toISOString()}`;
	const push = await git(["stash", "push", "--include-untracked", "-m", message], wt.path);
	if (!push.ok) {
		return { worktree: wt.path, stashed: false as const, error: push.err.slice(-300), files: changed.length };
	}

	// The sha, not the positional ref: `stash@{0}` renumbers on the next push
	// and would silently come to mean someone else's work.
	const sha = (await git(["rev-parse", "refs/stash"], wt.path)).out;

	const row = await ctx.pool.query<{ id: string }>(
		`insert into stash (worker, goal, feature_id, worktree, branch, stash_sha, message, files, reason, actor)
		 values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id`,
		[who, null, featureId, wt.path, wt.branch, sha, message, changed.length, reason, actor],
	);

	return {
		id: row.rows[0].id,
		worktree: wt.path,
		branch: wt.branch,
		feature: featureId,
		files: changed.length,
		sha: sha.slice(0, 10),
		stashed: true as const,
	};
}

/**
 * Winds the project down and leaves it resumable.
 *
 * `graceful` broadcasts the stop and stashes what is already sitting dirty; it
 * does not wait, because waiting on a worker that may not poll again is how a
 * wind-down turns into a vigil. Anything a worker writes after this is caught by
 * the next shutdown, and its claim expires on its own.
 *
 * `force` additionally releases every open claim, so nothing stays held by a
 * process that is gone. That is the part worth being deliberate about: releasing
 * a live worker's claim mid-write invites two workers on one feature, which is
 * why it is not the default.
 */
export async function shutdown(
	ctx: Ctx,
	opts: { force?: boolean; note?: string; actor?: string } = {},
) {
	const actor = opts.actor ?? "user";
	const reason = opts.force ? "stop" : "shutdown";

	await worker.directive(ctx, "stop", { note: opts.note ?? `${reason} issued`, actor });

	const trees = await worktrees(ctx);
	const captured = [];
	for (const wt of trees) {
		const c = await capture(ctx, wt, reason, actor);
		if (c) captured.push(c);
	}

	let released = 0;
	if (opts.force) {
		const r = await ctx.pool.query(
			"update claim set released_at = now() where released_at is null returning feature_id",
		);
		released = r.rowCount ?? 0;
	}

	const live = await ctx.pool.query<{ name: string; worktree: string; heartbeat_at: string }>(
		`select name, worktree, heartbeat_at from worker
		  where status = 'running' and heartbeat_at > now() - interval '10 minutes'`,
	);

	const files = captured.reduce((n, c) => n + (c.files ?? 0), 0);
	return {
		mode: reason,
		stashes: captured.filter((c) => c.stashed),
		failed: captured.filter((c) => !c.stashed),
		worktrees_checked: trees.length,
		files_stashed: files,
		claims_released: released,
		still_heartbeating: live.rows,
		note:
			(captured.length
				? `${files} uncommitted file(s) stashed across ${captured.length} worktree(s) and recorded. `
				: "Nothing uncommitted anywhere. ") +
			(opts.force
				? `${released} claim(s) released. `
				: "Claims left alone — they expire on their own, and releasing a live worker's claim invites two workers on one feature. ") +
			(live.rowCount
				? `${live.rowCount} worker(s) still heartbeating: the directive is cooperative, so they stop after their current step. Re-run to catch anything they wrote in the meantime.`
				: "No workers heartbeating.") +
			" Resume with stash_restore.",
	};
}

export async function list(ctx: Ctx, includeRestored = false) {
	const rows = await ctx.pool.query(
		`select s.id, s.worker, s.feature_id, f.title, s.worktree, s.branch,
		        substr(s.stash_sha, 1, 10) as sha, s.files, s.reason, s.created_at, s.restored_at
		   from stash s left join feature f on f.id = s.feature_id
		  where ($1::bool or s.restored_at is null)
		  order by s.created_at desc`,
		[includeRestored],
	);
	return {
		count: rows.rowCount,
		stashes: rows.rows,
		note: rows.rowCount
			? "Restore with stash_restore. Each names the worktree it came from — a stash only applies in the tree it was taken in."
			: "Nothing stashed. Every worktree was clean at the last shutdown.",
	};
}

/**
 * Puts a stash back.
 *
 * Applied by sha rather than by position, and NOT dropped: `stash apply` leaves
 * the entry in place, so a restore that conflicts can be retried or abandoned
 * without the work having evaporated. Dropping it is a separate decision, and
 * the row stays either way as the record that this work was interrupted once.
 */
export async function restore(ctx: Ctx, id: number) {
	const row = await ctx.pool.query<{
		stash_sha: string; worktree: string; feature_id: string | null; restored_at: string | null; branch: string;
	}>("select stash_sha, worktree, feature_id, restored_at, branch from stash where id = $1", [id]);
	if (row.rowCount === 0) throw new Error(`No such stash: ${id}`);
	const s = row.rows[0];
	if (s.restored_at) throw new Error(`Stash ${id} was already restored at ${s.restored_at}.`);

	const before = await dirty(s.worktree);
	if (before.length) {
		throw new Error(
			`${s.worktree} already has ${before.length} uncommitted file(s). Applying a stash on top would ` +
				"mix two sets of half-finished work with no way to tell them apart afterwards. Commit or " +
				"stash what is there first.",
		);
	}

	const apply = await git(["stash", "apply", s.stash_sha], s.worktree);
	if (!apply.ok) {
		return {
			id,
			restored: false as const,
			worktree: s.worktree,
			error: apply.err.slice(-400),
			note: "The stash is untouched — nothing was dropped, so this can be retried or resolved by hand.",
		};
	}

	await ctx.pool.query("update stash set restored_at = now() where id = $1", [id]);
	const files = await dirty(s.worktree);

	return {
		id,
		restored: true as const,
		worktree: s.worktree,
		branch: s.branch,
		feature: s.feature_id,
		files: files.length,
		note:
			`${files.length} file(s) back in the working tree. The stash entry was applied, not dropped — ` +
			"drop it by hand once you are satisfied the work came back intact." +
			(s.feature_id ? ` This was ${s.feature_id}; re-claim it before continuing.` : ""),
	};
}
