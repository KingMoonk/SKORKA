// Renderer probes installed from the harness. CDP types the keys; nothing here shows or focuses a window.
import type { CDPSession, Page } from '@stablyai/playwright-test'
import type {} from '../../../../../src/preload/api-types'
import { percentiles, type Percentiles } from './stats'

export type P2Probe = {
  keyLatencies: number[]
  frames: number[]
  longTasks: number[]
  cls: number
  receipts: Map<string, number>
  paints: Map<string, number>
  paintEpochs: Map<string, number>
  watchReceipt: Set<string>
  recordingFrames: boolean
  recordingFramesSince: number
  recordingKeys: boolean
  skipFrame: boolean
  snaps: number
  snapDetails: string[]
  lastTop: number | null
  lastScrollHeight: number | null
  wheelDir: number
  activeScroller: HTMLElement | null
  scrollTops: number[]
  subscribeHits: number
  wrapNote: string
  lastMethod: string
  noteIpc: (text: string) => void
  arm: () => void
  setWheelDir: (dir: number) => void
}

declare global {
  // oxlint-disable-next-line typescript-eslint/consistent-type-definitions -- declaration merging
  interface Window {
    __p2?: P2Probe
    __p2Git?: Promise<number>
    __p2Watch?: (marker: string) => void
  }
}

export type FrameStats = Percentiles & { dropped: number; droppedRatio: number }

