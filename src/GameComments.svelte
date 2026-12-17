<script module lang="ts">
  import type { ParsedComment, ParsedCommentLike, ParsedDeletion } from './comments'

  interface ThreadBucket {
    comments: Map<string, ParsedComment>
    likes: Map<string, ParsedCommentLike>
    deletions: Map<string, ParsedDeletion>
    ready: boolean
  }

  const MAX_CACHED_THREADS = 24
  const threadCache = new Map<string, ThreadBucket>()

  function readBucket(key: string): ThreadBucket {
    const existing = threadCache.get(key)
    if (existing) {
      threadCache.delete(key)
      threadCache.set(key, existing)
      return existing
    }
    const fresh: ThreadBucket = {
      comments: new Map(),
      likes: new Map(),
      deletions: new Map(),
      ready: false,
    }
    threadCache.set(key, fresh)
    if (threadCache.size > MAX_CACHED_THREADS) {
      const oldest = threadCache.keys().next().value
      if (oldest !== undefined) threadCache.delete(oldest)
    }
    return fresh
  }
</script>

<script lang="ts">
  import { untrack } from 'svelte'
  import { verifyEvent, type Event } from 'nostr-tools/pure'
  import type { Filter } from 'nostr-tools/filter'
  import Icon from './Icon.svelte'
  import Publisher from './Publisher.svelte'
  import {
    COMMENT_KIND,
    DELETION_KIND,
    MAX_COMMENT_LENGTH,
    MAX_RAW_COMMENTS,
    MAX_RAW_DELETIONS,
    MAX_RAW_REACTIONS,
    REACTION_KIND,
    buildCommentDraft,
    buildCommentLikeDraft,
    buildCommentThreads,
    buildDeletionTombstones,
    buildUnlikeDraft,
    commentProximityRank,
    filterVisibleComments,
    formatRelativeTime,
    gameCommentAnchor,
    legacyHapsCoordinate,
    parseComment,
    parseCommentLike,
    parseDeletion,
    summarizeCommentLikes,
    type CommentLikeSummary,
    type CommentSort,
  } from './comments'
  import { profileHref } from './entries'
  import { acknowledgePublicLike, needsPublicLikeConfirm } from './game-likes'
  import { publishPublicNostr, subscribePublicNostr } from './nostr-bus'
  import { resolveBrowserSigner } from './presence'
  import {
    ensureGraph,
    fetchPublisherContext,
    isSocialGraphAuthorAllowed,
    publisherDirectory,
    relationshipFor,
    watchPublishers,
  } from './publisher-directory'
  import { directoryRelays } from './relays'
  import { userRelations } from './user-relations'

  interface Props {
    publisher: string
    packageName: string
    version?: string
    releaseId?: string
    viewer: string | null
    onOpenProfile?: (pubkey: string, fallbackName?: string) => void
    onSignIn?: () => void
  }

  let {
    publisher,
    packageName,
    version = '',
    releaseId = '',
    viewer,
    onOpenProfile,
    onSignIn,
  }: Props = $props()

  const anchor = $derived.by(() => {
    try {
      return gameCommentAnchor(publisher, packageName)
    } catch {
      return null
    }
  })

  const coordinates = $derived.by(() => {
    const set = new Set<string>()
    if (!anchor) return set
    set.add(anchor.coordinate)
    set.add(legacyHapsCoordinate(anchor.pubkey, anchor.appId))
    return set
  })

  const releaseSet = $derived.by(() => {
    const set = new Set<string>()
    if (/^[0-9a-f]{64}$/.test(releaseId)) set.add(releaseId)
    return set
  })

  const threadKey = $derived(anchor ? `${anchor.coordinate}|${releaseId}` : '')

  let rawComments = $state.raw<Map<string, ParsedComment>>(new Map())
  let rawLikes = $state.raw<Map<string, ParsedCommentLike>>(new Map())
  let rawDeletions = $state.raw<Map<string, ParsedDeletion>>(new Map())
  let threadReady = $state(false)
  let sort = $state<CommentSort>('top')
  let draft = $state('')
  let replyTo = $state<{ id: string; pubkey: string } | null>(null)
  let replyDraft = $state('')
  let posting = $state(false)
  let likingIds = $state.raw<Set<string>>(new Set())
  let pendingConfirmComment = $state<ParsedComment | null>(null)
  let confirmDialog = $state<HTMLDialogElement | undefined>(undefined)
  let error = $state('')
  const ownReactionTime = new Map<string, number>()

  $effect(() => {
    if (!pendingConfirmComment || !confirmDialog) return
    if (!confirmDialog.open) confirmDialog.showModal()
  })

  function closeConfirmDialog() {
    pendingConfirmComment = null
    if (confirmDialog?.open) confirmDialog.close()
  }

  function syncFromBucket(key: string) {
    const bucket = readBucket(key)
    rawComments = new Map(bucket.comments)
    rawLikes = new Map(bucket.likes)
    rawDeletions = new Map(bucket.deletions)
    threadReady = bucket.ready
  }

  function mutateBucket(key: string, fn: (bucket: ThreadBucket) => boolean) {
    const bucket = readBucket(key)
    if (!fn(bucket)) return
    rawComments = new Map(bucket.comments)
    rawLikes = new Map(bucket.likes)
    rawDeletions = new Map(bucket.deletions)
    threadReady = bucket.ready
  }

  // Subscribe to NIP-22 comments for this game coordinate (+ legacy Haps coordinate / release ID).
  $effect(() => {
    const key = threadKey
    const currentAnchor = anchor
    const coordSet = coordinates
    const relSet = releaseSet
    draft = ''
    replyTo = null
    replyDraft = ''
    error = ''
    if (!key || !currentAnchor) {
      rawComments = new Map()
      rawLikes = new Map()
      rawDeletions = new Map()
      threadReady = true
      return
    }

    untrack(() => syncFromBucket(key))
    void ensureGraph()

    const coords = [...coordSet]
    const relIds = [...relSet]
    const filters: Filter[] = [
      { kinds: [COMMENT_KIND], '#A': coords, limit: 200 },
      ...(relIds.length ? [{ kinds: [COMMENT_KIND], '#E': relIds, limit: 200 }] : []),
    ]

    let closed = false
    let sub: { close: () => void } | undefined
    const stopSub = () => {
      sub?.close()
      sub = undefined
    }

    const ingestComment = (event: Event) => {
      if (closed) return
      const parsed = parseComment(event, coordSet, relSet)
      if (!parsed) return
      mutateBucket(key, (bucket) => {
        if (bucket.comments.has(parsed.id) || bucket.comments.size >= MAX_RAW_COMMENTS) return false
        bucket.comments.set(parsed.id, parsed)
        return true
      })
    }

    const startSub = () => {
      stopSub()
      if (closed || document.hidden) return
      sub = subscribePublicNostr(
        filters,
        {
          onEvent: ingestComment,
          onEose() {
            if (closed) return
            mutateBucket(key, (bucket) => {
              if (bucket.ready) return false
              bucket.ready = true
              return true
            })
          },
        },
        {
          relays: directoryRelays,
          includeIndex: false,
          includeP2P: true,
          cache: 'cache-first',
        },
      )
    }

    const fallbackTimer = setTimeout(() => {
      if (closed) return
      mutateBucket(key, (bucket) => {
        if (bucket.ready) return false
        bucket.ready = true
        return true
      })
    }, 5000)

    const onVisibility = () => {
      if (document.hidden) stopSub()
      else if (!sub) startSub()
    }
    const onOnline = () => {
      if (!document.hidden) startSub()
    }

    startSub()
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('online', onOnline)

    return () => {
      closed = true
      clearTimeout(fallbackTimer)
      stopSub()
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('online', onOnline)
    }
  })

  const tombstones = $derived(buildDeletionTombstones(rawDeletions.values()))

  // Strictly filter visible comments to non-muted, non-overmuted authors within the active social graph
  // (always allowing the signed-in viewer and the game's own publisher unless directly muted).
  const visibleComments = $derived.by(() => {
    void $publisherDirectory.graphVersion
    void $publisherDirectory.viewer
    const gameAuthor = anchor?.pubkey
    return filterVisibleComments(rawComments.values(), tombstones, (pk) =>
      isSocialGraphAuthorAllowed(pk, gameAuthor),
    )
  })

  const visibleCommentIdList = $derived.by(() =>
    visibleComments
      .map((c) => c.id)
      .sort()
      .slice(0, 120),
  )
  const visibleCommentIdKey = $derived(visibleCommentIdList.join(','))

  // Watch and fetch profiles ONLY for visible, in-graph comment authors (never for filtered spam).
  const visibleAuthorKey = $derived.by(() => {
    const authors = [...new Set(visibleComments.map((c) => c.pubkey))].sort()
    return authors.join(',')
  })
  $effect(() => {
    if (!visibleAuthorKey) return
    const authors = visibleAuthorKey.split(',')
    watchPublishers(authors)
    const controller = new AbortController()
    void fetchPublisherContext(authors, controller.signal, { includeViewerLists: false }).catch(() => {})
    return () => controller.abort()
  })

  // Subscribe to NIP-25 likes (kind 7) and comment deletions (kind 5) for visible comments only.
  $effect(() => {
    const key = threadKey
    const idKey = visibleCommentIdKey
    if (!key || !idKey) return
    const ids = idKey.split(',')
    const idSet = new Set(ids)
    let closed = false
    let sub: { close: () => void } | undefined

    const stopSub = () => {
      sub?.close()
      sub = undefined
    }

    const startSub = () => {
      stopSub()
      if (closed || document.hidden) return
      sub = subscribePublicNostr(
        [{ kinds: [REACTION_KIND, DELETION_KIND], '#e': ids, limit: 400 }],
        {
          onEvent(event) {
            if (closed) return
            if (event.kind === REACTION_KIND) {
              const parsed = parseCommentLike(event, idSet)
              if (!parsed) return
              if (viewer && parsed.pubkey === viewer) {
                const reactKey = `${parsed.pubkey}:${parsed.targetId}`
                ownReactionTime.set(reactKey, Math.max(ownReactionTime.get(reactKey) ?? 0, parsed.createdAt))
              }
              mutateBucket(key, (bucket) => {
                if (bucket.likes.has(parsed.id) || bucket.likes.size >= MAX_RAW_REACTIONS) return false
                bucket.likes.set(parsed.id, parsed)
                return true
              })
            } else if (event.kind === DELETION_KIND) {
              const parsed = parseDeletion(event)
              if (!parsed) return
              mutateBucket(key, (bucket) => {
                if (bucket.deletions.has(parsed.id) || bucket.deletions.size >= MAX_RAW_DELETIONS) return false
                bucket.deletions.set(parsed.id, parsed)
                return true
              })
            }
          },
        },
        {
          relays: directoryRelays,
          includeIndex: false,
          includeP2P: true,
          cache: 'cache-first',
        },
      )
    }

    const onVisibility = () => {
      if (document.hidden) stopSub()
      else if (!sub) startSub()
    }
    const onOnline = () => {
      if (!document.hidden) startSub()
    }

    const debounceTimer = setTimeout(startSub, 80)
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('online', onOnline)

    return () => {
      closed = true
      clearTimeout(debounceTimer)
      stopSub()
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('online', onOnline)
    }
  })

  // Subscribe to NIP-09 deletions (kind 5) referencing active like events so unlikes persist across reloads.
  const activeReactionIdKey = $derived.by(() => {
    void $publisherDirectory.graphVersion
    void $publisherDirectory.viewer
    const visibleSet = new Set(visibleCommentIdList)
    const ids: string[] = []
    for (const like of rawLikes.values()) {
      if (!visibleSet.has(like.targetId)) continue
      if (!isSocialGraphAuthorAllowed(like.pubkey)) continue
      ids.push(like.id)
    }
    return ids.sort().slice(0, 120).join(',')
  })

  $effect(() => {
    const key = threadKey
    const idKey = activeReactionIdKey
    if (!key || !idKey) return
    const ids = idKey.split(',')
    let closed = false
    let sub: { close: () => void } | undefined

    const stopSub = () => {
      sub?.close()
      sub = undefined
    }

    const startSub = () => {
      stopSub()
      if (closed || document.hidden) return
      sub = subscribePublicNostr(
        [{ kinds: [DELETION_KIND], '#e': ids, limit: 200 }],
        {
          onEvent(event) {
            if (closed || event.kind !== DELETION_KIND) return
            const parsed = parseDeletion(event)
            if (!parsed) return
            mutateBucket(key, (bucket) => {
              if (bucket.deletions.has(parsed.id) || bucket.deletions.size >= MAX_RAW_DELETIONS) return false
              bucket.deletions.set(parsed.id, parsed)
              return true
            })
          },
        },
        {
          relays: directoryRelays,
          includeIndex: false,
          includeP2P: true,
          cache: 'cache-first',
        },
      )
    }

    const debounceTimer = setTimeout(startSub, 160)
    return () => {
      closed = true
      clearTimeout(debounceTimer)
      stopSub()
    }
  })

  // Strictly count likes ONLY from non-muted, non-overmuted accounts within the active social graph (or self).
  const likeMap = $derived.by((): Map<string, CommentLikeSummary> => {
    void $publisherDirectory.graphVersion
    void $publisherDirectory.viewer
    const visibleSet = new Set(visibleCommentIdList)
    const scopedLikes: ParsedCommentLike[] = []
    for (const like of rawLikes.values()) {
      if (visibleSet.has(like.targetId)) scopedLikes.push(like)
    }
    return summarizeCommentLikes(
      scopedLikes,
      tombstones,
      (pk) => isSocialGraphAuthorAllowed(pk),
      viewer,
    )
  })

  const viewerHasLikedAnyComment = $derived.by(() => {
    for (const summary of likeMap.values()) {
      if (summary.likedByViewer) return true
    }
    return false
  })

  $effect(() => {
    if (viewer && viewerHasLikedAnyComment) acknowledgePublicLike(viewer)
  })

  const threads = $derived.by(() => {
    const dir = $publisherDirectory
    const gameAuthor = anchor?.pubkey
    return buildCommentThreads(visibleComments, {
      order: sort,
      likes: likeMap,
      proximityFor: (pk) => commentProximityRank(relationshipFor(dir, pk), pk === gameAuthor),
    })
  })

  const showLoading = $derived(!threads.length && (!threadReady || !$publisherDirectory.graphReady))

  function profileUrl(pubkey: string): string {
    try {
      return profileHref({ author: pubkey })
    } catch {
      return ''
    }
  }

  function handleProfileClick(e: MouseEvent, pubkey: string) {
    if (onOpenProfile && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && e.button === 0) {
      e.preventDefault()
      onOpenProfile(pubkey)
    }
  }

  async function postComment(text: string, parent?: { id: string; pubkey: string }) {
    if (posting || !anchor || !text.trim()) return
    if (!viewer) {
      onSignIn?.()
      return
    }
    error = ''
    posting = true
    try {
      const signer = await resolveBrowserSigner(viewer)
      if (!signer) {
        throw new Error('Sign in with Nostr to comment.')
      }
      const draftEvent = buildCommentDraft(anchor, text, parent, parent ? '' : version)
      const signed = await signer.signEvent(draftEvent)
      if (!signed || signed.kind !== COMMENT_KIND || signed.pubkey !== viewer || !verifyEvent(signed)) {
        throw new Error('Could not verify signed comment.')
      }
      const res = await publishPublicNostr(signed, { relays: directoryRelays, includeP2P: true })
      if (!res.accepted) {
        throw new Error('No relay accepted the comment. Try again in a moment.')
      }
      const parsed = parseComment(signed, coordinates, releaseSet)
      if (parsed && threadKey) {
        mutateBucket(threadKey, (bucket) => {
          bucket.comments.set(parsed.id, parsed)
          return true
        })
      }
      if (parent) {
        replyDraft = ''
        replyTo = null
      } else {
        draft = ''
      }
    } catch (e) {
      error = e instanceof Error ? e.message : 'Could not publish comment.'
    } finally {
      posting = false
    }
  }

  function handleLikeClick(comment: ParsedComment) {
    if (!viewer) {
      onSignIn?.()
      return
    }
    const alreadyLiked = Boolean(likeMap.get(comment.id)?.likedByViewer)
    if (!alreadyLiked && needsPublicLikeConfirm(viewer, viewerHasLikedAnyComment)) {
      pendingConfirmComment = comment
      return
    }
    void toggleLike(comment)
  }

  function confirmCommentLike() {
    const target = pendingConfirmComment
    if (viewer) acknowledgePublicLike(viewer)
    closeConfirmDialog()
    if (target) void toggleLike(target)
  }

  async function toggleLike(comment: ParsedComment) {
    if (!viewer) {
      onSignIn?.()
      return
    }
    if (likingIds.has(comment.id) || !threadKey) return
    error = ''
    const nextBusy = new Set(likingIds)
    nextBusy.add(comment.id)
    likingIds = nextBusy
    const key = threadKey
    const reactKey = `${viewer}:${comment.id}`

    try {
      const signer = await resolveBrowserSigner(viewer)
      if (!signer) {
        throw new Error('Sign in with Nostr to like comments.')
      }
      const summary = likeMap.get(comment.id)
      if (summary?.likedByViewer && summary.viewerReactions.length > 0) {
        const nowSec = Math.max(Math.floor(Date.now() / 1000), ownReactionTime.get(reactKey) ?? 0)
        const draftDel = buildUnlikeDraft(summary.viewerReactions, nowSec)
        const signed = await signer.signEvent(draftDel)
        if (!signed || signed.kind !== DELETION_KIND || signed.pubkey !== viewer || !verifyEvent(signed)) {
          throw new Error('Could not verify unlike event.')
        }
        const res = await publishPublicNostr(signed, { relays: directoryRelays, includeP2P: true })
        if (!res.accepted) {
          throw new Error('No relay accepted the update. Try again in a moment.')
        }
        ownReactionTime.set(reactKey, signed.created_at)
        const parsed = parseDeletion(signed)
        if (parsed) {
          mutateBucket(key, (bucket) => {
            bucket.deletions.set(parsed.id, parsed)
            return true
          })
        }
      } else {
        const nowSec = Math.max(Math.floor(Date.now() / 1000), (ownReactionTime.get(reactKey) ?? 0) + 1)
        const draftLike = buildCommentLikeDraft({ id: comment.id, pubkey: comment.pubkey }, nowSec)
        const signed = await signer.signEvent(draftLike)
        if (!signed || signed.kind !== REACTION_KIND || signed.pubkey !== viewer || !verifyEvent(signed)) {
          throw new Error('Could not verify like event.')
        }
        const res = await publishPublicNostr(signed, { relays: directoryRelays, includeP2P: true })
        if (!res.accepted) {
          throw new Error('No relay accepted the like. Try again in a moment.')
        }
        ownReactionTime.set(reactKey, signed.created_at)
        acknowledgePublicLike(viewer)
        const parsed = parseCommentLike(signed)
        if (parsed) {
          mutateBucket(key, (bucket) => {
            bucket.likes.set(parsed.id, parsed)
            return true
          })
        }
      }
    } catch (e) {
      error = e instanceof Error ? e.message : 'Could not update like.'
    } finally {
      const cleaned = new Set(likingIds)
      cleaned.delete(comment.id)
      likingIds = cleaned
    }
  }

  function handleComposerKey(event: KeyboardEvent, text: string, parent?: { id: string; pubkey: string }) {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault()
      void postComment(text, parent)
    } else if (event.key === 'Escape' && parent) {
      replyTo = null
      replyDraft = ''
    }
  }
