/**
 * Claude Code transcript parser.
 *
 * Reads a `.jsonl` session file from `~/.claude/projects/` and emits a
 * normalized chronological event stream suitable for feeding to the retro
 * agent. Also provides a serializer that renders the stream as plain text.
 *
 * Event-type inventory verified 2026-04-11 against multiple real transcripts;
 * see NOTES.md "JSONL format" for the authoritative reference. In short:
 *
 *  - `user` / `assistant` / `system` / `attachment` carry session content.
 *  - `permission-mode` / `last-prompt` / `pr-link` / `queue-operation` are
 *    session-metadata events with a sparse envelope — we drop them.
 *  - Tool calls live inside `assistant.message.content` as `tool_use` blocks.
 *  - Tool results live inside `user.message.content` as `tool_result` blocks
 *    (and `user.message.content` can be either a string or an array).
 *  - `assistant.message.content` can also contain `thinking` blocks (kept —
 *    strong signal for wrong_mental_model / surprise-moment extraction).
 *
 * Failure-open policy: unknown event types or unexpected shapes are logged
 * once per kind and skipped, never thrown. A broken line in a 4 MB transcript
 * must not kill the whole retro run.
 */

import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'
import { basename } from 'node:path'

/** One normalized event from a transcript, ready for serialization. */
export type NormalizedEvent =
  | { kind: 'user-text'; text: string; timestamp: string; isSidechain: boolean }
  | { kind: 'assistant-text'; text: string; timestamp: string; isSidechain: boolean }
  | { kind: 'assistant-thinking'; text: string; timestamp: string; isSidechain: boolean }
  | {
      kind: 'tool-use'
      toolName: string
      toolInput: unknown
      toolUseId: string
      timestamp: string
      isSidechain: boolean
    }
  | {
      kind: 'tool-result'
      toolUseId: string
      text: string
      isError: boolean
      timestamp: string
      isSidechain: boolean
    }
  | { kind: 'compact-boundary'; timestamp: string; isSidechain: boolean }
  | { kind: 'local-command'; text: string; timestamp: string; isSidechain: boolean }

/** Options for parsing and serializing a transcript. */
export interface ParseOptions {
  /**
   * Drop events with `isSidechain: true` (subagent runs). Default: true — the
   * retro agent sees only main-thread work in MVP; subagents are noise.
   */
  dropSidechain?: boolean
  /**
   * Maximum character length for tool-result text; anything longer is
   * truncated with a `[...truncated N chars]` marker. Default: 4000.
   * Reasoning: surprise moments and errors usually surface in the first few
   * hundred chars; 4000 is generous while keeping huge file reads bounded.
   */
  toolResultCharLimit?: number
}

const DEFAULT_OPTS: Required<ParseOptions> = {
  dropSidechain: true,
  toolResultCharLimit: 4000,
}

/** Types we intentionally drop without warning — session metadata, not content. */
const DROPPED_TOP_LEVEL_TYPES = new Set([
  'permission-mode',
  'last-prompt',
  'pr-link',
  'queue-operation',
  'custom-title', // session display title
  'agent-name', // agent display name
  'attachment', // all observed subtypes are Claude Code internals (companion_intro, deferred_tools_delta, mcp_instructions_delta)
])

/** System subtypes worth keeping; all others are dropped. */
const KEPT_SYSTEM_SUBTYPES = new Set(['compact_boundary', 'local_command'])

/** Warn-once registry so a weird transcript doesn't spam stderr. */
const warnedKinds = new Set<string>()
function warnOnce(kind: string, detail: string): void {
  if (warnedKinds.has(kind)) return
  warnedKinds.add(kind)
  // eslint-disable-next-line no-console
  console.warn(`[transcript] unknown ${kind}: ${detail} (further occurrences suppressed)`)
}

export interface TranscriptMetadata {
  /** The working directory from the first event that has it, e.g. "/Users/alice/Projects/my-repo". */
  cwd: string | null
  /** Project name extracted from cwd — last path component. */
  projectName: string
}

export interface ParseResult {
  events: NormalizedEvent[]
  metadata: TranscriptMetadata
}

/**
 * Parse a transcript `.jsonl` file line by line into a flat event list.
 *
 * Uses streaming readline so a 4 MB file never sits fully in memory twice
 * (once as string, once as parsed JSON). Each line is an independent JSON
 * object — a malformed line is skipped with a one-time warning, not fatal.
 */
