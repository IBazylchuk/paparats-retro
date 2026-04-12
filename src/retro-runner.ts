/**
 * Retro runner — spawns `claude -p` with the retro prompt and a serialized
 * transcript, returns structured lessons.
 *
 * Uses `--bare` for isolation (no CLAUDE.md, no hooks, no auto-memory),
 * `--no-session-persistence` to avoid polluting transcript archive,
 * `--json-schema` for guaranteed structured output, and
 * `--system-prompt-file` for the retro prompt.
 */

import { execFile } from 'node:child_process'
import { writeFile, unlink, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildRetroPrompt, RETRO_OUTPUT_SCHEMA } from './retro-prompt.js'

export interface Lesson {
  category: string
  content: string
  why: string
  how_to_apply: string
  scope: string
  file_scope?: string | null
  evidence_quote: string
}

export interface EnforcementEscalation {
  rule_summary: string
  evidence_quote: string
}

export interface RetroResult {
  lessons: Lesson[]
  enforcement_escalations: EnforcementEscalation[]
}

export interface RunnerOptions {
  /** Model to use. Default: 'opus' (1M context). */
  model?: string | undefined
  /** Fallback model on overload. Default: 'sonnet'. */
  fallbackModel?: string | undefined
  /** Max budget per run in USD. Default: 2.00. */
  maxBudgetUsd?: number | undefined
  /** Path to the `claude` binary. Default: 'claude'. */
  claudeBinary?: string | undefined
}

interface ResolvedRunnerOptions {
  model: string
  fallbackModel: string
  maxBudgetUsd: number
  claudeBinary: string
}

const DEFAULT_RUNNER_OPTS: ResolvedRunnerOptions = {
  model: 'opus',
  fallbackModel: 'sonnet',
  maxBudgetUsd: 2.0,
  claudeBinary: 'claude',
}

function resolveOpts(options: RunnerOptions): ResolvedRunnerOptions {
  return {
    model: options.model ?? DEFAULT_RUNNER_OPTS.model,
    fallbackModel: options.fallbackModel ?? DEFAULT_RUNNER_OPTS.fallbackModel,
    maxBudgetUsd: options.maxBudgetUsd ?? DEFAULT_RUNNER_OPTS.maxBudgetUsd,
    claudeBinary: options.claudeBinary ?? DEFAULT_RUNNER_OPTS.claudeBinary,
  }
}

/**
 * Run the retro agent on a serialized transcript and return structured output.
 *
 * @param transcriptText - The serialized plain-text transcript (from `serializeForRetro`)
 * @param projectName - Project name for scope tagging (e.g. "paparats-mcp")
 * @param options - Runner configuration
 */
export async function runRetro(
  transcriptText: string,
  projectName: string,
  options: RunnerOptions = {},
): Promise<RetroResult> {
  const opts = resolveOpts(options)

  // Write temp files for system prompt and JSON schema (claude CLI reads from files)
  const tempDir = await mkdtemp(join(tmpdir(), 'retro-'))
  const promptPath = join(tempDir, 'system-prompt.txt')

  try {
    const systemPrompt = buildRetroPrompt(projectName)
    await writeFile(promptPath, systemPrompt, 'utf8')

    const args = [
      '--print',
      '--no-session-persistence',
      '--model', opts.model,
      '--fallback-model', opts.fallbackModel,
      '--max-budget-usd', String(opts.maxBudgetUsd),
      '--system-prompt-file', promptPath,
      '--output-format', 'json',
      '--json-schema', JSON.stringify(RETRO_OUTPUT_SCHEMA),
    ]

    const stdout = await execClaude(opts.claudeBinary, args, transcriptText)

    // --output-format json returns {"type":"result","structured_output":{...},...}
    const parsed = JSON.parse(stdout)
    if (!isRecord(parsed)) {
      throw new Error(`claude output is not a JSON object: ${typeof parsed}`)
    }

    // With --json-schema, the validated output lives in `structured_output`
    let result: RetroResult

    if (isRecord(parsed['structured_output']) && 'lessons' in parsed['structured_output']) {
      result = parsed['structured_output'] as unknown as RetroResult
    } else if (typeof parsed['result'] === 'string') {
      // Fallback: parse from result text (if --json-schema wasn't applied for some reason)
      result = JSON.parse(parsed['result']) as RetroResult
    } else {
      throw new Error(
        `Could not extract structured output. Keys: ${JSON.stringify(Object.keys(parsed))}`,
      )
    }

    // Basic shape validation
    if (!Array.isArray(result.lessons)) result.lessons = []
    if (!Array.isArray(result.enforcement_escalations)) result.enforcement_escalations = []

    return result
  } finally {
    // Cleanup temp files
    await Promise.all([
      unlink(promptPath).catch(() => {}),
      unlink(tempDir).catch(() => {}),  // rmdir on empty dir
    ])
  }
}

function execClaude(binary: string, args: string[], stdin: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(binary, args, {
      maxBuffer: 50 * 1024 * 1024, // 50 MB — large transcripts can produce big output envelopes
      timeout: 10 * 60 * 1000, // 10 minutes — opus on a big transcript can be slow
      env: { ...process.env },
    }, (error, stdout, stderr) => {
      if (error) {
        const msg = stderr?.trim() || error.message
        reject(new Error(`claude exited with ${error.code ?? 'error'}: ${msg}`))
        return
      }
      resolve(stdout)
    })

    // Send transcript on stdin
    if (child.stdin) {
      child.stdin.write(stdin)
      child.stdin.end()
    }
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
