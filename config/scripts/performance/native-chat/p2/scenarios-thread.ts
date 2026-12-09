import { history, createChat, openChatTab, send, waitForDurable } from '../native-chat-4a-session'
import { watchMarkers } from '../native-chat-4a-probes'
import { directive, frameStats, readProbe, setRecording, wheelSteps } from './probe'
import { below, equal, sleep, type Harness, type ScenarioResult } from './types'
import { freshChat, paintOf, TOOLS_PER_TURN, TURNS } from './scenarios'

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
  const expanded = await h.page.evaluate(() => {
    const buttons = [...document.querySelectorAll('button[aria-expanded]')]
    const target = buttons.find((button) =>
      (button.textContent ?? '').includes('p2-expanded-diff.ts')
    )
    if (!(target instanceof HTMLElement)) {
      return false
    }
    if (target.getAttribute('aria-expanded') !== 'true') {
      target.click()
    }
    return true
  })
  await sleep(400)
  const before = await readProbe(h.page)
  await setRecording(h.page, 'frames', true)
  await wheelSteps(h.page, h.cdp, 120, -360, 16)
  await wheelSteps(h.page, h.cdp, 120, 360, 16)
  await setRecording(h.page, 'frames', false)
  const after = await readProbe(h.page)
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
