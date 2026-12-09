import type {
  TailscaleLocalApiHttpTransport,
  TailscaleLocalApiTarget
} from './tailscale-localapi-transport'
import type { TailscaleStatusSnapshot, WatchIpnHealthOptions } from './tailscale-localapi-types'

const DEFAULT_WATCH_POLL_INTERVAL_MS = 15_000
const DEFAULT_WATCH_INITIAL_BACKOFF_MS = 1_000
const DEFAULT_WATCH_MAX_BACKOFF_MS = 30_000
const DEFAULT_WATCH_BACKOFF_FACTOR = 2

function waitWithAbort(delayMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || delayMs <= 0) {
    return Promise.resolve()
  }
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, delayMs)
    if (typeof timer === 'object' && 'unref' in timer && typeof timer.unref === 'function') {
      timer.unref()
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export function startTailscaleIpnHealthWatch(args: {
  fetchStatus: (options: { signal: AbortSignal }) => Promise<TailscaleStatusSnapshot>
  getStreamTarget: () => TailscaleLocalApiTarget | null
  httpTransport: TailscaleLocalApiHttpTransport
  isDisposed: () => boolean
  activeWatchControllers: Set<AbortController>
  onSnapshot: (snapshot: TailscaleStatusSnapshot) => void
  options?: WatchIpnHealthOptions
}): () => void {
  const pollIntervalMs = Math.max(
    10,
    args.options?.pollIntervalMs ?? DEFAULT_WATCH_POLL_INTERVAL_MS
  )
  const initialBackoffMs = Math.max(
    10,
    args.options?.initialBackoffMs ?? DEFAULT_WATCH_INITIAL_BACKOFF_MS
  )
  const maxBackoffMs = Math.max(
    initialBackoffMs,
    args.options?.maxBackoffMs ?? DEFAULT_WATCH_MAX_BACKOFF_MS
  )
  const backoffFactor = Math.max(1, args.options?.backoffFactor ?? DEFAULT_WATCH_BACKOFF_FACTOR)
  const preferIpnStream = args.options?.preferIpnStream ?? true
  const controller = new AbortController()
  const { signal } = controller
  args.activeWatchControllers.add(controller)

  const isActive = () => !signal.aborted && !args.isDisposed()
  const emitSnapshot = (snapshot: TailscaleStatusSnapshot): void => {
    if (isActive()) {
      args.onSnapshot(snapshot)
    }
  }

  void (async () => {
    let backoffMs = initialBackoffMs
    while (isActive()) {
      let snapshot: TailscaleStatusSnapshot
      try {
        snapshot = await args.fetchStatus({ signal })
      } catch {
        if (!isActive()) {
          break
        }
        await waitWithAbort(backoffMs, signal)
        backoffMs = Math.min(maxBackoffMs, Math.round(backoffMs * backoffFactor))
        continue
      }
      if (!isActive()) {
        break
      }
      emitSnapshot(snapshot)
      if (snapshot.state === 'connected') {
        backoffMs = initialBackoffMs
      }

      const streamTarget = args.getStreamTarget()
      if (
        preferIpnStream &&
        snapshot.source === 'localapi' &&
        streamTarget &&
        args.httpTransport.stream
      ) {
        let refreshInFlight = false
        let refreshPending = false
        const refreshFromEvent = (): void => {
          if (!isActive()) {
            return
          }
          if (refreshInFlight) {
            refreshPending = true
            return
          }
          refreshInFlight = true
          void args
            .fetchStatus({ signal })
            .then(emitSnapshot)
            .catch(() => {})
            .finally(() => {
              refreshInFlight = false
              if (refreshPending && isActive()) {
                refreshPending = false
                refreshFromEvent()
              }
            })
        }
        try {
          await args.httpTransport.stream(streamTarget, '/localapi/v0/watch-ipn-bus?mask=0', {
            signal,
            onLine: refreshFromEvent
          })
        } catch {
          // Stream closed or unsupported; fall back to backoff before reconnecting or polling.
        }
        if (!isActive()) {
          break
        }
        await waitWithAbort(backoffMs, signal)
        backoffMs = Math.min(maxBackoffMs, Math.round(backoffMs * backoffFactor))
        continue
      }

      await waitWithAbort(snapshot.state === 'connected' ? pollIntervalMs : backoffMs, signal)
      if (snapshot.state !== 'connected') {
        backoffMs = Math.min(maxBackoffMs, Math.round(backoffMs * backoffFactor))
      }
    }
  })()

  return () => {
    controller.abort()
    args.activeWatchControllers.delete(controller)
  }
}
