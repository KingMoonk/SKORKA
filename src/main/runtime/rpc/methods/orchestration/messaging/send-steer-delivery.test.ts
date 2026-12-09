import { afterEach, describe, expect, it, vi } from 'vitest'
import { AGENT_JOURNAL_THREAD_SCOPE } from '../../../../../../shared/agent-session/journal/agent-session-journal-types'
import { agentJournalSubmissionKey } from '../../../../../../shared/agent-session/journal/agent-session-journal-item-key'
import { setStructuredAgentSessionHost } from '../../../../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import {
  HOST_TEST_NOW,
  HOST_TEST_SESSION,
  HOST_TEST_THREAD
} from '../../../../../native-chat/agent-session-wire/host/testing/structured-agent-session-host-test-data.test-fixture'
import {
  createQueuedMessageTestRig,
  type QueuedMessageTestRig
} from '../../../../../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig.test-fixture'
import { eventually } from '../../../../../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig-provider.test-fixture'
import { createRootDispatch } from '../../../../orchestration/db/root-dispatch-test-fixture'
import { OrchestrationStructuredMailboxPointerDelivery } from '../../../../orchestration/mailbox/structured-pointer/structured-mailbox-pointer-delivery'
import { createStructuredMailboxPointerHost } from '../../../../orchestration/mailbox/structured-pointer/structured-mailbox-pointer-host'
import { structuredMailboxCustody } from '../../../../orchestration/mailbox/routing/structured-session-mail-target'
import type { RpcContext } from '../../../core'
import { createOrchestrationRpcHarness } from '../rpc-test-harness'

const CHAT_ASSIGNEE = `orca_session_id:${HOST_TEST_SESSION}`
const MARKER = 'P41_STEER_MARKER'

type Admitted = { joinsRunningTurn: boolean; text: string }

async function providerTurn(
  rig: QueuedMessageTestRig,
  id: string,
  state: 'running' | 'completed',
  agent: 'codex' | 'claude'
) {
  const journal = rig.host.collaboratorsForTests().sessions.get(HOST_TEST_SESSION)!.journal
  const fence = rig.host.deps.store.getConversation(HOST_TEST_SESSION)?.currentFence ?? 1
  const turnId = `turn-of-${id}`
  await journal.appendItem(
    agent === 'claude'
      ? { provider: 'claude', sessionId: HOST_TEST_THREAD, uuid: turnId }
      : { provider: 'codex', threadId: HOST_TEST_THREAD, turnId, ordinal: 0 },
    {
      kind: 'turn',
      turnId,
      startedAt: HOST_TEST_NOW,
      userItemId: agentJournalSubmissionKey(id),
      ...(state === 'running' ? { state } : { state, completedAt: HOST_TEST_NOW })
    },
    { fence, turnScope: AGENT_JOURNAL_THREAD_SCOPE }
  )
}

function wireStructuredDelivery(
  db: ReturnType<ReturnType<typeof createOrchestrationRpcHarness>['setup']>['db'],
  runtime: ReturnType<ReturnType<typeof createOrchestrationRpcHarness>['setup']>['runtime'],
  rig: QueuedMessageTestRig,
  mailboxHandle: string
) {
  const delivery = new OrchestrationStructuredMailboxPointerDelivery({
    getDb: () => db,
    getMessageWaiters: () => undefined,
    resolveStructuredTarget: (handle) => {
      const custody = structuredMailboxCustody(handle, db)
      return typeof custody === 'object' ? custody : null
    },
    getCliCommand: () => 'orca',
    senderSnapshot: () => ({ name: null, agent: null }),
    host: createStructuredMailboxPointerHost()
  })
  vi.spyOn(runtime, 'notifyMessageArrived').mockImplementation((handle) => {
    void delivery.deliverForHandle(handle)
  })
  const unsub = rig.host.subscribeStatus({
    id: 'test-mail-wake',
    emit: (event) => {
      if (
        event.type === 'status' &&
        event.session.sessionId === HOST_TEST_SESSION &&
        event.session.status !== 'working'
      ) {
        void delivery.deliverForHandle(mailboxHandle)
      }
    }
  })
  return unsub
}

