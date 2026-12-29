// The Holodeck room's layout and surfaces: no browser or three.js needed.
import assert from 'node:assert/strict'
import test from 'node:test'
import { BOARD, STAND, TABLE, captionOf, lines, seats, storiesSvg, svgOf, voiceSpot, walkAt } from '../web/src/vr/layout.js'

test('the panel sits around the table, half each side, none in front of the board or on you', () => {
  for (const n of [1, 2, 5, 8]) {
    const s = seats(n)
    assert.equal(s.length, n)
    assert.equal(s.filter((p) => p.x < 0).length, Math.ceil(n / 2))
    for (const p of s) {
      assert.ok(Math.hypot(p.x, p.z) > 0.6, 'not on top of you')
      assert.ok(p.z > BOARD.z + 0.5, 'not in front of the board')
      assert.ok(Math.hypot((p.x - TABLE.x) / TABLE.rx, (p.z - TABLE.z) / TABLE.rz) > 1, 'outside the table')
    }
  }
  // The first on each side is the nearest you.
  const s = seats(5)
  assert.ok(s[0].z > s[2].z)
  assert.ok(s[3].z > s[4].z)
})

test('a board becomes one SVG with its styles inside, sized for the wall', () => {
  const html = '<!doctype html><html><head><style>.t{fill:#5CD6FF}</style></head><body><svg viewBox="0 0 1600 900" width="100%" height="100%"><text class="t">Orders</text></svg></body></html>'
  const svg = svgOf(html, 2048, 1152)
  assert.match(svg, /^<svg width="2048" height="1152" xmlns="http:\/\/www.w3.org\/2000\/svg" viewBox="0 0 1600 900">/)
  assert.match(svg, /<style><!\[CDATA\[\.t\{fill:#5CD6FF\}\]\]><\/style><text class="t">Orders<\/text><\/svg>$/)
  assert.equal(svgOf('<html><body><p>No drawing</p></body></html>'), null)
  // CSS with an & in it (a comment, a name) still makes an SVG that loads.
  assert.match(svgOf('<style>/* Spike & Slate */</style><svg></svg>'), /<!\[CDATA\[\/\* Spike & Slate \*\/\]\]>/)
  // The first drawing whole, with the SVGs inside it; later ones and live HTML left out.
  const nested = svgOf('<svg><g><svg><rect/></svg></g><foreignObject><div><svg><circle/></svg></div></foreignObject></svg><p>after</p><svg><path/></svg>')
  assert.match(nested, /<g><svg><rect\/><\/svg><\/g><\/svg>$/)
  assert.doesNotMatch(nested, /foreignObject|circle|path|after/)
  assert.equal(svgOf(''), null)
})

test('the caption follows who is speaking, else the last thing said', () => {
  const names = { you: 'You', chair: 'Crew lead', architect: 'Iris', designer: 'Juno' }
  const messages = [
    { from: 'architect', text: 'One queue.' },
    { from: 'designer', text: 'What does the shopper see?' },
    { from: 'you', text: 'Iris, why one?' },
    { from: 'chair', text: 'Here is the note.' }
  ]
  assert.deepEqual(captionOf(messages, 'designer', names), { who: 'Juno', text: 'What does the shopper see?', you: false })
  assert.deepEqual(captionOf(messages, 'crew-lead', names), { who: 'Crew lead', text: 'Here is the note.', you: false })
  assert.equal(captionOf(messages.slice(0, 3), null, names).you, true)
  assert.equal(captionOf([], null, names).text, 'The panel is listening.')
})

test('voices come from their seats, the chair beside you, the ship from the board', () => {
  const ids = ['architect', 'designer']
  assert.equal(voiceSpot('architect', ids).x, seats(2)[0].x)
  assert.equal(voiceSpot('computer', ids).z, BOARD.z, 'the computer speaks from the board')
  assert.equal(voiceSpot('ship', ids).z, BOARD.z)
})

test('walking goes from the seat to in front of the board, and no further', () => {
  assert.deepEqual(walkAt(0), { x: 0, z: 0, rise: 0 })
  assert.deepEqual(walkAt(1), { x: STAND.x, z: STAND.z, rise: 0.4 })
  assert.deepEqual(walkAt(3), walkAt(1))
  assert.deepEqual(walkAt(-1), walkAt(0))
  assert.ok(STAND.z > BOARD.z + 1, 'you stop short of the wall')
})

test('the stories paint as a drawing: escaped, in lines, six at most', () => {
  assert.deepEqual(lines('one two three four', 9, 5), ['one two', 'three', 'four'])
  assert.deepEqual(lines('one two three four', 9, 2), ['one two', 'three…'])
  const story = (n, extra = {}) => ({ title: `Story ${n} <b>`, why: 'Because & so.', criteria: ['a'], decisions: [], boards: ['Data model'], state: 'draft', ...extra })
  const svg = storiesSvg([story(1, { added: true, state: 'issue', issue: 31 }), ...[2, 3, 4, 5, 6, 7].map((n) => story(n))])
  assert.ok(svgOf(svg), 'one SVG the room can paint')
  assert.match(svg, /Story 1 &lt;b&gt;/)
  assert.match(svg, /Because &amp; so\./)
  assert.match(svg, /ISSUE #31 · ADDED BY THE CHAIR/)
  assert.match(svg, /and 1 more on the screen/)
  assert.ok(!svg.includes('Story 7'))
  assert.match(storiesSvg([]), /No stories yet/)
  // With an epic, the board says which one, and that the stories are in build order.
  assert.match(storiesSvg([story(1)], { wrapped: true, epic: { issue: 36, title: 'Shop MVP', stories: 2 } }), /Epic #36: Shop MVP, in build order \(not queued\)/)
})

test('sitting down puts the head over the seat at eye height, facing the board', async () => {
  const { seatFor } = await import('../web/src/vr/layout.js')
  for (const [head, yaw] of [
    [{ x: 0, y: 0.4, z: 0 }, 0],
    [{ x: 1.3, y: 1.7, z: -0.8 }, 2.1],
    [{ x: -0.5, y: 0.2, z: 2 }, -1.2]
  ]) {
    const to = seatFor(head, yaw, 1.2)
    // A group turned by `turn` about y, then moved.
    const turned = (x, z) => ({ x: Math.cos(to.turn) * x + Math.sin(to.turn) * z, z: Math.cos(to.turn) * z - Math.sin(to.turn) * x })
    const p = turned(head.x, head.z)
    assert.ok(Math.abs(p.x + to.x) < 1e-9 && Math.abs(p.z + to.z) < 1e-9)
    assert.ok(Math.abs(head.y + to.y - 1.2) < 1e-9)
    const f = turned(-Math.sin(yaw), -Math.cos(yaw)) // where the head looks
    assert.ok(Math.abs(f.x) < 1e-9 && Math.abs(f.z + 1) < 1e-9)
  }
})
