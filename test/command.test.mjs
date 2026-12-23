// Ship's comms: plain commands, the read-back before anything that cannot be undone, and the first officer.
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

const home = mkdtempSync(path.join(os.tmpdir(), 'ap-command-'))
process.env.AGENT_PIPELINE_HOME = home
const { COMMANDS, askPrompt, checksOf, commsState, hear, holdText, quickMatch, repoByWord, shipPicture, stripWake } = await import('../src/command.mjs')

const repos = [
  { name: 'jmoore6364/coin-op', prs: [{ number: 64, title: 'Preview launcher', from: 'pipeline', held: '' }] },
  { name: 'jmoore6364/peach', prs: [] },
  {
    name: 'jmoore6364/dojo',
    promoteFrom: 'dev',
    prs: [
      { number: 809, title: 'Big change', from: 'pipeline', held: 'touches a protected file' },
      { number: 610, title: 'Bump semver', from: 'dependabot', into: 'main' },
      { number: 611, title: 'Bump actions', from: 'dependabot', into: 'dev', checks: 'passing' },
      { number: 612, title: 'Bump vite', from: 'dependabot', into: 'main' }
    ]
  }
]
const ship = { repos, crewAsks: [], crew: [], model: 'claude-sonnet-5-5' }

/** A dispatcher that records the routes it was asked to run. */
const recorder = () => {
  const calls = []
  return { calls, dispatch: async (route, body) => calls.push([route, body]) }
}
const noAgent = async () => {
  throw new Error('the first officer should not be asked')
}

test('wake words come off the front', () => {
  assert.equal(stripWake('Captain to bridge, show peach'), 'show peach')
  assert.equal(stripWake('Computer: stop the coin-op runner'), 'stop the coin-op runner')
  assert.equal(stripWake('computer'), '')
})

test('systems are found by how they are said', () => {
  assert.equal(repoByWord('coin op', repos)?.name, 'jmoore6364/coin-op')
  assert.equal(repoByWord('Coin-Op', repos)?.name, 'jmoore6364/coin-op')
  assert.equal(repoByWord('pea', repos)?.name, 'jmoore6364/peach')
  assert.equal(repoByWord('pe', repos), null)
})

test('plain commands match without an agent', () => {
  assert.deepEqual(quickMatch('show peach', repos), { id: 'open', args: { screen: 'system', repo: 'jmoore6364/peach' } })
  assert.deepEqual(quickMatch('Open the bridge.', repos), { id: 'open', args: { screen: 'bridge' } })
  assert.deepEqual(quickMatch('stop the coin op runner', repos), { id: 'runner-stop', args: { repo: 'jmoore6364/coin-op' } })
  assert.deepEqual(quickMatch('start the runner on dojo', repos), { id: 'runner-start', args: { repo: 'jmoore6364/dojo' } })
  assert.deepEqual(quickMatch('merge dojo 809', repos), { id: 'merge', args: { repo: 'jmoore6364/dojo', number: 809 } })
  assert.deepEqual(quickMatch('queue peach story 12', repos), { id: 'queue', args: { repo: 'jmoore6364/peach', issue: 12 } })
  assert.equal(quickMatch('what is peach doing', repos), null)
  assert.equal(quickMatch('show narnia', repos), null)
})

test('a safe command runs at once through the route its button uses', async () => {
  const r = recorder()
  const out = await hear('Computer, start the peach runner', { ship, dispatch: r.dispatch, ask: noAgent })
  assert.deepEqual(r.calls, [['/api/runner', { repo: 'jmoore6364/peach', action: 'start' }]])
  assert.match(out.text, /Starting the peach runner/)
})

