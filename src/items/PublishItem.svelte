<script lang="ts">
  import { onDestroy } from 'svelte'
  import { npubEncode } from 'nostr-tools/nip19'
  import type { BlossomEventSigner } from '../sandbox/storage'
  import type { Account } from '../accounts'
  import { publishPublicNostr } from '../nostr-bus'
  import { publishItem } from './publish'

  let { account, bytes }: { account: Account | undefined; bytes: Uint8Array } = $props()
  let title = $state('')
  let license = $state('')
  let allowed = $state(false)
  let busy = $state(false)
  let done = $state(false)
  let error = $state('')
  const lifetime = new AbortController()
  onDestroy(() => lifetime.abort())

  async function share() {
    if (!account || !allowed || busy || done) return
    const pubkey = account.pubkey
    const signal = lifetime.signal
    busy = true
    error = ''
    try {
      const [{ iris }, { uploadFileToHashtree }] = await Promise.all([
        import('../accounts'), import('../sandbox/file-upload'),
      ])
      signal.throwIfAborted()
      const client = iris.getClient()
      const signer: BlossomEventSigner = { pubkey, signEvent: draft => client.signEvent(pubkey, draft) }
      await publishItem(bytes, title, license, signer, {
        upload: data => uploadFileToHashtree(data, { name: 'item.glb', mime: 'model/gltf-binary' }, { signer, signal }),
        publish: publishPublicNostr,
      }, signal)
      done = true
    } catch (e) {
      error = e instanceof Error ? e.message : 'Could not confirm publication.'
    } finally {
      busy = false
    }
  }
</script>

<details>
  <summary>Share in the public catalog</summary>
  {#if done}
    <p role="status">Published. Players can find this item through their network.</p>
  {:else if account}
    <p>Publish as <bdi>{account.name}</bdi> <small>{npubEncode(account.pubkey)}</small></p>
    <p>Anyone can download the original GLB, including embedded metadata. Preview scaling is ignored. Copies may remain public indefinitely.</p>
    <fieldset disabled={busy}>
      <label>Public title<input bind:value={title} maxlength="80" /></label>
      <label>License<input bind:value={license} maxlength="64" placeholder="e.g. CC BY 4.0" /></label>
      <label><input type="checkbox" bind:checked={allowed} /> I can share this file under this license.</label>
      <button type="button" disabled={!allowed || !title.trim() || !license.trim() || busy} onclick={share}>
        {busy ? 'Publishing…' : 'Publish publicly'}
      </button>
    </fieldset>
    {#if error}<p role="alert">{error}</p>{/if}
  {:else}
    <p>Sign in to Iris and reopen your GLB to publish it. You can use it privately without signing in.</p>
  {/if}
</details>

<style>
  details { border-top: 1px solid #ffffff25; padding: 10px 0; font-size: 15px; }
  summary { cursor: pointer; font-weight: 550; }
  small { display: block; overflow-wrap: anywhere; color: #b6c5e0; }
  fieldset { display: grid; gap: 12px; min-width: 0; margin: 0; border: 0; padding: 0; }
  input:not([type=checkbox]), button {
    display: block; width: 100%; background: #ffffff10; color: inherit; border: 1px solid #ffffff30;
    border-radius: 12px; padding: 10px; font: inherit; box-sizing: border-box;
  }
  button { cursor: pointer; background: #d5ff78; color: #121829; font-weight: 550; }
  button:disabled { opacity: .5; cursor: default; }
  [role=alert] { color: #ffb6b6; }
</style>
