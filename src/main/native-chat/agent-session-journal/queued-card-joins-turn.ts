/** Whether a waiting card may be handed into the turn that is already running. */
export function queuedCardJoinsRunningTurn(input: {
  deliveryMode: 'queue' | 'steer' | undefined
  mail: boolean
  /** False where the provider can only take a new message by cancelling its prompt. */
  mailJoinsTurn: boolean | undefined
}): boolean {
  if (!input.mail) {
    return input.deliveryMode === 'steer'
  }
  // Explicit queue holds mail until the turn ends. Steer, the default, joins only an inject provider.
  return input.deliveryMode !== 'queue' && input.mailJoinsTurn !== false
}
