import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { createSkynetApp, SKYNET_MCP_TOOLS } from './skynet-core.mjs'

function memoryPort() {
  const store = new Map()
  const settings = {
    allowedPeerLogins: '',
    toolGateMode: 'prompt_on_external_turn',
    outboundMode: 'allowlist_auto'
  }
  return {
    storageGet: async (key) => (store.has(key) ? store.get(key) : null),
    storageSet: async (key, value) => {
      store.set(key, value)
    },
    settingsGet: async (key) => settings[key],
    hostCall: async (method) => {
      if (method === 'tailnet.status') {
        return { state: 'disabled', mode: 'offline', activePeers: 0, lastHealthyAtMs: null }
      }
      if (method === 'tailnet.peers') {
        return { peers: [] }
      }
      if (method === 'sessions.list') {
        return { sessions: [] }
      }
      if (method === 'peer.send') {
        return { sent: true, decision: 'allowed', attachmentCount: 0 }
      }
      if (method === 'ui.requestApproval') {
        return { approved: true }
      }
      if (method === 'media.stageFile' || method === 'media.getUrl') {
        return {
          path: 'memory',
          mediaUrl: 'orca-peer-media://attachment/00000000-0000-4000-8000-000000000000/note.txt',
          kind: 'file',
          mimeType: 'text/plain',
          byteLength: 0
        }
      }
      return { ok: true }
    },
    post: () => {},
    notify: async () => {},
    setBadge: async () => {}
  }
}

const bridgeApp = createSkynetApp(memoryPort())

export async function handleMcpMessage(message, app = bridgeApp) {
  if (!message || message.jsonrpc !== '2.0') {
    return { jsonrpc: '2.0', id: message?.id ?? null, error: { code: -32600, message: 'invalid request' } }
  }
  if (message.method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id: message.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'skynet', version: '1.0.0' }
      }
    }
  }
  if (message.method === 'notifications/initialized' || message.method === 'initialized') {
    return null
  }
  if (message.method === 'tools/list') {
    return { jsonrpc: '2.0', id: message.id, result: { tools: SKYNET_MCP_TOOLS } }
  }
  if (message.method === 'tools/call') {
    const params = message.params ?? {}
    const name = typeof params.name === 'string' ? params.name : ''
    const structured = await app.callTool(name, params.arguments ?? {})
    return {
      jsonrpc: '2.0',
      id: message.id,
      result: {
        content: [{ type: 'text', text: JSON.stringify(structured) }],
        structuredContent: structured,
        isError: structured?.ok === false
      }
    }
  }
  return { jsonrpc: '2.0', id: message.id ?? null, error: { code: -32601, message: 'method not found' } }
}

function writeFrame(payload) {
  const body = JSON.stringify(payload)
  process.stdout.write(`Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`)
}

export function startSkynetMcpStdio(app = bridgeApp) {
  const lines = createInterface({ input: process.stdin })
  let buffer = ''
  const take = async (raw) => {
    let message
    try {
      message = JSON.parse(raw)
    } catch {
      return
    }
    const response = await handleMcpMessage(message, app)
    if (response) {
      writeFrame(response)
    }
  }
  lines.on('line', (line) => {
    buffer = buffer ? `${buffer}\n${line}` : line
    if (!line.trim()) {
      const header = buffer
      buffer = ''
      const match = /Content-Length:\s*(\d+)/i.exec(header)
      if (!match) {
        return
      }
      const bytes = Number(match[1])
      const chunks = []
      let seen = 0
      const onData = (chunk) => {
        chunks.push(chunk)
        seen += chunk.length
        if (seen >= bytes) {
          process.stdin.pause()
          process.stdin.off('data', onData)
          const text = Buffer.concat(chunks).subarray(0, bytes).toString('utf8')
          void take(text)
          process.stdin.resume()
        }
      }
      process.stdin.on('data', onData)
      return
    }
    if (line.startsWith('{') && line.endsWith('}')) {
      const raw = buffer
      buffer = ''
      void take(raw)
    }
  })
}

function bridgeEntryPath() {
  const raw = process.argv[1] ?? ''
  if (!raw.startsWith('file:')) {
    return raw
  }
  try {
    return fileURLToPath(raw)
  } catch {
    return ''
  }
}

if (bridgeEntryPath().replaceAll('\\', '/').endsWith('/mcp-bridge.mjs')) {
  startSkynetMcpStdio()
}
