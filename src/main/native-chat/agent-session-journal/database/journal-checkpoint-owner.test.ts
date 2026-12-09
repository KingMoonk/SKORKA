import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { afterEach, expect, it, vi } from 'vitest'
import Database from '../../../sqlite/sync-database'
import { JournalCheckpointOwner } from './journal-checkpoint-owner'
import { journalCheckpointWorkerSource } from './journal-checkpoint-worker-source'
import { journalWalWriterRelief } from './journal-wal-writer-relief'

const cleanup: (() => unknown)[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const step of cleanup.splice(0).toReversed()) {
    await step()
  }
})

it('replaces a checkpoint worker that dies, and the replacement checkpoints the WAL', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const root = mkdtempSync(join(tmpdir(), 'journal-checkpoint-restart-'))
  cleanup.push(() => rmSync(root, { recursive: true }))
  const filename = join(root, 'chat.db')
  const writer = new Database(filename)
  cleanup.push(() => writer.close())
  writer.exec(`PRAGMA page_size=512; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
    CREATE TABLE writes(id INTEGER PRIMARY KEY, body BLOB);`)
  const workers: Worker[] = []
  const owner = new JournalCheckpointOwner(writer, filename, {
    restartDelayMs: 10,
    factory: () => {
      const worker = new Worker(journalCheckpointWorkerSource, {
        eval: true,
        workerData: { filename, frames: 1000, retryMs: 10, pinnedRetryMs: 10 }
      })
      workers.push(worker)
      return worker
    }
  })
  cleanup.push(() => owner.close())
  // ~3000 frames each: past the worker's threshold; the writer's own autocheckpoint is off while one answers.
  const checkpointedBy = async (id: number) => {
    writer.prepare('INSERT INTO writes VALUES(?, zeroblob(1500000))').run(id)
    owner.afterCommit()
    await vi.waitFor(() => {
      const state = writer.prepare('PRAGMA wal_checkpoint(NOOP)').get()
      expect(Number(state?.log)).toBeGreaterThan(1000)
      expect(state?.checkpointed).toBe(state?.log)
    })
  }
  await checkpointedBy(1)
  await workers[0]!.terminate()

  await vi.waitFor(() => expect(workers).toHaveLength(2))
  await checkpointedBy(2)
})

it('close waits for a retiring idle worker even after a new worker replaced it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'journal-checkpoint-retire-'))
  cleanup.push(() => rmSync(root, { recursive: true }))
  const filename = join(root, 'chat.db')
  const writer = new Database(filename)
  cleanup.push(() => writer.close())
  writer.exec(`PRAGMA page_size=512; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
    CREATE TABLE writes(id INTEGER PRIMARY KEY, body BLOB);`)
  type Fake = EventEmitter & {
    postMessage: (message: { type: string; id?: number }) => void
    unref: () => void
    terminate: () => Promise<number>
    exit: () => void
    stopped: boolean
  }
  const fakes: Fake[] = []
  const makeFake = (): Fake => {
    const connection = new Database(filename)
    // Only the first worker answers its startup check, so it goes idle and retires; close stops the second.
    const answers = fakes.length === 0
    const fake: Fake = Object.assign(new EventEmitter(), {
      stopped: false,
      postMessage(message: { type: string; id?: number }) {
        if (message.type === 'stop') {
          connection.close()
          fake.stopped = true
          return
        }
        connection.prepare('PRAGMA wal_checkpoint(PASSIVE)').get()
        fake.emit('message', { type: 'checked', id: message.id, ran: true })
      },
      unref: () => {},
      terminate: async () => {
        fake.exit()
        return 0
      },
      exit: () => fake.emit('exit', 0)
    })
    queueMicrotask(() => {
      if (fake.stopped || !answers) {
        return
      }
      connection.prepare('PRAGMA wal_checkpoint(PASSIVE)').get()
      fake.emit('message', { type: 'checked', id: 0, ran: true })
    })
    fakes.push(fake)
    return fake
  }
  const owner = new JournalCheckpointOwner(writer, filename, {
    idleTeardownMs: 10,
    factory: makeFake
  })
  cleanup.push(() => owner.close())
  writer.prepare('INSERT INTO writes VALUES(?, zeroblob(1500000))').run(1)
  owner.afterCommit()
  await vi.waitFor(() => expect(fakes).toHaveLength(1))
  // The first worker catches up, goes idle, and is asked to stop, but its thread has not exited yet.
  await vi.waitFor(() => expect(fakes[0]!.stopped).toBe(true))
  writer.prepare('INSERT INTO writes VALUES(?, zeroblob(1500000))').run(2)
  owner.afterCommit()
  await vi.waitFor(() => expect(fakes).toHaveLength(2))
  let closed = false
  const closing = owner.close().then(() => {
    closed = true
  })
  await vi.waitFor(() => expect(fakes[1]!.stopped).toBe(true))
  fakes[1]!.exit()
  // Drain microtasks: a close that skipped the retiring worker would have resolved by now.
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve()
  }
  expect(closed).toBe(false)
  fakes[0]!.exit()
  await closing
  expect(closed).toBe(true)
})

