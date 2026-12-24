// The Holodeck: the panel, a session's turns, the board and its versions, and wrapping up.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

const home = mkdtempSync(path.join(os.tmpdir(), 'ap-holo-'))
process.env.AGENT_PIPELINE_HOME = home
const code = path.join(home, 'dojo')
mkdirSync(code)
writeFileSync(path.join(home, 'repos.json'), JSON.stringify([{ name: 'me/dojo', path: code }]))

const holo = await import('../src/holodeck.mjs')
const { board } = await import('../src/crew.mjs')
const { proposalBody, proposals, updateProposal } = await import('../src/knowledge.mjs')

// A stand-in for approving on GitHub: issue numbers count up, and a title in refuse is refused.
let issueNo = 0
let refuse = []
holo.useApprover(async (repo, id) => {
  const p = proposals(repo).find((x) => x.id === id)
  if (refuse.includes(p.title)) throw new Error('GitHub said no.')
  issueNo += 1
  return updateProposal(repo, id, { status: 'approved', issue: issueNo, url: `https://github.com/me/dojo/issues/${issueNo}`, queued: false })
})
// A stand-in for making the epic on GitHub: it is #100, and every call is kept.
const epics = []
holo.useEpic(async (repo, epic) => {
  epics.push({ repo, ...epic })
  return { issue: 100, url: 'https://github.com/me/dojo/issues/100' }
})
const { _useModel, boardAction, cleanMember, endSession, findPast, hearHolo, holoState, panel, pastSessions, removeMember, resumeSession, saveMember, setRoom, startSession, viewPast } = holo

// A stand-in for the models: it answers by the shape asked for, and keeps a log.
const calls = []
let pickShip = false
let pickWho = ['designer']
let needData = false
let wrapStories = [
  { title: 'Queue signup alerts', why: 'So a slow provider does not block signups.', criteria: ['A signup returns before the alert is sent.'], decisions: ['Alerts go through a queue.'], boards: ['System overview', 'Data model'], added: false },
  { title: 'Rebuild the alert sender around the queue', why: 'The queue changes how alerts are sent inside.', criteria: ['Alerts are sent only by the queue worker.'], decisions: ['Alerts go through a queue.'], boards: [], added: true }
]
let attach = []
let buildOrder = []
let architectDraws = 'System overview'
_useModel(async ({ who, schema, prompt, budget }) => {
  calls.push({ who, kind: Object.keys(schema.properties).join(','), prompt, budget })
  if (schema.properties.ship) return { speakers: pickWho, ship: pickShip }
  if (schema.properties.say) return { say: `${who} has a view.`, draw_board: who === 'Architect' ? architectDraws : '', draw_change: 'the parts' }
  if (schema.properties.needed) return { needed: needData, title: 'Data model', change: 'the alerts table' }
  if (schema.properties.html) return { title: 'System overview', html: `<svg><text>v${calls.length}</text></svg>`, why: 'Shows the parts.' }
  return {
    summary: 'We designed the alerts.',
    decisions: ['Alerts go through a queue.'],
    open_questions: ['Which email provider?'],
    stories: wrapStories,
    build_order: buildOrder,
    epic_title: 'Signup alerts',
    attach,
    boards_text: [
      { title: 'System overview', text: 'Signup posts to the API, which puts an alert on the queue.' },
      { title: 'Data model', text: 'alerts(id, user_id, sent_at), one user has many alerts.' }
    ],
    for_heads: [{ head: 'setup-doctor', says: 'A new alerts queue is planned.' }]
  }
})

const settled = async () => {
  for (let i = 0; i < 200; i++) {
    const s = holoState().session
    if (!s || (!s.busy && !s.drawing)) return s
    await new Promise((r) => setTimeout(r, 5))
  }
  throw new Error('the session never settled')
}

test('the panel starts with five specialists, each under a head, and can be changed', () => {
  const p = panel()
  assert.deepEqual(p.map((m) => m.id), ['architect', 'systems-engineer', 'senior-engineer', 'designer', 'product-lead'])
  assert.deepEqual(p.map((m) => m.head), ['setup-doctor', 'setup-doctor', 'base-keeper', 'triage', 'steward'])
  assert.equal(p.find((m) => m.id === 'product-lead').reads, false)
  assert.throws(() => cleanMember({ name: 'Steward', role: 'x' }), /crew member/)
  const added = saveMember({ name: 'Security engineer', role: 'You look for what could be abused.', head: 'base-keeper', model: 'claude-opus-5-5' }, { isNew: true })
  assert.equal(added.id, 'security-engineer')
  assert.equal(holoState().panel.find((m) => m.id === 'security-engineer').station, 'Engineering')
  saveMember({ ...added, enabled: false })
  assert.equal(panel().find((m) => m.id === 'security-engineer').enabled, false)
  removeMember('security-engineer')
  assert.equal(panel().length, 5)
})

