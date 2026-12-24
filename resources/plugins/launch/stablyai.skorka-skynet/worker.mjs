import { createSkynetApp } from './skynet-core.mjs'

function hostPort(orca) {
  return {
    storageGet: (key) => orca.storage.get(key),
    storageSet: (key, value) => orca.storage.set(key, value),
    settingsGet: (key) => orca.settings.get(key),
    hostCall: (method, params) => orca.host.call(method, params),
    post: (event, payload) => orca.panels.post(event, payload),
    notify: async (title, body) => {
      await orca.host.call('notifications.show', {
        title: String(title).slice(0, 120),
        ...(body ? { body: String(body).slice(0, 1000) } : {})
      })
    },
    setBadge: async (text, tooltip) => {
      await orca.host.call('statusBar.update', {
        id: 'tailnet-badge',
        text,
        ...(tooltip ? { tooltip: String(tooltip).slice(0, 256) } : {})
      })
    }
  }
}

export default async function activate(orca) {
  const app = createSkynetApp(hostPort(orca))

  orca.events.on('peer.messageReceived', async (payload) => {
    try {
      await app.handlePeerMessage(payload)
    } catch (error) {
      orca.log(`skynet inbound failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  })

  const handle = (name, run) => {
    orca.panels.handle(name, async (input) => {
      try {
        return await run(input)
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) }
      }
    })
  }

  handle('tailnet.refresh', () => app.refreshTailnet())
  handle('sessions.list', (input) => app.listSessions(input))
  handle('inbox.list', () => app.listInbox())
  handle('inbox.markRead', (input) => app.markRead(input))
  const sends = new Map([
    ['message.send', (input) => app.sendMessage(input)],
    ['design.request', (input) => app.designRequest(input)],
    ['design.decide', (input) => app.designDecide(input)]
  ])
  for (const [name, run] of sends) {
    handle(name, run)
  }
  // Why not awaited: a panel request ends after 30 seconds, but the other person may take minutes
  // to allow the message. The panel gets the result as a post instead.
  handle('send.start', (input) => {
    const run = sends.get(input?.name)
    const requestId = typeof input?.requestId === 'string' ? input.requestId.slice(0, 64) : ''
    if (!run || !requestId) {
      return { ok: false, reason: 'unknown send' }
    }
    void Promise.resolve()
      .then(() => run(input.input))
      .catch((error) => ({ ok: false, reason: error instanceof Error ? error.message : String(error) }))
      .then((result) => orca.panels.post('skynet.sendDone', { requestId, result: result ?? null }))
      .catch((error) => orca.log(`skynet send result was not posted: ${String(error)}`))
    return { ok: true, started: true }
  })
  handle('design.update', (input) => app.designUpdate(input))
  handle('design.read', (input) => app.designRead(input))
  handle('security.policy', () => app.policy())

  orca.commands.register('skynet.openInbox', async () => {
    const inbox = await app.listInbox()
    orca.panels.post('skynet.open', inbox)
    return 'Skynet inbox is ready.'
  })
  orca.commands.register('skynet.refreshTailnet', () => app.refreshTailnet())
  orca.commands.register('skynet.sendMessage', (args) => app.sendMessage(args))

  try {
    await app.refreshTailnet()
  } catch (error) {
    orca.log(`skynet tailnet refresh failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}
