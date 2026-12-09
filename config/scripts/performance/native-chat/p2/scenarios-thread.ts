import { history, createChat, openChatTab, send, waitForDurable } from '../native-chat-4a-session'
import { watchMarkers } from '../native-chat-4a-probes'
import { directive, frameStats, readProbe, setRecording, wheelSteps } from './probe'
import { below, equal, sleep, type Harness, type ScenarioResult } from './types'
import { freshChat, paintOf, TOOLS_PER_TURN, TURNS } from './scenarios'
import type { Page } from '@stablyai/playwright-test'

async function scrollTranscriptEnd(page: Page): Promise<void> {
  await page.evaluate(() => {
    const scroller = document.querySelector('[data-native-chat-scroll]')
    if (scroller instanceof HTMLElement) {
      scroller.scrollTop = scroller.scrollHeight
    }
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    let current = walker.nextNode()
    while (current) {
      if ((current.textContent ?? '').includes('P2-END-h-249')) {
        current.parentElement?.scrollIntoView({ block: 'center' })
        return
      }
      current = walker.nextNode()
    }
  })
}

async function openNearbyToolRuns(page: Page): Promise<void> {
  await page.evaluate(() => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    let endTop = Number.POSITIVE_INFINITY
    let current = walker.nextNode()
    while (current) {
      if ((current.textContent ?? '').includes('P2-END-h-249')) {
        endTop = current.parentElement?.getBoundingClientRect().top ?? endTop
        break
      }
      current = walker.nextNode()
    }
    for (const button of document.querySelectorAll('button[data-native-chat-tool-run-state]')) {
      if (!(button instanceof HTMLElement)) {
        continue
      }
      const top = button.getBoundingClientRect().top
      if (top > endTop + 80 || top < endTop - 1400) {
        continue
      }
      if (button.getAttribute('aria-expanded') !== 'true') {
        button.click()
      }
    }
  })
}

async function expandDiffCard(page: Page): Promise<number> {
  const opened: unknown = await page.evaluate(() => {
    const needle = 'p2-expanded-diff.ts'
    for (const node of document.querySelectorAll('button, [title], [aria-label]')) {
      if (!(node instanceof HTMLElement)) {
        continue
      }
      const blob = `${node.getAttribute('title') ?? ''} ${node.getAttribute('aria-label') ?? ''} ${node.textContent ?? ''}`
      if (!blob.includes(needle)) {
        continue
      }
      const button = node.closest('button[aria-expanded]')
      if (!(button instanceof HTMLElement)) {
        continue
      }
      if (button.getAttribute('aria-expanded') !== 'true') {
        button.click()
      }
      return button.getAttribute('aria-expanded') === 'true' ? 1 : 0
    }
    return 0
  })
  return opened === 1 ? 1 : 0
}

async function expandLargeDiff(page: Page): Promise<number> {
  await scrollTranscriptEnd(page)
  await sleep(300)
  await openNearbyToolRuns(page)
  await sleep(400)
  const first = await expandDiffCard(page)
  if (first === 1) {
    return 1
  }
  await page.evaluate(() => {
    for (const button of document.querySelectorAll(
      'button[data-native-chat-tool-run-state][aria-expanded="false"]'
    )) {
      if (button instanceof HTMLElement) {
        button.click()
      }
    }
  })
  await sleep(400)
  return expandDiffCard(page)
}

async function countItems(h: Harness, sessionId: string): Promise<number> {
  let count = 0
  let cursor: unknown
  for (;;) {
    const read = await history(h.page, sessionId, cursor ? 'before' : 'tail', 200, cursor)
    count += read.page.items.length
    if (!read.page.hasOlder) {
      return count
    }
    cursor = read.page.window.nextCursor
  }
}

export async function runLongThread(h: Harness): Promise<ScenarioResult> {
  const holder = await freshChat(h, h.worktreeIds[0])
  const created = await createChat(h.page, h.arm, h.worktreeIds[0])
  await openChatTab(h.page, h.worktreeIds[0], holder)
  let mermaid = 0
  for (let turn = 0; turn < TURNS; turn += 1) {
    const tag = `h-${turn}`
    const withMermaid = mermaid < 20 && turn % 12 === 0
    if (withMermaid) {
      mermaid += 1
    }
    let diffLines = 0
    let diffPath = `src/p2-diff-${turn}.ts`
    if (turn === 40) {
      diffLines = 400
    } else if (turn === 120) {
      diffLines = 800
    } else if (turn === 249) {
      diffLines = 2000
      diffPath = 'src/p2-expanded-diff.ts'
    }
    await send(
      h.page,
      h.arm,
      created.sessionId,
      directive({
        op: 'history-turn',
        tag,
        tools: TOOLS_PER_TURN,
        mermaid: withMermaid,
        diffLines,
        diffPath
      })
    )
    await waitForDurable(h.page, created.sessionId, `P2-END-${tag}`, 180_000)
    if (turn % 25 === 24) {
      h.log(`s4 seed ${turn + 1}/${TURNS}`)
    }
  }
  const rows = await countItems(h, created.sessionId)
  const marker = 'P2-END-h-249'
  await openChatTab(h.page, h.worktreeIds[0], holder)
  await watchMarkers(h.page, [marker])
  const started = await h.page.evaluate(() => performance.now())
  await openChatTab(h.page, h.worktreeIds[0], created.sessionId)
  const painted = await paintOf(h, marker, 120_000)
  const loadMs = painted === null ? null : painted - started
  const expanded = await expandLargeDiff(h.page)
  await sleep(400)
  const before = await readProbe(h.page)
  await setRecording(h.page, 'frames', true)
  await wheelSteps(h.page, h.cdp, 120, -360, 16)
  await wheelSteps(h.page, h.cdp, 120, 360, 16)
  await setRecording(h.page, 'frames', false)
  const after = await readProbe(h.page)
  if (after.snapDetails.length > 0) {
    h.log(`s4 snaps: ${after.snapDetails.join(' ; ')}`)
  }
  const frames = frameStats(after.frames)
  const droppedPct = frames ? frames.droppedRatio * 100 : null
  const metrics = {
    rows,
    loadMs,
    expanded: expanded ? 1 : 0,
    p50: frames?.p50 ?? null,
    p95: frames?.p95 ?? null,
    p99: frames?.p99 ?? null,
    droppedPct,
    snaps: after.snaps,
    cls: after.cls - before.cls
  }
  return {
    id: 's4-long-thread',
    metrics,
    gates: [
      below('s4.loadMs', loadMs, 300),
      below('s4.scrollP95', metrics.p95, 16.7),
      below('s4.scrollP99', metrics.p99, 33),
      below('s4.droppedPct', droppedPct, 3),
      equal('s4.snaps', metrics.snaps, 0),
      equal('s4.expanded', metrics.expanded, 1)
    ]
  }
}
