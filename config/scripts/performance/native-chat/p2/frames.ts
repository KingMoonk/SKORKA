// Keep a never-shown window painting near 60 Hz. Windows throttles an occluded
// BrowserWindow's BeginMainFrame to 1 Hz unless something asks for frames.
import type { CDPSession, ElectronApplication, Page } from '@stablyai/playwright-test'

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sessionIdOf(value: unknown): number | null {
  if (typeof value !== 'object' || value === null || !('sessionId' in value)) {
    return null
  }
  return typeof value.sessionId === 'number' ? value.sessionId : null
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function atSixty(p50: number | null): p50 is number {
  // 60 Hz is ~16.7 ms. This panel's unthrottled rAF follows its refresh, about 7 ms at 144 Hz.
  // The hidden-window failure mode is ~1000 ms, so anything in a display-refresh band passes.
  return p50 !== null && p50 >= 5 && p50 <= 25
}

const SCRENCAST: {
  format: 'jpeg'
  quality: number
  maxWidth: number
  maxHeight: number
} = {
  format: 'jpeg',
  quality: 1,
  maxWidth: 64,
  maxHeight: 64
}

let beginFrameTimer: ReturnType<typeof setInterval> | null = null

function ackScreencast(cdp: CDPSession): void {
  cdp.on('Page.screencastFrame', (params: unknown) => {
    const sessionId = sessionIdOf(params)
    if (sessionId === null) {
      return
    }
    void cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => undefined)
  })
}

async function startScreencast(
  cdp: CDPSession,
  everyNthFrame: number,
  log: (line: string) => void
): Promise<void> {
  await cdp.send('Page.stopScreencast').catch(() => undefined)
  try {
    await cdp.send('Page.startScreencast', { ...SCRENCAST, everyNthFrame })
    log(`screencast every ${everyNthFrame} frame`)
  } catch (error) {
    log(`screencast failed: ${message(error)}`)
  }
}

function startBeginFramePump(cdp: CDPSession, log: (line: string) => void): void {
  if (beginFrameTimer) {
    return
  }
  beginFrameTimer = setInterval(() => {
    void cdp.send('HeadlessExperimental.beginFrame', {}).catch(() => undefined)
  }, 16)
  log('offscreen beginFrame pump')
}

export function stopBeginFramePump(): void {
  if (!beginFrameTimer) {
    return
  }
  clearInterval(beginFrameTimer)
  beginFrameTimer = null
}

export async function idleFrameP50(page: Page): Promise<number | null> {
  const sample: unknown = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const deltas: number[] = []
        let previous = performance.now()
        const started = previous
        const step = (now: number): void => {
          deltas.push(now - previous)
          previous = now
          if (deltas.length >= 45 || now - started > 2000) {
            deltas.sort((left, right) => left - right)
            resolve(deltas[Math.ceil(deltas.length * 0.5) - 1] ?? null)
            return
          }
          requestAnimationFrame(step)
        }
        requestAnimationFrame(step)
      })
  )
  return finite(sample)
}

function bindingPayload(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || !('name' in value) || !('payload' in value)) {
    return null
  }
  if (value.name !== '__p2Watch' || typeof value.payload !== 'string') {
    return null
  }
  return value.payload
}

/** contextBridge freezes `runtime.subscribe`, so the receipt is taken from the main-process send. */
export async function installIpcReceiptTap(
  app: ElectronApplication,
  cdp: CDPSession
): Promise<void> {
  await cdp.send('Runtime.addBinding', { name: '__p2Watch' })
  await app.evaluate(() => {
    const name = Object.getOwnPropertyDescriptor(globalThis, '__name')?.value
    if (typeof name !== 'function') {
      Reflect.set(globalThis, '__name', new Function('fn', 'return fn'))
    }
  })
  cdp.on('Runtime.bindingCalled', (params: unknown) => {
    const marker = bindingPayload(params)
    if (!marker) {
      return
    }
    void app
      .evaluate((_electron, watched: string) => {
        Reflect.set(globalThis, '__p2Marker', watched)
      }, marker)
      .catch(() => undefined)
  })
  await app.evaluate(({ app: electronApp, webContents }) => {
    const preview = (value: unknown, depth: number, parts: string[]): void => {
      if (depth > 12 || parts.join('').length > 6000) {
        return
      }
      if (typeof value === 'string') {
        parts.push(value.length > 2000 ? `${value.slice(0, 1000)}${value.slice(-1000)}` : value)
        return
      }
      if (!value || typeof value !== 'object') {
        return
      }
      if (Array.isArray(value)) {
        for (const entry of value.slice(0, 20)) {
          preview(entry, depth + 1, parts)
        }
        return
      }
      for (const entry of Object.values(value).slice(0, 20)) {
        preview(entry, depth + 1, parts)
      }
    }
    type TappableContents = {
      send?: (channel: unknown, ...args: unknown[]) => unknown
      executeJavaScript?: (code: string) => unknown
    }
    const isTappable = (value: unknown): value is TappableContents =>
      typeof value === 'object' && value !== null && 'send' in value
    const seen = new WeakSet<TappableContents>()
    const tap = (contents: TappableContents): void => {
      if (seen.has(contents)) {
        return
      }
      seen.add(contents)
      const current = contents.send
      if (typeof current !== 'function') {
        return
      }
      const send = current.bind(contents)
      const execute = contents.executeJavaScript
      const tapped = (channel: unknown, ...args: unknown[]): unknown => {
        const marker = Object.getOwnPropertyDescriptor(globalThis, '__p2Marker')?.value
        const name = typeof channel === 'string' ? channel : ''
        if (
          typeof marker === 'string' &&
          marker &&
          (name.startsWith('runtime:subscription:') ||
            name === 'runtimeEnvironments:subscriptionEvent')
        ) {
          const parts: string[] = []
          preview(args, 0, parts)
          const text = parts.join('\n')
          if (text.includes(marker) && typeof execute === 'function') {
            void execute.call(
              contents,
              `window.__p2 && window.__p2.noteIpc(${JSON.stringify(text)})`
            )
          }
        }
        return send(channel, ...args)
      }
      Reflect.set(contents, 'send', tapped)
    }
    for (const contents of webContents.getAllWebContents()) {
      if (isTappable(contents)) {
        tap(contents)
      }
    }
    electronApp.on('web-contents-created', (_event, contents) => {
      if (isTappable(contents)) {
        tap(contents)
      }
    })
  })
}

/** Screencast first, then a 16 ms offscreen beginFrame pump. Leaves whichever one holds ~16 ms. */
export async function ensureSixtyHertz(
  page: Page,
  cdp: CDPSession,
  log: (line: string) => void
): Promise<number> {
  ackScreencast(cdp)
  await startScreencast(cdp, 60, log)
  let p50 = await idleFrameP50(page)
  log(`idle rAF p50 ${p50 ?? 'n/a'} after screencast/60`)
  if (atSixty(p50)) {
    return p50
  }
  await startScreencast(cdp, 1, log)
  p50 = await idleFrameP50(page)
  log(`idle rAF p50 ${p50 ?? 'n/a'} after screencast/1`)
  if (atSixty(p50)) {
    return p50
  }
  startBeginFramePump(cdp, log)
  p50 = await idleFrameP50(page)
  log(`idle rAF p50 ${p50 ?? 'n/a'} after beginFrame`)
  if (atSixty(p50)) {
    return p50
  }
  stopBeginFramePump()
  throw new Error(`hidden window rAF p50 is ${p50 ?? 'n/a'} ms, not ~16.7 ms`)
}
