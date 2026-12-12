import { parseItem, type Item } from './world.ts'

export type Outfit = {
  head?: 'beanie' | 'hood'
  torso?: 'jacket' | 'coat'
  feet?: 'boots' | 'runners'
  back?: 'pack' | 'cape'
  hand?: 'lantern' | 'hammer'
}
type Slot = Exclude<keyof Outfit, 'hand'>
export type Clothing = NonNullable<Outfit[Slot]>
export type WearableId = Clothing | NonNullable<Outfit['hand']>

// Only the wardrobe selection belongs to the player permanently. The hand
// and shortcuts reference variants already owned in the ordinary Item[].
export type Equipment = { clothes: Clothing[]; hand?: Item; quick: (Item | null)[] }

type Bonus = 'stamina' | 'regen' | 'capacity' | 'sprint'
const units = { stamina: ' stamina', regen: ' stamina/s', capacity: ' kg capacity', sprint: '% sprint speed' }
function garment<S extends Slot>(
  slot: S,
  id: NonNullable<Outfit[S]>,
  label: string,
  description: string,
  stat: Bonus,
  value: number,
) {
  return { slot, id, label, description, stat, value, bonus: '+' + value + units[stat] }
}

export const clothing = [
  garment('head', 'beanie', 'Wool cap', 'Red wool keeps out the mountain chill.', 'stamina', 10),
  garment('head', 'hood', 'Ranger hood', 'Waxed linen shelters you from the wind.', 'regen', 3),
  garment('torso', 'jacket', 'Leather jerkin', 'Supple hide gives you room to move.', 'sprint', 8),
  garment('torso', 'coat', 'Fur-lined tunic', 'A soft lining for long winter journeys.', 'stamina', 25),
  garment('feet', 'boots', 'Trail boots', 'Stout leather soles for heavy loads.', 'capacity', 6),
  garment('feet', 'runners', 'Soft moccasins', 'Soft hide makes for swift feet.', 'sprint', 12),
  garment('back', 'pack', 'Traveler’s pack', 'An ash frame supports your supplies.', 'capacity', 14),
  garment('back', 'cape', 'Crimson cloak', 'Rest in the warmth of a woolen cloak.', 'regen', 5),
]

export const weights: Record<Item['kind'], number> = {
  lantern: 0.8,
  hammer: 1.6,
  pine: 6,
  spring: 1.3,
  gramophone: 5,
  piano: 18,
  dog: 8,
}

function garmentFor(id: unknown) {
  const piece = clothing.find((c) => c.id === id)
  if (!piece) throw new Error('Unknown clothing.')
  return piece
}

function isTool(kind: unknown): kind is 'lantern' | 'hammer' {
  return kind === 'lantern' || kind === 'hammer'
}

export function isWearable(value: unknown): value is WearableId {
  return isTool(value) || clothing.some((c) => c.id === value)
}

export function defaultEquipment(pack: Item[]): Equipment {
  return {
    clothes: ['hood', 'jacket', 'boots', 'pack'],
    quick: [
      pack.find((i) => i.kind === 'hammer') ?? null,
      pack.find((i) => i.kind === 'lantern') ?? null,
      null,
      null,
    ],
  }
}

export function outfitFor(e: Equipment): Outfit {
  const outfit: Outfit = {}
  for (const id of e.clothes) {
    const piece = garmentFor(id)
    Object.assign(outfit, { [piece.slot]: id })
  }
  if (isTool(e.hand?.kind)) outfit.hand = e.hand.kind
  return outfit
}

export function wear(e: Equipment, id: Clothing): Equipment {
  const { slot } = garmentFor(id)
  const clothes = e.clothes.filter((other) => garmentFor(other).slot !== slot)
  if (!e.clothes.includes(id)) clothes.push(id)
  return { ...e, clothes }
}

export function hold(e: Equipment, item?: Item): Equipment {
  if (item && !isTool(item.kind)) throw new Error('Hold a hammer or lantern.')
  return item ? { ...e, hand: item } : { clothes: e.clothes, quick: e.quick }
}

// Include the sound type. An ambient preset and a formula are different
// variants, as are an automatic sound and an explicitly silent object.
function variant(item: Item) {
  return JSON.stringify([item.kind, item.sound])
}

export function sameItem(a?: Item | null, b?: Item | null) {
  if (!a || !b) return !a && !b
  if (a.kind !== b.kind) return false
  if (a.sound === b.sound) return true
  return typeof a.sound === 'object' && typeof b.sound === 'object' && a.sound.formula === b.sound.formula
}

export type Stack = { item: Item; indices: number[] }
export function stacks(pack: Item[]): Stack[] {
  const groups = new Map<string, Stack>()
  pack.forEach((item, index) => {
    const key = variant(item)
    const stack = groups.get(key)
    if (stack) stack.indices.push(index)
    else groups.set(key, { item, indices: [index] })
  })
  return [...groups.values()]
}

export function bindQuick(e: Equipment, slot: number, item: Item | null): Equipment {
  if (!Number.isInteger(slot) || slot < 0 || slot >= 4) throw new Error('Invalid quick slot.')
  return { ...e, quick: e.quick.map((old, i) => (i === slot ? item : sameItem(old, item) ? null : old)) }
}

export function stats(pack: Item[], e: Equipment) {
  const values = { stamina: 100, regen: 15, capacity: 12, sprint: 0 }
  for (const id of e.clothes) {
    const piece = garmentFor(id)
    values[piece.stat] += piece.value
  }
  const weight = Math.round(pack.reduce((sum, i) => sum + weights[i.kind], 0) * 10) / 10
  const overloaded = weight > values.capacity
  return {
    ...values,
    weight,
    overloaded,
    sprint: overloaded ? 1 : 1.65 * (1 + values.sprint / 100),
    speed: overloaded ? Math.max(0.45, values.capacity / weight) : 1,
  }
}
export type Stats = ReturnType<typeof stats>

// Resolve references against this profile's pack. Dropping the last member
// clears all references, including when a different sound variant remains.
export function parseEquipment(value: unknown, pack: Item[]): Equipment {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((k) => !['clothes', 'quick', 'hand'].includes(k))
  )
    throw new Error('Invalid equipment.')
  const { clothes, quick, hand } = value as Record<string, unknown>
  if (!Array.isArray(clothes) || clothes.length > 4 || !Array.isArray(quick) || quick.length !== 4)
    throw new Error('Invalid equipment.')
  const pieces = clothes.map(garmentFor)
  if (new Set(pieces.map((p) => p.slot)).size !== pieces.length) throw new Error('Duplicate clothing slot.')
  const owned = (item: Item) => pack.find((i) => sameItem(i, item))
  const e: Equipment = {
    clothes: pieces.map((p) => p.id),
    quick: quick.map((item) => (item === null ? null : (owned(parseItem(item)) ?? null))),
  }
  if (e.quick.some((item, i) => item && e.quick.findIndex((other) => sameItem(item, other)) !== i))
    throw new Error('Duplicate quick slot.')
  if (hand === undefined) return e
  const tool = parseItem(hand)
  if (!isTool(tool.kind)) throw new Error('Invalid hand item.')
  return hold(e, owned(tool))
}
