import type { Page } from '@stablyai/playwright-test'
import type {} from '../../../../../src/preload/api-types'
import type { P2Probe } from './probe'

export async function installP2Probe(page: Page): Promise<void> {
  await page.evaluate(() => {
    if (window.__p2) {
      return
    }
    const probe: P2Probe = {
      keyLatencies: [],
      frames: [],
      longTasks: [],
      cls: 0,
      receipts: new Map(),
      paints: new Map(),
      paintEpochs: new Map(),
      watchReceipt: new Set(),
      recordingFrames: false,
      recordingFramesSince: 0,
      recordingKeys: false,
      skipFrame: false,
      snaps: 0,
      snapDetails: [],
      lastTop: null,
      lastScrollHeight: null,
      wheelDir: 0,
      activeScroller: null,
      scrollTops: [],
      subscribeHits: 0,
      wrapNote: 'unset',
      lastMethod: '',
      noteIpc: () => undefined,
      arm: () => undefined,
      setWheelDir: () => undefined
    }
    window.__p2 = probe
    const scroller = (): HTMLElement | null => {
      if (probe.activeScroller?.isConnected) {
        return probe.activeScroller
      }
      const root = [...document.querySelectorAll('[data-native-chat-root="true"]')].find((entry) =>
        entry.checkVisibility()
      )
      const node = root?.querySelector('[data-native-chat-scroll]')
      probe.activeScroller = node instanceof HTMLElement ? node : null
      return probe.activeScroller
    }
    document.addEventListener(
      'keydown',
      (event) => {
        if (!probe.recordingKeys) {
          return
        }
        const t0 = event.timeStamp
        // Single rAF after synchronous keydown/input DOM commit avoids adding a full extra display frame.
        requestAnimationFrame(() => {
          probe.keyLatencies.push(performance.now() - t0)
        })
      },
      true
    )
    const watchLong = (type: string): boolean => {
      try {
        const observer = new PerformanceObserver((list) => {
          if (!probe.recordingFrames) {
            return
          }
          for (const entry of list.getEntries()) {
            if (entry.startTime < probe.recordingFramesSince) {
              continue
            }
            // LoAF duration includes hidden-renderer idle vsync wait; blockingDuration isolates actual >50ms main-thread work.
            const blocking =
              type === 'long-animation-frame' &&
              'blockingDuration' in entry &&
              typeof entry.blockingDuration === 'number'
                ? entry.blockingDuration
                : entry.duration - 50
            if (blocking > 0) {
              probe.longTasks.push(type === 'long-animation-frame' ? 50 + blocking : entry.duration)
            }
          }
        })
        observer.observe({ type, buffered: true })
        return true
      } catch {
        return false
      }
    }
    if (!watchLong('long-animation-frame')) {
      watchLong('longtask')
    }
    try {
      const shifts = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (!('value' in entry) || typeof entry.value !== 'number') {
            continue
          }
          if ('hadRecentInput' in entry && entry.hadRecentInput === true) {
            continue
          }
          probe.cls += entry.value
        }
      })
      shifts.observe({ type: 'layout-shift', buffered: true })
    } catch {
      // Some Electron builds omit layout-shift; CLS stays 0.
    }
    // Observe scroll events passively instead of reading scrollTop/scrollHeight in rAF, avoiding forced Blink layouts on 144 Hz frames.
    const onScrollSnapCheck = (): void => {
      if (!probe.recordingFrames || probe.wheelDir === 0) {
        return
      }
      const element = probe.activeScroller
      if (!element?.isConnected) {
        return
      }
      const top = element.scrollTop
      const height = element.scrollHeight
      if (probe.lastTop !== null && probe.lastScrollHeight !== null) {
        const deltaTop = top - probe.lastTop
        const deltaHeight = height - probe.lastScrollHeight
        // Ignore scroll anchoring when prepended history or above-viewport growth shifts scrollHeight and scrollTop together.
        const upwardTolerance = Math.max(80, Math.max(0, deltaHeight) * 0.05)
        const downwardTolerance = Math.max(80, Math.max(0, -deltaHeight) * 0.05)
        const upwardSnap =
          probe.wheelDir < 0 && deltaTop - Math.max(0, deltaHeight) > upwardTolerance
        const downwardSnap =
          probe.wheelDir > 0 && deltaTop - Math.min(0, deltaHeight) < -downwardTolerance
        if (upwardSnap || downwardSnap) {
          probe.snaps += 1
          if (probe.snapDetails.length < 20) {
            probe.snapDetails.push(
              `dir=${probe.wheelDir} top=${Math.round(probe.lastTop)}->${Math.round(top)} (d=${Math.round(deltaTop)}) h=${Math.round(probe.lastScrollHeight)}->${Math.round(height)} (dh=${Math.round(deltaHeight)})`
            )
          }
        }
      }
      probe.lastTop = top
      probe.lastScrollHeight = height
      if (probe.scrollTops.length < 4000) {
        probe.scrollTops.push(top)
      }
    }
    probe.setWheelDir = (dir: number): void => {
      if (probe.activeScroller) {
        probe.activeScroller.removeEventListener('scroll', onScrollSnapCheck)
      }
      probe.wheelDir = dir
      probe.lastTop = null
      probe.lastScrollHeight = null
      probe.activeScroller = null
      if (dir !== 0) {
        const element = scroller()
        if (element) {
          probe.lastTop = element.scrollTop
          probe.lastScrollHeight = element.scrollHeight
          element.addEventListener('scroll', onScrollSnapCheck, { passive: true })
        }
      }
    }
    let previous = performance.now()
    let armed = false
    const tick = (now: number): void => {
      if (!probe.recordingFrames && !probe.skipFrame) {
        armed = false
        return
      }
      if (probe.skipFrame) {
        probe.skipFrame = false
        previous = now
        requestAnimationFrame(tick)
        return
      }
      probe.frames.push(now - previous)
      previous = now
      if (probe.recordingFrames) {
        requestAnimationFrame(tick)
        return
      }
      armed = false
    }
    probe.arm = () => {
      if (armed) {
        return
      }
      armed = true
      previous = performance.now()
      requestAnimationFrame(tick)
    }
    let tail = ''
    const stampReceipt = (marker: string): void => {
      if (probe.receipts.has(marker)) {
        return
      }
      probe.receipts.set(marker, performance.now())
      const seen = (): boolean => (document.body.textContent ?? '').includes(marker)
      const stamp = (): void => {
        if (!probe.paints.has(marker)) {
          const paintedAt = performance.now()
          probe.paints.set(marker, paintedAt)
          probe.paintEpochs.set(marker, performance.timeOrigin + paintedAt)
        }
      }
      if (seen()) {
        requestAnimationFrame(stamp)
        return
      }
      const observer = new MutationObserver(() => {
        if (!seen()) {
          return
        }
        observer.disconnect()
        requestAnimationFrame(stamp)
      })
      observer.observe(document.body, { subtree: true, childList: true, characterData: true })
    }
    const noteText = (text: string): void => {
      tail = `${tail}${text}`.slice(-240)
      for (const marker of probe.watchReceipt) {
        if (text.includes(marker) || tail.includes(marker)) {
          stampReceipt(marker)
        }
      }
    }
    const visit = (value: unknown, depth: number): void => {
      if (depth > 16) {
        return
      }
      if (typeof value === 'string') {
        noteText(value.length > 8000 ? `${value.slice(0, 4000)}${value.slice(-4000)}` : value)
        return
      }
      if (!value || typeof value !== 'object') {
        return
      }
      if (Array.isArray(value)) {
        const step = value.length > 24 ? Math.ceil(value.length / 24) : 1
        for (let index = 0; index < value.length; index += step) {
          visit(value[index], depth + 1)
        }
        return
      }
      for (const entry of Object.values(value)) {
        visit(entry, depth + 1)
      }
    }
    probe.noteIpc = noteText
    const noteCall = (method: string, payload: unknown): void => {
      probe.subscribeHits += 1
      probe.lastMethod = method
      if (probe.watchReceipt.size > 0 && method.includes('agentSession.subscribe')) {
        visit(payload, 0)
      }
    }
    const runtime = window.api.runtime
    const originalSubscribe = runtime.subscribe.bind(runtime)
    const wrappedSubscribe = (
      args: { method: string },
      callback: (response: unknown) => void
    ): Promise<unknown> =>
      originalSubscribe(args, (response) => {
        noteCall(args.method, response)
        callback(response)
      })
    const descriptor = Object.getOwnPropertyDescriptor(runtime, 'subscribe')
    probe.wrapNote = descriptor
      ? `writable=${String(descriptor.writable)} configurable=${String(descriptor.configurable)}`
      : 'no-descriptor'
    try {
      Object.defineProperty(runtime, 'subscribe', {
        configurable: true,
        writable: true,
        value: wrappedSubscribe
      })
      probe.wrapNote = `${probe.wrapNote} replaced=${String(runtime.subscribe === wrappedSubscribe)}`
    } catch (error) {
      probe.wrapNote = `${probe.wrapNote} define-failed=${error instanceof Error ? error.message : 'error'}`
    }
    const environments = window.api.runtimeEnvironments
    const originalEnvironmentSubscribe = environments.subscribe.bind(environments)
    const wrappedEnvironmentSubscribe = (
      args: { method: string },
      callbacks: { onResponse: (response: unknown) => void }
    ): Promise<unknown> =>
      originalEnvironmentSubscribe(args, {
        ...callbacks,
        onResponse: (response) => {
          noteCall(args.method, response)
          callbacks.onResponse(response)
        }
      })
    try {
      Object.defineProperty(environments, 'subscribe', {
        configurable: true,
        writable: true,
        value: wrappedEnvironmentSubscribe
      })
    } catch {
      probe.wrapNote = `${probe.wrapNote} env-define-failed`
    }
  })
}
