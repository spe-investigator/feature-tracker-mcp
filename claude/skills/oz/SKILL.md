---
name: oz
description: The project's feature, parity and decision-gate tracker. Use for "/oz", "oz status", "oz table", "oz gates", "oz add", "oz help", and whenever work implies a feature, guardrail, schema change, risk or mitigation that would otherwise be lost. Backed by a per-project database in the repo's .oz folder.
---

# oz

The project tracker. State lives in a Postgres database in the repo's `.oz` folder, shared by every worktree of the project, so sessions can see each other's work without talking to each other.

Invoke as `/oz <subcommand>`, or in prose — "oz status", "oz add this".

## Subcommands

### The ones that matter

| Command | Does |
|---|---|
| `/oz next [goal]` | **What to work now** — not done, nothing it depends on outstanding, in priority order. Start here |
| `/oz blocked [goal]` | What is waiting, and on what |
| `/oz add [text]` | Record a feature, guardrail, schema change, risk or mitigation |
| `/oz link <id> <depends-on>` | Record that one item waits for another |
| `/oz questions` | **The question round** — every pending decision as Q&A, answered in one sitting |
| `/oz watch` | Keep this session alerted when a question is raised |
| `/oz gates` | Decisions awaiting the principal |
| `/oz approve <id> [note]` / `/oz reject <id> [note]` | Decide a gate |
| `/oz reopen <id>` | Pull back a gate Claude and the peer settled |
| `/oz confer <kind> <id>` | Record an exchange with the peer — required before a feature is done |
| `/oz confer digest` | Where the peer changed the answer, and where it could not settle one |
| `/oz parity [goal]` | Coverage gaps by dimension |
| `/oz cover <id> <dimension> <state>` | Record a dimension as satisfied, missing or partial |
| `/oz goals` | Goals: priority, parallelism caps, counts |

`/oz next` is the one a worker pulls from. **Priority order alone is not enough** — the highest-priority item is often blocked, and handing a blocked item to a worker wastes the worker.

### Running work

| Command | Does |
|---|---|
| `/oz task <goal>` | Drive that goal's features to done, in priority order, in this session |
| `/oz start` | Spawn the backlog maintainer and a worker per goal, each in its own worktree |
| `/oz standup` | Cross-track state: counts, blocked, gates, worker liveness, **uncommitted work per worktree** |
| `/oz pause` / `/oz resume` | Broadcast to every worker, including ones not yet running |
| `/oz shutdown` | **Wind down for the night.** Broadcast stop, stash every uncommitted change in every worktree, record where |
| `/oz stop` | Same, plus release every claim — the *kill it* form |
| `/oz stashes` · `/oz restore <id>` | What was interrupted, and putting it back |
| `/oz refine` | **Both passes, in order** — goals, then the features under them |
| `/oz refine goals` | **Refine every unrefined goal in one pass.** Drafts, records, gates what is left |
| `/oz refine features` | **Give every open feature acceptance criteria in one pass** |
| `/oz goal` | Interactive: define a NEW goal. The conversation produces the name |
| `/oz review [id]` | Work through a derived checklist, a page at a time |
| `/oz gaps` | **What nothing tracks** — project-wide coverage analysis. Feature gaps to the backlog, missing goals to you |
| `/oz gaps features` · `/oz gaps goals` | The same analysis, filing only one half |
| `/oz boundaries` | What the project is **not** — stated non-goals plus every refusal and its reasoning |
| `/oz design <goal\|feature>` | Interactive back-and-forth to iterate a design, ending in one checkpoint |
| `/oz study <question>` | Investigate in depth; deliverable is a document and a recommendation |
| `/oz scan <dimension>` | Run the cheap probe and record parity — `documentation` or `code` |
| `/oz workers` | Who is alive, how long since each was heard from, what each holds |

**`/oz task` runs the loop here; `/oz start` spawns it elsewhere.** Use `task` when you want to watch it.

### How `/oz start` works

1. `goal_list` → ask which goals to work, respecting `max_parallel_goals` (default 2)
2. For each chosen goal, create or reuse a worktree — **one per goal**, since several sessions editing one checkout collide
3. Spawn a background session per goal:
   `claude --bg --agent oz-worker --cwd <worktree> -p "Work goal <name> via oz."`
