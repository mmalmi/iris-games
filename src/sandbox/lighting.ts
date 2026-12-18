import { bytesToHex } from '@noble/hashes/utils.js'
import { sha256 } from '@noble/hashes/sha2.js'

// Only reviewed binaries have the mesh and material layout used by
// the optional player lighting. No game gets to name a shader or module.
const wolfenberg = new Map([
  [1008517, '74896734c0c62d2839450d899506137bf46ce162b93035ea08a580787730352e'],
  [1219866, '4698bf195b611bae7defa49d1be24f5bb61a565e2036b233433d2745d365d2a3'],
  [1218619, '421706eab146e8d9b16c5dddd484422bf65f906a7b161b6252fcbeacdb6e8ac1'],
  [1219224, 'ed53064313fefe8d3855124d1d00d1f384dfc48fc3f9e15bb2660c2dee9890c4'],
  [1222398, 'f198f5fa5ecd15928ce14217f7cd2d9d84eaebf733b5906633b8c77b2dee802e'],
  [1229150, '371de6e5b7db9f120df85de0266cfd9056cdb86798423f60684fb24bb62260bd'],
  [1232489, '3a2a47b741dd45b532b7b051108e162515575ffb87a81d848cf1a063acd698bc'],
  [1221083, '578285b149f19d0f0bcec642cfb5b43b5aceec63ab6b89793a9757670081b452'],
  [1220991, 'f8750cd5fbbdf98bc034f5818cb1f95581a8545854aa7658221b9827c7d1c1d3'],
  [1222963, 'ed004f8bbf101b9a31fe4c16ef28e31e964b7166475a986328684e7a49640a5e'],
  [1269203, '3830703add4cd5a60d87b16f9974ec5d1c2f6b5e2584b48b727667a2017c81b4'],
  [1273900, 'cf324d5ca14c41905735c26fddd6a65c8656e3d3d1eb1c387ff25bc4875c9720'],
])

export function supportsLighting(wasm: Uint8Array) {
  const digest = wolfenberg.get(wasm.byteLength)
  return digest !== undefined && bytesToHex(sha256(wasm)) === digest
}
