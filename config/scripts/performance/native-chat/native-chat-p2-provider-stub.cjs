// Claude stream-json stand-in for the Phase 2 perf harness. The wrapper passes the launch log path first.
// Prompts carry one [[p2 {...}]] directive (no ']' inside the JSON). Timing lives here so the host sees a realistic cadence.
const { randomUUID } = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { performance } = require('node:perf_hooks')

const DIRECTIVE = /\[\[p2 (\{[^\]]*\})\]\]/
const [launchLog, ...args] = process.argv.slice(2)
const ttftEmitLog = path.join(path.dirname(launchLog), 'ttft-emits.jsonl')

fs.appendFileSync(launchLog, `${JSON.stringify({ pid: process.pid, args })}\n`)

if (args.includes('--version') || args.includes('-v')) {
  process.stdout.write('2.1.280 (Claude Code)\n')
  process.exit(0)
}

function argValue(name) {
  const joined = args.find((arg) => arg.startsWith(`${name}=`))
  if (joined) {
    return joined.slice(name.length + 1)
  }
  const index = args.indexOf(name)
  return index === -1 ? undefined : args[index + 1]
}

const sessionId = argValue('--session-id') ?? argValue('--resume') ?? randomUUID()
const claudeHome = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')
const transcriptPath = path.join(
  claudeHome,
  'projects',
  process.cwd().replace(/[^a-zA-Z0-9]/g, '-'),
  `${sessionId}.jsonl`
)
fs.mkdirSync(path.dirname(transcriptPath), { recursive: true })

let parentUuid = null
if (fs.existsSync(transcriptPath)) {
  const lines = fs.readFileSync(transcriptPath, 'utf8').trim().split('\n').filter(Boolean)
  const last = lines
    .map((line) => JSON.parse(line))
    .findLast((row) => (row.type === 'user' || row.type === 'assistant') && !row.isSidechain)
  parentUuid = last?.uuid ?? null
}

function remember(frame) {
  const sidechain = Boolean(frame.parent_tool_use_id)
  const row = {
    parentUuid,
    isSidechain: sidechain,
    type: frame.type,
    message: frame.message,
    uuid: frame.uuid,
    timestamp: new Date().toISOString(),
    sessionId,
    cwd: process.cwd()
  }
  fs.appendFileSync(transcriptPath, `${JSON.stringify(row)}\n`)
  if (!sidechain) {
    parentUuid = frame.uuid
  }
}

let backlog = Promise.resolve()
function write(frame) {
  const line = `${JSON.stringify(frame)}\n`
  backlog = backlog.then(
    () =>
      new Promise((resolve) => {
        if (process.stdout.write(line)) {
          resolve()
          return
        }
        process.stdout.once('drain', resolve)
      })
  )
  return backlog
}

function framed(type, message, extra = {}) {
  const frame = {
    type,
    uuid: randomUUID(),
    session_id: sessionId,
    parent_tool_use_id: null,
    message,
    ...extra
  }
  remember(frame)
  return write(frame)
}

const assistant = (content, extra) =>
  framed('assistant', { id: randomUUID(), role: 'assistant', model: 'default', content }, extra)

const streamEvent = (event) =>
  write({
    type: 'stream_event',
    event,
    session_id: sessionId,
    parent_tool_use_id: null,
    uuid: randomUUID()
  })

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function parseDirective(text) {
  const match = DIRECTIVE.exec(typeof text === 'string' ? text : '')
  if (!match) {
    return null
  }
  try {
    return JSON.parse(match[1])
  } catch {
    return null
  }
}

function proseBlock(bytes, seed) {
  const words = ['journal', 'stream', 'outline', 'queue', 'render', 'commit', 'reader', 'writer']
  let state = 0
  for (const char of String(seed)) {
    state = (Math.imul(state, 31) + char.charCodeAt(0)) | 0
  }
  const next = () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
  }
  const parts = []
  let length = 0
  for (let block = 0; length < bytes; block += 1) {
    const picked = Array.from({ length: 12 }, () => words[Math.floor(next() * words.length)])
    const shape = block % 4
    const text =
      shape === 0
        ? `## Section ${block}\n\n${picked.join(' ')}.\n\n`
        : shape === 1
          ? `${picked.map((word) => `- **${word}** item`).join('\n')}\n\n`
          : shape === 2
            ? `inline \`${picked[0]}\` and a [file](src/index.ts) stay in the prose.\n\n`
            : `${picked.join(' ')}.\n\n`
    parts.push(text)
    length += text.length
  }
  return parts.join('').slice(0, bytes)
}

