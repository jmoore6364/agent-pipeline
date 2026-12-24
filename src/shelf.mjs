// The Holodeck's shelf: copies of the captain's own design artifacts (from claude.ai), kept
// on this computer so the room can put one on the board by voice. The panel's model calls
// cannot reach claude.ai artifacts, so a Claude Code session copies them here ("sync the
// shelf"), with `agent-pipeline shelf add`.
//
// Each item is one folder under ~/.agent-pipeline/holodeck/shelf/<id>/:
//   item.json   { id, title, repo, about, kind, url, version, syncedAt, files: [{ path, bytes }] }
//   CARD.md     the reference card: what it is, where it came from, and every file in it
//   board.html  what goes on the board: one page, its fonts and pictures inside it
//   text.md     the item in words, for the panel and for the issues its stories become
//   files/      the artifact's own files, as provided (logos, fonts, tokens, components)
//
// A story whose issue carries an item gets the whole folder in its worktree at .shelf/<id>/,
// kept out of git, so its builder uses the files as they are (see placeShelf).

import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { HOME, readJson } from './core.mjs'

export const SHELF_DIR = path.join(HOME, 'holodeck', 'shelf')

const slug = (s) =>
  String(s || '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)

// Words as said and as written alike: "Spike & Slate" and "spike and slate".
const plain = (s) =>
  String(s || '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()

/** Every item on the shelf, without its board or text. */
export function shelf() {
  if (!existsSync(SHELF_DIR)) return []
  return readdirSync(SHELF_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => readJson(path.join(SHELF_DIR, e.name, 'item.json'), null))
    .filter((x) => x?.id && x.title)
    .sort((a, b) => a.title.localeCompare(b.title))
}

/** The items for a system: its own, and those for no system in particular. */
export const shelfFor = (repo) => shelf().filter((x) => !x.repo || x.repo === repo)

/** One item, with its board and its text. */
export function shelfItem(id) {
  const dir = path.join(SHELF_DIR, path.basename(String(id || '')))
  const item = readJson(path.join(dir, 'item.json'), null)
  if (!item) return null
  const read = (f) => (existsSync(path.join(dir, f)) ? readFileSync(path.join(dir, f), 'utf8') : '')
  return { ...item, html: read('board.html'), text: read('text.md') }
}

/** The item for a system that what was said names ("spike and slate", "the Spike & Slate design system"), if one does. */
export function shelfByWords(words, repo) {
  const w = plain(words)
    .replace(/^(the|our|my) /, '')
    .replace(/ (design system|artifact|board|page)$/, '')
  if (w.length < 3) return null
  const items = shelfFor(repo)
  return items.find((x) => plain(x.title) === w) || items.find((x) => w.length >= 4 && (plain(x.title).includes(w) || w.includes(plain(x.title)))) || null
}

const MAX_FILES = 1000
const MAX_BYTES = 100 * 1024 * 1024

/** Every file under a folder, as forward-slash paths, sorted. Skips dot-folders and links. */
function listFiles(root, rel = '') {
  const out = []
  for (const e of readdirSync(path.join(root, rel), { withFileTypes: true })) {
    if (e.name.startsWith('.') || e.isSymbolicLink()) continue
    const p = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) out.push(...listFiles(root, p))
    else if (e.isFile()) out.push(p)
  }
  return out.sort()
}

/** The folder an artifact's files are in: its project/ folder when it has one. */
export const filesRoot = (from) => (statSync(from).isDirectory() && existsSync(path.join(from, 'project')) ? path.join(from, 'project') : from)

/**
 * Puts an item on the shelf, or replaces the one with the same id. `from`: the artifact's
 * folder (or one file), copied whole into files/. Returns its item.json.
 */
export function putOnShelf({ title, repo = '', about = '', kind = 'page', url = '', version = '', html, text = '', from = '' }) {
  if (!title || !html) throw new Error('A shelf item needs a title and a board.')
  const id = slug(title)
  const dir = path.join(SHELF_DIR, id)
  const files = []
  const stage = `${dir}.new`
  rmSync(stage, { recursive: true, force: true })
  mkdirSync(path.join(stage, 'files'), { recursive: true })
  if (from) {
    const root = filesRoot(from)
    const isDir = statSync(root).isDirectory()
    const names = isDir ? listFiles(root) : [path.basename(root)]
    if (names.length > MAX_FILES) throw new Error(`${from} has ${names.length} files; a shelf item holds at most ${MAX_FILES}.`)
    let total = 0
    for (const name of names) {
      const source = isDir ? path.join(root, name) : root
      const bytes = statSync(source).size
      total += bytes
      if (total > MAX_BYTES) throw new Error(`${from} is over ${MAX_BYTES / 1048576} MB; a shelf item holds less.`)
      mkdirSync(path.dirname(path.join(stage, 'files', name)), { recursive: true })
      copyFileSync(source, path.join(stage, 'files', name))
      files.push({ path: name, bytes })
    }
  }
  const item = { id, title, repo, about, kind, url, version, syncedAt: new Date().toISOString(), files }
  writeFileSync(path.join(stage, 'board.html'), html)
  writeFileSync(path.join(stage, 'text.md'), text)
  writeFileSync(path.join(stage, 'CARD.md'), card(item))
  writeFileSync(path.join(stage, 'item.json'), JSON.stringify(item, null, 2))
  // Swapped in whole, so a failed copy leaves the old item as it was.
  rmSync(dir, { recursive: true, force: true })
  cpSync(stage, dir, { recursive: true })
  rmSync(stage, { recursive: true, force: true })
  return item
}

const size = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`)

/** The reference card: what the item is, where it came from, and what is in its folder. */
function card(item) {
  const groups = new Map()
  for (const f of item.files) {
    const top = f.path.includes('/') ? f.path.split('/')[0] : '(top)'
    groups.set(top, [...(groups.get(top) || []), f])
  }
  const lines = [
    `# ${item.title}`,
    '',
    item.about,
    '',
    `- Kind: ${item.kind}`,
    item.repo ? `- For: ${item.repo}` : null,
    item.url ? `- Source: ${item.url}${item.version ? ` (version ${item.version})` : ''}` : null,
    `- Copied: ${item.syncedAt.slice(0, 10)}`,
    '',
    `## Files (${item.files.length}, ${size(item.files.reduce((n, f) => n + f.bytes, 0))})`,
    '',
    'Use them as provided: do not redraw, retype or recolor them.'
  ].filter((l) => l !== null)
  for (const [top, list] of groups) {
    lines.push('', `### ${top}`, '', ...list.map((f) => `- \`${f.path}\` (${size(f.bytes)})`))
  }
  return `${lines.join('\n')}\n`
}

