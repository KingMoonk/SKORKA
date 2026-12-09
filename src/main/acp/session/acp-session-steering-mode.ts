import { isAcpReadySession, type AcpStructuredChild } from './children/acp-structured-child'

/** An open permission or question card. Mail occupancy is not this. */
function acpSessionSteeringPromptBlocked(session: AcpStructuredChild | null | undefined): boolean {
  return (
    isAcpReadySession(session) &&
    session.spec.dialect.promptSteers === true &&
    session.prompts.size > 0
  )
}

/** Negotiated inject support. An open permission card and mail already in flight do not narrow this. */
export function acpSessionSteeringRoute(
  session: AcpStructuredChild | null | undefined
): 'inject' | 'queue' {
  return isAcpReadySession(session) && session.turns.steersMail ? 'inject' : 'queue'
}

/** One mail at a time, and no inject while a permission or question card is open.
 *  A person's steer reads the route, so neither hold is stamped onto the card. */
export function acpSessionSteeringMode(
  session: AcpStructuredChild | null | undefined,
  preparingMail: number | undefined
): 'inject' | 'queue' {
  return acpSessionSteeringRoute(session) === 'inject' &&
    isAcpReadySession(session) &&
    session.turns.running &&
    !session.turns.holdsSteers &&
    !preparingMail &&
    !acpSessionSteeringPromptBlocked(session)
    ? 'inject'
    : 'queue'
}
