<script lang="ts">
  import { onDestroy } from 'svelte'
  import { npubEncode } from 'nostr-tools/nip19'
  import Avatar from '@iris/svelte-ui/Avatar.svelte'
  import FavoriteStar from '@iris/svelte-ui/FavoriteStar.svelte'
  import SocialDistanceBadge from '@iris/svelte-ui/SocialDistanceBadge.svelte'
  import { DEFAULT_IMGPROXY_SETTINGS } from '@iris/svelte-ui/imgproxy'
  import Icon from './Icon.svelte'
  import ProfileMuteMenu from './ProfileMuteMenu.svelte'
  import ProfileConnections from './ProfileConnections.svelte'
  import StableLabel, { type StableLabelState } from './StableLabel.svelte'
  import { profileHref } from './entries'
  import { chatAddress } from './friends'
  import {
    acceptPrivateFriendRequest,
    cancelPrivateFriendRequest,
    declinePrivateFriendRequest,
    friendChatStore,
    removePrivateFriend,
    sendPrivateFriendRequest,
  } from './friend-chat'
  import { sessionHosts } from './sandbox/lobby'
  import type { FriendPresence } from './presence'
  import {
    ensureGraph,
    fetchPublisherContext,
    fetchSubjectFollowList,
    isDirectlyFollowing,
    publisherDirectory,
    relationshipFor,
    socialContextFor,
    watchPublishers,
  } from './publisher-directory'
  import {
    badgeDistance,
    hasSocialBadge,
    isHexPubkey,
    socialBadgeTitle,
  } from './publisher-trust'
  import { hasExplicitPublisherName, publisherLabel } from './profile-name'
  import { setFavoriteUser, setRelationsViewer, togglePublicFollow, userRelations } from './user-relations'

  export interface ProfileGameSummary {
    author: string
    packageName: string
    name: string
    genre?: string
  }

  interface Props {
    pubkey: string | null
    viewer: string | null
    fallbackName?: string
    games?: readonly ProfileGameSummary[]
    presence?: FriendPresence | null
    friendRequestState?: 'none' | 'sent' | 'incoming' | 'friends'
    onSendFriendRequest?: (pubkey: string) => void | Promise<void>
    onAcceptFriendRequest?: (pubkey: string) => void | Promise<void>
    onIgnoreFriendRequest?: (pubkey: string) => void
    onClose: () => void
    onSignIn?: () => void
    onMessage?: (pubkey: string) => void
    onOpenGame?: (author: string, packageName: string) => void
  }

  let {
    pubkey,
    viewer,
    fallbackName = '',
    games = [],
    presence = null,
    friendRequestState = 'none',
    onSendFriendRequest,
    onAcceptFriendRequest,
    onIgnoreFriendRequest,
    onClose,
    onSignIn,
    onMessage,
    onOpenGame,
  }: Props = $props()

  const imgProxy = { ...DEFAULT_IMGPROXY_SETTINGS, enabled: true, fallbackToOriginal: false }
  const followButtonStates = ['Follow', 'Updating…', 'Following'] as const
  const acceptFriendStates = ['Accept', 'Accepting…'] as const
  const friendActionStates: readonly StableLabelState[] = [
    { label: 'Add friend', icon: 'friends' },
    { label: 'Sending…', icon: 'friends' },
    { label: 'Request sent' },
  ]

  let dialog = $state<HTMLDialogElement | undefined>(undefined)
  let actionError = $state('')
  let actionNotice = $state('')
  let editing = $state(false)
  let fetchAbort: AbortController | undefined

  const validPubkey = $derived(pubkey && isHexPubkey(pubkey) ? pubkey : null)

  $effect(() => {
    setRelationsViewer(viewer)
  })

  $effect(() => {
    const pk = validPubkey
    const el = dialog
    if (!el) return
    if (pk) {
      if (!el.open) el.showModal()
      actionError = ''
      actionNotice = ''
      editing = false
      fetchAbort?.abort()
      const abort = new AbortController()
      fetchAbort = abort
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
    } else {
      fetchAbort?.abort()
      editing = false
      if (el.open) el.close()
    }
  })

  onDestroy(() => {
    fetchAbort?.abort()
  })

  const profile = $derived(validPubkey ? ($publisherDirectory.profiles.get(validPubkey) ?? null) : null)
  const relationship = $derived(validPubkey ? relationshipFor($publisherDirectory, validPubkey) : null)
  const displayName = $derived(validPubkey ? publisherLabel(validPubkey, profile, fallbackName) : '')
  const isFallbackName = $derived(Boolean(validPubkey && !hasExplicitPublisherName(profile, fallbackName)))
  const npub = $derived(validPubkey ? npubEncode(validPubkey) : '')
  const isSelf = $derived(Boolean(viewer && validPubkey && viewer === validPubkey))

  const following = $derived.by(() => {
    void $publisherDirectory.version
    if (!viewer || !validPubkey || isSelf) return false
    return isDirectlyFollowing(viewer, validPubkey)
  })
  const followPending = $derived(Boolean(validPubkey && $userRelations.followPending.has(validPubkey)))
  const favorite = $derived(Boolean(viewer && validPubkey && !isSelf && $userRelations.favorites.has(validPubkey)))
  const isStoredFriend = $derived(
    Boolean(
      viewer &&
        validPubkey &&
        !isSelf &&
        (($friendChatStore.viewer === viewer && $friendChatStore.friends.has(validPubkey)) ||
          $userRelations.mutualFavorites.has(validPubkey)),
    ),
  )
  const isStoredOutgoing = $derived(
    Boolean(
      viewer &&
        validPubkey &&
        !isSelf &&
        $friendChatStore.viewer === viewer &&
        $friendChatStore.outgoingRequests.some((r) => r.pubkey === validPubkey),
    ),
  )
  const isStoredIncoming = $derived(
    Boolean(
      viewer &&
        validPubkey &&
        !isSelf &&
        $friendChatStore.viewer === viewer &&
        $friendChatStore.incomingRequests.some((r) => r.pubkey === validPubkey),
    ),
  )
  const effectiveFriendState = $derived(
    isStoredFriend
      ? 'friends'
      : friendRequestState !== 'none'
        ? friendRequestState
        : isStoredIncoming
          ? 'incoming'
          : isStoredOutgoing
            ? 'sent'
            : 'none',
  )
  let friendBusy = $state(false)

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

  const effectivePresence = $derived.by((): FriendPresence | null => {
    if (!validPubkey || !isStoredFriend) return null
    const fromStore = $friendChatStore.viewer === viewer ? ($friendChatStore.presence.get(validPubkey) ?? null) : null
    const candidates = [presence, fromStore].filter((p): p is FriendPresence => Boolean(p))
    if (!candidates.length) return null
    candidates.sort((a, b) => b.updatedAt - a.updatedAt)
    return candidates[0]
  })

  const canDirectMessage = $derived(Boolean(viewer && validPubkey && !isSelf && isStoredFriend && onMessage))

  const publishedGames = $derived.by(() => {
    if (!validPubkey || !games.length) return []
    return games.filter((g) => g.author === validPubkey).slice(0, 6)
  })

  const socialUrl = $derived(npub ? `https://social.iris.to/${npub}` : '')
  const profilePageHref = $derived(validPubkey ? profileHref({ author: validPubkey }) : '')

  function closeCard() {
    if (dialog?.open) dialog.close()
    onClose()
  }

  function handleDialogClick(e: MouseEvent) {
    if (e.target !== dialog || !dialog) return
    const r = dialog.getBoundingClientRect()
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) {
      closeCard()
    }
  }

  function handleKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape' && dialog?.open && !e.defaultPrevented) {
      e.preventDefault()
      closeCard()
    }
  }

  function handleToggleFavorite() {
    if (!viewer || !validPubkey || isSelf) return
    actionError = ''
    const next = !favorite
    setFavoriteUser(viewer, validPubkey, next, displayName)
    actionNotice = next ? 'Added to private favorites (only visible to you).' : 'Removed from favorites.'
  }

  async function handleToggleFollow() {
    if (!validPubkey || isSelf) return
    if (!viewer) {
      closeCard()
      onSignIn?.()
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

  async function handleSendFriendReq() {
    if (!validPubkey || isSelf || friendBusy) return
    if (!viewer) {
      closeCard()
      onSignIn?.()
      return
    }
    actionError = ''
    actionNotice = ''
    friendBusy = true
    try {
      if (onSendFriendRequest) {
        await onSendFriendRequest(validPubkey)
        actionNotice = 'Private friend request sent.'
      } else {
        const res = await sendPrivateFriendRequest(viewer, validPubkey, displayName)
        actionNotice = res === 'friends' ? 'You’re now friends.' : 'Private friend request sent.'
      }
    } catch (err) {
      actionError = err instanceof Error ? err.message : 'Couldn’t send friend request.'
    } finally {
      friendBusy = false
    }
  }

  async function handleAcceptFriendReq() {
    if (!validPubkey || isSelf || friendBusy || !viewer) return
    actionError = ''
    actionNotice = ''
    friendBusy = true
    try {
      if (onAcceptFriendRequest && friendRequestState === 'incoming') {
        await onAcceptFriendRequest(validPubkey)
      } else {
        await acceptPrivateFriendRequest(viewer, validPubkey, displayName)
      }
      actionNotice = 'You’re now friends.'
    } catch (err) {
      actionError = err instanceof Error ? err.message : 'Couldn’t accept friend request.'
    } finally {
      friendBusy = false
    }
  }

  function handleIgnoreFriendReq() {
    if (!validPubkey || !viewer) return
    if (onIgnoreFriendRequest && friendRequestState === 'incoming') {
      onIgnoreFriendRequest(validPubkey)
    } else {
      declinePrivateFriendRequest(viewer, validPubkey)
    }
  }

  function handleCancelFriendReq() {
    if (!validPubkey || !viewer) return
    actionError = ''
    cancelPrivateFriendRequest(viewer, validPubkey)
    actionNotice = 'Friend request canceled.'
  }

  async function handleRemoveFriend() {
    if (!validPubkey || !viewer || friendBusy) return
    actionError = ''
    actionNotice = ''
    friendBusy = true
    try {
      await removePrivateFriend(viewer, validPubkey)
      actionNotice = 'Removed from friends.'
    } catch (err) {
      actionError = err instanceof Error ? err.message : 'Couldn’t remove friend.'
    } finally {
      friendBusy = false
    }
  }

  function handleMessageClick() {
    if (!validPubkey || !onMessage) return
    const target = validPubkey
    closeCard()
    onMessage(target)
  }

  function handleGameClick(author: string, packageName: string) {
    closeCard()
    onOpenGame?.(author, packageName)
  }
</script>

<svelte:window onkeydown={handleKeydown} />
<!-- svelte-ignore a11y_click_events_have_key_events a11y_no_noninteractive_element_interactions -->
<dialog
  bind:this={dialog}
  class="profile-card-dialog"
  aria-label={displayName ? `Profile: ${displayName}` : 'User profile'}
  data-testid="profile-card"
  onclick={handleDialogClick}
  oncancel={(e) => {
    e.preventDefault()
    closeCard()
  }}
>
  {#if validPubkey}
    <div class="card">
      <div class="card-head">
        <div class="identity">
          <span class="avatar-wrap">
            <Avatar
              pubkey={validPubkey}
              {profile}
              name={displayName}
              fallbackName={displayName}
              size={54}
              saturation={62}
              lightness={58}
              {imgProxy}
              loadOriginalIfProxyFails={false}
              class="card-avatar"
            />
            {#if showBadge && relationship}
              <SocialDistanceBadge
                {distance}
                followedByFriends={relationship.friendsCount}
                muted={relationship.muted}
                overmuted={relationship.overmuted}
                size={18}
                title={badgeTitle}
                class="card-badge"
              />
            {/if}
          </span>
          <div class="name-col">
            <div class="title-line">
              <h2 dir="auto" class:fallback-name={isFallbackName}>{displayName}</h2>
              {#if favorite}<FavoriteStar favorite />{/if}
              {#if effectiveFriendState === 'friends'}<span class="friend-pill" title="Private mutual favorite">Friends</span>{/if}
            </div>
            {#if effectivePresence}
              <div class="presence-line" class:playing={effectivePresence.status === 'playing'}>
                <span class="dot" aria-hidden="true"></span>
                {#if effectivePresence.status === 'playing' && effectivePresence.gameName}
                  {#if effectivePresence.listingPath}
                    <a href={effectivePresence.listingPath} onclick={closeCard}>
                      Playing {effectivePresence.gameName}
                    </a>
                  {:else}
                    <span>Playing {effectivePresence.gameName}</span>
                  {/if}
                {:else}
                  <span>Online on Iris Games</span>
                {/if}
              </div>
            {:else if isStoredFriend && validPubkey && $sessionHosts.has(validPubkey)}
              <div class="presence-line"><span class="dot" aria-hidden="true"></span>Hosting a game</div>
            {/if}
          </div>
        </div>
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
        <button type="button" class="close-btn" aria-label="Close" onclick={closeCard}>
          <Icon name="close" size={18} />
        </button>
      </div>

      {#if isSelf}
        {#if editing}
          <div class="editor-panel">
            {#await import('./ProfileEditor.svelte')}
              <p class="privacy-note" role="status">Loading profile editor…</p>
            {:then { default: ProfileEditor }}
              <ProfileEditor
                pubkey={validPubkey}
                compact
                onCancel={() => (editing = false)}
                onSaved={() => {
                  editing = false
                  actionError = ''
                  actionNotice = 'Profile saved.'
                }}
              />
            {:catch}
              <p class="privacy-note error" role="alert">Couldn’t load profile editor.</p>
            {/await}
          </div>
        {:else}
          <div class="actions">
            <button
              type="button"
              class="edit-profile-btn"
              data-testid="profile-edit"
              onclick={() => {
                actionError = ''
                actionNotice = ''
                editing = true
              }}
            >
              <Icon name="pen" size={15} />
              Edit profile
            </button>
          </div>
        {/if}
      {:else}
        {#if effectiveFriendState === 'incoming'}
          <div class="friend-req-bar" data-testid="profile-friend-incoming">
            <span>Sent you a friend request</span>
            <div class="friend-req-actions">
              <button
                type="button"
                class="req-accept"
                disabled={friendBusy}
                data-testid="profile-accept-friend"
                onclick={handleAcceptFriendReq}
              >
                <StableLabel active={friendBusy ? 'Accepting…' : 'Accept'} states={acceptFriendStates} />
              </button>
              <button
                type="button"
                class="req-ignore"
                disabled={friendBusy}
                onclick={handleIgnoreFriendReq}>Ignore</button
              >
            </div>
          </div>
        {/if}
        <div class="actions">
          {#if viewer}
            <button
              type="button"
              class="fav-btn"
              class:active={favorite}
              data-testid="profile-favorite"
              aria-label={favorite ? 'Remove favorite' : 'Favorite'}
              aria-pressed={favorite}
              title="Favorite · Only you can see this"
              onclick={handleToggleFavorite}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill={favorite ? 'currentColor' : 'none'} stroke="currentColor" stroke-width="1.9" aria-hidden="true">
                <path d="m12 3 2.78 5.63L21 9.54l-4.5 4.39L17.56 20 12 17.08 6.44 20l1.06-6.07L3 9.54l6.22-.91Z" />
              </svg>
            </button>
          {/if}

          {#if effectiveFriendState === 'none'}
            <button
              type="button"
              class="add-friend-btn"
              data-testid="profile-add-friend"
              disabled={friendBusy}
              title="Send a private friend request"
              onclick={handleSendFriendReq}
            >
              <StableLabel
                active={friendBusy ? 'Sending…' : 'Add friend'}
                states={friendActionStates}
                iconSize={16}
              />
            </button>
          {:else if effectiveFriendState === 'sent'}
            <button
              type="button"
              class="req-sent-chip"
              data-testid="profile-friend-sent"
              title="Cancel friend request"
              onclick={handleCancelFriendReq}
            >
              <StableLabel active="Request sent" states={friendActionStates} iconSize={16} />
            </button>
          {:else if effectiveFriendState === 'friends' && viewer && $friendChatStore.viewer === viewer && $friendChatStore.friends.has(validPubkey)}
            <button
              type="button"
              class="remove-friend-btn"
              data-testid="profile-remove-friend"
              disabled={friendBusy}
              title="Remove from friends and rotate your online status key"
              onclick={handleRemoveFriend}
            >
              Remove friend
            </button>
          {/if}

          <button
            type="button"
            class="follow-btn"
            class:following
            data-testid="profile-follow"
            aria-busy={followPending}
            disabled={followPending}
            title={viewer ? (following ? 'Unfollow publicly' : 'Follow publicly') : 'Sign in to follow'}
            onclick={handleToggleFollow}
          >
            <StableLabel
              active={followPending ? 'Updating…' : following ? 'Following' : 'Follow'}
              states={followButtonStates}
            />
          </button>

          {#if canDirectMessage}
            <button type="button" class="msg-btn primary" data-testid="profile-message" onclick={handleMessageClick}>
              <Icon name="chat" size={16} />
              Message
            </button>
          {:else}
            <a
              class="msg-btn"
              href={chatAddress(validPubkey)}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="profile-iris-chat"
            >
              Iris Chat
              <Icon name="external" size={14} />
            </a>
          {/if}
        </div>
      {/if}

      {#key validPubkey}
        <ProfileConnections pubkey={validPubkey} onNavigate={closeCard} />
      {/key}

      {#if profile?.about}
        <p class="about" data-testid="profile-about" dir="auto">{profile.about}</p>
      {/if}

      {#if socialContext.followedBy.total > 0 || socialContext.followsViewer}
        <div class="social-row">
          {#if socialContext.followedBy.total > 0}
            <span class="followed-by" data-testid="profile-followed-by">
              <span class="mini-stack" aria-hidden="true">
                {#each socialContext.followedBy.pubkeys as key (key)}
                  <span class="mini-ring">
                    <Avatar
                      pubkey={key}
                      profile={$publisherDirectory.profiles.get(key) ?? null}
                      size={20}
                      saturation={62}
                      lightness={58}
                      {imgProxy}
                      loadOriginalIfProxyFails={false}
                      class="mini-avatar"
                    />
                  </span>
                {/each}
              </span>
              <span class="followed-text">
                Followed by {followedByNames.join(', ')}{socialContext.followedBy.total > followedByNames.length
                  ? ` and ${socialContext.followedBy.total - followedByNames.length} other${socialContext.followedBy.total - followedByNames.length === 1 ? '' : 's'}`
                  : ''}
              </span>
            </span>
          {/if}
          {#if socialContext.followsViewer}
            <span class="follows-pill" data-testid="profile-follows-you">Follows you</span>
          {/if}
        </div>
      {/if}

      {#if publishedGames.length > 0}
        <div class="games-block">
          <small class="section-label">Games</small>
          <div class="game-chips">
            {#each publishedGames as item (`${item.author}/${item.packageName}`)}
              {#if onOpenGame}
                <button
                  type="button"
                  class="game-chip"
                  onclick={() => handleGameClick(item.author, item.packageName)}
                >
                  <span>{item.name}</span>
                  {#if item.genre}<small>{item.genre}</small>{/if}
                </button>
              {:else}
                <span class="game-chip static">
                  <span>{item.name}</span>
                  {#if item.genre}<small>{item.genre}</small>{/if}
                </span>
              {/if}
            {/each}
          </div>
        </div>
      {/if}

      <footer class="card-foot">
        {#if actionError}
          <span class="privacy-note error" role="alert">{actionError}</span>
        {:else if actionNotice}
          <span class="privacy-note notice" role="status">{actionNotice}</span>
        {:else}
          <span class="privacy-note">{isSelf ? 'Your public profile' : 'Follow is public · Favorite is private'}</span>
        {/if}
        <div class="foot-links">
          {#if profilePageHref}
            <a href={profilePageHref} onclick={closeCard} class="social-link" data-testid="profile-page-link">
              Profile page
            </a>
          {/if}
          {#if socialUrl}
            <a href={socialUrl} target="_blank" rel="noopener noreferrer" class="social-link">
              Iris Social
              <Icon name="external" size={13} />
            </a>
          {/if}
        </div>
      </footer>
    </div>
  {/if}
</dialog>

<style>
  .profile-card-dialog {
    box-sizing: border-box;
    width: min(410px, calc(100vw - 24px));
    margin: clamp(16px, 10dvh, 84px) auto auto;
    max-height: calc(100dvh - 2 * clamp(16px, 10dvh, 84px));
    padding: 0;
    border-radius: 22px;
    border: 1px solid #ffffff20;
    background: #15172c;
    color: #f8f8ff;
    box-shadow: 0 24px 60px #02030dcc;
    font:
      450 15px/1.4 var(--font-ui, 'Outfit Variable', 'Outfit Fallback', sans-serif);
    color-scheme: dark;
    overflow: auto;
  }
  .profile-card-dialog::backdrop {
    background: #03041ab8;
    backdrop-filter: blur(8px);
  }
  .profile-card-dialog:focus {
    outline: none;
  }

  .card {
    display: grid;
    gap: 14px;
    padding: 20px;
  }

  .card-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
  }
  .identity {
    display: flex;
    align-items: center;
    gap: 13px;
    min-width: 0;
    flex: 1;
  }
  .avatar-wrap {
    position: relative;
    display: inline-grid;
    place-items: center;
    width: 54px;
    height: 54px;
    flex: 0 0 auto;
    border-radius: 999px;
    background: linear-gradient(145deg, #252847, #14162b);
    box-shadow: inset 0 0 0 1px #ffffff24;
  }
  .avatar-wrap :global(.card-avatar) {
    width: 54px;
    height: 54px;
    border-radius: 999px;
    display: block;
  }
  .avatar-wrap :global(.card-badge) {
    position: absolute;
    top: -3px;
    right: -4px;
    box-shadow: 0 0 0 2px #15172c;
  }
  .avatar-wrap :global(.iris-social-distance-badge.card-badge.self),
  .avatar-wrap :global(.iris-social-distance-badge.card-badge.following) {
    background: linear-gradient(145deg, #3ec1ff, #0a84ff);
    color: #fff;
  }
  .avatar-wrap :global(.iris-social-distance-badge.card-badge.trusted) {
    background: linear-gradient(145deg, #ffd45e, #d49412);
    color: #1a1204;
  }
  .avatar-wrap :global(.iris-social-distance-badge.card-badge.friend) {
    background: linear-gradient(145deg, #a6acc9, #727896);
    color: #fff;
  }
  .avatar-wrap :global(.iris-social-distance-badge.card-badge.warning) {
    background: linear-gradient(145deg, #ffae2b, #d67a00);
    color: #191003;
  }
  .avatar-wrap :global(.iris-social-distance-badge.card-badge.muted) {
    background: linear-gradient(145deg, #ff6363, #df3030);
    color: #fff;
  }

  .name-col {
    display: grid;
    gap: 3px;
    align-content: center;
    min-height: 54px;
    min-width: 0;
    flex: 1;
  }
  .title-line {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .friend-pill {
    flex: none;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 650;
    color: #101222;
    background: #d5ff78;
  }
  .friend-req-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 10px 12px;
    border-radius: 14px;
    background: #d5ff7816;
    border: 1px solid #d5ff7840;
    font-size: 13px;
    color: #eef3ff;
  }
  .friend-req-actions {
    display: flex;
    gap: 6px;
  }
  .req-accept,
  .req-ignore {
    box-sizing: border-box;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    border: 0;
    border-radius: 999px;
    cursor: pointer;
    font: inherit;
    font-size: 13px;
    font-weight: 600;
    height: 32px;
    padding: 0 12px;
  }
  .req-accept {
    background: #d5ff78;
    color: #101222;
  }
  .req-ignore {
    background: #ffffff14;
    color: #d6dcf5;
  }
  .card .actions .add-friend-btn,
  .card .actions .req-sent-chip,
  .card .actions .remove-friend-btn {
    box-sizing: border-box;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    height: 38px;
    padding: 0 13px;
    border-radius: 999px;
    font: inherit;
    font-size: 13px;
    font-weight: 600;
    flex: none;
    white-space: nowrap;
  }
  .card .actions .remove-friend-btn {
    cursor: pointer;
    color: #d6dcf5;
    background: #ffffff12;
    border: 1px solid #ffffff22;
  }
  .card .actions .remove-friend-btn:hover:not(:disabled) {
    background: #ff6e8824;
    border-color: #ff6e8855;
    color: #ffb8c6;
  }
  .card .actions .remove-friend-btn:disabled {
    opacity: 0.6;
    cursor: wait;
  }
  .card .actions .add-friend-btn {
    cursor: pointer;
    background: #d5ff7820;
    color: #d5ff78;
    border: 1px solid #d5ff7844;
  }
  .card .actions .add-friend-btn:hover:not(:disabled) {
    background: #d5ff7832;
  }
  .card .actions .add-friend-btn:disabled {
    opacity: 0.6;
    cursor: wait;
  }
  .card .actions .req-sent-chip {
    color: #b9bdd4;
    background: #ffffff0e;
    border: 1px solid #ffffff1a;
  }
  h2 {
    margin: 0;
    font-size: 19px;
    font-weight: 660;
    letter-spacing: -0.02em;
    line-height: 1.2;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  h2.fallback-name {
    font-style: italic;
    opacity: 0.78;
  }

  .presence-line {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 12.5px;
    line-height: 18px;
    color: #9be8a4;
  }
  .presence-line.playing {
    color: #d5ff78;
  }
  .presence-line .dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: currentColor;
    flex: none;
  }
  .presence-line a {
    color: inherit;
    text-decoration: underline;
    text-underline-offset: 2px;
  }

  .close-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 34px;
    height: 34px;
    border-radius: 999px;
    border: 0;
    background: #ffffff0e;
    color: #d4d7ee;
    cursor: pointer;
    flex: none;
  }
  .close-btn:hover {
    background: #ffffff1f;
    color: #fff;
  }

  .card .actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    margin-top: 0;
  }
  .card .actions .fav-btn,
  .card .actions .follow-btn,
  .card .actions .msg-btn {
    box-sizing: border-box;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    height: 38px;
    border: 0;
    border-radius: 999px;
    font: inherit;
    font-size: 14px;
    font-weight: 600;
    cursor: pointer;
    text-decoration: none;
    transition: background 0.14s, color 0.14s, filter 0.14s;
  }
  .card .actions .fav-btn {
    width: 38px;
    padding: 0;
    background: #ffffff12;
    color: #b7bad8;
    flex: none;
  }
  .card .actions .fav-btn:hover {
    background: #ffffff20;
    color: #fff;
  }
  .card .actions .fav-btn.active {
    background: #e2a51d24;
    color: #f3c14b;
    box-shadow: inset 0 0 0 1px #e2a51d55;
  }

  .card .actions .follow-btn {
    padding: 0 16px;
    background: #d5ff78;
    color: #131c0a;
    flex: 1;
    min-width: 96px;
  }
  .card .actions .follow-btn:hover:not(:disabled) {
    filter: brightness(1.06);
  }
  .card .actions .follow-btn.following {
    background: #ffffff14;
    color: #f0f2ff;
    box-shadow: inset 0 0 0 1px #ffffff20;
  }
  .card .actions .follow-btn.following:hover:not(:disabled) {
    background: #ffffff22;
  }
  .card .actions .follow-btn:disabled {
    opacity: 0.6;
    cursor: wait;
  }

  .card .actions .msg-btn {
    min-width: 108px;
    padding: 0 15px;
    background: #ffffff14;
    color: #f0f2ff;
    white-space: nowrap;
  }
  .card .actions .msg-btn:hover {
    background: #ffffff24;
  }
  .card .actions .msg-btn.primary {
    background: #d5ff7822;
    color: #d5ff78;
    box-shadow: inset 0 0 0 1px #d5ff7852;
  }
  .card .actions .msg-btn.primary:hover {
    background: #d5ff7834;
  }
  .card .actions .edit-profile-btn {
    box-sizing: border-box;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    height: 38px;
    padding: 0 16px;
    border: 0;
    border-radius: 999px;
    font: inherit;
    font-size: 14px;
    font-weight: 660;
    cursor: pointer;
    background: #d5ff78;
    color: #101125;
    transition: filter 0.14s;
  }
  .card .actions .edit-profile-btn:hover {
    filter: brightness(1.06);
  }
  .editor-panel {
    padding: 2px 0 4px;
  }

  .privacy-note {
    min-width: 0;
  }
  .privacy-note.notice {
    color: #c5c9e4;
  }
  .privacy-note.error {
    color: #ff9eb0;
  }

  .about {
    margin: 0;
    font-size: 14px;
    line-height: 1.5;
    color: #d4d7ee;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    display: -webkit-box;
    -webkit-line-clamp: 4;
    line-clamp: 4;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }

  .social-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px 10px;
    font-size: 13px;
    color: #adb1cf;
  }
  .followed-by {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
  }
  .mini-stack {
    display: inline-flex;
    align-items: center;
  }
  .mini-ring {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 20px;
    height: 20px;
    flex: none;
    overflow: hidden;
    background: #202340;
    border-radius: 999px;
    box-shadow: 0 0 0 2px #15172c;
    margin-left: -6px;
  }
  .mini-ring:first-child {
    margin-left: 0;
  }
  .mini-ring :global(.mini-avatar) {
    width: 20px;
    height: 20px;
    border-radius: 999px;
    display: block;
  }
  .followed-text {
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .follows-pill {
    padding: 2px 9px;
    border-radius: 999px;
    background: #ffffff14;
    color: #e4e7fa;
    font-size: 12px;
    font-weight: 560;
  }

  .games-block {
    display: grid;
    gap: 8px;
  }
  .section-label {
    font-size: 12px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: #9ba0c2;
  }
  .game-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .game-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 6px 11px;
    border-radius: 11px;
    border: 1px solid #ffffff16;
    background: #ffffff0c;
    color: #f4f5ff;
    font: inherit;
    font-size: 13px;
    font-weight: 560;
    cursor: pointer;
  }
  .game-chip.static {
    cursor: default;
  }
  .game-chip:not(.static):hover {
    background: #ffffff1a;
    border-color: #d5ff7866;
  }
  .game-chip small {
    font-size: 11.5px;
    color: #9fa4c4;
    font-weight: 450;
  }

  .card-foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding-top: 10px;
    border-top: 1px solid #ffffff14;
    font-size: 12px;
    color: #959ab9;
  }
  .foot-links {
    display: flex;
    align-items: center;
    gap: 12px;
    flex-shrink: 0;
  }
  .social-link {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    color: #c7cbe6;
    text-decoration: none;
    white-space: nowrap;
  }
  .social-link:hover {
    color: #d5ff78;
  }

  :is(button, a):focus-visible {
    outline: 2px solid #d5ff78;
    outline-offset: 2px;
  }
</style>
