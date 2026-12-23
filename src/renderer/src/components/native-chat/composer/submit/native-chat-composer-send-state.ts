import type { NativeChatFollowUpBehavior } from '../../../../../../shared/native-chat/input/composer/native-chat-follow-up-behavior'
import type { NativeChatComposerImageAttachment } from '../../attachments/chips/native-chat-image-attachment'
import type { NativeChatStructuredComposerTransport } from './native-chat-structured-composer-transport'
import type { AgentType } from '../../../../../../shared/agent-status/contracts/agent-status-types'
import { nativeChatImageSendBlock } from '../../attachments/chips/native-chat-image-reattach'
import {
  isStructuredAgentSessionHostCommand,
  structuredAgentSessionCommandChangesConversation
} from '../../../../../../shared/agent-session/view/structured-agent-session-composer'
import type { Translate } from '../../../../i18n/use-translate'
import { translate } from '@/i18n/i18n'

/** What a plain Send does while a turn is running. */
export type NativeChatRunningTurnSendMode = 'steer' | 'queue' | 'interrupt'

/** A `queue` provider stays Queue: labeling that steer Interrupt would offer a cancel. */
export function nativeChatRunningTurnSendMode(input: {
  isWorking: boolean
  /** What the chord would do when it differs from a plain send. */
  alternateSend?: NativeChatFollowUpBehavior
  /** Provider steering is `queue`: a mid-turn steer cancels the turn. */
  steerInterrupts: boolean
  /** No structured follow-up host, such as a TUI session. */
  interruptOnly?: boolean
  /** Plain send when the chord would not differ, such as a waiting command. */
  plainSend?: NativeChatFollowUpBehavior
}): NativeChatRunningTurnSendMode | null {
  if (!input.isWorking) {
    return null
  }
  // The chord steers only when a plain send queues.
  if (input.alternateSend === 'steer' || input.plainSend === 'queue') {
    return 'queue'
  }
  // Plain send steers. Native inject is Steer; a queue capability must not read Interrupt.
  if (input.alternateSend === 'queue' || input.plainSend === 'steer') {
    return input.steerInterrupts ? 'queue' : 'steer'
  }
  if (input.steerInterrupts) {
    return 'queue'
  }
  return input.interruptOnly ? 'interrupt' : 'steer'
}

const RUNNING_TURN_LABELS = {
  queue: ['components.native-chat.composer.previewQueue', 'Queue'],
  steer: ['components.native-chat.composer.previewSteer', 'Steer'],
  interrupt: ['components.native-chat.composer.previewInterrupt', 'Interrupt'],
  'steer-queued': ['components.native-chat.composer.previewSteerQueued', 'Steer queued']
} as const

/** Catalog key and English fallback for a running-turn send label. */
export function nativeChatRunningTurnLabel(
  mode: NativeChatRunningTurnSendMode | 'steer-queued' | null | undefined
): readonly [string, string] | null {
  return mode ? RUNNING_TURN_LABELS[mode] : null
}

/** The label on Send while a turn runs, hiding a queue provider's cancelling chord. */
export function nativeChatComposerShownSendMode(input: {
  isWorking: boolean
  editing: boolean
  steerInterrupts: boolean
  alternateSend?: NativeChatFollowUpBehavior
  harnessQueues: boolean
  interruptOnly: boolean
  steerPreview: NativeChatFollowUpBehavior | 'steer-queued' | null
  sendDisabled: boolean
}): {
  mode: NativeChatRunningTurnSendMode | 'steer-queued' | null
  chord: boolean
  interruptChord: boolean
} {
  const running =
    input.isWorking && !input.editing
      ? nativeChatRunningTurnSendMode({
          isWorking: true,
          alternateSend: input.harnessQueues ? 'steer' : input.alternateSend,
          steerInterrupts: input.steerInterrupts,
          interruptOnly: input.interruptOnly
        })
      : null
  // A queue provider's steer chord cancels the turn, so the resting Queue label stays.
  const interruptChord =
    input.isWorking &&
    input.steerInterrupts &&
    (input.steerPreview === 'steer' || input.steerPreview === 'steer-queued')
  const chord =
    running !== null &&
    input.steerPreview !== null &&
    !interruptChord &&
    (input.steerPreview === 'steer-queued' || !input.sendDisabled)
  const mode =
    running === null
      ? null
      : !chord || input.steerPreview === null
        ? running
        : input.steerPreview === 'steer'
          ? 'steer'
          : input.steerPreview
  return { mode, chord, interruptChord }
}

export type NativeChatComposerSendState = {
  /** Why Send is disabled, when the user can do something about it. */
  sendBlockedReason: string | null
  /** Nothing may be sent yet: an upload, a paste being saved, or the host holds it. */
  sendHeld: boolean
  /** This draft's Send was taken and is still going out (its side chat opening): Send shows it. */
  sendPending: boolean
  /** The draft holds text or images, so a running turn can still take a send. */
  hasDraft: boolean
  sendButtonDisabled: boolean
  /** While the agent works: what Cmd/Ctrl+Enter would do instead of a plain send, when it differs. */
  alternateSend: NativeChatFollowUpBehavior | undefined
  /** Cmd/Ctrl+Enter on an empty composer sends the head queued card now: into the running turn, or with none running (a paused queue after Stop), as its own. */
  chordSteersHead: boolean
  /** Steering is `queue`: a mid-turn steer would cancel, so the send mode stays Queue. */
  steerInterrupts: boolean
  /** The agent's guess at the next prompt, shown in place of the placeholder of an empty, idle composer. */
  promptSuggestion: string | undefined
}