4. Spawn the maintainer once: `claude --bg --agent oz-backlog`
5. Report what was started; watch with `/oz standup` or `claude agents`

**Never spawn workers without claims working** — two workers will take the same feature and you find out via a merge conflict.

**Start small.** Two goals, not all of them. Compounding errors get expensive fastest when nobody is reading.

### Reporting and hygiene

| Command | Does |
|---|---|
| `/oz status` | Counts by status and goal, pending gates, which tree was read |
| `/oz table [goal]` | Every item: id, title, kind, status, priority |
| `/oz history [id]` | The append-only record, stamped with git commits. Omit the id for the whole project |
| `/oz prune` | Goals holding nothing. Dry run unless told to apply |
| `/oz help` | This list, plus what is and is not built |

### The database itself

| Command | Does |
|---|---|
| `/oz db backup [label]` | Dump the tracker to `.oz/backups`, **verified before it is reported as taken** |
| `/oz db backups` | What has been taken, newest first, with sizes |
| `/oz db restore <name>` | Overwrite the live tracker from a dump. Takes a safety backup first and refuses without explicit confirmation |

**Take one before anything bulk** — a refine pass over every goal, a batch reassignment, a prune that will apply. Those are the operations that rewrite many rows on one call, and the tracker has no undo.

A dump is verified by reading it back: the expected tables must be present and the file must be non-trivial. An unverified dump is a file, not a backup — `pg_dump` can exit zero having written almost nothing.

**Restores are announced, never quiet.** `db_restore` refuses without `confirm: true`, and the safety backup it takes first is reported in the result, including when the restore then fails partway.

## The peer — the second party in every judgement

**Claude does not reason alone in this system.** Not because the reasoning is bad, but because one reasoner cannot find its own blind spot, and the principal cannot always supply one: when the question is a derivation they would have to take on trust, asking them is not review, it is handing over an unread liability. That is the problem the `ask-chat`, `ask-claude` and `ask-deepseek` channels were built to solve, and oz now depends on them rather than mentioning them.

**oz refuses work product with no conferral attached.** Goals, features, studies, checkpoints and finished code all require one. This is enforced by the tools, not requested by this document, and the reason is on the record: the `actor` field has accepted the value `chat` since the first commit and has never once held it. Prose that recommends conferral gets skipped.

### The loop

It is a conversation, not a single shot. Same algorithm the `ask-*` skills describe:

1. **Put your actual draft and your actual reasoning to the peer** — at full technical depth, especially the parts you are least sure of. Explaining down wastes the channel.
2. **Settle what it says it lacked.** Every reply states whether its context was sufficient. Supply what it names and continue the thread. Skipping this is how a confident, wrong answer gets through.
3. **Check what it asserts.** It will name files, symbols and flags that do not exist.
4. **Say where you disagree.** A conferral where one side defers is worthless.
5. **Keep going while it is still converging.** A genuine disagreement worth one more round is worth having.
6. **Stop when you are going in circles** — and record that honestly.

### How it ends, and who hears about it

| Outcome | Meaning | Consequence |
|---|---|---|
| `converged` | Both landed in the same place | Recorded. The principal is not involved |
| `converged_after_revision` | The peer moved you, **and you applied the change** | Recorded with what changed. The principal is not involved |
| `stalemate` | Circling the same ground, or past the round cap | **Hard gate — the principal's** |
| `regression` | A round contradicted what both had settled earlier | **Hard gate — the principal's** |
| `unresolved_context` | It named something it needed that cannot be supplied | **Hard gate — the principal's** |

**Incorporate; do not merely log.** `converged_after_revision` means the goal statement, the acceptance criteria, the falsifier were *revised* and the revised version is what you record. The tool refuses the outcome unless you state what was incorporated. Feedback filed beside an unchanged draft changes nothing and reads as diligence — that is the specific failure this exists to prevent.

**Record your framing verbatim, in `asked`.** Not a summary of it. You choose what the peer sees, so you can produce agreement by asking a leading question, and from the outside that is indistinguishable from independent agreement. The framing on the record is what makes it distinguishable. Record `lacked` for the same reason.

