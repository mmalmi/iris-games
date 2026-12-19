<script lang="ts">
  export let count: number
  export let floating = false
</script>

{#if count}
  <span class="session-count" class:floating>{count}</span>
{/if}

<style>
  .session-count {
    box-sizing: border-box;
    display: inline-flex;
    flex: none;
    align-items: center;
    justify-content: center;
    min-width: 18px;
    height: 18px;
    padding: 0 5px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 700;
    line-height: 1;
    letter-spacing: normal;
    color: #101222;
    background: #d5ff78;
    pointer-events: none;
  }
  .floating {
    position: absolute;
    top: 13px;
    right: -17px;
    box-shadow: 0 0 0 2px #0d0e1b;
    z-index: 1;
  }
  @media (max-width: 920px) {
    .floating {
      top: 3px;
      right: -16px;
    }
  }
</style>
