import { access } from 'node:fs/promises'
import {
  normalizeTailnetIp,
  type TailnetHealthState
} from '../../../shared/remote-runtime/transport'
import { startTailscaleIpnHealthWatch } from './tailscale-ipn-watcher'
import {
  createNodeLocalApiHttpTransport,
  createNodeTailscaleCliRunner,
  defaultTailscaleCliCandidates,
  defaultTailscaleLocalApiTargets,
  type TailscaleLocalApiHttpResponse,
  type TailscaleLocalApiTarget
} from './tailscale-localapi-transport'
import type {
  TailscaleLocalApiClient,
  TailscaleLocalApiClientOptions,
  TailscaleRawStatus,
  TailscaleStatusSnapshot,
  TailscaleWhoisResult
} from './tailscale-localapi-types'

export * from './tailscale-localapi-transport'
export type * from './tailscale-localapi-types'

const DEFAULT_REQUEST_TIMEOUT_MS = 4_000
const DEFAULT_CLI_TIMEOUT_MS = 5_000

export function formatTailscaleWhoisAddr(remoteAddress: string, remotePort: number): string | null {
  if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) {
    return null
  }
  const normalizedIp = normalizeTailnetIp(remoteAddress)
  if (!normalizedIp) {
    return null
  }
  return normalizedIp.includes(':')
    ? `[${normalizedIp}]:${remotePort}`
    : `${normalizedIp}:${remotePort}`
}

export function mapTailscaleBackendState(backendState: string | undefined): TailnetHealthState {
  if (backendState === 'Running') {
    return 'connected'
  }
  if (backendState === 'NeedsLogin' || backendState === 'NeedsMachineAuth') {
    return 'logged_out'
  }
  return 'tailnet_down'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isExecutableMissingError(error: unknown): boolean {
  return isRecord(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR')
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath)
    return true
  } catch {
    return false
  }
}

function isAbsoluteCandidate(candidate: string): boolean {
  return candidate.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(candidate)
}

function extractCliOutput(error: unknown): { stdout: string; stderr: string; message: string } {
  if (!isRecord(error)) {
    return { stdout: '', stderr: '', message: String(error) }
  }
  return {
    stdout: typeof error.stdout === 'string' ? error.stdout : '',
    stderr: typeof error.stderr === 'string' ? error.stderr : '',
    message: typeof error.message === 'string' ? error.message : ''
  }
}

function isTailscalePayload<T extends TailscaleRawStatus | TailscaleWhoisResult>(
  value: unknown
): value is T {
  return isRecord(value)
}

function tryParseJson<T>(text: string, guard: (value: unknown) => value is T): T | null {
  try {
    const parsed: unknown = JSON.parse(text)
    return guard(parsed) ? parsed : null
  } catch {
    return null
  }
}

function classifyCliStatusError(stderr: string, message: string): TailnetHealthState {
  const combined = `${stderr}\n${message}`.toLowerCase()
  return combined.includes('logged out') || combined.includes('needslogin')
    ? 'logged_out'
    : 'tailnet_down'
}