test('a session opens with the architect and product lead, and the first board goes straight up', async () => {
  calls.length = 0
  const s = startSession({ repo: 'me/dojo', topic: 'signup alerts' })
  assert.equal(s.topic, 'signup alerts')
  // By default everyone on the panel is in the room, and the product lead chairs.
  assert.deepEqual(s.room, ['architect', 'systems-engineer', 'senior-engineer', 'designer', 'product-lead'])
  assert.equal(s.chair, 'product-lead')
  const done = await settled()
  assert.deepEqual(done.messages.filter((m) => !m.board).map((m) => m.from), ['architect', 'product-lead'])
  assert.equal(done.boards.length, 1)
  assert.equal(done.boards[0].title, 'System overview')
  assert.equal(done.shown, done.boards[0].id)
  assert.equal(done.proposal, null)
  // The architect may read the code; the product lead may not.
  assert.match(calls.find((c) => c.who === 'Architect').prompt, /You may read the code/)
  assert.match(calls.find((c) => c.who === 'Product lead').prompt, /You do not read the code/)
  assert.match(calls.find((c) => c.who === 'Product lead').prompt, /You chair this session/)
  assert.match(calls.find((c) => c.who === 'Architect').prompt, /Ruth chairs this session/)
})

test('the picker chooses who answers; someone named answers without it', async () => {
  calls.length = 0
  pickWho = ['designer']
  await hearHolo('What does someone signing up see when it fails?')
  let s = await settled()
  assert.equal(s.messages.at(-1).from, 'designer')
  assert.equal(calls[0].who, 'The picker')

  calls.length = 0
  await hearHolo('Computer, senior engineer, how big a change is this?')
  s = await settled()
  assert.equal(s.messages.at(-1).from, 'senior-engineer')
  assert.ok(!calls.some((c) => c.who === 'The picker'))

  // By first name, and by a name as Whisper misspells it; a sentence that only starts like a name is not.
  for (const [said, who] of [['Iris, what about a database?', 'architect'], ['Juneau, what does the user see?', 'designer'], ['Computer, ask Max about the restarts.', 'systems-engineer']]) {
    calls.length = 0
    await hearHolo(said)
    s = await settled()
    assert.equal(s.messages.at(-1).from, who, said)
    assert.ok(!calls.some((c) => c.who === 'The picker'), said)
  }
  calls.length = 0
  pickWho = ['architect']
  await hearHolo('The database could be one file.')
  await settled()
  assert.equal(calls[0].who, 'The picker')
  const talk = calls.find((c) => /on a design panel/.test(c.prompt))
  assert.match(talk.prompt, /You are Iris, the architect/)
  assert.match(talk.prompt, /Juno \(Designer\)/)
})

test('a new drawing waits for a yes; versions can be gone back over', async () => {
  pickWho = ['architect']
  await hearHolo('Can we add a queue between signup and the alerts?')
  let s = await settled()
  assert.ok(s.proposal, 'a drawing is waiting')
  assert.equal(s.boards[0].versions, 1)
  assert.match(s.messages.at(-1).text, /Say yes/)

  await hearHolo('Computer, yes, put it on the board.') // as said aloud, wake words and all
  s = holoState().session
  assert.equal(s.proposal, null)
  assert.equal(s.boards[0].versions, 2)
  assert.equal(s.boards[0].at, 1)

  const out = await hearHolo('Go back')
  assert.match(out.said, /version 1/)
  assert.equal(holoState().session.boards[0].at, 0)
  boardAction({ action: 'version', board: s.boards[0].id, version: 1 })
  assert.equal(holoState().session.boards[0].at, 1)

  // A drawing put up from the page is said in the conversation too, so the wrap-up knows.
  await hearHolo('Architect, one more version please.')
  await settled()
  boardAction({ action: 'apply' })
  assert.match(holoState().session.messages.at(-1).text, /^Yes, put "System overview" on the board/)
  assert.equal(holoState().session.boards[0].versions, 3)
})

