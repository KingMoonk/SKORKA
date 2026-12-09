import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMessageTestRig } from '../../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig.test-fixture'
import { eventually } from '../../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig-provider.test-fixture'
import type { StructuredAgentSessionHost } from '../../native-chat/agent-session-wire/host/structured-agent-session-host'
import { HOST_TEST_SESSION } from '../../native-chat/agent-session-wire/host/testing/structured-agent-session-host-test-data.test-fixture'
import { StructuredAgentSessionAdapterRouter } from '../../native-chat/agent-session-wire/providers/structured-agent-session-adapter-router'
import { StructuredAgentRegistry } from '../../native-chat/agent-session-wire/providers/structured-agent-registry'
import { agentJournalSubmissionKey } from '../../../shared/agent-session/journal/agent-session-journal-item-key'
import { acpLaunchSpecFor } from '../launch/acp-launch-registry'
import { FakeAcpChild } from '../process/testing/acp-scripted-connection.test-fixture'
import {
  AcpScriptedAgent,
  type FakeFrame,
  tick
} from '../process/testing/acp-scripted-agent.test-support'
import { acpStructuredAgentDefinition } from './acp-structured-agent-definitions'
import { AcpStructuredSessionAdapter } from './acp-structured-session-adapter'

const INTERJECT = '_x.ai/interject'
const PROMPT = 'session/prompt'
const CANCEL = 'session/cancel'
const SESSION = 'grok-native-session'
const disposals: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const dispose of disposals.splice(0)) {
    await dispose()
  }
})

function isProbeParams(params: unknown): boolean {
  return typeof params === 'object' && params !== null && Object.keys(params).length === 0
}

function readInterjectionId(params: unknown): string {
  if (
    typeof params === 'object' &&
    params !== null &&
    'interjectionId' in params &&
    typeof params.interjectionId === 'string'
  ) {
    return params.interjectionId
  }
  throw new Error('interject frame is missing interjectionId')
}

