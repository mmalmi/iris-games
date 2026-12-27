import { createHash } from 'node:crypto'

const BECH32_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'
const BECH32_GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3]

export function makeTestBolt11(amountPart: string, description: string, paymentHashHex = 'ab'.repeat(32)): string {
  const bytesToWords = (bytes: Uint8Array) => {
    let acc = 0
    let bits = 0
    const out: number[] = []
    for (const b of bytes) {
      acc = (acc << 8) | b
      bits += 8
      while (bits >= 5) {
        bits -= 5
        out.push((acc >>> bits) & 31)
      }
    }
    if (bits > 0) out.push((acc << (5 - bits)) & 31)
    return out
  }
  const hrp = `lnbc${amountPart}`
  const hashBytes = Uint8Array.from(paymentHashHex.match(/../g)!.map((h) => parseInt(h, 16)))
  const hashWords = bytesToWords(hashBytes)
  const pTag = BECH32_CHARSET.indexOf('p')
  const words = [
    0, 0, 0, 0, 0, 0, 1,
    pTag, Math.floor(hashWords.length / 32), hashWords.length % 32, ...hashWords,
    BECH32_CHARSET.indexOf('h'), 1, 20, ...bytesToWords(createHash('sha256').update(description).digest()),
    ...new Array<number>(104).fill(0),
  ]
  const expand = [
    ...[...hrp].map((c) => c.charCodeAt(0) >> 5),
    0,
    ...[...hrp].map((c) => c.charCodeAt(0) & 31),
  ]
  let chk = 1
  for (const v of [...expand, ...words, 0, 0, 0, 0, 0, 0]) {
    const top = chk >>> 25
    chk = ((chk & 0x1ff_ffff) << 5) ^ v
    for (let i = 0; i < 5; i += 1) if ((top >>> i) & 1) chk ^= BECH32_GEN[i]
  }
  const mod = chk ^ 1
  const checksum = Array.from({ length: 6 }, (_, i) => (mod >>> (5 * (5 - i))) & 31)
  return `${hrp}1${[...words, ...checksum].map((w) => BECH32_CHARSET[w]).join('')}`
}
