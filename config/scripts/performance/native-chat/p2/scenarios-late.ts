import {
  openChatTab,
  send,
  waitForControls,
  waitForDurable,
  waitForIdle,
  waitForWorking
} from '../native-chat-4a-session'
import { eventLoopLag, watchMarkers } from '../native-chat-4a-probes'
import {
  directive,
  dispatchChars,
  focusComposer,
  frameStats,
  readProbe,
  setRecording
} from './probe'
import { percentiles } from './stats'
import { gitExecP95, journalWriterStats } from './trace'
import { below, equal, sleep, type Harness, type ScenarioResult } from './types'
import { FENCE_CI, freshChat, isRecord, KEY_INTERVAL_MS, KEYS, paintOf } from './scenarios'

async function collectGarbage(h: Harness): Promise<void> {
  await h.cdp.send('HeapProfiler.enable')
  await h.cdp.send('HeapProfiler.collectGarbage')
  await sleep(40)
  await h.cdp.send('HeapProfiler.collectGarbage')
}

async function heapBytes(h: Harness): Promise<number | null> {
  await h.cdp.send('Performance.enable')
  const metrics: unknown = await h.cdp.send('Performance.getMetrics')
  if (isRecord(metrics) && Array.isArray(metrics.metrics)) {
    for (const entry of metrics.metrics) {
      if (isRecord(entry) && entry.name === 'JSHeapUsedSize' && typeof entry.value === 'number') {
        return entry.value
      }
    }
  }
  return h.page.evaluate(() => {
    if (!('memory' in performance)) {
      return null
    }
    const memory: unknown = performance.memory
    if (typeof memory !== 'object' || memory === null || !('usedJSHeapSize' in memory)) {
      return null
    }
    return typeof memory.usedJSHeapSize === 'number' ? memory.usedJSHeapSize : null
  })
}

async function rendererPrivateMb(h: Harness): Promise<number | null> {
  const processes: unknown = await h.app.evaluate(({ app }) =>
    app.getAppMetrics().map((metric) => ({
      type: metric.type,
      privateKb: metric.memory.privateBytes ?? metric.memory.workingSetSize
    }))
  )
  if (!Array.isArray(processes)) {
    return null
  }
  let privateKb = 0
  for (const entry of processes) {
    if (!isRecord(entry) || typeof entry.privateKb !== 'number') {
      continue
    }
    if (entry.type === 'Tab' || entry.type === 'Renderer') {
      privateKb = Math.max(privateKb, entry.privateKb)
    }
  }
  if (privateKb === 0) {
    return null
  }
  return (privateKb * 1024) / (1024 * 1024)
}

export async function runMemory(h: Harness): Promise<ScenarioResult> {
  const sessionId = await freshChat(h, h.worktreeIds[0])
  const privateBeforeSoak = await rendererPrivateMb(h)
  const growth: number[] = []
  let latestHeap: number | null = null
  let latestPrivate: number | null = null
  for (let turn = 0; turn < 3; turn += 1) {
    await collectGarbage(h)
    const before = await heapBytes(h)
    const tag = `s5-${turn}`
    await send(
      h.page,
      h.arm,
      sessionId,
      directive({ op: 'stream-1mb-soak', tag, bytes: 1_048_576 })
    )
    await waitForDurable(h.page, sessionId, `P2-END-${tag}`, 180_000)
    await waitForIdle(h.page, sessionId, 180_000)
    await sleep(2_000)
    await collectGarbage(h)
    const after = await heapBytes(h)
    latestHeap = after
    latestPrivate = await rendererPrivateMb(h)
    if (before !== null && after !== null) {
      growth.push((after - before) / (1024 * 1024))
    }
    h.log(`s5 turn ${turn + 1}/3`)
  }
  const growthSummary = percentiles(growth)
  const metrics = {
    growthMbMax: growthSummary?.max ?? null,
    jsHeapMb: latestHeap === null ? null : latestHeap / (1024 * 1024),
    privateMb: latestPrivate,
    // Splits the chat window's resting size from what three 1 MB turns add to it.
    privateMbBeforeSoak: privateBeforeSoak,
    privateMbAddedBySoak:
      privateBeforeSoak === null || latestPrivate === null
        ? null
        : latestPrivate - privateBeforeSoak
  }
  return {
    id: 's5-memory',
    metrics,
    gates: [
      below('s5.growthMb', metrics.growthMbMax, 50),
      below('s5.jsHeapMb', metrics.jsHeapMb, 300),
      below('s5.privateMb', metrics.privateMb, 500)
    ]
  }
}

