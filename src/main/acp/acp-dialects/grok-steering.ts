import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import type { AcpSteeringExtension } from './acp-dialect'

const interjectResponseSchema = lazyZodSchema(() =>
  z.union([
    z.looseObject({
      error: z.null().optional(),
      result: z.looseObject({
        status: z.string(),
        refusal: z.string().nullish()
      })
    }),
    z.looseObject({ result: z.null(), error: z.string() })
  ])
)
const INTERJECT_ACCEPTED_STATUSES = new Set(['queued', 'injected', 'accepted'])
const INTERJECT_REFUSED_STATUSES = new Set(['refused', 'rejected', 'failed'])

export const grokSteeringExtension: AcpSteeringExtension = {
  probe: {
    method: '_x.ai/interject',
    params: {},
    lacksRoute: (error) => error.code === -32601
  },
  request: (sessionId, send) => {
    const text = send.prompt
      .flatMap((block) => (block.type === 'text' ? [block.text] : []))
      .join('\n')
      .trim()
    // Grok rejects empty interjections; queue non-text prompts for the next session/prompt.
    if (!text) {
      return null
    }
    return {
      method: '_x.ai/interject',
      params: {
        sessionId,
        text,
        interjectionId: send.clientMessageId,
        content: send.prompt
      }
    }
  },
  response: (value) => {
    const parsed = interjectResponseSchema.safeParse(value)
    if (!parsed.success) {
      return undefined
    }
    const { result } = parsed.data
    if (!result || result.refusal) {
      return 'failed'
    }
    if (INTERJECT_ACCEPTED_STATUSES.has(result.status)) {
      return 'injected'
    }
    if (INTERJECT_REFUSED_STATUSES.has(result.status)) {
      return 'failed'
    }
    return undefined
  },
  isUnsupportedError: (error) => error.code === -32601
}
