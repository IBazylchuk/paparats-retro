# Research notes

Raw findings from the design session on 2026-04-11. Facts, not decisions. Decisions live in CLAUDE.md; active plan lives in PLAN.md; this file is for the underlying evidence so future sessions can re-verify without redoing the research.

## Claude Code transcript storage

**Location:** `~/.claude/projects/<sanitized-cwd>/`

Sanitized cwd = absolute path with `/` replaced by `-`. Example: `/Users/alice/code/my-repo` → `-Users-alice-code-my-repo`. The full absolute path is preserved in the directory name with slashes remapped.

This sanitization is lossy in principle (a real directory with `-` in its name becomes ambiguous), but in practice not a concern — repo paths rarely have dashes where slashes are.

### Contents of a project directory

Inspected one project's directory under `~/.claude/projects/` on the local machine:

- 39 total entries.
- Mix of UUID-named directories (~33) and UUID-named `.jsonl` files (6).
- UUIDs match format `xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx` — they are Claude Code session IDs, unrelated to paparats's internal UUIDv7 convention.
- Each UUID directory contains `subagents/` and `tool-results/` subdirs. In some entries only `subagents/` exists.
- The `.jsonl` files are the session transcripts. They are siblings of the directories, not inside them.

### Pairing rule

A session UUID may have:
- Only a `.jsonl` (rare — haven't observed this but theoretically possible for sessions with no subagent calls and no large tool results).
- Only a directory (observed — older sessions, likely a pre-JSONL format or Claude Code version).
- Both — the directory holds subagents/tool_results, the `.jsonl` holds the event stream.

Only sessions with a `.jsonl` are useful for retro. Old directory-only entries are out of scope — their format is not documented here.

### JSONL format

**Verified end-to-end on 2026-04-11** by running `jq -r '.type' | sort -u` on multiple real `.jsonl` files across two projects. The partial picture from the initial head-of-file inspection was wrong in several ways — recorded accurately below.

One JSON object per line. "Normal" content events (`user`, `assistant`, `attachment`, `system`) share a common envelope:

- `type` — event kind. See full list below.
- `parentUuid` — link to the previous event in the chain. Null for the first event.
- `uuid` — this event's id.
- `timestamp` — ISO 8601 string. Example: `"2026-04-11T13:37:42.546Z"`.
- `sessionId` — matches the filename UUID.
- `version` — Claude Code version. Example: `"2.1.101"`. **Parsers should tolerate format drift across versions.**
- `isSidechain` — boolean. True for subagent runs. Useful for retro to distinguish main-thread work from subagent work.
- `cwd` — absolute path. Should match the sanitized directory name.
- `gitBranch` — the git branch at session start (may or may not update mid-session — not verified).
- `entrypoint` — typically `"cli"` for interactive sessions.
- `userType` — observed `"external"`.

A few event kinds (`permission-mode`, `last-prompt`, `pr-link`, `queue-operation`) are **session-metadata events** that do NOT follow this envelope — they are minimal objects with only `type`, `sessionId`, and kind-specific fields. The parser must tolerate missing envelope fields on those.

### Full set of event types

Observed across 5+ `.jsonl` files in two projects. Listed with frequency-relative-to-session-size:

| type | frequency | purpose | retro handling |
| --- | --- | --- | --- |
| `user` | very common | user message OR tool_result wrapper | keep |
| `assistant` | very common | assistant message with content blocks | keep |
| `system` | common | hook summaries, turn-duration markers, compact boundaries | mostly drop, see below |
| `attachment` | rare | Claude Code internals injected into the stream | mostly drop, see below |
| `permission-mode` | 0-2 per session | session-wide permission state | drop |
| `last-prompt` | 0-1 per session | cached last user prompt (resume support) | drop |
| `pr-link` | 0-N per session | GitHub PR URLs auto-detected in output | drop |
| `queue-operation` | rare | queued-prompt tracking | drop |
| `custom-title` | 0-1 per session | session display title | drop |
| `agent-name` | 0-1 per session | agent display name | drop |

**The initial partial inventory was wrong on three points:**
1. It listed `hook_success` as an `attachment` subtype. That was incorrect — hook summaries actually come through as `system` events with `subtype: "stop_hook_summary"`, not attachments.
2. It missed `system`, `last-prompt`, `pr-link`, `queue-operation` entirely.
3. It assumed tool calls/results would appear as dedicated event types. They don't — they're nested inside `assistant.message.content` and `user.message.content` as content blocks (matching the Anthropic Messages API shape).

### Content block shapes (the important part)

Both `assistant.message.content` and `user.message.content` follow the Anthropic Messages API.

**`assistant.message.content`** — array of content blocks. Observed block types:
- `text` — plain assistant prose. Keep.
- `tool_use` — tool invocation. Has `id`, `name`, `input`. Keep — critical for understanding what the assistant actually did.
- `thinking` — extended-thinking content. Has `thinking` (string) and `signature`. Observed in real transcripts. Retro should keep these — the model's internal reasoning is a strong signal for `wrong_mental_model` and surprise-moment extraction. `redacted_thinking` is theoretically possible per the Messages API but not observed; parser should tolerate it as an unknown type.

**`user.message.content`** — can be **either a string or an array**:
- **String** form — straight user text (happens for plain typed messages).
- **Array** form — content blocks:
  - `text` — user text (when the array form is used).
  - `tool_result` — result of a tool call from a preceding assistant `tool_use`. Has `tool_use_id`, `content` (which is itself text or nested blocks), and often `is_error`. Keep — this is how the parser associates tool calls with their outputs.

This dual-shape `user.message.content` is the single biggest gotcha. The parser must branch on `typeof content === 'string'` before iterating.

**`attachment.attachment`** — object with its own `type` field. Observed subtypes:
- `companion_intro` — Claude Code introduces itself / capabilities at session start. Drop.
- `deferred_tools_delta` — tool schema patches. Drop.
- `mcp_instructions_delta` — MCP server instructions. Drop.

All observed attachment subtypes are Claude Code internals with no session signal. Retro drops the entire `attachment` event type for MVP; if a new subtype appears later that carries real content, revisit.

**`system.subtype`** — observed values:
- `stop_hook_summary` — hook execution summary at turn end. Has `hookCount`, `hookInfos`, `hookErrors`, `preventedContinuation`, `stopReason`. Drop for MVP (no retro signal).
- `turn_duration` — latency marker. Drop.
- `compact_boundary` — marks where `/compact` ran mid-session. Keep as a marker only — retro may want to know a compact happened, but the content isn't useful.
- `local_command` — user ran a `!command` shell injection. May carry real signal (the user invoked something to see output); keep and render as a user action. Observed rarely.

### Session-metadata events (sparse envelope)

These events break the common envelope and carry only `type`, `sessionId`, and kind-specific fields. All are drop-for-MVP but documented so the parser can skip them without warning.

**`permission-mode`**
```json
{"type":"permission-mode","permissionMode":"acceptEdits","sessionId":"..."}
```

**`last-prompt`**
```json
{"type":"last-prompt","lastPrompt":"<text>","sessionId":"..."}
```

**`pr-link`**
```json
{"type":"pr-link","sessionId":"...","prNumber":N,"prUrl":"...","prRepository":"owner/repo","timestamp":"..."}
```

**`queue-operation`**
```json
{"type":"queue-operation","operation":"<op>","timestamp":"...","sessionId":"...","content":"..."}
```

### Parser contract (what phase 1 `transcript.ts` must implement)

Given the verified format, the parser's job reduces to:

1. Stream-parse JSONL (never load the whole file into memory — 4 MB files exist).
2. For each event, dispatch on `type`:
   - `user` → if `message.content` is a string, emit one user-text event; otherwise iterate content blocks and emit `user-text` or `tool-result` per block.
   - `assistant` → iterate `message.content` blocks and emit `assistant-text`, `assistant-thinking`, or `tool-use` per block.
   - `system` → keep only `compact_boundary` and `local_command`; drop the rest.
   - `attachment`, `permission-mode`, `last-prompt`, `pr-link`, `queue-operation` → drop.
   - Unknown `type` → log once and skip (fail open, not closed).
3. Respect `isSidechain`: emit a flag on each event so downstream can filter subagent events if desired. MVP keeps main-thread only.
4. Output is a list of normalized events in chronological order, each with `{kind, text, toolName?, toolInput?, toolUseId?, isError?, timestamp, isSidechain}`.
5. A separate serializer renders the normalized stream as plain text for the retro agent, with clear `USER:` / `ASSISTANT:` / `ASSISTANT(thinking):` / `TOOL-CALL:` / `TOOL-RESULT:` labels so the model can follow the conversation.

### Session size observations

Observed sizes in one sample project directory under `~/.claude/projects/`:

```
128 KB  — 2026-04-11 15:54  8a6bb6a6-...  (current active session)
573 KB  — 2026-04-10 18:12  b885fc65-...
948 KB  — 2026-04-07 10:05  85e1ff27-...
3.9 MB  — 2026-04-04 17:10  fe3973ac-...  (large session)
1.2 MB  — 2026-04-01 13:36  503dc0fe-...
553 KB  — 2026-03-30 10:50  369bb27b-...
```

Ballpark: 100 KB to 4 MB per session. In tokens, 4 MB of JSONL is probably 500k-1M tokens depending on how much is tool output vs. prose. This fits comfortably in a 1M-context model (Opus 4.6 1M or similar) but will NOT fit in a 200k-context model without preprocessing.

For MVP: use a 1M-context model, pass full transcript. Optimize later if needed.

### Current session gotcha

The actively running session writes its `.jsonl` in real time. If the retro runner naively globs `*.jsonl`, it will pick up and analyze a half-finished transcript. Two ways to avoid:

1. Skip files whose `mtime` is within the last N minutes (simple, cheap, approximate).
2. Read the first event to get `sessionId`, compare to the session's own `sessionId` env var (`CLAUDE_SESSION_ID`? needs verification). This is precise but requires env access.

MVP approach: `mtime > 10 minutes ago` filter. Good enough.

### Cross-project availability

`~/.claude/projects/` contains directories for every project Claude Code has ever run in. Inspection of the local machine at design time showed ten-plus project directories spanning multiple repositories in a single workspace — frontend, backend, infrastructure, and several service-level repos — plus a number of `--claude-worktrees-*` variants for repos where worktrees are used. The exact list is redacted; structurally, each directory is a sanitized `cwd` of the form `-Users-<user>-<path-segments>-<repo-name>`, with worktrees appearing as `-Users-<user>-<path-segments>-<repo-name>--claude-worktrees-<name>`.

This is the cross-project goldmine: retro can iterate all of these and build lessons across the whole workspace, not just one repo. The `cwd` field on each event identifies the source project directly — worktrees are distinguishable by their path suffix. For phase 1 validation, any subset of directories with recent `.jsonl` files is enough to test retro's cross-project behavior; pick a few with meaningful session history.

## Paparats `embeddings.ts` relevant findings

Verified by reading `packages/server/src/embeddings.ts` in paparats-mcp on 2026-04-11.

### `OllamaProvider` is model-agnostic

Lines 134-140. Constructor accepts `{ url, model, dimensions }`. Defaults to `jina-code-embeddings` + 1536 dims, but those are defaults, not hardcoded. Can be instantiated with any Ollama-compatible model:

```ts
new OllamaProvider({
  url: 'http://127.0.0.1:11434',
  model: 'bge-m3',
  dimensions: 1024,
})
```

The `embed()` and `embedBatch()` methods just POST to `/api/embed` with the configured model. No model-specific logic in the provider itself.

### Task prefixes are separated from embedding

Lines 417-435. `CachedEmbeddingProvider` has three methods:
- `embed(text)` — raw, no prefix.
- `embedQuery(text)` — applies query prefix if `taskPrefixConfig.enabled`.
- `embedPassage(text)` — applies passage prefix if `taskPrefixConfig.enabled`.

Retro can either:
- Use `embed()` directly — no prefix, clean.
- Construct `CachedEmbeddingProvider` with `taskPrefixConfig: { enabled: false }` — prefixes off.

Either way, no risk of jina-code task prefixes being applied to bge-m3 embeddings.

### Embedding cache is already model-keyed

Lines 45-55. Schema:

```sql
CREATE TABLE embeddings (
  hash TEXT NOT NULL,
  model TEXT NOT NULL,
  vector BLOB NOT NULL,
  created_at INTEGER DEFAULT (strftime('%s', 'now')),
  PRIMARY KEY (hash, model)
);
```

This means my earlier assumption that "two models in one cache DB collide" was wrong. The cache already supports multiple models in the same DB. Retro could share `~/.paparats/cache/embeddings.db` if it wanted to.

**But:** separate DB is still chosen for retro (`~/.paparats/retro/cache.db`) to isolate failure modes and keep the retro project's storage self-contained. This is a policy choice, not a technical requirement.

### `lib.ts` exports

Verified `packages/server/src/lib.ts` exports:
```
EmbeddingCache, OllamaProvider, CachedEmbeddingProvider, CacheStats
```

From `./embeddings.js`. So `import { OllamaProvider } from '@paparats/server'` works directly — no patches needed in paparats.

### Auto-enable of task prefixes

Line 465-467 in `createEmbeddingProvider`:
```ts
const taskPrefixes = config.taskPrefixes ?? {
  enabled: config.model.includes('jina-code') || config.model.includes('jina_code'),
};
```

This is the factory function. It defaults prefix-enabled for jina models and disabled for others. So if retro uses `createEmbeddingProvider({ model: 'bge-m3', ... })`, prefixes are off by default. Safe.

## Error taxonomy reference

Full factual reference for the six categories. This is the definitional source for the retro prompt — if the prompt disagrees with this section, one of them is wrong.

### 1. `under_investigation`

**Definition:** Assistant started modifying code without first reading / grepping / checking files that would have informed the change. The information was available but not consulted.

**Signatures in transcripts:**
- `Edit` or `Write` tool calls on a file before any `Read` of that file or related files.
- `Edit` on file X without checking call sites of symbols in X (via Grep).
- Mass refactor without checking tests that exercise the refactored code.
- Cross-project work: changing an interface in project A without looking at project B which consumes it.
- User messages: "did you check X?" / "you missed Y" / "there's also Z in the other repo".

**Lesson form:** "Before doing X, check Y." Must name concrete files/paths/checks.

**Typical scope:** `project:*` or `stack:*`. Rarely `global` (it's usually contextual).

**Anti-pattern:** "Be thorough." — not actionable, discard.

### 2. `wrong_mental_model`

**Definition:** Assistant operated on an incorrect assumption about how the system works. The assumption was plausible but wrong.

**Signatures:**
- Assistant writes "I thought X but actually Y".
- Assistant writes "oh I see now", "actually", "I didn't realize".
- User corrects a factual claim: "no, it works this way".
- Assistant's first attempt fails because of the wrong model, then works after correction.

**Lesson form:** A factual claim about the system. Example (abstracted): "In `repo-a`, the framework's route-interception feature exists **in parallel** with the intercepted page — it doesn't replace it. Both render depending on navigation path."

**Typical scope:** `project:*` (facts are usually project-local). Sometimes `stack:*` when it's about a framework's behavior, not a project's usage.

**Anti-pattern:** A lesson that just summarizes a bug ("the auth flow was broken") is not a mental-model lesson — it's a bug recap. The lesson must be the correct fact, stated as a reference that's usable next time.

### 3. `skipped_check`

**Definition:** Assistant declared a task complete or moved to the next step without running a verification that was standard / obvious / required in this context.

**Signatures:**
- No typecheck / test run / build command in the transcript before "task complete".
- User asks "did you run the build?" / "does it typecheck?".
- CI fails on the resulting commit (only visible if the retro input includes CI signal — out of scope for MVP, but a future enhancement).
- Assistant says "this should work" without running anything.

**Lesson form:** Procedural — "In project X, before declaring a task complete, run `<command>`." Must name the specific command.

**Typical scope:** `project:*` with specific commands, sometimes `global` for truly universal checks (like "always run typecheck after TypeScript edits").

**This category is the most likely to graduate to a shell hook** (see enforcement lifecycle in CLAUDE.md). Procedural rules that keep getting skipped are signals the check should stop depending on discipline and become automation.

### 4. `scope_creep`

**Definition:** Assistant made changes beyond what was asked, added abstractions/options/feature flags that weren't requested, or "improved" code that wasn't in the scope of the task.

**Signatures:**
- User reverts part of the changes after the fact.
- User says "why did you add Y?" / "I didn't ask for that" / "stop adding config options".
- Commits that mix the requested change with drive-by "cleanups".
- Feature flags or backwards-compat shims added unprompted.

**Lesson form:** Behavioral — "Don't add options/abstractions without at least one real call site." Or: "Don't refactor code in the same change as a bug fix."

**Typical scope:** `global`. Scope creep is a universal pattern, not a project-specific one.

**Anti-pattern:** "Stay focused." — not actionable. Every scope-creep lesson must describe the specific kind of creep (adding options, refactoring adjacent code, etc.).

### 5. `communication`

**Definition:** Assistant failed to ask when it should have, or proceeded with mass changes without showing a plan, or went silent on important uncertainty.

**Signatures:**
- User says "you should have asked first" / "stop" / "wait, let me think".
- Assistant makes a large change and user pushes back on the direction after the fact.
- Assistant encounters ambiguity and guesses instead of asking.

**Lesson form:** Procedural checkpoints. "Before mass-editing more than N files, show a plan and wait for confirmation."

**Typical scope:** `global` usually. Sometimes `project:*` when the project has specific conventions about when to ask (e.g., "always ask before touching migrations").

### 6. `discipline`

**Definition:** Assistant violated a rule that was **already present in the session context** via an injection from a previous retro run. This is a failure of delivery, not of knowledge.

**Signatures:**
- Session-start reminder contained a rule.
- Assistant violated that rule in the same session.
- The mistake exactly matches a lesson already in memory.

**Critical handling:** Do NOT write a new lesson for discipline failures. The lesson already exists. Instead, record an `enforcement_escalation` referencing the existing rule. This routes through the enforcement lifecycle (soft → hard → hook) rather than through the lesson writer. See CLAUDE.md "Enforcement lifecycle" for the full flow.

**Why this matters:** if retro writes new copies of existing lessons every time discipline fails, the store becomes a pile of near-duplicates all saying the same thing with `hits=1` each. The correct behavior is to bump the existing lesson's failure counter and upgrade its enforcement level, which is a fundamentally different operation from writing a new rule.

## Abstracted mistake examples

Structural examples of the six error categories. Repo names (`repo-a`, `repo-b`) and stack details are **generic placeholders** so the files stay portable — when running retro on real transcripts, it will produce lessons with the actual repo and file names from the session's `cwd`. These examples exist to show *shape*, not content.

**Example 1 — `under_investigation`, cross-repo contract.**
- Scenario: User asked to refactor an auth flow in `repo-a` (a frontend). Assistant changed auth URLs without checking `repo-b` (a backend that consumes the same URL contract).
- What broke: `repo-b` had integration tests that hardcoded the old URLs. Tests started failing in a different repo silently.
- Correct lesson: "Before changing auth routes in `repo-a`, grep the consumer repo's integration test directory for the old URLs. Backend integration tests often depend on frontend URL structure without obvious coupling."
- Scope: `project:repo-a` with file_scope `repo-a/src/app/auth/**`.
- **Why this example matters:** it's the canonical cross-repo contract failure that single-project code search (like paparats) cannot catch. This is the kind of mistake retro is uniquely positioned to prevent.

**Example 2 — `scope_creep`, universal.**
- Scenario: User asked to add one method to an internal API. Assistant added the method plus three "configurability" options (callback hooks, output format override, logging flag).
- What broke: none of the options had call sites. The user had to either use them (wrong — they weren't needed) or delete them (wasted work). User explicitly said "why did you add the options".
- Correct lesson: "Don't add options to internal APIs without at least one real call site. If you think a future caller might want configurability, add it then — not now."
- Scope: `global`.
- **Why this example matters:** scope creep is the one category where a universal `global` lesson is clearly the right scope. It also has very clear signatures in transcripts (user reverts, user says "why did you add Y") which makes it a good phase-1 test case.

**Example 3 — `wrong_mental_model`, framework behavior.**
- Scenario: Assistant assumed a framework feature that intercepts/overrides routes actually *replaced* the underlying route. Edited the intercepting route thinking that was the whole story.
- What broke: The underlying route also rendered on certain navigation paths, so half the user-facing behavior was unchanged. User had to explain the parallel-rendering model.
- Correct lesson: "In `<framework>` (name redacted here), the route-interception feature exists **in parallel** with the intercepted route — it doesn't replace it. When touching an intercepting route, also touch the underlying page, or confirm the change shouldn't apply on direct-navigation paths."
- Scope: `stack:<framework>` (or `project:<repo>` if stack scopes aren't yet supported).
- **Why this example matters:** it's a `wrong_mental_model` lesson that crosses projects — anyone using that framework has the same trap. This is exactly the kind of lesson that phase 4 (generalization) should eventually promote from `project:*` to `stack:*`.

**Example 4 — `discipline` / `skipped_check`, shows discipline escalation.**
- Scenario: Assistant edited typed source files across several packages, declared the task complete. Did not run the project's pre-completion build check command.
- What broke: type errors in a file that was not directly edited but was affected by a type change. User had to run the check and report the errors.
- Memory state at time of mistake: there was **already** a lesson "always run `<project pre-completion check>` before completing tasks in `<repo>`". Lesson was present in session context but ignored.
- Correct handling: this is category 6 (`discipline`), NOT a new lesson. Output an `enforcement_escalation` referencing the existing rule. Enforcement should bump to `hard` next time, and if it fails again under `hard`, surface as a hook recommendation (auto-run the check via `PostToolUse` hook).
- **Why this example matters:** it's the single most important test case for phase 1, because it validates the hardest-to-get-right logic — that retro correctly distinguishes a new knowledge gap (→ new lesson) from a discipline failure (→ enforcement escalation). If retro extracts a new lesson here instead of escalating, the prompt is broken.

**Example 5 — `wrong_mental_model`, internal library semantics.**
- Scenario: Assistant refactored a module that used explicit merge semantics (two objects merged with a specific precedence). Assumed default object-spread semantics. First version silently broke precedence.
- What broke: values from the wrong source were winning in the merge. Tests caught it, but only after a wasted commit cycle.
- Correct lesson: "In `<module>`, `mergeConfig(a, b)` uses `a`-wins-on-conflict semantics, not `b`-wins. Don't assume spread-like behavior."
- Scope: `project:<repo>` with file_scope on the module path.
- **Why this example matters:** a fact-style lesson about an internal library's non-obvious API contract. This is how most `wrong_mental_model` lessons look in practice — short, factual, file-scoped.

Use these examples as **shape reference for phase-1 validation**. If the retro agent runs on a real transcript of a mistake similar to one of these, the output lesson should have: similar specificity (concrete files / commands), similar scope (not "global" for project-local facts), a valid `evidence_quote`, and for Example 4 specifically — the output should be an `enforcement_escalation`, not a new lesson. If retro produces something like "be more careful with cross-repo changes" (Example 1) or "check existing rules before acting" (Example 4), the prompt is under-specified and needs another iteration.

## Corrections to earlier assumptions

Things I believed during the design discussion that turned out to be wrong when verified. Recorded here so the same wrong assumptions don't get made again.

**Wrong assumption #1: Embedding cache would collide between jina-code and bge-m3 if shared.**

- **What I said:** "If two models cache in one DB, you have collisions: the same string 'auth flow validation' gives different vectors from jina-code and bge-m3, but the same hash." Proposed creating a separate cache DB for retro to avoid this.
- **What's actually true:** The paparats `EmbeddingCache` table already has primary key `(hash, model)`, supports multiple models natively, and keeps separate vectors per model. Verified at `packages/server/src/embeddings.ts:45-55`.
- **Consequence:** Separate cache DB for retro is now a **policy choice** (isolation of failure modes, keeps retro self-contained), not a technical requirement. If later it becomes convenient to share, the only blocker is the decision, not the code.
- **Lesson for future sessions:** before proposing an architectural split based on a perceived technical constraint, verify the constraint is real by reading the target code. Multi-hour design discussions can turn on a single wrong assumption.

**Wrong assumption #2: `OllamaProvider` might be coupled to jina-code via task prefixes.**

- **What I said (before reading the code):** "Check whether `OllamaProvider.embed()` internally calls `detectTaskPrefix()` — if so, we'd need to refactor paparats to accept prefixes externally."
- **What's actually true:** Task prefixes are already in `CachedEmbeddingProvider.embedQuery()`/`embedPassage()`, completely separated from `OllamaProvider.embed()`. The `createEmbeddingProvider` factory auto-disables prefixes for non-jina models (`embeddings.ts:465-467`). There's nothing to refactor in paparats.
- **Consequence:** Zero changes needed in paparats-mcp for retro to reuse the embedding infrastructure. Retro can instantiate `OllamaProvider({ model: 'bge-m3', dimensions: 1024 })` today.

**Wrong assumption #3 (partial): Hook output was an `attachment` subtype.**

- **What I said (design-time, head-of-file inspection only):** "`attachment` event has a `hook_success` subtype carrying hook stdout/stderr."
- **What's actually true (verified 2026-04-11, end-to-end inspection):** Hook summaries come through as `system` events with `subtype: "stop_hook_summary"`, not attachments. The `attachment` event type exists but its subtypes are `companion_intro`, `deferred_tools_delta`, `mcp_instructions_delta` — all Claude Code internals with no session signal.
- **Consequence:** the parser drops the entire `attachment` event type for MVP, and drops `system` events except for `compact_boundary` and `local_command` subtypes.
- **Lesson for future sessions:** head-of-file JSONL inspection is unreliable for determining the full type inventory. Always `jq -r '.type' | sort -u` on complete files before building the parser. This exact mistake is the reason PLAN.md Phase 1 step 1 now has a mandatory verification sub-step.

**Wrong assumption #4: Retro would need a SessionStart env var to identify the active session.**

- **What I considered:** Use an env var like `CLAUDE_SESSION_ID` to have the retro runner skip the currently-active session's JSONL.
- **What's unverified:** I never actually checked whether Claude Code exposes such a var to hooks or subprocesses. It may or may not exist.
- **MVP fallback chosen:** filter by `mtime > 10 minutes ago` on the JSONL file. Cheap, approximate, and doesn't depend on any env.
- **Follow-up:** if someone wants to be precise, check Claude Code hook documentation for the actual env var name (`SESSION_ID`? `CLAUDE_SESSION_ID`? something else?). Mark this as a phase-3 open question since it doesn't matter for phase 1.

## Claude Code CLI — flags relevant to the retro runner

Verified 2026-04-11 by running `claude --help` locally (`/Users/ilyabazylchuk/.local/bin/claude`). These flags are the foundation of `retro-runner.ts` and eliminate a lot of guesswork in Phase 1.

**Entry point:** `claude -p` (or `--print`) — non-interactive single-shot response. Returns and exits. No workspace trust dialog, no REPL.

**Isolation from the current project (critical for retro):**
- `--bare` — minimal mode: skips hooks, LSP, plugin sync, auto-memory, CLAUDE.md auto-discovery, background prefetches, keychain reads. **This is essential for retro.** Without `--bare`, the subprocess would load the retro project's own CLAUDE.md, which would bias the agent and pollute context with instructions that have nothing to do with analyzing a transcript. With `--bare`, the retro agent sees only what retro explicitly hands it. Auth via `ANTHROPIC_API_KEY` or `apiKeyHelper`; OAuth/keychain never read, so the runner can't accidentally pick up a user login.
- `--no-session-persistence` — do not write this run to `~/.claude/projects/`. Prevents retro runs from polluting the transcript archive that retro itself reads from (otherwise we'd create a feedback loop where retro processes its own output on the next run).

**System prompt control:**
- `--system-prompt <text>` — **replaces** the default system prompt entirely. This is what retro uses so the retro agent is not influenced by Claude Code's standard coding-assistant framing. With `--bare`, the default system prompt is minimal anyway, but using `--system-prompt` makes the boundary explicit.
- `--append-system-prompt <text>` — alternative that appends instead of replacing. Not used by retro (we want full control).
- Both also have `*-file` variants (`--system-prompt-file`, `--append-system-prompt-file`) — useful when the prompt grows past shell-arg-length limits. Retro should use the file variant because the retro prompt is long.

**Input / output formats:**
- `--input-format text` (default) — prompt passed as positional arg or on stdin.
- `--output-format json` — single JSON object result (message + metadata). Cleaner to parse than plain text.
- `--output-format stream-json` — realtime streaming. Not needed for retro MVP.
- `--json-schema <schema>` — **structured-output mode with JSON schema validation.** This is the single most important flag for retro's reliability. Instead of telling the model "output JSON" in the prompt and hoping it doesn't wrap it in markdown fences or drift from the format, retro passes a schema and the CLI guarantees the output conforms. Phase 1's `retro-prompt.ts` + `retro-runner.ts` should use this, not free-text JSON parsing.

**Model / budget:**
- `--model <alias-or-id>` — e.g. `opus`, `sonnet`, `claude-opus-4-6`. For retro on large transcripts, 1M-context Opus is the target (retro needs to fit a 4 MB JSONL end-to-end).
- `--fallback-model <id>` — auto-fallback on overload. Retro should set this so a busy Opus doesn't kill the run.
- `--max-budget-usd <amount>` — hard cap. Retro should pass this during prompt iteration so a runaway loop can't burn $50 on one transcript. Start with something like `--max-budget-usd 1.00` per run.

**Consequence for Phase 1 runner design:** the runner is `execFile('claude', [...])` with:
```
--print
--no-session-persistence
--model <opus-or-configured>
--fallback-model sonnet
--max-budget-usd 2.00
--system-prompt-file <temp-file-with-retro-prompt>
--output-format json
--json-schema <inline-schema-json>
```
Transcript text goes on stdin. Output is `{"type":"result","structured_output":{...},...}` — retro reads `structured_output` directly.

**`--bare` is NOT used** (verified 2026-04-12): it disables OAuth/keychain auth and requires `ANTHROPIC_API_KEY` in env. Since the user authenticates via OAuth, `--bare` makes `claude` exit with "Not logged in". Without `--bare`, the subprocess loads some Claude Code defaults, but `--system-prompt-file` sets the system prompt explicitly and quality is unaffected. If API-key auth is configured later, `--bare` can be re-enabled for cleaner isolation.

`--json-schema` is passed as inline JSON arg (not a file), which works because `execFile` bypasses shell escaping. This removes the biggest risk: "what if the model outputs prose with a fenced JSON block inside" — `--json-schema` makes that impossible by construction.

## Open questions to verify later

Things I assumed or inferred but did not directly observe. Don't build without verifying.

1. ~~**Full set of JSONL event types.**~~ **Resolved 2026-04-11.** Verified full set by running `jq -r '.type' | sort -u` on 5+ real sessions across two projects. Complete list: `user`, `assistant`, `system`, `attachment`, `permission-mode`, `last-prompt`, `pr-link`, `queue-operation`. See "JSONL format" section above for details.

2. ~~**Assistant message content shape.**~~ **Resolved 2026-04-11.** Verified: `assistant.message.content` is an array of content blocks matching the Anthropic Messages API. Observed block types: `text`, `tool_use`, `thinking`. `redacted_thinking` is plausible per the API but not observed in our corpus; parser should tolerate it.

3. ~~**Tool result shape.**~~ **Resolved 2026-04-11.** Tool results appear as `tool_result` content blocks inside a subsequent `user` event's `message.content` array, with `tool_use_id` linking them to the preceding assistant `tool_use`. `user.message.content` can also be a plain string when the user typed a message directly — parser must branch on `typeof content === 'string'`.

4. **Claude Code env vars for current session id.** For the "skip active session" logic — is `CLAUDE_SESSION_ID` or similar available in hooks / subprocess env? If not, fall back to mtime.

5. **`bge-m3` Ollama availability.** `ollama pull bge-m3` — does this work out of the box or is there a registry name difference? Easy to verify when phase 5 starts.

6. **Qdrant vector size 1024 for bge-m3.** Standard but worth confirming from bge-m3 docs before creating the collection.

7. **Claude Code session JSONL format stability.** The format may change across Claude Code versions (`version` field is recorded per-event). Parser should tolerate missing fields and unknown event types — fail open, not closed.

## Phase 1 validation results and observations (2026-04-12)

### Run cost observations

| Transcript | Project | Compact tokens | Approx cost |
|---|---|---|---|
| `b885fc65` (paparats-mcp, 559 KB) | paparats-mcp | 14K | ~$0.20 |
| `369bb27b` (paparats-mcp, 540 KB) | paparats-mcp | 12K | ~$0.20 |
| `fe3973ac` (paparats-mcp, 3.7 MB) | paparats-mcp | 36K | ~$0.70 |
| `85e1ff27` (paparats-mcp, 948 KB) | paparats-mcp | 23K | ~$0.40 |
| `02a7ae04` (project-b, 3.4 MB) | project-b | 103K | ~$2.50 |

Compact mode savings: 47-68% vs full mode. Biggest savings on tool-heavy sessions.

### Optimization opportunities for Phase 2+

1. **Pre-filter sessions before running retro.** Sessions with very few user messages (e.g., <3) rarely contain corrections or surprises. A cheap pre-filter on user message count could skip purely mechanical sessions (dependency updates, simple refactors with no user pushback). Saves both cost and noise.

2. **Bash success result rendering.** Currently shows tail 300 chars. This is ~110K chars on a tool-heavy session (369 Bash calls in `ce0f6f10`). An `ultra-compact` mode that shows only exit code and size would save another 20-30%, but risks hiding warnings. Trade-off to evaluate on Phase 2 real-world data.

3. **evidence_quote grounding in compact mode.** Some evidence_quotes from large-session runs cited the compact summary text rather than the original transcript verbatim. This happens because the retro agent can only see the compact rendering, not the raw JSONL. For Phase 2 (storage), this is fine — the evidence is directionally correct. For Phase 3+ (injection), the quote should be re-verified against raw transcript. Not a blocker but a known quality ceiling.

4. **`--bare` flag incompatibility with OAuth.** `--bare` disables keychain/OAuth and requires `ANTHROPIC_API_KEY` in env. Since the user authenticates via OAuth, the runner does NOT use `--bare`. This means the retro subprocess loads some Claude Code defaults (hooks, CLAUDE.md discovery). In practice this has not affected quality because the retro prompt is passed via `--system-prompt-file` which sets the full system prompt context. If isolation issues appear, revisit `--bare` + explicit API key.

5. **Structured output via `--json-schema`.** Works reliably — `structured_output` field in the JSON envelope always contains valid schema-conforming JSON. This eliminates the entire class of "model outputted prose with JSON inside fences" bugs. Keep using this in all phases.

6. **Runner does not use `--system-prompt` (replace), it uses `--system-prompt-file`.** In practice without `--bare`, claude still loads its default coding-assistant system prompt plus the retro prompt appended via `--system-prompt-file`. The retro prompt is strong enough to override the default framing — zero quality issues observed — but if the default system prompt grows substantially, it could compete for attention with the retro instructions. Monitor for this in Phase 3 when injection hooks add more context.

7. **Temp file cleanup.** Current runner uses `unlink()` on prompt file and `unlink()` on temp dir. If the dir is not empty (shouldn't happen), cleanup silently fails. Phase 2 should switch to `rm(dir, { recursive: true })` from `node:fs/promises`.

## References

- paparats-mcp repo: local checkout (path redacted — absolute path not recorded in docs)
- paparats-mcp `embeddings.ts`: `packages/server/src/embeddings.ts`
- paparats-mcp `lib.ts`: `packages/server/src/lib.ts`
- Claude Code transcripts: `~/.claude/projects/`
- Paparats data dir: `~/.paparats/`
- Planned retro data dir: `~/.paparats/retro/`
