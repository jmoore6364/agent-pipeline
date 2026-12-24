// The Holodeck's shelf: design artifacts copied here, built into boards the room can put up.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

const home = mkdtempSync(path.join(os.tmpdir(), 'ap-shelf-'))
process.env.AGENT_PIPELINE_HOME = home
const { buildDesignSystem, buildPage, placeShelf, putOnShelf, removeFromShelf, shelf, shelfByWords, shelfCopy, shelfFor, shelfForIssue, shelfItem } = await import('../src/shelf.mjs')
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

test('an item is one folder: a reference card and every file of the artifact, which a story gets whole', () => {
  writeFileSync(path.join(ds, 'fonts', 'binary.woff2'), Buffer.from([0, 255, 1, 254, 0]))
  const built = buildDesignSystem(path.dirname(ds), { title: 'Shop kit', about: 'The kit' })
  const item = putOnShelf({ title: 'Shop kit', repo: 'acme/shop', about: 'The kit', kind: 'design-system', url: 'https://example.test/a', from: path.dirname(ds), ...built })
  const dir = path.join(home, 'holodeck', 'shelf', 'shop-kit')
  // Its files as provided, from the artifact's project/ folder, listed on the card.
  assert.ok(item.files.some((f) => f.path === 'assets/Logos/shop-lockup-reverse.svg'))
  assert.ok(item.files.some((f) => f.path === 'tokens.css'))
  assert.deepEqual(readFileSync(path.join(dir, 'files', 'fonts', 'binary.woff2')), Buffer.from([0, 255, 1, 254, 0]))
  const cardText = readFileSync(path.join(dir, 'CARD.md'), 'utf8')
  assert.match(cardText, /^# Shop kit\n\nThe kit\n\n- Kind: design-system\n- For: acme\/shop\n- Source: https:\/\/example\.test\/a\n/)
  assert.match(cardText, /### assets\n\n- `assets\/Logos\/shop-lockup-reverse\.svg`/)
  assert.ok(!shelf().some((x) => x.id.endsWith('.new')))

  // An issue carries it by its mark, or by a section with its title; another system's issue does not.
  assert.deepEqual(shelfForIssue('acme/shop', 'x\n<!-- shelf:shop-kit -->\n').map((x) => x.id), ['shop-kit'])
  assert.deepEqual(shelfForIssue('acme/shop', '## Design\n\n### Shop kit\n\nwords').map((x) => x.id), ['shop-kit'])
  assert.deepEqual(shelfForIssue('acme/other', '<!-- shelf:shop-kit -->'), [])
  assert.deepEqual(shelfForIssue('acme/shop', 'nothing'), [])

  // In the worktree at .shelf/<id>/, kept out of git, with the card.
  const wt = mkdtempSync(path.join(os.tmpdir(), 'ap-wt-'))
  const exclude = path.join(wt, '.git', 'info', 'exclude')
  mkdirSync(path.dirname(exclude), { recursive: true })
  writeFileSync(exclude, '# git ls-files --others --exclude-from=.git/info/exclude')
  assert.deepEqual(placeShelf(wt, shelfForIssue('acme/shop', '<!-- shelf:shop-kit -->'), exclude), [{ id: 'shop-kit', title: 'Shop kit', files: item.files.length }])
  placeShelf(wt, shelfForIssue('acme/shop', '<!-- shelf:shop-kit -->'), exclude) // twice: one line
  assert.equal(readFileSync(exclude, 'utf8').match(/^\/\.shelf\/$/gm).length, 1)
  assert.ok(existsSync(path.join(wt, '.shelf', 'shop-kit', 'CARD.md')))
  assert.ok(existsSync(path.join(wt, '.shelf', 'shop-kit', 'assets', 'Logos', 'shop-lockup.svg')))

  // shelf-copy: binary files as they are, a file into a folder, a whole folder; never out of the project.
  assert.deepEqual(shelfCopy(wt, '.shelf/shop-kit/fonts/binary.woff2', 'public/fonts/'), ['public/fonts/binary.woff2'])
  assert.deepEqual(readFileSync(path.join(wt, 'public', 'fonts', 'binary.woff2')), Buffer.from([0, 255, 1, 254, 0]))
  assert.deepEqual(shelfCopy(wt, '.shelf/shop-kit/assets/Logos', 'public/brand'), ['public/brand/shop-lockup-reverse.svg', 'public/brand/shop-lockup.svg'])
  assert.deepEqual(shelfCopy(wt, '.shelf/shop-kit/tokens.css', 'app/brand.css'), ['app/brand.css'])
  assert.throws(() => shelfCopy(wt, '.shelf/shop-kit/tokens.css', '../outside.css'), /outside/)
  assert.throws(() => shelfCopy(wt, '.shelf/shop-kit/tokens.css', '.git/hooks/pre-commit'), /does not copy into/)
  assert.throws(() => shelfCopy(wt, 'package.json', 'x.json'), /copies from \.shelf/)
  assert.throws(() => shelfCopy(wt, '.shelf/shop-kit/../../package.json', 'x.json'), /copies from \.shelf/)
  assert.throws(() => shelfCopy(wt, '.shelf/shop-kit/none.svg', 'x.svg'), /There is no/)
})
