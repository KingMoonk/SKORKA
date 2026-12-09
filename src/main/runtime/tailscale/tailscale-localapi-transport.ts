import { runProcess } from '@orca/process-host'
import { request as httpRequest, type RequestOptions } from 'node:http'
import { win32 as win32Path } from 'node:path'

const LOCALAPI_HOST_HEADER = 'local-tailscaled.sock'
const DEFAULT_REQUEST_TIMEOUT_MS = 4_000
const DEFAULT_CLI_TIMEOUT_MS = 5_000
const MAX_LOCALAPI_RESPONSE_BYTES = 4 * 1024 * 1024
const MAX_IPN_LINE_BYTES = 1024 * 1024

export const TAILSCALE_WINDOWS_NAMED_PIPE =
  '\\\\.\\pipe\\ProtectedPrefix\\Administrators\\Tailscale\\tailscaled'
export const TAILSCALE_WINDOWS_TCP_LOCALAPI = {
  kind: 'tcp' as const,
  host: '127.0.0.1',
  port: 41112
}
export const TAILSCALE_POSIX_SOCKET_PATHS = [
  '/var/run/tailscale/tailscaled.sock',
  '/run/tailscale/tailscaled.sock'
] as const
export const TAILSCALE_DARWIN_SOCKET_PATHS = [
  '/var/run/tailscale/tailscaled.sock',
  '/run/tailscale/tailscaled.sock',
  '/var/run/tailscaled.socket'
] as const

export type TailscaleLocalApiTarget =
  | { kind: 'socket'; socketPath: string }
  | { kind: 'tcp'; host: string; port: number }

export type TailscaleLocalApiHttpResponse = {
  statusCode: number
  body: string
}

export type TailscaleLocalApiHttpTransport = {
  request(
    target: TailscaleLocalApiTarget,
    path: string,
    options?: { signal?: AbortSignal; timeoutMs?: number }
  ): Promise<TailscaleLocalApiHttpResponse>
  stream?(
    target: TailscaleLocalApiTarget,
    path: string,
    options: { signal: AbortSignal; onLine: (line: string) => void }
  ): Promise<void>
}

export type TailscaleCliRunner = (
  executable: string,
  args: readonly string[],
  options?: { signal?: AbortSignal; timeoutMs?: number }
) => Promise<{ stdout: string; stderr: string }>

export function defaultTailscaleLocalApiTargets(
  platform: NodeJS.Platform = process.platform,
  options?: {
    socketPaths?: readonly string[]
    tcpTarget?: { host: string; port: number } | null
  }
): TailscaleLocalApiTarget[] {
  const targets: TailscaleLocalApiTarget[] = []
  if (options?.socketPaths) {
    for (const socketPath of options.socketPaths) {
      if (socketPath.trim().length > 0) {
        targets.push({ kind: 'socket', socketPath })
      }
    }
  } else if (platform === 'win32') {
    targets.push({ kind: 'socket', socketPath: TAILSCALE_WINDOWS_NAMED_PIPE })
  } else if (platform === 'darwin') {
    for (const socketPath of TAILSCALE_DARWIN_SOCKET_PATHS) {
      targets.push({ kind: 'socket', socketPath })
    }
  } else {
    for (const socketPath of TAILSCALE_POSIX_SOCKET_PATHS) {
      targets.push({ kind: 'socket', socketPath })
    }
  }

  if (options?.tcpTarget !== undefined) {
    if (options.tcpTarget !== null) {
      targets.push({ kind: 'tcp', host: options.tcpTarget.host, port: options.tcpTarget.port })
    }
  } else if (platform === 'win32') {
    targets.push(TAILSCALE_WINDOWS_TCP_LOCALAPI)
  }

  return targets
}

export function defaultTailscaleCliCandidates(
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env
): string[] {
  if (platform === 'win32') {
    const programFiles = env.ProgramFiles || 'C:\\Program Files'
    const programFilesX86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
    return dedupeStrings([
      'tailscale.exe',
      win32Path.join(programFiles, 'Tailscale', 'tailscale.exe'),
      win32Path.join(programFilesX86, 'Tailscale', 'tailscale.exe')
    ])
  }
  if (platform === 'darwin') {
    return [
      '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
      '/opt/homebrew/bin/tailscale',
      '/usr/local/bin/tailscale',
      'tailscale'
    ]
  }
  return ['tailscale', '/usr/bin/tailscale', '/usr/local/bin/tailscale']
}

