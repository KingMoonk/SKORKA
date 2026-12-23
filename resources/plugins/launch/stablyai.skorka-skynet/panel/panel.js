'use strict'

const orca = globalThis.orca
const state = {
  tab: 'peers',
  tailnet: null,
  messages: [],
  designs: [],
  sessions: [],
  unread: 0
}

function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) {
    node.className = className
  }
  if (text !== undefined && text !== null) {
    node.textContent = String(text)
  }
  return node
}

function clear(node) {
  node.replaceChildren()
}

function safeMediaUrl(url) {
  return typeof url === 'string' &&
    (url.startsWith('orca-peer-media://') || url.startsWith('https://') || url.startsWith('http://'))
    ? url
    : ''
}

function mediaNode(item) {
  const wrap = el('div', 'media')
  const url = safeMediaUrl(item && item.mediaUrl)
  const name = item && item.name ? String(item.name) : item && item.kind ? String(item.kind) : 'file'
  if (!url) {
    wrap.append(el('span', 'file-badge', name))
    return wrap
  }
  if (item.kind === 'image') {
    const image = el('img')
    image.alt = name
    image.src = url
    wrap.append(image)
  } else if (item.kind === 'video') {
    const video = el('video')
    video.controls = true
    video.preload = 'metadata'
    video.src = url
    wrap.append(video)
  } else if (item.kind === 'audio') {
    const audio = el('audio')
    audio.controls = true
    audio.src = url
    wrap.append(audio)
  }
  const link = el('a', 'file-badge', name)
  link.href = url
  link.download = name
  wrap.append(link)
  return wrap
}

function selectedPaths(fileInput, pathInput) {
  const paths = []
  const typed = pathInput && pathInput.value ? pathInput.value.split(/[\n,]/) : []
  for (const entry of typed) {
    const trimmed = entry.trim()
    if (trimmed) {
      paths.push(trimmed)
    }
  }
  const files = fileInput && fileInput.files ? fileInput.files : []
  for (const file of files) {
    if (typeof file.path === 'string' && file.path) {
      paths.push(file.path)
    }
  }
  return paths
}

function showError(parent, error) {
  parent.append(el('p', 'error', error instanceof Error ? error.message : String(error)))
}

function renderPeers() {
  const root = document.getElementById('view-peers')
  clear(root)
  const tailnet = state.tailnet
  const card = el('div', 'card')
  const stateName = tailnet && tailnet.state ? tailnet.state : 'unknown'
  const mode = tailnet && tailnet.mode ? tailnet.mode : 'offline'
  card.append(el('h2', null, 'Tailnet status'))
  card.append(el('p', 'meta', `State ${stateName} · mode ${mode}`))
  const selfName = tailnet && tailnet.self && tailnet.self.dnsName ? tailnet.self.dnsName : 'not signed in'
  card.append(el('p', null, `Self MagicDNS ${selfName}`))
  if (tailnet && tailnet.policy) {
    card.append(
      el(
        'p',
        'hint',
        `Tool gate ${tailnet.policy.toolGateMode} · outbound ${tailnet.policy.outboundMode}`
      )
    )
  }
  const refresh = el('button', null, 'Refresh tailnet')
  refresh.type = 'button'
  refresh.addEventListener('click', () => {
    void refreshAll().catch((error) => showError(card, error))
  })
  card.append(refresh)
  root.append(card)

  const peers = tailnet && Array.isArray(tailnet.peers) ? tailnet.peers : []
  if (peers.length === 0) {
    root.append(el('p', 'hint', 'No tailnet peers discovered.'))
    return
  }
  for (const peer of peers) {
    const row = el('div', 'peer')
    const line = el('div', 'peer-line')
    const dot = el('span', peer.online ? 'dot on' : 'dot')
    dot.title = peer.online ? 'online' : 'offline'
    line.append(dot)
    line.append(el('strong', null, peer.userDisplayName || peer.hostname || peer.dnsName || 'peer'))
    line.append(el('span', peer.isSelfOwner ? 'you' : 'external', peer.isSelfOwner ? 'You' : 'Co-dev'))
    row.append(line)
    row.append(el('p', 'meta', `${peer.userLogin || 'unknown login'} · ${peer.dnsName || 'no MagicDNS'}`))
    root.append(row)
  }
}

