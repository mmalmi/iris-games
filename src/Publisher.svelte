<script lang="ts">
  import Avatar from '@iris/svelte-ui/Avatar.svelte'
  import FavoriteStar from '@iris/svelte-ui/FavoriteStar.svelte'
  import Name from '@iris/svelte-ui/Name.svelte'
  import SocialDistanceBadge from '@iris/svelte-ui/SocialDistanceBadge.svelte'
  import { DEFAULT_IMGPROXY_SETTINGS } from '@iris/svelte-ui/imgproxy'
  import { coolName, publisherLabel } from './profile-name'
  import {
    badgeDistance,
    emptyRelationship,
    explicitPublisherName,
    hasSocialBadge,
    socialBadgeTitle,
    type PublisherProfile,
    type PublisherRelationship,
  } from './publisher-trust'

  interface Props {
    pubkey: string
    profile?: PublisherProfile | null
    relationship?: PublisherRelationship | null
    guest?: boolean
    own?: boolean
    fallback?: string
    size?: number
    suffix?: string
    favorite?: boolean
    class?: string
  }

  let {
    pubkey,
    profile = null,
    relationship: suppliedRelationship = null,
    guest = false,
    own = false,
    fallback = '',
    size = 20,
    suffix = '',
    favorite = false,
    class: className = '',
  }: Props = $props()

  // Route external profile pictures through Iris imgproxy only (matches CSP img-src).
  const imgProxy = { ...DEFAULT_IMGPROXY_SETTINGS, enabled: true, fallbackToOriginal: false }

  const explicitName = $derived(explicitPublisherName(profile, fallback))
  const fallbackName = $derived(coolName(pubkey))
  const name = $derived(publisherLabel(pubkey, profile, fallback))
  const relationship = $derived(own ? emptyRelationship(pubkey, pubkey, false) : suppliedRelationship)
  const distance = $derived(relationship ? badgeDistance(relationship) : null)
  const showBadge = $derived(relationship ? hasSocialBadge(relationship) : false)
  const badgeTitle = $derived(relationship ? socialBadgeTitle(relationship) : '')
  const badgeSize = $derived(Math.max(11, Math.min(16, Math.round(size * 0.56))))
</script>

<span
  class={`publisher ${className}`.trim()}
  class:has-badge={showBadge}
  style={`--pub-size:${size}px;`}
  data-publisher={guest ? undefined : pubkey}
  title={guest ? 'Guest host' : undefined}
>
  <span class="pub-avatar">
    <Avatar
      {pubkey}
      profile={profile ?? null}
      {name}
      fallbackName={name}
      {size}
      saturation={62}
      lightness={58}
      {imgProxy}
      loadOriginalIfProxyFails={false}
      class="pub-face"
    />
    {#if showBadge && relationship}
      <SocialDistanceBadge
        {distance}
        followedByFriends={relationship.friendsCount}
        muted={relationship.muted}
        overmuted={relationship.overmuted}
        size={badgeSize}
        title={badgeTitle}
        class="pub-badge"
      />
    {/if}
  </span>
  <span class="pub-name" dir="auto">
    <Name
      {pubkey}
      profile={null}
      name={explicitName || undefined}
      {fallbackName}
      class="pub-label"
    />
  </span>
  {#if favorite}<FavoriteStar favorite />{/if}
  {#if suffix}<span class="pub-sep" aria-hidden="true">·</span><span class="pub-suffix">{suffix}</span>{/if}
</span>

<style>
  .publisher {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
    max-width: 100%;
    vertical-align: middle;
  }
  .pub-avatar {
    position: relative;
    display: inline-grid;
    place-items: center;
    width: var(--pub-size, 20px);
    height: var(--pub-size, 20px);
    flex: 0 0 auto;
    border-radius: 999px;
    background: linear-gradient(145deg, #252847, #14162b);
    box-shadow:
      inset 0 0 0 1px #ffffff24,
      0 1px 4px #04051280;
    line-height: 1;
  }
  .pub-avatar :global(.pub-face) {
    width: var(--pub-size, 20px);
    height: var(--pub-size, 20px);
    border-radius: 999px;
    display: block;
  }
  .pub-avatar :global(.iris-minidenticon.pub-face) {
    background: transparent;
  }
  .pub-avatar :global(.iris-minidenticon.pub-face img) {
    image-rendering: pixelated;
  }
  .pub-avatar :global(.pub-badge) {
    position: absolute;
    top: -3px;
    right: -3px;
    box-shadow:
      0 0 0 1.8px var(--pub-ring, #181a2b),
      0 1px 4px #040512a6;
    transition: box-shadow 0.18s;
  }
  .publisher :global(.iris-favorite-star) {
    line-height: 1;
    flex: 0 0 auto;
  }
  .pub-avatar :global(.iris-social-distance-badge.pub-badge.self),
  .pub-avatar :global(.iris-social-distance-badge.pub-badge.following) {
    background: linear-gradient(145deg, #3ec1ff, #0a84ff);
    color: #ffffff;
  }
  .pub-avatar :global(.iris-social-distance-badge.pub-badge.trusted) {
    background: linear-gradient(145deg, #ffd45e, #d49412);
    color: #1a1204;
  }
  .pub-avatar :global(.iris-social-distance-badge.pub-badge.friend) {
    background: linear-gradient(145deg, #a6acc9, #727896);
    color: #ffffff;
  }
  .pub-avatar :global(.iris-social-distance-badge.pub-badge.warning) {
    background: linear-gradient(145deg, #ffae2b, #d67a00);
    color: #191003;
  }
  .pub-avatar :global(.iris-social-distance-badge.pub-badge.muted) {
    background: linear-gradient(145deg, #ff6363, #df3030);
    color: #ffffff;
  }
  .pub-name {
    display: inline-flex;
    align-items: center;
    min-width: 0;
    overflow: hidden;
  }
  .pub-name :global(.pub-label) {
    max-width: 100%;
  }
  .pub-sep {
    flex: 0 0 auto;
    opacity: 0.55;
  }
  .pub-suffix {
    flex: 0 0 auto;
    white-space: nowrap;
    opacity: 0.82;
  }
</style>