function dedupeStrings(items: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of items) {
    const key = item.toLowerCase()
    if (item.length > 0 && !seen.has(key)) {
      seen.add(key)
      result.push(item)
    }
  }
  return result
}

function buildLocalApiRequestOptions(
  target: TailscaleLocalApiTarget,
  path: string,
  signal?: AbortSignal
): RequestOptions {
  const headers: Record<string, string> = { Host: LOCALAPI_HOST_HEADER }
  if (target.kind === 'tcp') {
    headers['Sec-Tailscale'] = 'localapi'
  }
  return target.kind === 'socket'
    ? { socketPath: target.socketPath, path, method: 'GET', headers, signal }
    : { host: target.host, port: target.port, path, method: 'GET', headers, signal }
}

export function createNodeLocalApiHttpTransport(): TailscaleLocalApiHttpTransport {
  return {
    request(target, path, options) {
      return new Promise((resolve, reject) => {
        const timeoutMs = options?.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
        const req = httpRequest(
          buildLocalApiRequestOptions(target, path, options?.signal),
          (res) => {
            const chunks: Buffer[] = []
            let receivedBytes = 0
            let settled = false
            const finish = (err?: Error) => {
              if (settled) {
                return
              }
              settled = true
              if (err) {
                res.destroy()
                reject(err)
              } else {
                resolve({
                  statusCode: res.statusCode ?? 0,
                  body: Buffer.concat(chunks).toString('utf8')
                })
              }
            }
            res.on('data', (chunk: Buffer | string) => {
              const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
              receivedBytes += buf.byteLength
              if (receivedBytes > MAX_LOCALAPI_RESPONSE_BYTES) {
                finish(new Error('Tailscale LocalAPI response exceeded maximum size'))
                return
              }
              chunks.push(buf)
            })
            res.on('end', () => finish())
            res.on('error', (error) =>
              finish(error instanceof Error ? error : new Error(String(error)))
            )
          }
        )
        req.setTimeout(timeoutMs, () => {
          req.destroy(new Error(`Tailscale LocalAPI request timed out after ${timeoutMs}ms`))
        })
        req.on('error', (error) => reject(error))
        req.end()
      })
    },
    stream(target, path, options) {
      return new Promise((resolve, reject) => {
        if (options.signal.aborted) {
          resolve()
          return
        }
        const req = httpRequest(
          buildLocalApiRequestOptions(target, path, options.signal),
          (res) => {
            const statusCode = res.statusCode ?? 0
            if (statusCode < 200 || statusCode >= 300) {
              res.resume()
              reject(new Error(`Tailscale IPN bus stream returned HTTP ${statusCode}`))
              return
            }
            res.setEncoding('utf8')
            let buffer = ''
            res.on('data', (chunk: string) => {
              buffer += chunk
              if (buffer.length > MAX_IPN_LINE_BYTES) {
                res.destroy(new Error('Tailscale IPN bus event line exceeded size limit'))
                return
              }
              let newlineIndex = buffer.indexOf('\n')
              while (newlineIndex !== -1) {
                const line = buffer.slice(0, newlineIndex).trim()
                buffer = buffer.slice(newlineIndex + 1)
                if (line.length > 0) {
                  options.onLine(line)
                }
                newlineIndex = buffer.indexOf('\n')
              }
            })
            res.on('end', () => {
              const trailing = buffer.trim()
              if (trailing.length > 0) {
                options.onLine(trailing)
              }
              resolve()
            })
            res.on('error', (error) => (options.signal.aborted ? resolve() : reject(error)))
          }
        )
        req.on('error', (error) => (options.signal.aborted ? resolve() : reject(error)))
        req.end()
      })
    }
  }
}

export function createNodeTailscaleCliRunner(): TailscaleCliRunner {
  return async (executable, args, options) => {
    const timeoutMs = options?.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS
    // runProcess invokes the Tailscale binary directly, with no shell interpolation.
    const result = await runProcess({
      program: executable,
      args: [...args],
      timeoutMs,
      maxOutputBytes: MAX_LOCALAPI_RESPONSE_BYTES,
      signal: options?.signal
    })
    if (result.code === 0 && !result.timedOut && result.signal === null) {
      return { stdout: result.stdout, stderr: result.stderr }
    }
    const message = result.timedOut
      ? `Tailscale CLI timed out after ${timeoutMs}ms`
      : result.stderr.trim() || `Tailscale CLI exited with code ${result.code ?? 'null'}`
    throw Object.assign(new Error(message), { stdout: result.stdout, stderr: result.stderr })
  }
}
