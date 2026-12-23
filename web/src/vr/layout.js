// The Holodeck room's layout, and what goes on its surfaces: plain functions with no
// three.js, so they can be tested without a browser. Metres; you sit at the origin
// facing -z, the board is on the far wall, the panel around a table between.

export const TABLE = { x: 0, z: -1.55, rx: 1.25, rz: 1.1, top: 0.74 }
export const BOARD = { x: 0, y: 1.9, z: -3.8, w: 4, h: 2.25 }
export const PROPOSAL = { x: 3, y: 1.7, z: -3.1, w: 1.9, h: 1.07 }
export const CAPTION = { x: 0, y: 0.9, z: -0.78, w: 1.3, h: 0.23 }
const RADIUS = 1.8 // from the table's middle to a seat

/**
 * Seats for the panel, in order: the first half down the left of the table, the rest
 * down the right, the first of each side nearest you. Each is { x, z, yaw }, yaw
 * turning the seat to face the middle of the table. The chair sits at your right.
 */
export function seats(n) {
  const left = Math.ceil(n / 2)
  const right = n - left
  const spread = (count) => (count === 0 ? [] : count === 1 ? [95] : Array.from({ length: count }, (_, i) => 72 + (i * 66) / (count - 1)))
  const place = (deg, side) => {
    const a = (deg * Math.PI) / 180
    const x = TABLE.x + side * RADIUS * Math.sin(a)
    const z = TABLE.z + RADIUS * Math.cos(a)
    return { x, z, yaw: Math.atan2(TABLE.x - x, TABLE.z - z) }
  }
  return [...spread(left).map((d) => place(d, -1)), ...spread(right).map((d) => place(d, 1))]
}

export const CHAIR_SEAT = { x: 0.95, z: -0.3, yaw: Math.atan2(TABLE.x - 0.95, TABLE.z + 0.3) }

/**
 * A board's drawing as a standalone SVG to paint into the room, or null when the board
 * is not one SVG. Its <style> rules move inside the SVG, and it is sized to w by h. As
 * an image it runs no scripts and loads nothing, like the sealed frame on the flat screen.
 */
export function svgOf(html, w = 2048, h = 1152) {
  const svg = /<svg\b[\s\S]*<\/svg>/i.exec(String(html || ''))?.[0]
  if (!svg) return null
  const outside = String(html).replace(svg, '')
  const styles = [...outside.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]).join('\n')
  const open = /^<svg\b[^>]*>/i.exec(svg)[0]
  let tag = open.replace(/\s(width|height)\s*=\s*("[^"]*"|'[^']*'|\S+)/gi, '')
  if (!/\sxmlns\s*=/.test(tag)) tag = tag.replace(/^<svg/i, '<svg xmlns="http://www.w3.org/2000/svg"')
  tag = tag.replace(/^<svg/i, `<svg width="${w}" height="${h}"`)
  return tag + (styles ? `<style>${styles}</style>` : '') + svg.slice(open.length)
}

/**
 * The line under the board: what the one speaking said, or else the last thing said.
 * `speaker` is who the page is playing now ('crew-lead' for the chair).
 */
export function captionOf(messages, speaker, names) {
  const said = (messages || []).filter((m) => m.text)
  const from = speaker === 'crew-lead' ? 'chair' : speaker
  const m = (from && said.findLast((x) => x.from === from)) || said.at(-1)
  if (!m) return { who: '', text: 'The panel is listening.' }
  return { who: names[m.from] || m.from, text: m.text, you: m.from === 'you' }
}

/** Where a voice comes from: a specialist's seat, the chair beside you, or the board for the ship. */
export function voiceSpot(who, ids) {
  const at = ids.indexOf(who)
  if (at >= 0) {
    const s = seats(ids.length)[at]
    return { x: s.x, y: 1.15, z: s.z }
  }
  if (who === 'crew-lead' || who === 'chair') return { x: CHAIR_SEAT.x, y: 1.15, z: CHAIR_SEAT.z }
  return { x: BOARD.x, y: BOARD.y, z: BOARD.z }
}
