import { randomBytes } from 'node:crypto'
import type {
  AgentMessageExternalPerson,
  AgentMessageSource
} from '../../../shared/agent-session/journal/agent-session-message-source'

export const EXTERNAL_PEER_TAG = 'external_peer_message'

export type WrappedExternalPeerMessage = Readonly<{
  nonce: string
  wrappedText: string
  externalPerson: AgentMessageExternalPerson
}>

function escapeAttribute(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
}

/** Neutralize any opening or closing external_peer_message tags inside untrusted text so it
 *  cannot break out of the server-minted nonce boundary. */
export function sanitizeExternalPeerBody(untrustedText: string): string {
  return untrustedText.replace(
    /<(\/?)\s*external_peer_message\b([^>]*)>/gi,
    (_match, slash: string, attrs: string) => `&lt;${slash}${EXTERNAL_PEER_TAG}${attrs}&gt;`
  )
}

/** Wraps untrusted peer text inside a server-minted random per-delivery nonce envelope.
 *  Callers can never supply or predict the nonce. */
export function wrapExternalPeerMessage(input: {
  text: string
  sender: {
    login: string
    displayName?: string
    nodeId?: string
    dnsName?: string
  }
  verifiedBy: string
  attachmentNames?: readonly string[]
}): WrappedExternalPeerMessage {
  const nonce = randomBytes(16).toString('hex')
  const externalPerson: AgentMessageExternalPerson = {
    login: input.sender.login.trim(),
    ...(input.sender.displayName?.trim() ? { displayName: input.sender.displayName.trim() } : {}),
    ...(input.sender.nodeId?.trim() ? { nodeId: input.sender.nodeId.trim() } : {}),
    ...(input.sender.dnsName?.trim() ? { dnsName: input.sender.dnsName.trim() } : {}),
    verifiedBy: input.verifiedBy.trim() || 'unverified'
  }
  const attrs: string[] = [
    `nonce="${nonce}"`,
    `sender_login="${escapeAttribute(externalPerson.login)}"`
  ]
  if (externalPerson.displayName) {
    attrs.push(`sender_name="${escapeAttribute(externalPerson.displayName)}"`)
  }
  if (externalPerson.nodeId) {
    attrs.push(`node="${escapeAttribute(externalPerson.nodeId)}"`)
  }
  if (externalPerson.dnsName) {
    attrs.push(`dns_name="${escapeAttribute(externalPerson.dnsName)}"`)
  }
  attrs.push(`verified_by="${escapeAttribute(externalPerson.verifiedBy)}"`)
  if (input.attachmentNames && input.attachmentNames.length > 0) {
    attrs.push(`attachments="${escapeAttribute(input.attachmentNames.join(', '))}"`)
  }

  const sanitizedBody = sanitizeExternalPeerBody(input.text)
  const wrappedText = [
    `<${EXTERNAL_PEER_TAG} ${attrs.join(' ')}>`,
    sanitizedBody,
    `</${EXTERNAL_PEER_TAG}>`
  ].join('\n')

  return { nonce, wrappedText, externalPerson }
}

export function buildExternalPersonMessageSource(
  person: AgentMessageExternalPerson
): AgentMessageSource {
  return {
    kind: 'agent',
    senders: [
      {
        party: {
          address: `peer:${person.login}`,
          terminalHandle: null,
          orcaSessionId: null
        },
        name: person.displayName ?? person.login,
        ...(person.dnsName || person.nodeId ? { host: person.dnsName ?? person.nodeId } : {})
      }
    ],
    orchestration: null,
    externalPerson: person
  }
}
