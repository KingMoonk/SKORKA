import { agentSessionAttachmentUploadDestination } from '../../../shared/agent-session/agent-session-attachments'

/** A chat or item id, or a peer-mail upload that is not tied to a chat yet. */
export type AgentSessionAttachmentUploadDestination = string | { readonly peerMail: true }

export function attachmentUploadStartParams(
  destination: AgentSessionAttachmentUploadDestination,
  file: { name: string; byteLength: number }
) {
  if (typeof destination === 'string') {
    return { ...agentSessionAttachmentUploadDestination(destination), ...file }
  }
  return { peerMail: true as const, ...file }
}
