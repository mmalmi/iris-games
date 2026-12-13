declare const __GAME_NHASH__: string
declare const __GAME_TITLE__: string
declare const __GAME_OBJECTIVE__: string

declare const __LOCAL_GAME__: boolean
export const featured = __LOCAL_GAME__ ? './#game=' + __GAME_NHASH__ : './?pond'
export const featuredName = __LOCAL_GAME__ ? __GAME_TITLE__ : 'Pond Hop'
export const featuredObjective = __LOCAL_GAME__
  ? __GAME_OBJECTIVE__
  : 'Time your jumps from pad to pad. How far can you hop?'
