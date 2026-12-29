<script module lang="ts">
  import type { Listing } from './haps'
  import type { LiveStreamListing } from './live/directory'
  import type { FriendPresence } from './presence'

  type ProfilePageSnapshot = {
    listings: Listing[]
    livePresence: FriendPresence | null
    streams: LiveStreamListing[]
  }

  const MAX_PROFILE_CACHE = 60
  const profilePageCache = new Map<string, ProfilePageSnapshot>()

  function readProfileCache(pk: string): ProfilePageSnapshot | undefined {
    const entry = profilePageCache.get(pk)
    if (!entry) return undefined
    profilePageCache.delete(pk)
    profilePageCache.set(pk, entry)
    return entry
  }

  function updateProfileCache(pk: string, patch: Partial<ProfilePageSnapshot>) {
    const prev = profilePageCache.get(pk) ?? { listings: [], livePresence: null, streams: [] }
    const next: ProfilePageSnapshot = {
      listings: patch.listings ?? prev.listings,
      livePresence: patch.livePresence !== undefined ? patch.livePresence : prev.livePresence,
      streams: patch.streams ?? prev.streams,
    }
    profilePageCache.delete(pk)
    profilePageCache.set(pk, next)
    if (profilePageCache.size > MAX_PROFILE_CACHE) {
      const oldest = profilePageCache.keys().next().value
      if (oldest !== undefined) profilePageCache.delete(oldest)
    }
  }
</script>