function fenceSource(bytes) {
  const parts = []
  let length = 0
  for (let index = 0; length < bytes; index += 1) {
    const line = `export const token_${index} = ${index}\n`
    parts.push(line)
    length += line.length
  }
  return parts.join('').slice(0, bytes)
}

function diffSource(lines) {
  const parts = []
  for (let index = 1; index <= lines; index += 1) {
    parts.push(`export const line_${index} = ${index}\n`)
  }
  return parts.join('')
}

const MERMAID = '```mermaid\nflowchart TD\n  A[Start] --> B[Stream]\n  B --> C[Paint]\n```\n'

async function toolRun(index, output, id) {
  const toolId = id ?? `toolu_p2_${index}_${randomUUID().slice(0, 8)}`
  await assistant([
    {
      type: 'tool_use',
      id: toolId,
      name: 'Bash',
      input: { command: `git status --short # ${index}` }
    }
  ])
  await framed('user', {
    role: 'user',
    content: [{ tool_use_id: toolId, type: 'tool_result', content: output, is_error: false }]
  })
}

async function writeFileTool(filePath, lines) {
  const toolId = `toolu_p2_write_${randomUUID().slice(0, 8)}`
  await assistant([
    {
      type: 'tool_use',
      id: toolId,
      name: 'Write',
      input: { file_path: filePath, content: diffSource(lines) }
    }
  ])
  await framed('user', {
    role: 'user',
    content: [
      {
        tool_use_id: toolId,
        type: 'tool_result',
        content: `Wrote ${lines} lines to ${filePath}`,
        is_error: false
      }
    ]
  })
}

async function streamParts(signal, parts, ttftTag = null) {
  const messageId = randomUUID()
  const kept = []
  await streamEvent({
    type: 'message_start',
    message: {
      id: messageId,
      type: 'message',
      role: 'assistant',
      model: 'default',
      content: []
    }
  })
  await streamEvent({
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'text', text: '' }
  })
  let ttftEmitEpochMs = null
  for (const part of parts) {
    const size = part.chunk
    for (let offset = 0; offset < part.text.length && !signal.aborted; offset += size) {
      const slice = part.text.slice(offset, offset + size)
      kept.push(slice)
      if (ttftTag && ttftEmitEpochMs === null) {
        ttftEmitEpochMs = performance.timeOrigin + performance.now()
      }
      await streamEvent({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: slice }
      })
      if (part.intervalMs > 0) {
        await sleep(part.intervalMs)
      }
    }
  }
  if (signal.aborted) {
    return
  }
  const text = kept.join('')
  await framed('assistant', {
    id: messageId,
    role: 'assistant',
    model: 'default',
    content: [{ type: 'text', text }]
  })
  await streamEvent({ type: 'content_block_stop', index: 0 })
  await streamEvent({ type: 'message_stop' })
  if (ttftTag && ttftEmitEpochMs !== null) {
    fs.appendFileSync(
      ttftEmitLog,
      `${JSON.stringify({ tag: ttftTag, emitEpochMs: ttftEmitEpochMs })}\n`
    )
  }
}

async function historyTurn(op, signal) {
  const tag = String(op.tag ?? 'hist')
  const tools = Number(op.tools ?? 0)
  const diffLines = Number(op.diffLines ?? 0)
  const diffPath = String(op.diffPath ?? `p2-diff-${tag}.ts`)
  for (let index = 0; index < tools && !signal.aborted; index += 1) {
    await (index === 0 && diffLines > 0
      ? writeFileTool(diffPath, diffLines)
      : toolRun(index, `p2-tool ${tag} ${index}\n`, `toolu_p2_${tag}_${index}`))
  }
  if (tools === 0 && diffLines > 0 && !signal.aborted) {
    await writeFileTool(diffPath, diffLines)
  }
  const mermaid = op.mermaid ? `\n${MERMAID}` : ''
  await assistant([
    {
      type: 'text',
      text: `P2-HIST-${tag}\n\n## Turn ${tag}\n\n${proseBlock(480, tag)}\n\n\`\`\`ts\nexport const turn_${tag.replace(/\W/g, '_')} = true\n\`\`\`\n${mermaid}P2-END-${tag}\n`
    }
  ])
}

