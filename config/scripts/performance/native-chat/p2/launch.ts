// Hidden Electron launch and a provider command the host can spawn on Windows and POSIX.
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  _electron as electron,
  type CDPSession,
  type ElectronApplication,
  type Page
} from '@stablyai/playwright-test'
import {
  assertElectronResolvedIsolatedHome,
  createElectronHomeIsolation
} from '../../../../../tests/e2e/desktop/electron-fixtures/electron-home-isolation'
import { getOrcaElectronLaunchArgs } from '../../../../../tests/e2e/desktop/electron-fixtures/electron-launch-args'
import { retryTransientMainEvaluate } from '../../../../../tests/e2e/desktop/electron-fixtures/electron-main-evaluate-retry'
import { closeElectronAppForE2E } from '../../../../../tests/e2e/desktop/electron-fixtures/electron-process-shutdown'
import { getE2ECompletedOnboardingProfile } from '../../../../../tests/e2e/desktop/electron-fixtures/e2e-completed-onboarding-profile'
import { structuredAgentCommandPlan } from '../../../../../src/shared/agent-launch/startup/tui-agent-launch-command-override'
import {
  bundleFromCheckout,
  prepareWorkspace,
  type Arm,
  type ArmProtocol
} from '../native-chat-4a-arm'
import type { ArmProvenance } from '../native-chat-4a-arm-provenance'
import { installVisibilityProbe } from '../native-chat-4a-probes'
import { ensureSixtyHertz, installIpcReceiptTap, stopBeginFramePump } from './frames'

const REPO_ROOT = path.resolve(import.meta.dirname, '../../../../..')
const MUTATION_SOURCE =
  'src/shared/agent-session/lifecycle/operations/structured-agent-session-mutation.ts'
const SEND_SOURCE = 'src/shared/agent-session/requests/structured-agent-session-send-mutation.ts'

const CHROMIUM_FLAGS = [
  '--disable-renderer-backgrounding',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--enable-precise-memory-info',
  '--force-device-scale-factor=1'
]

export type Launched = {
  arm: Arm
  app: ElectronApplication
  page: Page
  cdp: CDPSession
  userDataDir: string
  stubCommand: string
  idleRafP50: number
}

function quoteCmd(value: string): string {
  return `"${value.replaceAll('"', '""')}"`
}