### Soft and hard gates

**A soft gate never reaches the principal.** It is a fork two specialists can settle, so it is raised *into the loop*: `gate_raise` refuses an `architectural` or `install` gate that arrives without a conferral, because escalating rather than thinking is exactly what made the queue unreadable. A converged conferral closes it as `settled` — logged, visible in the next question round as decided-not-asked, and reopenable with `gate_reopen`.

**`spend` and `irreversible` gates are always hard.** Two models agreeing is not authorisation to spend the principal's money, and it is not consent to do something with no undo. A conferral does not override a standing rule.

**A hard gate arrives with the argument already had** — both positions, the round count, and why the loop failed. The principal is answering the residue where two specialists genuinely disagree, which is where their judgement is the thing that is actually needed.

### Which channel, and what it costs

**Naming the peer generically is how a refine pass ends up costing an hour.** The three channels are not interchangeable, and the expensive one is the default nobody chose.

| Channel | What it is for | Cost per call |
|---|---|---|
| `ask-chat` (ChatGPT/Codex) | **The default.** Derivation from documents, design argument, anything where a second specialist reading the same files is the point | Fast. Reads files itself, one pass |
| `ask-claude` | A derivation that needs checking **line by line** — mathematics, whether a proof holds, whether an algorithm is correct | `effort: high`, `rounds: 2`, timeout 240s *per round*. **Budget eight minutes**, and pass `rounds: 1` to halve it |
| `ask-deepseek` | A different training lineage, so it disagrees in different places. Reach for it when the question turns on judgement or approach rather than a derivation | `effort: max`, `rounds: 2` |

**Use `ask-chat` unless you can say why not.** Goal and feature refinement is derivation from documents that already state the answer; running it through a max-effort line-by-line checker spends twenty minutes proving something that was written down. The channel is recorded per conferral, so a batch can mix them.

**When you do reach for `ask-claude`, pass `rounds: 1` unless the second pass is the point.** The first round interrogates; the second deepens its own questions. For a check, one is usually enough and it halves the wall clock.

**`effort: max` is a deliberate argument, not a default.** It was the default once and cost an hour on a batch that wanted one fast pass — slow enough that the call could not be told apart from a dead one. Raise it for a question that earns the wait, and say so before you make the call.

**The rounds compound, and they are not the same rounds.** oz's cap of 4 counts *conferral* rounds — your exchanges. `ask-claude` runs 2 internal passes inside each one. Three conferral rounds on that channel is six max-effort runs. Watch for this before starting a loop there.

**There is no progress output.** Every channel is a synchronous call with no streaming, so a long one is indistinguishable from a hung one. Say what you are waiting on and roughly how long before you make the call, so silence is expected rather than alarming.

### Who drafts

The peer is a checker in most places and the **author** in one.

| Activity | Primary | Checker | Channel |
|---|---|---|---|
| `study_design` — method, decisive evidence, falsifier | **peer** | Claude | `ask-chat`, or `ask-claude` if the method is mathematical |
| Anything turning on mathematics or a derivation | **peer** | Claude | `ask-claude` |
| `goal_refine` / `feature_refine` — drafting from documents | Claude | peer | `ask-chat` |
| `checkpoint` — a design session's output | Claude | peer | `ask-chat` |
| A finished diff | Claude | peer | `ask-chat` |

**Pre-registration is the peer's to write.** A method is attacked best by whoever did not write it, and the falsifier — how would my expected answer be wrong — is precisely the question a single reasoner is least able to ask itself.

**One conferral per batch means one call, not one per item.** `goal_refine_batch` and `feature_refine_batch` take a single conferral covering everything in the call, because the pair argues about the *set* — whether the objectives overlap, whether one swallows another, whether the criteria are consistent — and that argument does not decompose. Five goals is **one** exchange with all five in front of the peer, not five exchanges. Doing it per item multiplies the wall clock by the batch size and asks a worse question each time.

### Code

**A feature cannot reach `done` until its diff has been through a peer.** Checked against the database, not taken as an argument: record the review first with `confer_record(subject_kind: 'diff', subject_id: <id>)`, then mark it done. A worker cannot review its own work and close it in the same call, which is the point — `done` is the claim that costs most to be wrong about and the one an unattended worker makes about itself.

