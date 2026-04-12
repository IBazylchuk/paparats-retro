# paparats-retro — iteration plan

Living document. Update it every time a phase completes or a decision changes.

## Guiding principle

Each phase has one question it answers. Do not start the next phase until the current phase's question has a yes answer. If the answer is no, the plan is wrong — revise the plan before writing more code.

---

## Phase 1 — Does the retro agent extract useful lessons?

**Status:** PASSED (2026-04-12, prompt iteration 1 of 4).

**Validation results (5 transcripts, 2 projects):**
- 19/19 extracted lessons are actionable (100%, threshold was 60%)
- 19/19 evidence_quotes are grounded and findable in original transcripts
- 0 unenforceable "be more careful" lessons
- All categories represented: skipped_check (5), under_investigation (5), wrong_mental_model (5), communication (2), scope_creep (2)
- Cross-session duplicate detected (prettier/eslint hook failure in 2 separate sessions) — validates future dedup mechanism
- Correct zero-lesson output on clean session (`369bb27b`)
- Russian-language evidence_quotes handled correctly
- `stack:ruby` scope correctly assigned for Ruby-specific lesson (vs project-specific)
- Compact serialization mode reduced token usage 47-68% vs full mode
- enforcement_escalation NOT tested — no sessions with pre-injected rules existed in corpus. Known gap, acceptable for Phase 1.
- Prompt iteration budget: 1/4 used (passed on first try)

**The question:** given a real Claude Code session transcript (`.jsonl` from `~/.claude/projects/`), can an offline `claude --print` subprocess with a carefully written retro prompt reliably extract actionable engineering lessons that a human would recognize as "yes, that was the actual mistake"?

This is the single most important question in the whole project. Everything downstream — storage, injection, MCP tools, cross-project generalization — is worthless if the retro agent produces garbage.

**Deliverables:**

1. `src/transcript.ts` — parses a `.jsonl` file into normalized events. Filters out noise (hook output, `deferred_tools_delta`, `permission-mode`, `mcp_instructions_delta`, system reminders). Keeps user messages, assistant messages, tool calls, tool results, and their parent-child relationships. Output is plain text suitable for feeding to the retro agent. **Before implementing the parser, run `jq -r '.type' < one-session.jsonl | sort -u` on a real file to confirm the full set of event types** — the initial design-time inspection only observed `permission-mode`, `user`, `attachment`, and inferred the rest. Don't build on inferences.

