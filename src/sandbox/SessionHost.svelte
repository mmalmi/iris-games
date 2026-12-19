<script lang="ts">
  import Publisher from '../Publisher.svelte'
  import { publisherDirectory, relationshipFor } from '../publisher-directory'
  import { userRelations } from '../user-relations'
  import type { OpenSession } from './lobby'

  let { session, size = 20 }: { session: OpenSession; size?: number } = $props()
</script>

{#if session.anonymous}
  <!-- Guest keys identify a session, not a profile. Only use them for the generated name and avatar. -->
  <Publisher pubkey={session.host} guest {size} />
{:else}
  <Publisher
    pubkey={session.host}
    profile={$publisherDirectory.profiles.get(session.host)}
    relationship={relationshipFor($publisherDirectory, session.host)}
    favorite={$userRelations.favorites.has(session.host)}
    {size}
  />
{/if}
