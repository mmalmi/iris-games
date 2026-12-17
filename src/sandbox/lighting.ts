import { bytesToHex } from '@noble/hashes/utils.js'
import { sha256 } from '@noble/hashes/sha2.js'

// Only this reviewed binary has the mesh and material layout used by
// the optional player lighting. No game gets to name a shader or module.
const wolfenberg = '74896734c0c62d2839450d899506137bf46ce162b93035ea08a580787730352e'
const moduleBytes = 1008517

export function supportsLighting(wasm: Uint8Array) {
  return wasm.byteLength === moduleBytes && bytesToHex(sha256(wasm)) === wolfenberg
}
