import { lstatSync, statSync } from 'node:fs'
import { lstat, stat } from 'node:fs/promises'
import { win32 } from 'node:path'
import { windowsSystem32Binary } from './windows-system-binary'

// Match libuv uv__search_path: only native .com/.exe binaries (never .bat/.cmd, which Node rejects without a shell).
const LIBUV_WINDOWS_EXTENSIONS = ['.com', '.exe'] as const
// cmd.exe runs these and also searches cwd first, so an explicit bare shim name resolves by its exact name.
const CMD_SHIM_EXTENSIONS = ['.cmd', '.bat'] as const
const CACHE_LIMIT = 256
// A minute, so a warm git.exe path is not re-stat'd on the Windows main thread; ENOENT drops it.
const POSITIVE_CACHE_TTL_MS = 60_000
const NEGATIVE_CACHE_TTL_MS = 5_000

type CacheEntry = {
  resolved: string | null
  expiresAt: number
}

type FileProbe = (filePath: string) => boolean
type AsyncFileProbe = (filePath: string) => Promise<boolean> | boolean

const executableCache = new Map<string, CacheEntry>()
const inflightProbes = new Map<string, Promise<string | null>>()

export function clearWindowsPathExecutableCache(): void {
  invalidateWindowsPathExecutableCache()
}

/** Drop cached PATH hits so the next resolve re-probes. Omit program to clear every entry. */
export function invalidateWindowsPathExecutableCache(program?: string): void {
  if (program === undefined) {
    executableCache.clear()
    inflightProbes.clear()
    return
  }
  const prefix = `${program}\0`
  for (const key of executableCache.keys()) {
    if (key.startsWith(prefix)) {
      executableCache.delete(key)
    }
  }
  for (const key of inflightProbes.keys()) {
    if (key.startsWith(prefix)) {
      inflightProbes.delete(key)
    }
  }
}

function pruneExecutableCache(now: number): void {
  for (const [key, entry] of executableCache) {
    if (now >= entry.expiresAt) {
      executableCache.delete(key)
    }
  }
  if (executableCache.size >= CACHE_LIMIT) {
    executableCache.clear()
  }
}

function firstEnvKey(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const lower = name.toLowerCase()
  return Object.keys(env).find((key) => key.toLowerCase() === lower && env[key] !== undefined)
}

function errorCode(error: unknown): unknown {
  return error instanceof Error && 'code' in error ? error.code : undefined
}

function defaultIsFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile()
  } catch (error) {
    if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') {
      return false
    }
    // Store app aliases (WindowsApps\python.exe, winget.exe) are reparse points libuv launches but stat cannot follow.
    try {
      return !lstatSync(filePath).isDirectory()
    } catch {
      return false
    }
  }
}

async function defaultIsFileAsync(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile()
  } catch (error) {
    if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') {
      return false
    }
    // Same reparse-point fallback as the sync probe: stat cannot follow WindowsApps aliases.
    try {
      return !(await lstat(filePath)).isDirectory()
    } catch {
      return false
    }
  }
}

export function isBareWindowsExecutable(program: string): boolean {
  return (
    program.length > 0 &&
    !program.includes('/') &&
    !program.includes('\\') &&
    !program.includes(':') &&
    !program.includes('\0')
  )
}

function candidateNames(program: string): string[] {
  const lower = program.toLowerCase()
  if ([...LIBUV_WINDOWS_EXTENSIONS, ...CMD_SHIM_EXTENSIONS].some((ext) => lower.endsWith(ext))) {
    return [program]
  }
  return LIBUV_WINDOWS_EXTENSIONS.map((ext) => `${program}${ext}`)
}

function* windowsPathCandidates(
  program: string,
  pathValue: string,
  env: NodeJS.ProcessEnv
): Generator<string> {
  const names = candidateNames(program)
  for (const rawEntry of pathValue.split(';')) {
    const trimmed = rawEntry.trim().replace(/^"(.*)"$/, '$1')
    // Skip empty and relative PATH entries (e.g. '.') so cwd is never searched.
    if (!trimmed || !win32.isAbsolute(trimmed)) {
      continue
    }
    for (const name of names) {
      yield win32.join(trimmed, name)
    }
  }
  for (const name of names) {
    yield windowsSystem32Binary(name, env)
  }
}

function probeWindowsPath(
  program: string,
  pathValue: string,
  env: NodeJS.ProcessEnv,
  isFile: FileProbe
): string | null {
  for (const candidate of windowsPathCandidates(program, pathValue, env)) {
    if (isFile(candidate)) {
      return candidate
    }
  }
  return null
}

async function probeWindowsPathAsync(
  program: string,
  pathValue: string,
  env: NodeJS.ProcessEnv,
  isFile: AsyncFileProbe
): Promise<string | null> {
  for (const candidate of windowsPathCandidates(program, pathValue, env)) {
    if (await isFile(candidate)) {
      return candidate
    }
  }
  return null
}

type ProbeInputs = {
  pathValue: string
  now: number
  cacheKey: string
}

function windowsProbeInputs(
  program: string,
  env: NodeJS.ProcessEnv,
  useCache: boolean,
  nowFn?: () => number
): ProbeInputs {
  const pathKey = firstEnvKey(env, 'PATH')
  const fallbackPathKey = pathKey ? undefined : firstEnvKey(process.env, 'PATH')
  const pathValue =
    (pathKey ? env[pathKey] : fallbackPathKey ? process.env[fallbackPathKey] : undefined) ?? ''
  const systemRootKey = firstEnvKey(env, 'SystemRoot') ?? firstEnvKey(env, 'windir')
  const systemRootValue = (systemRootKey ? env[systemRootKey] : undefined) ?? ''
  const now = useCache ? (nowFn ? nowFn() : Date.now()) : 0
  const cacheKey = useCache ? `${program}\0${pathValue}\0${systemRootValue}` : ''
  return { pathValue, now, cacheKey }
}