</script>

{#snippet likeButton(comment: ParsedComment)}
  {@const info = likeMap.get(comment.id)}
  {@const count = info?.count ?? 0}
  {@const liked = Boolean(info?.likedByViewer)}
  {@const busy = likingIds.has(comment.id)}
  <button
    type="button"
    class="action-btn like-btn"
    class:liked
    aria-pressed={liked}
    aria-label={liked
      ? `Unlike comment${count ? ` (${count})` : ''}`
      : `Like comment${count ? ` (${count})` : ''}`}
    title={liked ? 'Remove public like' : 'Public Nostr like'}
    disabled={busy}
    data-testid={`comment-like-${comment.id}`}
    onclick={() => handleLikeClick(comment)}
  >
    <Icon name={liked ? 'saved' : 'heart'} size={14} />
    {#if count > 0}<span class="like-count">{count}</span>{/if}
  </button>
{/snippet}

{#if anchor}
  <section class="panel comments-panel" aria-labelledby="game-comments-heading" data-testid="game-comments">
    <div class="comments-head">
      <h2 id="game-comments-heading">
        <Icon name="comment" size={17} />
        Comments
        {#if visibleComments.length}
          <span class="comments-count" data-testid="comments-count">{visibleComments.length}</span>
        {/if}
      </h2>

      {#if threads.length > 1}
        <div class="sort-tabs" role="group" aria-label="Sort comments">
          <button
            type="button"
            class="sort-btn"
            class:active={sort === 'top'}
            aria-pressed={sort === 'top'}
            onclick={() => (sort = 'top')}
          >
            Top
          </button>
          <button
            type="button"
            class="sort-btn"
            class:active={sort === 'new'}
            aria-pressed={sort === 'new'}
            onclick={() => (sort = 'new')}
          >
            Newest
          </button>
        </div>
      {/if}
    </div>

    {#if viewer}
      <form
        class="composer"
        onsubmit={(e) => {
          e.preventDefault()
          void postComment(draft)
        }}
      >
        <label class="sr-only" for="game-comment-input">Write a comment</label>
        <textarea
          id="game-comment-input"
          rows={3}
          maxlength={MAX_COMMENT_LENGTH}
          bind:value={draft}
          placeholder="Write a comment…"
          disabled={posting}
          onkeydown={(e) => handleComposerKey(e, draft)}
        ></textarea>
        <div class="composer-bar">
          <span class="composer-hint">Public Nostr comment</span>
          <button type="submit" class="post-btn" disabled={posting || !draft.trim()}>
            {posting ? 'Posting…' : 'Comment'}
          </button>
        </div>
      </form>
    {:else}
      <div class="signin-prompt">
        <span>Sign in to comment or like.</span>
        <button type="button" class="signin-btn" onclick={() => onSignIn?.()}>
          <Icon name="user" size={15} />
          Sign in
        </button>
      </div>
    {/if}

    {#if error}
      <p class="comment-error" role="alert">{error}</p>
    {/if}

    {#if showLoading}
      <p class="comments-empty" role="status">Loading comments…</p>
    {:else if !threads.length}
      <p class="comments-empty">No comments yet.</p>
    {:else}
      <ul class="thread-list" data-testid="comment-list">
        {#each threads as thread (thread.comment.id)}
          {@const c = thread.comment}
          {@const authorHref = profileUrl(c.pubkey)}
          <li class="comment-card" data-comment-id={c.id}>
            <div class="comment-meta">
              {#if authorHref}
                <a
                  class="author-link"
                  href={authorHref}
                  onclick={(e) => handleProfileClick(e, c.pubkey)}
                >
                  <Publisher
                    pubkey={c.pubkey}
                    profile={$publisherDirectory.profiles.get(c.pubkey)}
                    relationship={relationshipFor($publisherDirectory, c.pubkey)}
                    favorite={$userRelations.favorites.has(c.pubkey)}
                    size={24}
                  />
                </a>
              {:else}
                <Publisher
                  pubkey={c.pubkey}
                  profile={$publisherDirectory.profiles.get(c.pubkey)}
                  relationship={relationshipFor($publisherDirectory, c.pubkey)}
                  favorite={$userRelations.favorites.has(c.pubkey)}
                  size={24}
                />
              {/if}
              {#if c.pubkey === anchor.pubkey}
                <span class="chip publisher-chip">Publisher</span>
              {/if}
              {#if c.version}
                <span class="chip version-chip">v{c.version}</span>
              {/if}
              <span class="comment-time" title={new Date(c.createdAt * 1000).toLocaleString()}>
                {formatRelativeTime(c.createdAt)}
              </span>
            </div>

            <p class="comment-body" dir="auto">{c.content}</p>

            <div class="comment-actions">
              {@render likeButton(c)}
              <button
                type="button"
                class="action-btn"
                onclick={() => {
                  if (!viewer) {
                    onSignIn?.()
                    return
                  }
                  replyTo = replyTo?.id === c.id ? null : { id: c.id, pubkey: c.pubkey }
                  replyDraft = ''
                }}
              >
                <Icon name="reply" size={14} />
                Reply
              </button>
            </div>

            {#if replyTo?.id === c.id && viewer}
              <form
                class="composer reply-box"
                onsubmit={(e) => {
                  e.preventDefault()
                  if (replyTo) void postComment(replyDraft, replyTo)
                }}
              >
                <label class="sr-only" for={`reply-${c.id}`}>Write a reply</label>
                <textarea
                  id={`reply-${c.id}`}
                  rows={2}
                  maxlength={MAX_COMMENT_LENGTH}
                  bind:value={replyDraft}
                  placeholder="Write a reply…"
                  disabled={posting}
                  onkeydown={(e) => {
                    if (replyTo) handleComposerKey(e, replyDraft, replyTo)
                  }}
                ></textarea>
                <div class="composer-bar reply-bar">
                  <button
                    type="button"
                    class="cancel-btn"
                    disabled={posting}
                    onclick={() => {
                      replyTo = null
                      replyDraft = ''
                    }}
                  >
                    Cancel
                  </button>
                  <button type="submit" class="post-btn" disabled={posting || !replyDraft.trim()}>
                    {posting ? 'Posting…' : 'Reply'}
                  </button>
                </div>
              </form>
            {/if}

            {#if thread.replies.length}
              <ul class="replies">
                {#each thread.replies as reply (reply.id)}
                  {@const replyAuthorHref = profileUrl(reply.pubkey)}
                  <li class="reply-item" data-comment-id={reply.id}>
                    <div class="comment-meta">
                      {#if replyAuthorHref}
                        <a
                          class="author-link"
                          href={replyAuthorHref}
                          onclick={(e) => handleProfileClick(e, reply.pubkey)}
                        >
                          <Publisher
                            pubkey={reply.pubkey}
                            profile={$publisherDirectory.profiles.get(reply.pubkey)}
                            relationship={relationshipFor($publisherDirectory, reply.pubkey)}
                            favorite={$userRelations.favorites.has(reply.pubkey)}
                            size={20}
                          />
                        </a>
                      {:else}
                        <Publisher
                          pubkey={reply.pubkey}
                          profile={$publisherDirectory.profiles.get(reply.pubkey)}
                          relationship={relationshipFor($publisherDirectory, reply.pubkey)}
                          favorite={$userRelations.favorites.has(reply.pubkey)}
                          size={20}
                        />
                      {/if}
                      {#if reply.pubkey === anchor.pubkey}
                        <span class="chip publisher-chip">Publisher</span>
                      {/if}
                      <span class="comment-time" title={new Date(reply.createdAt * 1000).toLocaleString()}>
                        {formatRelativeTime(reply.createdAt)}
                      </span>
                    </div>
                    <p class="comment-body" dir="auto">{reply.content}</p>
                    <div class="comment-actions">
                      {@render likeButton(reply)}
                    </div>
                  </li>
                {/each}
              </ul>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
  </section>

  {#if pendingConfirmComment}
    <!-- svelte-ignore a11y_click_events_have_key_events a11y_no_noninteractive_element_interactions -->
    <dialog
      class="confirm-dialog"
      bind:this={confirmDialog}
      onclick={(e) => {
        if (e.target === confirmDialog) closeConfirmDialog()
      }}
      oncancel={(e) => {
        e.preventDefault()
        closeConfirmDialog()
      }}
      aria-label="Likes are public on Nostr"
      data-testid="public-like-confirm"
    >
      <div class="confirm-head">
        <h3>Likes are public on Nostr</h3>
        <button type="button" class="confirm-close" aria-label="Close" onclick={closeConfirmDialog}>
          <Icon name="close" size={16} />
        </button>
      </div>
      <p class="confirm-body">
        Your like is published as a signed public Nostr event visible to others.
      </p>
      <div class="confirm-actions">
        <button type="button" class="cancel-btn" onclick={closeConfirmDialog}>Cancel</button>
        <button type="button" class="post-btn" onclick={confirmCommentLike}>Like publicly</button>
      </div>
    </dialog>
  {/if}
{/if}

<style>
  .comments-panel {
    display: grid;
    gap: 16px;
    border-radius: 22px;
    border: 1px solid #ffffff14;
    background: #15172b;
    padding: 20px 22px;
  }
  .comments-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
  }
  .comments-head h2 {
    margin: 0;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-size: 18px;
    letter-spacing: -0.02em;
  }
  .comments-count {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 22px;
    height: 22px;
    padding: 0 7px;
    border-radius: 999px;
    background: #ffffff12;
    color: var(--soft);
    font-size: 12.5px;
    font-weight: 640;
    font-variant-numeric: tabular-nums;
  }
  .sort-tabs {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    padding: 3px;
    border-radius: 999px;
    background: #ffffff0a;
    box-shadow: inset 0 0 0 1px #ffffff12;
  }
  .sort-btn {
    border: 0;
    border-radius: 999px;
    background: transparent;
    color: var(--soft);
    font: inherit;
    font-size: 12.5px;
    font-weight: 600;
    padding: 4px 11px;
    cursor: pointer;
    transition: background 0.14s, color 0.14s;
  }
  .sort-btn:hover {
    color: #fff;
  }
  .sort-btn.active {
    background: #ffffff1c;
    color: #fff;
  }
  .signin-prompt {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    padding: 12px 14px;
    border-radius: 15px;
    background: #ffffff08;
    box-shadow: inset 0 0 0 1px #ffffff12;
    color: var(--soft);
    font-size: 14px;
  }
  .signin-btn,
  .post-btn,
  .cancel-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    border: 0;
    border-radius: 999px;
    font: inherit;
    font-size: 13.5px;
    font-weight: 620;
    cursor: pointer;
    transition: background 0.14s, color 0.14s;
  }
  .signin-btn {
    height: 34px;
    padding: 0 14px;
    background: #ffffff12;
    color: #eef0fb;
    box-shadow: inset 0 0 0 1px #ffffff1c;
  }
  .signin-btn:hover {
    background: #ffffff20;
  }
  .composer {
    display: grid;
    gap: 10px;
  }
  textarea {
    box-sizing: border-box;
    width: 100%;
    resize: vertical;
    min-height: 76px;
    border-radius: 14px;
    border: 1px solid #ffffff1a;
    background: #0d0f1e;
    color: #fff;
    padding: 11px 13px;
    font: inherit;
    font-size: 14.5px;
    line-height: 1.5;
  }
  .reply-box textarea {
    min-height: 58px;
  }
  textarea::placeholder {
    color: #8f94b8;
  }
  textarea:focus-visible {
    outline: 2px solid var(--lime);
    outline-offset: 1px;
    border-color: transparent;
  }
  .composer-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .reply-bar {
    justify-content: flex-end;
  }
  .composer-hint {
    font-size: 12.5px;
    color: #8f94b8;
  }
  .post-btn {
    height: 34px;
    padding: 0 16px;
    background: var(--lime);
    color: #101523;
  }
  .post-btn:hover:not(:disabled) {
    background: #e5ffa8;
  }
  .post-btn:disabled {
    opacity: 0.45;
    cursor: default;
  }
  .cancel-btn {
    height: 34px;
    padding: 0 12px;
    background: transparent;
    color: var(--soft);
  }
  .cancel-btn:hover:not(:disabled) {
    color: #fff;
    background: #ffffff10;
  }
  .comment-error {
    margin: 0;
    font-size: 13.5px;
    color: #ff8c9e;
  }
  .comments-empty {
    margin: 0;
    font-size: 14px;
    color: var(--soft);
  }
  .thread-list,
  .replies {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 12px;
  }
  .comment-card {
    display: grid;
    gap: 8px;
    padding: 14px 16px;
    border-radius: 16px;
    background: #ffffff08;
    box-shadow: inset 0 0 0 1px #ffffff12;
    --pub-ring: #1d2038;
  }
  .comment-meta {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    min-width: 0;
    font-size: 13.5px;
  }
  .author-link {
    display: inline-flex;
    align-items: center;
    color: inherit;
    text-decoration: none;
    min-width: 0;
    max-width: 100%;
  }
  .author-link:hover {
    color: var(--lime);
  }
  .chip {
    display: inline-flex;
    align-items: center;
    border-radius: 999px;
    padding: 1px 8px;
    font-size: 11.5px;
    font-weight: 620;
  }
  .publisher-chip {
    background: #d5ff7820;
    color: var(--lime);
  }
  .version-chip {
    background: #ffffff10;
    color: var(--soft);
    font-variant-numeric: tabular-nums;
  }
  .comment-time {
    margin-left: auto;
    font-size: 12px;
    color: #8f94b8;
    white-space: nowrap;
  }
  .comment-body {
    margin: 0;
    font-size: 14.5px;
    line-height: 1.55;
    color: #eaecf9;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .comment-actions {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-left: -10px;
  }
  .action-btn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 30px;
    padding: 0 10px;
    border: 0;
    border-radius: 999px;
    background: transparent;
    color: var(--soft);
    font: inherit;
    font-size: 12.5px;
    font-weight: 580;
    cursor: pointer;
    transition: background 0.14s, color 0.14s;
  }
  .action-btn:hover:not(:disabled) {
    background: #ffffff12;
    color: #fff;
  }
  .action-btn:disabled {
    opacity: 0.55;
    cursor: wait;
  }
  .like-btn.liked {
    color: #ff87a7;
    background: #ff87a716;
  }
  .like-btn.liked:hover:not(:disabled) {
    background: #ff87a726;
    color: #ff9cb6;
  }
  .like-count {
    font-variant-numeric: tabular-nums;
  }
  .reply-box {
    margin-top: 4px;
  }
  .replies {
    margin-top: 4px;
    padding-left: 14px;
    border-left: 2px solid #ffffff16;
    gap: 10px;
  }
  .reply-item {
    display: grid;
    gap: 6px;
  }
  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
    white-space: nowrap;
    border: 0;
  }
  .confirm-dialog {
    box-sizing: border-box;
    background: #14162d;
    border: 1px solid #ffffff24;
    border-radius: 22px;
    color: #fff;
    width: min(385px, 90vw);
    margin: clamp(16px, 12dvh, 96px) auto auto;
    padding: 20px 22px;
    font: inherit;
  }
  .confirm-dialog::backdrop {
    background: #03041ab8;
    backdrop-filter: blur(8px);
  }
  .confirm-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .confirm-head h3 {
    margin: 0;
    font-size: 19px;
    letter-spacing: -0.02em;
  }
  .confirm-close {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 32px;
    height: 32px;
    border-radius: 50%;
    border: 0;
    background: #ffffff0b;
    color: #fff;
    cursor: pointer;
  }
  .confirm-close:hover {
    background: #ffffff1a;
  }
  .confirm-body {
    margin: 14px 0 18px;
    color: #d7d9ee;
    font-size: 14.5px;
    line-height: 1.5;
  }
  .confirm-actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
  }
  @media (max-width: 640px) {
    .comments-panel {
      padding: 16px;
    }
    .comment-card {
      padding: 12px 13px;
    }
  }
</style>
