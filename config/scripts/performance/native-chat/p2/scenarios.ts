// The six Phase 2 scenarios. Each one drives a hidden window through CDP and the existing chat RPC helpers.
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import {
  createChat,
  openChatTab,
  send,
  waitForControls,
  waitForDurable,
  waitForIdle,
  waitForWorking
} from '../native-chat-4a-session'
import { markerSeenAt, watchMarkers } from '../native-chat-4a-probes'
import {
  directive,
  dispatchChars,
  focusComposer,
  frameStats,
  readProbe,
  setRecording,
  watchReceipt
} from './probe'
import { percentiles } from './stats'
import { below, equal, type Harness, type ScenarioResult } from './types'

export const FENCE_CI = 128 * 1024
export const TURNS = 250
export const TOOLS_PER_TURN = 5
export const KEYS = 200
export const KEY_INTERVAL_MS = 120

export function fenceBytes(mode: Harness['mode']): number {
  return mode === 'full' ? 256 * 1024 : FENCE_CI
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export async function freshChat(h: Harness, worktreeId: string): Promise<string> {
  const created = await createChat(h.page, h.arm, worktreeId)
  await openChatTab(h.page, worktreeId, created.sessionId)
  await waitForControls(h.page)
  return created.sessionId
}

export async function paintOf(
  h: Harness,
  marker: string,
  timeoutMs: number
): Promise<number | null> {
  try {
    return await markerSeenAt(h.page, marker, timeoutMs)
  } catch {
    return null
  }
}

export async function runInputLatency(h: Harness): Promise<ScenarioResult> {
  const sessionId = await freshChat(h, h.worktreeIds[0])
  const marker = 'P2-END-s1'
  await watchMarkers(h.page, ['P2-STREAM-s1'])
  await send(
    h.page,
    h.arm,
    sessionId,
    directive({ op: 'stream-realistic', tag: 's1', fenceBytes: FENCE_CI })
  )
  await waitForWorking(h.page, true)
  await focusComposer(h.page)
  await setRecording(h.page, 'keys', true)
  await dispatchChars(h.cdp, KEYS, KEY_INTERVAL_MS)
  await setRecording(h.page, 'keys', false)
  await waitForDurable(h.page, sessionId, marker, 180_000)
  const samples = (await readProbe(h.page)).keyLatencies
  const summary = percentiles(samples)
  const metrics = {
    n: summary?.n ?? 0,
    p50: summary?.p50 ?? null,
    p95: summary?.p95 ?? null,
    p99: summary?.p99 ?? null,
    max: summary?.max ?? null
  }
  return {
    id: 's1-input-latency',
    metrics,
    gates: [
      below('s1.p50', metrics.p50, 10),
      below('s1.p95', metrics.p95, 16.7),
      below('s1.p99', metrics.p99, 33)
    ]
  }
}

function readTtftEmitEpochs(outDir: string): Map<string, number> {
  const file = path.join(outDir, 'stub', 'ttft-emits.jsonl')
  const epochs = new Map<string, number>()
  if (!existsSync(file)) {
    return epochs
  }
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) {
      continue
    }
    try {
      const parsed: unknown = JSON.parse(line)
      if (
        isRecord(parsed) &&
        typeof parsed.tag === 'string' &&
        typeof parsed.emitEpochMs === 'number'
      ) {
        epochs.set(parsed.tag, parsed.emitEpochMs)
      }
    } catch {
      // Ignore partial lines.
    }
  }
  return epochs
}

