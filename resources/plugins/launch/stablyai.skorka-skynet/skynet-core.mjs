/** Skynet inbox, design reviews, and tailnet sends. The worker and the MCP bridge share this module. */

const INBOX_KEY = 'inbox'
const DESIGN_KEY = 'designs'
const OUTBOUND_LIMIT = 30
const OUTBOUND_WINDOW_MS = 60_000
const MAX_THREADS = 80
const MAX_MESSAGES = 200
const DESIGN_KINDS = new Set(['design_request', 'design_update', 'design_decide'])
const DESIGN_STATUS = new Set(['pending', 'approved', 'changes_requested', 'rejected'])

export const SKYNET_MCP_TOOLS = [
  {
    name: 'skynet_tailnet_refresh',
    description: 'Read tailnet status and discovered peers.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'skynet_sessions_list',
    description: 'List active structured agent sessions on this machine.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'skynet_inbox_list',
    description: 'List tailnet inbox messages.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'skynet_inbox_mark_read',
    description: 'Mark inbox messages read.',
    inputSchema: {
      type: 'object',
      properties: { ids: { type: 'array', items: { type: 'string' } } }
    }
  },
  {
    name: 'skynet_message_send',
    description: 'Send text and staged files to a tailnet peer or one of their agent sessions.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } } }
  },
  {
    name: 'skynet_design_request',
    description: 'Open a gameplay or design review and send it across the tailnet.',
    inputSchema: { type: 'object', properties: { title: { type: 'string' }, prompt: { type: 'string' } } }
  },
  {
    name: 'skynet_design_update',
    description: 'Update a design review and sync it to the other peer.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } } }
  },
  {
    name: 'skynet_design_decide',
    description: 'Approve, request changes, or reject a design review and sync the decision.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, status: { type: 'string' }, decisionNote: { type: 'string' } }
    }
  },
  {
    name: 'skynet_design_read',
    description: 'Read design review threads stored by this plugin.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } } }
  }
]

function text(value, max) {
  if (typeof value !== 'string') {
    return ''
  }
  return value.length > max ? value.slice(0, max) : value
}

function loginOf(value) {
  return text(value, 256).trim().toLowerCase()
}

function asRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null
}

function allowlist(settings) {
  const raw = settings?.allowedPeerLogins
  if (typeof raw !== 'string' || raw.trim() === '') {
    return []
  }
  return raw
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean)
}

function settingMode(value, allowed, fallback) {
  return typeof value === 'string' && allowed.includes(value) ? value : fallback
}

async function readPolicy(port) {
  const [allowedRaw, toolGateMode, outboundMode] = await Promise.all([
    port.settingsGet('allowedPeerLogins'),
    port.settingsGet('toolGateMode'),
    port.settingsGet('outboundMode')
  ])
  const settings = { allowedPeerLogins: allowedRaw, toolGateMode, outboundMode }
  return {
    allowedPeerLogins: allowlist(settings),
    toolGateMode: settingMode(toolGateMode, ['prompt_on_external_turn', 'allow_trusted_peers'], 'prompt_on_external_turn'),
    outboundMode: settingMode(outboundMode, ['allowlist_auto', 'always_confirm'], 'allowlist_auto')
  }
}

function peerAllowed(policy, login) {
  if (policy.allowedPeerLogins.length === 0) {
    return true
  }
  return policy.allowedPeerLogins.includes(loginOf(login))
}

function needsOutboundConfirm(policy, login) {
  if (policy.outboundMode === 'always_confirm') {
    return true
  }
  return !peerAllowed(policy, login)
}

