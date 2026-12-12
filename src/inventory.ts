import { parseItem, parseWorld, type Item, type Prop, type World } from './world.ts'

// Keep snapshots and backpacks in one write so a failed drop never loses an item.
export const libraryKey = 'iris-worlds.library.v2'
export type Library = { worlds: World[]; packs: Record<string, Item[]>; source: string | null }
type Store = Pick<Storage, 'getItem' | 'setItem'>

export function readLibrary(storage: Store): Library {
  const source = storage.getItem(libraryKey)
  const data =
    source === null
      ? { worlds: JSON.parse(storage.getItem('iris-worlds.saves.v1') ?? '[]'), packs: {} }
      : JSON.parse(source)
  if (
    !Array.isArray(data?.worlds) ||
    !data.packs ||
    typeof data.packs !== 'object' ||
    Array.isArray(data.packs)
  )
    throw new Error('Invalid local library.')
  const worlds = data.worlds.map((w: unknown) => parseWorld(JSON.stringify(w)))
  const packs = Object.fromEntries(
    Object.entries(data.packs).map(([id, items]) => {
      if (!Array.isArray(items)) throw new Error('Invalid inventory.')
      return [id, items.map(parseItem)]
    }),
  )
  return { worlds, packs, source }
}

export function packFor(library: Library, id: string): Item[] {
  return library.packs[id] ?? [{ kind: 'lantern' }, { kind: 'hammer' }]
}

export function storeSnapshot(
  storage: Store,
  previous: Library,
  world: World,
  id: string,
  pack: Item[],
): Library {
  if (storage.getItem(libraryKey) !== previous.source)
    throw new Error('My worlds changed in another tab. Try again.')
  const json = JSON.stringify(world)
  const worlds = [world, ...previous.worlds.filter((old) => JSON.stringify(old) !== json)]
  const packs = { ...previous.packs, [id]: pack }
  const source = JSON.stringify({ worlds, packs })
  storage.setItem(libraryKey, source)
  return { worlds, packs, source }
}

function withObjects(world: World, props: Prop[]) {
  return parseWorld(JSON.stringify({ ...world, props }))
}

export function place(world: World, item: Item, at: Prop['at']) {
  const props = world.props ?? []
  let id = 1
  while (props.some((prop) => prop.id === id)) id++
  return withObjects(world, [...props, { id, kind: item.kind, at, sound: item.sound }])
}

export function take(world: World, prop: Prop) {
  const props = world.props ?? []
  if (!props.includes(prop)) throw new Error('Move closer to the object.')
  const item: Item = { kind: prop.kind }
  if (prop.sound !== undefined) item.sound = prop.sound
  return {
    world: withObjects(
      world,
      props.filter((p) => p !== prop),
    ),
    item,
  }
}
