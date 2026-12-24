// The Holodeck's shelf: design artifacts copied here, built into boards the room can put up.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

const home = mkdtempSync(path.join(os.tmpdir(), 'ap-shelf-'))
process.env.AGENT_PIPELINE_HOME = home
const { buildDesignSystem, buildPage, putOnShelf, removeFromShelf, shelf, shelfByWords, shelfFor, shelfItem } = await import('../src/shelf.mjs')
const { svgOf } = await import('../web/src/vr/layout.js')

// A design system's files, as a Design System artifact keeps them.
const ds = path.join(home, 'ds', 'project')
for (const d of ['fonts', 'assets/Logos', 'components/Button', 'components/Banner']) mkdirSync(path.join(ds, d), { recursive: true })
writeFileSync(path.join(ds, 'tokens.css'), ':root, [data-theme="light"] {\n  --ink: #17161c;\n  --spike: #c2185b;\n  --gap: 4px;\n}\n@font-face { font-family: "Display Face"; src: url("fonts/display.woff2") format("woff2"); }\n@font-face { font-family: "Body Face"; src: url("fonts/body.woff2") format("woff2"); }\n')
writeFileSync(path.join(ds, 'fonts', 'display.woff2'), 'FONT')
writeFileSync(path.join(ds, 'components', 'bundle.css'), '.ss-btn{color:var(--spike)}')
writeFileSync(path.join(ds, 'README.md'), 'Spike is the action colour.')
writeFileSync(path.join(ds, 'assets', 'Logos', 'shop-lockup.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
writeFileSync(path.join(ds, 'assets', 'Logos', 'shop-lockup-reverse.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
writeFileSync(path.join(ds, 'components', 'Button', 'preview.html'), '<!-- @dsCard group="Actions" subtitle="Primary and ghost" -->\n<html><body><button class="ss-btn">Book this slot</button><script>alert(1)</script></body></html>')
writeFileSync(path.join(ds, 'components', 'Button', 'README.md'), 'Buttons say verb plus object.')
writeFileSync(path.join(ds, 'components', 'Banner', 'preview.html'), '<body><div class="ss-banner"><svg viewBox="0 0 4 4"><rect/></svg> Up next</div></body>')

test('a design system becomes one board, with its fonts and logo inside, and its words', () => {
  const { html, text } = buildDesignSystem(path.dirname(ds), { title: 'Shop look', about: 'The shop design system' })
  // The fonts and the logo travel inside the page; a missing font file stays as it was.
  assert.match(html, /url\("data:font\/woff2;base64,Rk9OVA=="\)/)
  assert.match(html, /url\("fonts\/body\.woff2"\)/)
  assert.match(html, /<image href="data:image\/svg\+xml;base64,/)
  // The palette, from the light theme's colours (not its spacing).
  assert.match(html, /fill="#c2185b"/)
  assert.doesNotMatch(html, />gap</)
  // Each component's preview, live, without its scripts.
  assert.match(html, /<h3>Button <small>Primary and ghost<\/small><\/h3>/)
  assert.match(html, /<button class="ss-btn">Book this slot<\/button>/)
  assert.doesNotMatch(html, /alert\(1\)/)
  // For the 3D board: the first SVG, whole (the previews' own SVGs inside it), and the live previews left out.
  const flat = svgOf(html)
  assert.match(flat, /<\/svg>$/)
  assert.doesNotMatch(flat, /foreignObject|ss-banner/)
  assert.match(flat, />Button<\/text>/)
  // In words: the guidelines, the components' notes, the tokens without the fonts.
  assert.match(text, /^# Shop look\n\nThe shop design system\n\nSpike is the action colour\./)
  assert.match(text, /## Components\n\nButtons say verb plus object\./)
  assert.match(text, /--spike: #c2185b;/)
  assert.doesNotMatch(text, /@font-face/)
  assert.throws(() => buildDesignSystem(home, { title: 'x' }), /no tokens\.css/)
})

test('items go on the shelf, are found by what was said, and come off it', () => {
  putOnShelf({ title: 'Spike & Slate', repo: 'me/auditions', about: 'Auditions design system', html: '<svg/>', text: 'words' })
  putOnShelf({ title: 'House style', html: '<svg/>' })
  assert.deepEqual(shelf().map((x) => x.id), ['house-style', 'spike-and-slate'])
  assert.deepEqual(shelfFor('me/auditions').map((x) => x.title), ['House style', 'Spike & Slate'])
  assert.deepEqual(shelfFor('me/shop').map((x) => x.title), ['House style'])
  for (const said of ['spike and slate', 'Spike & Slate', 'the spike and slate design system', 'spike'])
    assert.equal(shelfByWords(said, 'me/auditions')?.id, 'spike-and-slate', said)
  assert.equal(shelfByWords('spike and slate', 'me/shop'), null, "another system's item is not found")
  assert.equal(shelfByWords('it', 'me/auditions'), null)
  assert.equal(shelfItem('spike-and-slate').text, 'words')
  // Synced again: the same item, replaced.
  putOnShelf({ title: 'Spike & Slate', repo: 'me/auditions', html: '<svg>2</svg>' })
  assert.equal(shelfItem('spike-and-slate').html, '<svg>2</svg>')
  removeFromShelf('house-style')
  assert.deepEqual(shelf().map((x) => x.id), ['spike-and-slate'])
  assert.throws(() => removeFromShelf('nothing'), /Nothing on the shelf/)
})

test('a plain page goes on the shelf as it is, its words without its code', () => {
  const file = path.join(home, 'page.html')
  writeFileSync(file, '<html><style>p{}</style><body><h1>Signup flow</h1><script>x()</script><p>Three steps.</p></body></html>')
  const { html, text } = buildPage(file)
  assert.equal(html, '<html><style>p{}</style><body><h1>Signup flow</h1><script>x()</script><p>Three steps.</p></body></html>')
  assert.equal(text, 'Signup flow Three steps.')
})
