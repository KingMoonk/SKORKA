import { z } from 'zod'
import { lazyZodSchema } from '../../../../shared/schema/lazy-zod-schema'

const salvaged = lazyZodSchema(() => z.unknown().optional())

/** Stored shape of optional `AgentMessageSource.externalPerson` provenance. */
export const storedExternalPerson = lazyZodSchema(() =>
  z.object({
    login: salvaged,
    displayName: salvaged,
    nodeId: salvaged,
    dnsName: salvaged,
    verifiedBy: salvaged
  })
)
