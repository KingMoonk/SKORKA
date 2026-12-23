export {
  TAILSCALE_DARWIN_SOCKET_PATHS,
  TAILSCALE_POSIX_SOCKET_PATHS,
  TAILSCALE_WINDOWS_NAMED_PIPE,
  TAILSCALE_WINDOWS_TCP_LOCALAPI,
  createNodeLocalApiHttpTransport,
  createNodeTailscaleCliRunner,
  createTailscaleLocalApiClient,
  defaultTailscaleCliCandidates,
  defaultTailscaleLocalApiTargets,
  formatTailscaleWhoisAddr,
  mapTailscaleBackendState,
  type TailscaleCliRunner,
  type TailscaleLocalApiClient,
  type TailscaleLocalApiClientOptions,
  type TailscaleLocalApiHttpResponse,
  type TailscaleLocalApiHttpTransport,
  type TailscaleLocalApiTarget,
  type TailscaleRawPeer,
  type TailscaleRawStatus,
  type TailscaleRawUserProfile,
  type TailscaleStatusSnapshot,
  type TailscaleWhoisNode,
  type TailscaleWhoisResult,
  type WatchIpnHealthOptions
} from './tailscale-localapi-client'

export {
  classifyTailnetWhoisAdmission,
  createTailscaleIdentityProvider,
  extractSelfOwnershipContext,
  parseTailnetPeers,
  parseTailnetSelfIdentity,
  type TailnetSelfOwnershipContext,
  type TailscaleIdentityProvider,
  type TailscaleIdentityProviderOptions
} from './tailscale-identity-provider'

export {
  createTailscaleTransportProvider,
  type DirectChannelOpenerFactory,
  type TailscaleTransportProvider,
  type TailscaleTransportProviderOptions
} from './tailscale-transport-provider'

export {
  disposeActiveTailscaleTransport,
  getActiveTailscaleTransport,
  getOrCreateActiveTailscaleTransport,
  mapTailscaleStatusToRelayDetail,
  setActiveTailscaleTransport
} from './active-tailscale-transport'

export {
  createPeerAttachmentCancellationFromAbortSignal,
  createTailscalePeerAttachmentClient,
  type PeerAttachmentRpcCallOptions,
  type PeerAttachmentRpcCaller,
  type TailscalePeerAttachmentClientOptions
} from './tailscale-peer-attachment-client'

export {
  TAILNET_PEER_MESSAGING_PORT,
  createTailnetPeerMessagingListener,
  refreshTailnetPeerMessaging,
  setTailnetPeerMessagingRefresh,
  tailnetPeerMessagingBindHost,
  type TailnetPeerMessagingListener
} from './tailnet-peer-messaging-listener'

export {
  createPeerMessagingHttpHandler,
  createPeerMessagingHttpServer,
  PEER_MESSAGING_ROUTE_PREFIX,
  type AdmittedPeerSender,
  type InboundPeerMessageEvent,
  type PeerMessagingHttpOptions,
  type PeerMessagingHttpRouteHandler
} from './peer-messaging-http'