async function openGrokChat(options: { probeUnsupported?: boolean } = {}) {
  const base = acpLaunchSpecFor('grok')!
  const spec = { ...base, resumePreference: 'resume' as const }
  const agent = new AcpScriptedAgent()
  const interjects: FakeFrame[] = []

  agent.on('initialize', (request) =>
    agent.reply(request, {
      protocolVersion: 1,
      agentCapabilities: { sessionCapabilities: { resume: {} } },
      _meta: { agentVersion: '2.0.13' }
    })
  )
  agent.on('session/new', (request) => agent.reply(request, { sessionId: SESSION }))
  agent.on('session/resume', (request) => agent.reply(request, { sessionId: SESSION }))
  agent.on(PROMPT, (request) => {
    const promptId =
      typeof request.params === 'object' &&
      request.params !== null &&
      '_meta' in request.params &&
      typeof request.params._meta === 'object' &&
      request.params._meta !== null &&
      'promptId' in request.params._meta &&
      typeof request.params._meta.promptId === 'string'
        ? request.params._meta.promptId
        : undefined
    // Grok opens injected-identity turns via _x.ai/queue/changed with runningPromptId.
    if (promptId) {
      agent.notify('_x.ai/queue/changed', {
        sessionId: SESSION,
        entries: [],
        runningPromptId: promptId,
        runningKind: 'prompt'
      })
    }
  })
  // Answer handshake child-stop probes immediately like grok 2.0.13.
  agent.on('_x.ai/subagent/cancel', (request) =>
    agent.fail(request, -32602, 'Invalid params', 'missing field `subagentId`')
  )
  agent.on('_x.ai/task/kill', (request) =>
    agent.fail(request, -32602, 'Invalid params', 'missing field `taskId`')
  )
  agent.on(INTERJECT, (request) => {
    if (isProbeParams(request.params)) {
      if (options.probeUnsupported) {
        agent.fail(
          request,
          -32601,
          'Method not found',
          'unknown ACP extension method: x.ai/interject'
        )
      } else {
        agent.fail(
          request,
          -32602,
          'Invalid params',
          'bad interject params: missing field `sessionId` at line 1 column 2'
        )
      }
      return
    }
    interjects.push(request)
  })

  const launch = async () => ({
    spec,
    command: spec.command,
    prefixArgs: [],
    args: [],
    cwd: tmpdir(),
    env: {},
    envToDelete: [],
    fullAccess: false,
    resume: null
  })
  let host: StructuredAgentSessionHost | undefined
  const adapter = new AcpStructuredSessionAdapter({
    spec,
    resolveLaunch: launch,
    readLaunch: () => launch(),
    dataDirectory: tmpdir(),
    readProcessStartTime: async () => 1,
    stopGraceMs: 4_000,
    connect: (input, connectOptions) => new FakeAcpChild(input, connectOptions, agent),
    onDispatchSettledLate: (settlement) => host?.settleLateDispatch(settlement),
    onEvent: (event) => host?.handleAdapterEvent(event)
  })
  const definition = acpStructuredAgentDefinition(spec)
  const agents = new StructuredAgentRegistry([{ definition, adapter }])
  const router = new StructuredAgentSessionAdapterRouter(agents, () => adapter.closeAll())
  const rig = await createQueuedMessageTestRig({
    attach: {
      provider: 'grok',
      agent: 'grok',
      providerHandle: undefined,
      accountHome: { variable: 'GROK_HOME', path: join(tmpdir(), 'grok-home') }
    },
    hostDeps: { agents, adapter: router }
  })
  host = rig.host
  disposals.push(async () => {
    await router.closeAll()
    await rig.dispose()
    agent.close()
  })

  const request = async (method: string, index = 0) => {
    const frames = () =>
      agent.frames.filter(
        (frame) => frame.method === method && !(method === INTERJECT && isProbeParams(frame.params))
      )
    await vi.waitFor(() => expect(frames(), JSON.stringify(agent.frames)).toHaveLength(index + 1), {
      timeout: 5_000
    })
    return frames()[index]!
  }

  const send = rig.send('Start initial work.')
  expect(await send.result).toMatchObject({ ok: true })
  const first = await request(PROMPT)
  await eventually(async () => {
    expect(await rig.submission(send.id)).toMatchObject({ dispatchState: 'accepted' })
  })

  const finish = async (stopReason: 'end_turn' | 'cancelled' = 'end_turn') => {
    agent.reply(first, { stopReason })
    await eventually(async () => {
      const history = await rig.host.history({ sessionId: HOST_TEST_SESSION, direction: 'tail' })
      expect(history).toMatchObject({
        ok: true,
        page: {
          items: expect.arrayContaining([
            expect.objectContaining({
              body: expect.objectContaining({
                kind: 'turn',
                userItemId: agentJournalSubmissionKey(send.id),
                state: stopReason === 'end_turn' ? 'completed' : 'interrupted'
              })
            })
          ])
        }
      })
    })
  }

  const submissions = async (draft: string) => {
    await rig.host.history({ sessionId: HOST_TEST_SESSION, direction: 'tail' })
    const journal = rig.host.collaboratorsForTests().sessions.get(HOST_TEST_SESSION)!.journal
    return (await journal.reads.input({ kind: 'linked-to', messageId: draft })).submissions
  }

  const methods = () =>
    agent.frames
      .filter(
        (frame) =>
          (frame.method === PROMPT || frame.method === CANCEL || frame.method === INTERJECT) &&
          !(frame.method === INTERJECT && isProbeParams(frame.params))
      )
      .map((frame) => frame.method)

  const steerCard = async (text: string) => {
    const result = await rig.send(text).result
    if (!result.ok || !('queued' in result.value)) {
      throw new Error(`Expected steer card: ${JSON.stringify(result)}`)
    }
    return result.value.queued.messageId
  }

  const queueAndSendNow = async (text: string) => {
    const result = await rig.send(text, 'queue-if-active').result
    if (!result.ok || !('queued' in result.value)) {
      throw new Error(`Expected queued card: ${JSON.stringify(result)}`)
    }
    expect(await rig.sendNow(result.value.queued.messageId)).toMatchObject({ ok: true })
    return result.value.queued.messageId
  }

  return {
    definition,
    rig,
    agent,
    adapter,
    first,
    interjects,
    request,
    finish,
    submissions,
    methods,
    steerCard,
    queueAndSendNow
  }
}

