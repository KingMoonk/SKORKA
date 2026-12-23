import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import type { AcpSessionSteering, AcpSteeringOutcome } from './acp-steering-dialect'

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

/** Undefined when the reply proves nothing. */
export function grokInterjectOutcome(reply: unknown): AcpSteeringOutcome | undefined {
  const parsed = interjectResponseSchema.safeParse(reply)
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
  return INTERJECT_REFUSED_STATUSES.has(result.status) ? 'failed' : undefined
}

// Releases without `_x.ai/interject` answer method-not-found, which holds the send for the turn's end.
export const GROK_SESSION_STEERING: AcpSessionSteering = {
  supported: () => true,
  steer: async (connection, sessionId, { prompt, clientMessageId }) => {
    const text = prompt
      .flatMap((block) => (block.type === 'text' ? [block.text] : []))
      .join('\n')
      .trim()
    // Grok rejects empty interjections; a prompt without text waits for the next session/prompt.
    if (!text) {
      return 'failed'
    }
    return grokInterjectOutcome(
      await connection.requestExtension('_x.ai/interject', {
        sessionId,
        text,
        interjectionId: clientMessageId,
        content: prompt
      })
    )
  }
}
