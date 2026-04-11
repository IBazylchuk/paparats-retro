# paparats-retro

Self-learning loop for Claude Code. Reads completed session transcripts, extracts engineering mistakes and lessons via a retro agent, stores them, and injects the relevant lessons into future sessions so the same mistakes don't repeat.

**Not a memory server.** The value is the feedback loop (retro → lessons → injection → improved behavior → new retro), not the storage. Pure key-value "remember this" use cases are out of scope — there are other MCP memory servers for that.

## Current stage

MVP. Goal of the first iteration is to prove that the retro agent can extract useful, actionable engineering lessons from real Claude Code session transcripts. Everything else (delivery, embeddings, cross-project generalization, MCP tools) is blocked on this working.

## Design decisions already made

Read these before proposing alternatives — each was discussed and chosen for specific reasons. These are not negotiable by the next session without going back to the user — they're the result of a long design discussion.

- **Separate repo from paparats-mcp.** Different durability profile (lessons are source-of-truth durable state; paparats can rebuild from code), different release cadence (retro prompts iterate fast; paparats stabilizes slowly), different mental model (self-learning vs. code search). Sharing infra happens via npm, not monorepo.
- **Reuse `@paparats/server` as library, not code copy.** Import `OllamaProvider`, `CachedEmbeddingProvider`, `EmbeddingCache` from the published package. See full reuse spec in "What to reuse from paparats" section below — this is a critical integration point.
- **Offline retro, not online.** Retro agent runs on a completed transcript as a separate `claude --print` subprocess. NOT inline at end of session. Three reasons:
  1. **Self-justification.** Claude in the same session tends to rationalize mistakes as "the task was complex" rather than as failures. Its context is contaminated by the narrative of its own work.
  2. **Independence.** An outside agent with only the raw transcript has no ego in the session and sees mistakes more clearly.
  3. **Cost of burning live context.** Running retro at session-end eats the active session's remaining context window when it's already expensive.
  Bonuses of going offline: batching (weekly retro across all sessions catches cross-session patterns), different retro prompts on the same transcript (technical mistakes / communication failures / code-review style — each its own pass), cheaper iteration, and the ability to **re-run retro on the archive** when you improve the prompt.
