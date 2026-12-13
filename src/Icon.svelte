<script lang="ts">
  export let name: string
  export let size = 20
  const icons: Record<string, string> = {
    live: 'M12 9a3 3 0 1 1 0 6 3 3 0 0 1 0-6ZM7.2 7.2a6.8 6.8 0 0 0 0 9.6M16.8 7.2a6.8 6.8 0 0 1 0 9.6M4.6 4.6a10.5 10.5 0 0 0 0 14.8M19.4 4.6a10.5 10.5 0 0 1 0 14.8',
    drop:'M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4',
    sort:'M3 5h11m-11 6h8m-8 6h5M18 5v15l-4-4m4 4 4-4',
    run:'M13 3a1.8 1.8 0 1 1 3.6 0 1.8 1.8 0 0 1-3.6 0ZM5 11l2-4 5.5-.5 4 5H21M13 7l-4 6 6 3-.8 5m-5-7-2 4H2',
    feather:'M4 20 16 8m-9 9 1-7 6-6q7-3 7 3l-2 5-5 1 2 1-3 3-6 1',
    left: 'M15 5l-7 7 7 7',
    right: 'M9 5l7 7-7 7',
    close: 'M6 6l12 12M6 18 18 6',
    share:
      'M8.8 10.4l6.5-3.8M8.8 13.6l6.5 3.8M9 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM21 5a3 3 0 1 1-6 0 3 3 0 0 1 6 0Zm0 14a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z',
    help: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM9.5 9.5a2.6 2.6 0 1 1 4.5 1.8c-1 .9-2 1.1-2 2.3M12 17v-.2',
    pen: 'M4 20l4-.8 12-12a2.3 2.3 0 0 0-3.2-3.2l-12 12zM14 7l3 3',
    plus: 'M12 5v14M5 12h14',
    chat: 'M21 11.6A8.8 8.8 0 0 1 8 19.5l-5 1.4 1.4-5A9 9 0 1 1 21 11.6Z M8 12h.2M12 12h.2M16 12h.2',
    orbit: 'M7 16a7 7 0 1 1 10-1M4 15c-5 8 3 6 12 0C24 9 23 5 19 6M5 16a7 7 0 0 0 13 0',
    leaf: 'M4 20c1-5 5-9 10-11M6 17c-4-10 6-12 14-14 1 10-4 18-14 14Z',
    gravity: 'M12 3v12m-5-5 5 5 5-5M4 16c-7 7 23 7 16 0',
    moon: 'M20 14A9 9 0 0 1 10 4 8.5 8.5 0 1 0 20 14Z',
    drag: 'M4 3l6 17 2-8 8-2zM13 13l7 7',
    back: 'M4 12h16M4 12l7-7M4 12l7 7',
    discover: 'M21 12a9 9 0 1 0-18 0 9 9 0 1 0 18 0ZM16 8l-2.5 5.5L8 16l2.5-5.5Z',
    library: 'M4 4v16M9 4v16M14 5l5 14',
    dice: 'M5 3h14q2 0 2 2v14q0 2-2 2H5q-2 0-2-2V5q0-2 2-2M7.5 7.5h.2M16 7.5h.2M12 12h.2M8 16h.2M16 16h.2',
    send: 'M5 12h14m-7-7 7 7-7 7',
    copy: 'M9 9h11v12H9zM5 15H3V3h11v2',
    jump: 'M12 20V4m-7 7 7-7 7 7',
    ball: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM5 6q12 1 13 13M4 16q9-1 13-11',
    reset: 'M4 4v6h6M4 10a8 8 0 1 1 1 7',
    sound: 'M3 9h4l5-4v14l-5-4H3ZM16 8q4 4 0 8M19 5q6 7 0 14',
    muted: 'M3 9h4l5-4v14l-5-4H3Zm13 0 6 6m-6 0 6-6',
    check: 'M4 12l5 5L20 6',
  }
  const fills: Record<string, string> = {
    bolt:'M13 1 4 14h7l-1 9L21 9h-8z',
    pack: 'M8 5a4 4 0 0 1 8 0c3.3.8 5 3.2 5 6.7V19a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3v-7.3C3 8.2 4.7 5.8 8 5Zm2-.3h4a2 2 0 0 0-4 0ZM6 14a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v5H6Zm2 0v3h8v-3Zm3-6h2v2h-2Z',
    star: 'M12 1l3.3 7 7.7.9-5.7 5.4 1.5 7.7L12 18l-6.8 4 1.5-7.7L1 8.9 8.7 8Z',
    spark:
      'M10 3c1.3 6.4 2.8 8.2 9 9.3-6.3.8-7.8 2.7-9 9.5C8.7 15.1 7.3 13.2 1 12.3 7 11 8.7 9.3 10 3Zm9-3c.4 3 1.2 4.1 4.3 4.6C20 5.4 19.5 6 19 9.4 18.4 6 17.7 5 14.5 4.6 17.7 4 18.5 3 19 0Z',
    rocket:
      'M22 2C14 1.5 10 6.6 8.4 9.2L4.1 9 1 13.2l5.1.9 3.8 3.8.9 5.1 4.2-3.1-.2-4.3C19.2 13.2 22.4 8.6 22 2Zm-4.5 6.6a2.1 2.1 0 1 1-4.2 0 2.1 2.1 0 0 1 4.2 0ZM7.9 18.9c-.6 2.3-2.5 3.1-6.2 3.5.3-3.4 1-5.7 3.6-6.2Z',
  }
</script>

<svg
  aria-hidden="true"
  width={size}
  height={size}
  viewBox="0 0 24 24"
  fill={fills[name] ? 'currentColor' : 'none'}
  stroke={fills[name] ? 'none' : 'currentColor'}
  stroke-width="1.85"
  stroke-linecap="round"
  stroke-linejoin="round"><path fill-rule="evenodd" d={fills[name] ?? icons[name]} /></svg
>
