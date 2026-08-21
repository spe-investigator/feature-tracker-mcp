import { execFile } from "node:child_process";
import { basename } from "node:path";

/**
 * Git facts about the tree a call came from.
 *
 * Every recorded event is stamped with these, so the history answers "what did
 * the tree look like when this was decided" without anyone remembering to note
 * it. The commit hash is the part that matters: a feature proposed against a
 * commit that has since been rewritten or abandoned is a different claim than
 * one proposed against HEAD.
 */

export interface GitContext {
	root: string;
	commit: string | null;
	branch: string | null;
	dirty: boolean;
	remote: string | null;
}

function run(args: string[], cwd: string): Promise<string> {
	return new Promise((resolve) => {
		execFile(
			"git",
			args,
			{ cwd, timeout: 15_000, windowsHide: true },
			(error, stdout) => resolve(error ? "" : stdout.trim()),
		);
	});
}

export async function gitContext(cwd: string): Promise<GitContext> {
	// --show-toplevel resolves a worktree to the worktree, not the main
	// checkout, which is the distinction that matters for keeping two tracks'
	// state apart.
	const root = (await run(["rev-parse", "--show-toplevel"], cwd)) || cwd;
	const [commit, branch, status, remote] = await Promise.all([
		run(["rev-parse", "HEAD"], cwd),
		run(["rev-parse", "--abbrev-ref", "HEAD"], cwd),
		run(["status", "--porcelain"], cwd),
		run(["remote", "get-url", "origin"], cwd),
	]);

	return {
		root,
		commit: commit || null,
		branch: branch || null,
		dirty: status.length > 0,
		remote: remote || null,
	};
}

/**
 * Stable per-project identity, used to pick the database.
 *
 * Derived from the remote when there is one, so every worktree and every clone
 * of the same project agrees on the same database -- tracks are meant to share
 * a tracker, unlike a dialog ledger, which is per-tree on purpose.
 */
export function projectSlug(git: GitContext): string {
	const source = git.remote
		? git.remote.replace(/\.git$/, "").split(/[/:]/).slice(-2).join("_")
		: basename(git.root);

	const slug = source
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "")
		.slice(0, 40);

	return slug || "project";
}
