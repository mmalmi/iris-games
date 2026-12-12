import { defaultEquipment, parseEquipment, type Equipment } from './equipment.ts'
import { parseItem, parseWorld, type Item, type Prop, type World } from './world.ts'

// Store worlds, backpacks and references together so a failed drop changes none of them.
export const libraryKey = 'iris-worlds.library.v2'
const legacyKey = 'iris-worlds.saves.v1'
type Contents = { worlds: World[]; packs: Record<string, Item[]>; equipment: Record<string, Equipment> }
export type Library = Contents & { source: string | null; legacySource?: string | null }
type Store = Pick<Storage, 'getItem' | 'setItem'>

export function readLibrary(storage: Store): Library {
  const source = storage.getItem(libraryKey)
  const legacySource = source === null ? storage.getItem(legacyKey) : undefined
  const data = source === null ? { worlds: JSON.parse(legacySource ?? '[]'), packs: {} } : JSON.parse(source)
  if (
    !Array.isArray(data?.worlds) ||
    !data.packs ||
    typeof data.packs !== 'object' ||
    Array.isArray(data.packs) ||
    (data.equipment !== undefined &&
      (!data.equipment || typeof data.equipment !== 'object' || Array.isArray(data.equipment)))
  )
    throw new Error('Invalid local library.')
  const worlds = data.worlds.map((w: unknown) => parseWorld(JSON.stringify(w)))
  const packs = Object.fromEntries(
    Object.entries(data.packs).map(([id, items]) => {
      if (!Array.isArray(items)) throw new Error('Invalid inventory.')
      return [id, items.map(parseItem)]
    }),
  )
  const equipment = Object.fromEntries(
    Object.entries(data.equipment ?? {}).map(([id, value]) => [
      id,
      parseEquipment(value, packFor({ packs }, id)),
    ]),
  )
  return source === null
    ? { worlds, packs, equipment, source, legacySource }
    : { worlds, packs, equipment, source }
}

export function packFor(library: Pick<Library, 'packs'>, id: string): Item[] {
  return Object.hasOwn(library.packs, id) ? library.packs[id] : [{ kind: 'lantern' }, { kind: 'hammer' }]
}

export function equipmentFor(library: Library, id: string): Equipment {
  return Object.hasOwn(library.equipment, id) ? library.equipment[id] : defaultEquipment(packFor(library, id))
}

function persist(storage: Store, previous: Library, next: Contents): Library {
  const source = JSON.stringify(next)
  if (
    storage.getItem(libraryKey) !== previous.source ||
    (previous.source === null && storage.getItem(legacyKey) !== previous.legacySource)
  )
    throw new Error('My worlds changed in another tab. Try again.')
  storage.setItem(libraryKey, source)
  return { ...next, source }
}

export function storeEquipment(storage: Store, previous: Library, id: string, selection: Equipment): Library {
  const equipment = { ...previous.equipment, [id]: parseEquipment(selection, packFor(previous, id)) }
  return persist(storage, previous, { worlds: previous.worlds, packs: previous.packs, equipment })
}

export function storeSnapshot(
  storage: Store,
  previous: Library,
  world: World,
  id: string,
  pack: Item[],
): Library {
  const json = JSON.stringify(world)
  const worlds = [world, ...previous.worlds.filter((old) => JSON.stringify(old) !== json)]
  const packs = { ...previous.packs, [id]: pack }
  const equipment = { ...previous.equipment, [id]: parseEquipment(equipmentFor(previous, id), pack) }
  return persist(storage, previous, { worlds, packs, equipment })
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