/** The shelf items an issue carries: by their mark, or by a section headed with their title. */
export function shelfForIssue(repo, body) {
  const text = String(body || '')
  const marked = new Set([...text.matchAll(/<!-- shelf:([a-z0-9-]+) -->/g)].map((m) => m[1]))
  const headed = new Set([...text.matchAll(/^###\s+(.+?)\s*$/gm)].map((m) => plain(m[1])))
  return shelfFor(repo).filter((x) => x.files?.length && (marked.has(x.id) || headed.has(plain(x.title))))
}

/**
 * Puts the folders of the shelf items an issue carries into a worktree at .shelf/<id>/,
 * kept out of git (in info/exclude), so nothing there is committed unless copied into the
 * project. Returns the items placed: [{ id, title, files }].
 */
export function placeShelf(worktree, items, excludeFile) {
  if (!items.length) return []
  for (const x of items) {
    const to = path.join(worktree, '.shelf', x.id)
    rmSync(to, { recursive: true, force: true })
    cpSync(path.join(SHELF_DIR, x.id, 'files'), to, { recursive: true })
    copyFileSync(path.join(SHELF_DIR, x.id, 'CARD.md'), path.join(to, 'CARD.md'))
  }
  if (excludeFile) {
    const now = existsSync(excludeFile) ? readFileSync(excludeFile, 'utf8') : ''
    if (!/^\/\.shelf\/$/m.test(now)) {
      mkdirSync(path.dirname(excludeFile), { recursive: true })
      writeFileSync(excludeFile, `${now}${now && !now.endsWith('\n') ? '\n' : ''}# Shelf files for agent-pipeline stories, never committed as they are\n/.shelf/\n`)
    }
  }
  return items.map((x) => ({ id: x.id, title: x.title, files: x.files.length }))
}

/**
 * `shelf-copy <from> <to>`, as a builder runs it in its worktree: copies a file or folder
 * from .shelf/ into the project, as it is. Both must stay inside the worktree; nothing
 * goes into .git or back into .shelf. Returns the files copied, as paths from the worktree.
 */
export function shelfCopy(worktree, from, to) {
  const root = path.resolve(worktree)
  const shelfRoot = path.join(root, '.shelf')
  const src = path.resolve(root, String(from || ''))
  const dest = path.resolve(root, String(to || ''))
  const inside = (p, dir) => p === dir || p.startsWith(dir + path.sep)
  if (!from || !inside(src, shelfRoot) || src === shelfRoot) throw new Error(`shelf-copy copies from .shelf/<item>/…; ${from} is not there.`)
  if (!existsSync(src)) throw new Error(`There is no ${from}.`)
  if (!to || !inside(dest, root) || dest === root) throw new Error(`shelf-copy copies into this project; ${to} is outside it.`)
  if (inside(dest, path.join(root, '.git')) || inside(dest, shelfRoot)) throw new Error(`shelf-copy does not copy into ${to}.`)
  const one = (s, d) => {
    mkdirSync(path.dirname(d), { recursive: true })
    copyFileSync(s, d)
    return path.relative(root, d).split(path.sep).join('/')
  }
  if (statSync(src).isDirectory()) return listFiles(src).map((f) => one(path.join(src, f), path.join(dest, f)))
  // Into a folder (an existing one, or a path ending in /): keep the file's name.
  const intoDir = /[\\/]$/.test(String(to)) || (existsSync(dest) && statSync(dest).isDirectory())
  return [one(src, intoDir ? path.join(dest, path.basename(src)) : dest)]
}

export function removeFromShelf(id) {
  const dir = path.join(SHELF_DIR, path.basename(String(id || '')))
  if (!existsSync(path.join(dir, 'item.json'))) throw new Error(`Nothing on the shelf is called ${id}.`)
  rmSync(dir, { recursive: true, force: true })
}

// ---------------------------------------------------------------- building a board

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const dataUri = (file, type) => `data:${type};base64,${readFileSync(file).toString('base64')}`
const files = (dir, test) => (existsSync(dir) ? readdirSync(dir).filter((f) => test.test(f)).sort() : [])

/**
 * A board from a design-system artifact's files (its `project/` folder, or the folder
 * holding tokens.css): a poster in one SVG (logo, palette, type, components), which the 3D
 * board can paint too, and below it each component's own preview, live, for the flat screen.
 * Returns { html, text }.
 */
export function buildDesignSystem(dir, { title, about = '' }) {
  const root = existsSync(path.join(dir, 'project', 'tokens.css')) ? path.join(dir, 'project') : dir
  const at = (...p) => path.join(root, ...p)
  if (!existsSync(at('tokens.css'))) throw new Error(`${dir} has no tokens.css: not a design system's files.`)
  const read = (...p) => (existsSync(at(...p)) ? readFileSync(at(...p), 'utf8') : '')

  // The fonts go inside the page, so it shows the same offline and in the 3D room.
  const tokens = read('tokens.css').replace(/url\("?(fonts\/[^")]+\.woff2)"?\)/g, (m, f) => (existsSync(at(f)) ? `url("${dataUri(at(f), 'font/woff2')}")` : m))
  const bundle = read('components', 'bundle.css')

  // The light theme's colours, as named in the tokens.
  const light = /:root[^{]*\{([^}]*)\}/.exec(tokens)?.[1] || ''
  const colors = [...light.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-f]{3,8})\b/gi)].map((m) => ({ name: m[1], hex: m[2] }))
  const families = [...new Set([...tokens.matchAll(/font-family:\s*"([^"]+)"/g)].map((m) => m[1]))]

  // The logo: the main lockup on a light ground, else the first picture.
  const logoDir = existsSync(at('assets', 'Logos')) ? at('assets', 'Logos') : null
  const logos = logoDir ? files(logoDir, /\.svg$/i) : []
  const logo = logos.find((f) => /lockup(?!.*reverse)/i.test(f)) || logos.find((f) => !/reverse|light/i.test(f)) || logos[0]

  const components = files(at('components'), /^[A-Za-z]/).filter((c) => existsSync(at('components', c, 'preview.html')))

  // ---- one 16:9 SVG, so it fits the board like any drawing: on the left a poster (logo,
  // palette, type), drawn in SVG so the 3D board can paint it; on the right each component's
  // own preview, live, in a foreignObject (the 3D board leaves that out and shows the names).
  const W = 1600
  const H = 900
  const L = 760 // the poster's width
  const sans = (i) => `${esc(families[i] || families[0] || 'sans-serif')}, sans-serif`
  const parts = [`<rect width="${W}" height="${H}" fill="#ffffff"/>`]
  if (logo) parts.push(`<image href="${dataUri(path.join(logoDir, logo), 'image/svg+xml')}" x="40" y="28" height="72" width="380" preserveAspectRatio="xMinYMid meet"/>`)
  parts.push(`<text x="40" y="146" font-size="40" font-weight="700" fill="#17161c" font-family="${sans(0)}">${esc(title)}</text>`)
  if (about) parts.push(`<text x="40" y="178" font-size="18" fill="#5e5b66" font-family="${sans(1)}">${esc(about.slice(0, 72))}</text>`)
  // Palette: up to 24 swatches, 6 a row.
  const per = 6
  const gap = 12
  const sw = (L - 80 - (per - 1) * gap) / per
  colors.slice(0, 24).forEach((c, i) => {
    const x = 40 + (i % per) * (sw + gap)
    const top = 208 + Math.floor(i / per) * 96
    parts.push(
      `<rect x="${x}" y="${top}" width="${sw}" height="52" rx="6" fill="${c.hex}" stroke="#dedbe3"/>`,
      `<text x="${x}" y="${top + 70}" font-size="13" fill="#17161c" font-family="monospace">${esc(c.name.slice(0, 14))}</text>`,
      `<text x="${x}" y="${top + 86}" font-size="12" fill="#5e5b66" font-family="monospace">${esc(c.hex)}</text>`
    )
  })
  // Type: a line in each face.
  const typeTop = 208 + Math.ceil(Math.min(colors.length, 24) / per) * 96 + 40
  const samples = ['Into the Woods', 'Bring sheet music in your key.', '10:15 AM · STUDIO B']
  families.slice(0, 3).forEach((f, i) => {
    parts.push(`<text x="40" y="${typeTop + i * 52}" font-size="${i === 0 ? 36 : 24}" font-weight="${i === 0 ? 700 : 400}" fill="#17161c" font-family="${esc(f)}, sans-serif">${esc(f)}: ${esc(samples[i])}</text>`)
  })
  // The right side: the components' names (what the 3D board shows), under their previews.
  const R = L + 40
  parts.push(`<rect x="${R}" y="20" width="${W - R - 20}" height="${H - 40}" rx="16" fill="#f6f5f2" stroke="#dedbe3"/>`)
  parts.push(`<text x="${R + 28}" y="66" font-size="20" font-weight="600" fill="#5e5b66" font-family="${sans(1)}">COMPONENTS (previews on the flat screen)</text>`)
  let cx = R + 28
  let cy = 96
  for (const c of components) {
    const w = 26 + c.length * 13
    if (cx + w > W - 48) {
      cx = R + 28
      cy += 54
    }
    parts.push(`<rect x="${cx}" y="${cy}" width="${w}" height="40" rx="4" fill="#ffffff" stroke="#8e8a97"/>`, `<text x="${cx + 13}" y="${cy + 27}" font-size="19" fill="#17161c" font-family="monospace">${esc(c)}</text>`)
    cx += w + 12
  }
  const bodyOf = (html) => (/<body[^>]*>([\s\S]*?)<\/body>/i.exec(html)?.[1] || html).replace(/<script[\s\S]*?<\/script>/gi, '')
  const cards = components
    .map((c) => {
      const preview = read('components', c, 'preview.html')
      const note = /@dsCard[^>]*subtitle="([^"]*)"/.exec(preview)?.[1] || ''
      return `<section class="shelf-card"><h3>${esc(c)}${note ? ` <small>${esc(note)}</small>` : ''}</h3><div class="shelf-preview">${bodyOf(preview)}</div></section>`
    })
    .join('')
  if (cards) parts.push(`<foreignObject x="${R}" y="20" width="${W - R - 20}" height="${H - 40}"><div xmlns="http://www.w3.org/1999/xhtml" class="shelf-gallery">${cards}</div></foreignObject>`)
  const board = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">${parts.join('')}</svg>`
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title><style>${tokens}\n${bundle}\nhtml,body{margin:0;height:100%;background:#ffffff}body>svg{display:block;width:100%;height:100%}.shelf-gallery{box-sizing:border-box;width:100%;height:100%;overflow:hidden;padding:12px;background:var(--surface-page,#f6f5f2);border-radius:16px;display:grid;grid-template-columns:1fr 1fr;grid-auto-rows:min-content;gap:10px;zoom:.62}.shelf-card{background:var(--surface-raised,#fff);border:1px solid var(--line,#ddd);border-radius:12px;overflow:hidden}.shelf-card h3{margin:0;padding:8px 12px;font:600 15px/1.2 monospace;border-bottom:1px solid var(--line,#ddd)}.shelf-card small{font-weight:400;opacity:.7}.shelf-preview{overflow:hidden}.shelf-preview svg{max-width:100%;height:auto}</style></head><body>${board}</body></html>`

  // ---- in words: the guidelines, each component's notes, and the tokens without the fonts
  const notes = components.map((c) => read('components', c, 'README.md').trim()).filter(Boolean)
  const text = [
    `# ${title}${about ? `\n\n${about}` : ''}`,
    read('README.md').trim(),
    logoDir && existsSync(path.join(logoDir, 'README.md')) ? `## Logos\n\n${readFileSync(path.join(logoDir, 'README.md'), 'utf8').trim()}` : '',
    notes.length ? `## Components\n\n${notes.join('\n\n')}` : '',
    `## Tokens (tokens.css)\n\n\`\`\`css\n${read('tokens.css').replace(/^@font-face.*$/gm, '').trim()}\n\`\`\``
  ]
    .filter(Boolean)
    .join('\n\n')
  return { html, text }
}

/** A board from a plain page artifact: its index.html as it is; its text, the page's words. */
export function buildPage(file) {
  const html = readFileSync(file, 'utf8')
  const text = html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 20000)
  return { html, text }
}
