import { expect, it } from 'vitest'
import { queuedMessageCardSendNow } from './NativeChatQueuedMessageSendNow'

const card = { hold: 'turn' as const }

it('says Steer now for a native steer and never Interrupt & send for a queue provider', () => {
  expect(queuedMessageCardSendNow(card, true, false)?.label).toBe('Steer now')
  expect(queuedMessageCardSendNow(card, true, true)).toBeNull()
})
