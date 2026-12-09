import { describe, expect, it, vi } from 'vitest'
import {
  TAILSCALE_WINDOWS_NAMED_PIPE,
  TAILSCALE_WINDOWS_TCP_LOCALAPI,
  createTailscaleLocalApiClient,
  defaultTailscaleCliCandidates,
  defaultTailscaleLocalApiTargets,
  formatTailscaleWhoisAddr,
  mapTailscaleBackendState,
  type TailscaleLocalApiHttpTransport,
  type TailscaleLocalApiTarget,
  type TailscaleRawStatus
} from './tailscale-localapi-client'

const RUNNING_STATUS: TailscaleRawStatus = {
  Version: '1.78.0',
  BackendState: 'Running',
  MagicDNSSuffix: 'tail1234.ts.net',
  Self: {
    ID: 'nSelf1',
    HostName: 'devbox',
    DNSName: 'devbox.tail1234.ts.net.',
    UserID: 1001,
    TailscaleIPs: ['100.64.0.10', 'fd7a:115c:a1e0::10'],
    Online: true
  },
  User: {
    '1001': {
      ID: 1001,
      LoginName: 'alice@example.com',
      DisplayName: 'Alice'
    }
  }
}

function enoentError(): NodeJS.ErrnoException {
  return Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
}

describe('tailscale-localapi-client', () => {
  it('selects platform-appropriate LocalAPI targets and CLI candidates', () => {
    expect(defaultTailscaleLocalApiTargets('win32')).toEqual([
      { kind: 'socket', socketPath: TAILSCALE_WINDOWS_NAMED_PIPE },
      TAILSCALE_WINDOWS_TCP_LOCALAPI
    ])
    expect(defaultTailscaleLocalApiTargets('darwin')).toEqual([
      { kind: 'socket', socketPath: '/var/run/tailscale/tailscaled.sock' },
      { kind: 'socket', socketPath: '/run/tailscale/tailscaled.sock' },
      { kind: 'socket', socketPath: '/var/run/tailscaled.socket' }
    ])
    expect(defaultTailscaleLocalApiTargets('linux')).toEqual([
      { kind: 'socket', socketPath: '/var/run/tailscale/tailscaled.sock' },
      { kind: 'socket', socketPath: '/run/tailscale/tailscaled.sock' }
    ])

    expect(
      defaultTailscaleCliCandidates('win32', {
        ProgramFiles: 'C:\\Program Files',
        'ProgramFiles(x86)': 'C:\\Program Files (x86)'
      })
    ).toEqual([
      'tailscale.exe',
      'C:\\Program Files\\Tailscale\\tailscale.exe',
      'C:\\Program Files (x86)\\Tailscale\\tailscale.exe'
    ])
    expect(defaultTailscaleCliCandidates('darwin')).toContain(
      '/Applications/Tailscale.app/Contents/MacOS/Tailscale'
    )
    expect(defaultTailscaleCliCandidates('darwin')).toContain('/opt/homebrew/bin/tailscale')
  })

  it('maps Tailscale BackendState values to transport health states', () => {
    expect(mapTailscaleBackendState('Running')).toBe('connected')
    expect(mapTailscaleBackendState('NeedsLogin')).toBe('logged_out')
    expect(mapTailscaleBackendState('NeedsMachineAuth')).toBe('logged_out')
    expect(mapTailscaleBackendState('Stopped')).toBe('tailnet_down')
    expect(mapTailscaleBackendState('Starting')).toBe('tailnet_down')
    expect(mapTailscaleBackendState('NoState')).toBe('tailnet_down')
  })

  it('probes macOS Unix socket LocalAPI and parses Running status', async () => {
    const requested: { target: TailscaleLocalApiTarget; path: string }[] = []
    const httpTransport: TailscaleLocalApiHttpTransport = {
      async request(target, path) {
        requested.push({ target, path })
        if (
          target.kind === 'socket' &&
          target.socketPath === '/var/run/tailscale/tailscaled.sock'
        ) {
          throw enoentError()
        }
        return { statusCode: 200, body: JSON.stringify(RUNNING_STATUS) }
      }
    }

    const client = createTailscaleLocalApiClient({
      platform: 'darwin',
      httpTransport,
      cliRunner: vi.fn(),
      now: () => 1_700_000_000_000
    })

    const snapshot = await client.fetchStatus()
    expect(snapshot.state).toBe('connected')
    expect(snapshot.source).toBe('localapi')
    expect(snapshot.backendState).toBe('Running')
    expect(snapshot.raw?.Self?.DNSName).toBe('devbox.tail1234.ts.net.')
    expect(requested).toEqual([
      {
        target: { kind: 'socket', socketPath: '/var/run/tailscale/tailscaled.sock' },
        path: '/localapi/v0/status'
      },
      {
        target: { kind: 'socket', socketPath: '/run/tailscale/tailscaled.sock' },
        path: '/localapi/v0/status'
      }
    ])
  })

  it('falls back from Windows named pipe & TCP LocalAPI to tailscale.exe CLI JSON', async () => {
    const attemptedTargets: TailscaleLocalApiTarget[] = []
    const httpTransport: TailscaleLocalApiHttpTransport = {
      async request(target) {
        attemptedTargets.push(target)
        if (target.kind === 'socket') {
          throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
        }
        return { statusCode: 401, body: 'Unauthorized' }
      }
    }
    const cliRunner = vi.fn(async (executable: string, args: readonly string[]) => {
      if (executable === 'tailscale.exe') {
        throw enoentError()
      }
      expect(executable).toBe('C:\\Program Files\\Tailscale\\tailscale.exe')
      expect(args).toEqual(['status', '--json'])
      return { stdout: JSON.stringify(RUNNING_STATUS), stderr: '' }
    })

    const client = createTailscaleLocalApiClient({
      platform: 'win32',
      env: { ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)' },
      httpTransport,
      cliRunner,
      fileExists: (filePath) => filePath === 'C:\\Program Files\\Tailscale\\tailscale.exe',
      now: () => 42_000
    })

    const snapshot = await client.fetchStatus()
    expect(attemptedTargets).toEqual([
      { kind: 'socket', socketPath: TAILSCALE_WINDOWS_NAMED_PIPE },
      TAILSCALE_WINDOWS_TCP_LOCALAPI
    ])
    expect(snapshot.state).toBe('connected')
    expect(snapshot.source).toBe('cli')
    expect(cliRunner).toHaveBeenCalledTimes(2)
  })

  it('distinguishes tailnet_not_installed from tailnet_down and logged_out on CLI failure', async () => {
    const failingHttp: TailscaleLocalApiHttpTransport = {
      async request() {
        throw enoentError()
      }
    }

    const notInstalledClient = createTailscaleLocalApiClient({
      platform: 'linux',
      httpTransport: failingHttp,
      cliRunner: async () => {
        throw enoentError()
      },
      fileExists: () => false
    })
    expect((await notInstalledClient.fetchStatus()).state).toBe('tailnet_not_installed')

    const stoppedClient = createTailscaleLocalApiClient({
      platform: 'linux',
      httpTransport: failingHttp,
      cliRunner: async () => {
        throw Object.assign(new Error('exit 1'), {
          stdout: JSON.stringify({ BackendState: 'Stopped' }),
          stderr: 'Tailscale is stopped.'
        })
      },
      fileExists: () => true
    })
    const stopped = await stoppedClient.fetchStatus()
    expect(stopped.state).toBe('tailnet_down')
    expect(stopped.backendState).toBe('Stopped')

    const loggedOutClient = createTailscaleLocalApiClient({
      platform: 'linux',
      httpTransport: failingHttp,
      cliRunner: async () => {
        throw Object.assign(new Error('exit 1'), {
          stdout: JSON.stringify({ BackendState: 'NeedsLogin' }),
          stderr: 'Logged out.'
        })
      },
      fileExists: () => true
    })
    expect((await loggedOutClient.fetchStatus()).state).toBe('logged_out')
  })

  it('formats and validates whois addresses strictly to prevent SSRF or argument injection', async () => {
    expect(formatTailscaleWhoisAddr('100.64.0.10', 45123)).toBe('100.64.0.10:45123')
    expect(formatTailscaleWhoisAddr('::ffff:100.64.0.10', 45123)).toBe('100.64.0.10:45123')
    expect(formatTailscaleWhoisAddr('FD7A:115C:A1E0:0:0:0:0:10', 45123)).toBe(
      '[fd7a:115c:a1e0::10]:45123'
    )

    // Non-tailnet IPs, invalid ports, and injection attempts must all be rejected before I/O.
    expect(formatTailscaleWhoisAddr('192.168.1.5', 45123)).toBeNull()
    expect(formatTailscaleWhoisAddr('127.0.0.1', 45123)).toBeNull()
    expect(formatTailscaleWhoisAddr('100.64.0.10', 0)).toBeNull()
    expect(formatTailscaleWhoisAddr('100.64.0.10', 70000)).toBeNull()
    expect(formatTailscaleWhoisAddr('100.64.0.10&foo=bar', 443)).toBeNull()
    expect(formatTailscaleWhoisAddr('--help', 443)).toBeNull()

    const requestSpy = vi.fn(async (_target: TailscaleLocalApiTarget, path: string) => ({
      statusCode: 200,
      body: JSON.stringify({
        Node: { StableID: 'nPeer1', Name: 'phone.tail1234.ts.net.' },
        UserProfile: { ID: 1001, LoginName: 'alice@example.com' },
        pathEcho: path
      })
    }))
    const cliSpy = vi.fn()
    const client = createTailscaleLocalApiClient({
      platform: 'linux',
      httpTransport: { request: requestSpy },
      cliRunner: cliSpy
    })

    expect(await client.whois('192.168.1.5', 45123)).toBeNull()
    expect(await client.whois('--socket=/etc/passwd', 443)).toBeNull()
    expect(requestSpy).not.toHaveBeenCalled()
    expect(cliSpy).not.toHaveBeenCalled()

    const ipv6Whois = await client.whois('fd7a:115c:a1e0::10', 45123)
    expect(ipv6Whois?.Node?.StableID).toBe('nPeer1')
    expect(requestSpy).toHaveBeenCalledWith(
      expect.anything(),
      `/localapi/v0/whois?addr=${encodeURIComponent('[fd7a:115c:a1e0::10]:45123')}`,
      expect.anything()
    )
  })

  it('watches IPN bus stream events and aborts cleanly on dispose', async () => {
    let statusCalls = 0
    let streamAborted = false
    const snapshots: string[] = []

    const httpTransport: TailscaleLocalApiHttpTransport = {
      async request() {
        statusCalls += 1
        return {
          statusCode: 200,
          body: JSON.stringify({
            ...RUNNING_STATUS,
            BackendState: statusCalls === 1 ? 'Running' : 'Stopped'
          })
        }
      },
      stream(_target, _path, { signal, onLine }) {
        return new Promise((resolve) => {
          setTimeout(() => {
            if (!signal.aborted) {
              onLine('{"State":3}')
            }
          }, 5)
          signal.addEventListener(
            'abort',
            () => {
              streamAborted = true
              resolve()
            },
            { once: true }
          )
        })
      }
    }

    const client = createTailscaleLocalApiClient({
      platform: 'linux',
      httpTransport,
      cliRunner: vi.fn()
    })

    const unsubscribe = client.watchIpnHealth(
      (snapshot) => {
        snapshots.push(snapshot.state)
      },
      { initialBackoffMs: 20, maxBackoffMs: 50, pollIntervalMs: 50 }
    )

    await vi.waitFor(() => {
      expect(snapshots).toEqual(['connected', 'tailnet_down'])
    })

    unsubscribe()
    client.dispose()
    expect(streamAborted).toBe(true)
  })
})