describe('Grok _x.ai/interject native steering', () => {
  it('advertises steering inject when _x.ai/interject probe confirms route support', async () => {
    const chat = await openGrokChat()
    expect(chat.definition.capabilities.steering).toBe('inject')
    expect(
      await chat.adapter.readOptions({ sessionId: HOST_TEST_SESSION, fence: 1 })
    ).toMatchObject({ steering: 'inject' })
    expect(chat.adapter.steeringMode?.(HOST_TEST_SESSION)).toBe('inject')
    await chat.finish()
  })

  it.each(['steer', 'send-now'] as const)(
    'delivers mid-generation %s via _x.ai/interject with 0 session/cancel frames and keeps explicit Stop working',
    async (trigger) => {
      const chat = await openGrokChat()
      chat.agent.notify('session/update', {
        sessionId: SESSION,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Working on it...' }
        }
      })

      const text = 'Focus only on the parser.'
      const draft =
        trigger === 'send-now' ? await chat.queueAndSendNow(text) : await chat.steerCard(text)
      const interject = await chat.request(INTERJECT)
      expect(interject.params).toEqual({
        sessionId: SESSION,
        text,
        interjectionId: expect.any(String),
        content: [{ type: 'text', text }]
      })

      // Match live grok 2.0.13 wire notifications and response shape.
      chat.agent.notify('_x.ai/session/interjection', {
        sessionId: SESSION,
        text,
        interjectionId: readInterjectionId(interject.params)
      })
      chat.agent.reply(interject, { result: { status: 'queued' } })

      await eventually(async () => {
        expect(await chat.submissions(draft)).toMatchObject([
          { dispatchState: 'accepted', answeredInTurn: { via: 'steer' } }
        ])
      })
      expect(chat.methods()).toEqual([PROMPT, INTERJECT])

      const stopped = chat.rig.stop()
      await chat.request(CANCEL)
      await chat.finish('cancelled')
      expect(await stopped).toMatchObject({ ok: true })
      expect(chat.methods()).toEqual([PROMPT, INTERJECT, CANCEL])
    }
  )

  it('delivers mid-tool-call steer via _x.ai/interject with 0 session/cancel frames', async () => {
    const chat = await openGrokChat()
    chat.agent.notify('session/update', {
      sessionId: SESSION,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'grok-bash-1',
        kind: 'execute',
        title: 'sleep 5',
        status: 'in_progress'
      }
    })

    const text = 'Skip the remaining checks after this command.'
    const draft = await chat.steerCard(text)
    const interject = await chat.request(INTERJECT)
    expect(interject.params).toMatchObject({
      sessionId: SESSION,
      text,
      content: [{ type: 'text', text }]
    })

    chat.agent.reply(interject, { result: { status: 'queued' } })
    await eventually(async () => {
      expect(await chat.submissions(draft)).toMatchObject([
        { dispatchState: 'accepted', answeredInTurn: { via: 'steer' } }
      ])
    })

    chat.agent.notify('session/update', {
      sessionId: SESSION,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'grok-bash-1',
        status: 'completed'
      }
    })
    await chat.finish('end_turn')
    expect(chat.methods()).toEqual([PROMPT, INTERJECT])
  })

  it.each([
    'refused-status',
    'null-result-error',
    'rpc-invalid-params',
    'rpc-unsupported'
  ] as const)(
    'degrades cleanly to queue without session/cancel when _x.ai/interject fails (%s)',
    async (failure) => {
      const chat = await openGrokChat()
      const text = `Fallback test (${failure}).`
      const draft = await chat.steerCard(text)
      const interject = await chat.request(INTERJECT)

      if (failure === 'refused-status') {
        chat.agent.reply(interject, {
          result: {
            status: 'refused',
            refusal: "a prompt is waiting on a linked file's permission card"
          }
        })
      } else if (failure === 'null-result-error') {
        chat.agent.reply(interject, { result: null, error: 'interjection unavailable' })
      } else if (failure === 'rpc-invalid-params') {
        chat.agent.fail(interject, -32602, 'Invalid params', 'empty interjection')
      } else {
        chat.agent.fail(
          interject,
          -32601,
          'Method not found',
          'unknown ACP extension method: x.ai/interject'
        )
      }

      await tick()
      expect(chat.methods()).toEqual([PROMPT, INTERJECT])

      if (failure === 'rpc-unsupported') {
        await vi.waitFor(async () => {
          expect(
            await chat.adapter.readOptions({ sessionId: HOST_TEST_SESSION, fence: 1 })
          ).toMatchObject({ steering: 'queue' })
        })
      }

      await chat.finish('end_turn')
      const next = await chat.request(PROMPT, 1)
      expect(next.params).toEqual({
        sessionId: SESSION,
        prompt: [{ type: 'text', text }],
        _meta: expect.objectContaining({ promptId: expect.any(String) })
      })
      chat.agent.reply(next, { stopReason: 'end_turn' })
      await eventually(async () => {
        expect(await chat.submissions(draft)).toMatchObject([{ dispatchState: 'accepted' }])
      })
      expect(chat.methods()).toEqual([PROMPT, INTERJECT, PROMPT])
    }
  )

  it('degrades to queue with 0 session/cancel frames when handshake probe reports _x.ai/interject unsupported', async () => {
    const chat = await openGrokChat({ probeUnsupported: true })
    expect(
      await chat.adapter.readOptions({ sessionId: HOST_TEST_SESSION, fence: 1 })
    ).toMatchObject({ steering: 'queue' })
    expect(chat.adapter.steeringMode?.(HOST_TEST_SESSION)).toBe('queue')

    const text = 'Wait for the current turn to end.'
    const draft = await chat.steerCard(text)
    await tick()
    expect(chat.methods()).toEqual([PROMPT])

    await chat.finish('end_turn')
    const next = await chat.request(PROMPT, 1)
    expect(next.params).toMatchObject({
      sessionId: SESSION,
      prompt: [{ type: 'text', text }]
    })
    chat.agent.reply(next, { stopReason: 'end_turn' })
    await eventually(async () => {
      expect(await chat.submissions(draft)).toMatchObject([{ dispatchState: 'accepted' }])
    })
    expect(chat.methods()).toEqual([PROMPT, PROMPT])
  })
})