export async function runTtft(h: Harness): Promise<ScenarioResult> {
  const sessionId = await freshChat(h, h.worktreeIds[0])
  const warmPhrase = 'P2-TTFT-warm ready'
  await watchMarkers(h.page, [warmPhrase])
  await send(h.page, h.arm, sessionId, directive({ op: 'ttft', tag: 'P2-TTFT-warm' }))
  await paintOf(h, warmPhrase, 30_000)
  await waitForIdle(h.page, sessionId)
  const renderer: number[] = []
  const main: number[] = []
  const sendToPaint: number[] = []
  for (let index = 0; index < 10; index += 1) {
    const marker = `P2-TTFT-${index}`
    const phrase = `${marker} ready`
    await watchMarkers(h.page, [phrase])
    await watchReceipt(h.page, phrase)
    const sent = await send(h.page, h.arm, sessionId, directive({ op: 'ttft', tag: marker }))
    const painted = await paintOf(h, phrase, 30_000)
    const dump = await readProbe(h.page)
    const receipt = dump.receipts[phrase]
    const glyph = dump.paints[phrase] ?? painted
    const paintEpoch =
      dump.paintEpochs[phrase] ??
      (painted !== null && dump.timeOrigin > 0 ? dump.timeOrigin + painted : null)
    const emitEpoch = readTtftEmitEpochs(h.outDir).get(marker)
    if (glyph !== null && glyph !== undefined) {
      sendToPaint.push(glyph - sent.startedAt)
    }
    if (paintEpoch !== null && emitEpoch !== undefined) {
      main.push(Math.max(0, paintEpoch - emitEpoch))
    } else if (glyph !== null && glyph !== undefined) {
      main.push(glyph - sent.startedAt)
    }
    if (receipt !== undefined && glyph !== null && glyph !== undefined && glyph >= receipt) {
      renderer.push(glyph - receipt)
    }
    await waitForIdle(h.page, sessionId)
  }
  const watched = await readProbe(h.page)
  h.log(
    `s2 samples renderer=${renderer.length} main=${main.length} hits=${watched.subscribeHits} wrap=${watched.wrapNote} last=${watched.lastMethod}`
  )
  const rendererSummary = percentiles(renderer)
  const mainSummary = percentiles(main)
  const sendSummary = percentiles(sendToPaint)
  const metrics = {
    n: rendererSummary?.n ?? 0,
    rendererP50: rendererSummary?.p50 ?? null,
    rendererP95: rendererSummary?.p95 ?? null,
    mainP50: mainSummary?.p50 ?? null,
    mainP95: mainSummary?.p95 ?? null,
    sendP50: sendSummary?.p50 ?? null,
    sendP95: sendSummary?.p95 ?? null
  }
  return {
    id: 's2-ttft',
    metrics,
    gates: [
      below('s2.rendererP95', metrics.rendererP95, 100),
      below('s2.mainP95', metrics.mainP95, 120)
    ]
  }
}

export async function runStreamingFrames(h: Harness): Promise<ScenarioResult> {
  const sessionId = await freshChat(h, h.worktreeIds[0])
  const marker = 'P2-END-s3'
  await watchMarkers(h.page, [marker])
  await setRecording(h.page, 'frames', true)
  await send(
    h.page,
    h.arm,
    sessionId,
    directive({ op: 'stream-realistic', tag: 's3', fenceBytes: fenceBytes(h.mode) })
  )
  await paintOf(h, marker, 180_000)
  await setRecording(h.page, 'frames', false)
  await waitForDurable(h.page, sessionId, marker, 180_000)
  const dump = await readProbe(h.page)
  const frames = frameStats(dump.frames)
  const droppedPct = frames ? frames.droppedRatio * 100 : null
  const metrics = {
    n: frames?.n ?? 0,
    p50: frames?.p50 ?? null,
    p95: frames?.p95 ?? null,
    p99: frames?.p99 ?? null,
    droppedPct,
    longTasks: dump.longTasks.length
  }
  return {
    id: 's3-streaming-frames',
    metrics,
    gates: [
      below('s3.p95', metrics.p95, 16.7),
      below('s3.p99', metrics.p99, 33),
      below('s3.droppedPct', droppedPct, 2),
      equal('s3.longTasks', metrics.longTasks, 0)
    ]
  }
}
