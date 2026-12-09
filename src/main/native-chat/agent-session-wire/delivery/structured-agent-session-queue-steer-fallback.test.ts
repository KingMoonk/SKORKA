import { afterEach, describe, expect, it } from 'vitest'
import { AGENT_JOURNAL_THREAD_SCOPE } from '../../../../shared/agent-session/journal/agent-session-journal-types'
import { CLAUDE_STRUCTURED_AGENT } from '../../../claude/structured/claude-structured-agent-definition'
import { CODEX_STRUCTURED_AGENT } from '../../../codex/structured/launch/codex-structured-agent-definition'
import { queuedCardJoinsRunningTurn } from '../../agent-session-journal/queued-card-joins-turn'
import {
  HOST_TEST_NOW as NOW,
  HOST_TEST_SESSION as SESSION,
  HOST_TEST_THREAD as THREAD
} from '../host/testing/structured-agent-session-host-test-data.test-fixture'
import { eventually } from '../host/testing/structured-agent-session-queued-message-rig-provider.test-fixture'
import {
  createQueuedMessageTestRig,
  type QueuedMessageTestRig
} from '../host/testing/structured-agent-session-queued-message-rig.test-fixture'

let rig: QueuedMessageTestRig | undefined
afterEach(async () => {
  await rig?.dispose()
  rig = undefined
})

async function queueModeRig(): Promise<QueuedMessageTestRig> {
  rig = await createQueuedMessageTestRig({
    agent: 'claude',
    wrapAdapter: (adapter) => ({
      ...adapter,
      steeringMode: () => 'queue'
    })
  })
  return rig
}

async function startRunningTurn(current: QueuedMessageTestRig, turnId: string): Promise<void> {
  const first = await current.workingSend()
  await current.settleAccepted(first, turnId)
  current
    .providerEvents()
    .appendItem(
      { provider: 'claude', sessionId: THREAD, uuid: turnId },
      { kind: 'turn', turnId, state: 'running' },
      { turnScope: AGENT_JOURNAL_THREAD_SCOPE }
    )
  await current.host.flushStreamedEvents(SESSION)
}

async function finishRunningTurn(current: QueuedMessageTestRig, turnId: string): Promise<void> {
  current
    .providerEvents()
    .appendItem(
      { provider: 'claude', sessionId: THREAD, uuid: turnId },
      { kind: 'turn', turnId, state: 'completed', outcome: 'success', completedAt: NOW },
      { turnScope: AGENT_JOURNAL_THREAD_SCOPE }
    )
  await current.host.flushStreamedEvents(SESSION)
}

function card(current: QueuedMessageTestRig, messageId: string) {
  return current.host
    .collaboratorsForTests()
    .sessions.get(SESSION)!
    .journal.queuedMessages.get(messageId)
}

/** The drain shares the session lane, so this runs after a claim that was already scheduled. */
async function settledLane(current: QueuedMessageTestRig): Promise<void> {
  await current.host.collaboratorsForTests().serialize(SESSION, async () => {})
}

it('holds a steer for a queue-mode provider until the turn ends, without interruptTurn', async () => {
  const current = await queueModeRig()
  await startRunningTurn(current, 'turn-1')
  const before = current.dispatch.mock.calls.length

  const reply = await current.send('check the failing test').result
  expect(reply).toMatchObject({ ok: true, value: { queued: { state: 'waiting' } } })
  if (!reply.ok || !('queued' in reply.value)) {
    throw new Error('expected the steer to queue')
  }
  await settledLane(current)

  expect(current.interruptTurn).not.toHaveBeenCalled()
  expect(current.dispatch.mock.calls).toHaveLength(before)
  expect(await card(current, reply.value.queued.messageId)).toMatchObject({
    state: 'waiting',
    deliveryMode: 'queue'
  })

  await finishRunningTurn(current, 'turn-1')
  await eventually(() => expect(current.dispatch.mock.calls).toHaveLength(before + 1))
  expect(current.dispatch.mock.calls[before]![0].body.blocks).toContainEqual({
    type: 'text',
    text: 'check the failing test'
  })
  expect(current.interruptTurn).not.toHaveBeenCalled()
})

it('keeps Send now queued for a queue-mode provider until the turn ends', async () => {
  const current = await queueModeRig()
  await startRunningTurn(current, 'turn-1')
  const queued = await current.send('run the suite', 'queue-if-active').result
  if (!queued.ok || !('queued' in queued.value)) {
    throw new Error('expected the follow-up to queue')
  }
  const before = current.dispatch.mock.calls.length

  expect(await current.sendNow(queued.value.queued.messageId)).toMatchObject({
    ok: true,
    value: { queued: { messageId: queued.value.queued.messageId } }
  })
  await settledLane(current)

  expect(current.interruptTurn).not.toHaveBeenCalled()
  expect(current.dispatch.mock.calls).toHaveLength(before)
  expect(await card(current, queued.value.queued.messageId)).toMatchObject({
    state: 'waiting',
    deliveryMode: 'queue'
  })

  await finishRunningTurn(current, 'turn-1')
  await eventually(() => expect(current.dispatch.mock.calls).toHaveLength(before + 1))
  expect(current.interruptTurn).not.toHaveBeenCalled()
})

describe('steer mail falls back to the turn boundary', () => {
  it('joins a running turn only for steer mail on an inject provider', () => {
    expect(CLAUDE_STRUCTURED_AGENT.capabilities.steering).toBe('inject')
    expect(CODEX_STRUCTURED_AGENT.capabilities.steering).toBe('inject')
    expect(
      queuedCardJoinsRunningTurn({ deliveryMode: 'steer', mail: true, mailJoinsTurn: true })
    ).toBe(true)
    expect(
      queuedCardJoinsRunningTurn({ deliveryMode: undefined, mail: true, mailJoinsTurn: true })
    ).toBe(true)
    expect(
      queuedCardJoinsRunningTurn({ deliveryMode: 'queue', mail: true, mailJoinsTurn: true })
    ).toBe(false)
    expect(
      queuedCardJoinsRunningTurn({ deliveryMode: 'steer', mail: true, mailJoinsTurn: false })
    ).toBe(false)
  })

  it('still lets a person steer join, and holds a person queue, whatever the mail rule says', () => {
    expect(
      queuedCardJoinsRunningTurn({ deliveryMode: 'steer', mail: false, mailJoinsTurn: false })
    ).toBe(true)
    expect(
      queuedCardJoinsRunningTurn({ deliveryMode: 'queue', mail: false, mailJoinsTurn: true })
    ).toBe(false)
  })
})
