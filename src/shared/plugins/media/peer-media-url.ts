/** Local custom scheme for Chromium Range-capable playback of committed peer/session attachments. */
export const PEER_MEDIA_SCHEME = 'orca-peer-media'

const UPLOAD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type PeerMediaReference = Readonly<{
  uploadId: string
  name: string
}>

export function isValidPeerMediaSegment(name: string): boolean {
  return (
    name.length > 0 &&
    name !== '.' &&
    name !== '..' &&
    name !== '.upload.part' &&
    !name.includes('/') &&
    !name.includes('\\') &&
    !name.includes('\0')
  )
}

export function peerMediaAttachmentUrl(uploadId: string, name: string): string {
  return `${PEER_MEDIA_SCHEME}://attachment/${uploadId.toLowerCase()}/${encodeURIComponent(name)}`
}

export function parsePeerMediaUrl(url: string): PeerMediaReference | null {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  if (parsed.protocol !== `${PEER_MEDIA_SCHEME}:` || parsed.hostname !== 'attachment') {
    return null
  }
  const parts = parsed.pathname.split('/').filter(Boolean)
  if (parts.length !== 2) {
    return null
  }
  const [rawUploadId, rawName] = parts
  if (!rawUploadId || !rawName || !UPLOAD_ID_RE.test(rawUploadId)) {
    return null
  }
  let name: string
  try {
    name = decodeURIComponent(rawName)
  } catch {
    return null
  }
  if (!isValidPeerMediaSegment(name)) {
    return null
  }
  return { uploadId: rawUploadId.toLowerCase(), name }
}

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.m4v': 'video/x-m4v',
  '.ogv': 'video/ogg',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.json': 'application/json; charset=utf-8'
}

export function inferPeerMediaMimeType(name: string): string {
  const dot = name.lastIndexOf('.')
  if (dot <= 0) {
    return 'application/octet-stream'
  }
  const ext = name.slice(dot).toLowerCase()
  return MIME_BY_EXTENSION[ext] ?? 'application/octet-stream'
}