export async function parseTranscript(
  filePath: string,
  options: ParseOptions = {},
): Promise<ParseResult> {
  const opts = { ...DEFAULT_OPTS, ...options }
  const events: NormalizedEvent[] = []
  let cwd: string | null = null

  const rl = createInterface({
    input: createReadStream(filePath, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  })

  for await (const line of rl) {
    if (line.trim().length === 0) continue
    let raw: unknown
    try {
      raw = JSON.parse(line)
    } catch (err) {
      warnOnce('json-parse-error', (err as Error).message)
      continue
    }
    if (!isRecord(raw)) {
      warnOnce('non-object-line', typeof raw)
      continue
    }
    const type = raw['type']
    if (typeof type !== 'string') {
      warnOnce('missing-type', JSON.stringify(Object.keys(raw)))
      continue
    }
    if (DROPPED_TOP_LEVEL_TYPES.has(type)) continue

    // Extract cwd from the first event that has it
    if (cwd === null && typeof raw['cwd'] === 'string') {
      cwd = raw['cwd']
    }

    const isSidechain = raw['isSidechain'] === true
    if (opts.dropSidechain && isSidechain) continue

    const timestamp = typeof raw['timestamp'] === 'string' ? raw['timestamp'] : ''

    switch (type) {
      case 'user': {
        emitUser(raw, timestamp, isSidechain, opts, events)
        break
      }
      case 'assistant': {
        emitAssistant(raw, timestamp, isSidechain, events)
        break
      }
      case 'system': {
        emitSystem(raw, timestamp, isSidechain, events)
        break
      }
      default: {
        warnOnce(`event-type:${type}`, JSON.stringify(Object.keys(raw)).slice(0, 200))
      }
    }
  }

  // Derive project name from cwd (last path component)
  const projectName = (cwd && basename(cwd)) || 'unknown'

  return { events, metadata: { cwd, projectName } }
}

function emitUser(
  raw: Record<string, unknown>,
  timestamp: string,
  isSidechain: boolean,
  opts: Required<ParseOptions>,
  out: NormalizedEvent[],
): void {
  const message = raw['message']
  if (!isRecord(message)) return
  const content = message['content']

  // Shape 1: plain string — a typed user message.
  if (typeof content === 'string') {
    const text = content.trim()
    if (text.length > 0) out.push({ kind: 'user-text', text, timestamp, isSidechain })
    return
  }

  // Shape 2: array of content blocks — user-text and/or tool-results.
  if (!Array.isArray(content)) return
  for (const block of content) {
    if (!isRecord(block)) continue
    const blockType = block['type']
    if (blockType === 'text') {
      const text = typeof block['text'] === 'string' ? block['text'].trim() : ''
      if (text.length > 0) out.push({ kind: 'user-text', text, timestamp, isSidechain })
    } else if (blockType === 'tool_result') {
      const toolUseId = typeof block['tool_use_id'] === 'string' ? block['tool_use_id'] : ''
      const isError = block['is_error'] === true
      const text = truncate(flattenToolResultContent(block['content']), opts.toolResultCharLimit)
      out.push({ kind: 'tool-result', toolUseId, text, isError, timestamp, isSidechain })
    } else {
      warnOnce(`user-content-block:${String(blockType)}`, JSON.stringify(Object.keys(block)))
    }
  }
}

function emitAssistant(
  raw: Record<string, unknown>,
  timestamp: string,
  isSidechain: boolean,
  out: NormalizedEvent[],
): void {
  const message = raw['message']
  if (!isRecord(message)) return
  const content = message['content']
  if (!Array.isArray(content)) return
  for (const block of content) {
    if (!isRecord(block)) continue
    const blockType = block['type']
    if (blockType === 'text') {
      const text = typeof block['text'] === 'string' ? block['text'].trim() : ''
      if (text.length > 0) out.push({ kind: 'assistant-text', text, timestamp, isSidechain })
    } else if (blockType === 'thinking') {
      const text = typeof block['thinking'] === 'string' ? block['thinking'].trim() : ''
      if (text.length > 0) out.push({ kind: 'assistant-thinking', text, timestamp, isSidechain })
    } else if (blockType === 'redacted_thinking') {
      // Tolerated per Anthropic Messages API; not observed in our corpus.
      // No usable content, skip silently.
    } else if (blockType === 'tool_use') {
      const toolName = typeof block['name'] === 'string' ? block['name'] : 'unknown'
      const toolUseId = typeof block['id'] === 'string' ? block['id'] : ''
      const toolInput = block['input']
      out.push({ kind: 'tool-use', toolName, toolInput, toolUseId, timestamp, isSidechain })
    } else {
      warnOnce(`assistant-content-block:${String(blockType)}`, JSON.stringify(Object.keys(block)))
    }
  }
}

function emitSystem(
  raw: Record<string, unknown>,
  timestamp: string,
  isSidechain: boolean,
  out: NormalizedEvent[],
): void {
  const subtype = typeof raw['subtype'] === 'string' ? raw['subtype'] : ''
  if (!KEPT_SYSTEM_SUBTYPES.has(subtype)) return
  if (subtype === 'compact_boundary') {
    out.push({ kind: 'compact-boundary', timestamp, isSidechain })
  } else if (subtype === 'local_command') {
    // Shape of local_command is not fully verified — stringify the raw event's
    // non-envelope fields as a best-effort rendering and let the retro agent
    // decide what's useful.
    const envelopeKeys = new Set([
      'type',
      'subtype',
      'uuid',
      'parentUuid',
      'timestamp',
      'sessionId',
      'version',
      'cwd',
      'gitBranch',
      'userType',
      'entrypoint',
      'isSidechain',
    ])
    const payload: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(raw)) {
      if (!envelopeKeys.has(k)) payload[k] = v
    }
    const text = JSON.stringify(payload)
    out.push({ kind: 'local-command', text, timestamp, isSidechain })
  }
}

