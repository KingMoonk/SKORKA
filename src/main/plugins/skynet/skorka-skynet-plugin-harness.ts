import { mkdtemp, rm } from 'node:fs/promises'
import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import type { Server as HttpServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { PluginJsonValue } from '../../../shared/plugins/workers/plugin-host-api-storage-schemas'
import {
  createPluginWorkerApiTables,
  createPluginWorkerOrcaApi,
  type PluginWorkerApiTables
} from '../../../shared/plugins/workers/plugin-worker-orca-api'
import { setStructuredAgentSessionHost } from '../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { PluginAuditLog } from '../logging/plugin-audit-log'
import { executePluginHostCall } from '../workers/host-api/plugin-host-methods'
import type { PluginHostServices } from '../workers/host-api/plugin-host-method-bindings'
import { setActiveTailscaleTransport } from '../../runtime/tailscale/active-tailscale-transport'
import activate from '../../../../resources/plugins/launch/stablyai.skorka-skynet/worker.mjs'

export const PLUGIN_KEY = 'stablyai.skorka-skynet'
export const PLUGIN_ROOT = fileURLToPath(
  new URL('../../../../resources/plugins/launch/stablyai.skorka-skynet/', import.meta.url)
)
export const LAUNCH_ROOT = fileURLToPath(
  new URL('../../../../resources/plugins/launch/', import.meta.url)
)
export const CHRIS = 'chris@tailnet'
export const BROTHER = 'brother@tailnet'
export const CHRIS_IP = '100.64.0.10'
export const BROTHER_IP = '100.64.0.20'
export const TOKEN = 'skynet-e2e-token'
export const CAPABILITIES = [
  'tailnet:read',
  'sessions:list',
  'sessions:deliver',
  'peer:send',
  'ui:approve',
  'media:own',
  'storage:own',
  'settings:own',
  'notifications:show',
  'agent:read',
  'workspace:read'
] as const

const tempDirs: string[] = []
const servers: HttpServer[] = []

export async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'orca-skynet-'))
  tempDirs.push(dir)
  return dir
}

export async function resetSkynetHarness() {
  setStructuredAgentSessionHost(null)
  setActiveTailscaleTransport(null)
  while (servers.length > 0) {
    const server = servers.pop()
    if (server) {
      server.closeAllConnections?.()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await rm(dir, { recursive: true, force: true })
    }
  }
}

export async function listen(server: HttpServer): Promise<number> {
  servers.push(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (address === null || typeof address === 'string') {
    throw new Error('skynet test server is not listening on a TCP port')
  }
  return address.port
}

export function memoryBackend(settings: Record<string, PluginJsonValue>) {
  const values = new Map<string, PluginJsonValue>()
  const notifications: { title: string; body?: string }[] = []
  const badges: string[] = []
  const services = {
    resolveActiveWorktreeContext: async () => null,
    listWorktreeTerminals: async () => [],
    listAgentStatuses: () => [],
    sendTerminalText: async () => ({ accepted: false }),
    dispatchPluginNotification: async (input: { title: string; body?: string }) => {
      notifications.push(input)
      return { delivered: true }
    },
    storage: {
      get: (_pluginId: string, key: string) => values.get(key),
      set: (_pluginId: string, key: string, value: PluginJsonValue) => {
        values.set(key, value)
        return { ok: true as const }
      },
      delete: (_pluginId: string, key: string) => {
        values.delete(key)
      },
      keys: () => [...values.keys()]
    },
    secrets: {
      get: () => ({ ok: true as const, value: null }),
      set: () => ({ ok: true as const }),
      delete: () => {},
      protection: () => 'unavailable' as const
    },
    settings: {
      getAll: () => ({ ...settings }),
      set: (_pluginId: string, key: string, value: PluginJsonValue) => {
        settings[key] = value
        return { ok: true as const }
      }
    },
    statusBar: {
      update: (_pluginId: string, _id: string, patch: { text?: string }) => {
        if (patch.text) {
          badges.push(patch.text)
        }
        return true
      }
    }
  }
  return { services, notifications, badges, values }
}

export async function bootWorker(options: {
  services: PluginHostServices
  audit: PluginAuditLog
}): Promise<PluginWorkerApiTables> {
  const tables = createPluginWorkerApiTables()
  const orca = createPluginWorkerOrcaApi({
    tables,
    hostCall: async (method, params) => {
      const outcome = await executePluginHostCall({
        pluginId: PLUGIN_KEY,
        method,
        params,
        surface: 'worker',
        grantedCapabilities: CAPABILITIES,
        services: options.services,
        audit: options.audit
      })
      if (!outcome.ok) {
        throw new Error(outcome.error)
      }
      return outcome.value
    },
    postToPanels: () => {},
    log: () => {},
    grantedCapabilities: CAPABILITIES
  })
  await activate(orca)
  return tables
}

export async function callPanel(tables: PluginWorkerApiTables, name: string, input: unknown) {
  const handler = tables.panelRequests.get(name)
  if (!handler) {
    throw new Error(`missing panel handler ${name}`)
  }
  return handler(input, {
    panel: { id: 'panel-1', surface: 'panel', contributionId: 'skynet-inbox' },
    signal: new AbortController().signal
  })
}

export const SendResult = lazyZodSchema(() =>
  z.object({
    sent: z.boolean().optional(),
    decision: z.string().optional(),
    attachmentCount: z.number().optional()
  })
)
export const InboxList = lazyZodSchema(() =>
  z.object({
    messages: z.array(
      z.object({
        fromLogin: z.string().optional(),
        kind: z.string().optional(),
        delivery: z.string().optional()
      })
    )
  })
)
export const TailnetRefresh = lazyZodSchema(() =>
  z.object({
    state: z.string(),
    self: z.object({ dnsName: z.string().optional() }).optional(),
    peers: z.array(
      z.object({
        userLogin: z.string().optional(),
        isSelfOwner: z.boolean().optional(),
        online: z.boolean().optional()
      })
    )
  })
)
export const DesignRequestResult = lazyZodSchema(() =>
  z.object({
    ok: z.boolean().optional(),
    thread: z.object({ id: z.string() }).optional()
  })
)
export const DesignRead = lazyZodSchema(() =>
  z.object({
    threads: z.array(
      z.object({
        id: z.string(),
        status: z.string(),
        decisionNote: z.string().optional(),
        media: z.array(z.object({ kind: z.string(), mediaUrl: z.string() })).optional()
      })
    )
  })
)
export const DesignDecide = lazyZodSchema(() => z.object({ ok: z.boolean().optional() }))
export const BundledPluginIndex = lazyZodSchema(() =>
  z.object({
    plugins: z.array(z.object({ pluginKey: z.string(), contentHash: z.string() }))
  })
)
export const McpTools = lazyZodSchema(() =>
  z.object({
    result: z.object({ tools: z.array(z.object({ name: z.string() })) })
  })
)
export const McpDesignThread = lazyZodSchema(() =>
  z.object({
    result: z.object({
      structuredContent: z.object({
        thread: z.object({ id: z.string(), status: z.string().optional() })
      })
    })
  })
)
export const McpDesignThreads = lazyZodSchema(() =>
  z.object({
    result: z.object({
      structuredContent: z.object({
        threads: z.array(z.object({ title: z.string().optional() }))
      })
    })
  })
)

export async function emitPeer(tables: PluginWorkerApiTables, payload: unknown) {
  const handlers = tables.events.get('peer.messageReceived')
  if (!handlers || handlers.size === 0) {
    throw new Error('worker is not subscribed to peer.messageReceived')
  }
  for (const handler of handlers) {
    await handler(payload)
  }
}
