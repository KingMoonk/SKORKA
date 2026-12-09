import type { CDPSession, ElectronApplication, Page } from '@stablyai/playwright-test'
import type { Arm } from '../native-chat-4a-arm'

export type Mode = 'ci' | 'full'

export type Gate = {
  id: string
  pass: boolean
  actual: number | null
  limit: number
  compare: '<' | '=='
}

export type ScenarioResult = {
  id: string
  error?: string
  metrics: Record<string, number | null>
  gates: Gate[]
}

export type Harness = {
  arm: Arm
  app: ElectronApplication
  page: Page
  cdp: CDPSession
  userDataDir: string
  repoPath: string
  worktreeIds: [string, string]
  mode: Mode
  outDir: string
  baselineOnly: boolean
  log: (line: string) => void
}

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms)
  })

export function below(id: string, actual: number | null, limit: number): Gate {
  return {
    id,
    actual,
    limit,
    compare: '<',
    pass: actual !== null && Number.isFinite(actual) && actual < limit
  }
}

export function equal(id: string, actual: number | null, limit: number): Gate {
  return {
    id,
    actual,
    limit,
    compare: '==',
    pass: actual !== null && actual === limit
  }
}

export function scenarioError(id: string, error: unknown): ScenarioResult {
  return {
    id,
    error: error instanceof Error ? error.message : String(error),
    metrics: {},
    gates: [below(`${id}.completed`, null, 1)]
  }
}