Put the **actual diff** to the peer, not a description of it.

### Reporting

`confer_digest` shows where the peer changed the answer and where it could not settle something. Report both. Showing only the first would make the channel unfalsifiable, and "the peer did not move the needle" is a real and useful outcome.

### Blocked work, and winding down

**A worker skips what a gate is holding; it does not stop.** `feature_ready` returns `skipped_pending_a_gate` alongside the ready list. A dependency clears when another feature is done, which a worker can go and cause; a gate clears only when the principal answers it, which the worker cannot influence at all — so stalling a whole goal on one open question wastes the worker.

**Say what was skipped, out loud, every time.** A worker that silently works around a blocked item looks identical to one that finished the goal. The principal cannot tell that four items are waiting on a question they could answer in a minute.

**On resuming, call `feature_unblocked` before `feature_ready`.** Answering a gate changes a gate row and nothing else, so the work it was holding stays invisible unless something looks — and the gate's `decision_note` is the answer that work was waiting on. Read it before starting.

**`/oz shutdown` leaves the project resumable.** It broadcasts stop, then stashes every uncommitted change in every worktree — untracked files included, because a half-built feature is usually new files and a stash that leaves them behind is worse than none: the tree looks clean and the work is still there to be clobbered. Each stash is recorded against the feature it belongs to.

**It does not wait for workers.** Waiting on one that may not poll again turns a wind-down into a vigil. Anything written afterwards is caught by the next run, and claims expire on their own.

**`/oz stop` is the same plus releasing every claim** — for when processes are being killed rather than asked to stop. Deliberately not the default: releasing the claim of a worker that is still writing invites two workers onto one feature.

**Restores apply by sha, and do not drop the stash.** A restore that conflicts can be retried or abandoned without the work having evaporated. It refuses onto a dirty worktree — stacking a stash on top mixes two sets of half-finished work with no way to separate them afterwards.

## Agents

| Agent | Runs | Does |
|---|---|---|
| `oz-worker` | one per goal, own worktree | Claims the next ready feature, builds it, records evidence, releases |
| `oz-backlog` | its own session | Expands each new gap into implied risks and dependencies; links them; keeps goals usable |
| `oz-capture` | per turn, cheap model | Records what a turn implied that would otherwise be lost |
| `oz-triage` | before a checkpoint | Dedups, and splits `peers` from `principal` so the human reads a short list |
| `oz-study` | its own session, slow | Investigates, writes the document, links what it spawned and killed |

**No agent may call `gate_decide`.** An agent approving its own gate makes the mechanism theatre.

### `/oz design` — the checkpoint pattern

**Design is invention.** It is the session for the software-design work that cannot be derived from what already exists: choosing an architecture, inventing a mechanism, deciding how a thing should fundamentally behave. It is the expensive kind of thinking, and it is the only kind that needs the principal in the room.

**It is not refinement.** Filling in acceptance criteria, re-prioritising, splitting an item that turned out to be two, working out the obvious implications of a decision already taken — a worker does all of that by reasoning from what is defined, and raises a gate when it hits a fork it cannot settle. None of it needs a design session.

The tell is not new-versus-edited rows. It is whether the answer was **derivable**. If a competent worker could reach it from what is already written down, it was refinement and belongs in the work itself. If it required a judgement nobody had made yet, it was design.

Running a design session on derivable work is the expensive failure: it feels productive, occupies the principal, and invents nothing.

1. Understand the problem — what is being attempted, what constrains it, what already exists that it must live beside
2. Work the design out with the principal, arguing the alternatives. **Do not record anything yet** — a design under discussion is not a decision, and writing rows mid-argument fossilises positions nobody has agreed to
3. When you reach consensus, record it in **one** `checkpoint` call

The checkpoint takes **everything the session produced, not just the features**: risks noticed, data sources needed, guardrails implied, decisions taken. Use the `kind` field — `data_source` and `decision` exist for this. Give each item `acceptance` while the design is fresh; retrofitting it later is how "done" becomes a matter of opinion.

