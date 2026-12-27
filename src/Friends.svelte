<script lang="ts">
  import { onDestroy, tick } from 'svelte'
  import { decode, npubEncode } from 'nostr-tools/nip19'
  import Avatar from '@iris/svelte-ui/Avatar.svelte'
  import { DEFAULT_IMGPROXY_SETTINGS } from '@iris/svelte-ui/imgproxy'
  import { chatDayDivider, formatChatIso, formatChatTime, formatChatTooltip } from './chat-time'
  import { chatAddress, findFriends, follows, nameBatch, withNames, type Friend } from './friends'
  import {
    acceptMessageRequest,
    declineMessageRequest,
    friendChatStore,
    ingestFriendChatPresence,
    retryFriendMessage,
    sendFriendMessage,
    setActiveFriendThread,
    startFriendChat,
    syncFriendChatAllowed,
  } from './friend-chat'
  import { gamePersonal, setShowPresence } from './game-linear-store'
  import {
    closeNotificationsByTag,
    getNotificationPermission,
    requestNotificationPermission,
    subscribeNotificationPermission,
    type BrowserNotificationPermission,
  } from './notifications'
  import type { FriendPresence } from './presence'
  import { observeVerifiedFriendPeers } from './p2p-policy'
  import {
    fetchPublisherContext,
    ingestGraphEvents,
    publisherDirectory,
    watchPublishers,
  } from './publisher-directory'
  import { isHexPubkey } from './publisher-trust'
  import { hasExplicitPublisherName, publisherLabel } from './profile-name'
  import {
    recordContactsEvent,
    setFavoriteUser,
    setRelationsViewer,
    userRelations,
  } from './user-relations'
  import Icon from './Icon.svelte'
  import StableLabel from './StableLabel.svelte'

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
  let people: Friend[] | undefined
  let relayPresence = new Map<string, FriendPresence>()
  let shown = 0
  let term = ''
  let filter: 'all' | 'online' | 'favorites' = 'all'
  let busy = false
  let failed = false
  let selected: Friend | undefined
  let chatTarget: Friend | undefined
  let draft = ''
  let sendError = ''
  let logEl: HTMLDivElement | undefined
  let dmInput: HTMLInputElement | undefined
  let copy: 'ready' | 'copying' | 'manual' | 'copied' = 'ready'
  let target = ''
  let localProfileTarget: { pubkey: string; fallbackName?: string } | null = null

  let showRequests = false
  let handledDmPubkey: string | null = null
  $: if ((viewer ?? '') !== owner) reset(viewer ?? '')
  $: setRelationsViewer(owner || null)
  $: if (selected && target !== link) selected = undefined
  $: presence = mergePresence(relayPresence, $friendChatStore.presence)
  $: presenceEnabled = $gamePersonal.settings.showPresence

  $: requests = owner === $friendChatStore.viewer ? $friendChatStore.requests : []
  $: if (!requests.length) showRequests = false

  let lastScrollKey = ''

  function scrollIfNew(pubkey: string, count: number) {
    const key = pubkey ? `${pubkey}:${count}` : ''
    if (!key || key === lastScrollKey) return
    lastScrollKey = key
    void tick().then(() => {
      if (logEl) logEl.scrollTop = logEl.scrollHeight
    })
  }

  $: quickPeople = buildQuickPeople(owner, people, $userRelations.favorites, $friendChatStore.threads, $publisherDirectory.profiles)
  $: allEntries = buildEntries(owner, people ?? [], shown, $userRelations.favorites, $friendChatStore.threads, $publisherDirectory.profiles)
  $: onlineCount = allEntries.filter((p) => presence.has(p.pubkey)).length
  $: favoritesCount = allEntries.filter((p) => $userRelations.favorites.has(p.pubkey)).length
  $: matches = rankEntries(
    findFriends(allEntries, term).filter((p) => {
      if (filter === 'online') return presence.has(p.pubkey)
      if (filter === 'favorites') return $userRelations.favorites.has(p.pubkey)
      return true
    }),
    presence,
    $userRelations.favorites,
    $friendChatStore.unread,
  )
  $: directLookupPubkey = parseDirectPubkey(term, owner, matches)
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

  function mergePresence(
    relaysMap: Map<string, FriendPresence>,
    liveMap: ReadonlyMap<string, FriendPresence>,
  ): Map<string, FriendPresence> {
    const out = new Map<string, FriendPresence>(relaysMap)
    for (const [pk, item] of liveMap) {
      const prev = out.get(pk)
      if (!prev || item.updatedAt >= prev.updatedAt || (!prev.fipsPeer && item.fipsPeer)) {
        out.set(pk, item)
      }
    }
    return out
  }

  function makeFriend(pubkey: string, fallback = ''): Friend {
    const profile = $publisherDirectory.profiles.get(pubkey)
    const name = fallback || profile?.display_name || profile?.name || ''
    return { pubkey, npub: npubEncode(pubkey), name }
  }

  function buildQuickPeople(
    viewer: string,
    loaded: Friend[] | undefined,
    favorites: ReadonlySet<string>,
    threads: ReadonlyMap<string, readonly unknown[]>,
    profiles: ReadonlyMap<string, { display_name?: string; name?: string }>,
  ): Friend[] {
    if (!viewer || loaded) return []
    const keys = new Set<string>([...threads.keys(), ...favorites])
    keys.delete(viewer)
    return [...keys].map((pubkey) => {
      const profile = profiles.get(pubkey)
      return { pubkey, npub: npubEncode(pubkey), name: profile?.display_name || profile?.name || '' }
    })
  }

  function buildEntries(
    viewer: string,
    loaded: Friend[],
    limit: number,
    favorites: ReadonlySet<string>,
    threads: ReadonlyMap<string, readonly unknown[]>,
    profiles: ReadonlyMap<string, { display_name?: string; name?: string }>,
  ): Friend[] {
    const map = new Map<string, Friend>()
    for (const person of loaded.slice(0, limit)) {
      const profile = profiles.get(person.pubkey)
      map.set(person.pubkey, {
        ...person,
        name: person.name || profile?.display_name || profile?.name || '',
      })
    }
    for (const pubkey of [...threads.keys(), ...favorites]) {
      if (!isHexPubkey(pubkey) || pubkey === viewer || map.has(pubkey)) continue
      const profile = profiles.get(pubkey)
      map.set(pubkey, {
        pubkey,
        npub: npubEncode(pubkey),
        name: profile?.display_name || profile?.name || '',
      })
    }
    return [...map.values()]
  }

  function rankEntries(
    entries: Friend[],
    statusMap: Map<string, FriendPresence>,
    favorites: ReadonlySet<string>,
    unreadMap: ReadonlyMap<string, number>,
  ): Friend[] {
    return entries
      .map((item, idx) => ({
        item,
        idx,
        unread: unreadMap.get(item.pubkey) ?? 0,
        fips: Boolean(statusMap.get(item.pubkey)?.fipsPeer),
        online: statusMap.has(item.pubkey),
        fav: favorites.has(item.pubkey),
      }))
      .sort((a, b) => {
        if (b.unread !== a.unread) return b.unread - a.unread
        if (a.fips !== b.fips) return a.fips ? -1 : 1
        if (a.online !== b.online) return a.online ? -1 : 1
        if (a.fav !== b.fav) return a.fav ? -1 : 1
        return a.idx - b.idx
      })
      .map((x) => x.item)
  }

  function parseDirectPubkey(raw: string, viewer: string, existing: Friend[]): string | null {
    const clean = raw.trim().replace(/^@/, '')
    if (!clean) return null
    let pubkey: string | null = null
    if (isHexPubkey(clean.toLowerCase())) {
      pubkey = clean.toLowerCase()
    } else if (clean.startsWith('npub1') && clean.length >= 50) {
      try {
        const decoded = decode(clean)
        if (decoded.type === 'npub' && isHexPubkey(decoded.data)) pubkey = decoded.data
      } catch {
        pubkey = null
      }
    }
    if (!pubkey || pubkey === viewer || existing.some((p) => p.pubkey === pubkey)) return null
    return pubkey
  }

  function reset(next: string) {
    request.abort()
    request = new AbortController()
    setActiveFriendThread(null)
    owner = next
    showRequests = false
    people = selected = chatTarget = undefined
    relayPresence = new Map()
    shown = 0
    target = term = draft = sendError = ''
    filter = 'all'
    busy = failed = false
    localProfileTarget = null
  }

  async function refreshPresenceFor(pubkeys: string[], signal: AbortSignal) {
    if (!pubkeys.length || !$gamePersonal.settings.showPresence) return
    try {
      const { fetchFriendsPresence } = await import('./presence')
      const found = await fetchFriendsPresence(pubkeys, signal)
      if (signal.aborted || !found.size) return
      relayPresence = new Map([...relayPresence, ...found])
      ingestFriendChatPresence(found.values())
      observeVerifiedFriendPeers(
        [...found.values()].map((entry) => entry.fipsPeer).filter((peer): peer is string => Boolean(peer)),
      )
    } catch {
      /* Presence lookup is best-effort. */
    }
  }

  async function load() {
    if (busy || !owner) return
    const { signal } = request
    busy = true
    failed = false
    try {
      const list =
        people ??
        (await follows(owner, signal, (event) => {
          recordContactsEvent(event)
          void ingestGraphEvents([event])
        }))
      if (signal.aborted) return
      people = list
      syncFriendChatAllowed(owner, [...list.map((p) => p.pubkey), ...$userRelations.mutualFavorites])
      const start = shown
      shown = Math.min(list.length, shown + nameBatch)
      const page = await withNames(list.slice(start, shown), signal)
      if (!signal.aborted) {
        people = [...list.slice(0, start), ...page, ...list.slice(shown)]
        const keysToCheck = [...new Set([...page.map((p) => p.pubkey), ...$userRelations.favorites])]
        watchPublishers(keysToCheck)
        void fetchPublisherContext(keysToCheck, signal, { includeViewerLists: false }).catch(() => {})
        void refreshPresenceFor(keysToCheck, signal)
      }
    } catch {
      if (!signal.aborted) failed = true
    } finally {
      if (!signal.aborted) busy = false
    }
  }

  let notifPermission: BrowserNotificationPermission = getNotificationPermission()
  $: notificationsEnabled = $gamePersonal.settings.desktopNotifications

  async function enableNotifications() {
    notifPermission = await requestNotificationPermission()
  }

  function goOnline() {
    if (!owner) return
    setShowPresence(true)
    void startFriendChat(owner)
    const keys = [...new Set([...allEntries.map((p) => p.pubkey), ...quickPeople.map((p) => p.pubkey)])]
    if (keys.length) void refreshPresenceFor(keys, request.signal)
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
    void fetchPublisherContext([person.pubkey], request.signal).catch(() => {})
    void tick().then(() => {
      if (logEl) logEl.scrollTop = logEl.scrollHeight
      dmInput?.focus({ preventScroll: true })
    })
  }

  function openDmByPubkey(pubkey: string) {
    const existing =
      (allEntries ?? []).find((p) => p.pubkey === pubkey) ??
      (quickPeople ?? []).find((p) => p.pubkey === pubkey)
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

  // Only the clipboard gets the invite. Chat still needs the player to paste
  // and send it, and browsers may require a separate click to open a new tab.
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
  {@const status = presence.get(person.pubkey)}
  {@const isFav = $userRelations.favorites.has(person.pubkey)}
  {@const unreadCount = $friendChatStore.unread.get(person.pubkey) ?? 0}
  {@const hasThread = $friendChatStore.threads.has(person.pubkey)}
  {@const showSub = Boolean(status || presenceEnabled)}
  <div class="person" class:compact={!showSub} data-friend={person.pubkey}>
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
        {#if status}
          <span class="avatar-dot" class:playing={status.status === 'playing'}></span>
        {/if}
      </span>
      <span class="name-line">
        <strong dir="auto" class:fallback-name={isFallback}>{label}</strong>
        {#if unreadCount > 0}<span class="unread-pill" aria-label={`${unreadCount} unread`}>{unreadCount}</span>{/if}
      </span>
    </button>
    {#if showSub}
      <div class="sub-slot">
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
        {:else}
          <small class="offline-sub">Offline</small>
        {/if}
      </div>
    {/if}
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
        {#if presenceEnabled}
          <button
            type="button"
            class="icon-cta"
            title={`Message ${label} (sends when online)`}
            aria-label={`Message ${label}`}
            onclick={() => openDm(person)}
          >
            <Icon name="chat" size={15} />
          </button>
        {/if}
        <button type="button" class="row-cta" aria-label={'Invite ' + label} onclick={() => choose(person)}
          >Invite</button
        >
      {:else if presenceEnabled}
        <button
          type="button"
          class="row-cta"
          aria-label={`Message ${label}`}
          onclick={() => openDm(person)}
        >
          Message
        </button>
      {:else}
        <a
          class="row-cta"
          href={chatAddress(person.pubkey)}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={'Open Iris Chat with ' + label}>Chat {@render external()}</a
        >
      {/if}
    </div>
  </div>
{/snippet}

<div class="friends">
  {#if requests.length && !chatTarget && !selected && !showRequests}
    <button class="request-link" type="button" onclick={() => (showRequests = true)}>
      <Icon name="chat" size={17} />
      Message requests
      <span>{requests.length}</span>
      <Icon name="right" size={14} />
    </button>
  {/if}
  {#if !viewer}
    <div class="prompt">
      <p>Find people you follow on Iris.</p>
      <button type="button" onclick={login}>Sign in</button>
    </div>
  {:else if showRequests}
    <div class="dm-head">
      <button type="button" class="back" aria-label="Back to friends" onclick={() => (showRequests = false)}
        ><Icon name="back" size={18} /></button
      >
      <strong>Message requests</strong>
    </div>
    <p class="request-help">Requests expire after 7 days. Accept to chat and receive notifications.</p>
    <div class="people">
      {#each requests as message (message.from)}
        {@const pk = message.from}
        {@const label = publisherLabel(pk, $publisherDirectory.profiles.get(pk))}
        <div class="message-request">
          <strong dir="auto">{label}</strong>
          <p dir="auto">{message.text || 'Game invitation'}</p>
          <div class="request-actions">
            <button type="button" class="pill" onclick={() => declineMessageRequest(owner, pk)}>Decline</button>
            <button
              type="button"
              class="online-cta"
              onclick={() => {
                if (acceptMessageRequest(owner, pk)) {
                  openDmByPubkey(pk)
                  if (!presence.get(pk)?.fipsPeer) void refreshPresenceFor([pk], request.signal)
                }
              }}>Accept</button
            >
          </div>
        </div>
      {/each}
    </div>
  {:else if chatTarget}
    {@const friend = chatTarget}
    {@const prof = $publisherDirectory.profiles.get(friend.pubkey) ?? null}
    {@const friendLabel = publisherLabel(friend.pubkey, prof, friend.name)}
    {@const friendStatus = presence.get(friend.pubkey)}
    {@const canSendLive = Boolean(presenceEnabled && $friendChatStore.connected && friendStatus?.fipsPeer)}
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
        <small class="dm-status" class:online={Boolean(friendStatus?.fipsPeer)}>
          {#if friendStatus?.status === 'playing' && friendStatus.gameName}
            Playing {friendStatus.gameName}
          {:else if friendStatus?.fipsPeer}
            Online · Direct chat
          {:else if friendStatus}
            Online
          {:else}
            Offline
          {/if}
        </small>
      </button>
      {#if canSendLive}
        <div class="dm-head-actions">
          {#if $friendChatStore.friends.has(friend.pubkey)}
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
          {/if}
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
            : `${friendLabel} is offline. Messages sent here stay queued on this device until they come online.`}
        </p>
      {/each}
    </div>

    {#if sendError}<p class="dm-error" role="alert">{sendError}</p>{/if}

    <div class="dm-footer">
      {#if !presenceEnabled}
        <div class="dm-gate">
          <p>Go online to send direct messages.</p>
          <button type="button" class="action" onclick={goOnline}>Go online</button>
        </div>
      {:else}
        {#if !friendStatus?.fipsPeer}
          <div class="dm-offline-bar">
            <span>{!$friendChatStore.connected ? 'Connecting…' : 'Offline · Messages queue until online'}</span>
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
            placeholder={friendStatus?.fipsPeer
              ? `Message ${friendLabel}`
              : `Queue message for ${friendLabel}`}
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
  {:else if !people}
    {#if !presenceEnabled}
      <div class="online-bar">
        <span>Go online to message friends live</span>
        <button type="button" class="online-cta" onclick={goOnline}>Go online</button>
      </div>
    {:else if notificationsEnabled && notifPermission === 'default'}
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
    <div class="prompt">
      <p role="status">{failed ? 'Couldn’t find your public follows.' : 'People you follow on Iris'}</p>
      <button type="button" class="load-btn" onclick={load} disabled={busy}>
        <StableLabel
          active={busy ? 'Loading…' : failed ? 'Try again' : 'Load friends'}
          states={['Load friends', 'Loading…', 'Try again']}
        />
      </button>
    </div>
    {#if quickPeople.length}
      <div class="people">
        {#each quickPeople as person (person.pubkey)}
          <div class="person-group">{@render friendRow(person)}</div>
        {/each}
      </div>
    {/if}
  {:else}
    {#if !presenceEnabled}
      <div class="online-bar">
        <span>Go online to message friends live</span>
        <button type="button" class="online-cta" onclick={goOnline}>Go online</button>
      </div>
    {:else if notificationsEnabled && notifPermission === 'default'}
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
    <input
      type="search"
      aria-label="Find a friend"
      placeholder="Find a friend"
      bind:value={term}
      maxlength="96"
      autocomplete="off"
    />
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
    <div class="people">
      {#if directLookupPubkey}
        {@const lookup = makeFriend(directLookupPubkey)}
        <div class="person-group lookup-row">
          <div class="lookup-person">
            <div class="identity">
              <strong
                >{publisherLabel(
                  lookup.pubkey,
                  $publisherDirectory.profiles.get(lookup.pubkey),
                  lookup.name,
                )}</strong
              >
              <small>Open profile card to follow or favorite</small>
            </div>
            <button type="button" class="dm-btn" onclick={() => openProfile(lookup)}>View profile</button>
          </div>
        </div>
      {/if}
      {#each matches as person (person.pubkey)}
        <div class="person-group">{@render friendRow(person)}</div>
      {:else}
        {#if !busy && !directLookupPubkey}
          <p>
            {#if !people.length && !$userRelations.favorites.size}
              When you follow or favorite people on Iris, they’ll appear here.
            {:else if filter === 'online'}
              No friends online right now.
            {:else if filter === 'favorites'}
              No favorite users yet. Tap ★ on any profile to save privately.
            {:else}
              No matches in the names loaded so far.
            {/if}
          </p>
        {/if}
      {/each}
      {#if busy}
        <p role="status">Loading names…</p>
      {:else if shown < people.length}
        <button type="button" class="more" onclick={load}>Load more names · {shown} of {people.length}</button>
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
      presence={localProfileTarget ? (presence.get(localProfileTarget.pubkey) ?? null) : null}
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
  .request-link,
  .request-actions {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .request-link {
    background: #ffffff0d;
    color: #e8e9fe;
    padding: 11px 14px;
    border-radius: 12px;
  }
  .request-link span {
    margin-left: auto;
    font-variant-numeric: tabular-nums;
  }
  .message-request {
    display: grid;
    gap: 8px;
    padding: 13px;
    border-radius: 14px;
    background: #ffffff0a;
    overflow-wrap: anywhere;
  }
  .request-actions {
    justify-content: flex-end;
  }
  .request-help,
  .message-request p {
    margin: 0;
    font-size: 14px;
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
  .load-btn {
    min-width: 112px;
  }
  .online-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 8px 10px 8px 12px;
    border-radius: 13px;
    background: #d5ff7812;
    border: 1px solid #d5ff7830;
    font-size: 13.5px;
    color: #e4f0cf;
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
  .person.compact .person-trigger .name-line {
    grid-row: 1 / 3;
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
    flex: 1;
    min-width: 0;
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
  .dm-identity {
    flex: 1 1 0;
    flex-shrink: 1;
    min-width: 0;
    overflow: hidden;
  }
  .back {
    width: 36px;
    height: 36px;
    padding: 0;
  }
  .more {
    display: flex;
    margin: 8px auto 4px;
    font-size: 14px;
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
