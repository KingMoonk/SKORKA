import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import {
  agentSessionFailureFact,
  type SubmissionRejectionFact
} from '../../../shared/agent-session/failures/agent-session-failure'
import { agentSessionFailureWords } from '../../../shared/agent-session/failures/agent-session-failure-words'
import type { AgentJournalItemIdentity } from '../../../shared/agent-session/journal/agent-session-journal-identity'
import type { InitializeResponse } from '../generated/acp-protocol.generated'
import type { AcpDialect } from '../acp-dialects/acp-dialect'
import type { AcpStructuredConnection } from '../process/acp-structured-connection'
import { AcpAgentError } from '../transport/acp-errors'
import type {
  AcpSteerMode,
  AcpStructuredTurnsDeps,
  AcpTurnSend
} from './acp-turn-dispatch-contract'

type Steer = { send: AcpTurnSend; mode: AcpSteerMode | 'wait' }
// Real OMP answers _session/steering with promptRequired 2-22 ms before session/prompt settles.
// Give an ending turn a 1.5 s grace (~70x margin) to finish as success before cancelling a stuck turn.
export const ACP_PROMPT_REQUIRED_GRACE_MS = 1_500
const steeringReply = lazyZodSchema(() =>
  z.looseObject({ outcome: z.enum(['injected', 'promptRequired', 'failed']) })
)

/** Resolve the steering session id from initialize metadata or an extension route probe. */
export async function resolveAcpSteeringSessionId(
  connection: Pick<AcpStructuredConnection, 'kept' | 'requestExtension'>,
  dialect: AcpDialect,
  initialized: InitializeResponse,
  sessionId: string
): Promise<string | undefined> {
  if (dialect.sessionSteering?.(initialized) === true) {
    return sessionId
  }
  const steering = dialect.steeringExtension
  if (!steering) {
    return undefined
  }
  if (!steering.probe || connection.kept) {
    return sessionId
  }
  try {
    await connection.requestExtension(steering.probe.method, steering.probe.params, 2_000)
    return sessionId
  } catch (error) {
    return error instanceof AcpAgentError && steering.probe.lacksRoute(error)
      ? undefined
      : sessionId
  }
}

/** The provider keeps custody from admission through injection or the next prompt. */
export class AcpPendingSteers {
  readonly unsettled = new Set<string>()
  private readonly queue: Steer[] = []
  private inFlight: AcpTurnSend | null = null
  private promptRequiredTimer: ReturnType<typeof setTimeout> | null = null
  private stopped = 0
  private ended = false
  private steeringUnsupported = false

  constructor(
    private readonly deps: Pick<
      AcpStructuredTurnsDeps,
      'connection' | 'steeringSessionId' | 'dialect' | 'settle' | 'agentName'
    >,
    private readonly turns: {
      /** A prompt runs, or a model command owns the prompt slot. */
      busy: () => boolean
      joinableTurn: () => AgentJournalItemIdentity | null
      start: (send: AcpTurnSend) => void
      cancel: () => void
      canPromptSteer?: () => boolean
      launchPromptSteer?: (send: AcpTurnSend) => void
      /** Remaining ms to defer a promptRequired cancel while the active turn still has live work. */
      liveWorkWaitMs?: () => number
      onSettled: () => void
    }
  ) {}

  get held(): boolean {
    return this.queue.length > 0 || this.inFlight !== null
  }

  get canInject(): boolean {
    return this.activeSteeringSessionId !== undefined
  }

  private get activeSteeringSessionId(): string | undefined {
    return this.steeringUnsupported ? undefined : this.deps.steeringSessionId
  }

  requeue(send: AcpTurnSend): void {
    if (!this.ended) {
      this.queue.unshift({ send, mode: 'wait' })
    }
  }

  submit(send: AcpTurnSend, steer: AcpSteerMode): void {
    // Concurrent-prompt dialects steer via session/prompt; unsupported providers wait without cancelling.
    const mode =
      this.deps.dialect?.promptSteers === true
        ? 'wait'
        : this.activeSteeringSessionId === undefined
          ? steer === 'cancel'
            ? 'cancel'
            : 'wait'
          : steer
    this.queue.push({ send, mode })
    if (mode === 'cancel' && this.turns.busy()) {
      this.turns.cancel()
    } else {
      this.advance()
    }
  }

  advance(): void {
    const next = this.queue[0]
    if (!next || this.inFlight || this.ended) {
      return
    }
    if (!this.turns.busy()) {
      this.clearPromptRequiredTimer()
      this.queue.shift()
      this.turns.start(next.send)
    } else if (this.turns.canPromptSteer?.()) {
      this.clearPromptRequiredTimer()
      this.queue.shift()
      this.turns.launchPromptSteer?.(next.send)
    } else if (next.mode === 'cancel') {
      this.clearPromptRequiredTimer()
      this.turns.cancel()
    } else if (next.mode !== 'wait') {
      const turn = this.turns.joinableTurn()
      const sessionId = this.activeSteeringSessionId
      if (turn && sessionId !== undefined) {
        const request = this.steeringRequest(sessionId, next.send)
        if (!request) {
          next.mode = 'wait'
          return
        }
        this.queue.shift()
        this.inFlight = next.send
        void this.inject(next.send, next.mode, request, turn)
      }
    }
  }