async function runOp(op, signal) {
  const tag = String(op.tag ?? 'turn')
  if (op.op === 'ttft') {
    await streamParts(signal, [{ text: `${tag} ready\n`, chunk: 64, intervalMs: 0 }], tag)
    return
  }
  if (op.op === 'stream-realistic') {
    const fenceBytes = Number(op.fenceBytes ?? 131072)
    await streamParts(signal, [
      { text: `P2-STREAM-${tag}\n\n${proseBlock(10_000, tag)}`, chunk: 24, intervalMs: 25 },
      { text: `\n\n\`\`\`ts\n${fenceSource(fenceBytes)}`, chunk: 80, intervalMs: 16 },
      {
        text: `\n\`\`\`\n\n${MERMAID}\nP2-END-${tag}\n`,
        chunk: 80,
        intervalMs: 16
      }
    ])
    return
  }
  if (op.op === 'stream-1mb-soak') {
    const bytes = Number(op.bytes ?? 1_048_576)
    const mixed = `${proseBlock(Math.floor(bytes / 5), tag)}\n\`\`\`ts\n${fenceSource(bytes - Math.floor(bytes / 5))}`
    await streamParts(signal, [
      {
        text: `P2-SOAK-${tag}\n${mixed.slice(0, bytes)}\nP2-END-${tag}\n`,
        chunk: 1024,
        intervalMs: 15
      }
    ])
    return
  }
  if (op.op === 'background-chatter') {
    await toolRun(0, '## main...origin/main\n', `toolu_p2_bg_${tag}_status`)
    await toolRun(1, 'diff --git a/src/index.ts b/src/index.ts\n', `toolu_p2_bg_${tag}_diff`)
    await streamParts(signal, [
      {
        text: `P2-BG-${tag}\n${proseBlock(Number(op.bytes ?? 65536), tag)}\nP2-END-${tag}\n`,
        chunk: 128,
        intervalMs: 50
      }
    ])
    return
  }
  if (op.op === 'history-turn') {
    await historyTurn(op, signal)
    return
  }
  await assistant([{ type: 'text', text: `P2-END-${tag}\nStub reply.\n` }])
}

let current = null
const pending = []

async function startTurn(frame) {
  const controller = new AbortController()
  current = controller
  const echo = {
    ...frame,
    uuid: frame.uuid ?? randomUUID(),
    session_id: sessionId,
    isReplay: true
  }
  remember({ type: 'user', uuid: echo.uuid, message: frame.message })
  await write(echo)
  const content = frame.message?.content ?? frame.message
  const prompt = Array.isArray(content)
    ? content.map((block) => block?.text ?? '').join('\n')
    : String(content ?? '')
  const op = parseDirective(prompt) ?? { op: 'reply', tag: 'plain' }
  await runOp(op, controller.signal)
  if (controller.signal.aborted) {
    return
  }
  await write({
    type: 'result',
    subtype: 'success',
    uuid: randomUUID(),
    session_id: sessionId,
    is_error: false,
    terminal_reason: 'completed',
    result: 'done'
  })
  current = null
  const next = pending.shift()
  if (next) {
    void startTurn(next)
  }
}

function interruptTurn() {
  if (!current) {
    return
  }
  current.abort()
  current = null
  void write({
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    session_id: sessionId,
    parent_tool_use_id: null
  })
  const next = pending.shift()
  if (next) {
    void startTurn(next)
  }
}

const initializeResponse = {
  commands: [],
  models: [{ value: 'default', displayName: 'Default', description: '' }],
  account: {},
  output_style: 'default',
  available_output_styles: ['default']
}

let buffer = ''
let initSent = false
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += String(chunk)
  let index = buffer.indexOf('\n')
  while (index !== -1) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    let frame = null
    if (line) {
      try {
        frame = JSON.parse(line)
      } catch {
        frame = null
      }
    }
    if (frame?.type === 'user') {
      if (current) {
        pending.push(frame)
      } else {
        void startTurn(frame)
      }
    } else if (frame?.type === 'control_request') {
      const subtype = frame.request?.subtype
      if (subtype === 'interrupt') {
        interruptTurn()
      }
      void write({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: frame.request_id,
          response: subtype === 'initialize' ? initializeResponse : {}
        }
      })
      if (subtype === 'initialize' && !initSent) {
        initSent = true
        void write({
          type: 'system',
          subtype: 'init',
          session_id: sessionId,
          uuid: randomUUID(),
          model: 'default',
          cwd: process.cwd(),
          tools: [],
          mcp_servers: [],
          permissionMode: args.includes('--dangerously-skip-permissions')
            ? 'bypassPermissions'
            : 'default',
          slash_commands: [],
          apiKeySource: 'none',
          output_style: 'default'
        })
      }
    }
    index = buffer.indexOf('\n')
  }
})
process.stdin.on('end', () => process.exit(0))
