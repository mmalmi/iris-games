import { coolName } from '@iris/svelte-ui/profile'
import { explicitPublisherName, type PublisherProfile } from './publisher-trust'

export { coolName }

export function hasExplicitPublisherName(profile?: PublisherProfile | null, fallback = ''): boolean {
  return Boolean(explicitPublisherName(profile, fallback))
}

export function publisherLabel(
  pubkey: string,
  profile?: PublisherProfile | null,
  fallback = '',
): string {
  return explicitPublisherName(profile, fallback) || coolName(pubkey)
}