function renderInbox() {
  const root = document.getElementById('view-inbox')
  clear(root)
  const list = el('div', 'card')
  list.append(el('h2', null, 'Inbox'))
  if (state.messages.length === 0) {
    list.append(el('p', 'hint', 'No tailnet messages yet.'))
  }
  for (const message of state.messages) {
    const row = el('article', 'message')
    const who = el('div', 'who')
    who.append(el('strong', 'external', message.fromLogin || 'unknown'))
    if (message.fromDns) {
      who.append(el('span', 'meta', message.fromDns))
    }
    who.append(el('span', 'meta', message.kind === 'agent' ? 'to agent' : 'person'))
    row.append(who)
    row.append(el('p', null, message.text || '(attachment)'))
    for (const item of message.media || []) {
      row.append(mediaNode(item))
    }
    list.append(row)
  }
  const mark = el('button', null, 'Mark read')
  mark.type = 'button'
  mark.addEventListener('click', () => {
    void orca.plugin.request('inbox.markRead', { all: true }).then(applyInbox).catch((error) => showError(list, error))
  })
  list.append(mark)
  root.append(list)

  const form = el('form', 'composer')
  form.append(el('h2', null, 'Reply'))
  const session = el('select')
  session.append(el('option', null, 'Person inbox (no agent session)'))
  session.firstChild.value = ''
  for (const item of state.sessions) {
    const option = el('option', null, item.title || item.sessionId)
    option.value = item.sessionId
    session.append(option)
  }
  const login = el('input')
  login.placeholder = 'peer login'
  const dns = el('input')
  dns.placeholder = 'MagicDNS name'
  const endpoint = el('input')
  endpoint.placeholder = 'http://100.x.x.x:41731'
  const body = el('textarea')
  body.rows = 3
  body.placeholder = 'Message'
  const files = el('input')
  files.type = 'file'
  files.multiple = true
  files.accept = 'image/*,video/*,audio/*,.pdf,.gd,.tscn,.wav,.mp3,.ogg,.mp4,.webm,.mov'
  const paths = el('textarea')
  paths.rows = 2
  paths.placeholder = 'Local file paths, one per line'
  form.append(el('label', null, 'Session'))
  form.lastChild.append(session)
  form.append(el('label', null, 'Peer login'))
  form.lastChild.append(login)
  form.append(el('label', null, 'DNS'))
  form.lastChild.append(dns)
  form.append(el('label', null, 'Endpoint'))
  form.lastChild.append(endpoint)
  form.append(body)
  form.append(files)
  form.append(paths)
  const send = el('button', null, 'Send')
  send.type = 'submit'
  form.addEventListener('submit', (event) => {
    event.preventDefault()
    const target = {}
    if (login.value.trim()) {
      target.userLogin = login.value.trim()
    }
    if (dns.value.trim()) {
      target.dnsName = dns.value.trim()
    }
    if (endpoint.value.trim()) {
      target.endpoint = endpoint.value.trim()
    }
    void orca.plugin
      .request('message.send', {
        text: body.value,
        target,
        ...(session.value ? { targetSessionId: session.value } : {}),
        attachments: selectedPaths(files, paths)
      })
      .then((result) => {
        if (result && result.ok === false) {
          showError(form, result.reason || 'send failed')
          return
        }
        body.value = ''
        paths.value = ''
      })
      .catch((error) => showError(form, error))
  })
  form.append(send)
  root.append(form)
}