One call, one transaction, one grouping id — so the batch is recoverable as a unit and you can tell later which rows came from that sitting. Duplicates are reported rather than skipped, and "three of your fourteen already exist" is information the session should see.

### `/oz refine` — the whole lot at once

**This is the normal way to refine.** One command over everything, not a sitting per item.

**`/oz refine`** runs both, in this order and never the other:

1. `/oz refine goals` — every goal that needs one gets an objective
2. `/oz refine features` — every open feature gets acceptance criteria

**The order is load-bearing, not tidiness.** Acceptance criteria written under a goal with no objective are written against nothing: *done* only means something relative to what the goal is for. Refine features first and the criteria are invented rather than derived, and they read exactly the same afterwards — which is why `feature_unrefined` now reports `under_unrefined_goals`, so the ordering is visible rather than remembered.

**Two conferrals, not one.** The batches argue about different things — whether the objectives overlap versus whether the criteria are testable — so they do not fold into a single exchange. Two peer calls total for the whole project, which is still two rather than seventy-six.

Run the halves separately when you only need one: after `/oz gaps` files new features, `/oz refine features` alone is right, since the goals have not moved.

**`/oz refine goals`**

1. `goal_unrefined` for the work list — each row carries its `doc_ref` where one is known — and `project_boundaries` for what is already ruled out
   - Each row carries a `reason`: `no_objective` means nothing was ever written; **`no_conferral` means one model wrote it and nobody argued with it**. The second reads as finished, which is why it needs surfacing — draft against the existing text rather than from scratch, and put the disagreement to the peer.
2. **Read each source document once, then slice it by heading.** Goals whose `doc_ref` is null are the ones to locate; goals that have one are read straight from that section. Every goal's preamble already states its objective, so drafting is derivation, not invention
3. **Confer once, on the whole set.** One `ask_chatgpt` call with all the drafts in front of it — not one per goal. Say what you are waiting on before you make it, since the call produces no output until it returns
4. Record them all with `goal_refine_batch`, **setting `doc_ref` on every goal** — file plus heading anchor — and the one conferral covering the batch. The tool stamps the commit it was read at
5. **Raise a gate for each genuine decision** that the documents do not settle, and say so in the summary
6. Then derive each goal's feature checklist with `derive_features` and review

**Read the file once.** Several goals usually live in one document as sibling headings, so a read-per-goal is the same file two or three times over. Read it, split on the headings, draft the lot.

**Set `doc_ref` even where the section was thin.** The pointer is what turns the next pass from a search into a lookup, and it is the only thing that later distinguishes an objective lifted from a document from one an agent invented because the document said little — which matters most for exactly the goals where it said little. `refined_commit` records the tree it was read at, so a reader can diff what has changed underneath since.

**`/oz refine features`**

1. `feature_unrefined` for everything open with no acceptance criteria
2. Derive acceptance from the body, the code and the docs
3. Apply with `feature_refine_batch`
4. **Anything genuinely undecidable becomes a gate, never a guess**

The principle both share: **drafting is cheap and derivable; decisions are expensive and few.** Do all the drafting in one pass, and spend the principal's attention only on what the documents cannot settle. A refinement flow that asks a question per item spends their time on the part that needed no input.

Report as two numbers — refined and remaining — and list the gates raised.

### `/oz goal` — defining one, and per-goal refinement

**One command, two conversations, distinguished by whether you name a goal.**

**`/oz goal`** with no name **defines** one. Do not ask for an identifier up front — nobody should have to name a thing before working out what it is. The name falls out of the conversation, and `goal_define` records it at the end, followed by `goal_refine`.

**`/oz goal <name>`** **refines** an existing one, and carries an obligation definition does not: once the objective is agreed, **re-test what is already filed under it** with `goal_membership`. Anything that does not serve the objective, or falls inside the non-goals, moves with `feature_reassign` — the id never changes, so commit messages and worktree names still resolve, and the move is recorded with its reason.

That re-test is not housekeeping. The imported features inherited their goal from **which document heading they sat under** — a filing location, not a judgement that the item serves the objective, because at import time there was no objective to test against. A goal statement that is never checked against its own backlog describes an intention rather than the work.

