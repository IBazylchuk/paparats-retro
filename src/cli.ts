#!/usr/bin/env node
/**
 * Minimal CLI for Phase 1: `retro run <path-to-jsonl>`
 *
 * Parses a transcript, feeds it to the retro agent, and pretty-prints the
 * extracted lessons to stdout. No storage, no DB — just agent in, lessons out.
 */

import { stat } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import { parseTranscript, serializeForRetro } from './transcript.js'
import { runRetro, type RetroResult } from './retro-runner.js'

async function main(): Promise<void> {
  const args = process.argv.slice(2)

  if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
    printUsage()
    process.exit(args.includes('--help') || args.includes('-h') ? 0 : 1)
  }

  const command = args[0]

  if (command === 'run') {
    await runCommand(args.slice(1))
  } else {
    console.error(`Unknown command: ${command}`)
    printUsage()
    process.exit(1)
  }
}

async function runCommand(args: string[]): Promise<void> {
  // Parse flags
  let model: string | undefined
  let maxBudget: number | undefined
  let dryRun = false
  const positional: string[] = []

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--model' && i + 1 < args.length) {
      model = args[++i]
    } else if (arg === '--max-budget-usd' && i + 1 < args.length) {
      maxBudget = parseFloat(args[++i]!)
    } else if (arg === '--dry-run') {
      dryRun = true
    } else if (arg.startsWith('-')) {
      console.error(`Unknown flag: ${arg}`)
      process.exit(1)
    } else {
      positional.push(arg)
    }
  }

  if (positional.length !== 1) {
    console.error('Usage: retro run <path-to-jsonl> [--model <model>] [--max-budget-usd <amount>] [--dry-run]')
    process.exit(1)
  }

  const jsonlPath = resolve(positional[0]!)

  // Verify file exists
  try {
    const st = await stat(jsonlPath)
    if (!st.isFile()) {
      console.error(`Not a file: ${jsonlPath}`)
      process.exit(1)
    }
  } catch {
    console.error(`File not found: ${jsonlPath}`)
    process.exit(1)
  }

  console.error(`Parsing transcript: ${basename(jsonlPath)}`)

  const { events, metadata } = await parseTranscript(jsonlPath)
  const projectName = metadata.projectName
  console.error(`Project: ${projectName} (cwd: ${metadata.cwd ?? 'unknown'})`)
  console.error(`Parsed ${events.length} events`)

  const transcriptText = serializeForRetro(events)
  console.error(`Serialized: ${transcriptText.length} chars (~${Math.round(transcriptText.length / 4)} tokens)`)

  if (dryRun) {
    console.error('\n--dry-run: printing serialized transcript to stdout instead of running retro agent\n')
    process.stdout.write(transcriptText)
    return
  }

  console.error('\nRunning retro agent...\n')

  const result = await runRetro(transcriptText, projectName, {
    model,
    maxBudgetUsd: maxBudget,
  })

  printResult(result)
}

function printResult(result: RetroResult): void {
  const { lessons, enforcement_escalations } = result

  if (lessons.length === 0 && enforcement_escalations.length === 0) {
    console.log('No lessons or escalations extracted. Clean session or retro found nothing actionable.')
    return
  }

  if (lessons.length > 0) {
    console.log(`\n${'='.repeat(60)}`)
    console.log(`  LESSONS (${lessons.length})`)
    console.log(`${'='.repeat(60)}\n`)

    for (let i = 0; i < lessons.length; i++) {
      const lesson = lessons[i]!
      console.log(`--- Lesson ${i + 1} [${lesson.category}] (scope: ${lesson.scope}) ---`)
      if (lesson.file_scope) console.log(`File scope: ${lesson.file_scope}`)
      console.log(`\nContent: ${lesson.content}`)
      console.log(`\nWhy: ${lesson.why}`)
      console.log(`\nHow to apply: ${lesson.how_to_apply}`)
      console.log(`\nEvidence: "${lesson.evidence_quote}"`)
      console.log()
    }
  }

  if (enforcement_escalations.length > 0) {
    console.log(`\n${'='.repeat(60)}`)
    console.log(`  ENFORCEMENT ESCALATIONS (${enforcement_escalations.length})`)
    console.log(`${'='.repeat(60)}\n`)

    for (let i = 0; i < enforcement_escalations.length; i++) {
      const esc = enforcement_escalations[i]!
      console.log(`--- Escalation ${i + 1} ---`)
      console.log(`Rule: ${esc.rule_summary}`)
      console.log(`Evidence: "${esc.evidence_quote}"`)
      console.log()
    }
  }

  // Also print raw JSON for machine consumption
  console.log(`\n${'='.repeat(60)}`)
  console.log('  RAW JSON')
  console.log(`${'='.repeat(60)}\n`)
  console.log(JSON.stringify(result, null, 2))
}

function printUsage(): void {
  console.error(`
paparats-retro — offline retro analysis of Claude Code sessions

Usage:
  retro run <path-to-jsonl>    Run retro agent on a transcript

Options:
  --model <model>              Model to use (default: opus)
  --max-budget-usd <amount>    Max spend per run (default: 2.00)
  --dry-run                    Parse and serialize transcript, print to stdout without running retro
  --help                       Show this help
`)
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
})