<script lang="ts">
  import { onDestroy, untrack } from 'svelte'
  import { npubEncode } from 'nostr-tools/nip19'
  import Avatar from '@iris/svelte-ui/Avatar.svelte'
  import FavoriteStar from '@iris/svelte-ui/FavoriteStar.svelte'
  import ProxyImg from '@iris/svelte-ui/ProxyImg.svelte'
  import SocialDistanceBadge from '@iris/svelte-ui/SocialDistanceBadge.svelte'
  import TipButton from '@iris/svelte-ui/TipButton.svelte'
  import TipModal from '@iris/svelte-ui/TipModal.svelte'
  import type { ExchangeRateSnapshot } from '@iris/svelte-ui/exchangeRates'
  import { DEFAULT_IMGPROXY_SETTINGS } from '@iris/svelte-ui/imgproxy'
  import { resolveLightningEndpoint, type TipSummary } from '@iris/svelte-ui/tips'
  import CopyLabel from './CopyLabel.svelte'
  import Icon from './Icon.svelte'
  import ProfileMuteMenu from './ProfileMuteMenu.svelte'
  import ProfileConnections from './ProfileConnections.svelte'
  import StableLabel from './StableLabel.svelte'
  import { directoryRelays } from './relays'
  import {
    createGamesTipSigner,
    gamesSharedWallet,
    loadGamesExchangeRates,
    readCachedGamesExchangeRates,
    signAnonymousTip,
    watchGamesTipReceipt,
    watchTipSummary,
  } from './tips'
  import { gameLibrary, listingHref as buildListingHref, profileHref } from './entries'
  import { chatAddress } from './friends'
  import {
    acceptPrivateFriendRequest,
    cancelPrivateFriendRequest,
    friendChatStore,
    removePrivateFriend,
    sendPrivateFriendRequest,
  } from './friend-chat'
  import { discoverAuthorGames, isListingImage, listingImageSource } from './haps'
  import { gameLikes, watchGameLikes } from './game-likes'
  import { profilePath } from './haps-address'
  import { followAuthorStreams } from './live/directory'
  import { hasExplicitPublisherName, publisherLabel } from './profile-name'
  import {
    ensureGraph,
    fetchPublisherContext,
    fetchSubjectFollowList,
    hydrateCached,
    isDirectlyFollowing,
    publisherDirectory,
    relationshipFor,
    socialContextFor,
    watchPublishers,
  } from './publisher-directory'
  import {
    badgeDistance,
    hasSocialBadge,
    isAuthorVisible,
    isHexPubkey,
    socialBadgeTitle,
  } from './publisher-trust'
  import { shelf } from './shelf'
  import { coverStyle, mergeStoreGames, type StoreGame } from './store-catalog'
  import { setFavoriteUser, setRelationsViewer, togglePublicFollow, userRelations } from './user-relations'
  import {
    GAMES_ORIGIN,
    INDEX_ROBOTS,
    NOINDEX_ROBOTS,
    STORE_DESCRIPTION,
    STORE_URL,
    applyPageMeta,
  } from './seo'

  interface Props {
    pubkey: string | null
    viewer: string | null
    catalogGames: readonly StoreGame[]
    saved: readonly string[]
    onOpenStore: () => void
    onOpenListing: (author: string, packageName: string) => void
    onToggleSave: (game: StoreGame) => void
    onSignIn: () => void
    onMessage?: (pubkey: string) => void
  }

  let {
    pubkey,
    viewer,
    catalogGames,
    saved,
    onOpenStore,
    onOpenListing,
    onToggleSave,
    onSignIn,
    onMessage,
  }: Props = $props()

  const imgProxy = { ...DEFAULT_IMGPROXY_SETTINGS, enabled: true, fallbackToOriginal: false }
  const followButtonStates = ['Follow', 'Updating…', 'Following'] as const

  const initialPk = untrack(() => (pubkey && isHexPubkey(pubkey) ? pubkey : null))
  const initialProfileCache = initialPk ? readProfileCache(initialPk) : undefined
  let fetchedListings = $state<Listing[]>(initialProfileCache?.listings ?? [])
  let loadingGames = $state(false)
  let authorLiveStreams = $state<LiveStreamListing[]>(initialProfileCache?.streams ?? [])
  let editing = $state(false)
  let tipModalOpen = $state(false)
  let tipRates = $state<ExchangeRateSnapshot | null>(readCachedGamesExchangeRates())
  let tipSummary = $state<TipSummary>({ totalSats: 0, tipCount: 0, receipts: [] })
  let actionError = $state('')
  let actionNotice = $state('')
  let copiedProfileLink = $state(false)
  let copyTimer: ReturnType<typeof setTimeout> | undefined
  let failedCovers = $state(new Set<string>())
  let fetchAbort: AbortController | undefined

  const validPubkey = $derived(pubkey && isHexPubkey(pubkey) ? pubkey : null)

  function markCoverFailed(url: string) {
    if (failedCovers.has(url)) return
    failedCovers = new Set([...failedCovers, url])
  }

  $effect(() => {
    setRelationsViewer(viewer)
  })

  $effect(() => {
    const pk = validPubkey
    actionError = ''
    actionNotice = ''
    editing = false
    failedCovers = new Set()
    fetchAbort?.abort()
    if (!pk) {
      authorLiveStreams = []
      fetchedListings = []
      loadingGames = false
      return
    }
    const cached = readProfileCache(pk)
    authorLiveStreams = cached?.streams ?? []
    fetchedListings = cached?.listings ?? []
    loadingGames = !cached
    const abort = new AbortController()
    fetchAbort = abort
    const stopStreams = followAuthorStreams(pk, (streams) => {
      if (abort.signal.aborted) return
      authorLiveStreams = streams
      updateProfileCache(pk, { streams })
    })
    void hydrateCached()
    watchPublishers([pk])
    void ensureGraph().then(() => {
      if (abort.signal.aborted) return
      const ctx = socialContextFor(pk, 3)
      const toFetch = [pk, ...ctx.followedBy.pubkeys]
      watchPublishers(toFetch)
      void fetchPublisherContext(toFetch, abort.signal).catch(() => {})
      if (viewer !== pk) {
        void fetchSubjectFollowList(pk, abort.signal).catch(() => {})
      }
    })
    void discoverAuthorGames(abort.signal, pk)
      .then((found) => {
        if (abort.signal.aborted) return
        fetchedListings = found
        updateProfileCache(pk, { listings: found })
      })
      .catch(() => {})
      .finally(() => {
        if (!abort.signal.aborted) loadingGames = false
      })
    return () => {
      stopStreams()
      abort.abort()
    }
  })

  onDestroy(() => {
    fetchAbort?.abort()
    clearTimeout(copyTimer)
  })

  const profile = $derived(validPubkey ? ($publisherDirectory.profiles.get(validPubkey) ?? null) : null)
  const canTipProfile = $derived(Boolean(validPubkey && validPubkey !== viewer && resolveLightningEndpoint(profile)))
  const tipSigner = $derived(createGamesTipSigner(viewer))
  const relationship = $derived(validPubkey ? relationshipFor($publisherDirectory, validPubkey) : null)
  const fallbackPublisher = $derived(validPubkey === shelf.author ? 'Iris Games' : '')
  const displayName = $derived(validPubkey ? publisherLabel(validPubkey, profile, fallbackPublisher) : '')

  $effect(() => {
    tipSummary = { totalSats: 0, tipCount: 0, receipts: [] }
    tipModalOpen = false
    if (!validPubkey || !profile || !resolveLightningEndpoint(profile)) return
    return watchTipSummary(
      { recipientPubkey: validPubkey, profile },
      (next) => { tipSummary = next },
    )
  })

  $effect(() => {
    if (!tipModalOpen && tipSummary.totalSats <= 0) return
    if (tipRates && !tipRates.stale) return
    let active = true
    void loadGamesExchangeRates().then((next) => {
      if (active && next) tipRates = next
    })
    return () => {
      active = false
    }
  })

  const isFallbackName = $derived(Boolean(validPubkey && !hasExplicitPublisherName(profile, fallbackPublisher)))
  const npub = $derived(validPubkey ? npubEncode(validPubkey) : '')
  const isSelf = $derived(Boolean(viewer && validPubkey && viewer === validPubkey))

  $effect(() => {
    if (!authorGames.length) return
    return watchGameLikes(authorGames)
  })

  const following = $derived.by(() => {
    void $publisherDirectory.version
    if (!viewer || !validPubkey || isSelf) return false
    return isDirectlyFollowing(viewer, validPubkey)
  })
  const followPending = $derived(Boolean(validPubkey && $userRelations.followPending.has(validPubkey)))
  const favorite = $derived(Boolean(viewer && validPubkey && !isSelf && $userRelations.favorites.has(validPubkey)))
  const distance = $derived(relationship ? badgeDistance(relationship) : null)
  const showBadge = $derived(relationship ? hasSocialBadge(relationship) : false)
  const badgeTitle = $derived(relationship ? socialBadgeTitle(relationship) : '')

  const socialContext = $derived.by(() => {
    void $publisherDirectory.version
    if (!validPubkey) return { followedBy: { pubkeys: [] as string[], total: 0 }, followsViewer: false }
    return socialContextFor(validPubkey, 3)
  })
  const followedByNames = $derived(
    socialContext.followedBy.pubkeys
      .slice(0, 2)
      .map((key) => publisherLabel(key, $publisherDirectory.profiles.get(key) ?? null)),
  )

  const isFriend = $derived(
    Boolean(viewer && validPubkey && !isSelf && $friendChatStore.viewer === viewer && $friendChatStore.friends.has(validPubkey)),
  )
  const isOutgoingFriend = $derived(
    Boolean(
      viewer &&
        validPubkey &&
        !isSelf &&
        $friendChatStore.viewer === viewer &&
        $friendChatStore.outgoingRequests.some((r) => r.pubkey === validPubkey),
    ),
  )
  const isIncomingFriend = $derived(
    Boolean(
      viewer &&
        validPubkey &&
        !isSelf &&
        $friendChatStore.viewer === viewer &&
        $friendChatStore.incomingRequests.some((r) => r.pubkey === validPubkey),
    ),
  )

  const effectivePresence = $derived.by((): FriendPresence | null => {
    if (!validPubkey || !isFriend) return null
    return $friendChatStore.presence.get(validPubkey) ?? null
  })

  const canDirectMessage = $derived(Boolean(viewer && validPubkey && !isSelf && isFriend && onMessage))
  const socialUrl = $derived(npub ? `https://social.iris.to/${npub}` : '')

  const authorGames = $derived.by((): StoreGame[] => {
    if (!validPubkey) return []
    const existing = catalogGames.filter((g) => g.author === validPubkey)
    const merged = mergeStoreGames(existing, fetchedListings, shelf.author, (author) =>
      relationshipFor($publisherDirectory, author),
    )
    return merged.filter((g) => g.author === validPubkey)
  })

  $effect(() => {
    if (validPubkey) {
      const desc = profile?.about?.trim() || `${displayName} on Iris Games.`
      const canonical = GAMES_ORIGIN + profilePath({ author: validPubkey })
      const authorVisible = $publisherDirectory.graphReady
        ? isAuthorVisible(relationshipFor($publisherDirectory, validPubkey), validPubkey === shelf.author)
        : validPubkey === shelf.author
      applyPageMeta({
        canonical,
        description: desc,
        robots: authorVisible ? INDEX_ROBOTS : NOINDEX_ROBOTS,
        ogTitle: `${displayName} · Iris Games`,
        ogDescription: desc,
        ogUrl: canonical,
      })
    } else {
      applyPageMeta({
        canonical: STORE_URL,
        description: STORE_DESCRIPTION,
        robots: NOINDEX_ROBOTS,
        ogTitle: 'Profile · Iris Games',
        ogDescription: STORE_DESCRIPTION,
        ogUrl: STORE_URL,
      })
    }
  })

  function handleBackToStore(e: MouseEvent) {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return
    e.preventDefault()
    onOpenStore()
  }

  async function copyProfileLink() {
    if (!validPubkey) return
    try {
      await navigator.clipboard.writeText(new URL(profileHref({ author: validPubkey }), location.href).href)
      copiedProfileLink = true
      clearTimeout(copyTimer)
      copyTimer = setTimeout(() => {
        copiedProfileLink = false
      }, 1800)
    } catch {
      /* Clipboard optional. */
    }
  }

  function handleToggleFavorite() {
    if (!viewer || !validPubkey || isSelf) return
    actionError = ''
    const next = !favorite
    setFavoriteUser(viewer, validPubkey, next, displayName)
    actionNotice = next ? 'Added to private favorites (only visible to you).' : 'Removed from favorites.'
  }

  let friendBusy = $state(false)

  async function handleFriendAction() {
    if (!validPubkey || isSelf || friendBusy) return
    if (!viewer) {
      onSignIn()
      return
    }
    actionError = ''
    actionNotice = ''
    friendBusy = true
    try {
      if (isFriend) {
        await removePrivateFriend(viewer, validPubkey)
        actionNotice = 'Removed from friends.'
      } else if (isIncomingFriend) {
        await acceptPrivateFriendRequest(viewer, validPubkey, displayName)
        actionNotice = 'You’re now friends.'
      } else if (isOutgoingFriend) {
        cancelPrivateFriendRequest(viewer, validPubkey)
        actionNotice = 'Friend request canceled.'
      } else {
        const res = await sendPrivateFriendRequest(viewer, validPubkey, displayName)
        actionNotice = res === 'friends' ? 'You’re now friends.' : 'Private friend request sent.'
      }
    } catch (err) {
      actionError = err instanceof Error ? err.message : 'Couldn’t update friend status.'
    } finally {
      friendBusy = false
    }
  }

  async function handleToggleFollow() {
    if (!validPubkey || isSelf) return
    if (!viewer) {
      onSignIn()
      return
    }
    actionError = ''
    actionNotice = ''
    const next = !following
    try {
      await togglePublicFollow(viewer, validPubkey, next, { displayName })
      actionNotice = next ? 'Followed publicly.' : 'Unfollowed.'
    } catch (err) {
      actionError = err instanceof Error ? err.message : 'Couldn’t update follow list.'
    }
  }