/** What the composer's Send/Stop button offers now, and whether it can be pressed. */
export function nativeChatComposerSendState(
  input: {
    agent: AgentType
    draft: string
    messageDelivery: boolean
    imageAttachments: readonly NativeChatComposerImageAttachment[]
    pastedTextSaving: boolean
    disabled: boolean
    structuredTransport:
      | Pick<
          NativeChatStructuredComposerTransport,
          | 'sendOut'
          | 'sendBlockedReason'
          | 'threadGoal'
          | 'sendFollowUp'
          | 'harnessSwitch'
          | 'steerInterrupts'
          | 'optionSnapshot'
          | 'mcpPanel'
          | 'promptSuggestion'
        >
      | undefined
    editSession: { canSave: boolean } | undefined
    isWorking: boolean
    canStop: boolean
    /** The draft is an Orca command such as /resume, which runs without the agent. */
    orcaCommand?: boolean
    /** Goal mode submits the draft as an objective, which starts work. */
    goalMode?: boolean
    /** A picked bot chat that can't take the message, or isn't checked yet: Send waits. */
    mentionHold?: boolean
    /** Why the picked bot chat holds Send, shown on hover. */
    mentionHoldReason?: string
    /** The draft is a side question and a fork from this chat is opening: Send waits on it. */
    sideChatOpening?: boolean
    /** The draft is the side question whose Send is opening that fork: Send shows it going out. */
    sideChatSent?: boolean
  },
  t?: Translate
): NativeChatComposerSendState {
  const { structuredTransport: transport } = input
  const imageBlock = nativeChatImageSendBlock(input.imageAttachments, t)
  const sideChatHold = input.sideChatOpening === true && !input.editSession
  const sendPending = sideChatHold && input.sideChatSent === true
  const localHold =
    input.pastedTextSaving ||
    input.disabled ||
    imageBlock.holdsSend ||
    input.mentionHold === true ||
    sideChatHold
  const hostHold = transport?.sendBlockedReason !== undefined
  const sendHeld = localHold || hostHold
  // Like Enter, a held host still takes commands that start no turn.
  const runsWhileHostHolds =
    input.orcaCommand === true ||
    (transport !== undefined &&
      !input.messageDelivery &&
      input.goalMode !== true &&
      input.imageAttachments.length === 0 &&
      isStructuredAgentSessionHostCommand(
        input.draft,
        transport.threadGoal !== undefined,
        input.agent,
        transport.optionSnapshot,
        transport.mcpPanel !== undefined
      ) &&
      !structuredAgentSessionCommandChangesConversation(input.draft, input.agent))
  const draftHeld = localHold || (hostHold && !runsWhileHostHolds)
  // A draft left in a read-only chat must not hide Stop.
  const hasDraft =
    !(transport && input.disabled) &&
    (input.draft.trim() !== '' || input.imageAttachments.length > 0)
  // Like Enter, a typed draft sends while the agent works; only an empty one offers Stop.
  const sendButtonDisabled = input.editSession
    ? sendHeld || !input.editSession.canSave
    : input.isWorking && !hasDraft
      ? !input.canStop
      : draftHeld || !hasDraft
  // The send's own resolver, so the hint withdraws wherever Cmd/Ctrl+Enter would send no differently.
  const switchesAgent = transport?.harnessSwitch?.pickedTargetSelection !== undefined
  const followUp = switchesAgent
    ? { action: 'queue' as const, offersChoice: false }
    : transport?.sendFollowUp
  const alternateSend: NativeChatFollowUpBehavior | undefined =
    input.messageDelivery && !input.editSession && followUp?.offersChoice
      ? followUp.action === 'queue'
        ? 'steer'
        : 'queue'
      : undefined
  const translateText = t ?? translate
  return {
    // The host's reason labels Send only while it holds this draft.
    sendBlockedReason:
      (sideChatHold
        ? translateText('components.native-chat.fork.pending', 'Forking this chat…')
        : null) ??
      imageBlock.reason ??
      (input.pastedTextSaving
        ? translateText('components.native-chat.composer.pasteSaving', 'Saving pasted text…')
        : null) ??
      (input.mentionHold === true
        ? (input.mentionHoldReason ??
          translateText(
            'components.native-chat.composer.mentionChecking',
            "Checking the bot's chat…"
          ))
        : null) ??
      (hostHold && !runsWhileHostHolds ? transport?.sendBlockedReason : null) ??
      null,
    sendHeld,
    sendPending,
    hasDraft,
    sendButtonDisabled,
    alternateSend,
    // Steers the head card in either follow-up mode, or when idle (paused queue); off where the chord offers no choice.
    chordSteersHead:
      input.messageDelivery &&
      !input.editSession &&
      (alternateSend !== undefined || !input.isWorking),
    steerInterrupts: transport?.steerInterrupts === true,
    promptSuggestion:
      input.draft === '' &&
      input.imageAttachments.length === 0 &&
      !input.isWorking &&
      !input.disabled &&
      transport?.sendOut !== true &&
      !input.editSession &&
      input.goalMode !== true
        ? (transport?.promptSuggestion?.text ?? undefined)
        : undefined
  }
}
