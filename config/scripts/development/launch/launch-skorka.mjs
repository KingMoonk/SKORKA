#!/usr/bin/env node
// Starts this fork from source beside an installed Orca: update, install if dependencies moved, run the dev launcher.
// Node built-ins only, so an upstream refactor of repo helpers cannot break the launch.
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'

const repoRoot = path.resolve(import.meta.dirname, '../../../..')
const INSTALL_INPUTS = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']
const installStampPath = path.join(repoRoot, 'node_modules', '.skorka-install-stamp')
const KNOWN_FLAGS = ['--no-update', '--dry-run', '--help']
const flags = process.argv.slice(2)
const dryRun = flags.includes('--dry-run')

function git(...args) {
  const result = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8' })
  return result.status === 0 ? result.stdout.trim() : null
}

// Why one string through the shell: pnpm is a .cmd shim on Windows, which Node only starts via a shell.
function pnpm(command, options = {}) {
  return spawnSync(`pnpm ${command}`, { cwd: repoRoot, shell: true, stdio: 'inherit', ...options })
}

function updateSkipReason(branch) {
  if (flags.includes('--no-update')) {
    return '--no-update was given'
  }
  if (branch === null) {
    return 'this folder is not a git checkout'
  }
  if (branch !== 'main') {
    return `this checkout is on ${branch}, not main`
  }
  return git('status', '--porcelain', '--untracked-files=no') === ''
    ? null
    : 'this checkout has uncommitted changes'
}

function installFingerprint() {
  const hash = createHash('sha256')
  for (const file of INSTALL_INPUTS) {
    const filePath = path.join(repoRoot, file)
    hash.update(existsSync(filePath) ? readFileSync(filePath) : '')
  }
  return hash.digest('hex')
}

function installIsCurrent(fingerprint) {
  try {
    return readFileSync(installStampPath, 'utf8').trim() === fingerprint
  } catch {
    return false
  }
}

function startApp(title) {
  return new Promise((resolve) => {
    let interrupted = false
    // The dev launcher shares this console and shuts the app down on Ctrl+C itself.
    process.on('SIGINT', () => {
      interrupted = true
    })
    const child = spawn('pnpm run dev', {
      cwd: repoRoot,
      shell: true,
      stdio: 'inherit',
      env: { ...process.env, ORCA_DEV_DOCK_TITLE: title }
    })
    child.once('error', () => resolve(1))
    child.once('exit', (code) => resolve(interrupted ? 0 : (code ?? 1)))
  })
}

async function main() {
  const unknown = flags.filter((flag) => !KNOWN_FLAGS.includes(flag))
  if (unknown.length > 0 || flags.includes('--help')) {
    console.log(
      `Usage: node ${path.relative(repoRoot, import.meta.filename)} [--no-update] [--dry-run]`
    )
    return unknown.length > 0 ? 1 : 0
  }
  console.log(`SKORKA launcher${dryRun ? ' (dry run: nothing is changed or started)' : ''}`)
  if (pnpm('--version', { stdio: 'ignore' }).status !== 0) {
    console.error('pnpm was not found. Install Node.js 24, then run: npm install -g pnpm')
    return 1
  }

  const branch = git('rev-parse', '--abbrev-ref', 'HEAD')
  const skipReason = updateSkipReason(branch)
  if (skipReason) {
    console.log(`Update: skipped, ${skipReason}.`)
  } else if (dryRun) {
    console.log('Update: would run "git pull --ff-only".')
  } else {
    console.log('Update: checking for a newer SKORKA...')
    const pull = spawnSync('git', ['pull', '--ff-only'], { cwd: repoRoot, stdio: 'inherit' })
    if (pull.status !== 0) {
      console.log('Update: could not update. Starting the copy already on this computer.')
    }
  }

  const fingerprint = installFingerprint()
  if (installIsCurrent(fingerprint)) {
    console.log('Install: dependencies are up to date.')
  } else if (dryRun) {
    console.log('Install: would run "pnpm install --frozen-lockfile" (several minutes).')
  } else {
    console.log('Install: installing dependencies. This takes several minutes.')
    if (pnpm('install --frozen-lockfile').status !== 0) {
      console.error('Install failed. The lines above say why.')
      return 1
    }
    writeFileSync(installStampPath, `${fingerprint}\n`)
  }

  const title = branch === null || branch === 'main' ? 'SKORKA' : `SKORKA: ${branch}`
  if (dryRun) {
    console.log(`Start: would run "pnpm run dev" with the window titled "${title}".`)
    return 0
  }
  console.log('Start: opening SKORKA. Keep this window open; closing it closes SKORKA.')
  const code = await startApp(title)
  if (code !== 0) {
    console.error('SKORKA stopped with an error. The lines above say why.')
  }
  return code
}

process.exitCode = await main()
