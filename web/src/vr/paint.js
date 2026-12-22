// Painting the room's surfaces: text, the panel's cards and the board, drawn on a canvas
// and handed to three.js as textures.
import * as THREE from 'three'
import { svgOf } from './layout.js'

export const COLORS = { bg: '#070D18', board: '#0B1220', panel: '#111C30', line: '#2A3A58', cyan: '#5CD6FF', amber: '#FFB454', mint: '#7CE3B6', coral: '#FF8A6B', violet: '#B49CFF', text: '#E6EDF7', dim: '#8DA2C0' }
const SANS = '"Chakra Petch", system-ui, sans-serif'
const MONO = '"JetBrains Mono", ui-monospace, monospace'

function texture(canvas) {
  const t = new THREE.CanvasTexture(canvas)
  t.colorSpace = THREE.SRGBColorSpace
  t.anisotropy = 8
  return t
}

function canvas(w, h) {
  const c = document.createElement('canvas')
  c.width = w
  c.height = h
  return [c, c.getContext('2d')]
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath()
  ctx.roundRect(x, y, w, h, r)
}

/** Words wrapped to a width, at most `lines` lines, the last ending in … when cut. */
export function wrap(ctx, text, width, lines) {
  const words = String(text || '').split(/\s+/).filter(Boolean)
  const out = []
  let line = ''
  for (const w of words) {
    const next = line ? `${line} ${w}` : w
    if (ctx.measureText(next).width <= width || !line) line = next
    else {
      out.push(line)
      line = w
      if (out.length === lines) break
    }
  }
  if (out.length < lines && line) out.push(line)
  const cut = out.length === lines && words.join(' ').length > out.join(' ').length
  if (cut) {
    let last = out[lines - 1]
    while (last && ctx.measureText(`${last}…`).width > width) last = last.slice(0, -1)
    out[lines - 1] = `${last.trimEnd()}…`
  }
  return out
}

const images = new Map() // svg text → a decoded image, so a face is decoded once
function imageOf(svg) {
  if (!images.has(svg)) {
    const img = new Image()
    const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }))
    img.src = url
    images.set(
      svg,
      img
        .decode()
        .then(() => img)
        .catch(() => null)
        .finally(() => URL.revokeObjectURL(url))
    )
  }
  return images.get(svg)
}

/**
 * A panel member's card: their face, name, role and what they are doing. `tone` is the
 * edge: 'cyan' speaking, 'amber' thinking, '' otherwise.
 */
export async function card({ face, name, role, status, tone }) {
  const [c, ctx] = canvas(512, 800)
  roundRect(ctx, 6, 6, 500, 788, 40)
  ctx.fillStyle = COLORS.panel
  ctx.fill()
  ctx.lineWidth = tone ? 10 : 4
  ctx.strokeStyle = tone ? COLORS[tone] : COLORS.line
  ctx.stroke()
  const img = face ? await imageOf(face) : null
  if (img) {
    ctx.save()
    roundRect(ctx, 46, 46, 420, 420, 36)
    ctx.clip()
    ctx.drawImage(img, 46, 46, 420, 420)
    ctx.restore()
  }
  ctx.textAlign = 'center'
  ctx.fillStyle = COLORS.text
  ctx.font = `700 64px ${SANS}`
  ctx.fillText(wrap(ctx, name, 460, 1)[0] || '', 256, 548)
  ctx.fillStyle = COLORS.dim
  ctx.font = `500 30px ${MONO}`
  ctx.fillText(wrap(ctx, String(role || '').toUpperCase(), 460, 1)[0] || '', 256, 600)
  ctx.fillStyle = tone ? COLORS[tone] : COLORS.dim
  ctx.font = `500 38px ${SANS}`
  wrap(ctx, status, 440, 3).forEach((l, i) => ctx.fillText(l, 256, 666 + i * 46))
  return texture(c)
}

/** A strip of text: a label, a button or the caption. */
export function label(text, { w = 1024, h = 128, size = 56, color = COLORS.text, bg = COLORS.panel, edge = COLORS.line, who = '', whoColor = COLORS.cyan, lines = 1, align = 'center', mono = false } = {}) {
  const [c, ctx] = canvas(w, h)
  if (bg) {
    roundRect(ctx, 4, 4, w - 8, h - 8, Math.min(32, h / 3))
    ctx.fillStyle = bg
    ctx.fill()
    if (edge) {
      ctx.lineWidth = 4
      ctx.strokeStyle = edge
      ctx.stroke()
    }
  }
  ctx.font = `600 ${size}px ${mono ? MONO : SANS}`
  ctx.textBaseline = 'middle'
  const pad = size * 0.7
  const lead = who ? `${who}: ` : ''
  const all = wrap(ctx, `${lead}${text}`, w - pad * 2, lines)
  const top = h / 2 - ((all.length - 1) * size * 1.2) / 2
  all.forEach((l, i) => {
    const y = top + i * size * 1.2
    const x = align === 'left' ? pad : w / 2
    ctx.textAlign = align
    if (i === 0 && lead && l.startsWith(lead)) {
      // The speaker's name in their colour, the words after it in the text's.
      const start = align === 'left' ? x : x - ctx.measureText(l).width / 2
      ctx.textAlign = 'left'
      ctx.fillStyle = whoColor
      ctx.fillText(lead, start, y)
      ctx.fillStyle = color
      ctx.fillText(l.slice(lead.length), start + ctx.measureText(lead).width, y)
      return
    }
    ctx.fillStyle = color
    ctx.fillText(l, x, y)
  })
  return texture(c)
}

/**
 * The board's drawing as a texture, or a note saying to look at the flat screen when
 * the drawing is not one SVG or will not draw. Resolves to a texture either way.
 */
export async function board(html, { w = 2048, h = 1152, empty = 'Nothing on the board yet.' } = {}) {
  const [c, ctx] = canvas(w, h)
  ctx.fillStyle = COLORS.board
  ctx.fillRect(0, 0, w, h)
  const svg = html ? svgOf(html, w, h) : null
  const img = svg ? await imageOf(svg) : null
  if (img) ctx.drawImage(img, 0, 0, w, h)
  else {
    ctx.fillStyle = COLORS.dim
    ctx.font = `500 64px ${SANS}`
    ctx.textAlign = 'center'
    ctx.fillText(html ? 'This drawing shows on the flat screen only.' : empty, w / 2, h / 2)
  }
  return texture(c)
}
