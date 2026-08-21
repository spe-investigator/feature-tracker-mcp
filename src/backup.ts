import { execFile } from "node:child_process";
import { mkdir, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import type { Ctx } from "./store.js";

/**
 * Backups of the project's tracker.
 *
 * A dump rather than a copy of the data directory. `.oz/pgdata` is a Postgres
 * data directory written by whatever platform happened to create it; a dump
 * restores anywhere, which is what makes it a backup rather than a hope.
 *
 * Backups live in `.oz/backups`, so they travel with the project and are
 * covered by the same gitignore -- they contain the whole tracker and have no
 * business in version control.
 */

function run(
	cmd: string,
	args: string[],
	timeoutMs = 300_000,
): Promise<{ code: number; stdout: string; stderr: string }> {
	return new Promise((resolve) => {
		execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 512 * 1024 * 1024, windowsHide: true },
			(error, stdout, stderr) =>
				resolve({ code: error ? 1 : 0, stdout: stdout ?? "", stderr: stderr ?? "" }));
	});
}

interface OzConfig { user: string; password: string; database: string }

async function config(ctx: Ctx): Promise<{ cfg: OzConfig; container: string }> {
	const cfg = JSON.parse(await readFile(join(ctx.ozDir, "tracker.json"), "utf8")) as OzConfig;
	const ps = await run("docker", ["ps", "--filter", "name=oz-", "--format", "{{.Names}}"], 30_000);
	const container = ps.stdout.trim().split(/\r?\n/)[0];
	if (!container) {
		throw new Error("The tracker container is not running, so nothing can be dumped. Start it and retry.");
	}
	return { cfg, container };
}

/**
 * Takes a dump, then verifies it before reporting success.
 *
 * An unverified backup is a file, not a backup. The check is cheap -- confirm
 * the expected tables and a plausible size -- and catches the failure that
 * matters: a dump that ran, exited zero, and wrote almost nothing.
 */
export async function backup(ctx: Ctx, label?: string) {
	const { cfg, container } = await config(ctx);
	const dir = join(ctx.ozDir, "backups");
	await mkdir(dir, { recursive: true });

	const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
	const name = `tracker-${stamp}${label ? `-${label.replace(/[^\w-]/g, "-")}` : ""}.sql`;
	const path = join(dir, name);

	const r = await run("docker", [
		"exec", "-e", `PGPASSWORD=${cfg.password}`, container,
		"pg_dump", "-U", cfg.user, "-d", cfg.database, "--clean", "--if-exists", "-f", `/tmp/${name}`,
	]);
	if (r.code !== 0) throw new Error(`pg_dump failed: ${r.stderr.slice(-800)}`);

	const cp = await run("docker", ["cp", `${container}:/tmp/${name}`, path]);
	if (cp.code !== 0) throw new Error(`could not copy the dump out of the container: ${cp.stderr.slice(-400)}`);
	await run("docker", ["exec", container, "rm", "-f", `/tmp/${name}`], 30_000);

	const content = await readFile(path, "utf8");
	const tables = [...content.matchAll(/^CREATE TABLE public\.(\w+)/gm)].map((m) => m[1]);
	const copies = (content.match(/^COPY public\./gm) ?? []).length;
	const size = (await stat(path)).size;

	// Fail loudly rather than reporting a backup that would not restore.
	const expected = ["feature", "goal", "gate", "feature_event"];
	const missing = expected.filter((t) => !tables.includes(t));
	if (missing.length || size < 1024) {
		throw new Error(
			`Dump written but it does not look complete — missing ${missing.join(", ") || "data"}, ${size} bytes. Not treating this as a backup.`,
		);
	}

	return {
		path,
		bytes: size,
		tables: tables.length,
		data_blocks: copies,
		verified: true,
		note: "Verified: expected tables present and non-trivial size. Restores with db_restore.",
	};
}

export async function list(ctx: Ctx) {
	const dir = join(ctx.ozDir, "backups");
	let names: string[] = [];
	try {
		names = await readdir(dir);
	} catch {
		return { backups: [], note: "No backups taken yet." };
	}
	const rows = await Promise.all(
		names.filter((n) => n.endsWith(".sql")).map(async (n) => {
			const s = await stat(join(dir, n));
			return { name: n, bytes: s.size, taken_at: s.mtime.toISOString() };
		}),
	);
	rows.sort((a, b) => b.taken_at.localeCompare(a.taken_at));
	return { backups: rows, newest: rows[0]?.name ?? null };
}

/**
 * Restores a dump over the live tracker.
 *
 * Destructive and irreversible, so it takes a safety backup first and refuses
 * without explicit confirmation. Restoring the wrong file over a working
 * tracker is exactly the mistake that has no undo.
 */
export async function restore(ctx: Ctx, name: string, confirm: boolean) {
	if (!confirm) {
		throw new Error(
			"Refusing to restore without confirm: true. This overwrites the live tracker and cannot be undone.",
		);
	}
	const { cfg, container } = await config(ctx);
	const path = join(ctx.ozDir, "backups", name);
	await stat(path); // throws a clear ENOENT if the name is wrong

	const safety = await backup(ctx, "pre-restore");

	const cp = await run("docker", ["cp", path, `${container}:/tmp/restore.sql`]);
	if (cp.code !== 0) throw new Error(`could not copy the dump into the container: ${cp.stderr.slice(-400)}`);

	const r = await run("docker", [
		"exec", "-e", `PGPASSWORD=${cfg.password}`, container,
		"psql", "-U", cfg.user, "-d", cfg.database, "-v", "ON_ERROR_STOP=1", "-f", "/tmp/restore.sql",
	]);
	await run("docker", ["exec", container, "rm", "-f", "/tmp/restore.sql"], 30_000);
	if (r.code !== 0) {
		throw new Error(
			`Restore failed: ${r.stderr.slice(-800)}\nThe tracker may be in a partial state. The safety backup taken first is at ${safety.path}`,
		);
	}

	const counts = await ctx.pool.query(
		"select (select count(*) from feature)::int f, (select count(*) from goal)::int g, (select count(*) from gate)::int gt",
	);
	return {
		restored: name,
		safety_backup: safety.path,
		now: { features: counts.rows[0].f, goals: counts.rows[0].g, gates: counts.rows[0].gt },
	};
}
