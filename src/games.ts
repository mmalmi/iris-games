import { shelf } from './shelf'
declare const __GAME_NHASH__: string
declare const __GAME_TITLE__: string
declare const __GAME_OBJECTIVE__: string

declare const __LOCAL_GAME__: boolean
export const featured = __LOCAL_GAME__ ? './#game=' + __GAME_NHASH__ : './' + shelf.pond.query
export const featuredName = __GAME_TITLE__
export const featuredObjective = __GAME_OBJECTIVE__
