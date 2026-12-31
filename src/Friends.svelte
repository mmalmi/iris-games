<script lang="ts">
  import { onDestroy, tick } from 'svelte'
  import { decode, npubEncode } from 'nostr-tools/nip19'
  import Avatar from '@iris/svelte-ui/Avatar.svelte'
  import { DEFAULT_IMGPROXY_SETTINGS } from '@iris/svelte-ui/imgproxy'
  import { chatDayDivider, formatChatIso, formatChatTime, formatChatTooltip } from './chat-time'
  import { chatAddress, findFriends, type Friend } from './friends'
  import {
    acceptPrivateFriendRequest,
    cancelPrivateFriendRequest,
    declinePrivateFriendRequest,
    friendChatStore,
    retryFriendMessage,
    sendFriendMessage,
    sendPrivateFriendRequest,
    setActiveFriendThread,
    syncFriendChatPresence,
    syncFriendWrapsInteractive,
  } from './friend-chat'
  import { gamePersonal, setPresenceStatus } from './game-linear-store'
  import {
    closeNotificationsByTag,
    getNotificationPermission,
    requestNotificationPermission,
    subscribeNotificationPermission,
    type BrowserNotificationPermission,
  } from './notifications'
  import {
    fetchPublisherContext,
    publisherDirectory,
    watchPublishers,
  } from './publisher-directory'
  import { isHexPubkey } from './publisher-trust'
  import { hasExplicitPublisherName, publisherLabel } from './profile-name'
  import {
    setFavoriteUser,
    setRelationsViewer,
    userRelations,
  } from './user-relations'
  import { sessionHosts } from './sandbox/lobby'
  import Icon from './Icon.svelte'

  export let viewer: string | null
  export let link: string
  export let game: string
  export let login: () => void
  export let dmPubkey: string | null = null
  export let onClearDm: (() => void) | undefined = undefined
  export let onOpenProfile: ((pubkey: string, fallbackName?: string) => void) | undefined = undefined

  const imgProxy = { ...DEFAULT_IMGPROXY_SETTINGS, enabled: true, fallbackToOriginal: false }

  let owner = ''
  let request = new AbortController()
  let term = ''
  let filter: 'all' | 'online' | 'favorites' = 'all'
  let selected: Friend | undefined
  let chatTarget: Friend | undefined
  let draft = ''
  let sendError = ''
  let actionError = ''
  let actionBusy = new Set<string>()
  let logEl: HTMLDivElement | undefined
  let dmInput: HTMLInputElement | undefined
  let copy: 'ready' | 'copying' | 'manual' | 'copied' = 'ready'
  let target = ''
  let localProfileTarget: { pubkey: string; fallbackName?: string } | null = null

  let showRequests = false
  let handledDmPubkey: string | null = null
  let watchedKey = ''

  $: if ((viewer ?? '') !== owner) reset(viewer ?? '')
  $: setRelationsViewer(owner || null)
  $: if (selected && target !== link) selected = undefined
  $: presence = owner === $friendChatStore.viewer ? $friendChatStore.presence : new Map()
  $: presenceStatus = $gamePersonal.settings.presenceStatus
  $: isOnline = presenceStatus === 'online'

  $: friendSet = owner === $friendChatStore.viewer ? $friendChatStore.friends : new Set<string>()
  $: friendList = owner === $friendChatStore.viewer ? $friendChatStore.friendList : []
  $: outgoingRequests = owner === $friendChatStore.viewer ? $friendChatStore.outgoingRequests : []
  $: incomingRequests = owner === $friendChatStore.viewer ? $friendChatStore.incomingRequests : []
  $: outgoingSet = new Set(outgoingRequests.map((r) => r.pubkey))
  $: incomingSet = new Set(incomingRequests.map((r) => r.pubkey))
  $: if (!incomingRequests.length) showRequests = false

  let lastScrollKey = ''

  function scrollIfNew(pubkey: string, count: number) {
    const key = pubkey ? `${pubkey}:${count}` : ''
    if (!key || key === lastScrollKey) return
    lastScrollKey = key
    void tick().then(() => {
      if (logEl) logEl.scrollTop = logEl.scrollHeight
    })
  }

  $: allEntries = buildEntries(
    owner,
    friendList,
    outgoingRequests,
    $userRelations.favorites,
    $friendChatStore.threads,
    $publisherDirectory.profiles,
  )
  $: syncWatchedProfiles(
    owner,
    allEntries.map((p) => p.pubkey),
    incomingRequests.map((r) => r.pubkey),
  )

  $: onlineKeys = new Set([...presence.keys(), ...$sessionHosts])
  $: onlineCount = allEntries.filter((p) => friendSet.has(p.pubkey) && onlineKeys.has(p.pubkey)).length
  $: favoritesCount = allEntries.filter((p) => $userRelations.favorites.has(p.pubkey)).length
  $: matches = rankEntries(
    findFriends(allEntries, term).filter((p) => {
      if (filter === 'online') return friendSet.has(p.pubkey) && onlineKeys.has(p.pubkey)
      if (filter === 'favorites') return $userRelations.favorites.has(p.pubkey)
      return true
    }),
    friendSet,
    outgoingSet,
    onlineKeys,
    presence,
    $userRelations.favorites,
    $friendChatStore.unread,
  )
  $: directLookupPubkey = parseDirectPubkey(term, owner, allEntries)
  $: directoryMatches = findDirectoryCandidates(term, owner, allEntries, directLookupPubkey, $publisherDirectory.profiles)

  $: if (!dmPubkey) {
    handledDmPubkey = null
  } else if (owner && isHexPubkey(dmPubkey) && dmPubkey !== owner && dmPubkey !== handledDmPubkey) {
    const targetPubkey = dmPubkey
    handledDmPubkey = targetPubkey
    openDmByPubkey(targetPubkey)
    queueMicrotask(() => onClearDm?.())
  }
  $: activeThreads = chatTarget ? ($friendChatStore.threads.get(chatTarget.pubkey) ?? []) : []
  $: scrollIfNew(chatTarget?.pubkey ?? '', activeThreads.length)

  const unsubNotifPerm = subscribeNotificationPermission((perm) => {
    notifPermission = perm
  })

  onDestroy(() => {
    unsubNotifPerm()
    request.abort()
    setActiveFriendThread(null)
  })

  function syncWatchedProfiles(currentOwner: string, entryKeys: string[], requestKeys: string[]) {
    if (!currentOwner) return
    const keys = [...new Set([...entryKeys, ...requestKeys])].filter(isHexPubkey).sort()
    const nextKey = currentOwner + ':' + keys.join(',')
    if (nextKey === watchedKey) return
    watchedKey = nextKey
    if (!keys.length) return
    watchPublishers(keys)
    void fetchPublisherContext(keys, request.signal, { includeViewerLists: false }).catch(() => {})
  }

  function makeFriend(pubkey: string, fallback = ''): Friend {
    const profile = $publisherDirectory.profiles.get(pubkey)
    const name = fallback || profile?.display_name || profile?.name || ''
    return { pubkey, npub: npubEncode(pubkey), name }
  }

  function buildEntries(
    currentOwner: string,
    storedFriends: readonly { pubkey: string; name?: string }[],
    storedOutgoing: readonly { pubkey: string; name?: string }[],
    favorites: ReadonlySet<string>,
    threads: ReadonlyMap<string, readonly unknown[]>,
    profiles: ReadonlyMap<string, { display_name?: string; name?: string }>,
  ): Friend[] {
    if (!currentOwner) return []
    const map = new Map<string, Friend>()
    const add = (pubkey: string, fallback?: string) => {
      if (!isHexPubkey(pubkey) || pubkey === currentOwner || map.has(pubkey)) return
      const profile = profiles.get(pubkey)
      map.set(pubkey, {
        pubkey,
        npub: npubEncode(pubkey),
        name: profile?.display_name || profile?.name || fallback || '',
      })
    }
    for (const item of storedFriends) add(item.pubkey, item.name)
    for (const item of storedOutgoing) add(item.pubkey, item.name)
    for (const pubkey of threads.keys()) add(pubkey)
    for (const pubkey of favorites) add(pubkey)
    return [...map.values()]
  }

  function rankEntries(
    entries: Friend[],
    friends: ReadonlySet<string>,
    outgoing: ReadonlySet<string>,
    onlineKeys: ReadonlySet<string>,
    statusMap: ReadonlyMap<string, { fipsPeer?: string }>,
    favorites: ReadonlySet<string>,
    unreadMap: ReadonlyMap<string, number>,
  ): Friend[] {
    return entries
      .map((item, idx) => ({
        item,
        idx,
        unread: unreadMap.get(item.pubkey) ?? 0,
        isFriend: friends.has(item.pubkey),
        online: friends.has(item.pubkey) && onlineKeys.has(item.pubkey),
        fips: friends.has(item.pubkey) && Boolean(statusMap.get(item.pubkey)?.fipsPeer),
        pending: outgoing.has(item.pubkey),
        fav: favorites.has(item.pubkey),
      }))
      .sort((a, b) => {
        if (b.unread !== a.unread) return b.unread - a.unread
        if (a.fips !== b.fips) return a.fips ? -1 : 1
        if (a.online !== b.online) return a.online ? -1 : 1
        if (a.isFriend !== b.isFriend) return a.isFriend ? -1 : 1
        if (a.fav !== b.fav) return a.fav ? -1 : 1
        if (a.pending !== b.pending) return a.pending ? -1 : 1
        return a.idx - b.idx
      })
      .map((x) => x.item)
  }

  function parseDirectPubkey(raw: string, currentOwner: string, existing: Friend[]): string | null {
    const clean = raw.trim().replace(/^@/, '')
    if (!clean) return null
    let candidate = clean
    const npubMatch = clean.match(/npub1[0-9a-z]{50,70}/i)
    if (npubMatch) candidate = npubMatch[0].toLowerCase()
    let pubkey: string | null = null
    if (isHexPubkey(candidate.toLowerCase())) {
      pubkey = candidate.toLowerCase()
    } else if (candidate.startsWith('npub1') && candidate.length >= 50) {
      try {
        const decoded = decode(candidate)
        if (decoded.type === 'npub' && isHexPubkey(decoded.data)) pubkey = decoded.data
      } catch {
        pubkey = null
      }
    }
    if (!pubkey || pubkey === currentOwner || existing.some((p) => p.pubkey === pubkey)) return null
    return pubkey
  }

  function findDirectoryCandidates(
    raw: string,
    currentOwner: string,
    existing: Friend[],
    directPk: string | null,
    profiles: ReadonlyMap<string, { display_name?: string; name?: string }>,
  ): Friend[] {
    const q = raw.trim().toLowerCase().replace(/^@/, '')
    if (q.length < 2 || directPk || !currentOwner) return []
    const skip = new Set(existing.map((p) => p.pubkey))
    skip.add(currentOwner)
    const out: Friend[] = []
    for (const [pk, profile] of profiles) {
      if (skip.has(pk) || !isHexPubkey(pk)) continue
      const name = profile?.display_name || profile?.name || ''
      if (name && name.toLowerCase().includes(q)) {
        out.push({ pubkey: pk, npub: npubEncode(pk), name })
        if (out.length >= 6) break
      }
    }
    return out
  }

  function reset(next: string) {
    request.abort()
    request = new AbortController()
    setActiveFriendThread(null)
    owner = next
    watchedKey = ''
    showRequests = false
    selected = chatTarget = undefined
    target = term = draft = sendError = actionError = ''
    filter = 'all'
    localProfileTarget = null
    if (owner && isHexPubkey(owner)) {
      void syncFriendWrapsInteractive(owner)
    }
  }

  let notifPermission: BrowserNotificationPermission = getNotificationPermission()
  $: notificationsEnabled = $gamePersonal.settings.desktopNotifications

  async function enableNotifications() {
    notifPermission = await requestNotificationPermission()
  }

  function switchStatus(next: 'online' | 'invisible') {
    if (!owner) return
    setPresenceStatus(next)
    syncFriendChatPresence()
  }

  function setBusy(pubkey: string, active: boolean) {
    const next = new Set(actionBusy)
    if (active) next.add(pubkey)
    else next.delete(pubkey)
    actionBusy = next
  }

  async function addFriend(pubkey: string, name?: string) {
    if (!owner || actionBusy.has(pubkey)) return
    actionError = ''
    setBusy(pubkey, true)
    try {
      await sendPrivateFriendRequest(owner, pubkey, name)
      if (parseDirectPubkey(term, owner, []) === pubkey) term = ''
    } catch (err) {
      actionError = err instanceof Error ? err.message : 'Couldn’t send friend request.'
    } finally {
      setBusy(pubkey, false)
    }
  }

  async function acceptRequest(pubkey: string, name?: string) {
    if (!owner || actionBusy.has(pubkey)) return
    actionError = ''
    setBusy(pubkey, true)
    try {
      await acceptPrivateFriendRequest(owner, pubkey, name)
    } catch (err) {
      actionError = err instanceof Error ? err.message : 'Couldn’t accept friend request.'
    } finally {
      setBusy(pubkey, false)
    }
  }

  function declineRequest(pubkey: string) {
    if (!owner) return
    actionError = ''
    declinePrivateFriendRequest(owner, pubkey)
  }

  function cancelRequest(pubkey: string) {
    if (!owner) return
    actionError = ''
    cancelPrivateFriendRequest(owner, pubkey)
  }

  function openProfile(person: Friend) {
    if (onOpenProfile) {
      onOpenProfile(person.pubkey, person.name)
    } else {
      localProfileTarget = { pubkey: person.pubkey, fallbackName: person.name }
    }
  }

  function openDm(person: Friend) {
    showRequests = false
    selected = undefined
    chatTarget = person
    draft = ''
    sendError = ''
    setActiveFriendThread(person.pubkey)
    closeNotificationsByTag('iris-games:dm:' + person.pubkey)
    notifPermission = getNotificationPermission()
    watchPublishers([person.pubkey])
    void fetchPublisherContext([person.pubkey], request.signal, { includeViewerLists: false }).catch(() => {})
    void tick().then(() => {
      if (logEl) logEl.scrollTop = logEl.scrollHeight
      dmInput?.focus({ preventScroll: true })
    })
  }

  function openDmByPubkey(pubkey: string) {
    const existing = allEntries.find((p) => p.pubkey === pubkey)
    openDm(existing ?? makeFriend(pubkey))
  }

  function closeDm() {
    chatTarget = undefined
    draft = ''
    sendError = ''
    setActiveFriendThread(null)
  }

  function sendDm() {
    if (!chatTarget) return
    const text = draft.trim()
    if (!text) return
    sendError = ''
    try {
      const fipsPeer = presence.get(chatTarget.pubkey)?.fipsPeer
      sendFriendMessage(chatTarget.pubkey, { text }, fipsPeer)
      draft = ''
      dmInput?.focus({ preventScroll: true })
    } catch (err) {
      sendError = err instanceof Error ? err.message : 'Couldn’t send message.'
    }
  }

  function sendLiveInvite() {
    if (!chatTarget || !link) return
    sendError = ''
    try {
      const fipsPeer = presence.get(chatTarget.pubkey)?.fipsPeer
      sendFriendMessage(
        chatTarget.pubkey,
        { text: `Join me in ${game}`, invite: { game, url: link } },
        fipsPeer,
      )
    } catch (err) {
      sendError = err instanceof Error ? err.message : 'Couldn’t send invite.'
    }
  }

  async function placeCall(friend: Friend, video: boolean) {
    sendError = ''
    try {
      const fipsPeer = presence.get(friend.pubkey)?.fipsPeer
      const { startFriendCall } = await import('./friend-call')
      const started = startFriendCall(friend.pubkey, video, fipsPeer)
      if (!started) sendError = 'Already in another call or friend is offline.'
    } catch (err) {
      sendError = err instanceof Error ? err.message : 'Couldn’t start call.'
    }
  }

  function toggleFav(person: Friend) {
    if (!owner) return
    const next = !$userRelations.favorites.has(person.pubkey)
    const name = publisherLabel(person.pubkey, $publisherDirectory.profiles.get(person.pubkey), person.name)
    setFavoriteUser(owner, person.pubkey, next, name)
  }

  function choose(person: Friend) {
    chatTarget = undefined
    setActiveFriendThread(null)
    selected = person
    target = link
    copy = 'ready'
  }

  async function handoff(person: Friend) {
    if (!target || target !== link || copy !== 'ready') return
    const { signal } = request
    copy = 'copying'
    try {
      await navigator.clipboard.writeText(target)
    } catch {
      if (!signal.aborted && selected === person) copy = 'manual'
      return
    }
    if (signal.aborted || selected !== person || target !== link) return
    copy = 'copied'
    window.open(chatAddress(person.pubkey), '_blank', 'noopener,noreferrer')
  }