type ProbeDump = {
  keyLatencies: number[]
  frames: number[]
  longTasks: number[]
  cls: number
  receipts: Record<string, number>
  paints: Record<string, number>
  paintEpochs: Record<string, number>
  timeOrigin: number
  snaps: number
  snapDetails: string[]
  subscribeHits: number
  wrapNote: string
  lastMethod: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function numbers(value: unknown): number[] {
  if (!Array.isArray(value)) {
    return []
  }
  return value.filter(
    (entry): entry is number => typeof entry === 'number' && Number.isFinite(entry)
  )
}

export async function setRecording(
  page: Page,
  kind: 'frames' | 'keys',
  enabled: boolean
): Promise<void> {
  await page.evaluate(
    ({ kind, enabled }) => {
      const probe = window.__p2
      if (!probe) {
        throw new Error('p2 probe is not installed')
      }
      if (kind === 'frames') {
        probe.recordingFrames = enabled
        if (enabled) {
          probe.recordingFramesSince = performance.now()
          probe.frames = []
          probe.longTasks = []
          probe.snaps = 0
          probe.snapDetails = []
          probe.setWheelDir(0)
          probe.scrollTops = []
          probe.skipFrame = true
          probe.arm()
        } else {
          probe.setWheelDir(0)
        }
        return
      }
      probe.recordingKeys = enabled
      if (enabled) {
        probe.keyLatencies = []
      }
    },
    { kind, enabled }
  )
}

export async function watchReceipt(page: Page, marker: string): Promise<void> {
  await page.evaluate((marker) => {
    const probe = window.__p2
    if (!probe) {
      throw new Error('p2 probe is not installed')
    }
    probe.watchReceipt.add(marker)
    probe.receipts.delete(marker)
    probe.paints.delete(marker)
    probe.paintEpochs.delete(marker)
    const watch = window.__p2Watch
    if (typeof watch === 'function') {
      watch(marker)
    }
  }, marker)
}

export async function setWheelDir(page: Page, deltaY: number): Promise<void> {
  await page.evaluate((dir) => {
    const probe = window.__p2
    if (!probe) {
      throw new Error('p2 probe is not installed')
    }
    probe.setWheelDir(dir)
  }, deltaY)
}

export async function readProbe(page: Page): Promise<ProbeDump> {
  const dump: unknown = await page.evaluate(() => {
    const probe = window.__p2
    if (!probe) {
      return null
    }
    return {
      keyLatencies: probe.keyLatencies.slice(),
      frames: probe.frames.slice(),
      longTasks: probe.longTasks.slice(),
      cls: probe.cls,
      receipts: Object.fromEntries(probe.receipts),
      paints: Object.fromEntries(probe.paints),
      paintEpochs: Object.fromEntries(probe.paintEpochs),
      timeOrigin: performance.timeOrigin,
      snaps: probe.snaps,
      snapDetails: probe.snapDetails.slice(),
      subscribeHits: probe.subscribeHits,
      wrapNote: probe.wrapNote,
      lastMethod: probe.lastMethod
    }
  })
  if (!isRecord(dump)) {
    throw new Error('p2 probe is not installed')
  }
  const receiptTimes: Record<string, number> = {}
  const paintTimes: Record<string, number> = {}
  const paintEpochTimes: Record<string, number> = {}
  if (isRecord(dump.receipts)) {
    for (const [key, value] of Object.entries(dump.receipts)) {
      if (typeof value === 'number') {
        receiptTimes[key] = value
      }
    }
  }
  if (isRecord(dump.paints)) {
    for (const [key, value] of Object.entries(dump.paints)) {
      if (typeof value === 'number') {
        paintTimes[key] = value
      }
    }
  }
  if (isRecord(dump.paintEpochs)) {
    for (const [key, value] of Object.entries(dump.paintEpochs)) {
      if (typeof value === 'number') {
        paintEpochTimes[key] = value
      }
    }
  }
  return {
    keyLatencies: numbers(dump.keyLatencies),
    frames: numbers(dump.frames).filter((value) => value > 0 && value < 10_000),
    longTasks: numbers(dump.longTasks),
    cls: typeof dump.cls === 'number' ? dump.cls : 0,
    receipts: receiptTimes,
    paints: paintTimes,
    paintEpochs: paintEpochTimes,
    timeOrigin: typeof dump.timeOrigin === 'number' ? dump.timeOrigin : 0,
    snaps: typeof dump.snaps === 'number' ? dump.snaps : 0,
    snapDetails: Array.isArray(dump.snapDetails)
      ? dump.snapDetails.filter((entry): entry is string => typeof entry === 'string')
      : [],
    subscribeHits: typeof dump.subscribeHits === 'number' ? dump.subscribeHits : 0,
    wrapNote: typeof dump.wrapNote === 'string' ? dump.wrapNote : '',
    lastMethod: typeof dump.lastMethod === 'string' ? dump.lastMethod : ''
  }
}

export function frameStats(samples: readonly number[]): FrameStats | null {
  const summary = percentiles(samples)
  if (!summary) {
    return null
  }
  const dropped = samples.filter((value) => value > 25).length
  return { ...summary, dropped, droppedRatio: dropped / summary.n }
}

export async function focusComposer(page: Page): Promise<void> {
  await page.evaluate(() => {
    const editor = document.querySelector('[data-native-chat-prompt-editor="true"]')
    const box = editor?.querySelector('[role="textbox"]')
    const target = box instanceof HTMLElement ? box : editor
    if (target instanceof HTMLElement) {
      target.focus()
    }
  })
}

export async function dispatchChars(
  cdp: CDPSession,
  count: number,
  intervalMs: number
): Promise<void> {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789'
  const started = Date.now()
  for (let index = 0; index < count; index += 1) {
    const wait = started + index * intervalMs - Date.now()
    if (wait > 0) {
      await new Promise((resolve) => {
        setTimeout(resolve, wait)
      })
    }
    const key = alphabet[index % alphabet.length] ?? 'a'
    const code = key.charCodeAt(0)
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key,
      text: key,
      unmodifiedText: key,
      windowsVirtualKeyCode: code
    })
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'char',
      key,
      text: key,
      unmodifiedText: key,
      windowsVirtualKeyCode: code
    })
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key,
      windowsVirtualKeyCode: code
    })
  }
  await new Promise((resolve) => {
    setTimeout(resolve, 80)
  })
}

export async function wheelSteps(
  page: Page,
  cdp: CDPSession,
  steps: number,
  deltaY: number,
  intervalMs: number
): Promise<void> {
  const point: unknown = await page.evaluate(() => {
    const root = [...document.querySelectorAll('[data-native-chat-root="true"]')].find((entry) =>
      entry.checkVisibility()
    )
    const node = root?.querySelector('[data-native-chat-scroll]')
    if (!(node instanceof HTMLElement)) {
      return null
    }
    const box = node.getBoundingClientRect()
    return { x: box.x + box.width / 2, y: box.y + Math.min(Math.max(box.height / 2, 8), 400) }
  })
  if (!isRecord(point) || typeof point.x !== 'number' || typeof point.y !== 'number') {
    throw new Error('chat scroller has no box to wheel')
  }
  await setWheelDir(page, deltaY)
  for (let index = 0; index < steps; index += 1) {
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x: point.x,
      y: point.y,
      deltaX: 0,
      deltaY
    })
    await new Promise((resolve) => {
      setTimeout(resolve, intervalMs)
    })
  }
}

export function directive(op: Record<string, unknown>): string {
  return `[[p2 ${JSON.stringify(op)}]]`
}
