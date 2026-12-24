'use strict'

const orca = globalThis.orca
// Longer than the other computer holds a send while its owner decides.
const SEND_GIVE_UP_MS = 6 * 60_000
const PHONE_OS = ['ios', 'android', 'tvos']
const state = {
  tab: 'peers',
  tailnet: null,
  messages: [],
  designs: [],
  sessions: [],
  unread: 0
}
const pendingSends = new Map()
const decisionNotes = new Map()
const decisionErrors = new Map()
const deciding = new Set()
let composer = null
let reviewComposer = null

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

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

function showError(parent, error) {
  parent.append(el('p', 'error', errorText(error)))
}

function setStatus(node, text, isError) {
  node.textContent = text
  node.className = isError ? 'error' : 'hint'
}

function labelled(form, label, control) {
  const wrap = el('label', null, label)
  wrap.append(control)
  form.append(wrap)
  return control
}

function takeSend(requestId) {
  const pending = pendingSends.get(requestId)
  if (pending) {
    clearTimeout(pending.timer)
    pendingSends.delete(requestId)
  }
  return pending
}

// Why not one request: a panel request ends after 30 seconds, but the other person may take
// minutes to allow the message, and it still arrives. The worker posts the result instead.
function requestSend(name, input) {
  const requestId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      takeSend(requestId)
      reject(new Error('No answer yet. If they allow it later, it still arrives: ask them before sending again.'))
    }, SEND_GIVE_UP_MS)
    pendingSends.set(requestId, { resolve, timer })
    orca.plugin
      .request('send.start', { requestId, name, input })
      .then((started) => {
        if (started && started.ok === false && takeSend(requestId)) {
          resolve(started)
        }
      })
      .catch((error) => {
        if (takeSend(requestId)) {
          reject(error)
        }
      })
  })
}

function startMessage(login, dns) {
  if (!composer) {
    composer = buildComposer()
  }
  composer.login.value = login || ''
  composer.dns.value = dns || ''
  composer.endpoint.value = ''
  state.tab = 'inbox'
  render()
  composer.body.focus()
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
    // A phone cannot run this app, so it has no inbox to send to.
    if (!PHONE_OS.includes(String(peer.os || '').toLowerCase())) {
      const message = el('button', null, 'Message')
      message.type = 'button'
      message.addEventListener('click', () => startMessage(peer.userLogin, peer.dnsName))
      line.append(message)
    }
    row.append(line)
    row.append(el('p', 'meta', `${peer.userLogin || 'unknown login'} · ${peer.dnsName || 'no MagicDNS'}`))
    root.append(row)
  }
}

function syncSessionOptions(select) {
  const signature = JSON.stringify(state.sessions.map((item) => [item.sessionId, item.title]))
  if (select.dataset.sessions === signature) {
    return
  }
  select.dataset.sessions = signature
  const chosen = select.value
  clear(select)
  const none = el('option', null, 'Person inbox (no agent session)')
  none.value = ''
  select.append(none)
  for (const item of state.sessions) {
    const option = el('option', null, item.title || item.sessionId)
    option.value = item.sessionId
    select.append(option)
  }
  select.value = state.sessions.some((item) => item.sessionId === chosen) ? chosen : ''
}

function buildComposer() {
  const form = el('form', 'composer')
  form.append(el('h2', null, 'Send a message'))
  const session = labelled(form, 'Session', el('select'))
  const login = labelled(form, 'Tailscale login', el('input'))
  login.placeholder = 'friend@example.com'
  const dns = labelled(form, 'Computer name (optional)', el('input'))
  dns.placeholder = 'MagicDNS name'
  const endpoint = labelled(form, 'Address (optional)', el('input'))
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
  const send = el('button', null, 'Send')
  send.type = 'submit'
  const status = el('p', 'hint')
  status.setAttribute('role', 'status')
  form.append(body, files, paths, send, status)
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
    const who = target.userLogin || target.dnsName || target.endpoint
    if (!who) {
      setStatus(status, 'Choose who to send to: a Tailscale login, a computer name or an address.', true)
      return
    }
    const attachments = selectedPaths(files, paths)
    if (!body.value.trim() && attachments.length === 0) {
      setStatus(status, 'Write a message or add a file.', true)
      return
    }
    send.disabled = true
    setStatus(
      status,
      `Sending to ${who}. If they have not allowed you before, this waits until they answer on their computer.`,
      false
    )
    void requestSend('message.send', {
      text: body.value,
      target,
      ...(session.value ? { targetSessionId: session.value } : {}),
      attachments
    })
      .then((result) => {
        if (result && result.ok === false) {
          setStatus(status, result.reason || 'The message was not sent.', true)
          return
        }
        body.value = ''
        paths.value = ''
        files.value = ''
        setStatus(status, `Sent to ${who}.`, false)
      })
      .catch((error) => setStatus(status, errorText(error), true))
      .finally(() => {
        send.disabled = false
      })
  })
  return { form, session, login, dns, endpoint, body }
}

