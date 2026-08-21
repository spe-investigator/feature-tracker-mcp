import { execFile } from "node:child_process";
import type { Ctx } from "./store.js";
import { setParity } from "./manage.js";

/**
 * Cheap probes.
 *
 * The split that matters: a probe decides *where to spend effort*, and is not
 * itself the fix. So it must be fast, run over everything, and be honest about
 * what it proves. Each probe below answers one narrow question, and the answer
 * is written into the parity row's detail so nobody later mistakes "the id is
 * not mentioned" for "the work is not done".
 */

function git(args: string[], cwd: string, timeoutMs = 60_000): Promise<string> {
	return new Promise((resolve) => {
		execFile(
			"git",
			args,
			{ cwd, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, windowsHide: true },
			(error, stdout) => resolve(error ? "" : stdout),
		);
	});
}

/**
 * Which tracked ids are referenced under a set of paths.
 *
 * One pass over the repo rather than one grep per feature: `git grep` lists
 * every id-shaped token with its file, and the ids are matched against that
 * once. 75 features would otherwise be 75 subprocesses.
 */
async function referencedIds(
	cwd: string,
	paths: string[],
): Promise<Map<string, Set<string>>> {
	const out = await git(
		["grep", "-oIhE", "\\b[A-Z]{2,6}-[0-9]+\\b", "--", ...paths],
		cwd,
	);
	const found = new Map<string, Set<string>>();
	for (const token of out.split(/\r?\n/)) {
		const id = token.trim();
		if (!id) continue;
		if (!found.has(id)) found.set(id, new Set());
		found.get(id)!.add(id);
	}
	return found;
}

export interface ScanResult {
	dimension: string;
	checked: number;
	satisfied: number;
	missing: number;
	skipped: number;
	proves: string;
}

const PATHS: Record<string, string[]> = {
	documentation: ["docs/", "*.md"],
	code: ["rust/", "apps/", "libs/", "src/", "scripts/"],
};

const PROVES: Record<string, string> = {
	documentation:
		"the feature id is cited somewhere under docs/. It does not prove the documentation is correct or current -- only that the item is referenced rather than undocumented.",
	code:
		"the feature id is cited in source or in a comment under the code paths. A feature can be fully implemented without its id appearing anywhere, so 'missing' here means unlinked, not unbuilt.",
};

export async function scanDimension(
	ctx: Ctx,
	dimension: string,
	actor = "scan",
): Promise<ScanResult> {
	const paths = PATHS[dimension];
	if (!paths) {
		throw new Error(
			`No cheap probe defined for '${dimension}'. Probes exist for: ${Object.keys(PATHS).join(", ")}. ` +
				`The others need a real check (a build, an applied migration) rather than a reference search.`,
		);
	}

	const active = await ctx.pool.query(
		"select 1 from parity_dimension where name = $1 and active",
		[dimension],
	);
	if (active.rowCount === 0) {
		return { dimension, checked: 0, satisfied: 0, missing: 0, skipped: 0, proves: "dimension is inactive" };
	}

	const features = await ctx.pool.query<{ id: string }>("select id from feature order by id");
	const referenced = await referencedIds(ctx.git.root, paths);

	let satisfied = 0;
	let missing = 0;
	for (const { id } of features.rows) {
		const hit = referenced.has(id);
		await setParity(
			ctx,
			id,
			dimension,
			hit ? "satisfied" : "missing",
			hit
				? `Referenced under ${paths.join(", ")}. Probe proves ${PROVES[dimension]}`
				: `Not referenced under ${paths.join(", ")}. Probe proves ${PROVES[dimension]}`,
			actor,
		);
		if (hit) satisfied++;
		else missing++;
	}

	return {
		dimension,
		checked: features.rowCount ?? 0,
		satisfied,
		missing,
		skipped: 0,
		proves: PROVES[dimension],
	};
}

export function probeableDimensions(): string[] {
	return Object.keys(PATHS);
}