test('a merge is read back and waits for a yes', async () => {
  const r = recorder()
  const asked = await hear('merge dojo 809', { ship, dispatch: r.dispatch, ask: noAgent })
  assert.equal(r.calls.length, 0)
  assert.match(asked.text, /Merge dojo #809, "Big change"\? It is held: touches a protected file. Merging cannot be undone/)
  assert.ok(commsState().pending)
  const done = await hear('confirm', { ship, dispatch: r.dispatch, ask: noAgent })
  assert.deepEqual(r.calls, [['/api/approvals', { repo: 'jmoore6364/dojo', number: 809, action: 'approve' }]])
  assert.match(done.text, /merged/)
  assert.equal(commsState().pending, null)
})

test('cancel drops what waits, and a stray yes does nothing', async () => {
  const r = recorder()
  await hear('stop the dojo runner', { ship, dispatch: r.dispatch, ask: noAgent })
  assert.match((await hear('cancel', { ship, dispatch: r.dispatch, ask: noAgent })).text, /Cancelled/)
  assert.match((await hear('yes', { ship, dispatch: r.dispatch, ask: noAgent })).text, /Nothing is waiting/)
  assert.equal(r.calls.length, 0)
})

test('a merge of a pull request that is not there fails with a sentence', async () => {
  const r = recorder()
  const out = await hear('merge peach 5', { ship, dispatch: r.dispatch, ask: noAgent })
  assert.match(out.text, /peach has no open pull request #5/)
  assert.equal(r.calls.length, 0)
})

test('anything else goes to the first officer, whose commands are checked the same way', async () => {
  const r = recorder()
  let prompt = ''
  const ask = async (text, earlier, s) => {
    prompt = askPrompt(text, earlier, s, 'Crew lead')
    return { reply: 'Peach is idle; starting it.', commands: [{ id: 'runner-start', args: { repo: 'peach' } }, { id: 'merge', args: { repo: 'coin-op', number: 64 } }] }
  }
  const out = await hear('get peach going and ship the coin-op launcher', { ship, dispatch: r.dispatch, ask })
  assert.equal(out.thinking, true)
  for (let i = 0; i < 50 && commsState().busy; i++) await new Promise((res) => setTimeout(res, 10))
  const last = commsState().messages.at(-1)
  assert.deepEqual(r.calls, [['/api/runner', { repo: 'jmoore6364/peach', action: 'start' }]])
  assert.match(last.text, /^Peach is idle; starting it\. Starting the peach runner\. Merge coin-op #64/)
  assert.equal(commsState().pending.command.id, 'merge')
  assert.match(prompt, /runner-stop \(confirm\)/)
  assert.match(prompt, /"name":"jmoore6364\/peach"/)
  await hear('cancel', { ship, dispatch: r.dispatch, ask: noAgent })
})

test('every command that changes something says what it did', () => {
  for (const [id, c] of Object.entries(COMMANDS)) {
    assert.ok(c.view || (c.call && c.said), id)
    if (c.risk === 'confirm') assert.ok(c.readback, id)
  }
})

test('hold reasons reach the first officer as words', () => {
  const reasons = [
    { file: 'src/auth/login.ts', why: 'Touches sign-in' },
    { file: 'src/auth/session.ts', why: 'Touches sign-in' },
    { file: '.github/workflows/ci.yml', why: 'Changes CI' }
  ]
  assert.equal(holdText(reasons), 'Touches sign-in (src/auth/login.ts, src/auth/session.ts); Changes CI (.github/workflows/ci.yml)')
  const pic = shipPicture({ repos: [{ name: 'o/dojo', approvals: [{ number: 609, title: 'Alerts', level: 'held', held: false, reasons }] }] })
  assert.match(pic.repos[0].prs[0].held, /^Touches sign-in/)
})

test('the officer sees every open pull request: branches, where it merges, stories and who made it', () => {
  const pipeline = { number: 609, title: 'Alerts', branch: 'story/608-alerts', into: 'main', pipeline: true, author: 'me' }
  const bot = { number: 610, title: 'Bump semver', branch: 'dependabot/npm/semver', into: 'main', pipeline: false, author: 'app/dependabot' }
  const mine = { number: 612, title: 'Fix typo', branch: 'typo', into: 'dev', pipeline: false, author: 'me' }
  const approvals = [{ ...pipeline, level: 'normal', stories: [{ number: 608 }] }]
  const pic = shipPicture({ repos: [{ name: 'o/dojo', prs: [pipeline, bot, mine], approvals }] })
  assert.deepEqual(pic.repos[0].prs, [
    { number: 609, title: 'Alerts', from: 'pipeline', branch: 'story/608-alerts', checks: 'unknown', into: 'main', stories: [608], risk: 'normal', held: '' },
    { number: 610, title: 'Bump semver', from: 'dependabot', branch: 'dependabot/npm/semver', checks: 'unknown', into: 'main' },
    { number: 612, title: 'Fix typo', from: 'me', branch: 'typo', checks: 'unknown', into: 'dev' }
  ])
})

test("the ship's own words, heard back, are not a command", async () => {
  const { echoOf } = await import('../src/command.mjs')
  const at = new Date().toISOString()
  const said = [{ from: 'ship', at, text: 'Still working on the last one. Give me a moment.' }, { from: 'ship', at, text: 'Merge dojo #809? Merging cannot be undone. Say confirm or cancel.' }]
  assert.equal(echoOf('Still working on the last one. Give me a moment.', said), true)
  assert.equal(echoOf('give me a moment', said), true)
  assert.equal(echoOf('say confirm or cancel', said), true)
  assert.equal(echoOf('Listening.', []), true)
  // What you say back is not an echo, even in the ship's words.
  assert.equal(echoOf('confirm', said), false)
  assert.equal(echoOf('show peach', said), false)
  assert.equal(echoOf('what is still queued on dojo', said), false)
  // Answering in the words just used is you, not an echo; so is anything started with a wake word.
  const epic = [{ from: 'ship', at, text: "No, captain, we didn't make one. Since it's one MVP loop, an epic would tie them together, and I'd put the stories under it in build order. Do you want that?" }]
  assert.equal(echoOf("Computer, let's build that epic.", epic), false)
  assert.equal(echoOf("Let's build an epic.", epic), false)
  assert.equal(echoOf("Why can't you create an epic?", [{ from: 'ship', at, text: "I can't create it from here, so the epic will come with the wrap-up." }]), false)
  assert.equal(echoOf('an epic would tie them together', epic), true, 'a stretch of what was said, word for word, is an echo')
  assert.equal(echoOf('epic would tie them together and', epic), true, 'with a word of Whisper noise around it too')
  // Only the last minute counts.
  assert.equal(echoOf('give me a moment', [{ ...said[0], at: new Date(Date.now() - 120_000).toISOString() }]), false)
})

test('a second question while the first officer thinks is answered once, and not kept', async () => {
  const r = recorder()
  let finish
  const ask = () => new Promise((res) => (finish = res))
  const before = commsState().messages.length
  assert.equal((await hear('how is peach doing', { ship, dispatch: r.dispatch, ask })).thinking, true)
  const again = await hear('and dojo?', { ship, dispatch: r.dispatch, ask })
  assert.equal(again.quiet, true)
  assert.equal(commsState().messages.length, before + 1)
  finish({ reply: 'Peach is idle.', commands: [] })
  for (let i = 0; i < 50 && commsState().busy; i++) await new Promise((res) => setTimeout(res, 10))
  assert.equal(commsState().messages.at(-1).text, 'Peach is idle.')
})

test("the ship's reply sent back word for word is refused, so it cannot answer itself", async () => {
  const r = recorder()
  const first = await hear('start the peach runner', { ship, dispatch: r.dispatch, ask: noAgent })
  const before = commsState().messages.length
  const back = await hear(first.text, { ship, dispatch: r.dispatch, ask: noAgent })
  assert.equal(back.echo, true)
  assert.equal(commsState().messages.length, before)
  assert.equal(r.calls.length, 1)
})

test('spoken names and words come through as meant', () => {
  const rs = [...repos, { name: 'jmoore6364/Musicianist', prs: [] }]
  assert.deepEqual(quickMatch('see the bridge', rs), { id: 'open', args: { screen: 'bridge' } })
  assert.deepEqual(quickMatch('show musicians', rs), { id: 'open', args: { screen: 'system', repo: 'jmoore6364/Musicianist' } })
  assert.deepEqual(quickMatch('bring up the deck please', rs), { id: 'open', args: { screen: 'deck' } })
  assert.deepEqual(quickMatch('show the proposal', rs), { id: 'open', args: { screen: 'proposals' } })
  assert.equal(stripWake('Captain tabridge, show peach'), 'show peach')
})

test('the first officer is told when it hears speech, and what the stations are', () => {
  const pic = shipPicture({ repos: [], crew: { agents: [{ id: 'triage', name: 'Triage' }] } })
  assert.deepEqual(pic.crew, [{ id: 'triage', name: 'Triage', station: 'Science' }])
  assert.match(askPrompt('anything with science', [], pic, 'Crew lead', { spoken: true }), /speech recognition/)
  assert.doesNotMatch(askPrompt('anything with science', [], pic, 'Crew lead'), /speech recognition/)
})

test('the big screen opens by voice', () => {
  assert.deepEqual(quickMatch('show the big screen', repos), { id: 'open', args: { screen: 'screen' } })
  assert.deepEqual(quickMatch('open the main screen', repos), { id: 'open', args: { screen: 'screen' } })
})

test('a name alone is a place to go', () => {
  assert.deepEqual(quickMatch('The deck.', repos), { id: 'open', args: { screen: 'deck' } })
  assert.deepEqual(quickMatch('peach', repos), { id: 'open', args: { screen: 'system', repo: 'jmoore6364/peach' } })
  assert.deepEqual(quickMatch('big screen', repos), { id: 'open', args: { screen: 'screen' } })
  assert.equal(quickMatch('the weather', repos), null)
  assert.equal(quickMatch('yes already', repos), null)
})

test('a Dependabot update aimed at production is brought to dev, read back first', async () => {
  assert.deepEqual(quickMatch('bring dojo 610 to dev', repos), { id: 'dependabot-bring', args: { repo: 'jmoore6364/dojo', numbers: [610], to: 'dev' } })
  const r = recorder()
  const asked = await hear('bring dojo 610 to dev', { ship, dispatch: r.dispatch, ask: noAgent })
  assert.match(asked.text, /Bring dojo #610, "Bump semver", to dev\? A pull request into dev is opened, and the original is closed/)
  assert.equal(r.calls.length, 0)
  const done = await hear('confirm', { ship, dispatch: r.dispatch, ask: noAgent })
  assert.deepEqual(r.calls, [['/api/dependabot', { repo: 'jmoore6364/dojo', action: 'bring', numbers: [610] }]])
  assert.match(done.text, /Bringing dojo #610 to dev/)
})

test('bringing fails with a sentence for the wrong branch, a pull request already on dev, or one not from Dependabot', async () => {
  const r = recorder()
  assert.match((await hear('bring dojo 610 to staging', { ship, dispatch: r.dispatch, ask: noAgent })).text, /dojo brings updates to dev, not staging/)
  assert.match((await hear('bring dojo 611 to dev', { ship, dispatch: r.dispatch, ask: noAgent })).text, /#611 is already aimed at dev/)
  assert.match((await hear('bring dojo 809 to dev', { ship, dispatch: r.dispatch, ask: noAgent })).text, /no open Dependabot pull request #809/)
  assert.match((await hear('bring peach 3 to dev', { ship, dispatch: r.dispatch, ask: noAgent })).text, /peach has no development branch/)
  assert.equal(r.calls.length, 0)
})

test("a Dependabot update aimed at dev merges like the panel's button; one aimed at production is brought instead", async () => {
  const r = recorder()
  assert.match((await hear('merge dojo 610', { ship, dispatch: r.dispatch, ask: noAgent })).text, /#610 is aimed at main, which only changes by promoting dev. Say "bring dojo 610 to dev" instead/)
  assert.equal(r.calls.length, 0)
  const asked = await hear('merge dojo 611', { ship, dispatch: r.dispatch, ask: noAgent })
  assert.match(asked.text, /Merge dojo #611, "Bump actions" from Dependabot into dev\? Its checks pass. Merging cannot be undone/)
  const waiting = { calls: [], dispatch: async (route, body) => (waiting.calls.push([route, body]), { how: 'waiting' }) }
  const done = await hear('confirm', { ship, dispatch: waiting.dispatch, ask: noAgent })
  assert.deepEqual(waiting.calls, [['/api/merge', { repo: 'jmoore6364/dojo', number: 611 }]])
  assert.match(done.text, /will merge once GitHub's requirements are met/)
})

test("a pull request's checks come through in a word", () => {
  assert.equal(checksOf([]), 'none')
  assert.equal(checksOf([{ conclusion: 'SUCCESS' }, { state: 'SUCCESS' }]), 'passing')
  assert.equal(checksOf([{ conclusion: 'SUCCESS' }, { status: 'IN_PROGRESS', conclusion: '' }]), 'running')
  assert.equal(checksOf([{ status: 'COMPLETED', conclusion: 'FAILURE' }, { status: 'QUEUED' }]), 'failing')
})

test('Holodeck sessions are started, opened and resumed by plain words', () => {
  const repos = [{ name: 'me/dojo' }, { name: 'me/coin-op' }]
  assert.deepEqual(quickMatch('Holodeck session on dojo about signup alerts.', repos), { id: 'holodeck-start', args: { repo: 'me/dojo', topic: 'signup alerts' } })
  assert.deepEqual(quickMatch('open the holodeck', repos), { id: 'open', args: { screen: 'holodeck' } })
  assert.deepEqual(quickMatch('Enter VR.', repos), { id: 'holodeck-vr', args: {} })
  assert.deepEqual(quickMatch('go into virtual reality', repos), { id: 'holodeck-vr', args: {} })
  assert.deepEqual(quickMatch('Leave V.R.', repos), { id: 'holodeck-vr', args: { leave: true } })
  assert.deepEqual(quickMatch('back to the flat screen', repos), { id: 'holodeck-vr', args: { leave: true } })
  assert.deepEqual(quickMatch('Open the last holodeck session on coin-op', repos), { id: 'holodeck-open', args: { repo: 'me/coin-op' } })
  assert.deepEqual(quickMatch('Resume the launcher session', repos), { id: 'holodeck-resume', args: { topic: 'launcher' } })
  assert.deepEqual(quickMatch('pick up the holodeck session on coin op', repos), { id: 'holodeck-resume', args: { repo: 'me/coin-op' } })
  assert.deepEqual(quickMatch('show the bridge', repos), { id: 'open', args: { screen: 'bridge' } })
})
