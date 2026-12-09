import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { roundMs } from './stats'
import type { ScenarioResult } from './types'

export type Report = {
  generatedAt: string
  mode: string
  baselineOnly: boolean
  gitSha: string
  host: Record<string, string | number>
  passed: boolean
  scenarios: ScenarioResult[]
}

function cell(value: number | null): string {
  if (value === null || !Number.isFinite(value)) {
    return 'n/a'
  }
  return String(roundMs(value))
}

function metricRows(result: ScenarioResult): string[] {
  const rows = Object.entries(result.metrics).map(
    ([name, value]) => `| ${result.id} | ${name} | ${cell(value)} | | |`
  )
  for (const gate of result.gates) {
    rows.push(
      `| ${result.id} | gate ${gate.id} | ${cell(gate.actual)} | ${gate.compare} ${gate.limit} | ${gate.pass ? 'pass' : 'fail'} |`
    )
  }
  return rows
}

export function writeReport(
  outDir: string,
  report: Report
): { jsonPath: string; markdownPath: string } {
  mkdirSync(outDir, { recursive: true })
  const jsonPath = path.join(outDir, 'p2-perf-report.json')
  const markdownPath = path.join(outDir, 'p2-perf-report.md')
  writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`)
  const lines = [
    '# Phase 2 chat perf',
    '',
    `- Generated: ${report.generatedAt}`,
    `- Mode: ${report.mode}${report.baselineOnly ? ' (baseline-only, gate failures do not fail the process)' : ''}`,
    `- Git SHA: \`${report.gitSha}\``,
    `- Host: ${report.host.platform} ${report.host.release}, ${report.host.cpuCount}x ${report.host.cpuModel}, ${report.host.totalMemMb} MB RAM`,
    `- Idle rAF p50: ${report.host.idleRafP50 ?? 'n/a'} ms`,
    `- Overall: ${report.passed ? 'pass' : 'fail'}`,
    '',
    '| Scenario | Metric | Measured | Gate | Result |',
    '| --- | --- | --- | --- | --- |'
  ]
  for (const scenario of report.scenarios) {
    if (scenario.error) {
      lines.push(`| ${scenario.id} | error | ${scenario.error.replaceAll('|', '/')} | | fail |`)
    }
    lines.push(...metricRows(scenario))
  }
  lines.push(
    '',
    'Journal-writer p95 is 0 when the host wrote no `agentSession.journal-writer-slow` span. That span is emitted only after a writer round trip of at least 1000 ms, so 0 means no such stall was recorded.',
    ''
  )
  writeFileSync(markdownPath, `${lines.join('\n')}\n`)
  return { jsonPath, markdownPath }
}