function renderReviews() {
  const root = document.getElementById('view-reviews')
  clear(root)
  const list = el('div', 'card')
  list.append(el('h2', null, 'Gameplay and design reviews'))
  if (state.designs.length === 0) {
    list.append(el('p', 'hint', 'No reviews yet.'))
  }
  for (const thread of state.designs) {
    const card = el('article', 'review')
    card.append(el('h2', null, thread.title || 'Untitled'))
    card.append(el('p', 'external', thread.fromLogin || 'unknown'))
    card.append(el('p', null, thread.prompt || ''))
    card.append(el('p', 'meta', thread.status || 'pending'))
    if (thread.decisionNote) {
      card.append(el('p', null, thread.decisionNote))
    }
    for (const item of thread.media || []) {
      card.append(mediaNode(item))
    }
    const note = el('textarea')
    note.rows = 2
    note.placeholder = 'Decision note'
    const actions = el('div', 'actions')
    for (const [status, label] of [
      ['approved', 'Approve'],
      ['changes_requested', 'Request Changes'],
      ['rejected', 'Reject']
    ]) {
      const button = el('button', null, label)
      button.type = 'button'
      button.addEventListener('click', () => {
        void orca.plugin
          .request('design.decide', { id: thread.id, status, decisionNote: note.value })
          .then((result) => {
            if (result && result.thread) {
              const index = state.designs.findIndex((item) => item.id === result.thread.id)
              if (index !== -1) {
                state.designs[index] = result.thread
              }
              renderReviews()
            }
          })
          .catch((error) => showError(card, error))
      })
      actions.append(button)
    }
    card.append(note)
    card.append(actions)
    list.append(card)
  }
  root.append(list)

  const form = el('form', 'composer')
  form.append(el('h2', null, 'New review'))
  const title = el('input')
  title.placeholder = 'Title'
  const prompt = el('textarea')
  prompt.rows = 3
  prompt.placeholder = 'What should they look at?'
  const login = el('input')
  login.placeholder = 'peer login'
  const files = el('input')
  files.type = 'file'
  files.multiple = true
  files.accept = 'image/*,video/*,audio/*,.pdf,.gd,.tscn'
  const paths = el('textarea')
  paths.rows = 2
  paths.placeholder = 'Screenshot, clip, or project file paths'
  form.append(title)
  form.append(prompt)
  form.append(login)
  form.append(files)
  form.append(paths)
  const send = el('button', null, 'Request review')
  send.type = 'submit'
  form.addEventListener('submit', (event) => {
    event.preventDefault()
    void orca.plugin
      .request('design.request', {
        title: title.value,
        prompt: prompt.value,
        target: login.value.trim() ? { userLogin: login.value.trim() } : {},
        attachments: selectedPaths(files, paths)
      })
      .then((result) => {
        if (result && result.ok === false) {
          showError(form, result.reason || 'request failed')
          return
        }
        if (result && result.thread) {
          state.designs.push(result.thread)
          renderReviews()
        }
      })
      .catch((error) => showError(form, error))
  })
  form.append(send)
  root.append(form)
}

function render() {
  const banner = document.getElementById('banner')
  const tailnet = state.tailnet
  const down =
    !tailnet ||
    tailnet.mode === 'local_only' ||
    tailnet.mode === 'offline' ||
    tailnet.state === 'tailnet_down' ||
    tailnet.state === 'tailnet_not_installed' ||
    tailnet.state === 'logged_out' ||
    tailnet.state === 'disabled'
  banner.hidden = !down
  document.getElementById('badge').textContent = `Tailnet / ${state.unread}`
  for (const name of ['peers', 'inbox', 'reviews']) {
    document.getElementById(`view-${name}`).hidden = state.tab !== name
    document.getElementById(`tab-${name}`).setAttribute('aria-selected', state.tab === name ? 'true' : 'false')
  }
  if (state.tab === 'peers') {
    renderPeers()
  } else if (state.tab === 'inbox') {
    renderInbox()
  } else {
    renderReviews()
  }
}

function applyInbox(result) {
  if (!result) {
    return
  }
  if (Array.isArray(result.messages)) {
    state.messages = result.messages
  }
  if (Array.isArray(result.designs)) {
    state.designs = result.designs
  }
  if (typeof result.unread === 'number') {
    state.unread = result.unread
  }
  render()
}

async function refreshAll() {
  const [tailnet, inbox, sessions] = await Promise.all([
    orca.plugin.request('tailnet.refresh'),
    orca.plugin.request('inbox.list'),
    orca.plugin.request('sessions.list')
  ])
  state.tailnet = tailnet
  applyInbox(inbox)
  state.sessions = sessions && Array.isArray(sessions.sessions) ? sessions.sessions : []
  render()
}

for (const button of document.querySelectorAll('.tabs button')) {
  button.addEventListener('click', () => {
    state.tab = button.getAttribute('data-tab') || 'peers'
    render()
  })
}

if (orca && orca.plugin) {
  orca.plugin.on('skynet.update', (payload) => {
    if (!payload) {
      return
    }
    if (payload.tailnet) {
      state.tailnet = payload.tailnet
    }
    applyInbox(payload)
  })
  orca.plugin.on('skynet.open', () => {
    state.tab = 'inbox'
    render()
  })
  void refreshAll().catch((error) => {
    const root = document.getElementById('view-peers')
    showError(root, error)
  })
}