function freshCachedResolution(cacheKey: string, now: number): string | null | undefined {
  const cached = executableCache.get(cacheKey)
  if (cached === undefined) {
    return undefined
  }
  if (now < cached.expiresAt) {
    return cached.resolved
  }
  executableCache.delete(cacheKey)
  return undefined
}

function storeCachedResolution(cacheKey: string, resolved: string | null, now: number): void {
  if (executableCache.size >= CACHE_LIMIT) {
    pruneExecutableCache(now)
  }
  executableCache.set(cacheKey, {
    resolved,
    expiresAt: now + (resolved !== null ? POSITIVE_CACHE_TTL_MS : NEGATIVE_CACHE_TTL_MS)
  })
}

function startCoalescedProbe(
  program: string,
  pathValue: string,
  env: NodeJS.ProcessEnv,
  isFile: AsyncFileProbe,
  cacheKey: string,
  now: number,
  useCache: boolean
): Promise<string | null> {
  // One in-flight probe per key so concurrent git spawns do not each walk PATH.
  const probe = probeWindowsPathAsync(program, pathValue, env, isFile).then(
    (resolved) => {
      if (useCache && inflightProbes.get(cacheKey) === probe) {
        storeCachedResolution(cacheKey, resolved, now)
        inflightProbes.delete(cacheKey)
      }
      return resolved
    },
    (error: unknown) => {
      if (inflightProbes.get(cacheKey) === probe) {
        inflightProbes.delete(cacheKey)
      }
      throw error
    }
  )
  if (useCache) {
    inflightProbes.set(cacheKey, probe)
  }
  return probe
}

/**
 * Resolve a bare Windows executable strictly from absolute PATH entries and System32.
 * Returns null when absent (on win32 for bare names) so callers can fall back to shims or sentinels.
 */
export function resolveWindowsPathExecutableIfPresent(
  program: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  isFile: FileProbe = defaultIsFile,
  options?: { now?: () => number; cache?: boolean }
): string | null {
  if (platform !== 'win32' || !isBareWindowsExecutable(program)) {
    return program
  }
  const useCache = options?.cache ?? isFile === defaultIsFile
  const inputs = windowsProbeInputs(program, env, useCache, options?.now)
  if (useCache) {
    const cached = freshCachedResolution(inputs.cacheKey, inputs.now)
    // Trust a fresh hit: statSync on every cache hit stalled the Windows main thread.
    if (cached !== undefined) {
      return cached
    }
  }

  const resolved = probeWindowsPath(program, inputs.pathValue, env, isFile)
  // Bound both positive and negative entries: avoids repeated sync PATH scans while still picking up
  // newly installed or higher-priority earlier-PATH binaries within the TTL.
  if (useCache) {
    storeCachedResolution(inputs.cacheKey, resolved, inputs.now)
  }
  return resolved
}

/**
 * Resolve a bare Windows executable strictly from absolute PATH entries and System32.
 * Never returns a bare name on win32: libuv searches cwd before PATH for bare names,
 * which would execute a repository-planted git.exe / git.com.
 */
export function resolveWindowsPathExecutable(
  program: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  isFile: FileProbe = defaultIsFile,
  options?: { now?: () => number; cache?: boolean }
): string {
  const resolved = resolveWindowsPathExecutableIfPresent(program, env, platform, isFile, options)
  // Absent from PATH/System32: return a non-bare path so libuv fails with ENOENT instead of searching cwd.
  return resolved ?? windowsSystem32Binary(program, env)
}

/**
 * Async PATH probe. Shares the sync cache and coalesces concurrent lookups for the same key.
 * Non-Windows platforms return the program unchanged, with no filesystem access.
 */
export async function resolveWindowsPathExecutableIfPresentAsync(
  program: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  isFile: AsyncFileProbe = defaultIsFileAsync,
  options?: { now?: () => number; cache?: boolean }
): Promise<string | null> {
  if (platform !== 'win32' || !isBareWindowsExecutable(program)) {
    return program
  }
  const useCache = options?.cache ?? isFile === defaultIsFileAsync
  const inputs = windowsProbeInputs(program, env, useCache, options?.now)
  if (useCache) {
    const cached = freshCachedResolution(inputs.cacheKey, inputs.now)
    if (cached !== undefined) {
      return cached
    }
    const pending = inflightProbes.get(inputs.cacheKey)
    if (pending) {
      return pending
    }
  }
  return startCoalescedProbe(
    program,
    inputs.pathValue,
    env,
    isFile,
    inputs.cacheKey,
    inputs.now,
    useCache
  )
}

/** Async sibling of resolveWindowsPathExecutable. Same non-bare ENOENT sentinel on a miss. */
export async function resolveWindowsPathExecutableAsync(
  program: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  isFile: AsyncFileProbe = defaultIsFileAsync,
  options?: { now?: () => number; cache?: boolean }
): Promise<string> {
  const resolved = await resolveWindowsPathExecutableIfPresentAsync(
    program,
    env,
    platform,
    isFile,
    options
  )
  return resolved ?? windowsSystem32Binary(program, env)
}
