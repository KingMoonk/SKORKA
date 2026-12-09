// The shared e2e seeder points git hooks at /dev/null. On Windows that path is not a device, so fall back to NUL.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createSeededTestRepo } from '../../../../../tests/e2e/workspaces/repository-fixtures/seeded-test-repo'

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'pipe' })
}

function seedLocally(): string {
  const repo = realpathSync(mkdtempSync(path.join(tmpdir(), 'orca-p2-repo-')))
  git(repo, ['init'])
  git(repo, ['symbolic-ref', 'HEAD', 'refs/heads/main'])
  git(repo, ['config', 'user.email', 'e2e@test.local'])
  git(repo, ['config', 'user.name', 'E2E Test'])
  writeFileSync(path.join(repo, 'README.md'), '# Orca P2 perf repo\n')
  writeFileSync(
    path.join(repo, 'package.json'),
    `${JSON.stringify({ name: 'orca-p2', version: '0.0.0', private: true })}\n`
  )
  writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n')
  mkdirSync(path.join(repo, 'src'), { recursive: true })
  writeFileSync(path.join(repo, 'src', 'index.ts'), 'export const hello = "world"\n')
  git(repo, ['add', '-A'])
  const hooks = process.platform === 'win32' ? 'NUL' : '/dev/null'
  git(repo, ['-c', `core.hooksPath=${hooks}`, '-c', 'commit.gpgsign=false', 'commit', '-m', 'seed'])
  const worktree = path.join(path.dirname(repo), `orca-p2-worktree-${path.basename(repo)}`)
  git(repo, ['worktree', 'add', worktree, '-b', 'e2e-secondary'])
  return repo
}

export function seedRepo(): string {
  try {
    return createSeededTestRepo({ publishPath: false })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`[p2] shared repo seed failed (${message}); seeding locally`)
    return seedLocally()
  }
}
