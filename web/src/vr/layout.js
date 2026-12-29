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

/** Where you stand to look at the board up close; walking goes from your seat (0) to here (1). */
export const STAND = { x: 0, z: BOARD.z + 2.1 }
export const STAND_RISE = 0.4 // in the preview you stand up as you walk: a headset knows your height itself

/** Your place on the walk from your seat to the board, t from 0 to 1. */
export const walkAt = (t) => {
  const k = Math.min(1, Math.max(0, t))
  return { x: STAND.x * k + 0, z: STAND.z * k + 0, rise: STAND_RISE * k } // + 0: no -0 at the seat
}

/**
 * A board's drawing as a standalone SVG to paint into the room, or null when the board
 * is not one SVG. Its <style> rules move inside the SVG, and it is sized to w by h. As
 * an image it runs no scripts and loads nothing, like the sealed frame on the flat screen.
 */
export function svgOf(html, w = 2048, h = 1152) {
  // Live HTML inside the drawing (a foreignObject) cannot be painted onto the 3D board, so
  // it is left out there; what is drawn under it shows instead.
  const svg = firstSvg(String(html || ''))?.replace(/<foreignObject\b[\s\S]*?<\/foreignObject\s*>/gi, '')
  if (!svg) return null
  const outside = String(html).replace(svg, '')
  const styles = [...outside.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]).join('\n')
  const open = /^<svg\b[^>]*>/i.exec(svg)[0]
  let tag = open.replace(/\s(width|height)\s*=\s*("[^"]*"|'[^']*'|\S+)/gi, '')
  if (!/\sxmlns\s*=/.test(tag)) tag = tag.replace(/^<svg/i, '<svg xmlns="http://www.w3.org/2000/svg"')
  tag = tag.replace(/^<svg/i, `<svg width="${w}" height="${h}"`)
  // As CDATA: the page's CSS may hold an & or a <, which an SVG (XML) would not load with.
  return tag + (styles ? `<style><![CDATA[${styles.replace(/]]>/g, ']]]]><![CDATA[>')}]]></style>` : '') + svg.slice(open.length)
}

/** The first whole <svg>…</svg> in the text, counting the ones inside it; null when there is none. */
function firstSvg(text) {
  const start = text.search(/<svg\b/i)
  if (start < 0) return null
  const tags = /<svg\b|<\/svg\s*>/gi
  tags.lastIndex = start
  let depth = 0
  let m
  while ((m = tags.exec(text))) {
    depth += m[0][1] === '/' ? -1 : 1
    if (depth === 0) return text.slice(start, m.index + m[0].length)
  }
  return null
}

/**
 * The line under the board: what the one speaking said, or else the last thing said.
 * `speaker` is who the page is playing now: 'ship' for the computer, 'crew-lead' for the
 * chair of a session from before the room was chosen.
 */
export function captionOf(messages, speaker, names) {
  const said = (messages || []).filter((m) => m.text)
  const from = speaker === 'ship' ? 'computer' : speaker === 'crew-lead' ? 'chair' : speaker
  const m = (from && said.findLast((x) => x.from === from)) || said.at(-1)
  if (!m) return { who: '', text: 'The panel is listening.' }
  return { who: names[m.from] || m.from, text: m.text, you: m.from === 'you' }
}

/** Where a voice comes from: a specialist's seat, or the board for the computer (and anyone not in the room). */
export function voiceSpot(who, ids) {
  const at = ids.indexOf(who)
  if (at >= 0) {
    const s = seats(ids.length)[at]
    return { x: s.x, y: 1.15, z: s.z }
  }
  return { x: BOARD.x, y: BOARD.y, z: BOARD.z }
}

const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])

/** Words broken into lines of about `n` characters, at most `max` lines, the last cut with an ellipsis. */
export function lines(text, n, max) {
  const out = []
  let line = ''
  for (const w of String(text || '').split(/\s+/).filter(Boolean)) {
    if (line && (line + ' ' + w).length > n) {
      out.push(line)
      line = w
    } else line = line ? `${line} ${w}` : w
  }
  if (line) out.push(line)
  if (out.length > max) {
    out.length = max
    out[max - 1] = `${out[max - 1].slice(0, n - 1)}…`
  }
  return out
}