function renderInbox() {
  const root = document.getElementById('view-inbox')
  // Why built once: a refresh arrives with every message and would wipe a half-written draft.
  if (!composer) {
    composer = buildComposer()
  }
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
    if (message.fromLogin || message.fromDns) {
      const reply = el('button', null, 'Reply')
      reply.type = 'button'
      reply.addEventListener('click', () => startMessage(message.fromLogin, message.fromDns))
      who.append(reply)
    }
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
  syncSessionOptions(composer.session)
  if (composer.form.parentNode === root) {
    root.replaceChild(list, root.firstChild)
  } else {
    root.replaceChildren(list, composer.form)
  }
}

function sendFailure(result, fallback) {
  return (result && result.send && result.send.reason) || (result && result.reason) || fallback
}

function buildReviewComposer() {
  const form = el('form', 'composer')
  form.append(el('h2', null, 'New review'))
  const title = el('input')
  title.placeholder = 'Title'
  const prompt = el('textarea')
  prompt.rows = 3
  prompt.placeholder = 'What should they look at?'
  const login = el('input')
  login.placeholder = 'Their Tailscale login'
  const files = el('input')
  files.type = 'file'
  files.multiple = true
  files.accept = 'image/*,video/*,audio/*,.pdf,.gd,.tscn'
  const paths = el('textarea')
  paths.rows = 2
  paths.placeholder = 'Screenshot, clip, or project file paths'
  const send = el('button', null, 'Request review')
  send.type = 'submit'
  const status = el('p', 'hint')
  status.setAttribute('role', 'status')
  form.append(title, prompt, login, files, paths, send, status)
  form.addEventListener('submit', (event) => {
    event.preventDefault()
    send.disabled = true
    setStatus(status, 'Sending the review request.', false)
    void requestSend('design.request', {
      title: title.value,
      prompt: prompt.value,
      target: login.value.trim() ? { userLogin: login.value.trim() } : {},
      attachments: selectedPaths(files, paths)
    })
      .then((result) => {
        if (result && result.thread && !state.designs.some((item) => item.id === result.thread.id)) {
          state.designs.push(result.thread)
          renderReviews()
        }
        if (result && result.ok === false) {
          setStatus(status, sendFailure(result, 'The review was not sent.'), true)
          return
        }
        title.value = ''
        prompt.value = ''
        paths.value = ''
        files.value = ''
        setStatus(status, 'Review requested.', false)
      })
      .catch((error) => setStatus(status, errorText(error), true))
      .finally(() => {
        send.disabled = false
      })
  })
  return { form }
}

function decide(thread, status, note) {
  deciding.add(thread.id)
  decisionErrors.delete(thread.id)
  renderReviews()
  void requestSend('design.decide', { id: thread.id, status, decisionNote: note })
    .then((result) => {
      if (result && result.thread) {
        const index = state.designs.findIndex((item) => item.id === result.thread.id)
        if (index !== -1) {
          state.designs[index] = result.thread
        }
        decisionNotes.delete(thread.id)
      }
      if (result && result.ok === false) {
        decisionErrors.set(thread.id, sendFailure(result, 'The decision was not sent.'))
      }
    })
    .catch((error) => decisionErrors.set(thread.id, errorText(error)))
    .finally(() => {
      deciding.delete(thread.id)
      renderReviews()
    })
}

function renderReviews() {
  const root = document.getElementById('view-reviews')
  if (!reviewComposer) {
    reviewComposer = buildReviewComposer()
  }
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
    note.value = decisionNotes.get(thread.id) || ''
    note.addEventListener('input', () => decisionNotes.set(thread.id, note.value))
    const actions = el('div', 'actions')
    for (const [status, label] of [
      ['approved', 'Approve'],
      ['changes_requested', 'Request Changes'],
      ['rejected', 'Reject']
    ]) {
      const button = el('button', null, label)
      button.type = 'button'
      button.disabled = deciding.has(thread.id)
      button.addEventListener('click', () => decide(thread, status, note.value))
      actions.append(button)
    }
    card.append(note)
    card.append(actions)
    if (deciding.has(thread.id)) {
      card.append(el('p', 'hint', 'Sending your decision.'))
    } else if (decisionErrors.has(thread.id)) {
      card.append(el('p', 'error', decisionErrors.get(thread.id)))
    }
    list.append(card)
  }
  if (reviewComposer.form.parentNode === root) {
    root.replaceChild(list, root.firstChild)
  } else {
    root.replaceChildren(list, reviewComposer.form)
  }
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
  orca.plugin.on('skynet.sendDone', (payload) => {
    const pending = payload ? takeSend(payload.requestId) : undefined
    if (pending) {
      pending.resolve(payload.result)
    }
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
