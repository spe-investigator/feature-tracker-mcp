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

-- ------------------------------------------------------- rename: category -> goal
-- A grouping of features is a goal being pursued, not a filing category. The
-- rename is data-preserving and runs once; the guards make it safe to re-run.
do $$
begin
  if exists (select 1 from information_schema.tables
              where table_schema='public' and table_name='category')
     and not exists (select 1 from information_schema.tables
              where table_schema='public' and table_name='goal') then
    alter table category rename to goal;
  end if;

  if exists (select 1 from information_schema.columns
              where table_schema='public' and table_name='feature' and column_name='category_id') then
    alter table feature rename column category_id to goal_id;
  end if;

  if exists (select 1 from information_schema.columns
              where table_schema='public' and table_name='worker' and column_name='category') then
    alter table worker rename column category to goal;
  end if;
end $$;
-- Trigram similarity backs duplicate detection on propose. Two sessions
-- independently noticing the same missing constraint is the normal case, not
-- the edge case, so this is load-bearing rather than a nicety.
create extension if not exists pg_trgm;
create table if not exists goal (
  id          serial primary key,
  name        text not null unique,
  prefix      text not null unique,
  next_seq    int  not null default 1,
  created_at  timestamptz not null default now()
);

create table if not exists feature (
  id          text primary key,
  goal_id     int  not null references goal(id),
  seq         int  not null,
  title       text not null,
  body        text,
  kind        text not null default 'feature'
                check (kind in ('feature','guardrail','schema','risk','mitigation','data_source','decision')),
  status      text not null default 'proposed'
                check (status in ('proposed','agreed','in_progress','done','dropped')),
  priority    int  not null default 100,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (goal_id, seq)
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

-- ------------------------------------------------------- gates as a Q&A queue
-- Gates accumulate while agents work unattended and are answered in a sitting,
-- not as interruptions. For that the question has to arrive with everything
-- needed to answer it: what it blocks, what the options are, and what the
-- raiser would do. A gate that only asks is a gate that gets deferred.
alter table gate add column if not exists goal           text;
alter table gate add column if not exists blocks         text[];
alter table gate add column if not exists options        text;
alter table gate add column if not exists recommendation text;
alter table gate add column if not exists asked_count    int not null default 0;

create index if not exists gate_pending_age_idx on gate (status, raised_at) where status = 'pending';

-- ------------------------------------------------------ derived proposals
-- Defining a goal must produce something. Oz reads the documentation and the
-- existing features and derives a candidate feature set for the goal, which the
-- principal accepts or rejects a page at a time.
--
-- Rejections are kept, not discarded. "We considered this and said no" is the
-- information that stops the same candidate being re-derived from the same
-- documents next month, and without it every derivation pass re-proposes
-- everything that was already declined.
create table if not exists proposal (
  id         bigserial primary key,
  goal       text,
  source     text,
  note       text,
  created_at timestamptz not null default now(),
  created_by text,
  git_commit text
);

create table if not exists proposal_item (
  proposal_id bigint not null references proposal(id) on delete cascade,
  seq         int    not null,
  title       text   not null,
  body        text,
  kind        text   not null default 'feature',
  acceptance  text,
  priority    int,
  source_ref  text,
  decision    text   not null default 'pending'
                check (decision in ('pending','accepted','rejected')),
  note        text,
  feature_id  text references feature(id),
  decided_at  timestamptz,
  primary key (proposal_id, seq)
);

create index if not exists proposal_item_pending_idx on proposal_item (proposal_id, decision, seq);

-- Derived features land straight in the backlog at 'proposed', not in a side
-- table. Work held in a parallel review queue is work that disappears when the
-- review is abandoned halfway, and it forces every other tool to know about two
-- kinds of feature.
alter table feature add column if not exists proposal_id      bigint references proposal(id);
alter table feature add column if not exists source_ref       text;
alter table feature add column if not exists reject_reason    text;
-- The rationale, not just the category. Accumulated rejections are a definition
-- of what the project is NOT, and that negative space is reasoning input: it is
-- the difference between "no" and "no, because we decided X".
alter table feature add column if not exists reject_rationale text;

do $$
begin
  alter table feature add constraint feature_reject_reason_check
    check (reject_reason is null or reject_reason in ('wrong_goal','not_wanted','duplicate','unclear','superseded'));
exception when duplicate_object then null;
end $$;

create index if not exists feature_proposal_idx on feature (proposal_id, status);
create index if not exists feature_rejected_idx on feature (reject_reason) where status = 'dropped';


-- A rejection means two different things and conflating them buries good work.
-- "Not for this goal" is a routing error: the feature is wanted, it was filed
-- in the wrong place. "Not wanted" is a decision about the project. Only the
-- second should suppress the candidate from ever being derived again -- treating
-- a mis-file as a refusal permanently hides a feature nobody actually declined.
alter table proposal_item add column if not exists reject_reason text;
alter table proposal_item add column if not exists reroute_goal  text;

do $$
begin
  alter table proposal_item add constraint proposal_item_reject_reason_check
    check (reject_reason is null or reject_reason in ('wrong_goal','not_wanted','duplicate','unclear'));
exception when duplicate_object then null;
end $$;


create index if not exists feature_title_trgm_idx on feature using gin (title gin_trgm_ops);

-- ---------------------------------------------------------------- parity
-- Work is only done when it is done in every dimension. Tracking only code
-- lets documentation, tests, screens and deployed state drift silently, and
-- drift is discovered late and expensively. Each feature carries a row per
-- dimension so a gap is a query, not an audit.
create table if not exists parity_dimension (
  name        text primary key,
  ord         int  not null,
  cheap_probe text,
  -- Dimensions can be switched off without losing their definition or the
  -- rows already recorded against them.
  active      boolean not null default true
);

insert into parity_dimension (name, ord, cheap_probe) values
  ('code',            1, 'symbol exists / file present'),
  ('tests_unit',      2, 'test named for the symbol exists and passes'),
  ('tests_functional',3, 'end-to-end path exercised'),
  ('documentation',   4, 'referenced in docs, and the reference is current'),
  ('screens',         5, 'surface exists and is reachable in a flow'),
  ('builds',          6, 'builds green on the branch that carries it'),
  ('infrastructure',  7, 'migration applied / resource exists in the target'),
  ('features',        8, 'tracked here, with acceptance criteria')
on conflict (name) do nothing;

create table if not exists feature_parity (
  feature_id  text not null references feature(id) on delete cascade,
  dimension   text not null references parity_dimension(name),
  state       text not null default 'unknown'
                check (state in ('unknown','missing','partial','satisfied','not_applicable')),
  detail      text,
  checked_at  timestamptz,
  checked_by  text,
  primary key (feature_id, dimension)
);

-- ----------------------------------------------------------- dependencies
-- The imported tracker had a "Depends on" column that the first import
-- flattened. Priority order is meaningless without it: a worker cannot take
-- the next item if it cannot tell what that item is waiting on.
create table if not exists feature_dependency (
  feature_id    text not null references feature(id) on delete cascade,
  depends_on_id text not null references feature(id) on delete cascade,
  note          text,
  primary key (feature_id, depends_on_id),
  check (feature_id <> depends_on_id)
);

-- ------------------------------------------------------------- workers
create table if not exists worker (
  name          text primary key,
  goal          text,
  session_id    text,
  worktree      text,
  status        text not null default 'running'
                  check (status in ('running','paused','stopped','dead')),
  started_at    timestamptz not null default now(),
  heartbeat_at  timestamptz not null default now()
);

-- Claims are leases, not flags. A worker that dies holding a boolean blocks
-- its feature forever; a lease expires and the work becomes available again.
create table if not exists claim (
  feature_id   text primary key references feature(id) on delete cascade,
  worker       text not null,
  claimed_at   timestamptz not null default now(),
  lease_until  timestamptz not null,
  released_at  timestamptz
);

-- ------------------------------------------------------------ directives
-- Broadcast, not point-to-point. "Stop" must reach every worker, including
-- ones that were not running when it was issued.
create table if not exists directive (
  id         bigserial primary key,
  kind       text not null check (kind in ('stop','pause','resume','rescan')),
  scope      text,
  issued_at  timestamptz not null default now(),
  issued_by  text,
  note       text
);

create table if not exists directive_ack (
  directive_id bigint not null references directive(id) on delete cascade,
  worker       text   not null,
  acked_at     timestamptz not null default now(),
  primary key (directive_id, worker)
);

-- ---------------------------------------------------------------- config
create table if not exists setting (
  key   text primary key,
  value text not null
);

-- Parallelism is capped by category rather than by token budget: the limit
-- that matters is how many things are being changed at once, not how much was
-- spent doing it.
insert into setting (key, value) values
  ('max_parallel_categories', '2'),
  ('max_parallel_features_per_category', '1'),
  ('lease_minutes', '20'),
  ('stale_after_minutes', '5')
on conflict (key) do nothing;

-- Every feature must belong to a goal, or nobody picks it up.
insert into goal (name, prefix) values ('Miscellaneous', 'MISC')
on conflict (name) do nothing;

alter table parity_dimension add column if not exists active boolean not null default true;
-- Screens are deprioritised for now: no surface work is in flight.
update parity_dimension set active = false where name = 'screens';

alter table goal add column if not exists priority int not null default 100;
alter table goal add column if not exists max_parallel int not null default 1;

alter table feature add column if not exists acceptance text;
alter table feature add column if not exists closed_commit text;

create index if not exists claim_lease_idx on claim (lease_until) where released_at is null;
create index if not exists worker_heartbeat_idx on worker (heartbeat_at);
create index if not exists feature_parity_gap_idx on feature_parity (dimension, state);

-- ----------------------------------------------------------------- studies
-- A study is not a feature. It has no acceptance criteria, its deliverable is
-- a document and a recommendation, and it may conclude "do not build this" --
-- a successful outcome that a feature tracker would record as failure.
--
-- The valuable part is the outcome links: a study's real product is usually
-- "this created four features and killed two", and without recording that, the
-- provenance is lost the moment the conversation scrolls away.
create sequence if not exists study_seq;

create table if not exists study (
  id             text primary key default ('STUDY-' || nextval('study_seq')),
  question       text not null,
  context        text,
  status         text not null default 'open'
                   check (status in ('open','in_progress','concluded','abandoned')),
  recommendation text,
  document_path  text,
  opened_at      timestamptz not null default now(),
  concluded_at   timestamptz,
  opened_by      text,
  concluded_by   text,
  git_commit     text,
  cwd            text
);

create table if not exists study_outcome (
  study_id   text not null references study(id) on delete cascade,
  feature_id text not null references feature(id) on delete cascade,
  relation   text not null check (relation in ('spawned','killed','informed')),
  note       text,
  primary key (study_id, feature_id)
);

create index if not exists study_status_idx on study (status, opened_at);

-- ------------------------------------------------- studies are pre-registered
-- A study whose method is settled after seeing the data can be reverse-
-- engineered to its conclusion. Recording the method, the evidence that would
-- settle it, and what would falsify it BEFORE execution is what makes the
-- answer worth anything -- and it is cheap, because it is a conversation that
-- was going to happen anyway.
alter table study add column if not exists method            text;
alter table study add column if not exists decisive_evidence text;
alter table study add column if not exists falsifier         text;
alter table study add column if not exists designed_at       timestamptz;
alter table study add column if not exists designed_by       text;
alter table study add column if not exists method_revisions  int not null default 0;

do $$
begin
  alter table study drop constraint if exists study_status_check;
  alter table study add constraint study_status_check
    check (status in ('open','designed','in_progress','concluded','abandoned'));
exception when others then null;
end $$;


-- ------------------------------------------------------- goals as objectives
-- A goal carrying only a name and a priority is a filing label. Nothing in it
-- says what is being attempted, so a worker cannot judge whether a feature
-- actually serves it, and an autonomous system is left ordering work it does
-- not understand. These columns are what make a goal reasonable-about.
alter table goal add column if not exists objective   text;
alter table goal add column if not exists rationale   text;
alter table goal add column if not exists done_means  text;
alter table goal add column if not exists non_goals   text;
alter table goal add column if not exists constraints text;
alter table goal add column if not exists status      text not null default 'active';
alter table goal add column if not exists refined_at  timestamptz;
alter table goal add column if not exists refined_by  text;

do $$
begin
  alter table goal add constraint goal_status_check
    check (status in ('active','paused','achieved','abandoned'));
exception when duplicate_object then null;
end $$;

-- ------------------------------------------------ where an objective came from
-- A goal objective is lifted from a document once, not re-derived every pass.
-- Without a pointer there is nothing to lift *from*: the refine flow has to
-- re-read the whole tracker markdown to locate each goal's heading, once per
-- goal, and afterwards nothing records whether an objective was taken from the
-- document or invented where the document was thin. doc_ref is the pointer;
-- refined_commit is the tree it was read at, so a later reader can diff.
alter table goal add column if not exists doc_ref        text;
alter table goal add column if not exists refined_commit text;


-- ------------------------------------------------------ conferral as a record
-- Claude reasoning alone is the failure this exists to stop. Not because the
-- reasoning is bad, but because a single reasoner has no way to discover its own
-- blind spot, and the principal is not always able to supply one -- delegating a
-- derivation they cannot check is the whole reason the peer channel was built.
--
-- A conferral is an EXCHANGE, not a verdict. It runs rounds until it converges
-- or demonstrably will not, and the outcome is what decides whether the
-- principal ever sees the question. The framing is kept verbatim across rounds
-- because the framing is where steering hides: a peer fed a leading question
-- agrees, and without the framing on record that is indistinguishable from
-- independent agreement.
create table if not exists conferral (
  id              bigserial primary key,
  subject_kind    text not null
                    check (subject_kind in ('goal','feature','gate','study','checkpoint','diff')),
  subject_id      text not null,
  peer            text not null,
  thread_id       text,
  rounds          int not null default 1 check (rounds >= 1),
  outcome         text not null
                    check (outcome in ('converged','converged_after_revision',
                                       'stalemate','regression','unresolved_context')),
  asked           text not null,
  claude_position text,
  peer_position   text not null,
  resolution      text,
  incorporated    text,
  lacked          text,
  at              timestamptz not null default now(),
  actor           text,
  git_commit      text,

  -- A convergence with nothing settled is not a convergence.
  constraint conferral_resolution_required
    check (outcome not in ('converged','converged_after_revision') or resolution is not null),

  -- The one that does the real work. "Chat disagreed" logged beside an unchanged
  -- draft is the failure mode this whole mechanism exists to prevent: feedback
  -- that is recorded rather than incorporated changes nothing and reads as
  -- diligence. If the peer moved Claude, what moved must be stated.
  constraint conferral_incorporation_required
    check (outcome <> 'converged_after_revision' or incorporated is not null),

  -- Stalemate and regression are terminations, not conclusions. They carry no
  -- resolution by definition, and must state what the peer held instead.
  constraint conferral_dissent_has_position
    check (outcome not in ('stalemate','regression') or length(peer_position) > 0)
);


-- What the exchange actually cost in wall clock.
--
-- Channel choice was folklore until this existed: ask-claude runs at max effort
-- over two rounds against a 600s-per-round timeout, which is right for checking
-- a derivation line by line and catastrophic for deriving an objective from a
-- document that already states it. Recording the cost is what lets the next
-- decision be measured rather than argued.
alter table conferral add column if not exists duration_ms bigint;

create index if not exists conferral_subject_idx
  on conferral (subject_kind, subject_id, at desc);
create index if not exists conferral_unsettled_idx
  on conferral (outcome, at desc)
  where outcome in ('stalemate','regression','unresolved_context');

-- ------------------------------------------------------- soft and hard gates
-- Most forks two specialists hit are settleable between them. Sending those to
-- the principal is what made the queue unreadable in the first place: the
-- decisions that genuinely need a human were buried in ones that did not.
--
-- A soft gate is raised INTO the conferral loop and closed by the pair. It
-- reaches the principal only when the loop terminates without converging --
-- stalemate, regression, or context that cannot be supplied -- at which point it
-- is promoted, and arrives carrying both positions and the round count so the
-- question is not asked cold.
--
-- spend and irreversible are hard regardless of how well the pair agrees. Two
-- models concurring is not authorisation to spend someone's money or to take an
-- action with no undo, and a conferral loop does not override a standing rule.
alter table gate add column if not exists class text not null default 'soft';
alter table gate add column if not exists conferral_id bigint;
alter table gate add column if not exists promoted_reason text;

do $$
begin
  alter table gate add constraint gate_class_check check (class in ('soft','hard'));
exception when duplicate_object then null;
end $$;

do $$
begin
  alter table gate add constraint gate_conferral_fk
    foreign key (conferral_id) references conferral(id);
exception when duplicate_object then null;
end $$;

-- 'settled' is the pair closing it; 'approved'/'rejected' stay the principal's.
-- Keeping them distinct is what makes the audit trail answer "who decided this".
do $$
begin
  alter table gate drop constraint if exists gate_status_check;
  alter table gate add constraint gate_status_check
    check (status in ('pending','approved','rejected','settled'));
exception when others then null;
end $$;

create index if not exists gate_class_idx on gate (class, status, raised_at);

-- Gates raised before conferral was required were never through a peer, so
-- 'soft' would misdescribe them: soft means the pair settled it, and nothing
-- settled these. The invariant holds permanently, not just at migration --
-- a genuinely soft gate always carries the conferral that closed it.
update gate set class = 'hard' where conferral_id is null and class = 'soft';


-- A gate is a question asked of a tree that has since moved on.
--
-- It records the state of the world at raised_at and nothing re-checks it, so
-- work that lands afterwards can answer the question, invalidate its premise,
-- or turn its options into things that already exist -- and the queue keeps
-- asking regardless, because the row still says pending. Being asked to decide
-- something the codebase already decided is how a principal learns that the
-- queue is not worth reading.
--
-- Reconciling is therefore a first-class exit, but an evidenced one: 'moot'
-- must cite what settled it, and it lands as 'settled' rather than
-- approved/rejected so it stays reversible by gate_reopen and never
-- impersonates a decision the principal took.
alter table gate add column if not exists reconciled_at       timestamptz;
alter table gate add column if not exists reconciled_evidence text;
alter table gate add column if not exists prior_question      text;


insert into setting (key, value) values
  ('require_conferral',    'true'),
  ('conferral_round_cap',  '4'),
  ('default_peer',         'chatgpt')
on conflict (key) do nothing;



-- ------------------------------------------------ interrupted work, resumable
-- A session killed at the end of a day leaves a worktree holding half a
-- feature. The next session finds either a dirty tree it did not create and
-- does not trust, or nothing at all -- and both end with the work redone.
--
-- The stash sha is recorded rather than the ref: git stash list is
-- per-worktree and positional, so stash@{0} stops meaning anything the moment
-- anyone stashes again. The sha is stable, and the row carries the one thing
-- git cannot know -- which feature the half-finished work belongs to.
create table if not exists stash (
  id          bigserial primary key,
  worker      text,
  goal        text,
  feature_id  text references feature(id),
  worktree    text not null,
  branch      text,
  stash_sha   text not null,
  message     text,
  files       int,
  reason      text,
  actor       text,
  created_at  timestamptz not null default now(),
  restored_at timestamptz
);

create index if not exists stash_open_idx on stash (created_at desc) where restored_at is null;

-- A design session's checkpoint: everything agreed in one sitting, recorded
-- together so the batch is recoverable as a unit rather than as scattered rows.
create table if not exists checkpoint (
  id         bigserial primary key,
  goal       text,
  note       text,
  at         timestamptz not null default now(),
  actor      text,
  git_commit text
);

alter table feature add column if not exists checkpoint_id bigint references checkpoint(id);

do $$
begin
  if exists (select 1 from information_schema.constraint_column_usage
              where table_name='feature' and constraint_name='feature_kind_check') then
    alter table feature drop constraint feature_kind_check;
  end if;
  alter table feature add constraint feature_kind_check
    check (kind in ('feature','guardrail','schema','risk','mitigation','data_source','decision'));
exception when others then null;
end $$;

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
