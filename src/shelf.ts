import { decode } from 'nostr-tools/nip19'

export const OFFICIAL_PUBLISHER = 'npub1585q0hkkqts2k3xkgq9jqys0zg9y4kc6taxdlsj7kkjhdhpezg6stfe8ag'
const decoded = decode(OFFICIAL_PUBLISHER)
if (decoded.type !== 'npub') throw Error('Invalid publisher npub')

export const shelf = {
  publisher: OFFICIAL_PUBLISHER,
  author: decoded.data,
} as const
