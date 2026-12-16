<script lang="ts">
  import Publisher from './Publisher.svelte'
  import { profileHref } from './entries'
  import {
    fetchPublisherContext,
    loadKnownFollowers,
    profileConnections,
    publisherDirectory,
    relationshipFor,
    watchPublishers,
  } from './publisher-directory'

  let { pubkey, onNavigate }: { pubkey: string; onNavigate?: () => void } = $props()
  type List = 'follows' | 'followers'
  const pageSize = 12
  let active = $state<List | null>(null)
  let page = $state(0)
  let loading = $state(false)
  let refreshed = $state(false)
  const lists = $derived.by(() => {
    void $publisherDirectory.version
    return profileConnections(pubkey)
  })
  const people = $derived(active ? lists[active] : [])
  const last = $derived(Math.max(0, Math.ceil(people.length / pageSize) - 1))
  const current = $derived(Math.min(page, last))
  const visible = $derived(people.slice(current * pageSize, (current + 1) * pageSize))

  // Depend on the keys alone. Fetching names also updates the directory.
  const keys = $derived(visible.join(','))
  $effect(() => {
    if (!keys) return
    const abort = new AbortController()
    const batch = keys.split(',')
    watchPublishers(batch)
    void fetchPublisherContext(batch, abort.signal).catch(() => {})
    return () => abort.abort()
  })
  $effect(() => {
    if (active !== 'followers' || refreshed) return
    const abort = new AbortController()
    loading = true
    void loadKnownFollowers(pubkey, abort.signal)
      .catch(() => {})
      .finally(() => {
        if (!abort.signal.aborted) {
          loading = false
          refreshed = true
        }
      })
    return () => abort.abort()
  })

  function toggle(kind: List) {
    active = active === kind ? null : kind
    page = 0
  }
</script>

<div class="connections">
  <div class="counts">
    <button type="button" aria-expanded={active === 'follows'} onclick={() => toggle('follows')}>
      <strong>{lists.follows.length.toLocaleString()}</strong> {lists.follows.length === 1 ? 'follow' : 'follows'}
    </button>
    <button type="button" aria-expanded={active === 'followers'} onclick={() => toggle('followers')}>
      <strong>{lists.followers.length.toLocaleString()}</strong> known {lists.followers.length === 1 ? 'follower' : 'followers'}
    </button>
  </div>
  {#if active}
    <section aria-label={active === 'followers' ? 'Known followers' : 'Follows'}>
      {#each visible as key (key)}
        <a href={profileHref({ author: key })} onclick={onNavigate}>
          <Publisher pubkey={key} profile={$publisherDirectory.profiles.get(key)}
            relationship={relationshipFor($publisherDirectory, key)} size={24} />
        </a>
      {:else}
        <p role="status">{active === 'followers' ? (loading ? 'Looking for followers…' : 'No known followers yet.') : 'No public follows found.'}</p>
      {/each}
      {#if last > 0}
        <div class="pagination">
          <button type="button" disabled={current === 0} onclick={() => (page = current - 1)}>Previous</button>
          <span>{current + 1} / {last + 1}</span>
          <button type="button" disabled={current === last} onclick={() => (page = current + 1)}>Next</button>
        </div>
      {/if}
    </section>
  {/if}
</div>

<style>
  .connections { min-width: 0; font-size: 14px; color: #bfc2dd; }
  .counts, .pagination { display: flex; flex-wrap: wrap; align-items: center; gap: 0 16px; }
  button, a { color: inherit; background: none; padding: 5px 0; border: 0; font: inherit; cursor: pointer; }
  button:disabled { opacity: .5; cursor: default; }
  strong, button[aria-expanded=true], a { color: #f9f9ff; }
  .counts strong, .pagination span { font-variant-numeric: tabular-nums; }
  button:enabled:hover, button[aria-expanded=true] { text-decoration: underline; text-underline-offset: 4px; }
  section { margin-top: 6px; padding: 6px; max-height: min(250px, 42dvh); overflow: auto; border-radius: 12px; background: #07092170; }
  a { display: flex; text-decoration: none; padding: 7px; border-radius: 8px; }
  a:hover, a:focus-visible { background: #ffffff10; }
  .pagination { justify-content: space-between; padding: 2px 6px; }
  p { margin: 8px; }
</style>
