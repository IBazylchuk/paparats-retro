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

One JSON object per line. All events have these fields:

- `type` — event kind. Observed values: `permission-mode`, `user`, `attachment`, and inferred `assistant` / tool-related types (not directly observed in the inspection but must exist based on how Claude Code works).
- `parentUuid` — link to the previous event in the chain. Null for the first event.
- `uuid` — this event's id.
- `timestamp` — ISO 8601 string. Example: `"2026-04-11T13:37:42.546Z"`.
- `sessionId` — matches the filename UUID.
- `version` — Claude Code version. Example: `"2.1.101"`. **Important: parsers should tolerate format drift across versions.**
- `isSidechain` — boolean. True for subagent runs. Useful for retro to distinguish main-thread work from subagent work.
- `cwd` — absolute path. Should match the sanitized directory name.
- `gitBranch` — the git branch at session start (may or may not update mid-session — not verified).
- `entrypoint` — typically `"cli"` for interactive sessions.
- `userType` — observed `"external"`.

### Event type details (partial — observed)

**`permission-mode`** — session-wide permission state. First event in most sessions.
```json
{"type":"permission-mode","permissionMode":"acceptEdits","sessionId":"..."}
```
Note this one lacks many of the common fields. Parser should tolerate minimal events like this.

**`user`** (user message):
```json
{"parentUuid":"...","isSidechain":false,"promptId":"...","type":"user","message":{"role":"user","content":"<the actual user text>"}, ...}
```
The text lives under `message.content`.

**`attachment`** — attached data. Several subtypes observed:
- `hook_success` — hook output. Contains `hookName`, `hookEvent`, `stdout`, `stderr`, `exitCode`, `durationMs`, `command`. Retro should probably ignore these (they're Claude Code internals, not session content).
- `deferred_tools_delta` — tool schema deltas. Internal machinery, retro should ignore.
- `mcp_instructions_delta` — MCP server instructions injected during the session. Internal, retro should ignore.

**`assistant`** — not directly observed in the head-of-file inspection but must exist. Expected to carry `message.content` as an array of content blocks (text, tool_use, etc.) matching the Anthropic Messages API format.

**Tool calls / results** — also not directly observed. In the Anthropic API, these appear inside assistant messages as content blocks of type `tool_use`, and tool results appear as `tool_result` inside subsequent user messages. The Claude Code JSONL likely follows this shape since the SDK returns it this way.

**This is a partial picture.** Before writing the parser in phase 1, fresh-inspect a `.jsonl` end-to-end (not just first few lines) with filtering for all unique `type` values to confirm the full set of event types.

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

**Wrong assumption #3: Retro would need a SessionStart env var to identify the active session.**

- **What I considered:** Use an env var like `CLAUDE_SESSION_ID` to have the retro runner skip the currently-active session's JSONL.
- **What's unverified:** I never actually checked whether Claude Code exposes such a var to hooks or subprocesses. It may or may not exist.
- **MVP fallback chosen:** filter by `mtime > 10 minutes ago` on the JSONL file. Cheap, approximate, and doesn't depend on any env.
- **Follow-up:** if someone wants to be precise, check Claude Code hook documentation for the actual env var name (`SESSION_ID`? `CLAUDE_SESSION_ID`? something else?). Mark this as a phase-3 open question since it doesn't matter for phase 1.

## Open questions to verify later

Things I assumed or inferred but did not directly observe. Don't build without verifying.

1. **Full set of JSONL event types.** Only saw `permission-mode`, `user`, `attachment` in the first few lines. Need to confirm `assistant`, tool-related events, and any others. Action: `cat a-session.jsonl | jq -r '.type' | sort -u`.

2. **Assistant message content shape.** Expected to match Anthropic Messages API (array of content blocks with `type: text | tool_use | ...`). Need to confirm.

3. **Tool result shape.** Where does tool result text live? Inside `message.content` of a `user` event with `tool_use_id`? Inside a dedicated `tool_result` event type? Both are plausible.

4. **Claude Code env vars for current session id.** For the "skip active session" logic — is `CLAUDE_SESSION_ID` or similar available in hooks / subprocess env? If not, fall back to mtime.

5. **`bge-m3` Ollama availability.** `ollama pull bge-m3` — does this work out of the box or is there a registry name difference? Easy to verify when phase 5 starts.

6. **Qdrant vector size 1024 for bge-m3.** Standard but worth confirming from bge-m3 docs before creating the collection.

7. **Claude Code session JSONL format stability.** The format may change across Claude Code versions (`version` field is recorded per-event). Parser should tolerate missing fields and unknown event types — fail open, not closed.

## References

- paparats-mcp repo: local checkout (path redacted — absolute path not recorded in docs)
- paparats-mcp `embeddings.ts`: `packages/server/src/embeddings.ts`
- paparats-mcp `lib.ts`: `packages/server/src/lib.ts`
- Claude Code transcripts: `~/.claude/projects/`
- Paparats data dir: `~/.paparats/`
- Planned retro data dir: `~/.paparats/retro/`