const STATE_WORDS = { draft: 'DRAFT', issue: 'ISSUE', waiting: 'ON PROPOSALS' }
const stateWords = (x) => (x.issue ? `ISSUE #${x.issue}${x.earlier ? ' · BEFORE' : ''}` : STATE_WORDS[x.state] || '')

/**
 * The Stories tab as a drawing, for the room's board: up to six stories as cards, each
 * with its state, why, checklist size and boards. The flat screen shows them as cards of
 * its own; this is the same, painted.
 */
export function storiesSvg(stories, { wrapped = false, epic = null } = {}) {
  const items = (stories || []).slice(0, 6)
  const cols = items.length <= 2 ? items.length || 1 : 3
  const rows = Math.ceil(items.length / cols) || 1
  const W = 1600
  const H = 900
  const gap = 28
  const top = 96
  const cw = (W - gap * (cols + 1)) / cols
  const ch = (H - top - gap * (rows + 1)) / rows
  const per = Math.floor(cw / 13) // characters to a line at the card's text size
  const cards = items.map((x, i) => {
    const cx = gap + (i % cols) * (cw + gap)
    const cy = top + gap + Math.floor(i / cols) * (ch + gap)
    const title = lines(x.title, Math.floor(cw / 17), 2)
    const why = lines(x.why, per, Math.max(1, Math.floor((ch - 86 - title.length * 36 - 14 - 84) / 30))) // room left above the two footer lines
    const tone = x.state === 'issue' ? '#7CE0A8' : x.state === 'waiting' ? '#FFB454' : '#8FA3C2'
    const t = (y, s, size, fill, weight = 400) => `<text x="${cx + 24}" y="${cy + y}" font-size="${size}" fill="${fill}" font-weight="${weight}">${esc(s)}</text>`
    return [
      `<rect x="${cx}" y="${cy}" width="${cw}" height="${ch}" rx="18" fill="#0C1422" stroke="${tone}" stroke-width="3"/>`,
      t(44, `${i + 1} · ${stateWords(x)}${x.added ? ' · ADDED BY THE CHAIR' : ''}`, 20, tone, 700),
      ...title.map((l, j) => t(86 + j * 36, l, 30, '#E6EDF7', 700)),
      ...why.map((l, j) => t(86 + title.length * 36 + 14 + j * 30, l, 22, '#B8C4D9')),
      t(ch - 56, `${x.criteria?.length || 0} checks · ${x.decisions?.length || 0} decisions`, 20, '#8FA3C2'),
      t(ch - 24, lines(x.boards?.length ? `Boards: ${x.boards.join(', ')}` : 'Boards: all of them', Math.floor(cw / 11), 1)[0], 20, '#B49CFF')
    ].join('')
  })
  const more = (stories || []).length - items.length
  const head = epic ? lines(`Epic #${epic.issue}: ${epic.title}, in build order (not queued)`, 64, 1)[0] : wrapped ? 'The stories, now GitHub issues (not queued)' : 'The stories, drafted: they become issues when you wrap up'
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}"><style>text{font-family:Segoe UI,Arial,sans-serif}</style><rect width="${W}" height="${H}" fill="#0B1220"/><text x="${gap}" y="60" font-size="34" font-weight="700" fill="#E6EDF7">${esc(head)}</text>${more > 0 ? `<text x="${W - gap}" y="60" font-size="24" fill="#8FA3C2" text-anchor="end">and ${more} more on the screen</text>` : ''}${cards.join('')}${items.length ? '' : `<text x="${gap}" y="200" font-size="30" fill="#8FA3C2">No stories yet.</text>`}</svg>`
}

/**
 * Where to put what the headset measures from, so that a head now at `head` ({ x, y, z },
 * turned by `yaw`) sits at the table: over its seat, at `eye` height, facing the board.
 * What the headset takes for the floor, and which way it calls forward, then don't matter.
 */
export function seatFor(head, yaw, eye) {
  const c = Math.cos(-yaw)
  const s = Math.sin(-yaw)
  return { x: -(c * head.x + s * head.z), y: eye - head.y, z: -(c * head.z - s * head.x), turn: -yaw }
}