**A goal session must produce work, not just an objective.** After the objective is agreed, derive a candidate feature set from the documentation and the existing features with `derive_features`. They land **in the backlog at `proposed`** — recorded, not yet agreed — rather than in a side queue, because work waiting in a parallel table disappears when a review is abandoned halfway.

Then review a page at a time (`derive_page`, 8 by default — a long list gets skimmed, and a skimmed checklist is worse than none because it looks reviewed) and decide with `derive_review`.

**Rejection means two different things, and conflating them buries good work:**

| Reason | What happens |
|---|---|
| `wrong_goal` | The feature **is** wanted, it was filed in the wrong place. **Moved**, not dropped. `reroute_goal` required |
| `not_wanted` | A decision about the project. Dropped, and suppressed from re-derivation |
| `duplicate` / `superseded` | Same |
| `unclear` | Dropped, but may return once it can be stated properly |

**A rejection requires a rationale.** Not the category — the reasoning. Accumulated, those rationales become the project's negative definition: `/oz boundaries` reads them back alongside every goal's stated non-goals. "No" without a reason stops one item and teaches nothing, so the same idea returns next month in a slightly different shape and has to be refused again.

**Read `project_boundaries` before deriving anything.** Re-proposing across a settled boundary wastes a review round and teaches the principal that the queue does not learn.

A goal with only a name and a priority is a filing label. Nothing in it says what is being attempted, so a worker cannot tell whether the feature it is about to build serves the goal or merely sits under it — and an autonomous system is then ordering work it does not understand.

Work out, together:

| | |
|---|---|
| **Objective** | What is actually being achieved, in the principal's terms rather than the code's |
| **Why it matters** | And what happens if it is not done |
| **Done means** | How anyone can tell the goal is finished, not merely worked on |
| **Non-goals** | What is deliberately excluded |
| **Constraints** | What must hold — budget, latency, compatibility |

**Push hardest on non-goals.** It is the field people skip and the one that does the work: goal drift is rarely someone pursuing the wrong objective, it is someone pursuing a defensible neighbouring one. A goal that excludes nothing constrains nothing.

**Push hardest after that on done-means.** Without it a goal cannot be finished, only worked on indefinitely.

Record with `goal_refine` **once, at consensus** — not as the conversation goes. `/oz goals` shows what is refined; `goal_unrefined` shows what is not, worst first.

### `/oz gaps` — what nothing tracks

**`derive_features` cannot find this and never will.** It is goal-scoped: it asks what *one* objective implies, so it only ever finds work inside a goal somebody already wrote. Work falling between two goals, or outside all of them, is invisible to it by construction — and that is the class of gap that costs most, because a missed feature inside a goal surfaces the next time anyone reads the goal, while a missing goal never surfaces at all.

1. `gap_scan` — every goal in its own words, what each holds, and every settled refusal. Unsummarised on purpose: a gap is noticed by reading the actual wording, not by looking at counts
2. Look for three things, in order: a **done-means clause** nothing tracked can satisfy; a **seam** between two objectives where both assume work and neither claims it; something the project plainly needs that **no objective covers at all**
3. Check every candidate against the refusals. **A settled refusal is a decision, not an oversight**, and re-proposing one teaches the principal that the queue does not learn
4. Confer once over the whole set — coverage is argued as a set, not per candidate
5. `derive_gaps`. Feature gaps land in the backlog at `proposed`; review them with `/oz review` like any other derivation

**`/oz gaps features` and `/oz gaps goals` bound what is filed, not what is examined.** Unlike `/oz refine`, these are not two passes — both kinds of gap come out of one reading of one frame, because you cannot tell a missing feature from a missing goal until you have decided whether an existing objective covers it, and that decision *is* the analysis. So a scoped run still reads everything. If it finds something outside its scope, recording is **refused** rather than dropped: a finding already made must not be thrown away to satisfy a filter. Re-run with `all`, or file the other half separately.

**A non-goal is not a gap. It is the answer.**

**Missing goals are hard gates, always.** Not because the pair cannot judge one — because `gate_reopen` cannot unwind it. Once a goal exists and features route into it, reversing the decision leaves an orphaned goal holding real work. Creating a goal also reshapes what every feature hangs off and where every id prefix comes from. Same line as `spend` and `irreversible`: a judgement about what can be undone, not about competence.

