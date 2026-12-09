import { PEER_MEDIA_SCHEME } from '../../../shared/plugins/media/peer-media-url'

/** Declared before app ready alongside plugin-image; kept apart from the handler graph. */
export const PEER_MEDIA_CUSTOM_SCHEME: Electron.CustomScheme = {
  scheme: PEER_MEDIA_SCHEME,
  privileges: { standard: true, secure: true, stream: true, corsEnabled: true }
}
