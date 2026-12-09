// Failure artifacts and the main-process spans the S6 gates read. Baseline runs do not start the CPU profiler.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { CDPSession } from '@stablyai/playwright-test'
import { percentiles } from './stats'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function numberAttr(record: Record<string, unknown>, key: string): number | null {
  const attributes = record.attributes
  if (!isRecord(attributes)) {
    return null
  }
  const value = attributes[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export function tracePath(userDataDir: string): string {
  return path.join(userDataDir, 'logs', 'main.trace.ndjson')
}

function spansBetween(
  userDataDir: string,
  fromEpochMs: number,
  toEpochMs: number
): Record<string, unknown>[] {
  const file = tracePath(userDataDir)
  if (!existsSync(file)) {
    return []
  }
  const fromNano = BigInt(fromEpochMs) * 1_000_000n
  const toNano = BigInt(toEpochMs) * 1_000_000n
  const found: Record<string, unknown>[] = []
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line) {
      continue
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    if (!isRecord(parsed) || typeof parsed.endTimeUnixNano !== 'string') {
      continue
    }
    try {
      const end = BigInt(parsed.endTimeUnixNano)
      if (end >= fromNano && end <= toNano) {
        found.push(parsed)
      }
    } catch {
      // A non-numeric stamp is not a span we can place in the window.
    }
  }
  return found
}

export function journalWriterStats(
  userDataDir: string,
  fromEpochMs: number,
  toEpochMs: number
): { p95: number | null; stallsOver500: number; samples: number } {
  const values = spansBetween(userDataDir, fromEpochMs, toEpochMs)
    .filter((span) => span.name === 'agentSession.journal-writer-slow')
    .map((span) => numberAttr(span, 'journal_writer.max_round_trip_ms'))
    .filter((value): value is number => value !== null)
  return {
    p95: values.length === 0 ? 0 : (percentiles(values)?.p95 ?? null),
    stallsOver500: values.filter((value) => value > 500).length,
    samples: values.length
  }
}

export function gitExecP95(
  userDataDir: string,
  fromEpochMs: number,
  toEpochMs: number
): number | null {
  const values = spansBetween(userDataDir, fromEpochMs, toEpochMs)
    .filter((span) => span.name === 'git.exec')
    .map((span) => (typeof span.durationMs === 'number' ? span.durationMs : null))
    .filter((value): value is number => value !== null)
  if (values.length === 0) {
    return null
  }
  return percentiles(values)?.p95 ?? null
}

export async function copyTraceSlice(
  userDataDir: string,
  outFile: string,
  fromEpochMs: number
): Promise<void> {
  const file = tracePath(userDataDir)
  if (!existsSync(file)) {
    return
  }
  const lines = readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => {
      if (!line) {
        return false
      }
      try {
        const parsed: unknown = JSON.parse(line)
        if (!isRecord(parsed) || typeof parsed.endTimeUnixNano !== 'string') {
          return true
        }
        return BigInt(parsed.endTimeUnixNano) >= BigInt(fromEpochMs) * 1_000_000n
      } catch {
        return false
      }
    })
  mkdirSync(path.dirname(outFile), { recursive: true })
  writeFileSync(outFile, lines.length > 0 ? `${lines.join('\n')}\n` : '')
}

export async function saveCpuProfile(cdp: CDPSession, outFile: string): Promise<void> {
  const stopped: unknown = await cdp.send('Profiler.stop')
  if (!isRecord(stopped) || !isRecord(stopped.profile)) {
    return
  }
  mkdirSync(path.dirname(outFile), { recursive: true })
  writeFileSync(outFile, JSON.stringify(stopped.profile))
}

export function traceBytes(userDataDir: string): number {
  const file = tracePath(userDataDir)
  return existsSync(file) ? statSync(file).size : 0
}