**Finding nothing is a real outcome, and still needs a conferral.** "Nothing is missing" is a claim about the whole project, and the one most worth a second party on — one model saying it alone is exactly the case the peer exists to catch. Record it; do not manufacture candidates to look productive.

### `/oz study` — design, execute, fold back

**Three interactive sessions exist: `/oz goal`, `/oz design`, `/oz study`.** All three run to consensus with the principal and record once. Everything else in oz is derivable work.

A study has three phases and **starts at design, not execution**:

**1. Design — with you.** Agree what the question actually is, then the method: the data, the comparison, the unit of analysis; what evidence would be **decisive** in either direction; and what would **falsify** the expected answer. Recorded once with `study_design`.

This is **pre-registration**, and it is why the phase exists. A method chosen after seeing the data can be selected — consciously or not — for the answer it produces. That is the specification-search problem this project keeps hitting elsewhere, and fixing the method first costs a conversation that was going to happen anyway.

**A study with no stated way to be wrong is advocacy with citations.** Push hardest on the falsifier.

**2. Execute.** `oz-study` runs what was agreed and will not start without a recorded method. If the agreed comparison turns out not to answer the question, it comes back to you rather than quietly substituting another — method revisions are counted, because a silently revised method is indistinguishable from a fitted one.

**3. Fold back.** The findings return with the features they **spawned**, **killed** or **informed**. `killed` matters as much as `spawned`: without it the reason something was dropped disappears and it gets re-proposed by someone who never read the study.

**Concluding "do not build this" is a successful study.**

## Which tool backs which command

All 63 tools take an optional `cwd`. **Default to the session's own working directory** — inside a worktree that is the worktree, which is what you want.

| Command | Tool |
|---|---|
| `next` | `feature_ready` |
| `blocked` | `feature_blocked` |
| `add` | `feature_propose` |
| `link` / `unlink` | `feature_link` / `feature_unlink` |
| `parity` | `parity_gaps` |
| `cover` | `parity_set` |
| `goals` | `goal_list` / `goal_set` |
| `goal` (define) | `goal_define` → `goal_refine` → `derive_features` → review |
| `review` | `derive_page` → `derive_review` |
| `gaps` | `gap_scan` → `derive_gaps` → `derive_page`/`derive_review` |
| `gaps features` / `gaps goals` | `derive_gaps` with `scope` |
| `refine` | `goal_refine_batch` then `feature_refine_batch`, in that order |
| `refine goals` | `goal_unrefined` → `goal_refine_batch` |
| `refine features` | `feature_unrefined` → `feature_refine_batch` |
| `boundaries` | `project_boundaries` |
| `goal <name>` (refine) | `goal_show` → `goal_refine` → `goal_membership` → `feature_reassign` |
| `prune` | `goal_prune` |
| `status` | `tracker_status` |
| `table` | `feature_list` |
| `history` | `feature_history` |
| `task` / `start` | `feature_ready` + `feature_claim` + `feature_release` (agents do the loop) |
| `standup` | `standup` |
| `pause` / `resume` | `directive_issue`, and workers `directive_poll` / `directive_ack` |
| `shutdown` / `stop` | `oz_shutdown` (`force:true` for stop) |
| `stashes` / `restore` | `stash_list` / `stash_restore` |
| `next` (after a gate is answered) | `feature_unblocked` |
| `scan` | `parity_scan` |
| `design` | `checkpoint` (one call, at the end) |
| `study` | `study_open` → `study_design` (at consensus) → execute → `study_outcome` / `study_conclude` |
| `workers` | `worker_list`, fed by `worker_heartbeat` |
| `gates` | `gate_list` |
| `questions` | `gate_queue` then `gate_decide_batch` |
| `approve` / `reject` | `gate_decide` |
| `confer` (record an exchange) | `confer_record` |
| `confer history` | `confer_history` |
| `confer digest` | `confer_digest` |
| `reopen` | `gate_reopen` |
| `db backup` | `db_backup` |
| `db backups` | `db_backups` |
| `db restore` | `db_restore` |

## Recording items — the bar