test('who is in the room and who chairs can change, by voice or from the page; only the room answers', async () => {
  await hearHolo('Theo can go')
  let s = holoState().session
  assert.ok(!s.room.includes('senior-engineer'))
  assert.match(s.messages.at(-1).text, /^In the room: Iris, Max, Juno, Ruth\. Ruth chairs\./)
  assert.equal(s.messages.at(-1).from, 'computer')

  await hearHolo('Computer, make Iris chair.')
  assert.equal(holoState().session.chair, 'architect')
  await hearHolo('Bring Theo back in')
  s = holoState().session
  assert.ok(s.room.includes('senior-engineer'))
  assert.equal(s.chair, 'architect')

  // A smaller team: the picker is not asked when one person is in the room, and the one sent out does not speak.
  setRoom({ room: ['designer'] })
  assert.equal(holoState().session.chair, 'designer', 'the chair left the room, so the one in it chairs')
  calls.length = 0
  await hearHolo('What should the error look like?')
  s = await settled()
  assert.equal(s.messages.at(-1).from, 'designer')
  assert.ok(!calls.some((c) => c.who === 'The picker'))
  assert.throws(() => setRoom({ room: [] }), /at least one/)
  assert.equal((await hearHolo('Juno can go')).said, 'Juno is the only one in the room.')

  // Back to the whole panel, the product lead in the chair, for the tests that follow.
  setRoom({ room: ['architect', 'systems-engineer', 'senior-engineer', 'designer', 'product-lead'], chair: 'product-lead' })
})

test('the chair drafts the stories onto the board when asked, and shows them again unchanged', async () => {
  calls.length = 0
  const out = await hearHolo('Show the stories')
  assert.match(out.said, /Ruth is drafting the stories/)
  let s = await settled()
  assert.equal(s.shown, 'stories')
  assert.deepEqual(s.stories.items.map((x) => [x.title, x.state, x.added]), [
    ['Queue signup alerts', 'draft', false],
    ['Rebuild the alert sender around the queue', 'draft', true]
  ])
  assert.deepEqual(s.stories.items[0].boards, ['System overview', 'Data model'])
  assert.equal(s.messages.at(-1).from, 'product-lead')
  assert.match(s.messages.at(-1).text, /The stories are on the board: 2/)
  assert.match(calls.find((c) => c.kind.startsWith('decisions')).prompt, /that rebuild is always its own story/)
  assert.equal(calls.find((c) => c.kind.startsWith('decisions')).budget, holo.BUDGET.draft)
  assert.deepEqual(proposals('me/dojo'), [], 'a draft files nothing')

  // Nothing said since: shown again, not drafted again.
  calls.length = 0
  boardAction({ action: 'show', board: s.boards[0].id })
  await hearHolo("Let's see the stories")
  assert.equal(holoState().session.shown, 'stories')
  assert.equal(calls.length, 0)
})

test('something meant for the ship is passed back to it, and left out of the session', async () => {
  pickShip = true
  const before = holoState().session.messages.length
  const out = await hearHolo('Start the peach runner')
  assert.equal(out.ship, true)
  assert.equal(holoState().session.messages.length, before)
  pickShip = false
})

