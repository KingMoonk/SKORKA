import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  clearWindowsPathExecutableCache,
  invalidateWindowsPathExecutableCache,
  resolveWindowsPathExecutable,
  resolveWindowsPathExecutableAsync,
  resolveWindowsPathExecutableIfPresent
} from './windows-path-executable'

afterEach(() => {
  clearWindowsPathExecutableCache()
})

describe('resolveWindowsPathExecutable', () => {
  it('resolves bare commands from absolute PATH entries, skips relative entries and .bat/.cmd shims', () => {
    const existing = new Set([
      '.\\git.com',
      'C:\\depot_tools\\git.bat',
      'C:\\Program Files\\Git\\cmd\\git.exe'
    ])
    const resolved = resolveWindowsPathExecutable(
      'git',
      {
        PATH: '.;relative\\bin;C:\\depot_tools;C:\\Program Files\\Git\\cmd',
        SystemRoot: 'C:\\Windows'
      },
      'win32',
      (p) => existing.has(p)
    )
    expect(resolved).toBe('C:\\Program Files\\Git\\cmd\\git.exe')
  })

  it('never returns a bare name on win32 when the binary is missing from PATH', () => {
    const resolved = resolveWindowsPathExecutable(
      'gh',
      { PATH: 'C:\\Program Files\\Git\\cmd', SystemRoot: 'C:\\Windows' },
      'win32',
      () => false
    )
    expect(resolved).toBe('C:\\Windows\\System32\\gh')
  })

  it('leaves non-win32 and already-qualified paths unchanged', () => {
    expect(resolveWindowsPathExecutable('git', { PATH: '/usr/bin' }, 'darwin', () => false)).toBe(
      'git'
    )
    expect(
      resolveWindowsPathExecutable('C:\\Tools\\git.exe', { PATH: '' }, 'win32', () => false)
    ).toBe('C:\\Tools\\git.exe')
  })

  it('resolves an explicit bare .cmd/.bat shim by its exact name instead of inventing a System32 path', () => {
    const existing = new Set(['.\\npm.cmd', 'C:\\nodejs\\npm.cmd', 'C:\\nodejs\\npm.cmd.exe'])
    const env = { PATH: '.;C:\\nodejs', SystemRoot: 'C:\\Windows' }
    expect(resolveWindowsPathExecutable('npm.cmd', env, 'win32', (p) => existing.has(p))).toBe(
      'C:\\nodejs\\npm.cmd'
    )
    expect(resolveWindowsPathExecutable('build.bat', env, 'win32', (p) => existing.has(p))).toBe(
      'C:\\Windows\\System32\\build.bat'
    )
  })

  it('caches negative lookups for a bounded TTL to avoid repeated PATH scans, then re-probes', () => {
    const existing = new Set<string>()
    const isFile = vi.fn((p: string) => existing.has(p))
    const env = { PATH: 'C:\\Tools;C:\\Program Files\\Git\\cmd', SystemRoot: 'C:\\Windows' }
    let now = 1_000

    expect(
      resolveWindowsPathExecutable('gh', env, 'win32', isFile, { cache: true, now: () => now })
    ).toBe('C:\\Windows\\System32\\gh')
    const firstProbeCalls = isFile.mock.calls.length
    expect(firstProbeCalls).toBeGreaterThan(0)

    // Within TTL, negative cache avoids re-probing PATH.
    now += 2_000
    expect(
      resolveWindowsPathExecutable('gh', env, 'win32', isFile, { cache: true, now: () => now })
    ).toBe('C:\\Windows\\System32\\gh')
    expect(isFile.mock.calls.length).toBe(firstProbeCalls)

    // After TTL expires, newly installed CLI is discovered.
    existing.add('C:\\Tools\\gh.exe')
    now += 4_000
    expect(
      resolveWindowsPathExecutable('gh', env, 'win32', isFile, { cache: true, now: () => now })
    ).toBe('C:\\Tools\\gh.exe')
  })

  it('trusts a positive cache hit until TTL, then re-probes PATH precedence', () => {
    const existing = new Set(['C:\\Second\\git.exe'])
    const isFile = vi.fn((p: string) => existing.has(p))
    const env = { PATH: 'C:\\First;C:\\Second', SystemRoot: 'C:\\Windows' }
    let now = 10_000
    const options = { cache: true, now: () => now }

    expect(resolveWindowsPathExecutable('git', env, 'win32', isFile, options)).toBe(
      'C:\\Second\\git.exe'
    )

    // A higher-priority binary appearing inside the TTL does not force a re-probe.
    existing.add('C:\\First\\git.exe')
    now += 30_000
    expect(resolveWindowsPathExecutable('git', env, 'win32', isFile, options)).toBe(
      'C:\\Second\\git.exe'
    )

    // Once the 60s TTL expires, the earlier PATH directory takes precedence.
    now += 30_000
    expect(resolveWindowsPathExecutable('git', env, 'win32', isFile, options)).toBe(
      'C:\\First\\git.exe'
    )
  })

  it('performs no isFile calls on a positive cache hit within TTL', () => {
    const existing = new Set(['C:\\Tools\\git.exe'])
    const isFile = vi.fn((p: string) => existing.has(p))
    const env = { PATH: 'C:\\Tools', SystemRoot: 'C:\\Windows' }
    let now = 1_000
    const options = { cache: true, now: () => now }

    expect(resolveWindowsPathExecutableIfPresent('git', env, 'win32', isFile, options)).toBe(
      'C:\\Tools\\git.exe'
    )
    const probed = isFile.mock.calls.length
    expect(probed).toBeGreaterThan(0)

    existing.delete('C:\\Tools\\git.exe')
    now += 59_000
    expect(resolveWindowsPathExecutableIfPresent('git', env, 'win32', isFile, options)).toBe(
      'C:\\Tools\\git.exe'
    )
    expect(isFile.mock.calls.length).toBe(probed)
  })

  it('invalidateWindowsPathExecutableCache clears the entry and forces a re-probe', () => {
    const existing = new Set(['C:\\Old\\git.exe'])
    const isFile = vi.fn((p: string) => existing.has(p))
    const ghIsFile = vi.fn(() => false)
    const env = { PATH: 'C:\\Old;C:\\New', SystemRoot: 'C:\\Windows' }
    let now = 5_000
    const options = { cache: true, now: () => now }

    expect(resolveWindowsPathExecutable('git', env, 'win32', isFile, options)).toBe(
      'C:\\Old\\git.exe'
    )
    expect(resolveWindowsPathExecutable('gh', env, 'win32', ghIsFile, options)).toBe(
      'C:\\Windows\\System32\\gh'
    )
    const gitProbed = isFile.mock.calls.length
    const ghProbed = ghIsFile.mock.calls.length

    now += 1_000
    expect(resolveWindowsPathExecutable('git', env, 'win32', isFile, options)).toBe(
      'C:\\Old\\git.exe'
    )
    expect(isFile.mock.calls.length).toBe(gitProbed)

    existing.delete('C:\\Old\\git.exe')
    existing.add('C:\\New\\git.exe')
    invalidateWindowsPathExecutableCache('git')
    expect(resolveWindowsPathExecutable('git', env, 'win32', isFile, options)).toBe(
      'C:\\New\\git.exe'
    )
    expect(isFile.mock.calls.length).toBeGreaterThan(gitProbed)

    // Invalidating git leaves an unrelated program's cache entry alone.
    expect(resolveWindowsPathExecutable('gh', env, 'win32', ghIsFile, options)).toBe(
      'C:\\Windows\\System32\\gh'
    )
    expect(ghIsFile.mock.calls.length).toBe(ghProbed)
  })

  it('coalesces concurrent async probes and resolves only after the probe settles', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const isFile = vi.fn(async (filePath: string) => {
      if (filePath === 'C:\\Tools\\git.com') {
        return false
      }
      if (filePath === 'C:\\Tools\\git.exe') {
        await gate
        return true
      }
      return false
    })
    const env = { PATH: 'C:\\Tools', SystemRoot: 'C:\\Windows' }
    const options = { cache: true, now: () => 1_000 }
    let settled = 0
    const pending = Array.from({ length: 20 }, () =>
      resolveWindowsPathExecutableAsync('git', env, 'win32', isFile, options).then((value) => {
        settled += 1
        return value
      })
    )

    await new Promise((resolve) => setImmediate(resolve))
    expect(settled).toBe(0)
    expect(
      isFile.mock.calls.filter(([filePath]) => filePath === 'C:\\Tools\\git.exe')
    ).toHaveLength(1)

    release()
    const results = await Promise.all(pending)
    expect(settled).toBe(20)
    expect(new Set(results)).toEqual(new Set(['C:\\Tools\\git.exe']))
    expect(
      isFile.mock.calls.filter(([filePath]) => filePath === 'C:\\Tools\\git.exe')
    ).toHaveLength(1)

    isFile.mockClear()
    await expect(
      resolveWindowsPathExecutableAsync('git', env, 'win32', isFile, options)
    ).resolves.toBe('C:\\Tools\\git.exe')
    expect(isFile).not.toHaveBeenCalled()
  })

  it('does not probe asynchronously on non-win32', async () => {
    const isFile = vi.fn(async () => true)
    await expect(
      resolveWindowsPathExecutableAsync('git', { PATH: '/usr/bin' }, 'darwin', isFile)
    ).resolves.toBe('git')
    expect(isFile).not.toHaveBeenCalled()
  })
})
