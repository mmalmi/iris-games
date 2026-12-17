import { bytesToHex } from '@noble/hashes/utils.js'
import { sha256 } from '@noble/hashes/sha2.js'

// Only this reviewed binary has the mesh and material layout used by
// the optional player lighting. No game gets to name a shader or module.
const wolfenberg = '5d1757750e6f816f95a112087d25c9837cbdb1edf12c955326fcfafc53789a7a'
const moduleBytes = 1008381

export function supportsLighting(wasm: Uint8Array) {
  return wasm.byteLength === moduleBytes && bytesToHex(sha256(wasm)) === wolfenberg
}