function quoteSh(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

/** `.cmd` on Windows, `#!/bin/sh` elsewhere. The absolute node path is baked in so PATH cannot pick a real Claude. */
export function writeProviderStub(dir: string): string {
  mkdirSync(dir, { recursive: true })
  const stub = path.join(import.meta.dirname, '..', 'native-chat-p2-provider-stub.cjs')
  const launchLog = path.join(dir, 'launches.jsonl')
  if (process.platform === 'win32') {
    const command = path.join(dir, 'claude.cmd')
    writeFileSync(
      command,
      `@echo off\r\n${quoteCmd(process.execPath)} ${quoteCmd(stub)} ${quoteCmd(launchLog)} %*\r\n`
    )
    return command
  }
  const command = path.join(dir, 'claude')
  writeFileSync(
    command,
    `#!/bin/sh\nexec ${quoteSh(process.execPath)} ${quoteSh(stub)} ${quoteSh(launchLog)} "$@"\n`
  )
  chmodSync(command, 0o755)
  return command
}

/** Settings accept a program plus arguments, and reject a shell call operator such as `& "claude.cmd"`. */
export function providerSettingsCommand(dir: string): string {
  const stub = path.join(import.meta.dirname, '..', 'native-chat-p2-provider-stub.cjs')
  const launchLog = path.join(dir, 'launches.jsonl')
  const quote = process.platform === 'win32' ? quoteCmd : quoteSh
  const command = [process.execPath, stub, launchLog].map(quote).join(' ')
  if (!structuredAgentCommandPlan(command, process.platform)) {
    throw new Error(`provider command is not a program the host can spawn: ${command}`)
  }
  return command
}

function git(root: string, ...args: string[]): string {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim()
}

export async function loadArm(scratch: string): Promise<Arm> {
  const electronPath: unknown = createRequire(path.join(REPO_ROOT, 'package.json'))('electron')
  if (typeof electronPath !== 'string') {
    throw new Error('the electron package names no executable')
  }
  const sha = git(REPO_ROOT, 'rev-parse', 'HEAD')
  const protocol: ArmProtocol = await bundleFromCheckout(
    REPO_ROOT,
    path.join(scratch, 'p2-protocol.cjs'),
    [
      ['*', MUTATION_SOURCE],
      [
        '{ structuredAgentSessionMessageSendMutation, agentSessionSendBodyFingerprint }',
        SEND_SOURCE
      ]
    ]
  )
  const provenance: ArmProvenance = {
    expectedSha: sha,
    sha,
    headCommittedAt: git(REPO_ROOT, 'log', '-1', '--format=%cI'),
    productSources: 'unpatched',
    builtCommit: sha,
    stampFiles: '',
    mainBundleSha256: '',
    artifactBuiltAt: '',
    newestSourceFile: '',
    newestSourceModifiedAt: ''
  }
  return { name: 'p2', root: REPO_ROOT, sha, provenance, electronPath, protocol }
}

function inheritedPath(env: NodeJS.ProcessEnv): string {
  return env.PATH ?? env.Path ?? ''
}

export async function launchHidden(
  arm: Arm,
  userDataDir: string,
  stubCommand: string
): Promise<Launched> {
  mkdirSync(userDataDir, { recursive: true })
  const profile = path.join(userDataDir, 'orca-data.json')
  if (!existsSync(profile)) {
    writeFileSync(profile, `${JSON.stringify(getE2ECompletedOnboardingProfile(), null, 2)}\n`)
  }
  const { ELECTRON_RUN_AS_NODE: unused, ...inherited } = process.env
  void unused
  const isolation = createElectronHomeIsolation({
    inheritedEnv: inherited,
    launchEnv: {
      PATH: [path.dirname(stubCommand), inheritedPath(inherited)]
        .filter(Boolean)
        .join(path.delimiter)
    },
    extraEnv: {},
    userDataDir
  })
  const app = await electron.launch({
    executablePath: arm.electronPath,
    args: [
      ...CHROMIUM_FLAGS,
      ...getOrcaElectronLaunchArgs(path.join(arm.root, 'out', 'main', 'index.js'), false)
    ],
    env: {
      ...isolation.env,
      NODE_ENV: 'development',
      ORCA_E2E_HEADLESS: '1',
      ORCA_BACKGROUND_LAUNCH: '1',
      ORCA_EVENT_LOOP_DELAY_PROBE: '1'
    }
  })
  try {
    assertElectronResolvedIsolatedHome(
      await retryTransientMainEvaluate(() =>
        app.evaluate(({ app: electronApp }) => electronApp.getPath('home'))
      ),
      isolation
    )
    const page = await app.firstWindow({ timeout: 120_000 })
    const nameShim = 'globalThis.__name ??= (fn) => fn'
    await page.addInitScript(nameShim)
    await page.evaluate(nameShim)
    await app.evaluate(({ BrowserWindow }) => {
      for (const window of BrowserWindow.getAllWindows()) {
        window.webContents.setBackgroundThrottling(false)
        window.webContents.setFrameRate(60)
        if (!window.isDestroyed()) {
          window.setSize(1440, 900)
        }
      }
    })
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false
    })
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => undefined)
    await installIpcReceiptTap(app, cdp)
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await page
      .waitForFunction(() => Boolean(window.__store), null, { timeout: 90_000 })
      .catch(() => {
        throw new Error(
          'no window.__store. Rebuild with VITE_EXPOSE_STORE=true and electron-vite --mode e2e (pnpm run build:electron-vite -- --mode e2e).'
        )
      })
    await page.waitForFunction(
      () => window.__store?.getState().workspaceSessionReady === true,
      null,
      { timeout: 600_000, polling: 16 }
    )
    await installVisibilityProbe(page)
    const idleRafP50 = await ensureSixtyHertz(page, cdp, (line) => {
      console.error(`[p2 ${new Date().toISOString()}] ${line}`)
    })
    return { arm, app, page, cdp, userDataDir, stubCommand, idleRafP50 }
  } catch (error) {
    await closeElectronAppForE2E(app, { cleanupDaemonsForUserDataDir: userDataDir })
    throw error
  }
}

export async function stopHidden(launch: Launched): Promise<void> {
  stopBeginFramePump()
  await cdpStopScreencast(launch)
  await closeElectronAppForE2E(launch.app, { cleanupDaemonsForUserDataDir: launch.userDataDir })
}

async function cdpStopScreencast(launch: Launched): Promise<void> {
  await launch.cdp.send('Page.stopScreencast').catch(() => undefined)
}

export async function attachRepo(
  page: Page,
  repoPath: string,
  stubCommand: string,
  commandOverride: string
): Promise<{ repoId: string; worktreeIds: [string, string] }> {
  const workspace = await prepareWorkspace(page, repoPath, stubCommand)
  await page.evaluate(async (command) => {
    const store = window.__store
    if (!store) {
      throw new Error('no window.__store')
    }
    await store.getState().updateSettings({ agentCmdOverrides: { claude: command } })
  }, commandOverride)
  return workspace
}

export function hostInfo(): Record<string, string | number> {
  const cpus = os.cpus()
  return {
    platform: process.platform,
    release: os.release(),
    cpuCount: cpus.length,
    cpuModel: cpus[0]?.model.trim() ?? 'unknown',
    totalMemMb: Math.round(os.totalmem() / (1024 * 1024))
  }
}