- **SQL LIKE for MVP recall, not embeddings.** For <200 lessons, simple text filter + `hits * recency_decay` ranking beats vector search in complexity-per-value. Embeddings (bge-m3 via Ollama, `retro_*` collections in Qdrant) are a late phase, only if/when SQL LIKE starts failing in practice. Do not build embeddings speculatively.
- **bge-m3 as the eventual embedding model, not jina-code-embeddings.** Three reasons jina-code is wrong for retro:
  1. **Code-specific training.** jina-code is trained for nl2code / code2code / techqa tasks. Retro content is **NL procedural text about code**, which is out-of-distribution.
  2. **English-only.** Lessons are often written in Russian (the user's working language). jina-code degrades badly on Russian.
  3. **Query/passage mismatch.** Retro queries are also NL (often just the file path the model is about to edit, or a short user message). For jina-code this is a double mismatch — neither query nor passage is what the model was trained on.
  bge-m3 is multilingual, partially code-aware (training mix includes code), 1024-dim, ~1.2 GB, runs via the same Ollama instance paparats already uses. Named `bge-m3` in Ollama registry — `ollama pull bge-m3`.
- **SQLite is source of truth, Qdrant (when added) is just an index.** Unlike paparats where Qdrant can be rebuilt from code, lessons cannot be recovered if lost. SQLite backs up, Qdrant doesn't need to. When embeddings land, Qdrant will be rebuildable from SQLite at any time via a `retro reindex` command.
- **Separate SQLite DB from paparats.** `~/.paparats/retro/retro.db`, not the paparats cache DB. Isolation of failure modes, and keeps the retro project's storage self-contained. **Self-correction:** earlier in the design discussion there was a concern that sharing `~/.paparats/cache/embeddings.db` would cause cache collisions between jina-code and bge-m3. This concern was **wrong** — the paparats cache table has primary key `(hash, model)` and supports multiple models natively (verified in `packages/server/src/embeddings.ts:45-55`). Separate DB is chosen as a policy, not a technical necessity. If isolation ever becomes inconvenient, reverting to shared cache is a config change, not a migration.

## What to reuse from paparats

This is the single most important integration section. The whole point of the separate-repo-plus-npm-deps approach is that retro gets the infrastructure for free. **Do not reimplement any of these.** If you find yourself writing an embedding provider, a Qdrant client factory, a retry loop with exponential backoff, or a Float32 cache — stop and import from `@paparats/server` instead.

### Verified facts about paparats internals

Checked directly in `packages/server/src/embeddings.ts` and `packages/server/src/lib.ts` in paparats-mcp on 2026-04-11. These are not assumptions — all line numbers below refer to that verified snapshot and should be re-verified against whatever version retro pins to in `package.json`.

1. **`lib.ts` is the public library entry point.** Importing `@paparats/server` does NOT start the HTTP server, does NOT read `.paparats.yml`, does NOT spawn watchers. That's a separate entry point (`index.ts`). The server team already split these explicitly so external consumers like retro can use the package as a library. Confirmed exports from `lib.ts`: `EmbeddingCache`, `OllamaProvider`, `CachedEmbeddingProvider`, `CacheStats` type, plus search/indexer/config/metadata modules not needed by retro.

2. **`OllamaProvider` is fully model-agnostic** (verified lines 134-140 of `embeddings.ts`). Constructor takes `{ url, model, dimensions }`. The defaults are `jina-code-embeddings` / 1536 dims / `http://127.0.0.1:11434`, but these are just defaults — they're not hardcoded anywhere in the embed path. Instantiating with `{ model: 'bge-m3', dimensions: 1024 }` gives you a bge-m3 client against the same Ollama server. No fork needed.

3. **Task prefixes are separated from the raw embedding call** (verified lines 417-435). `OllamaProvider.embed()` never applies prefixes. Prefixes live on `CachedEmbeddingProvider.embedQuery()` / `embedPassage()` and are opt-in via `taskPrefixConfig.enabled`. Retro can either call `embed()` directly (no prefixes) or construct `CachedEmbeddingProvider` with `taskPrefixConfig: { enabled: false }`. No risk of jina's prefix format leaking into bge-m3 calls.

4. **The cache table is already keyed by `(hash, model)`** (verified lines 45-55):
   ```sql
   CREATE TABLE embeddings (
     hash TEXT NOT NULL,
     model TEXT NOT NULL,
     vector BLOB NOT NULL,
     created_at INTEGER DEFAULT (strftime('%s', 'now')),
     PRIMARY KEY (hash, model)
   );
   ```
   Multiple models can write to the same cache DB without collision. `get(hash, model)` and `set(hash, model, vector)` both accept the model. Cleanup is LRU by `created_at`. Retro could share paparats's cache DB if desired — the separation is a policy choice, not a technical one (see design decisions above).

5. **`createEmbeddingProvider` factory auto-disables prefixes for non-jina models** (verified lines 465-467):
   ```ts
   const taskPrefixes = config.taskPrefixes ?? {
     enabled: config.model.includes('jina-code') || config.model.includes('jina_code'),
   };
   ```
   So `createEmbeddingProvider({ provider: 'ollama', model: 'bge-m3', dimensions: 1024 })` gives retro a fully configured `CachedEmbeddingProvider` with prefixes correctly off by default.

### What retro imports and what it does with each piece

```ts
// In paparats-retro source files:
import {
  OllamaProvider,
  CachedEmbeddingProvider,
  EmbeddingCache,
  createEmbeddingProvider,
} from '@paparats/server'
```

- **`OllamaProvider`** — direct Ollama HTTP client with batch support, retries with exponential backoff (3 retries, 120s timeout, configurable batch size via `OLLAMA_BATCH_SIZE` env var). Retro uses it by instantiating with the bge-m3 config when embeddings phase lands. Do NOT reimplement the retry loop, the batch chunking, the 8192-char truncation, or the dimension-mismatch warning — they're all already there.
- **`EmbeddingCache`** — SQLite cache for Float32 vectors, 100k entry LRU, WAL journal mode, migration-safe (handles old schemas). Constructor takes optional `dbPath` and `maxCacheSize`. Retro passes its own path: `new EmbeddingCache('~/.paparats/retro/cache.db')`. Thread-safe via better-sqlite3. Do NOT reimplement SQLite blob encoding of Float32 or the LRU cleanup.
- **`CachedEmbeddingProvider`** — wraps a provider + a cache, provides `embed`, `embedBatch`, `embedQuery`, `embedPassage`, `embedBatchPassage`. Auto-hashes content for cache keys. For retro, wrap the bge-m3 `OllamaProvider` with a retro-owned `EmbeddingCache` and pass `taskPrefixConfig: { enabled: false }`. Retro will call `embed()` and `embedBatch()` directly (the Query/Passage variants are for jina task prefixes which retro does not use).
- **`createEmbeddingProvider`** — factory shortcut if retro just wants one call: `createEmbeddingProvider({ provider: 'ollama', model: 'bge-m3', dimensions: 1024 })`. Returns a ready `CachedEmbeddingProvider` with default cache location. Retro probably builds the pieces manually for the custom cache path, but the factory is a fallback if defaults are acceptable.

### What retro does NOT import from paparats

Explicit to avoid temptation:

- **Qdrant client helpers** — retro will need its own (or use the factory `createQdrantClient` from paparats if it gets exported). Don't build your own Qdrant wrapper, but also don't assume paparats's `toCollectionName`/`fromCollectionName` prefix helpers are what you want — those use `paparats_` prefix, retro needs `retro_` prefix. Write a small retro-specific helper or pass prefixes through.
- **`chunker.ts` / `ast-chunker.ts`** — retro never chunks code. Lessons are short NL paragraphs, not code. No tree-sitter, no AST queries, no chunking strategy.
- **`config.ts` / `.paparats.yml` handling** — retro has its own config model (if any). Do NOT try to share `.paparats.yml`. Retro's config is about which transcripts to process, not about indexing paths.
- **`searcher.ts`** — retro does not search code. Its recall is SQL (phase 2) or vector (phase 5+) over lessons, not chunks. Different data model.
- **`watcher.ts`** — retro is offline/batch. It does not watch files. Transcripts are read on-demand by the CLI.
- **`metadata-db.ts`, `git-metadata.ts`, `ticket-extractor.ts`** — different domain. These are paparats's git integration. Retro doesn't need them.
- **`mcp-handler.ts`** — retro will eventually have its own MCP server (phase 7 if at all), with different tools and a different tool surface. Do NOT import paparats's handler; write a fresh one.
- **Server bootstrap (`index.ts`)** — confirmed side-effect-free to import from, but do not import the bootstrap itself. Import from `lib.ts` (which is what `@paparats/server`'s `exports` map points to anyway).

### Shared runtime resources

Even though retro is a separate process/package, it shares **physical infrastructure** with paparats on the same machine:

- **Ollama** at `http://127.0.0.1:11434` — same daemon holds both `jina-code-embeddings` (for paparats) and `bge-m3` (for retro). Ollama handles LRU model swapping automatically. Memory cost: roughly 1-1.5 GB extra RAM when bge-m3 is loaded alongside jina-code. Zero port conflict.
- **Qdrant** at `:6333` — same instance. Paparats owns `paparats_*` collections. Retro owns `retro_*` collections. Different vector dimensions (1536 for jina, 1024 for bge-m3) are not a problem — Qdrant stores per-collection.
- **Nothing else** — retro does NOT share `~/.paparats/cache/embeddings.db`, does NOT share `.paparats.yml`, does NOT share any Docker Compose file.

If retro is installed on a machine that doesn't have paparats, it needs its own Ollama setup (or points at an external `OLLAMA_URL`). Retro does not require paparats to be running as a service; it only requires the `@paparats/server` npm package and an Ollama endpoint. This is an important separation: retro is an independent product that happens to share infra when co-located with paparats.

## Error taxonomy

Six classes of engineering mistakes that the retro agent is designed to find. This taxonomy is NOT just a classification label — it determines how the lesson gets applied, and critically, whether "more memory" is even the right fix.

1. **Under-investigation of code.** Didn't read a file that should have been read, didn't grep for call sites, didn't check tests, didn't look at neighboring directories in a multi-project workspace. *Signature in transcripts:* the assistant started writing / editing without prior Read/Grep in the relevant area, or the user said "did you check X?" *Lesson form:* "Before changing X, check Y." *Scope:* usually `project:*` or `stack:*`.

2. **Wrong mental model.** Assumed X worked some way, turned out to work differently. *Signature:* assistant wrote "I thought X but actually Y" or "oh I see now", or the user corrected a factual claim. *Lesson form:* a factual claim about the system ("in this project, intercepting routes exist **in parallel**, they don't replace each other"). *Scope:* `project:*` (facts are usually project-local).

3. **Skipped pre-completion check.** Didn't run typecheck, didn't run tests, didn't verify the dev server starts, didn't run a build. *Signature:* user asks "did you run X?" or CI fails on the resulting commit. *Lesson form:* procedural ("before completing a task in this project, run X"). *Scope:* `project:*` usually, sometimes `global`.

4. **Scope creep / over-engineering.** Made changes beyond what was asked, added abstractions/options/feature flags that weren't requested. *Signature:* user reverts part of the changes, says "why did you add Y?", or explicitly scopes back. *Lesson form:* behavioral ("don't add API options without at least one real call site"). *Scope:* often `global`.

5. **Poor communication.** Didn't ask when should have, didn't show a plan before mass edits, went silent on uncertainty. *Signature:* user says "you should have asked first" or "stop, let me think". *Lesson form:* procedural about checkpoints. *Scope:* `global` typically.

6. **Discipline failures.** Knew the rule, didn't apply it. This is NOT a new mistake — it is an old lesson that didn't land. *Signature:* a lesson that was injected into the session still got violated. *Lesson form:* there is no new lesson to write. Writing another copy of the rule is actively wrong.

**The critical split is 1–5 versus 6.** Types 1–5 are knowledge problems — the fix is a lesson in memory. Type 6 is a delivery problem or an automation problem — more memory cannot fix it. Type 6 gets one of two treatments:

- **Enforcement upgrade (soft → hard).** The existing lesson stays, but its `enforcement` field bumps from `soft` (informational bullet in injected reminder) to `hard` (formatted as MANDATORY pre-check with a different reminder template that grabs more attention). This is a content-format change, not a new rule.
- **Automation upgrade (hard → hook).** If a procedural rule (type 3, mostly) keeps getting violated even after hard enforcement, that's a signal the rule should stop depending on Claude's discipline and become a shell hook instead. `PostToolUse` hook that auto-runs typecheck. `PreToolUse` hook that blocks `Edit` until a related file has been `Read`. The retro agent can **recommend** this promotion but must NOT do it automatically — modifying shell environment is a human decision.

**Implication for retro-agent design.** When the retro agent finds a mistake, it must first check: is there already an injected lesson that covers this? If yes — don't write a new lesson, instead record that the existing lesson was violated and flag it for enforcement upgrade. If no — write a new lesson. This check happens via `memory_recall` before `memory_write`, same mechanism as deduplication (see below).

## What the retro agent extracts

Four positive signals. Retro should look for these and NOTHING ELSE.

1. **Corrections.** Places where the user explicitly said "no, not like that" / "you forgot X" / "why didn't you check Y?". Strongest signal — the user's correction is ground truth.
2. **Rework.** Places where the assistant wrote code, then undid or rewrote it after discovering something it should have known earlier. The "discovery moment" is the lesson — "you should have known this before writing the first version".
3. **Skipped checks.** Places where a check (typecheck, test, build, file read) would have caught an issue but wasn't performed. Signature: the user runs the check themselves and reports the failure, or CI catches what Claude didn't.
4. **Surprise moments.** Assistant wrote "I didn't realize", "oh I see now", "actually I need to". These are places where the assistant's mental model was wrong. The correct fact is the lesson.

**One more — quieter but important.** Non-obvious user confirmations of unusual approaches. If the assistant chose a non-standard path (say, "one bundled PR instead of three small ones") and the user accepted without pushback, that's a validated judgment call and worth recording as a `feedback`-type lesson. Only save if the choice was **surprising** or **counter to typical practice** — don't record "successfully used standard pattern X" because that's not information.

## What the retro agent does NOT extract

Explicit negative list. Retro must filter these out.

- **Session summaries.** "In this session, the assistant implemented X and fixed Y." Useless — git log has this. A summary is not a lesson.
- **Lists of completed work.** Same as above. "Completed" is not a category of knowledge for future use.
- **Generic observations.** "The task was complex" / "the codebase is large" / "there were many files". Not actionable.
- **Lessons from successful actions** (except the "surprise confirmation" edge case above). Success without surprise teaches nothing.
- **Unenforceable rules.** "Be more careful" / "pay attention to detail" / "think before writing". If a rule cannot be checked **before** taking an action, it cannot prevent the mistake — it's just a label for the regret. Every extracted lesson must pass the test: "could this rule have been applied *before* the mistake, and would that have prevented it?"
- **Root-cause analyses of bugs.** The fix is in the code; the commit message has the context. Retro is about the process that led to the mistake, not about the technical bug.

## Deduplication via bump

The retro agent will repeatedly find the same underlying issues across sessions (that's the whole point of accumulating memory — patterns). Writing a new lesson every time creates a pile of near-duplicates with `hits=1`, which breaks ranking. The mechanism:

1. **Before writing a new lesson**, the retro agent calls `memory_recall` with the proposed lesson's content (or a structured representation of it).
2. If the recall finds an existing lesson with **similarity > 0.85** on the same scope and category, do NOT insert a new row. Instead call `memory_bump(existing_id)`, which:
   - Increments `hits` by 1.
   - Updates `last_failed_at` to now.
   - Potentially upgrades `enforcement` from `soft` to `hard` based on a threshold (e.g., three bumps within a 30-day window → auto-promote to `hard`).
3. If no match, insert a new lesson with `hits = 1`, `enforcement = soft`.

**Similarity threshold 0.85** is a starting value, tunable after real-world testing. Too low → merges distinct lessons into one vague one. Too high → fails to dedupe and accumulates near-duplicates. 0.85 is chosen to favor false-negatives (accept an occasional duplicate) over false-positives (bad merge is harder to unwind).

**In MVP phase 1 (no storage)** this mechanism doesn't exist — retro just prints lessons to stdout. Dedup starts at phase 2.

**In phase 2 (SQL LIKE, no embeddings)** similarity is computed by simple token overlap (Jaccard over content words after stopword removal). Not great but fine for 200 lessons.

**In phase 5 (embeddings)** similarity is cosine distance on bge-m3 vectors. This is when 0.85 gets calibrated properly.

## Enforcement lifecycle

A lesson moves through enforcement levels based on whether injecting it actually changes behavior.

```
NEW LESSON
  ↓ (default)
soft
  ↓ (violated 3× within 30 days after being injected)
hard
  ↓ (still violated under hard enforcement)
hook recommendation (human approval required)
  ↓ (human approves → shell hook is installed)
rule removed from memory, hook takes over
```

- **soft** — injected as an informational bullet in the session-start reminder, alongside other rules. Low attention.
- **hard** — injected with a MANDATORY prefix, separate template, placed before other content in the reminder. Designed to grab the model's attention.
- **hook recommendation** — retro agent surfaces this as a suggestion in `retro stats` or `retro generalize list`. It does NOT install hooks. The human reviews and decides. If approved, the rule is removed from memory because a hook has replaced it.

**Why not skip straight to hook?** Because hooks cost the human time to install and maintain, and most rules don't need them. The soft → hard → hook progression is proportionate: the more a rule demonstrates it can't rely on discipline alone, the more aggressive the enforcement.

## Delivery layers

Three layers of how lessons get injected into a live Claude Code session. This is the whole point of building retro — storage alone is worthless if the rules don't reach the next session. Layers are additive, not alternatives.

### Layer 1: Session-start injection (always)

On session start, a hook runs `retro recall` with a baseline context and injects the top-N lessons into the session's initial context as a system reminder.

- **What's included:** all `global` rules with `hits >= 2` (filters out noise / one-off experiments), all `project:<cwd>` rules (filtered by the current working directory), plus top-5 most recently failed `incident` rules.
- **Budget:** ~2000 tokens. When over budget, rank by `hits × decay(last_failed_at)` and take top-N.
- **Reasoning:** rules that should always be in mind (like "don't add options without call sites") must be present from the very first message. Can't wait for Claude to decide to look them up — Claude won't.

### Layer 2: File-access injection (on Read/Edit/Write)

A `PreToolUse` hook for `Read`, `Edit`, `Write` tools runs `retro recall` keyed by the **file path**, not by any user query. If there's a rule whose `file_scope` glob matches the path, inject it as a system reminder before the tool call proceeds.

**This is more important than layer 3 (semantic search), and the reason is non-obvious:** the file being touched is the real action. A user's message can be "continue" or "fix that" — there's no semantic signal there. But the file path is definite ground truth for what's about to happen. Matching on the file path catches rules that are specifically about that file/directory, independent of how the assistant got there.

For this to work, lessons must store a `file_scope` glob when extractable. The retro agent infers this when possible (e.g. "this lesson is about `<repo-name>/src/app/auth/**`"). Matching at recall time is cheap: a LIKE on the glob pattern, no embeddings needed.

### Layer 3: Task-start semantic injection (on new user task)

On `UserPromptSubmit`, if the message looks like the start of a new task (heuristic: length > threshold, contains an action verb, not a continuation), run `retro recall` with the message text as the query and inject top-3 semantically matching lessons.

**Why this is layer 3 and not layer 1:** user messages are noisy. Many are corrections, confirmations, questions, or "continue". Injecting rules on every message clutters context. Only inject on detected task-starts, and even then only as a secondary signal — layer 1 and layer 2 do the heavy lifting.

This layer is the only one that genuinely needs semantic search (and therefore embeddings). Layers 1 and 2 work with SQL filters alone. That's why phase 5 (embeddings) can be deferred so long.

## Social pressure in injection format

The injection format is not just "here are some rules". It carries metadata that acts as social pressure on the model's attention. Example:

```
<system-reminder>
Relevant engineering rules from past sessions (bumped when violated):

[project:repo-a, hits=8, last_failed 3 days ago]
Before changing auth flow in repo-a, check repo-b's integration test directory
for tests that depend on the auth URL contract.
Why: a previous refactor silently broke backend tests that relied on the URL structure.

[global, hits=4, last_failed yesterday]
Don't add options or config flags to internal APIs without at least one real call site.
Why: three times added "configurability" that was never used and then removed.
</system-reminder>
```

`repo-a` and `repo-b` are generic placeholders — real reminders use the actual repo names from the lesson's stored `scope` and `file_scope`. This documentation keeps them abstract for portability.

The `hits` counter and `last_failed_at` timestamp are **not decoration**. They are the mechanism. A lesson with `hits=8, last_failed yesterday` reads differently to the model than the same text without metadata: "you failed this recently, you failed it a lot" is concrete self-referential information that raises attention to the rule. This has been a consistent pattern in how LLMs respond to specific rather than generic rules — concrete provenance beats abstract instruction.

**Never strip these fields from the injection format as a "cleanup"** — they are the product, not fluff.

## Key facts about Claude Code transcripts

Discovered by inspection of `~/.claude/projects/` during design session on 2026-04-11.

- **Path:** `~/.claude/projects/<sanitized-cwd>/<session-uuid>.jsonl`. Sanitized cwd = absolute path with `/` → `-`. This means cross-project retro is effectively free: iterating over `~/.claude/projects/*/` yields one directory per project.
- **Format:** JSONL. One event per line. Event types include `permission-mode`, `user`, `assistant`, `attachment`, tool calls, tool results. Each event has `parentUuid`, `timestamp`, `cwd`, `gitBranch`, `sessionId`, `version`, `type`.
- **Worktrees:** appear as separate sanitized dirs with `--claude-worktrees-<name>` suffix. Can be grouped back to parent repo by path parsing if needed; for MVP treat them as separate sessions.
- **Sidechains:** subagent runs appear in the stream with `isSidechain: true`. Retro agent may want to filter these out or handle them specially — they're a different kind of "work" than the main thread.
- **Size range:** observed 120 KB to ~4 MB per session JSONL. Large sessions will not fit into a single retro agent call without a high-context model or preprocessing. Sonnet/Opus 1M handles the largest comfortably.
- **Active session:** currently running session writes to its own `.jsonl` in realtime. Retro runner must skip files that have been modified in the last N minutes (or match current `sessionId`) to avoid analyzing incomplete sessions.
- **Historical gap:** only a minority of existing session UUIDs have a sibling `.jsonl` (old format stored differently). Historical retro is limited to sessions from when the current format became standard. For the first test run, there are ~6 sessions on paparats-mcp and similar counts on other projects — enough to validate the retro agent quality.
- **Trust but verify:** these facts are from a single inspection on 2026-04-11. Before building anything that assumes a format detail, re-check a fresh `.jsonl` — the format may evolve across Claude Code versions. File version is recorded in each event (`version: "2.1.101"` at time of inspection).

## Dependencies and integration points

This section is intentionally brief — the full story lives in "What to reuse from paparats" above. Short reference:

- **Ollama** (`http://127.0.0.1:11434`) — shared with paparats, holds jina-code + bge-m3 side by side.
- **Qdrant** (`:6333`) — shared with paparats, `retro_*` vs `paparats_*` collection prefixes.
- **`@paparats/server`** (npm) — imported for `OllamaProvider`, `CachedEmbeddingProvider`, `EmbeddingCache`. See "What retro imports and what it does with each piece" for specifics.
- **`@paparats/shared`** (npm) — path validation utilities. May not be needed in MVP; listed for awareness.

## Naming conventions

- **Lesson** = one extracted rule/fact/procedural guideline. The atomic unit of retro output.
- **Scope** = where a lesson applies: `global`, `project:<name>`, `stack:<name>`, `incident`.
- **Hit** = a lesson was matched on recall (read) OR re-confirmed by a new failure (write). Both increment `hits`. Recall-hits extend TTL, failure-hits also update `last_failed_at`.
- **Enforcement** = delivery aggressiveness level of a lesson, with three values that form a lifecycle: `soft` (informational bullet in injected reminder), `hard` (MANDATORY pre-check format, grabs attention), and a terminal state where the rule graduates to a shell `hook` (leaving memory entirely). See "Enforcement lifecycle" section above for the full transition logic and the three-violations-in-30-days threshold. A lesson is always born `soft` and only moves up when it demonstrably fails to change behavior.
- **Transcript** = a single `.jsonl` session file from `~/.claude/projects/`.
- **Retro run** = one invocation of the retro agent on one or more transcripts, producing zero or more lessons.

## File layout (planned)

Does not exist yet — this is the target for MVP step 1.

```
paparats-retro/
├── CLAUDE.md              # this file
├── PLAN.md                # living iteration plan
├── NOTES.md               # raw research findings about transcripts
├── LICENSE
├── package.json           # single package for MVP, monorepo later if needed
├── tsconfig.json
└── src/
    ├── transcript.ts      # JSONL parser → normalized events
    ├── retro-runner.ts    # spawn claude --print with retro prompt
    ├── retro-prompt.ts    # the retro agent's system prompt
    ├── store.ts           # SQLite schema and access layer
    └── cli.ts             # `retro run`, `retro show`, `retro stats` commands
```

Single package, not monorepo, until there's a second consumer. Monorepo split is a later refactor if MCP server and CLI need separate publish cadence.

## What NOT to do in MVP

- No MCP server yet. Just a CLI that runs retro and stores lessons. MCP comes after retro quality is proven.
- No embeddings, no Qdrant, no bge-m3 setup. SQL LIKE is enough.
- No delivery hooks (SessionStart, UserPromptSubmit, PreToolUse). Lessons are written to SQLite and read via CLI. Injecting them back into live sessions is phase 2.
- No generalization agent (cross-project rule promotion). That's phase 4.
- No install wizard, no Docker, no install modes. One binary, local SQLite, local `claude --print`. Packaging comes after value is proven.
- No web UI, no TUI. CLI list/show is enough for MVP.
- No tags, no manual categorization. Let retro agent classify by scope only.
- No auto-merge of similar lessons at write time. Let duplicates exist initially; add compaction later when volume justifies it.
