import { statSync } from 'node:fs'
import type Database from '../../../sqlite/sync-database'
import { JOURNAL_SIZE_LIMIT_BYTES } from './journal-database'

export const JOURNAL_WAL_OVERSIZED_CHECK_EVERY = 50
export const JOURNAL_WAL_OVERSIZED_CHECK_INTERVAL_MS = 1_000

/** Checkpoint work the serialized SQL writer does itself, only while it is idle with a write waiting. */
export type JournalWalWriterRelief = {
  /** PASSIVE, which returns at once while another connection holds the checkpoint lock. */
  checkpoint(): void
  /** TRUNCATE that never waits on readers; with every frame copied it only shortens the file. */
  truncate(): void
  oversized(force?: boolean): boolean
}

/** Only the SQL writer thread may build this, so its synchronous SQLite and file calls stay off main. */
export function journalWalWriterRelief(
  writer: Database.Database,
  filename: string,
  options: {
    stat?: (path: string) => { size: number }
    now?: () => number
    checkEvery?: number
    checkIntervalMs?: number
  } = {}
): JournalWalWriterRelief {
  // Prepared on first use, inside the owner's error handling, so a failure never blocks opening the store.
  let passive: ReturnType<Database.Database['prepare']> | undefined
  let truncate: ReturnType<Database.Database['prepare']> | undefined
  const stat = options.stat ?? statSync
  const now = options.now ?? (() => performance.now())
  const checkEvery = options.checkEvery ?? JOURNAL_WAL_OVERSIZED_CHECK_EVERY
  const checkIntervalMs = options.checkIntervalMs ?? JOURNAL_WAL_OVERSIZED_CHECK_INTERVAL_MS
  let hasChecked = false
  let checkedAt = 0
  let callsSinceCheck = 0
  let cachedOversized = false
  return {
    checkpoint: () => {
      passive ??= writer.prepare('PRAGMA wal_checkpoint(PASSIVE)')
      passive.get()
    },
    truncate: () => {
      const timeout = Number(writer.pragma('busy_timeout', { simple: true }))
      truncate ??= writer.prepare('PRAGMA wal_checkpoint(TRUNCATE)')
      writer.pragma('busy_timeout = 0')
      try {
        truncate.get()
        // Re-stat on the next check so a truncated WAL does not keep a stale oversized result.
        hasChecked = false
      } finally {
        writer.pragma(`busy_timeout = ${timeout}`)
      }
    },
    oversized: (force = false) => {
      const currentTime = now()
      if (
        !force &&
        hasChecked &&
        ++callsSinceCheck < checkEvery &&
        currentTime - checkedAt < checkIntervalMs
      ) {
        return cachedOversized
      }
      hasChecked = true
      checkedAt = currentTime
      callsSinceCheck = 0
      try {
        cachedOversized = stat(`${filename}-wal`).size > JOURNAL_SIZE_LIMIT_BYTES
      } catch {
        cachedOversized = false
      }
      return cachedOversized
    }
  }
}