/**
 * Tool-result `content` can be a string, an array of content blocks (each
 * with `type: "text"` and `.text`), or occasionally something else. Flatten
 * to a single string for serialization.
 */
function flattenToolResultContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const parts: string[] = []
    for (const block of content) {
      if (typeof block === 'string') {
        parts.push(block)
      } else if (isRecord(block) && typeof block['text'] === 'string') {
        parts.push(block['text'])
      }
    }
    return parts.join('\n')
  }
  if (content == null) return ''
  return JSON.stringify(content)
}

function truncate(text: string, limit: number): string {
  if (text.length <= limit) return text
  const dropped = text.length - limit
  return `${text.slice(0, limit)}\n[...truncated ${dropped} chars]`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export interface SerializeOptions {
  /**
   * `compact` (default): aggressively summarize tool inputs and results.
   * Keeps full user/assistant text, thinking blocks, and error details.
   * Success tool-results become one-line summaries. Tool inputs become
   * short descriptions of what was called with what arguments.
   *
   * `full`: preserves tool inputs (pretty-printed JSON) and tool results
   * (truncated to toolResultCharLimit from ParseOptions, default 4000).
   */
  mode?: 'compact' | 'full'
  /** Max chars for error tool-results in compact mode. Default: 1000. */
  errorResultLimit?: number
}

/**
 * Render a normalized event stream as plain text for the retro agent.
 *
 * The format uses explicit labels so the model can follow the conversation
 * turn structure without reparsing.
 */
export function serializeForRetro(
  events: NormalizedEvent[],
  options: SerializeOptions = {},
): string {
  const mode = options.mode ?? 'compact'
  const errorLimit = options.errorResultLimit ?? 1000
  const lines: string[] = []

  // Build a tool-use-id → tool-name map for compact result rendering
  const toolNameById = new Map<string, string>()
  for (const event of events) {
    if (event.kind === 'tool-use') toolNameById.set(event.toolUseId, event.toolName)
  }

  for (const event of events) {
    switch (event.kind) {
      case 'user-text':
        lines.push(`USER: ${event.text}`)
        break
      case 'assistant-text':
        lines.push(`ASSISTANT: ${event.text}`)
        break
      case 'assistant-thinking':
        lines.push(`ASSISTANT(thinking): ${event.text}`)
        break
      case 'tool-use':
        lines.push(mode === 'compact'
          ? compactToolUse(event)
          : `TOOL-CALL: ${event.toolName} [${event.toolUseId}]\n${safeJsonPretty(event.toolInput)}`)
        break
      case 'tool-result': {
        if (mode === 'compact') {
          lines.push(compactToolResult(event, toolNameById, errorLimit))
        } else {
          const marker = event.isError ? 'TOOL-RESULT(error)' : 'TOOL-RESULT'
          lines.push(`${marker}: [${event.toolUseId}]\n${event.text}`)
        }
        break
      }
      case 'compact-boundary':
        lines.push(`--- COMPACT BOUNDARY ---`)
        break
      case 'local-command':
        lines.push(`LOCAL-COMMAND: ${event.text}`)
        break
    }
    lines.push('')
  }
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// Compact serialization helpers
// ---------------------------------------------------------------------------

/**
 * Built-in Claude Code tools with known input shapes. For these we can
 * produce a meaningful one-line summary.
 */
function compactToolUse(event: Extract<NormalizedEvent, { kind: 'tool-use' }>): string {
  const { toolName, toolInput, toolUseId } = event
  const input = isRecord(toolInput) ? toolInput : {}

  // MCP tools: mcp__<server>__<tool>
  if (toolName.startsWith('mcp__')) {
    return `TOOL-CALL: ${formatMcpName(toolName)} [${toolUseId}] ${compactMcpInput(toolName, input)}`
  }

  switch (toolName) {
    case 'Read':
      return `TOOL-CALL: Read [${toolUseId}] ${str(input['file_path'])}${input['offset'] != null ? ` lines ${input['offset']}-${input['limit'] != null ? Number(input['offset']) + Number(input['limit']) : '?'}` : ''}`
    case 'Edit':
      return `TOOL-CALL: Edit [${toolUseId}] ${str(input['file_path'])} (${str(input['old_string']).length} → ${str(input['new_string']).length} chars)`
    case 'Write':
      return `TOOL-CALL: Write [${toolUseId}] ${str(input['file_path'])} (${str(input['content']).length} chars)`
    case 'Bash':
      return `TOOL-CALL: Bash [${toolUseId}] ${truncate(str(input['command']), 200)}`
    case 'Grep':
      return `TOOL-CALL: Grep [${toolUseId}] pattern=${truncate(str(input['pattern']), 100)}${input['path'] ? ` in ${str(input['path'])}` : ''}`
    case 'Glob':
      return `TOOL-CALL: Glob [${toolUseId}] ${str(input['pattern'])}${input['path'] ? ` in ${str(input['path'])}` : ''}`
    case 'Agent':
      return `TOOL-CALL: Agent [${toolUseId}] ${truncate(str(input['prompt'] ?? input['description'] ?? ''), 200)}`
    case 'Skill':
      return `TOOL-CALL: Skill [${toolUseId}] ${str(input['skill'])}${input['args'] ? ` ${str(input['args'])}` : ''}`
    case 'TaskCreate':
      return `TOOL-CALL: TaskCreate [${toolUseId}] "${str(input['subject'])}"`
    case 'TaskUpdate':
      return `TOOL-CALL: TaskUpdate [${toolUseId}] #${str(input['taskId'])} → ${str(input['status'])}`
    case 'ToolSearch':
      return `TOOL-CALL: ToolSearch [${toolUseId}] ${str(input['query'])}`
    default:
      // Unknown built-in — show name + compact input
      return `TOOL-CALL: ${toolName} [${toolUseId}] ${truncate(JSON.stringify(input), 200)}`
  }
}

function compactToolResult(
  event: Extract<NormalizedEvent, { kind: 'tool-result' }>,
  toolNameById: Map<string, string>,
  errorLimit: number,
): string {
  const toolName = toolNameById.get(event.toolUseId) ?? 'unknown'

  if (event.isError) {
    // Errors always get detail — this is where retro finds skipped-check and surprise signals
    return `TOOL-RESULT(error): ${toolName} [${event.toolUseId}]\n${truncate(event.text, errorLimit)}`
  }

  // Success results: one-line summary with size hint
  const size = event.text.length
  if (size === 0) {
    return `TOOL-RESULT: ${toolName} [${event.toolUseId}] (empty)`
  }

  // For some tools, a tiny bit of content is useful even in compact mode
  switch (toolName) {
    case 'Bash': {
      // Bash output often ends with the useful part (error messages, test results)
      // Show last 300 chars
      const tail = size > 300 ? `...\n${event.text.slice(-300)}` : event.text
      return `TOOL-RESULT: Bash [${event.toolUseId}] (${size} chars)\n${tail}`
    }
    case 'Grep':
    case 'Glob':
      // Search results: show first 300 chars (file list / match list)
      return `TOOL-RESULT: ${toolName} [${event.toolUseId}] (${size} chars)\n${truncate(event.text, 300)}`
    default:
      return `TOOL-RESULT: ${toolName} [${event.toolUseId}] (${size} chars)`
  }
}

/** Format MCP tool name for readability: mcp__server__tool → MCP:server/tool */
function formatMcpName(toolName: string): string {
  const parts = toolName.split('__')
  if (parts.length >= 3) {
    const server = parts[1]
    const tool = parts.slice(2).join('__')
    return `MCP:${server}/${tool}`
  }
  return toolName
}

/** Compact rendering of MCP tool inputs. */
function compactMcpInput(toolName: string, input: Record<string, unknown>): string {
  // For SQL tools, show the query
  if (toolName.includes('execute_sql') || toolName.includes('query')) {
    const sql = str(input['sql'] ?? input['query'] ?? '')
    return sql ? truncate(sql, 200) : truncate(JSON.stringify(input), 200)
  }
  // For Jira/Atlassian, show key/summary
  if (toolName.includes('atlassian')) {
    const key = str(input['issueKey'] ?? input['key'] ?? '')
    const summary = str(input['summary'] ?? '')
    if (key || summary) return [key, summary].filter(Boolean).join(' — ')
  }
  // For search tools, show query
  if (toolName.includes('search')) {
    const q = str(input['query'] ?? input['pattern'] ?? '')
    return q ? truncate(q, 200) : truncate(JSON.stringify(input), 200)
  }
  // Generic: compact JSON
  return truncate(JSON.stringify(input), 200)
}

function str(value: unknown): string {
  if (typeof value === 'string') return value
  if (value == null) return ''
  return String(value)
}

function safeJsonPretty(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}
