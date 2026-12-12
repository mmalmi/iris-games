// The same world may be visited at many places. A link can specify the
// arrival point outside the verified block. It never specifies a relay.
type V = [number, number, number]
const degrees = 180 / Math.PI
export function landingPoint([x, y, z]: V) {
  const lat = Math.atan2(y, Math.hypot(x, z)) * degrees
  const lon = Math.atan2(x, z) * degrees
  return '?at=' + lat.toFixed(4) + ',' + lon.toFixed(4)
}
export function arrival(link: string): { fragment: string; spot?: V } {
  const question = link.indexOf('?')
  if (question === -1) return { fragment: link }
  const match = /^\?at=(-?\d{1,2}(?:\.\d{1,4})?),(-?\d{1,3}(?:\.\d{1,4})?)$/.exec(link.slice(question))
  if (!match || Math.abs(+match[1]) > 90 || Math.abs(+match[2]) > 180) throw Error('Invalid landing point.')
  const lat = +match[1] / degrees,
    lon = +match[2] / degrees
  const r = Math.cos(lat)
  return { fragment: link.slice(0, question), spot: [r * Math.sin(lon), Math.sin(lat), r * Math.cos(lon)] }
}