Only record what **would otherwise be lost**, is **actionable**, and is **not already tracked**. `feature_propose` refuses likely duplicates and hands back the candidates; when that happens, update the existing item rather than forcing a near-copy in. The failure mode this guards against is a backlog nobody reads.

Every item needs a **goal** — it is how work gets picked up, and an unassigned item is one nobody owns. Use an existing goal where one fits (`/oz goals` shows them); `Miscellaneous` exists as a last resort, not a default.

Set `actor` to who is proposing: `claude`, `chat`, or `user`.

## Gates — banked, then answered in a round

Gates are how unattended work reaches you **without interrupting you** — and most of them never reach you at all. An agent that hits a fork raises it into the conferral loop first; only what Claude and the peer could not settle is promoted to you. See **The peer** above for which is which. `/oz questions` then presents everything pending as a Q&A you answer in one sitting — semi-daily is the intended cadence.

**Raising a gate well is most of what makes the round fast.** Every gate should carry:

| | |
|---|---|
| **What it blocks** | `blocks` — feature ids stalled by it. Age plus blast radius is what makes a gate urgent, and neither is visible from the question |
| **Options** | Stated so they can be chosen between, not described in prose |
| **Recommendation** | What the raiser would do, and why |

**A gate that only asks is a gate that gets deferred.** One that arrives with options and a recommendation can be answered in seconds — which is the difference between a round that clears and one that grows.

`gate_queue` orders oldest first and reports `age_hours` and `asked_count`. **A gate asked three times and still open is usually badly posed, not merely awkward** — rewrite it rather than asking a fourth time.

Answer with `gate_decide_batch`. Decisions apply independently, so nine of eleven is a normal outcome and one bad id does not discard eight good answers. **Record the reasoning in `note`** — it outlives the decision, and the next person to ask the same question will find it.

### `/oz watch` — being told, rather than checking

Start a watcher and leave the session open; a line arrives when a question is raised, so you find out without polling.

```
Monitor(command: 'node c:/src/feature-tracker-mcp/bin/watch.mjs "<project>" 30000',
        description: 'oz: pending questions', persistent: true)
```

It is deliberately narrow: **only things waiting on a human produce a line.** A watcher that reports activity trains you to ignore it, and then it reports nothing useful at the moment it matters. Progress belongs in `/oz standup`, which you read when you choose to.

Three kinds of line, and nothing else:

- **`NEW QUESTION`** — a gate was just raised, with what it blocks and the recommendation
- **`STILL OPEN <n>h`** — re-announced every few hours (`OZ_WATCH_NAG_HOURS`, default 4), so a question raised while you were away does not sit silently after one notification
- **`All questions answered`** — the queue emptied, which is worth exactly one line

Stop it with `TaskStop`, or leave it for the session.

Raise a gate rather than deciding alone when the choice is **architectural**, an **install**, a **spend**, or **irreversible**. A gate is a question the principal answers; raising one is not an admission of confusion, it is the mechanism working.

**Never approve a gate you raised.** `gate_decide` is the principal's, and an agent deciding its own gate makes the whole mechanism theatre.

## Reporting counts

Report progress as **two numbers, never a ratio** — `23/75, +2 done, +3 tracked`. The numerator is what converged; the denominator growing means real work was found. A percentage reads that discovery as regression and would discourage exactly the behaviour the tracker exists to produce.

Say **stalled** when nothing has moved, rather than dressing activity up as progress.

## `docs/feature_tracking.md` — the one deliberate exception

Goal objectives currently live nowhere but that file's H2 sections, which is why `/oz refine goals` reads it. That is the **only** sanctioned read of it, it is a one-time lift into the database, and it is why `doc_ref` exists: after the lift the pointer records what was read and the file is not consulted again.

Everywhere else the rule below holds — the file is being superseded and is stale relative to the database. Do not read it for status, for what is done, or as a fallback when the tracker is unreachable.

## When the database is down

The tracker runs in Docker and starts the daemon itself if it is stopped. If it still cannot connect, say so plainly and name Docker — do not report tracker data you could not read, and do not fall back to `docs/feature_tracking.md`, which is being superseded and is now stale relative to the database.
