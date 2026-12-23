import { describe, expect, it, vi } from 'vitest'
import { GROK_SESSION_STEERING, grokInterjectOutcome } from './grok-steering'

describe('Grok interject steering', () => {
  it('maps interject replies to steering outcomes', () => {
    expect(grokInterjectOutcome({ result: { status: 'queued' } })).toBe('injected')
    expect(grokInterjectOutcome({ result: { status: 'injected' }, error: null })).toBe('injected')
    expect(grokInterjectOutcome({ result: { status: 'refused' } })).toBe('failed')
    expect(grokInterjectOutcome({ result: { status: 'queued', refusal: 'busy' } })).toBe('failed')
    expect(grokInterjectOutcome({ result: null, error: 'no session' })).toBe('failed')
    expect(grokInterjectOutcome({ result: { status: 'later' } })).toBeUndefined()
    expect(grokInterjectOutcome({})).toBeUndefined()
  })

  it('sends text prompts and holds prompts without text', async () => {
    const requestExtension = vi.fn(async () => ({ result: { status: 'accepted' } }))
    const connection = { requestExtension }
    const image = { type: 'image' as const, data: 'AAAA', mimeType: 'image/png' }

    await expect(
      GROK_SESSION_STEERING.steer(connection, 'session-1', {
        clientMessageId: 'message-1',
        prompt: [{ type: 'text', text: ' first ' }, image, { type: 'text', text: 'second' }]
      })
    ).resolves.toBe('injected')
    expect(requestExtension).toHaveBeenCalledWith('_x.ai/interject', {
      sessionId: 'session-1',
      text: 'first \nsecond',
      interjectionId: 'message-1',
      content: [{ type: 'text', text: ' first ' }, image, { type: 'text', text: 'second' }]
    })

    requestExtension.mockClear()
    await expect(
      GROK_SESSION_STEERING.steer(connection, 'session-1', {
        clientMessageId: 'message-2',
        prompt: [image]
      })
    ).resolves.toBe('failed')
    expect(requestExtension).not.toHaveBeenCalled()
  })
})