export function createTailscaleLocalApiClient(
  options: TailscaleLocalApiClientOptions = {}
): TailscaleLocalApiClient {
  const platform = options.platform ?? process.platform
  const targets = defaultTailscaleLocalApiTargets(platform, {
    socketPaths: options.socketPaths,
    tcpTarget: options.tcpTarget
  })
  const cliCandidates = options.cliCandidates
    ? [...options.cliCandidates]
    : defaultTailscaleCliCandidates(platform, options.env)
  const httpTransport = options.httpTransport ?? createNodeLocalApiHttpTransport()
  const cliRunner = options.cliRunner ?? createNodeTailscaleCliRunner()
  const fileExists = options.fileExists ?? pathExists
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  const cliTimeoutMs = options.cliTimeoutMs ?? DEFAULT_CLI_TIMEOUT_MS
  const now = options.now ?? Date.now

  let preferredTarget: TailscaleLocalApiTarget | null = null
  let disposed = false
  const activeWatchControllers = new Set<AbortController>()

  async function requestLocalApi(
    path: string,
    signal?: AbortSignal
  ): Promise<{ target: TailscaleLocalApiTarget; response: TailscaleLocalApiHttpResponse } | null> {
    const ordered = preferredTarget
      ? [preferredTarget, ...targets.filter((target) => target !== preferredTarget)]
      : targets
    for (const target of ordered) {
      if (signal?.aborted || disposed) {
        return null
      }
      try {
        const response = await httpTransport.request(target, path, {
          signal,
          timeoutMs: requestTimeoutMs
        })
        if (response.statusCode === 401 || response.statusCode === 403) {
          if (preferredTarget === target) {
            preferredTarget = null
          }
          continue
        }
        preferredTarget = target
        return { target, response }
      } catch {
        if (preferredTarget === target) {
          preferredTarget = null
        }
      }
    }
    return null
  }

  async function runTailscaleCli(
    args: readonly string[],
    signal?: AbortSignal
  ): Promise<
    | { ok: true; stdout: string; stderr: string }
    | { ok: false; installed: boolean; stdout: string; stderr: string; detail: string }
  > {
    for (const candidate of cliCandidates) {
      if (signal?.aborted || disposed) {
        return { ok: false, installed: false, stdout: '', stderr: '', detail: 'aborted' }
      }
      if (isAbsoluteCandidate(candidate) && !(await fileExists(candidate))) {
        continue
      }
      try {
        const result = await cliRunner(candidate, args, { signal, timeoutMs: cliTimeoutMs })
        return { ok: true, stdout: result.stdout, stderr: result.stderr }
      } catch (error) {
        if (isExecutableMissingError(error)) {
          continue
        }
        const out = extractCliOutput(error)
        return {
          ok: false,
          installed: true,
          stdout: out.stdout,
          stderr: out.stderr,
          detail: out.stderr.trim() || out.message || 'Tailscale CLI failed'
        }
      }
    }
    return {
      ok: false,
      installed: false,
      stdout: '',
      stderr: '',
      detail: 'Tailscale is not installed or not found in PATH'
    }
  }

  function snapshotFromRawStatus(
    raw: TailscaleRawStatus,
    source: 'localapi' | 'cli'
  ): TailscaleStatusSnapshot {
    const backendState = raw.BackendState ?? 'NoState'
    const detail =
      Array.isArray(raw.Health) && raw.Health.length > 0 ? raw.Health.join('; ') : undefined
    return {
      state: mapTailscaleBackendState(backendState),
      backendState,
      source,
      raw,
      ...(detail ? { detail } : {}),
      observedAtMs: now()
    }
  }

  async function fetchStatus(callOptions?: {
    signal?: AbortSignal
  }): Promise<TailscaleStatusSnapshot> {
    const localResult = await requestLocalApi('/localapi/v0/status', callOptions?.signal)
    if (
      localResult &&
      localResult.response.statusCode >= 200 &&
      localResult.response.statusCode < 300
    ) {
      const parsed = tryParseJson(localResult.response.body, isTailscalePayload<TailscaleRawStatus>)
      if (parsed) {
        return snapshotFromRawStatus(parsed, 'localapi')
      }
    }
    const cliResult = await runTailscaleCli(['status', '--json'], callOptions?.signal)
    if (cliResult.ok) {
      const parsed = tryParseJson(cliResult.stdout, isTailscalePayload<TailscaleRawStatus>)
      return parsed
        ? snapshotFromRawStatus(parsed, 'cli')
        : {
            state: 'tailnet_down',
            backendState: 'NoState',
            source: 'cli',
            raw: null,
            detail: 'Failed to parse JSON from tailscale status --json',
            observedAtMs: now()
          }
    }
    // Tailscale CLI often exits non-zero when Stopped/LoggedOut while still emitting status JSON.
    const parsedErrorStatus = tryParseJson(cliResult.stdout, isTailscalePayload<TailscaleRawStatus>)
    if (parsedErrorStatus) {
      return snapshotFromRawStatus(parsedErrorStatus, 'cli')
    }
    if (!cliResult.installed) {
      return {
        state: 'tailnet_not_installed',
        backendState: 'NotInstalled',
        source: 'none',
        raw: null,
        detail: cliResult.detail,
        observedAtMs: now()
      }
    }
    const state = classifyCliStatusError(cliResult.stderr, cliResult.detail)
    return {
      state,
      backendState: state === 'logged_out' ? 'NeedsLogin' : 'Stopped',
      source: 'none',
      raw: null,
      detail: cliResult.detail,
      observedAtMs: now()
    }
  }

  async function whois(
    remoteAddress: string,
    remotePort: number,
    callOptions?: { signal?: AbortSignal }
  ): Promise<TailscaleWhoisResult | null> {
    const addr = formatTailscaleWhoisAddr(remoteAddress, remotePort)
    if (!addr) {
      return null
    }
    const localResult = await requestLocalApi(
      `/localapi/v0/whois?addr=${encodeURIComponent(addr)}`,
      callOptions?.signal
    )
    if (localResult) {
      if (localResult.response.statusCode === 404) {
        return null
      }
      if (localResult.response.statusCode >= 200 && localResult.response.statusCode < 300) {
        return tryParseJson(localResult.response.body, isTailscalePayload<TailscaleWhoisResult>)
      }
    }
    const cliResult = await runTailscaleCli(['whois', '--json', addr], callOptions?.signal)
    return cliResult.ok
      ? tryParseJson(cliResult.stdout, isTailscalePayload<TailscaleWhoisResult>)
      : null
  }

  return {
    fetchStatus,
    whois,
    watchIpnHealth: (onSnapshot, watchOptions) =>
      startTailscaleIpnHealthWatch({
        fetchStatus,
        getStreamTarget: () => preferredTarget,
        httpTransport,
        isDisposed: () => disposed,
        activeWatchControllers,
        onSnapshot,
        options: watchOptions
      }),
    dispose: () => {
      disposed = true
      for (const controller of activeWatchControllers) {
        controller.abort()
      }
      activeWatchControllers.clear()
    }
  }
}