</script>

{#snippet external()}
  <svg aria-hidden="true" width="15" height="15" viewBox="0 0 16 16" fill="currentColor">
    <path d="M4 1h11v11h-2V4.4l-10 10-1.4-1.5L11.5 3H4Z" />
  </svg>
{/snippet}

{#snippet friendRow(person: Friend)}
  {@const prof = $publisherDirectory.profiles.get(person.pubkey) ?? null}
  {@const label = publisherLabel(person.pubkey, prof, person.name)}
  {@const isFallback = !hasExplicitPublisherName(prof, person.name)}
  {@const isFriend = friendSet.has(person.pubkey)}
  {@const isPendingOut = outgoingSet.has(person.pubkey)}
  {@const isPendingIn = incomingSet.has(person.pubkey)}
  {@const status = isFriend ? presence.get(person.pubkey) : undefined}
  {@const hosting = isFriend && $sessionHosts.has(person.pubkey)}
  {@const isFav = $userRelations.favorites.has(person.pubkey)}
  {@const unreadCount = $friendChatStore.unread.get(person.pubkey) ?? 0}
  {@const hasThread = $friendChatStore.threads.has(person.pubkey)}
  {@const rowBusy = actionBusy.has(person.pubkey)}
  <div class="person" data-friend={person.pubkey}>
    <button
      type="button"
      class="person-trigger"
      aria-label={`View profile for ${label}`}
      onclick={() => openProfile(person)}
    >
      <span class="avatar-slot" aria-hidden="true">
        <Avatar
          pubkey={person.pubkey}
          profile={prof}
          name={label}
          fallbackName={label}
          size={36}
          saturation={62}
          lightness={58}
          {imgProxy}
          loadOriginalIfProxyFails={false}
          class="friend-face"
        />
        {#if status || hosting}
          <span class="avatar-dot" class:playing={status?.status === 'playing'}></span>
        {/if}
      </span>
      <span class="name-line">
        <strong dir="auto" class:fallback-name={isFallback}>{label}</strong>
        {#if unreadCount > 0}<span class="unread-pill" aria-label={`${unreadCount} unread`}>{unreadCount}</span>{/if}
      </span>
    </button>
    <div class="sub-slot">
      {#if isFriend}
        {#if status}
          <div class="status-sub" class:playing={status.status === 'playing'}>
            <span class="status-dot" aria-hidden="true"></span>
            {#if status.status === 'playing' && status.gameName}
              {#if status.listingPath}
                <a class="playing-link" href={status.listingPath}>Playing {status.gameName}</a>
              {:else}
                <span>Playing {status.gameName}</span>
              {/if}
            {:else}
              <span>Online</span>
            {/if}
          </div>
        {:else if hosting}
          <div class="status-sub">
            <span class="status-dot" aria-hidden="true"></span>
            <span>Hosting a game</span>
          </div>
        {:else}
          <small class="offline-sub">Offline</small>
        {/if}
      {:else if isPendingOut}
        <small class="offline-sub">Request sent</small>
      {:else if isPendingIn}
        <small class="status-sub">Friend request</small>
      {:else}
        <small class="offline-sub">Favorite</small>
      {/if}
    </div>
    <div class="row-actions">
      <button
        type="button"
        class="star-btn"
        class:active={isFav}
        aria-label={isFav ? `Remove ${label} from favorites` : `Favorite ${label}`}
        aria-pressed={isFav}
        title="Favorite · Only you can see this"
        onclick={() => toggleFav(person)}
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill={isFav ? 'currentColor' : 'none'} stroke="currentColor" stroke-width="1.9" aria-hidden="true">
          <path d="m12 3 2.78 5.63L21 9.54l-4.5 4.39L17.56 20 12 17.08 6.44 20l1.06-6.07L3 9.54l6.22-.91Z" />
        </svg>
      </button>
      {#if isFriend}
        {#if status?.fipsPeer || hasThread}
          <button
            type="button"
            class="dm-btn row-cta"
            aria-label={`Message ${label}`}
            onclick={() => openDm(person)}
          >
            Message
          </button>
        {:else if link}
          <button
            type="button"
            class="icon-cta"
            title={`Message ${label} (sends when online)`}
            aria-label={`Message ${label}`}
            onclick={() => openDm(person)}
          >
            <Icon name="chat" size={15} />
          </button>
          <button type="button" class="row-cta" aria-label={'Invite ' + label} onclick={() => choose(person)}
            >Invite</button
          >
        {:else}
          <button
            type="button"
            class="row-cta"
            aria-label={`Message ${label}`}
            onclick={() => openDm(person)}
          >
            Message
          </button>
        {/if}
      {:else if isPendingIn}
        <button
          type="button"
          class="online-cta"
          disabled={rowBusy}
          onclick={() => void acceptRequest(person.pubkey, label)}
        >
          Accept
        </button>
      {:else if isPendingOut}
        <button
          type="button"
          class="row-cta"
          aria-label={`Cancel request to ${label}`}
          onclick={() => cancelRequest(person.pubkey)}
        >
          Cancel
        </button>
      {:else}
        <button
          type="button"
          class="dm-btn row-cta"
          disabled={rowBusy}
          aria-label={`Add ${label} as friend`}
          onclick={() => void addFriend(person.pubkey, label)}
        >
          Add friend
        </button>
      {/if}
    </div>
  </div>
{/snippet}

<div class="friends">
  {#if !viewer}
    <div class="prompt">
      <p>Sign in to add friends, see who’s online, and message directly.</p>
      <button type="button" onclick={login}>Sign in</button>
    </div>
  {:else if showRequests}
    <div class="dm-head">
      <button type="button" class="back" aria-label="Back to friends" onclick={() => (showRequests = false)}
        ><Icon name="back" size={18} /></button
      >
      <strong>Friend requests</strong>
    </div>
    <p class="request-help">Accept to share private online status and direct chat. Your friends list stays on this device.</p>
    {#if actionError}<p class="dm-error" role="alert">{actionError}</p>{/if}
    <div class="people">
      {#each incomingRequests as req (req.pubkey)}
        {@const pk = req.pubkey}
        {@const prof = $publisherDirectory.profiles.get(pk) ?? null}
        {@const label = publisherLabel(pk, prof, req.name)}
        <div class="message-request" data-friend-request={pk}>
          <div class="req-identity">
            <Avatar
              pubkey={pk}
              profile={prof}
              name={label}
              fallbackName={label}
              size={32}
              saturation={62}
              lightness={58}
              {imgProxy}
              loadOriginalIfProxyFails={false}
              class="friend-face"
            />
            <strong dir="auto">{label}</strong>
          </div>
          <div class="request-actions">
            <button type="button" class="pill" onclick={() => declineRequest(pk)}>Decline</button>
            <button
              type="button"
              class="online-cta"
              disabled={actionBusy.has(pk)}
              onclick={() => void acceptRequest(pk, label)}>Accept</button
            >
          </div>
        </div>
      {/each}
    </div>
  {:else if chatTarget}
    {@const friend = chatTarget}
    {@const prof = $publisherDirectory.profiles.get(friend.pubkey) ?? null}
    {@const friendLabel = publisherLabel(friend.pubkey, prof, friend.name)}
    {@const isFriend = friendSet.has(friend.pubkey)}
    {@const friendStatus = isFriend ? presence.get(friend.pubkey) : undefined}
    {@const hosting = isFriend && $sessionHosts.has(friend.pubkey)}
    {@const canSendLive = Boolean(isOnline && isFriend && $friendChatStore.connected && friendStatus?.fipsPeer)}
    <div class="dm-head">
      <button type="button" class="back" aria-label="Back to friends" onclick={closeDm}
        ><Icon name="back" size={18} /></button
      >
      <button
        type="button"
        class="dm-identity"
        aria-label={`View profile for ${friendLabel}`}
        onclick={() => openProfile(friend)}
      >
        <strong dir="auto">{friendLabel}</strong>
        <small class="dm-status" class:online={Boolean(friendStatus) || hosting}>
          {#if friendStatus?.status === 'playing' && friendStatus.gameName}
            Playing {friendStatus.gameName}
          {:else if friendStatus?.fipsPeer}
            Online · Direct chat
          {:else if friendStatus}
            Online
          {:else if hosting}
            Hosting a game
          {:else}
            Offline
          {/if}
        </small>
      </button>
      {#if canSendLive}
        <div class="dm-head-actions">
          <button
            type="button"
            class="call-btn"
            data-testid="dm-audio-call"
            title={`Voice call ${friendLabel}`}
            aria-label={`Voice call ${friendLabel}`}
            onclick={() => void placeCall(friend, false)}
          >
            <Icon name="phone" size={16} />
          </button>
          <button
            type="button"
            class="call-btn"
            data-testid="dm-video-call"
            title={`Video call ${friendLabel}`}
            aria-label={`Video call ${friendLabel}`}
            onclick={() => void placeCall(friend, true)}
          >
            <Icon name="camera" size={16} />
          </button>
          {#if link}
            <button
              type="button"
              class="invite-pill"
              title={`Send ${game} invite`}
              aria-label={`Send ${game} invite to ${friendLabel}`}
              onclick={sendLiveInvite}
            >
              <Icon name="share" size={15} />
              Invite
            </button>
          {/if}
        </div>
      {/if}
    </div>

    {#if notificationsEnabled && notifPermission === 'default'}
      <div class="notif-bar">
        <span>Get notified when new messages arrive</span>
        <button
          type="button"
          class="notif-cta"
          data-testid="enable-notifications-btn"
          onclick={enableNotifications}
        >
          <Icon name="bell" size={14} />
          Enable notifications
        </button>
      </div>
    {/if}

    <div class="dm-log" role="log" aria-label="Direct messages" bind:this={logEl}>
      {#each activeThreads as msg, idx (msg.id)}
        {@const dayLabel = chatDayDivider(msg.createdAt, idx > 0 ? activeThreads[idx - 1].createdAt : undefined)}
        {@const timeLabel = formatChatTime(msg.createdAt)}
        {@const timeTitle = formatChatTooltip(msg.createdAt)}
        {#if dayLabel}
          <div class="dm-day" role="separator" aria-label={dayLabel}>{dayLabel}</div>
        {/if}
        <div class="dm-msg" class:mine={msg.mine} title={timeTitle || undefined}>
          <div class="bubble">
            {#if msg.text}<p class="dm-text">{msg.text}</p>{/if}
            {#if msg.invite}
              <a class="invite-card" href={msg.invite.url}>
                <span class="invite-meta">
                  <small>Game invite</small>
                  <strong>{msg.invite.game}</strong>
                </span>
                <span class="invite-cta">Play <Icon name="right" size={14} /></span>
              </a>
            {/if}
          </div>
          {#if (msg.mine && msg.status) || timeLabel}
            <small
              class="dm-meta"
              class:queued={msg.mine && msg.status === 'queued'}
              class:failed={msg.mine && msg.status === 'failed'}
              data-status={msg.mine ? msg.status : undefined}
            >
              {#if timeLabel}
                <time class="dm-time" datetime={formatChatIso(msg.createdAt)} title={timeTitle || undefined}
                  >{timeLabel}</time
                >
              {/if}
              {#if msg.mine && msg.status}
                {#if timeLabel}<span class="dm-dot" aria-hidden="true">·</span>{/if}
                {#if msg.status === 'queued'}
                  <Icon name="clock" size={12} />
                  Queued · sends when online
                {:else if msg.status === 'sending'}
                  Sending…
                {:else if msg.status === 'delivered'}
                  Delivered
                {:else}
                  Not delivered
                  <button
                    type="button"
                    class="retry-link"
                    onclick={() => retryFriendMessage(friend.pubkey, msg.id)}>Retry</button
                  >
                {/if}
              {/if}
            </small>
          {/if}
        </div>
      {:else}
        <p class="dm-empty">
          {friendStatus?.fipsPeer
            ? 'Encrypted direct chat. Messages stay live while both of you are online.'
            : 'Messages stay queued on this device until direct chat connects.'}
        </p>
      {/each}
    </div>

    {#if sendError}<p class="dm-error" role="alert">{sendError}</p>{/if}

    <div class="dm-footer">
      {#if !isFriend}
        <div class="dm-gate">
          <p>Add {friendLabel} as a friend to send direct messages.</p>
          <button
            type="button"
            class="action"
            disabled={actionBusy.has(friend.pubkey)}
            onclick={() => void addFriend(friend.pubkey, friendLabel)}>Add friend</button
          >
        </div>
      {:else}
        {#if !isOnline}
          <div class="dm-offline-bar">
            <span>You’re invisible · Go online to deliver messages</span>
            <button type="button" class="online-cta" onclick={() => switchStatus('online')}>Go online</button>
          </div>
        {:else if !friendStatus?.fipsPeer}
          <div class="dm-offline-bar">
            <span>{!$friendChatStore.connected ? 'Connecting…' : 'Messages queue until direct chat connects'}</span>
            <a class="iris-chat-link" href={chatAddress(friend.pubkey)} target="_blank" rel="noopener noreferrer"
              >Iris Chat {@render external()}</a
            >
          </div>
        {/if}
        <form
          class="dm-form"
          onsubmit={(e) => {
            e.preventDefault()
            sendDm()
          }}
        >
          <input
            type="text"
            aria-label="Direct message"
            placeholder={canSendLive ? `Message ${friendLabel}` : `Queue message for ${friendLabel}`}
            maxlength="500"
            autocomplete="off"
            bind:this={dmInput}
            bind:value={draft}
          />
          <button
            type="submit"
            class="send-btn"
            aria-label="Send direct message"
            disabled={!draft.trim()}
          >
            <Icon name="send" size={18} />
          </button>
        </form>
      {/if}
    </div>
  {:else if selected}
    {@const friend = selected}
    <div class="prompt">
      <button type="button" class="back" aria-label="Back to friends" onclick={() => (selected = undefined)}
        ><Icon name="back" /></button
      >
      <div class="identity">
        <strong dir="auto"
          >{publisherLabel(friend.pubkey, $publisherDirectory.profiles.get(friend.pubkey), friend.name)}</strong
        >
      </div>
    </div>
    {#if copy === 'manual'}
      <p role="status">Copy this invite, then paste and send it in Iris Chat.</p>
      <input
        aria-label="Game invite"
        readonly
        value={target}
        onfocus={(event) => event.currentTarget.select()}
      />
    {:else}
      <p role="status">
        {copy === 'copied' ? 'Invite copied. ' : ''}Paste and send the <bdi>{game}</bdi> invite in Iris Chat.
      </p>
    {/if}
    {#if copy === 'ready' || copy === 'copying'}
      <button type="button" class="action" disabled={copy === 'copying'} onclick={() => handoff(friend)}>
        Copy &amp; open Iris Chat {@render external()}
      </button>
    {:else}
      <a class="action" href={chatAddress(friend.pubkey)} target="_blank" rel="noopener noreferrer"
        >Open Iris Chat {@render external()}</a
      >
    {/if}
  {:else}
    <!-- Steam-style status switcher right at the top of Friends -->
    <div class="status-bar" data-testid="friends-status-bar">
      <span class="self-status">
        <span class="self-dot" class:online={isOnline} aria-hidden="true"></span>
        <span>{isOnline ? 'Online' : 'Invisible'}</span>
      </span>
      <div class="status-toggle" role="group" aria-label="Your online status">
        <button
          type="button"
          class="status-opt"
          aria-pressed={isOnline}
          onclick={() => switchStatus('online')}
        >
          Online
        </button>
        <button
          type="button"
          class="status-opt"
          aria-pressed={!isOnline}
          onclick={() => switchStatus('invisible')}
        >
          Invisible
        </button>
      </div>
    </div>

    {#if incomingRequests.length}
      <button class="request-link" type="button" data-testid="friend-requests-btn" onclick={() => (showRequests = true)}>
        <Icon name="friends" size={17} />
        Friend requests
        <span>{incomingRequests.length}</span>
        <Icon name="right" size={14} />
      </button>
    {/if}

    {#if notificationsEnabled && notifPermission === 'default' && friendSet.size > 0}
      <div class="notif-bar">
        <span>Get notified for incoming messages</span>
        <button
          type="button"
          class="notif-cta"
          data-testid="enable-notifications-btn"
          onclick={enableNotifications}
        >
          <Icon name="bell" size={14} />
          Enable notifications
        </button>
      </div>
    {/if}

    {#if actionError}<p class="dm-error" role="alert">{actionError}</p>{/if}

    <input
      type="search"
      aria-label="Find a friend"
      placeholder="Search friends or paste profile link"
      bind:value={term}
      maxlength="140"
      autocomplete="off"
    />

    {#if allEntries.length}
      <div class="filter-bar" role="group" aria-label="Filter friends">
        <button type="button" class="pill" aria-pressed={filter === 'all'} onclick={() => (filter = 'all')}
          >All</button
        >
        <button
          type="button"
          class="pill"
          aria-pressed={filter === 'online'}
          onclick={() => (filter = 'online')}>{onlineCount > 0 ? `Online (${onlineCount})` : 'Online'}</button
        >
        <button
          type="button"
          class="pill"
          aria-pressed={filter === 'favorites'}
          onclick={() => (filter = 'favorites')}>{favoritesCount > 0 ? `Favorites (${favoritesCount})` : 'Favorites'}</button
        >
      </div>
    {/if}

    <div class="people">
      {#if directLookupPubkey}
        {@const lookup = makeFriend(directLookupPubkey)}
        {@const lookupLabel = publisherLabel(lookup.pubkey, $publisherDirectory.profiles.get(lookup.pubkey), lookup.name)}
        <div class="person-group lookup-row">
          <div class="lookup-person">
            <button type="button" class="lookup-trigger" onclick={() => openProfile(lookup)}>
              <strong dir="auto">{lookupLabel}</strong>
              <small>View profile or send a private friend request</small>
            </button>
            <button
              type="button"
              class="dm-btn"
              disabled={actionBusy.has(lookup.pubkey)}
              onclick={() => void addFriend(lookup.pubkey, lookupLabel)}>Add friend</button
            >
          </div>
        </div>
      {/if}

      {#each matches as person (person.pubkey)}
        <div class="person-group">{@render friendRow(person)}</div>
      {:else}
        {#if !directLookupPubkey && !directoryMatches.length}
          <p class="empty-copy">
            {#if !allEntries.length}
              No friends on this device yet. Paste a profile link above or add players from any profile or match.
            {:else if filter === 'online'}
              No friends online right now.
            {:else if filter === 'favorites'}
              No favorites yet. Star any profile to save it privately on this device.
            {:else}
              No matching friends. Paste a profile link to add someone new.
            {/if}
          </p>
        {/if}
      {/each}

      {#if directoryMatches.length}
        <div class="directory-section">
          <small class="section-label">People you’ve seen</small>
          {#each directoryMatches as person (person.pubkey)}
            {@const prof = $publisherDirectory.profiles.get(person.pubkey) ?? null}
            {@const label = publisherLabel(person.pubkey, prof, person.name)}
            <div class="person-group lookup-row">
              <div class="lookup-person">
                <button type="button" class="lookup-trigger" onclick={() => openProfile(person)}>
                  <strong dir="auto">{label}</strong>
                  <small>Not a friend yet</small>
                </button>
                <button
                  type="button"
                  class="dm-btn"
                  disabled={actionBusy.has(person.pubkey)}
                  onclick={() => void addFriend(person.pubkey, label)}>Add friend</button
                >
              </div>
            </div>
          {/each}
        </div>
      {/if}
    </div>
  {/if}
</div>

{#if !onOpenProfile && localProfileTarget}
  {#await import('./ProfileCard.svelte') then { default: ProfileCard }}
    <ProfileCard
      pubkey={localProfileTarget?.pubkey ?? null}
      viewer={owner || null}
      fallbackName={localProfileTarget?.fallbackName ?? ''}
      presence={localProfileTarget && friendSet.has(localProfileTarget.pubkey)
        ? (presence.get(localProfileTarget.pubkey) ?? null)
        : null}
      onClose={() => (localProfileTarget = null)}
      onSignIn={login}
      onMessage={(pk) => {
        localProfileTarget = null
        openDmByPubkey(pk)
      }}
    />
  {/await}
{/if}

<style>
  .friends {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 12px;
    text-align: left;
    color: #f9f9ff;
    font:
      480 15px/1.35 var(--font-ui, 'Outfit Variable', 'Outfit Fallback', sans-serif);
  }
  .status-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 6px 6px 6px 12px;
    border-radius: 14px;
    background: #ffffff0b;
    border: 1px solid #ffffff16;
  }
  .self-status {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-size: 13.5px;
    font-weight: 600;
    color: #eef1ff;
  }
  .self-dot {
    width: 9px;
    height: 9px;
    border-radius: 50%;
    background: #8a90b0;
    flex: none;
  }
  .self-dot.online {
    background: #7ae582;
    box-shadow: 0 0 0 3px #7ae58228;
  }
  .status-toggle {
    display: inline-flex;
    gap: 2px;
    padding: 2px;
    border-radius: 999px;
    background: #080a1b88;
  }
  .status-opt {
    height: 28px;
    padding: 0 11px;
    font-size: 12.5px;
    font-weight: 600;
    border-radius: 999px;
    background: transparent;
    color: #aeb3d1;
  }
  .status-opt:hover {
    color: #fff;
    background: #ffffff10;
  }
  .status-opt[aria-pressed='true'] {
    background: #d5ff78;
    color: #14200a;
  }
  .request-link,
  .request-actions,
  .req-identity {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .request-link {
    background: #d5ff7816;
    border: 1px solid #d5ff7838;
    color: #e9f6d2;
    padding: 10px 14px;
    border-radius: 12px;
  }
  .request-link span {
    margin-left: auto;
    font-variant-numeric: tabular-nums;
    font-weight: 700;
    color: #d5ff78;
  }
  .message-request {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 10px 12px;
    border-radius: 14px;
    background: #ffffff0a;
    overflow-wrap: anywhere;
  }
  .req-identity {
    min-width: 0;
    flex: 1;
  }
  .req-identity :global(.friend-face) {
    width: 32px;
    height: 32px;
    border-radius: 50%;
    flex: none;
  }
  .request-actions {
    justify-content: flex-end;
    flex: none;
  }
  .request-help,
  .message-request p {
    margin: 0;
    font-size: 13.5px;
    color: #c5c8e2;
  }
  .prompt,
  .lookup-person,
  .dm-head {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .prompt {
    justify-content: space-between;
  }
  .lookup-trigger {
    flex: 1;
    min-width: 0;
    height: auto;
    padding: 4px 6px;
    margin: -4px -6px;
    border-radius: 10px;
    background: transparent;
    display: grid;
    justify-items: start;
    gap: 1px;
    text-align: left;
  }
  .lookup-trigger:hover {
    background: #ffffff0c;
  }
  .directory-section {
    display: grid;
    gap: 4px;
    margin-top: 6px;
  }
  .section-label {
    font-size: 12px;
    color: #9398ba;
    padding: 2px 2px 0;
  }
  .empty-copy {
    font-size: 13.5px;
    color: #aeb3d1;
    padding: 6px 2px;
  }
  .online-cta {
    height: 32px;
    padding: 0 12px;
    font-size: 13px;
    background: #d5ff78;
    color: #15200a;
    font-weight: 650;
  }
  .online-cta:hover {
    background: #e5ffab;
  }
  .notif-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 7px 10px 7px 12px;
    border-radius: 13px;
    background: #ffffff0c;
    border: 1px solid #ffffff1a;
    font-size: 13px;
    color: #d6dcf4;
  }
  .notif-cta {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 30px;
    padding: 0 11px;
    font-size: 12.5px;
    font-weight: 620;
    border-radius: 999px;
    background: #ffffff18;
    color: #f4f7ff;
    white-space: nowrap;
    flex: none;
  }
  .notif-cta:hover {
    background: #ffffff28;
  }

  .filter-bar {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .pill {
    height: 30px;
    padding: 0 11px;
    font-size: 13px;
    background: #ffffff0e;
    color: #c5c8e2;
  }
  .pill[aria-pressed='true'] {
    background: #d5ff781e;
    color: #d5ff78;
    box-shadow: inset 0 0 0 1px #d5ff7840;
  }

  .people {
    overflow-y: auto;
    overflow-x: hidden;
    max-height: min(335px, 42dvh);
    overscroll-behavior: contain;
    scrollbar-width: thin;
    touch-action: pan-y;
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 2px;
  }
  .person-group {
    padding: 6px 2px;
    border-bottom: 1px solid #ffffff0d;
    min-width: 0;
  }
  .person {
    display: grid;
    grid-template-columns: 36px minmax(0, 1fr) auto;
    grid-template-rows: 20px 18px;
    column-gap: 10px;
    row-gap: 1px;
    align-items: center;
    min-width: 0;
  }
  .person-group:last-child {
    border-bottom: 0;
  }
  .person-trigger {
    grid-column: 1 / 3;
    grid-row: 1 / 3;
    display: grid;
    grid-template-columns: 36px minmax(0, 1fr);
    grid-template-rows: 20px 18px;
    column-gap: 10px;
    row-gap: 1px;
    align-items: center;
    justify-items: start;
    width: 100%;
    min-width: 0;
    overflow: hidden;
    height: auto;
    padding: 2px 4px;
    margin: -2px -4px;
    border-radius: 12px;
    background: transparent;
    text-align: left;
  }
  .person-trigger:hover {
    background: #ffffff0c;
  }
  .avatar-slot {
    grid-column: 1;
    grid-row: 1 / 3;
    position: relative;
    width: 36px;
    height: 36px;
    flex: none;
    border-radius: 50%;
  }
  .person-trigger .name-line {
    grid-column: 2;
    grid-row: 1;
    max-width: 100%;
  }
  .sub-slot {
    grid-column: 2;
    grid-row: 2;
    min-width: 0;
    min-height: 18px;
    display: flex;
    align-items: center;
    pointer-events: none;
    z-index: 1;
  }
  .offline-sub {
    line-height: 18px;
    min-width: 0;
    font-size: 12.5px;
    color: #9398ba;
  }
  .fallback-name {
    font-style: italic;
    opacity: 0.78;
  }
  .avatar-slot :global(.friend-face) {
    width: 36px;
    height: 36px;
    border-radius: 50%;
    display: block;
  }
  .avatar-dot {
    position: absolute;
    right: -1px;
    bottom: -1px;
    width: 10px;
    height: 10px;
    border-radius: 50%;
    background: #7ae582;
    box-shadow: 0 0 0 2px #181a30;
  }
  .avatar-dot.playing {
    background: #d5ff78;
  }

  .identity {
    min-width: 0;
    flex: 1;
  }
  .name-line {
    display: flex;
    align-items: center;
    gap: 4px;
    min-width: 0;
  }
  .unread-pill {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 18px;
    height: 18px;
    padding: 0 5px;
    border-radius: 999px;
    background: #d5ff78;
    color: #131c0a;
    font-size: 11px;
    font-weight: 700;
    flex: none;
  }
  strong,
  small {
    display: block;
    text-overflow: ellipsis;
    white-space: nowrap;
    overflow: hidden;
  }
  strong {
    font-weight: 600;
  }
  p,
  small {
    margin: 0;
    color: #c3c6df;
    line-height: 1.4;
    overflow-wrap: anywhere;
  }
  small {
    font-size: 13px;
  }

  .row-actions {
    grid-column: 3;
    grid-row: 1 / 3;
    display: flex;
    align-items: center;
    gap: 6px;
    flex: none;
  }
  .row-cta {
    min-width: 78px;
    height: 34px;
    padding: 0 12px;
    font-size: 13.5px;
  }
  .star-btn {
    width: 34px;
    height: 34px;
    padding: 0;
    border-radius: 50%;
    background: transparent;
    color: #9da1c4;
  }
  .star-btn:hover {
    background: #ffffff14;
    color: #fff;
  }
  .star-btn.active {
    color: #f3c14b;
  }
  .dm-btn {
    background: #d5ff7820;
    color: #d5ff78;
    box-shadow: inset 0 0 0 1px #d5ff7840;
    height: 34px;
    padding: 0 12px;
    font-size: 13.5px;
  }
  .dm-btn:hover {
    background: #d5ff7832;
  }

  .status-sub {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 12.5px;
    line-height: 18px;
    color: #9be8a4;
    min-width: 0;
    max-width: 100%;
    overflow: hidden;
  }
  .status-sub span:not(.status-dot) {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .status-sub.playing {
    color: #d5ff78;
  }
  .status-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: currentColor;
    flex: none;
  }
  .playing-link {
    display: inline;
    height: auto;
    padding: 0;
    background: none;
    border-radius: 0;
    color: inherit;
    font-weight: 560;
    text-decoration: underline;
    text-underline-offset: 2px;
    overflow: hidden;
    text-overflow: ellipsis;
    pointer-events: auto;
  }
  .playing-link:hover {
    background: none;
    color: #fff;
  }

  /* Direct Message Thread */
  .dm-head {
    gap: 8px;
  }
  .dm-identity {
    flex: 1 1 0;
    flex-shrink: 1;
    min-width: 0;
    overflow: hidden;
    height: auto;
    padding: 4px 8px;
    border-radius: 12px;
    background: transparent;
    display: grid;
    justify-items: start;
    gap: 1px;
    text-align: left;
  }
  .dm-identity:hover {
    background: #ffffff0e;
  }
  .dm-status {
    font-size: 12.5px;
    color: #adb1cf;
  }
  .dm-status.online {
    color: #9be8a4;
  }
  .invite-pill {
    height: 34px;
    padding: 0 12px;
    font-size: 13px;
    background: #d5ff7820;
    color: #d5ff78;
    box-shadow: inset 0 0 0 1px #d5ff7840;
  }
  .invite-pill:hover {
    background: #d5ff7832;
  }
  .dm-head-actions {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex: none;
  }
  .call-btn,
  .icon-cta {
    width: 34px;
    height: 34px;
    padding: 0;
    border-radius: 50%;
    background: #ffffff14;
    color: #eef2ff;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
  }
  .call-btn:hover,
  .icon-cta:hover {
    background: #d5ff7828;
    color: #d5ff78;
  }
  .dm-offline-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 12.5px;
    color: #f4d38b;
    padding: 4px 2px 6px;
  }
  .iris-chat-link {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    color: #cdd2ef;
    text-decoration: none;
    font-weight: 560;
    flex: none;
    height: auto;
    padding: 0;
    background: transparent;
  }
  .iris-chat-link:hover {
    color: white;
    background: transparent;
  }

  .dm-log {
    display: flex;
    flex-direction: column;
    gap: 8px;
    height: clamp(140px, 28dvh, 250px);
    overflow-y: auto;
    padding: 12px;
    border-radius: 14px;
    background: #080a1b88;
    border: 1px solid #ffffff16;
    overscroll-behavior: contain;
    scrollbar-width: thin;
  }
  .dm-empty {
    margin: auto 0;
    text-align: center;
    font-size: 13.5px;
    color: #a6aac9;
  }
  .dm-msg {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 3px;
    max-width: 88%;
  }
  .dm-msg.mine {
    align-self: flex-end;
    align-items: flex-end;
  }
  .bubble {
    padding: 8px 12px;
    border-radius: 14px;
    background: #ffffff14;
    color: #f8f8ff;
    display: grid;
    gap: 6px;
  }
  .dm-msg.mine .bubble {
    background: #d5ff7822;
    box-shadow: inset 0 0 0 1px #d5ff7836;
  }
  .dm-text {
    color: inherit;
    font-size: 14.5px;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .invite-card {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    height: auto;
    padding: 8px 10px;
    border-radius: 11px;
    background: #0d1024c4;
    border: 1px solid #d5ff7848;
    color: #f8f8ff;
    text-decoration: none;
    white-space: normal;
  }
  .invite-card:hover {
    background: #141936;
  }
  .invite-meta {
    display: grid;
    gap: 1px;
    min-width: 0;
  }
  .invite-meta small {
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: #d5ff78;
  }
  .invite-meta strong {
    font-size: 13.5px;
  }
  .invite-cta {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    color: #d5ff78;
    font-size: 13px;
    font-weight: 640;
    flex: none;
  }
  .dm-day {
    align-self: center;
    margin: 4px 0 2px;
    padding: 2px 10px;
    border-radius: 999px;
    background: #ffffff0e;
    color: #9ba0c2;
    font-size: 11px;
    font-weight: 560;
    letter-spacing: 0.01em;
  }
  .dm-meta {
    font-size: 11.5px;
    color: #9ba0c2;
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .dm-time {
    font-variant-numeric: tabular-nums;
    opacity: 0.85;
  }
  .dm-msg:hover .dm-time {
    opacity: 1;
  }
  .dm-dot {
    opacity: 0.6;
  }
  .dm-meta.queued {
    color: #f4d38b;
  }
  .dm-meta.failed {
    color: #ff9eb0;
  }
  .dm-msg.mine .bubble:has(+ .dm-meta.queued) {
    background: #f4d38b18;
    box-shadow: inset 0 0 0 1px #f4d38b40;
  }
  .retry-link {
    height: auto;
    padding: 0 4px;
    background: transparent;
    color: #d5ff78;
    font-size: 11.5px;
    text-decoration: underline;
  }
  .retry-link:hover {
    background: transparent;
    color: #fff;
  }
  .dm-error {
    font-size: 13px;
    color: #ff9eb0;
  }
  .dm-footer {
    min-height: 44px;
    display: grid;
    align-items: center;
  }
  .dm-gate {
    display: grid;
    gap: 8px;
  }
  .dm-form {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .dm-form input {
    flex: 1;
    min-width: 0;
  }
  .send-btn {
    width: 42px;
    height: 42px;
    padding: 0;
    background: #d5ff78;
    color: #131c0a;
    flex: none;
  }
  .send-btn:hover:not(:disabled) {
    background: #e5ffab;
  }

  input,
  button,
  a {
    font: inherit;
    color: inherit;
    box-sizing: border-box;
    border: 0;
  }
  input {
    width: 100%;
    font-size: 16px;
    margin: 0;
    padding: 10px 14px;
    border-radius: 12px;
    background: #080a1b99;
    border: 1px solid #ffffff24;
    user-select: text;
  }
  button,
  a {
    cursor: pointer;
    display: inline-flex;
    flex-shrink: 0;
    align-items: center;
    justify-content: center;
    gap: 8px;
    background: #ffffff13;
    border-radius: 24px;
    height: 36px;
    padding: 0 14px;
    font-weight: 570;
    white-space: nowrap;
    text-decoration: none;
  }
  button:hover,
  a:hover {
    background: #ffffff24;
  }
  button:disabled {
    opacity: 0.55;
    cursor: default;
  }
  :is(button, input, a):focus-visible {
    outline: 2px solid #d5ff78;
    outline-offset: 2px;
  }
  .friends :global(.person-trigger),
  .person-trigger {
    min-width: 0;
    overflow: hidden;
  }
  .back {
    width: 36px;
    height: 36px;
    padding: 0;
  }
  .action {
    background: #d5ff78;
    color: #17220c;
    font-weight: 650;
    height: 42px;
  }
  .action:hover {
    background: #e5ffab;
  }
</style>
