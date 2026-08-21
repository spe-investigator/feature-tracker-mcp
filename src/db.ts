import pg from "pg";
import { ensureOz } from "./oz.js";

/**
 * Connects to the project's own tracker database, living in its `.oz` folder.
 *
 * There is no shared server and no cross-project database naming: each project
 * gets an instance of its own, so a project's tracker travels with the project
 * and deleting one cannot touch another.
 */

const { Pool } = pg;

/**
 * CHECK constraints are declared inline rather than left to application code.
 * A status this system does not understand should be impossible to store, not
 * merely discouraged -- the database is the one layer every writer passes
 * through, and several sessions write concurrently.
 */
const DDL = `
-- Trigram similarity backs duplicate detection on propose. Two sessions
-- independently noticing the same missing constraint is the normal case, not
-- the edge case, so this is load-bearing rather than a nicety.
create extension if not exists pg_trgm;
create table if not exists category (
  id          serial primary key,
  name        text not null unique,
  prefix      text not null unique,
  next_seq    int  not null default 1,
  created_at  timestamptz not null default now()
);

create table if not exists feature (
  id          text primary key,
  category_id int  not null references category(id),
  seq         int  not null,
  title       text not null,
  body        text,
  kind        text not null default 'feature'
                check (kind in ('feature','guardrail','schema','risk','mitigation')),
  status      text not null default 'proposed'
                check (status in ('proposed','agreed','in_progress','done','dropped')),
  priority    int  not null default 100,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (category_id, seq)
);

create table if not exists feature_event (
  id          bigserial primary key,
  feature_id  text references feature(id) on delete cascade,
  at          timestamptz not null default now(),
  actor       text,
  kind        text not null,
  detail      jsonb,
  git_commit  text,
  git_branch  text,
  git_dirty   boolean,
  cwd         text
);

create table if not exists gate (
  id            bigserial primary key,
  kind          text not null
                  check (kind in ('architectural','install','spend','irreversible')),
  question      text not null,
  context       text,
  cost_usd      numeric,
  status        text not null default 'pending'
                  check (status in ('pending','approved','rejected')),
  raised_by     text,
  raised_at     timestamptz not null default now(),
  decided_at    timestamptz,
  decision_note text,
  git_commit    text,
  cwd           text
);

create index if not exists feature_status_idx on feature (status, priority, id);
create index if not exists feature_event_feature_idx on feature_event (feature_id, at desc);
create index if not exists gate_status_idx on gate (status, raised_at);
create index if not exists feature_title_trgm_idx on feature using gin (title gin_trgm_ops);
`;

export interface ProjectDb {
	pool: pg.Pool;
	ozDir: string;
	port: number;
}

const projects = new Map<string, ProjectDb>();

export async function dbFor(projectRoot: string, slug: string): Promise<ProjectDb> {
	const existing = projects.get(projectRoot);
	if (existing) return existing;

	const oz = await ensureOz(projectRoot, slug);
	const pool = new Pool({ connectionString: oz.url, max: 4 });

	// The container may report healthy a moment before it accepts connections.
	let lastError: unknown;
	for (let attempt = 0; attempt < 15; attempt++) {
		try {
			await pool.query("select 1");
			lastError = undefined;
			break;
		} catch (error) {
			lastError = error;
			await new Promise((r) => setTimeout(r, 1000));
		}
	}
	if (lastError) {
		throw new Error(
			`Tracker database in ${oz.dir} did not accept connections: ${
				lastError instanceof Error ? lastError.message : String(lastError)
			}`,
		);
	}

	await pool.query(DDL);
	const handle: ProjectDb = { pool, ozDir: oz.dir, port: oz.config.port };
	projects.set(projectRoot, handle);
	return handle;
}

export async function closeAll(): Promise<void> {
	await Promise.all([...projects.values()].map((p) => p.pool.end().catch(() => undefined)));
	projects.clear();
}
