// Phase 2 headless CDP chat perf harness.
// ORCA_BACKGROUND_LAUNCH=1 ORCA_E2E_HEADLESS=1 pnpm exec tsx config/scripts/performance/native-chat/native-chat-p2-perf-harness.ts --mode ci --out <dir> [--baseline-only]
import path from 'node:path'
import { parseArgs } from 'node:util'
import {
  attachRepo,
  hostInfo,
  launchHidden,
  loadArm,
  providerSettingsCommand,
  stopHidden,
  writeProviderStub
} from './p2/launch'
import { installP2Probe } from './p2/probe-install'
import { writeReport, type Report } from './p2/report'
import { seedRepo } from './p2/repo'
import { runInputLatency, runStreamingFrames, runTtft } from './p2/scenarios'
import { runContention, runMemory } from './p2/scenarios-late'
import { runLongThread } from './p2/scenarios-thread'
import { copyTraceSlice, saveCpuProfile } from './p2/trace'
import { scenarioError, type Harness, type Mode, type ScenarioResult } from './p2/types'

const { values } = parseArgs({
  options: {
    mode: { type: 'string', default: 'ci' },
    out: { type: 'string' },
    'baseline-only': { type: 'boolean', default: false },
    profile: { type: 'boolean', default: false }
  }
})

function isMode(value: string): value is Mode {
  return value === 'ci' || value === 'full'
}

const log = (line: string): void => {
  console.error(`[p2 ${new Date().toISOString()}] ${line}`)
}

async function runGuarded(
  harness: Harness,
  id: string,
  fn: () => Promise<ScenarioResult>,
  enableProfiler: boolean
): Promise<ScenarioResult> {
  log(`start ${id}`)
  let profiling = false
  // V8's 100us sampling profiler adds GC/frame/memory observer overhead; enable only when --profile is requested.
  if (enableProfiler && !harness.baselineOnly) {
    try {
      await harness.cdp.send('Profiler.enable')
      await harness.cdp.send('Profiler.start')
      profiling = true
    } catch (error) {
      log(`profiler unavailable: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const fromEpochMs = Date.now()
  let result: ScenarioResult
  try {
    result = await fn()
  } catch (error) {
    result = scenarioError(id, error)
  }
  const failed = Boolean(result.error) || result.gates.some((gate) => !gate.pass)
  if (failed && !harness.baselineOnly) {
    const trace = path.join(harness.outDir, `${id}.trace.ndjson`)
    try {
      if (profiling) {
        await saveCpuProfile(harness.cdp, path.join(harness.outDir, `${id}.cpuprofile`))
      }
      await copyTraceSlice(harness.userDataDir, trace, fromEpochMs)
    } catch (error) {
      log(`artifact failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  } else if (profiling) {
    await harness.cdp.send('Profiler.stop').catch(() => undefined)
  }
  log(`${id} ${failed ? 'fail' : 'pass'}`)
  return result
}

async function main(): Promise<void> {
  const mode = values.mode
  if (!isMode(mode)) {
    throw new Error('--mode must be ci or full')
  }
  if (!values.out) {
    throw new Error('--out <dir> is required')
  }
  process.env.ORCA_BACKGROUND_LAUNCH = '1'
  process.env.ORCA_E2E_HEADLESS = '1'
  process.env.ORCA_EVENT_LOOP_DELAY_PROBE = '1'
  const outDir = path.resolve(values.out)
  const baselineOnly = values['baseline-only']
  const enableProfiler = values.profile
  const scratch = path.join(outDir, 'scratch')
  const userDataDir = path.join(outDir, 'profile')
  log('seeding repo')
  const repoPath = seedRepo()
  log(`repo ${repoPath}`)
  const stubDir = path.join(outDir, 'stub')
  const stubCommand = writeProviderStub(stubDir)
  const commandOverride = providerSettingsCommand(stubDir)
  const arm = await loadArm(scratch)
  log(`launch ${arm.sha}`)
  const launched = await launchHidden(arm, userDataDir, stubCommand)
  const scenarios: ScenarioResult[] = []
  try {
    try {
      const workspace = await attachRepo(launched.page, repoPath, stubCommand, commandOverride)
      await installP2Probe(launched.page)
      const harness: Harness = {
        arm,
        app: launched.app,
        page: launched.page,
        cdp: launched.cdp,
        userDataDir,
        repoPath,
        worktreeIds: workspace.worktreeIds,
        mode,
        outDir,
        baselineOnly,
        log
      }
      scenarios.push(await runGuarded(harness, 's2-ttft', () => runTtft(harness), enableProfiler))
      scenarios.push(
        await runGuarded(
          harness,
          's1-input-latency',
          () => runInputLatency(harness),
          enableProfiler
        )
      )
      scenarios.push(
        await runGuarded(
          harness,
          's3-streaming-frames',
          () => runStreamingFrames(harness),
          enableProfiler
        )
      )
      scenarios.push(
        await runGuarded(harness, 's5-memory', () => runMemory(harness), enableProfiler)
      )
      scenarios.push(
        await runGuarded(harness, 's4-long-thread', () => runLongThread(harness), enableProfiler)
      )
      scenarios.push(
        await runGuarded(harness, 's6-contention', () => runContention(harness), enableProfiler)
      )
    } catch (error) {
      scenarios.push(scenarioError('harness', error))
      log(error instanceof Error ? error.message : String(error))
    }
    const passed =
      scenarios.length > 0 &&
      scenarios.every((scenario) => !scenario.error && scenario.gates.every((gate) => gate.pass))
    const report: Report = {
      generatedAt: new Date().toISOString(),
      mode,
      baselineOnly,
      gitSha: arm.sha,
      host: { ...hostInfo(), idleRafP50: launched.idleRafP50 },
      passed,
      scenarios
    }
    const written = writeReport(outDir, report)
    log(`wrote ${written.markdownPath}`)
    if (!baselineOnly && !passed) {
      process.exitCode = 1
    }
  } finally {
    await stopHidden(launched)
  }
}

main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