test('wrapping up writes the note, makes the stories issues (not queued), and tells the heads', async () => {
  needData = true
  refuse = ['Rebuild the alert sender around the queue']
  await hearHolo('guess we can wrap up.')
  const s = await settled()
  needData = false
  refuse = []
  assert.ok(s.wrap)
  assert.ok(existsSync(s.wrap.file))
  const note = readFileSync(s.wrap.file, 'utf8')
  assert.match(note, /# signup alerts/)
  assert.match(note, /Alerts go through a queue/)
  assert.match(note, /\[System overview\]\(system-overview\.html\)/)
  assert.ok(existsSync(path.join(path.dirname(s.wrap.file), 'system-overview.html')))
  assert.deepEqual(
    proposals('me/dojo').map((p) => [p.title, p.source]),
    [
      ['Queue signup alerts', 'holodeck'],
      ['Rebuild the alert sender around the queue', 'holodeck']
    ]
  )
  // The heads are told on the crew board, quietly: nothing of theirs is read aloud in the room.
  const note_ = board().find((n) => n.from === 'setup-doctor' && /alerts queue/.test(n.says))
  assert.ok(note_)
  assert.equal(note_.quiet, true)

  // The design stores data and nobody drew it: the wrap-up drew the data model first, under the title asked for.
  assert.deepEqual(s.boards.map((b) => b.title), ['System overview', 'Data model'])
  // The chair says what was filed, from what was done; the computer says the note is saved.
  const [said, saved] = s.messages.slice(-2)
  assert.equal(said.from, 'product-lead')
  // Written up is approved: the story became an issue at once, not queued; the one GitHub refused waits on the Proposals.
  assert.match(said.text, /1 story is now an issue on dojo: #1, with the boards they need\. They are not queued/)
  assert.match(said.text, /"Rebuild the alert sender around the queue" stayed on the Proposals: GitHub said no\./)
  assert.deepEqual(proposals('me/dojo').map((p) => [p.status, p.issue || null, p.queued ?? null]), [
    ['approved', 1, false],
    ['open', null, null]
  ])
  assert.match(said.text, /I added "Rebuild the alert sender around the queue"/)
  assert.match(said.text, /data model is on the board/)
  assert.deepEqual([saved.from, saved.text], ['computer', 'The design note is saved. The stories are on the Stories tab.'])
  const wrapCall = calls.find((c) => c.kind.startsWith('summary'))
  assert.equal(wrapCall.who, 'Product lead')
  // The write-up reads everything and writes a lot, so it may cost more than a spoken line.
  assert.equal(wrapCall.budget, holo.BUDGET.wrap)
  assert.ok(holo.BUDGET.wrap > 1)
  assert.match(wrapCall.prompt, /that rebuild is always its own story/)
  assert.match(wrapCall.prompt, /The stories as last drafted on the board/)
  assert.deepEqual(s.stories.items.map((x) => [x.title, x.state, x.issue, x.added]), [
    ['Queue signup alerts', 'issue', 1, false],
    ['Rebuild the alert sender around the queue', 'waiting', null, true]
  ])
  // One story is an issue: no epic for that.
  assert.equal(epics.length, 0)
  assert.equal(holoState().session.epic, null)
  assert.equal(s.stories.epic, null)
  assert.match(note, /_Added by the chair to cover a decision._/)
  assert.match(note, /alerts\(id, user_id, sent_at\)/)

  // Each story carries its boards (a story naming none gets them all), from the note, and the issue has them.
  const [queued, rebuild] = proposals('me/dojo')
  assert.deepEqual(queued.design.boards.map((b) => [b.title, b.file]), [['System overview', 'system-overview.html'], ['Data model', 'data-model.html']])
  assert.equal(queued.design.boards[1].text, 'alerts(id, user_id, sent_at), one user has many alerts.')
  assert.deepEqual(queued.design.decisions, ['Alerts go through a queue.'])
  assert.equal(queued.design.note, path.dirname(s.wrap.file))
  assert.equal(rebuild.design.boards.length, 2)
  const body = proposalBody(queued)
  assert.match(body, /## Design/)
  assert.match(body, /Decisions this story carries:\n- Alerts go through a queue\./)
  assert.match(body, /### Data model\n\nalerts\(id/)
  assert.match(body, /<details><summary>Drawing source: System overview \(HTML and SVG\)<\/summary>\n\n```html\n<svg>/)

  // Wrapping up again: the chair is told what is already filed (read from the Proposals, so even
  // a record of the earlier wrap-up being lost does not matter), and a reworded copy is not added twice.
  // The one still waiting gets the design as named now, and becomes an issue after the new one.
  calls.length = 0
  wrapStories = [
    { title: 'Send signup alerts through a queue', why: 'Signups should not wait on email.', criteria: ['Signup returns first.'] },
    { title: 'Retry failed alert emails', why: 'A provider outage should not lose alerts.', criteria: ['A failed email is retried.'], boards: ['Data model'] }
  ]
  attach = [{ title: 'Rebuild the alert sender around the queue', decisions: ['Alerts go through a queue.'], boards: ['Data model'] }]
  buildOrder = ['Rebuild the alert sender around the queue', 'Queue signup alerts', 'Retry failed alert emails']
  holo.session().filed = []
  holo.session().wrap = null
  await hearHolo('ok wrap it up again')
  const again = await settled()
  attach = []
  assert.match(calls.find((c) => c.kind.startsWith('summary')).prompt, /already on the Proposals: "Queue signup alerts"; "Rebuild the alert sender around the queue"/)
  assert.ok(!calls.some((c) => c.kind.startsWith('needed')), 'a data model is on the board, so it is not asked for again')
  assert.deepEqual(proposals('me/dojo').map((p) => p.title), ['Queue signup alerts', 'Rebuild the alert sender around the queue', 'Retry failed alert emails'])
  assert.deepEqual(again.wrap.stories, ['Retry failed alert emails'])
  // An issue keeps the design it was made with; the waiting one took the new one, then went to GitHub.
  assert.equal(proposals('me/dojo')[0].design.boards.length, 2)
  assert.deepEqual(proposals('me/dojo')[1].design.boards.map((b) => b.title), ['Data model'])
  assert.match(again.messages.at(-2).text, /2 stories are now issues on dojo: #2, #3/)
  assert.match(again.messages.at(-2).text, /design went with the 1 story filed before/)
  // In build order, as the chair gave it, whenever each became an issue.
  assert.deepEqual(again.stories.items.map((x) => [x.title, x.issue, x.earlier]), [
    ['Rebuild the alert sender around the queue', 3, false],
    ['Queue signup alerts', 1, true],
    ['Retry failed alert emails', 2, false]
  ])
  assert.ok(proposals('me/dojo').every((p) => p.status === 'approved' && p.queued === false))

  // Three stories are issues now, so they get an epic: a task list in build order, which the pipeline reads.
  assert.equal(epics.length, 1)
  assert.deepEqual([epics[0].repo, epics[0].number, epics[0].title, epics[0].issues], ['me/dojo', null, 'Signup alerts', [3, 1, 2]])
  assert.match(epics[0].body, /## Stories, in build order\n\n- \[ \] #3\n- \[ \] #1\n- \[ \] #2/)
  assert.match(epics[0].body, /- Alerts go through a queue\./)
  assert.match(epics[0].body, /\(From the Holodeck session "signup alerts"\.\)/)
  assert.match(again.messages.at(-2).text, /Epic #100, "Signup alerts", holds all 3 in build order: queue it to build them one after another/)
  assert.deepEqual(again.epic, { issue: 100, url: 'https://github.com/me/dojo/issues/100', title: 'Signup alerts', stories: 3 })
  assert.equal(again.stories.epic.issue, 100)

  // The room knows what the wrap-up does and what the epic is, so nobody promises more.
  calls.length = 0
  await hearHolo('Is there an epic for this?')
  await settled()
  const talk = calls.find((c) => c.kind.startsWith('say')).prompt
  assert.match(talk, /This session's epic is #100, "Signup alerts"\./)
  assert.match(talk, /never promise what the wrap-up does not do/)

  // Wrapping up once more adds the new story to the same epic, not a second one.
  wrapStories = [{ title: 'Unsubscribe link in every email', why: 'People must be able to opt out.', criteria: ['Each email has a working unsubscribe link.'] }]
  await hearHolo('wrap up')
  const third = await settled()
  buildOrder = []
  assert.equal(epics.length, 2)
  assert.deepEqual([epics[1].number, epics[1].title, epics[1].issues], [100, 'Signup alerts', [3, 1, 2, 4]])
  assert.match(third.messages.at(-2).text, /Epic #100 now lists all 4, in build order\./)
})

test('the shelf: the captain\'s design artifacts go on the board as they are, by voice or by the panel, and with the stories', async () => {
  const { putOnShelf } = await import('../src/shelf.mjs')
  putOnShelf({ title: 'Shop look', repo: 'me/dojo', about: 'The shop design system', kind: 'design-system', html: '<svg xmlns="http://www.w3.org/2000/svg"><text>Shop look</text></svg>', text: '# Shop look\n\nSpike is the one action colour a view.' })
  putOnShelf({ title: 'Other look', repo: 'me/other', html: '<svg/>', text: 'Not this one.' })
  assert.deepEqual(holoState().session.shelf.map((x) => x.title), ['Shop look'], "only this system's items, and those for none")

  // By voice: up at once, as it is, with no drawing and no yes asked for.
  holo.session().proposal = null // an earlier test's drawing, still waiting
  calls.length = 0
  await hearHolo('Computer, put up the shop look.')
  let s = holoState().session
  const b = s.boards.find((x) => x.title === 'Shop look')
  assert.ok(b)
  assert.equal(s.shown, b.id)
  assert.match(b.html, /<text>Shop look<\/text>/)
  assert.equal(s.proposal, null)
  assert.equal(calls.length, 0)
  assert.equal(s.messages.at(-1).text, '"Shop look" is on the board, from the shelf.')

  // The panel is told what is on the shelf, and reads the board in its words, not its page.
  pickWho = ['architect']
  architectDraws = 'Shop look'
  await hearHolo('What should the signup page look like?')
  s = await settled()
  const talk = calls.find((c) => c.kind.startsWith('say')).prompt
  assert.match(talk, /On the shelf, the captain's own design artifacts[^]*"Shop look" \(The shop design system\)/)
  assert.match(talk, /It is the captain's own "Shop look", from the shelf[^]*Spike is the one action colour a view\./)
  // Asking for it by title puts it up again as it is: not drawn, and still one board.
  assert.ok(!calls.some((c) => c.kind.startsWith('title')), 'nothing was drawn')
  assert.equal(s.boards.filter((x) => x.title === 'Shop look').length, 1)
  assert.match(s.messages.at(-1).text, /put Shop look up, from the shelf/)
  architectDraws = 'System overview'
  pickWho = ['designer']

  // A story that needs it carries its words into the issue.
  calls.length = 0
  wrapStories = [{ title: 'Restyle signup in the shop look', why: 'It should look like the shop.', criteria: ['Signup uses the shop colours.'], boards: ['Shop look'] }]
  await hearHolo('wrap up')
  await settled()
  assert.match(calls.find((c) => c.kind.startsWith('summary')).prompt, /"Shop look"[^]*From the shelf, in words:\n# Shop look/)
  const restyle = proposals('me/dojo').find((p) => p.title === 'Restyle signup in the shop look')
  assert.deepEqual(restyle.design.boards.map((x) => [x.title, x.text]), [['Shop look', '# Shop look\n\nSpike is the one action colour a view.']])
  assert.match(proposalBody(restyle), /### Shop look\n\n<!-- shelf:shop-look -->\n\*\*Files:\*\* .*`\.shelf\/shop-look\/`.*\n\n# Shop look/)
})

test('ending a session keeps it among the past ones', async () => {
  const out = await hearHolo('End the session')
  assert.equal(out.ended, true)
  assert.equal(holoState().session, null)
  assert.equal(endSession(), null)
  assert.equal(readdirSync(path.join(home, 'holodeck', 'sessions')).length, 1)
  await assert.rejects(() => hearHolo('hello'), /No Holodeck session/)
})

test('past sessions are listed, can be looked at, and found by system and topic', () => {
  const [p] = pastSessions()
  assert.equal(p.topic, 'signup alerts')
  assert.equal(p.wrapped, true)
  assert.equal(p.boards, 3) // the overview, the data model the wrap-up drew, and one from the shelf
  assert.ok(p.speakers.includes('architect'))
  assert.equal(findPast({ repo: 'me/dojo' }).id, p.id)
  assert.equal(findPast({ topic: 'the alerts' }).id, p.id)
  assert.throws(() => findPast({ topic: 'billing' }), /no past Holodeck session about billing/)

  viewPast(p.id)
  const v = holoState().viewing
  assert.equal(v.id, p.id)
  assert.equal(v.boards[0].versions.length, 3) // every version, for looking back over
  viewPast(null)
  assert.equal(holoState().viewing, null)
})

test('a resumed session carries on where it stopped, and keeps one file when it ends again', async () => {
  const id = pastSessions()[0].id
  const s = resumeSession(id)
  assert.equal(s.id, id)
  assert.equal(s.boards[0].versions, 3)
  assert.match(s.messages.at(-1).text, /^Resuming "signup alerts"/)
  assert.equal(s.messages.at(-1).from, 'computer')
  assert.equal(s.chair, 'product-lead')
  assert.deepEqual(holoState().past.map((p) => p.id), [], 'the open session is not listed as past')

  calls.length = 0
  pickWho = ['product-lead']
  await hearHolo('So where did we land?')
  await settled()
  assert.match(calls.find((c) => c.who === 'Product lead').prompt, /Resuming "signup alerts"/)
  endSession()
  assert.equal(readdirSync(path.join(home, 'holodeck', 'sessions')).length, 1)
  assert.equal(pastSessions()[0].id, id)
})