describe('orchestration.send steer delivery', () => {
  const harness = createOrchestrationRpcHarness()
  let rig: QueuedMessageTestRig | null = null
  const cleanups: (() => void)[] = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      cleanups.pop()?.()
    }
    setStructuredAgentSessionHost(null)
    if (rig) {
      await rig.dispose()
      rig = null
    }
    harness.cleanup()
    vi.restoreAllMocks()
  })

  async function startWorking(options: { agent?: 'claude'; queueOnly?: true }): Promise<{
    admitted: Admitted[]
    to: string
    working: string
    agent: 'codex' | 'claude'
    ctx: RpcContext
  }> {
    const admitted: Admitted[] = []
    const agent = options.agent === 'claude' ? 'claude' : 'codex'
    rig = await createQueuedMessageTestRig({
      restartable: true,
      ...(options.agent ? { agent: options.agent } : {}),
      hostDeps: {
        onMessageAdmitted: (message) => {
          admitted.push({
            joinsRunningTurn: message.joinsRunningTurn,
            text: JSON.stringify(message.body)
          })
        }
      },
      ...(options.queueOnly
        ? {
            wrapAdapter: (scripted) => {
              scripted.steeringMode = () => 'queue'
              return scripted
            }
          }
        : {})
    })
    setStructuredAgentSessionHost(rig.host)
    const { db, runtime, ctx } = harness.setup()
    const dispatch = createRootDispatch(db, db.createTask({ spec: 'steer mail' }).id, CHAT_ASSIGNEE)
    const to = `dispatch:${dispatch.id}`
    cleanups.push(wireStructuredDelivery(db, runtime, rig, to))
    const working = await rig.workingSend()
    await rig.settleAccepted(working, 'working')
    await providerTurn(rig, working, 'running', agent)
    await eventually(() =>
      expect(rig!.host.readStatusSummary(HOST_TEST_SESSION)?.status).toBe('working')
    )
    admitted.length = 0
    return { admitted, to, working, agent, ctx }
  }

  async function sendMail(ctx: RpcContext, to: string, delivery?: 'steer' | 'queue') {
    return harness.call(
      'orchestration.send',
      {
        from: 'term_coord',
        to,
        subject: 'Mid turn',
        body: MARKER,
        ...(delivery ? { delivery } : {})
      },
      ctx
    )
  }

  it.each(['codex', 'claude'] as const)(
    'default steer joins a running %s turn and never interrupts it',
    async (agent) => {
      const started = await startWorking(agent === 'claude' ? { agent: 'claude' } : {})
      const receipt = await sendMail(started.ctx, started.to)
      expect(receipt).toMatchObject({ mailDelivery: 'steer' })
      expect(receipt).not.toHaveProperty('interrupt')
      await eventually(() => {
        expect(JSON.stringify(rig!.dispatch.mock.calls)).toContain(MARKER)
        expect(
          started.admitted.some((row) => row.text.includes(MARKER) && row.joinsRunningTurn)
        ).toBe(true)
      })
      expect(rig!.interruptTurn).not.toHaveBeenCalled()
      expect(rig!.host.readStatusSummary(HOST_TEST_SESSION)?.status).toBe('working')
    }
  )

  it('forwards an explicit steer the same way', async () => {
    const started = await startWorking({})
    const receipt = await sendMail(started.ctx, started.to, 'steer')
    expect(receipt).toMatchObject({ mailDelivery: 'steer' })
    await eventually(() => expect(JSON.stringify(rig!.dispatch.mock.calls)).toContain(MARKER))
    expect(rig!.interruptTurn).not.toHaveBeenCalled()
  })

  it('holds explicit queue until the turn ends on an inject provider', async () => {
    const started = await startWorking({})
    const receipt = await sendMail(started.ctx, started.to, 'queue')
    expect(receipt).toMatchObject({ mailDelivery: 'queue' })
    expect(receipt).not.toHaveProperty('interrupt')
    await eventually(async () => {
      const drafts = await rig!.drafts()
      expect(drafts).toHaveLength(1)
      expect(drafts[0]).toMatchObject({ state: 'waiting' })
    })
    expect(JSON.stringify(rig!.dispatch.mock.calls)).not.toContain(MARKER)
    expect(rig!.interruptTurn).not.toHaveBeenCalled()
    await providerTurn(rig!, started.working, 'completed', 'codex')
    await eventually(() => {
      expect(JSON.stringify(rig!.dispatch.mock.calls)).toContain(MARKER)
      expect(
        started.admitted.some((row) => row.text.includes(MARKER) && row.joinsRunningTurn)
      ).toBe(false)
    })
    expect(rig!.interruptTurn).not.toHaveBeenCalled()
  })

  it('degrades default steer to the turn boundary on a queue-only provider', async () => {
    const started = await startWorking({ queueOnly: true })
    const receipt = await sendMail(started.ctx, started.to)
    expect(receipt).toMatchObject({ mailDelivery: 'queue' })
    expect(receipt).not.toHaveProperty('interrupt')
    await eventually(async () => {
      expect(await rig!.drafts()).toHaveLength(1)
    })
    expect(JSON.stringify(rig!.dispatch.mock.calls)).not.toContain(MARKER)
    expect(rig!.interruptTurn).not.toHaveBeenCalled()
    await providerTurn(rig!, started.working, 'completed', 'codex')
    await eventually(() => expect(JSON.stringify(rig!.dispatch.mock.calls)).toContain(MARKER))
    expect(started.admitted.some((row) => row.text.includes(MARKER) && row.joinsRunningTurn)).toBe(
      false
    )
    expect(rig!.interruptTurn).not.toHaveBeenCalled()
  })

  it('keeps --interrupt as its own stop, never implied by steer', async () => {
    const started = await startWorking({})
    const receipt = await harness.call(
      'orchestration.send',
      {
        from: 'term_coord',
        to: started.to,
        subject: 'Stop',
        body: MARKER,
        interrupt: true
      },
      started.ctx
    )
    expect(receipt).toMatchObject({ interrupt: 'stop requested' })
    expect(receipt).not.toHaveProperty('mailDelivery')
    await eventually(() =>
      expect(rig!.interruptTurn).toHaveBeenCalledWith({
        sessionId: HOST_TEST_SESSION,
        turnId: `turn-of-${started.working}`,
        fence: 1
      })
    )
  })
})