it('rate-limits oversized WAL statSync checks across consecutive commits and forces checks on retirement', () => {
  const root = mkdtempSync(join(tmpdir(), 'journal-checkpoint-oversized-rate-'))
  cleanup.push(() => rmSync(root, { recursive: true }))
  const filename = join(root, 'chat.db')
  const writer = new Database(filename)
  cleanup.push(() => writer.close())
  writer.exec(`PRAGMA page_size=512; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
    CREATE TABLE writes(id INTEGER PRIMARY KEY, body TEXT);`)
  writer.pragma('wal_checkpoint(TRUNCATE)')

  let clock = 10_000
  let statCalls = 0
  const relief = journalWalWriterRelief(writer, filename, {
    stat: (path) => {
      statCalls += 1
      return statSync(path)
    },
    now: () => clock
  })
  const owner = new JournalCheckpointOwner(writer, filename, {
    relief,
    factory: () => {
      throw new Error('unexpected checkpoint worker spawn')
    }
  })
  cleanup.push(() => owner.close())

  const insert = writer.prepare('INSERT INTO writes VALUES (?, ?)')
  for (let i = 1; i <= 50; i += 1) {
    insert.run(i, `row-${i}`)
    owner.afterCommit()
  }
  expect(statCalls).toBe(1)

  insert.run(51, 'row-51')
  owner.afterCommit()
  expect(statCalls).toBe(2)

  clock += 1_000
  insert.run(52, 'row-52')
  owner.afterCommit()
  expect(statCalls).toBe(3)

  insert.run(53, 'row-53')
  owner.afterCommit({ force: true })
  expect(statCalls).toBe(4)
})

it('triggers off-thread PASSIVE checkpoints at 500 WAL frames before reaching 1000', async () => {
  const root = mkdtempSync(join(tmpdir(), 'journal-checkpoint-500-frames-'))
  cleanup.push(() => rmSync(root, { recursive: true }))
  const filename = join(root, 'chat.db')
  const writer = new Database(filename)
  cleanup.push(() => writer.close())
  writer.exec(`PRAGMA page_size=512; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
    CREATE TABLE writes(id INTEGER PRIMARY KEY, body BLOB);`)
  const owner = new JournalCheckpointOwner(writer, filename)
  cleanup.push(() => owner.close())

  // ~600 frames at 512-byte pages: above the 500-frame burst threshold and below 1000.
  writer.prepare('INSERT INTO writes VALUES(?, zeroblob(300000))').run(1)
  owner.afterCommit()
  await vi.waitFor(() => {
    const state = writer.prepare('PRAGMA wal_checkpoint(NOOP)').get()
    expect(Number(state?.log)).toBeGreaterThanOrEqual(500)
    expect(Number(state?.log)).toBeLessThan(1000)
    expect(state?.checkpointed).toBe(state?.log)
  })
})