export function readSkynetEnvelope(raw) {
  if (typeof raw !== 'string' || !raw.includes('"skynetKind"')) {
    return null
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  const record = asRecord(parsed)
  if (!record || !DESIGN_KINDS.has(record.skynetKind)) {
    return null
  }
  const status = DESIGN_STATUS.has(record.status) ? record.status : 'pending'
  return {
    skynetKind: record.skynetKind,
    id: text(record.id, 128),
    title: text(record.title, 256),
    prompt: text(record.prompt, 8000),
    status,
    decisionNote: text(record.decisionNote, 4000),
    fromLogin: text(record.fromLogin, 256),
    createdAtIso: text(record.createdAtIso, 64)
  }
}

function envelopeText(kind, thread) {
  return JSON.stringify({
    skynetKind: kind,
    id: thread.id,
    title: thread.title,
    prompt: thread.prompt,
    status: thread.status,
    decisionNote: thread.decisionNote ?? '',
    fromLogin: thread.fromLogin,
    createdAtIso: thread.createdAtIso
  })
}

function mediaFromHost(item) {
  const record = asRecord(item)
  if (!record || typeof record.mediaUrl !== 'string' || typeof record.path !== 'string') {
    return null
  }
  return {
    path: text(record.path, 4096),
    mediaUrl: text(record.mediaUrl, 2048),
    kind: text(record.kind, 32) || 'file',
    mimeType: text(record.mimeType, 128) || 'application/octet-stream',
    byteLength: Number.isFinite(record.byteLength) ? record.byteLength : 0,
    name: text(record.name, 255)
  }
}

function targetOf(input) {
  const target = asRecord(input?.target) ?? {}
  const pick = (key) => {
    const value = text(target[key], 1024).trim()
    return value ? value : undefined
  }
  const port = Number(target.port)
  return {
    ...(pick('nodeId') ? { nodeId: pick('nodeId') } : {}),
    ...(pick('dnsName') ? { dnsName: pick('dnsName') } : {}),
    ...(pick('userLogin') ? { userLogin: pick('userLogin') } : {}),
    ...(pick('address') ? { address: pick('address') } : {}),
    ...(Number.isInteger(port) && port > 0 && port <= 65535 ? { port } : {}),
    ...(pick('endpoint') ? { endpoint: pick('endpoint') } : {})
  }
}

function pathsOf(input) {
  const raw = input?.attachments ?? input?.paths
  if (!Array.isArray(raw)) {
    return []
  }
  return raw.filter((item) => typeof item === 'string' && item.trim()).slice(0, 30)
}

async function loadList(port, key) {
  const value = await port.storageGet(key)
  return Array.isArray(value) ? value : []
}

async function saveList(port, key, list, cap) {
  const next = list.slice(-cap)
  await port.storageSet(key, next)
  return next
}

function unreadCount(messages, designs) {
  const inbox = messages.filter((item) => item && item.read !== true).length
  const pending = designs.filter((item) => item && item.origin === 'remote' && item.status === 'pending').length
  return inbox + pending
}

function badgeText(count) {
  const label = `Tailnet / ${count}`
  return label.length > 64 ? label.slice(0, 64) : label
}

async function publish(port, messages, designs, extra) {
  const unread = unreadCount(messages, designs)
  await port.setBadge(badgeText(unread), unread === 1 ? '1 unread Skynet item' : `${unread} unread Skynet items`)
  port.post('skynet.update', {
    unread,
    messages,
    designs,
    ...extra
  })
  return unread
}

async function stagePaths(port, paths) {
  const staged = []
  for (const sourcePath of paths) {
    const media = await port.hostCall('media.stageFile', { sourcePath })
    const row = mediaFromHost(media)
    if (row) {
      staged.push(row)
    }
  }
  return staged
}

function senderFields(sender) {
  const record = asRecord(sender) ?? {}
  const login = text(record.login, 256).trim()
  return {
    login,
    ...(text(record.displayName, 256) ? { displayName: text(record.displayName, 256) } : {}),
    ...(text(record.nodeId, 256) ? { nodeId: text(record.nodeId, 256) } : {}),
    ...(text(record.dnsName, 256) ? { dnsName: text(record.dnsName, 256) } : {})
  }
}

function peerTargetFromSender(sender) {
  const fields = senderFields(sender)
  return {
    ...(fields.nodeId ? { nodeId: fields.nodeId } : {}),
    ...(fields.dnsName ? { dnsName: fields.dnsName } : {}),
    ...(fields.login ? { userLogin: fields.login } : {})
  }
}

/**
 * @param {{
 *   storageGet: (key: string) => Promise<unknown>,
 *   storageSet: (key: string, value: unknown) => Promise<void>,
 *   settingsGet: (key: string) => Promise<unknown>,
 *   hostCall: (method: string, params?: unknown) => Promise<unknown>,
 *   post: (event: string, payload?: unknown) => void,
 *   notify: (title: string, body?: string) => Promise<void>,
 *   setBadge: (text: string, tooltip?: string) => Promise<void>,
 *   now?: () => number,
 *   newId?: () => string
 * }} port
 */
export function createSkynetApp(port) {
  const now = port.now ?? Date.now
  const newId = port.newId ?? (() => `${now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`)
  const outboundStamps = []

  function takeOutboundSlot() {
    const stamp = now()
    const active = outboundStamps.filter((item) => stamp - item < OUTBOUND_WINDOW_MS)
    outboundStamps.length = 0
    outboundStamps.push(...active)
    if (outboundStamps.length >= OUTBOUND_LIMIT) {
      return false
    }
    outboundStamps.push(stamp)
    return true
  }

  async function confirmOutbound(login) {
    const policy = await readPolicy(port)
    if (!needsOutboundConfirm(policy, login)) {
      return { ok: true, decision: 'allowed' }
    }
    const decision = await port.hostCall('ui.requestApproval', {
      kind: 'peer_outbound',
      peerLogin: login || 'unknown',
      summary: `Send a Skynet message to ${login || 'this peer'}?`,
      allowRemember: true
    })
    if (!decision || decision.approved !== true) {
      return { ok: false, decision: 'denied', reason: 'outbound send was not approved' }
    }
    return { ok: true, decision: 'approved' }
  }

  async function transmit(input) {
    const target = targetOf(input)
    const login = target.userLogin || target.dnsName || target.nodeId || 'unknown'
    if (!takeOutboundSlot()) {
      return { ok: false, sent: false, decision: 'rate_limited', reason: 'outbound rate limit exceeded' }
    }
    const gate = await confirmOutbound(login)
    if (!gate.ok) {
      return { ok: false, sent: false, decision: 'denied', reason: gate.reason }
    }
    const staged = Array.isArray(input.stagedMedia)
      ? input.stagedMedia
      : await stagePaths(port, pathsOf(input))
    const sent = await port.hostCall('peer.send', {
      target,
      text: text(input.text, 65_536),
      ...(text(input.targetSessionId, 256) ? { targetSessionId: text(input.targetSessionId, 256) } : {}),
      ...(text(input.subject, 256) ? { subject: text(input.subject, 256) } : {}),
      ...(staged.length > 0 ? { attachments: staged.map((item) => item.path) } : {})
    })
    return { ok: sent?.sent !== false, ...sent, staged }
  }

  async function selfLogin() {
    const status = await port.hostCall('tailnet.status', {})
    const login = status?.self?.userLogin
    return typeof login === 'string' && login.trim() ? login.trim() : 'local'
  }

  return {
    async policy() {
      return readPolicy(port)
    },

    async refreshTailnet() {
      const [status, peers] = await Promise.all([
        port.hostCall('tailnet.status', {}),
        port.hostCall('tailnet.peers', {})
      ])
      const self = status?.self ?? null
      const rows = Array.isArray(peers?.peers) ? peers.peers : []
      const decorated = rows.map((peer) => {
        const sameNode = Boolean(self?.nodeId && peer?.nodeId === self.nodeId)
        const sameLogin = Boolean(self?.userLogin && peer?.userLogin && loginOf(peer.userLogin) === loginOf(self.userLogin))
        return { ...peer, isSelfOwner: sameNode || sameLogin }
      })
      const messages = await loadList(port, INBOX_KEY)
      const designs = await loadList(port, DESIGN_KEY)
      const snapshot = {
        state: status?.state ?? 'disabled',
        mode: status?.mode ?? 'offline',
        self,
        peers: decorated,
        detail: status?.detail,
        recoverableAction: status?.recoverableAction,
        policy: await readPolicy(port)
      }
      await publish(port, messages, designs, { tailnet: snapshot })
      return snapshot
    },

    async listSessions(input) {
      const workspaceId = text(input?.workspaceId, 2048).trim()
      return port.hostCall('sessions.list', workspaceId ? { workspaceId } : {})
    },

    async listInbox() {
      const messages = await loadList(port, INBOX_KEY)
      const designs = await loadList(port, DESIGN_KEY)
      return { messages, designs, unread: unreadCount(messages, designs) }
    },

    async markRead(input) {
      const ids = new Set(Array.isArray(input?.ids) ? input.ids.filter((id) => typeof id === 'string') : [])
      const markAll = ids.size === 0 || input?.all === true
      const messages = (await loadList(port, INBOX_KEY)).map((item) =>
        markAll || ids.has(item.id) ? { ...item, read: true } : item
      )
      const designs = await loadList(port, DESIGN_KEY)
      await saveList(port, INBOX_KEY, messages, MAX_MESSAGES)
      await publish(port, messages, designs)
      return { messages, unread: unreadCount(messages, designs) }
    },

    async sendMessage(input) {
      const body = text(input?.text, 65_536)
      if (!body.trim() && pathsOf(input).length === 0) {
        return { ok: false, sent: false, reason: 'message needs text or an attachment' }
      }
      return transmit({ ...input, text: body })
    },

    async designRequest(input) {
      const title = text(input?.title, 256).trim()
      const prompt = text(input?.prompt, 8000).trim()
      if (!title || !prompt) {
        return { ok: false, reason: 'design request needs a title and a prompt' }
      }
      const staged = await stagePaths(port, pathsOf(input))
      const thread = {
        id: text(input?.id, 128) || newId(),
        title,
        prompt,
        status: 'pending',
        media: staged,
        decisionNote: '',
        fromLogin: await selfLogin(),
        createdAtIso: new Date(now()).toISOString(),
        updatedAtIso: new Date(now()).toISOString(),
        origin: 'local',
        peer: targetOf(input)
      }
      const designs = await loadList(port, DESIGN_KEY)
      designs.push(thread)
      const messages = await loadList(port, INBOX_KEY)
      await saveList(port, DESIGN_KEY, designs, MAX_THREADS)
      const sent = await transmit({
        target: input?.target,
        text: envelopeText('design_request', thread),
        subject: title,
        stagedMedia: staged
      })
      await publish(port, messages, designs)
      return { ok: sent.ok !== false, thread, send: sent }
    },

    async designUpdate(input) {
      const id = text(input?.id, 128)
      const designs = await loadList(port, DESIGN_KEY)
      const index = designs.findIndex((item) => item?.id === id)
      if (index === -1) {
        return { ok: false, reason: 'design thread not found' }
      }
      const current = designs[index]
      const staged = await stagePaths(port, pathsOf(input))
      const next = {
        ...current,
        title: text(input?.title, 256).trim() || current.title,
        prompt: text(input?.prompt, 8000).trim() || current.prompt,
        media: staged.length > 0 ? staged : current.media,
        updatedAtIso: new Date(now()).toISOString()
      }
      designs[index] = next
      await saveList(port, DESIGN_KEY, designs, MAX_THREADS)
      let send = null
      if (current.peer && Object.keys(current.peer).length > 0) {
        send = await transmit({
          target: current.peer,
          text: envelopeText('design_update', next),
          subject: next.title,
          stagedMedia: next.media ?? []
        })
      }
      const messages = await loadList(port, INBOX_KEY)
      await publish(port, messages, designs)
      return { ok: true, thread: next, send }
    },

    async designDecide(input) {
      const id = text(input?.id, 128)
      const status = DESIGN_STATUS.has(input?.status) ? input.status : ''
      if (!id || !status || status === 'pending') {
        return { ok: false, reason: 'decision needs a thread id and a final status' }
      }
      const designs = await loadList(port, DESIGN_KEY)
      const index = designs.findIndex((item) => item?.id === id)
      if (index === -1) {
        return { ok: false, reason: 'design thread not found' }
      }
      const current = designs[index]
      const next = {
        ...current,
        status,
        decisionNote: text(input?.decisionNote, 4000),
        updatedAtIso: new Date(now()).toISOString()
      }
      designs[index] = next
      await saveList(port, DESIGN_KEY, designs, MAX_THREADS)
      let send = null
      if (current.peer && Object.keys(current.peer).length > 0) {
        send = await transmit({
          target: current.peer,
          text: envelopeText('design_decide', next),
          subject: next.title
        })
      }
      const messages = await loadList(port, INBOX_KEY)
      await publish(port, messages, designs)
      return { ok: send ? send.ok !== false : true, thread: next, send }
    },

    async designRead(input) {
      const id = text(input?.id, 128)
      const designs = await loadList(port, DESIGN_KEY)
      const threads = id ? designs.filter((item) => item?.id === id) : designs
      return { threads }
    },

    async handlePeerMessage(event) {
      const record = asRecord(event)
      if (!record) {
        return { accepted: false, reason: 'empty event' }
      }
      const sender = senderFields(record.sender)
      const policy = await readPolicy(port)
      if (!sender.login || !peerAllowed(policy, sender.login)) {
        return { accepted: false, reason: 'sender is not on the plugin allowlist' }
      }
      const envelope = readSkynetEnvelope(record.text)
      const messages = await loadList(port, INBOX_KEY)
      const designs = await loadList(port, DESIGN_KEY)
      const attachments = Array.isArray(record.attachments)
        ? record.attachments.map(mediaFromHost).filter(Boolean)
        : []
      if (envelope && envelope.id) {
        const peer = peerTargetFromSender(record.sender)
        const index = designs.findIndex((item) => item?.id === envelope.id)
        const existing = index !== -1 ? designs[index] : null
        const thread = {
          id: envelope.id,
          title: envelope.title || existing?.title || 'Design review',
          prompt: envelope.prompt || existing?.prompt || '',
          status: envelope.skynetKind === 'design_request' ? 'pending' : envelope.status,
          media: attachments.length > 0 ? attachments : (existing?.media ?? []),
          decisionNote: envelope.decisionNote || existing?.decisionNote || '',
          fromLogin: envelope.fromLogin || sender.login,
          createdAtIso: envelope.createdAtIso || existing?.createdAtIso || text(record.receivedAtIso, 64),
          updatedAtIso: text(record.receivedAtIso, 64) || new Date(now()).toISOString(),
          origin: 'remote',
          peer: existing?.origin === 'local' ? existing.peer : peer
        }
        if (index !== -1) {
          designs[index] = thread
        } else {
          designs.push(thread)
        }
        await saveList(port, DESIGN_KEY, designs, MAX_THREADS)
        await publish(port, messages, designs)
        await port.notify('Skynet design review', `${sender.login}: ${thread.title}`)
        return { accepted: true, bucket: 'design', thread }
      }

      const targetSessionId = text(record.targetSessionId, 256).trim()
      let delivery = text(record.delivery, 32) || 'inbox'
      // 'refused' is the host's answer (the owner said no), so only an untried message is delivered here.
      if (targetSessionId && delivery === 'inbox') {
        const delivered = await port.hostCall('sessions.deliverExternal', {
          sessionId: targetSessionId,
          text: text(record.text, 65_536) || '(attachment)',
          ...(attachments.length > 0 ? { attachments: attachments.map((item) => item.path) } : {}),
          sender
        })
        delivery = delivered?.delivery || delivery
      }
      const message = {
        id: text(record.messageId, 128) || newId(),
        text: text(record.text, 65_536),
        fromLogin: sender.login,
        fromDisplayName: sender.displayName ?? '',
        fromDns: sender.dnsName ?? '',
        isSelfOwner: false,
        createdAtIso: text(record.receivedAtIso, 64) || new Date(now()).toISOString(),
        read: false,
        kind: targetSessionId ? 'agent' : 'direct',
        targetSessionId: targetSessionId || '',
        delivery,
        media: attachments
      }
      messages.push(message)
      await saveList(port, INBOX_KEY, messages, MAX_MESSAGES)
      await publish(port, messages, designs)
      const preview = message.text.replace(/\s+/g, ' ').slice(0, 180)
      await port.notify('Skynet message', `${sender.login}: ${preview || 'attachment'}`)
      return { accepted: true, bucket: targetSessionId ? 'agent' : 'direct', message }
    },

    callTool(name, args) {
      const input = asRecord(args) ?? {}
      switch (name) {
        case 'skynet_tailnet_refresh':
          return this.refreshTailnet()
        case 'skynet_sessions_list':
          return this.listSessions(input)
        case 'skynet_inbox_list':
          return this.listInbox()
        case 'skynet_inbox_mark_read':
          return this.markRead(input)
        case 'skynet_message_send':
          return this.sendMessage(input)
        case 'skynet_design_request':
          return this.designRequest(input)
        case 'skynet_design_update':
          return this.designUpdate(input)
        case 'skynet_design_decide':
          return this.designDecide(input)
        case 'skynet_design_read':
          return this.designRead(input)
        default:
          return Promise.resolve({ ok: false, reason: `unknown tool ${name}` })
      }
    }
  }
}
