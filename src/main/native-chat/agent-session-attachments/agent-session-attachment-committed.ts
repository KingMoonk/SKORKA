// A path is a chat attachment only when it is a committed file inside the store. A symlink that
// resolves outside the store, a missing file, and any path the store parser rejects are not.
import { lstat, realpath } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { AGENT_SESSION_ATTACHMENT_MAX_BYTES } from '../../../shared/agent-session/agent-session-attachments'
import { parseAgentSessionAttachmentStorePath } from './agent-session-attachment-references'

export type StoreAttachmentRead =
  | { kind: 'ok'; uploadId: string; name: string; size: number }
  | { kind: 'outside' }
  | { kind: 'missing'; name: string }
  | { kind: 'too-large'; name: string }

export async function readStoreAttachment(
  rootDir: string,
  filePath: string
): Promise<StoreAttachmentRead> {
  const stored = parseAgentSessionAttachmentStorePath(rootDir, filePath)
  if (!stored || !isAbsolute(filePath)) {
    return { kind: 'outside' }
  }
  let root: string
  try {
    root = await realpath(rootDir)
  } catch {
    return { kind: 'missing', name: stored.name }
  }
  let info: Awaited<ReturnType<typeof lstat>> | null = null
  try {
    info = await lstat(filePath)
  } catch {
    info = null
  }
  let real: string | null = null
  try {
    real = info?.isFile() ? await realpath(filePath) : null
  } catch {
    real = null
  }
  if (!info?.isFile() || real !== join(root, stored.uploadId, stored.name)) {
    return { kind: 'missing', name: stored.name }
  }
  if (info.size > AGENT_SESSION_ATTACHMENT_MAX_BYTES) {
    return { kind: 'too-large', name: stored.name }
  }
  return { kind: 'ok', uploadId: stored.uploadId, name: stored.name, size: info.size }
}
