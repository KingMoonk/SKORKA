import type { AuthenticatedRuntimeChannelOpener } from '../control/remote-runtime-authenticated-channel'
import type { PairedRuntimeConnection } from '../pairing/paired-runtime-connection'
import type { RemoteTransportStatus } from './remote-transport-status'

export type TailnetPeerIdentity = {
  nodeId: string
  dnsName: string
  tailnetIp: string
  tailnetIps: readonly string[]
  userLogin?: string
  userDisplayName?: string
  userId?: string
  tags?: readonly string[]
  hostname: string
  os?: string
  online: boolean
  lastSeenIso?: string
  keyExpiryIso?: string
}

export type TailnetSelfIdentity = {
  nodeId: string
  dnsName: string
  tailnetIps: readonly string[]
  userLogin?: string
  userDisplayName?: string
  tailnetName?: string
  backendState: string
}

export type TailnetAdmissionIdentity = {
  verifiedBy: 'tailscale-whois' | 'pairing-key' | 'unverified'
  isSelfOwner: boolean
  userLogin?: string
  nodeId?: string
  dnsName?: string
  tailnetIp?: string
  tags?: readonly string[]
}

export type RemoteTransportKind = 'tailscale' | 'direct-lan'

export type RemoteTransportProvider = {
  readonly kind: RemoteTransportKind
  getStatus(): Promise<RemoteTransportStatus>
  subscribeStatus(listener: (status: RemoteTransportStatus) => void): () => void
  discoverPeers(): Promise<readonly TailnetPeerIdentity[]>
  resolvePeerByAddress(address: string): Promise<TailnetPeerIdentity | null>
  resolveSocketPeer(
    remoteAddress: string,
    remotePort: number
  ): Promise<TailnetAdmissionIdentity | null>
  openChannel(
    connection: PairedRuntimeConnection,
    clientCapabilities: readonly string[]
  ): AuthenticatedRuntimeChannelOpener
  dispose?(): void | Promise<void>
}

export type PeerAttachmentKind = 'image' | 'video' | 'audio' | 'pdf' | 'file'

export type PeerAttachmentTransferDescriptor = {
  attachmentId: string
  name: string
  mimeType: string
  byteLength: number
  sha256Hex?: string
  kind: PeerAttachmentKind
}

/** Platform-agnostic cancellation hook (avoids DOM AbortSignal in shared contracts). */
export type PeerAttachmentCancellation = {
  readonly cancelled: boolean
  onCancel?: (listener: () => void) => () => void
}

export type PeerAttachmentTransferProgress = {
  attachmentId: string
  transferredBytes: number
  totalBytes: number
}

export type PeerAttachmentByteRange = {
  offset: number
  length?: number
}

export type PeerAttachmentChunk = {
  offset: number
  bytes: Uint8Array<ArrayBufferLike>
  eof: boolean
}

export type PeerAttachmentUploadRequest = {
  peer: PairedRuntimeConnection
  descriptor: Omit<PeerAttachmentTransferDescriptor, 'attachmentId'> & {
    attachmentId?: string
  }
  source: Uint8Array<ArrayBufferLike> | AsyncIterable<Uint8Array<ArrayBufferLike>>
  chunkByteLength?: number
  onProgress?: (progress: PeerAttachmentTransferProgress) => void
  cancellation?: PeerAttachmentCancellation
}

export type PeerAttachmentUploadResult = {
  descriptor: PeerAttachmentTransferDescriptor
  deduplicated?: boolean
}

export type PeerAttachmentRangeReadRequest = {
  peer: PairedRuntimeConnection
  attachmentId: string
  range: PeerAttachmentByteRange
  expectedSha256Hex?: string
  cancellation?: PeerAttachmentCancellation
}

export type PeerAttachmentRangeReadResult = {
  descriptor: PeerAttachmentTransferDescriptor
  chunk: PeerAttachmentChunk
}

export type PeerAttachmentDownloadRequest = {
  peer: PairedRuntimeConnection
  attachmentId: string
  range?: PeerAttachmentByteRange
  chunkByteLength?: number
  expectedSha256Hex?: string
  onProgress?: (progress: PeerAttachmentTransferProgress) => void
  cancellation?: PeerAttachmentCancellation
}

export type PeerAttachmentDownloadStream = {
  descriptor: PeerAttachmentTransferDescriptor
  chunks: AsyncIterable<PeerAttachmentChunk>
}

export type PeerAttachmentDownloadResult = {
  descriptor: PeerAttachmentTransferDescriptor
  bytes: Uint8Array<ArrayBufferLike>
}

export type PeerAttachmentTransferClient = {
  statAttachment(
    peer: PairedRuntimeConnection,
    attachmentId: string
  ): Promise<PeerAttachmentTransferDescriptor | null>
  uploadAttachment(request: PeerAttachmentUploadRequest): Promise<PeerAttachmentUploadResult>
  readAttachmentRange(
    request: PeerAttachmentRangeReadRequest
  ): Promise<PeerAttachmentRangeReadResult>
  streamAttachment(request: PeerAttachmentDownloadRequest): Promise<PeerAttachmentDownloadStream>
  downloadAttachment(request: PeerAttachmentDownloadRequest): Promise<PeerAttachmentDownloadResult>
}