</script>

<svelte:head>
  <title>{validPubkey ? `${displayName} · Iris Games` : 'Profile · Iris Games'}</title>
</svelte:head>

<div class="profile-page" data-testid="profile-page">
  <nav class="crumbs" aria-label="Breadcrumb">
    <a href={gameLibrary} onclick={handleBackToStore}><Icon name="left" size={16} />Store</a>
    <span aria-hidden="true">/</span>
    <span aria-current="page">{validPubkey ? displayName : 'Profile'}</span>
  </nav>

  {#if !validPubkey}
    <section class="state-card">
      <h1>Profile unavailable</h1>
      <p role="status">This profile link is invalid.</p>
      <a class="secondary" href={gameLibrary} onclick={handleBackToStore}>Back to Store</a>
    </section>
  {:else}
    <section class="profile-hero" aria-label="Profile">
      <div class="hero-top">
        <div class="avatar-wrap">
          <Avatar
            pubkey={validPubkey}
            {profile}
            name={displayName}
            fallbackName={displayName}
            size={84}
            saturation={62}
            lightness={58}
            {imgProxy}
            loadOriginalIfProxyFails={false}
            class="page-avatar"
          />
          {#if showBadge && relationship && distance !== null}
            <span class="badge-slot" title={badgeTitle}>
              <SocialDistanceBadge
                {distance}
                followedByFriends={relationship.friendsCount}
                muted={relationship.muted}
                overmuted={relationship.overmuted}
                size={22}
                title={badgeTitle}
              />
            </span>
          {/if}
        </div>

        <div class="hero-copy">
          <div class="name-row">
            <h1 class:fallback={isFallbackName}>{displayName}</h1>
            {#if favorite}
              <FavoriteStar favorite />
            {/if}
            {#if viewer && !isSelf}
              {#key viewer + validPubkey}
                <ProfileMuteMenu
                  {viewer}
                  pubkey={validPubkey}
                  {displayName}
                  muted={relationship?.muted ?? false}
                  onResult={(notice, error) => {
                    actionNotice = notice
                    actionError = error
                  }}
                />
              {/key}
            {/if}
          </div>

          <div class="actions">
            {#if isSelf}
              <button type="button" class="primary" data-testid="profile-page-edit" onclick={() => (editing = !editing)}>
                <CopyLabel copied={editing} label="Edit profile" copiedLabel="Cancel edit" />
              </button>
            {:else}
              <button
                type="button"
                class={following ? 'secondary' : 'primary'}
                data-testid="profile-page-follow"
                aria-busy={followPending}
                disabled={followPending}
                onclick={handleToggleFollow}
              >
                <StableLabel
                  active={followPending ? 'Updating…' : following ? 'Following' : 'Follow'}
                  states={followButtonStates}
                />
              </button>
              {#if viewer}
                <button
                  type="button"
                  class="secondary"
                  data-testid="profile-page-friend"
                  disabled={friendBusy}
                  onclick={handleFriendAction}
                >
                  {#if isFriend}
                    Remove friend
                  {:else if isIncomingFriend}
                    Accept friend
                  {:else if isOutgoingFriend}
                    Request sent
                  {:else}
                    Add friend
                  {/if}
                </button>
                <button
                  type="button"
                  class="secondary fav-action-btn"
                  class:active={favorite}
                  data-testid="profile-page-favorite"
                  aria-pressed={favorite}
                  onclick={handleToggleFavorite}
                >
                  <svg
                    class="fav-icon"
                    width="15"
                    height="15"
                    viewBox="0 0 24 24"
                    fill={favorite ? 'currentColor' : 'none'}
                    stroke="currentColor"
                    stroke-width="2"
                    aria-hidden="true"
                  >
                    <path d="m12 3 2.78 5.63L21 9.54l-4.5 4.39L17.56 20 12 17.08 6.44 20l1.06-6.07L3 9.54l6.22-.91Z" />
                  </svg>
                  <CopyLabel copied={favorite} label="Favorite" copiedLabel="Favorited" />
                </button>
              {/if}
              {#if canDirectMessage && onMessage}
                <button type="button" class="secondary chat-action-btn" onclick={() => onMessage(validPubkey)}>
                  <Icon name="chat" size={16} />
                  Message
                </button>
              {:else}
                <a class="secondary chat-action-btn" href={chatAddress(validPubkey)} target="_blank" rel="noopener noreferrer">
                  <Icon name="chat" size={16} />
                  Chat
                </a>
              {/if}
            {/if}
            {#if socialUrl}
              <a class="secondary" href={socialUrl} target="_blank" rel="noopener noreferrer">
                <Icon name="external" size={15} />
                Iris
              </a>
            {/if}
            {#if !isSelf && canTipProfile}
              <TipButton
                totalSats={tipSummary.totalSats}
                tipCount={tipSummary.tipCount}
                rates={tipRates}
                label="Tip"
                onclick={() => { tipModalOpen = true }}
                testId="profile-tip-button"
                class="profile-tip-btn"
              />
            {/if}
          </div>

          <div class="meta-row">
            <button type="button" class="copy-profile-link" onclick={copyProfileLink}>
              <CopyLabel
                copied={copiedProfileLink}
                icon="copy"
                iconSize={14}
                label="Copy profile link"
                copiedLabel="Link copied"
              />
            </button>
            {#if socialContext.followsViewer}
              <span class="pill">Follows you</span>
            {/if}
            {#if followedByNames.length}
              <span class="social-line">
                Followed by {followedByNames.join(', ')}{socialContext.followedBy.total > followedByNames.length
                  ? ` and ${socialContext.followedBy.total - followedByNames.length} others`
                  : ''}
              </span>
            {/if}
          </div>
          {#key validPubkey}
            <ProfileConnections pubkey={validPubkey} />
          {/key}
          {#if profile?.about}
            <p class="about" data-testid="profile-page-about">{profile.about}</p>
          {/if}

          {#each authorLiveStreams as stream (stream.link)}
            <div class="live-row" data-testid="profile-live-stream">
              <span class="live-dot" aria-hidden="true"></span>
              <a href={stream.link}>Live now: {stream.title} — Watch</a>
            </div>
          {/each}

          {#if effectivePresence?.status === 'playing' && effectivePresence.gameName}
            <div class="presence-row">
              <span class="dot" aria-hidden="true"></span>
              {#if effectivePresence.listingPath}
                <a href={effectivePresence.listingPath}>Playing {effectivePresence.gameName}</a>
              {:else}
                <span>Playing {effectivePresence.gameName}</span>
              {/if}
            </div>
          {/if}

          <p
            class="status"
            class:err={Boolean(actionError)}
            role={actionError ? 'alert' : actionNotice ? 'status' : undefined}
            aria-hidden={!actionError && !actionNotice ? 'true' : undefined}
          >
            {actionError || actionNotice}
          </p>
        </div>
      </div>

      {#if isSelf && editing}
        <div class="editor-wrap">
          {#await import('./ProfileEditor.svelte')}
            <p class="editor-loading" role="status">Loading profile editor…</p>
          {:then { default: ProfileEditor }}
            <ProfileEditor
              pubkey={validPubkey}
              onSaved={() => {
                editing = false
                actionNotice = 'Profile updated.'
              }}
              onCancel={() => (editing = false)}
            />
          {:catch}
            <p role="alert">Couldn’t load profile editor.</p>
          {/await}
        </div>
      {/if}
    </section>

    <section class="games-section" aria-label="Published games">
      <div class="section-head">
        <h2>Published games</h2>
        {#if authorGames.length}
          <span class="count">{authorGames.length}</span>
        {/if}
      </div>

      {#if authorGames.length}
        <div class="grid">
          {#each authorGames as game (game.key)}
            {@const listingHref = buildListingHref({ author: game.author, name: game.packageName })}
            {@const isSaved = saved.includes(game.url)}
            {@const likeInfo = $gameLikes.byKey.get(game.key)}
            {@const likeCount = likeInfo?.count ?? 0}
            {@const isLiked = Boolean(likeInfo?.likedByViewer)}
            <article>
              <a
                class="tile"
                href={listingHref}
                aria-label={game.name}
                onclick={(e) => {
                  if (!e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && e.button === 0) {
                    e.preventDefault()
                    onOpenListing(game.author, game.packageName)
                  }
                }}
              >
                {#if game.cover && !failedCovers.has(game.cover)}
                  {#if isListingImage(game.cover)}
                    <span class="cover-slot">
                      <ProxyImg
                        src={listingImageSource(game.cover)}
                        alt=""
                        ariaHidden={true}
                        width={120}
                        height={140}
                        square={true}
                        {imgProxy}
                        loadOriginalIfProxyFails={false}
                        class="cover-img"
                        onError={() => markCoverFailed(game.cover!)}
                      />
                    </span>
                  {:else}
                    <img class="cover-local" alt="" src={game.cover} width="120" height="140" />
                  {/if}
                {:else}
                  {@const art = coverStyle(game.key)}
                  <span
                    class="cover-art"
                    aria-hidden="true"
                    style="background: linear-gradient(145deg, {art.from}, {art.to})"
                  >
                    <svg viewBox="0 0 64 64" width="40" height="40" fill="none">
                      <path
                        d="M32 8 54 20v24L32 56 10 44V20L32 8Z"
                        stroke={art.accent}
                        stroke-width="2.5"
                        fill="rgba(255,255,255,0.06)"
                      />
                      <path d="M10 20 32 32l22-12M32 32v24" stroke={art.accent} stroke-width="2" opacity="0.65" />
                    </svg>
                    <span style="color: {art.accent}">{art.initials}</span>
                  </span>
                {/if}

                <div class="info">
                  <h3>{game.name}</h3>
                  {#if game.description}
                    <p class="blurb">{game.description}</p>
                  {/if}
                  <div class="tags">
                    <span>{game.genre}</span>
                    {#if game.mode}<span>{game.mode}</span>{/if}
                    {#if likeCount > 0}<span class="likes" class:liked={isLiked} title={isLiked ? 'You liked this' : 'Public likes in your network'}><Icon name={isLiked ? 'saved' : 'heart'} size={11} />{likeCount}</span>{/if}
                  </div>
                </div>
              </a>
              <button
                type="button"
                class="save"
                aria-pressed={isSaved}
                aria-label={(isSaved ? 'Unfavorite ' : 'Favorite ') + game.name}
                title={isSaved ? 'Remove private favorite' : 'Favorite privately on this device'}
                onclick={() => onToggleSave(game)}
              >
                <Icon name={isSaved ? 'star' : 'starOutline'} />
              </button>
            </article>
          {/each}
        </div>
      {:else if loadingGames}
        <p class="empty" role="status">Finding published games…</p>
      {:else}
        <p class="empty" role="status">No published games yet.</p>
      {/if}
    </section>
  {/if}
</div>

{#if validPubkey && tipModalOpen}
  <TipModal
    open={tipModalOpen}
    recipientPubkey={validPubkey}
    {profile}
    recipientName={displayName}
    relays={directoryRelays}
    rates={tipRates}
    sharedWallet={gamesSharedWallet}
    signEvent={tipSigner}
    signAnonymousEvent={signAnonymousTip}
    {imgProxy}
    loadOriginalIfProxyFails={false}
    watchReceipt={(inv, onPaid) => watchGamesTipReceipt(validPubkey, null, inv, onPaid)}
    onClose={() => { tipModalOpen = false }}
  />
{/if}

<style>
  .profile-page {
    max-width: 900px;
    margin: 0 auto;
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 20px;
  }

  .crumbs {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 14px;
    color: var(--soft);
    min-width: 0;
  }
  .crumbs a {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    color: var(--soft);
    text-decoration: none;
    padding: 4px 10px 4px 6px;
    border-radius: 999px;
    background: #ffffff0a;
    border: 1px solid #ffffff12;
    flex: none;
  }
  .crumbs a:hover {
    color: #fff;
    background: #ffffff16;
  }
  .crumbs [aria-current] {
    color: #fff;
    font-weight: 560;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .profile-hero,
  .games-section,
  .state-card {
    background: #15172a;
    border-radius: 22px;
    box-shadow: inset 0 0 0 1px #ffffff12;
    padding: 22px;
    min-width: 0;
  }
  .profile-hero {
    padding-bottom: 12px;
  }
  .state-card {
    display: grid;
    gap: 14px;
    justify-items: start;
    align-content: center;
    min-height: 200px;
  }

  .hero-top {
    display: flex;
    align-items: flex-start;
    gap: 20px;
  }
  .avatar-wrap {
    position: relative;
    flex: none;
    width: 84px;
    height: 84px;
    border-radius: 50%;
    background: linear-gradient(145deg, #252847, #14162b);
    box-shadow: inset 0 0 0 1px #ffffff1c;
  }
  .avatar-wrap :global(.page-avatar) {
    border-radius: 50%;
    display: block;
    box-shadow: 0 0 0 2px #ffffff1c;
  }
  .badge-slot {
    position: absolute;
    right: -2px;
    bottom: -2px;
    display: grid;
    place-items: center;
    background: #15172a;
    border-radius: 50%;
    padding: 2px;
  }

  .hero-copy {
    min-width: 0;
    flex: 1;
    display: grid;
    gap: 10px;
  }
  .name-row {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  h1 {
    margin: 0;
    font-size: clamp(26px, 4vw, 36px);
    font-weight: 700;
    letter-spacing: -0.04em;
    line-height: 1.08;
    overflow-wrap: anywhere;
  }
  h1.fallback {
    font-style: italic;
    color: #dcdfef;
  }
  .meta-row {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    font-size: 13px;
    color: var(--soft);
  }
  .copy-profile-link {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 10px;
    border-radius: 999px;
    border: 0;
    background: #ffffff0c;
    color: #d6d8ed;
    font: inherit;
    font-size: 12px;
    cursor: pointer;
  }
  .copy-profile-link:hover {
    background: #ffffff1a;
    color: #fff;
  }
  .pill {
    padding: 3px 9px;
    border-radius: 999px;
    background: #d5ff7816;
    color: var(--lime);
    font-size: 12px;
    font-weight: 560;
  }
  .social-line {
    font-size: 13px;
    color: var(--soft);
  }
  .about {
    margin: 2px 0 0;
    color: #d8daf0;
    font-size: 15px;
    line-height: 1.5;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .live-row {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-size: 14px;
    font-weight: 600;
    color: #ff6b6b;
  }
  .live-row .live-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: #ff4d4f;
    flex: none;
  }
  .live-row a {
    color: inherit;
    text-decoration: underline;
    text-underline-offset: 3px;
  }
  .presence-row {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-size: 14px;
    color: var(--lime);
  }
  .presence-row .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--lime);
    flex: none;
  }
  .presence-row a {
    color: inherit;
    text-decoration: underline;
    text-underline-offset: 3px;
  }

  .actions {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
    margin-top: 2px;
  }
  .actions :global(.profile-tip-btn) {
    height: 40px;
    min-height: 40px;
    padding: 0 15px;
    font-size: 14px;
  }
  .chat-action-btn {
    min-width: 108px;
  }
  .primary,
  .secondary {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 7px;
    height: 40px;
    padding: 0 18px;
    border-radius: 999px;
    border: 0;
    text-decoration: none;
    font: inherit;
    font-size: 14px;
    font-weight: 600;
    cursor: pointer;
    transition: background 0.15s, color 0.15s;
  }
  .primary {
    background: var(--lime);
    color: #101523;
  }
  .primary:hover:not(:disabled) {
    background: #e5ffa8;
  }
  .secondary {
    background: #ffffff10;
    color: #eef0fb;
    box-shadow: inset 0 0 0 1px #ffffff1a;
  }
  .secondary:hover:not(:disabled) {
    background: #ffffff1f;
  }
  .fav-action-btn .fav-icon {
    flex: none;
  }
  .fav-action-btn.active {
    color: #f3c14b;
    background: #e2a51d20;
    box-shadow: inset 0 0 0 1px #e2a51d4d;
  }
  .fav-action-btn.active:hover:not(:disabled) {
    background: #e2a51d30;
  }
  .primary:disabled,
  .secondary:disabled {
    opacity: 0.6;
    cursor: wait;
  }
  .status {
    margin: 0;
    min-height: 19px;
    line-height: 19px;
    font-size: 13px;
    color: var(--soft);
  }
  .status.err {
    color: #ff9cb5;
  }
  .editor-wrap {
    margin-top: 18px;
    padding-top: 18px;
    border-top: 1px solid #ffffff14;
  }
  .editor-loading {
    min-height: 260px;
    display: grid;
    place-items: center;
    margin: 0;
    color: var(--soft);
    font-size: 14px;
  }

  .section-head {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 24px;
    margin-bottom: 14px;
  }
  .section-head h2 {
    margin: 0;
    font-size: 17px;
    font-weight: 620;
    letter-spacing: -0.02em;
  }
  .count {
    font-size: 12px;
    font-weight: 650;
    padding: 2px 8px;
    border-radius: 999px;
    background: #ffffff10;
    color: var(--soft);
  }

  .grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 14px;
  }
  article {
    position: relative;
    background: #101225;
    border-radius: 16px;
    box-shadow: inset 0 0 0 1px #ffffff10;
    transition: background 0.16s;
  }
  article:hover {
    background: #1a1d34;
  }
  .tile {
    box-sizing: border-box;
    display: flex;
    align-items: center;
    gap: 14px;
    padding: 12px 14px 12px 12px;
    border-radius: inherit;
    text-decoration: none;
    color: inherit;
    min-height: 100%;
  }
  .cover-slot,
  .cover-local,
  .cover-art {
    width: 82px;
    height: 96px;
    border-radius: 10px;
    flex: none;
    object-fit: cover;
    display: block;
  }
  .cover-slot {
    overflow: hidden;
    background: #0d0f20;
    box-shadow: inset 0 0 0 1px #ffffff14;
  }
  .cover-slot :global(.cover-img) {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
  .cover-art {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 4px;
    box-shadow: inset 0 0 0 1px #ffffff18;
  }
  .cover-art span {
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.12em;
  }
  .info {
    min-width: 0;
    flex: 1;
  }
  .info h3 {
    margin: 0 36px 0 0;
    font-size: 18px;
    font-weight: 620;
    letter-spacing: -0.025em;
    color: #fff;
  }
  .blurb {
    margin: 5px 0 0;
    font-size: 13px;
    color: #c2c5dc;
    line-height: 1.35;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .tags {
    display: flex;
    gap: 6px;
    flex-wrap: wrap;
    margin-top: 9px;
  }
  .tags span {
    background: #ffffff0c;
    padding: 3px 9px;
    font-size: 12px;
    border-radius: 999px;
    color: #dadaee;
  }
  .save {
    position: absolute;
    right: 8px;
    top: 8px;
    display: grid;
    place-items: center;
    width: 34px;
    height: 34px;
    border-radius: 50%;
    border: 0;
    background: transparent;
    color: #bbbfd8;
    cursor: pointer;
  }
  .tags span.likes {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-variant-numeric: tabular-nums;
  }
  .tags span.likes.liked {
    background: #ff87a716;
    color: #ff9cb6;
    box-shadow: inset 0 0 0 1px #ff87a733;
  }
  .save:hover {
    background: #ffffff14;
  }
  .save[aria-pressed='true'] {
    color: #ffd45e;
  }
  .empty {
    margin: 6px 0;
    color: var(--soft);
    font-size: 14px;
  }

  @media (max-width: 640px) {
    .profile-hero,
    .games-section,
    .state-card {
      padding: 16px;
      border-radius: 18px;
    }
    .profile-hero {
      padding-bottom: 8px;
    }
    .hero-top {
      flex-direction: column;
      gap: 14px;
    }
    .hero-copy {
      width: 100%;
    }
    .actions {
      gap: 6px;
    }
    .primary,
    .secondary,
    .actions :global(.profile-tip-btn) {
      height: 36px;
      min-height: 36px;
      padding: 0 10px;
      font-size: 13px;
      gap: 5px;
    }
    .chat-action-btn {
      min-width: 78px;
    }
    .grid {
      grid-template-columns: 1fr;
    }
  }
</style>