  accept(clientMessageId: string, turn?: AgentJournalItemIdentity): void {
    if (this.unsettled.delete(clientMessageId)) {
      this.deps.settle({
        clientMessageId,
        providerIdentity: { provider: 'orca', clientMessageId },
        ...(turn ? { answeredInTurn: { turn, via: 'steer' } } : {})
      })
    }
  }

  unknown(clientMessageId: string, reason: string): void {
    if (this.unsettled.delete(clientMessageId)) {
      this.deps.settle({ clientMessageId, state: 'unknown', reason })
    }
  }

  reject(clientMessageId: string, fact: SubmissionRejectionFact): void {
    if (this.unsettled.delete(clientMessageId)) {
      this.deps.settle({
        clientMessageId,
        state: 'rejected',
        ...agentSessionFailureWords(fact, { surface: 'rejection', agentName: this.deps.agentName })
      })
    }
  }

  stop(): boolean {
    this.stopped += 1
    this.clearPromptRequiredTimer()
    return this.withdraw(agentSessionFailureFact('cancelled', { neverReachedAgent: true }))
  }

  end(reason: string, recycled = false): void {
    this.ended = true
    this.clearPromptRequiredTimer()
    this.withdraw(
      agentSessionFailureFact(
        recycled ? 'notDelivered' : 'providerExited',
        recycled ? { neverReachedAgent: true } : undefined
      )
    )
    if (this.inFlight) {
      this.unknown(this.inFlight.clientMessageId, reason)
      this.inFlight = null
    }
  }

  private withdraw(fact: SubmissionRejectionFact): boolean {
    const withdrawn = this.queue.splice(0)
    for (const { send } of withdrawn) {
      this.reject(send.clientMessageId, fact)
    }
    return withdrawn.length > 0
  }

  private steeringRequest(
    sessionId: string,
    send: AcpTurnSend
  ): { method: string; params: unknown } | null {
    const ext = this.deps.dialect?.steeringExtension
    return ext
      ? ext.request(sessionId, send)
      : { method: '_session/steering', params: { sessionId, prompt: send.prompt } }
  }

  private async inject(
    send: AcpTurnSend,
    mode: 'mail' | 'steer',
    request: { method: string; params: unknown },
    turn: AgentJournalItemIdentity
  ): Promise<void> {
    const stop = this.stopped
    const { clientMessageId } = send
    const ext = this.deps.dialect?.steeringExtension
    let outcome: 'injected' | 'promptRequired' | 'failed' | 'unknown' = 'unknown'
    try {
      const raw = await this.deps.connection.requestExtension(request.method, request.params)
      const parsed = ext ? ext.response(raw) : steeringReply.safeParse(raw).data?.outcome
      if (parsed !== undefined) {
        outcome = parsed
      } else if (mode === 'mail') {
        outcome = 'failed'
      }
    } catch (error) {
      if (error instanceof AcpAgentError) {
        if (ext ? ext.isUnsupportedError?.(error) : error.code === -32601) {
          this.steeringUnsupported = true
        }
        // Only the agent's own refusal proves the send was not injected; a lost reply may have been.
        outcome = 'failed'
      } else {
        outcome = 'unknown'
      }
    }
    if (this.inFlight !== send) {
      return
    }
    this.inFlight = null
    if (outcome === 'injected') {
      this.accept(clientMessageId, turn)
    } else if (outcome === 'unknown') {
      // Resending could deliver it twice.
      this.unknown(clientMessageId, 'ACP steering delivery could not be confirmed')
    } else if (stop !== this.stopped) {
      this.reject(
        clientMessageId,
        agentSessionFailureFact('cancelled', { neverReachedAgent: true })
      )
    } else {
      // Keep the same submission ahead of newer steers; degrade refused steers to queue without cancelling.
      const entry: Steer = { send, mode: 'wait' }
      this.queue.unshift(entry)
      this.advance()
      if (
        mode === 'steer' &&
        outcome === 'promptRequired' &&
        !this.ended &&
        this.queue[0] === entry
      ) {
        this.armPromptRequiredCancel(entry)
      }
      this.turns.onSettled()
      return
    }
    this.advance()
    this.turns.onSettled()
  }

  private armPromptRequiredCancel(entry: Steer, delay = ACP_PROMPT_REQUIRED_GRACE_MS): void {
    this.clearPromptRequiredTimer()
    this.promptRequiredTimer = setTimeout(() => {
      this.promptRequiredTimer = null
      if (this.ended || this.queue[0] !== entry) {
        return
      }
      // Defer cancel while an open tool call or recent session/update proves the turn is still live.
      const waitMs = this.turns.liveWorkWaitMs?.() ?? 0
      if (waitMs > 0) {
        this.armPromptRequiredCancel(entry, waitMs)
        return
      }
      entry.mode = 'cancel'
      this.advance()
    }, delay)
  }

  private clearPromptRequiredTimer(): void {
    clearTimeout(this.promptRequiredTimer ?? undefined)
    this.promptRequiredTimer = null
  }
}