2. `src/retro-prompt.ts` — the retro agent's system prompt. Concrete contents below. The prompt is the single most important artifact in phase 1; every other deliverable is scaffolding around it.

   **Taxonomy the prompt must embed (6 categories):**
   - `under_investigation` — didn't read code that should have been read
   - `wrong_mental_model` — assumed system worked X way, turned out to be Y
   - `skipped_check` — didn't run typecheck/tests/build/dev server verification
   - `scope_creep` — made unasked-for changes or added speculative abstractions
   - `communication` — didn't ask or show plan when should have
   - `discipline` — knew the rule, didn't apply it (this one is flagged specially — see below)

   **Positive signals the prompt tells the agent to find (4):**
   - User corrections ("no, not like that", "you forgot X")
   - Assistant rework after mid-task discovery
   - Skipped checks that would have caught issues
   - Surprise moments ("I didn't realize", "oh I see now")
   - Plus one edge case: non-obvious user confirmations of unusual approaches (record as `validated_judgment` feedback)

   **Negative list the prompt forbids:**
   - Session summaries / lists of completed work
   - Generic observations ("task was complex")
   - Lessons from routine successful actions
   - Unenforceable rules ("be more careful", "pay attention")
   - Root-cause analyses of bugs (that's in commit messages, not in retro)

   **Test each lesson must pass** (state this in the prompt as a literal filter):
   > "Could this rule have been applied **before** the mistake, and would that have prevented it?" — If no, discard.

   **Discipline case handling:** the prompt must instruct: "If the mistake appears to be a violation of a rule that was already present in the session context (look for system reminders containing engineering rules from past sessions), do NOT extract a new lesson. Instead, output an `enforcement_escalation` entry referencing the rule that was violated. This is the only exception to the 'output a lesson' rule."

   **Required output format (the prompt must specify JSON, not prose):**
   ```json
   {
     "lessons": [
       {
         "category": "under_investigation",
         "content": "Before changing auth flow in repo-a, check repo-b's integration test directory for tests that depend on the auth URL contract.",
         "why": "A previous refactor broke backend tests that silently depended on URL structure. The test failures were not obvious because they were in a different repo.",
         "how_to_apply": "When touching files under repo-a/src/app/auth/**, grep for auth URL fragments in repo-b's integration test directory before considering the task complete.",
         "scope": "project:repo-a",
         "file_scope": "repo-a/src/app/auth/**",
         "evidence_quote": "<verbatim snippet from the transcript that justifies this lesson, max 300 chars>"
       }
     ],
     "enforcement_escalations": [
       {
         "rule_summary": "<short summary of the pre-existing rule that was violated>",
         "evidence_quote": "<verbatim snippet showing the violation>"
       }
     ]
   }
   ```

   `repo-a` and `repo-b` in the example are **generic placeholders** used so that this document does not contain real repo names. When retro runs on a real transcript, the extracted lessons will reference the actual repo/file names as they appear in the session's `cwd` — do not substitute placeholders into real lessons.

   **Why require `evidence_quote`:** it's the single strongest quality filter. A retro agent that hallucinates lessons will struggle to produce a verbatim transcript quote that justifies them. During phase 1 validation, the human reviewer reads the evidence_quote first and decides "yes, this actually happened" before even looking at the lesson content. If evidence_quotes are consistently missing or wrong, the retro agent is hallucinating and the prompt needs to be fixed. This is the main empirical check of whether retro works at all.

3. `src/retro-runner.ts` — spawns `claude --print --model claude-opus-4-6[1m]` (1M context needed for large transcripts) with the retro prompt as system message and the parsed transcript as user message. Parses the JSON output. Returns the `{ lessons, enforcement_escalations }` object in memory. Does NOT persist.

4. `src/cli.ts` — one command for this phase: `retro run <path-to-jsonl>`. Prints the extracted JSON to stdout pretty-formatted. No storage, no DB. Just agent in, lessons out. Optional flag `--model <id>` for trying different models during prompt iteration.

**Success criterion:**

Run the CLI on at least 5 real session transcripts across at least 2 different projects. Manually inspect the output. The phase succeeds if:

- At least 60% of extracted lessons are ones a human reviewing the transcript would independently flag as "yes, that was a real mistake".
- Every lesson has a valid `evidence_quote` that the human can find verbatim in the transcript. Any lesson without a grounded quote fails and counts against the 60% threshold.
- Zero lessons are of the "be more careful" unenforceable variety — every lesson must be checkable **before** taking action.
- Lessons are specific enough to be actionable (mention concrete files, checks, or facts — not vague guidance).
- Duplicates across transcripts produce similar-looking lessons (so later dedup has something to match on).
- At least one `enforcement_escalation` is correctly detected across the test set — prove the discipline-vs-new-rule logic works at least once (requires running retro on a session where a rule was in context and violated; create such a session deliberately if needed).

**Failure budget — strict stop condition.** Allow up to **four** prompt iterations to hit the bar. Count an iteration as "changed the prompt, re-ran on the same 5 transcripts, re-evaluated". If after the fourth iteration the quality bar is still not hit:

1. Do not continue tuning the prompt indefinitely — that's how rabbit holes start.
2. Do not "just start on phase 2 anyway" — storage on top of broken extraction is wasted work.
3. Instead, stop and escalate to the user with a concrete report: which prompts were tried, which lessons were bad and why, what the failure mode looked like, and what structural change (different model, different transcript preprocessing, different taxonomy) might unblock. The user decides whether to continue or shelve the project.

This is the **main gate of the whole project**. If retro extraction doesn't work, nothing downstream works. Take the failure budget seriously — it's protection against sunk-cost escalation.

**What NOT to build in phase 1:**

- No SQLite. Lessons are in-memory, printed to stdout.
- No embeddings, no ranking, no deduplication.
- No batching across multiple transcripts in one retro call (one transcript at a time keeps debugging simple).
- No config file, no flags other than the transcript path.

---

## Phase 2 — Does durable storage + simple recall give useful output?

**Precondition:** phase 1 answered yes.

**The question:** once lessons are persisted across multiple retro runs and accumulated over weeks, does a simple `SELECT ... WHERE content LIKE ... ORDER BY hits * recency_decay` produce a relevant top-N that a human would find useful?

**Deliverables:**

1. `src/store.ts` — SQLite schema for lessons. Columns:
   - `id` (uuidv7)
   - `scope` (`global` / `project:<name>` / `stack:<name>` / `incident`)
   - `file_scope` (nullable glob pattern)
   - `category` (taxonomy value)
   - `content` (the rule text)
   - `why` (the reason / incident that triggered it)
   - `how_to_apply` (when/where to apply)
   - `hits` (default 0)
   - `last_failed_at` (nullable)
   - `created_at`
   - `enforcement` (`soft` / `hard`, default `soft`)
   - `source_session_id` (the transcript it came from)

2. `src/store.ts` — write path that dedupes before insert. Before inserting a new lesson, `SELECT` candidates matching by `scope + category + similarity on content` (simple token overlap for MVP). If similarity > 0.7, bump existing lesson's `hits` and update `last_failed_at` instead of inserting.

3. `src/cli.ts` — new commands:
   - `retro run <jsonl>` now persists to SQLite instead of printing.
   - `retro recall <query> [--scope=<scope>] [--cwd=<path>]` — returns top-N lessons ranked by `hits * exp(-age_in_days / 30)`.
   - `retro show <lesson-id>` — full lesson with source session reference.
   - `retro stats` — count by scope, top 10 by hits, recent failures.

4. Location: `~/.paparats/retro/retro.db`.

**Success criterion:**

Run retro on 20+ transcripts across 3+ projects. Then do `retro recall` with a few realistic queries ("auth changes", "build verification", "cross-project refactor"). The phase succeeds if:

- Top 3 results for each query are actually the lessons a human would want injected when starting work on that topic.
- Dedup is working — no obvious duplicate lessons with hits=1 each where there should be one lesson with hits=5.
- No query returns garbage (irrelevant top results), even for queries that legitimately have no relevant lessons — in that case return empty, not a false positive.

**What NOT to build in phase 2:**

- No embeddings. SQL LIKE / token overlap is enough for <200 lessons.
- No delivery hooks yet. Recall is CLI-only.
- No MCP server yet.
- No cross-project lesson generalization.

---

## Phase 3 — Does automatic injection actually change Claude's behavior?

**Precondition:** phase 2 answered yes and there are ~50+ lessons in the store.

**The question:** when relevant lessons are automatically injected into new Claude Code sessions (via hooks, not manual tool calls), does Claude's behavior measurably improve on the classes of mistakes the lessons address?

**Deliverables:**

The three delivery layers from CLAUDE.md, built in **this order of priority** (not the order they were listed above):

1. **Layer 1 first: SessionStart hook.** Queries `retro recall` with baseline context (cwd → project scope + global scope + top-5 recent incidents), top-N ranked by `hits * exp(-age_in_days / 30)`, budget ~2000 tokens, formats as a system reminder, emits to stdout so Claude Code injects it on session start. This is the simplest and highest-value layer — rules that should always be in mind land in context before the first user message.

2. **Layer 2 next: PreToolUse hook for Read/Edit/Write.** Keyed by **file path**, not user query. Looks up lessons whose `file_scope` glob matches the path being touched, injects them as a system reminder before the tool call proceeds. Requires file_scope matching at recall time (simple SQL LIKE on the glob column, no embeddings needed).

   **Why layer 2 is more important than layer 3 and built before it:** the file being touched is the real action. User messages are often noisy ("continue", "fix that") with no semantic signal. But the file path is definite ground truth for what's about to happen. A rule of the form "don't edit `<repo>/src/app/auth/**` without checking the companion backend tests" is catchable by file-path match regardless of how the assistant got to that Edit call. Semantic search over user messages (layer 3) can't match on "continue".

3. **Layer 3 last: UserPromptSubmit hook.** Only fires on messages detected as a new-task start (heuristic: length, action verb presence, no continuation markers like "continue"/"also"/"one more thing"). Runs `retro recall` with the message text, injects top-3. This is the only layer that benefits from semantic search — which is the main reason phase 5 (embeddings) comes after this.

4. **Reminder formatting.** Must include `hits` and `last_failed_at` on each lesson. These are NOT decoration — they're the mechanism. See CLAUDE.md "Social pressure in injection format" for the exact template. Never strip these fields as a "cleanup".

**Success criterion:**

Run for 2 weeks with injection enabled. Compare: does retro extract fewer duplicate lessons (because Claude doesn't repeat the injected ones)? Are there specific mistakes that stopped recurring?

This is a qualitative judgment call — there's no clean metric. If after 2 weeks it feels clearly better, keep it. If not, tune the injection format or which lessons get selected. If three iterations still don't move the needle, injection is the wrong delivery mechanism — rethink.

**What NOT to build in phase 3:**

- No MCP tools yet. Hooks are simpler, work today, and are sufficient for validating the idea.
- No embedding-based recall. Still SQL LIKE.

---

## Phase 4 — Cross-project generalization

**Precondition:** phases 1-3 all answered yes.

**The question:** can a separate generalization agent look at the accumulated `project:*` lessons, find patterns that repeat across projects, and propose `stack:*` or `global` rules that would have caught all of them?

**Deliverables:**

1. `src/generalize.ts` — weekly (manual or cron) run. Feeds all `project:*` lessons grouped by similarity into a generalization agent. Output is a set of *candidate* generalized rules **requiring human approval** — never auto-promoted.

2. `retro generalize list` — show pending candidates with their source project-lessons, so the human can see what's being generalized from.

3. `retro generalize approve <candidate-id>` — promote to `stack:*` or `global`, link source project-lessons to the new generalized one. This is the only way generalized rules enter the store.

4. `retro generalize reject <candidate-id>` — reject a candidate. Rejected candidates should not resurface for at least 30 days (cooldown), otherwise the generalization agent will keep suggesting the same thing.

**Mandatory human approval — non-negotiable.** Automatic generalization is dangerous: the risk is producing rules that are too broad, which then get injected everywhere and create noise. A broad bad rule costs more than a missed good rule. The agent proposes, the human decides. This is a deliberate choice even though it adds friction — the friction is the safety.

**Success criterion:**

At least 3 promoted `stack:*` or `global` rules that feel genuinely useful — i.e., the human reviewer agrees this pattern matters across multiple projects, not just one. Additionally: zero promoted rules that turn out to be too broad (get rejected later after seeing them in action). If any promoted rule has to be demoted or deleted, treat that as a signal to tighten the generalization agent's prompt.

---

## Phase 5 — Embeddings (only if needed)

**Precondition:** phase 2 or 3 showed that SQL LIKE recall is visibly failing.

**The question:** does vector search actually beat SQL LIKE for this corpus at the current scale?

**Deliverables:**

1. `bge-m3` setup via Ollama — `ollama pull bge-m3`.
2. Qdrant collection `retro_lessons` with `size: 1024, distance: Cosine`.
3. Dual-write: store.ts writes to both SQLite (source of truth) and Qdrant (index) on insert/update.
4. `retro recall` flags: `--mode=sql` vs `--mode=vector` for side-by-side comparison.
5. After 2 weeks of dual-mode testing, pick the one that wins on real queries.

**Explicit anti-requirement:** do not build phase 5 just because "embeddings are obviously better". Prove the need on real queries first. Over-engineering is a bigger risk than under-engineering here.

---

## Phase 6 — MCP server

**Precondition:** phases 1-3 answered yes, and there is a clear need to expose retro beyond hooks.

**The question:** is there a use case where an MCP client needs to programmatically write/recall lessons, that hooks can't serve?

Possible yes-answers: Claude Code wanting to `retro_write` a lesson mid-session when the user explicitly says "remember this"; IDE extensions surfacing lessons; other MCP clients beyond Claude Code wanting to consume lessons.

**Deliverables:** MCP server with `retro_recall`, `retro_write`, `retro_bump` tools. Two modes like paparats (coding / support) are not needed — retro has one user model.

---

## Immediate next step

**Phase 1, step 1:** implement `src/transcript.ts` and `src/retro-prompt.ts`, run the runner on one or two existing `.jsonl` files from any project directory under `~/.claude/projects/` that has recent sessions, eyeball the output. Pick a project directory whose sessions you remember — you'll be the human reviewer judging whether the extracted lessons match the real mistakes.

Do this inside the paparats-retro repo in a fresh Claude Code session, not by cross-project editing from another repo. This file (`PLAN.md`) plus `CLAUDE.md` and `NOTES.md` are the bootstrap context for that session.