async function startGit(h: Harness): Promise<void> {
  await h.page.evaluate((worktreeIds) => {
    const calls = Array.from({ length: 20 }, (_unused, index) => {
      const worktree = `id:${worktreeIds[index % worktreeIds.length] ?? worktreeIds[0]}`
      if (index % 2 === 0) {
        return window.api.runtime.call({ method: 'git.status', params: { worktree } })
      }
      return window.api.runtime.call({
        method: 'git.diff',
        params: { worktree, filePath: 'src/index.ts', staged: false }
      })
    })
    window.__p2Git = Promise.all(calls.map((call) => call.then(() => 0).catch(() => 1))).then(
      (settled) => settled.reduce((sum, value) => sum + value, 0)
    )
  }, h.worktreeIds)
}

async function finishGit(h: Harness): Promise<number> {
  const failures: unknown = await h.page.evaluate(async () => {
    const pending = window.__p2Git
    return pending ? pending : 20
  })
  return typeof failures === 'number' ? failures : 20
}

export async function runContention(h: Harness): Promise<ScenarioResult> {
  const foreground = await freshChat(h, h.worktreeIds[0])
  const backgrounds: string[] = []
  for (let index = 0; index < 4; index += 1) {
    const worktreeId = h.worktreeIds[index % 2] ?? h.worktreeIds[0]
    const sessionId = await freshChat(h, worktreeId)
    backgrounds.push(sessionId)
    await send(
      h.page,
      h.arm,
      sessionId,
      directive({ op: 'background-chatter', tag: `bg-${index}`, bytes: 65536 })
    )
  }
  await openChatTab(h.page, h.worktreeIds[0], foreground)
  await waitForControls(h.page)
  const fromEpochMs = Date.now()
  await startGit(h)
  await watchMarkers(h.page, ['P2-END-s6'])
  await setRecording(h.page, 'frames', true)
  await setRecording(h.page, 'keys', true)
  await send(
    h.page,
    h.arm,
    foreground,
    directive({ op: 'stream-realistic', tag: 's6', fenceBytes: FENCE_CI })
  )
  await waitForWorking(h.page, true)
  await focusComposer(h.page)
  await dispatchChars(h.cdp, KEYS, KEY_INTERVAL_MS)
  await paintOf(h, 'P2-END-s6', 180_000)
  await setRecording(h.page, 'frames', false)
  await setRecording(h.page, 'keys', false)
  const gitFailed = await finishGit(h)
  await sleep(1_500)
  const toEpochMs = Date.now()
  const loop = eventLoopLag(h.userDataDir, fromEpochMs, toEpochMs)
  const journal = journalWriterStats(h.userDataDir, fromEpochMs, toEpochMs)
  const dump = await readProbe(h.page)
  const keys = percentiles(dump.keyLatencies)
  const frames = frameStats(dump.frames)
  const metrics = {
    mainP99: loop.windows === 0 ? null : loop.p99Ms,
    mainMax: loop.windows === 0 ? null : loop.maxMs,
    eventLoopWindows: loop.windows,
    journalP95: journal.p95,
    journalStallsOver500: journal.stallsOver500,
    journalSamples: journal.samples,
    gitExecP95: gitExecP95(h.userDataDir, fromEpochMs, toEpochMs),
    gitFailures: gitFailed,
    inputP95: keys?.p95 ?? null,
    frameP95: frames?.p95 ?? null,
    backgroundSessions: backgrounds.length
  }
  return {
    id: 's6-contention',
    metrics,
    gates: [
      below('s6.mainP99', metrics.mainP99, 50),
      below('s6.mainMax', metrics.mainMax, 100),
      below('s6.journalP95', metrics.journalP95, 50),
      equal('s6.journalStallsOver500', metrics.journalStallsOver500, 0),
      below('s6.inputP95', metrics.inputP95, 20),
      below('s6.frameP95', metrics.frameP95, 16.7)
    ]
  }
}
