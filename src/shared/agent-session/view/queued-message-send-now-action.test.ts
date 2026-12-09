import { expect, it } from 'vitest'
import { queuedMessageCardSendNowAction } from './queued-message-send-now-action'

const card = { hold: 'turn' as const }

it('offers Steer now only when the provider can inject', () => {
  expect(queuedMessageCardSendNowAction(card, true, false)).toBe('steer')
  expect(queuedMessageCardSendNowAction(card, false, false)).toBe('send')
})

it('keeps a queue-only card queued instead of interrupting', () => {
  expect(queuedMessageCardSendNowAction(card, true, true)).toBeNull()
  expect(queuedMessageCardSendNowAction(card, true, true)).not.toBe('interrupt')
})
