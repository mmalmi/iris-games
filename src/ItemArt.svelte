<script lang="ts">
  import type { Clothing } from './equipment'
  import type { Item } from './world'
  export let kind: Item['kind'] | Clothing
</script>

<svg
  aria-hidden="true"
  class="item-art"
  viewBox="0 0 48 48"
  width="48"
  height="48"
  fill="none"
  stroke-linejoin="round"
  stroke-linecap="round"
>
  {#if kind === 'hammer'}
    <g transform="translate(-5 3) rotate(37 24 24)">
      <path d="M21 5h6l1 39-4 2-4-2Z" fill="#854229" stroke="#311e19" />
      <path d="M21 14h2l-1 29-1-2Z" fill="#e69f56" />
      <path d="M20 31l8-3m-8 7 8-3m-8 7 8-3m-8 7 8-3" stroke="#4a2d24" stroke-width="2.6" />
      <path d="M20 43h8M20 21h8" stroke="#eaa442" stroke-width="2" />
      <path d="M9 8l5-4h21l4 4v10H9Z" fill="#222939" stroke="#10161e" />
      <path d="M9 8l5-4h21l4 4Z" fill="#606977" />
      <path d="M10 8h28" stroke="#98a1a1" />
      {#each [8, 33] as x}
        <g transform="translate({x} 0)">
          <path d="M0 7l4-4h6L6 7v12H0Z" fill="#878880" stroke="#27212a" />
          <path d="M0 7l4-4h6L6 7Z" fill="#fff1d2" />
          <path d="M1 8h4l-4 7Z" fill="#d2d3c6" />
          <path d="M1 18h4" stroke="#cdc3ac" />
        </g>
      {/each}
      <path d="M21 13l3-4 3 4-3 4Z" fill="#eaa442" /><path d="M21 13l3-4v4Z" fill="#fff2c4" />
    </g>
  {:else if kind === 'lantern'}
    <circle cx="24" cy="26" r="20" fill="#ffb134" opacity=".1" />
    <circle cx="24" cy="26" r="15" fill="#ffb134" opacity=".16" />
    <path d="M15 17C12-2 36-2 33 17" stroke="#c69455" stroke-width="2.5" />
    <path d="M15 12Q15 4 24 4" stroke="#fff1bd" />
    <path d="M14 17h20l-1 20H15Z" fill="#d26d1b" />
    <ellipse cx="24" cy="27" rx="9" ry="11" fill="#ffbd56" />
    <path d="M23 36q-9-3-3-12l1 4q4-6 2-9 10 9 4 16Z" fill="#fff3a7" />
    <path d="M23 35q-4-2 2-9 4 8-2 9Z" fill="#fffef0" />
    <path
      d="M14 17l2 20m18-20-2 20M10 18h28l-8-7H18ZM14 36h20l2 6H12Z"
      fill="#eaa442"
      stroke="#87411b"
      stroke-width="2.2"
    />
    <path d="M12 17l7-6h5l-5 6ZM15 37h6l-2 5h-6Z" fill="#ffdf91" />
    <path d="M29 12l6 5h-6l-3-5ZM28 37h5l2 5h-6Z" fill="#a95624" />
    <path d="M19 11h10M10 18h28M13 36h22M12 42h24" stroke="#f8b344" stroke-width="2" />
    <path d="M16 19l1 15m15-15-1 15M11 18h9m-6 18h7m-8 6h6" stroke="#fff4c4" />
  {:else if kind === 'beanie'}
    <g transform="rotate(-10 24 24)">
      <path d="M7 30Q6 13 22 9Q39 9 41 30Z" fill="#a53923" stroke="#622424" />
      <path d="M10 27Q10 14 22 10Q16 16 17 26Z" fill="#d65836" />
      <path d="M16 27Q15 16 22 10M23 26V11m9 15q0-12-8-16" stroke="#772721" stroke-width="1.5" />
      <path d="M17 8l2-2V4l3 1 2-3 2 3h3l-1 3 2 2-4 1-1 2-3-1-3 1v-3Z" fill="#ffedcc" />
      <path d="M6 27Q24 22 42 27l1 11q-17 5-38 0Z" fill="#c04a28" stroke="#ffedcc" stroke-width="1.7" />
      <path
        d="M9 29l-1 6m5-7-1 8m5-9v9m4-9v9m4-9v9m4-9v9m4-9 1 9m3-8 1 8"
        stroke="#8a3026"
        stroke-width="2"
      />
      <path d="M27 27h10v10H27Z" fill="#854229" stroke="#d89152" />
      <path d="M29 34l3-5 3 5" stroke="#ffedcc" stroke-width="1.6" />
    </g>
  {:else if kind === 'hood'}
    <path d="M4 35q6-7 6-16Q10 7 20 5l5-2q11 5 12 16 0 9 7 16L26 45 4 38Z" fill="#244c38" stroke="#79966a" />
    <path d="M6 34Q14 23 12 18q3-11 13-14-12 8-9 25ZM25 42l13-10-7 2 6-6 6 8Z" fill="#497950" />
    <path d="M13 26q0-11 12-15 11 5 10 16L25 37Z" fill="#111e1c" stroke="#a89b65" stroke-width="2" />
    <path d="M15 25q7 1 12 9l-3 1Zm10-13 9 6-2 8q-1-9-7-14" fill="#4a2d24" />
    <path d="M5 34l20 7 17-8M12 26l13 11 11-11" stroke="#112f28" stroke-width="1.5" />
    <path d="M14 18q4-6 11-7l5 3M5 37l20 7 18-8M23 36l-3 8m6-8 2 8" stroke="#d5c485" stroke-width="1.3" />
    <circle cx="25" cy="36" r="3.3" fill="#eaa442" stroke="#573921" /><circle
      cx="24"
      cy="35"
      r="1.4"
      fill="#ffedcc"
    />
  {:else if kind === 'coat' || kind === 'jacket'}
    {@const winter = kind === 'coat'}
    <g transform={winter ? '' : 'translate(0 3)'}>
      <path
        d="M16 5h16l8 6 6 18-8 3-5-13 4 17-13 3-13-3 4-17-5 13-8-3 6-18Z"
        fill={winter ? '#29567c' : '#bb6826'}
        stroke="#4a2d24"
        stroke-width="1.5"
      />
      {#if winter}
        <path d="M14 31h20l4 11-13 2-1-5-1 5-13-2Z" fill="#29567c" stroke="#a89b65" stroke-width="1.7" />
        <path d="M14 33l-2 8 6 1 3-10Zm17 0 2 8-5 1Z" fill="#457ead" />
      {/if}
      <path
        d="M4 27l4-14 5-1-6 16Zm11-1 3-10 2 11Zm12-7 7-5-3 8 1 5-5 1Z"
        fill={winter ? '#6599ba' : '#eda151'}
      />
      <path d="M2 26l9 3-1 5-9-3Zm44 0-9 3 1 5 9-3ZM20 7h8v19h-8Z" fill="#4a2d24" />
      <path d="M21 14l6 4m-6 0 6-4m-6 6 6 4m-6 0 6-4" stroke="#ffedcc" stroke-width="1.25" />
      <path d="M17 5h14l-7 7Z" fill="#271c1a" />
      {#each [1, -1] as side}
        <g transform="translate(24 0) scale({side} 1)">
          <path d="M5 7Q14 2 18 14l-6 4-5-4Z" fill={winter ? '#a89b65' : '#854229'} stroke="#4a2d24" />
          <path d="M9 9q5-1 7 4" stroke="#ffce76" stroke-dasharray=".5 2.5" stroke-width="1.8" />
          <path d="M10 31v-4h-10v6Z" fill="#4a2d24" />
        </g>
      {/each}
      <path d="M14 28h20v5H14Z" fill="#4a2d24" stroke="#241617" />
      <path d="M20 28h8v5h-8Z" stroke="#eaa442" stroke-width="2" />
      <path d="M20 30h5" stroke="#fff0b0" />
      <path d="M12 28h7v8h-7Z" fill="#854229" stroke="#36201b" />
      <path d="M12 30l4 2 3-2" stroke="#d29356" />
      {#if winter}
        <path
          d="M16 3l-4 2 1 2-3 2 4 1v3l3-1 2 3 2-2 3 3 2-3 3 1 2-3 3 1v-2l4-2-3-2V4l-4-1-2 4-5 3-5-3Z"
          fill="#ffedcc"
          stroke="#b89971"
        />
      {:else}
        <path d="M17 3l7 8-7 4-3-8Zm14 0-7 8 7 4 3-8Z" fill="#854229" stroke="#eba754" />
      {/if}
    </g>
  {:else if kind === 'boots' || kind === 'runners'}
    {@const soft = kind === 'runners'}
    {#each [true, false] as rear}
      <g transform="translate({rear ? 3 : 16} {rear ? 0 : 7})">
        <path d="M2 30l25-3 2 6q-3 6-15 4l-5-3v2H2Z" fill={soft ? '#4a2d24' : '#222939'} stroke="#bc8953" />
        <path
          d="M3 9h15l-1 11 4 4q9 1 7 7-2 4-13 2L2 30Z"
          fill={soft ? '#7d793d' : '#854229'}
          stroke="#311d19"
          stroke-width="1.5"
        />
        <path d="M5 11h6L7 22H4Zm11 18q7-5 11 1-4-1-11 2Z" fill={soft ? '#b4ac62' : '#bf7542'} />
        <path d="M3 13v9l8 4 8-5 3 3-9 5-11-3Z" fill="#4a2d24" />
        <path d="M12 15l6 3m-6 1 7 2m-5 2 6 1" stroke={soft ? '#222939' : '#ffedcc'} stroke-width="1.4" />
        <path
          d={soft ? 'M1 10l18 1-1 5-16-1Z' : 'M1 5l18 1-1 8-16-1Z'}
          fill={soft ? '#854229' : '#4a2d24'}
          stroke="#c98950"
        />
        <path transform={soft ? 'translate(0 3)' : ''} d="M5 8h5v5H5Z" stroke="#eaa442" stroke-width="1.5" />
        <path d="M4 29q18 7 22 2" stroke="#f3c488" stroke-dasharray="1 2" />
        <circle cx="9" cy="25" r="1.4" fill="#eaa442" />
        {#if rear}<path d="M2 10l17 1-2 9 11 10-2 6-14-1-10-1Z" fill="#241918" opacity=".28" />{/if}
      </g>
    {/each}
  {:else if kind === 'pack'}
    <path d="M16 13V8q8-11 16 0v5" stroke="#aa6333" stroke-width="3" />
    <path d="M8 16h32v24l-4 4H12l-4-4Z" fill="#aa6333" stroke="#4a2d24" stroke-width="2" />
    <path d="M3 24h6v15H4Zm36 0h6l-1 15h-5ZM12 27h24v13H12Z" fill="#6f713d" stroke="#ba9855" />
    <path d="M12 15h5v11h-5Zm19 0h5v11h-5ZM4 26h5v4H4Zm35 0h5v4h-5Z" fill="#4a2d24" />
    <path d="M11 24h26v6l-13 4-13-4Z" fill="#aa6333" stroke="#572e1f" />
    <path d="M12 25h23M11 29l13 4 12-4" stroke="#f7be76" />
    <path d="M21 27h6v4h-6Z" fill="#ffedcc" /><path d="M22 30l2-2 2 2" stroke="#244c38" />
    <rect x="4" y="7" width="39" height="12" rx="5" fill="#6f713d" stroke="#353320" stroke-width="1.5" />
    <path d="M6 11q1-3 4-3h27" stroke="#c6c07b" stroke-width="2" />
    <ellipse cx="39" cy="13" rx="4" ry="6" fill="#444c28" stroke="#aaab68" />
    <path d="M41 16q-4 2-4-4 1-5 4 0 0 4-2 2" stroke="#b6ae71" />
    {#each [0, 14] as x}
      <g transform="translate({x} 0)">
        <path d="M12 6h4v14h-4Zm3 18h4v15h-4Z" fill="#4a2d24" />
        <path d="M12 12h4v4h-4Zm3 18h4v4h-4Z" stroke="#eaa442" stroke-width="1.6" />
        <path d="M12 12h3m0 18h3" stroke="#ffedcc" />
      </g>
    {/each}
  {:else if kind === 'cape'}
    <path
      d="M15 5q9 4 18 0l6 9q-1 13 6 24l-9-1q-12 10-29 5l-4-3Q13 23 10 13Z"
      fill="#91243a"
      stroke="#4e172b"
      stroke-width="2"
    />
    <path d="M17 11Q16 31 8 40l8 3Zm10 2 1 29 6-4Zm7-1 3 23 6 2Z" fill="#5a1529" />
    <path d="M13 12Q16 28 5 37l5 2 6-25Zm6 1 7 1 1 25-7 3Zm12 0 4 25 2-4Z" fill="#c84150" />
    <path
      d="M12 13Q14 23 5 38q12 11 31-2l8 1q-8-14-7-24M7 36q11 10 28-2l7 1"
      stroke="#eaa442"
      stroke-width="1.3"
    />
    <path d="M14 4q10 6 20 0l5 8-5 4-10-3-11 3-4-4Z" fill="#91243a" stroke="#de6c53" />
    <path d="M11 13q13-5 26 0" stroke="#eaa442" stroke-width="1.5" />
    <circle cx="14" cy="11" r="2" fill="#ffedcc" /><circle cx="34" cy="11" r="2" fill="#ffedcc" />
    <g transform="translate(24 26)">
      {#each [0, 45, 90, 135, 180, 225, 270, 315] as angle}
        <g transform="rotate({angle})">
          <path d="M0-9 2 0H0Z" fill="#eaa442" /><path d="M0-9-2 0H0Z" fill="#ffedcc" />
        </g>
      {/each}
      <circle r="1.8" fill="#91243a" />
    </g>
  {:else if kind === 'dog'}
    <path d="m8 18 7-12h18l7 12-1 16-10 8H18L9 34Z" fill="#ee994b" />
    <path d="m15 6-3 20-8 5-3-12Zm18 0 3 20 8 5 3-12Z" fill="#ad5943" />
    <path d="M22 6h4l2 18 7 6-6 10H19l-6-10 7-6Z" fill="#ffe2af" />
    <path d="M21 35h6v6a3 3 0 0 1-6 0Z" fill="#ff7791" />
    <path d="M20 29h8v3l-4 3-4-3Z" fill="#20192c" />
    <circle cx="16" cy="22" r="2.7" fill="#20192c" /><circle cx="32" cy="22" r="2.7" fill="#20192c" />
  {:else if kind === 'spring'}
    <path d="M19 24h10l4 15-8 4-10-4Z" fill="#ffeec5" />
    <path d="m3 20 9-11 13-4 13 6 7 10-4 6-17 3-17-3Z" fill="#fb536c" />
    <path d="m3 20 20 4 22-3-4 6-17 3-17-3Z" fill="#b03466" />
    <g fill="#fff7e2"
      ><circle cx="15" cy="16" r="4" /><circle cx="31" cy="14" r="3.5" /><circle cx="24" cy="8" r="2" /></g
    >
  {:else if kind === 'pine'}
    <path d="M20 31h8v14h-8Z" fill="#ba6950" />
    <path d="m24 9 20 27-20 4-20-4Z" fill="#168477" />
    <path d="m24 5 16 22-16 4-16-4Z" fill="#39be87" />
    <path d="m24 1 11 18-11 2-11-2Z" fill="#a2e96a" />
  {:else if kind === 'piano'}
    <path d="M4 7h40v35h-6v-8H10v8H4Z" fill="#218987" />
    <path d="M5 8h38v10H5Z" fill="#53d5bd" />
    <path d="M3 20h42v12H3Z" fill="#fff2cb" />
    <path d="M8 20v7m5-7v7m10-7v7m6-7v7m6-7v7" stroke="#262744" stroke-width="3" />
    <path d="M4 34h40M4 7h40" stroke="#ffbf59" stroke-width="2" />
  {:else}
    <path d="M31 34Q47 20 29 15" stroke="#e8973f" stroke-width="5" />
    <path d="m10 4 14 2 12 13-15 6-13-5Z" fill="#ffb637" />
    <path d="m10 4 10 2 6 8-2 8-8 4-10-4-3-9Z" fill="#ffe383" />
    <path d="m10 8 8 1 5 6-3 6-6 1-7-5Z" fill="#a05c31" />
    <path d="M6 30h36v14H6Z" fill="#c47545" />
    <path d="M11 34h26v6H11Z" fill="#522b42" />
    <path d="M4 28h40v4H4Z" fill="#ffce6d" />
  {/if}
</svg>
