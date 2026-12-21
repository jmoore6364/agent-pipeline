// The crew: agent files, permissions and trust, the board, and who wakes when.
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

const home = mkdtempSync(path.join(os.tmpdir(), 'ap-crew-'))
process.env.AGENT_PIPELINE_HOME = home
const crew = await import('../src/crew.mjs')
const { TEMPLATES, board, carryOut, cleanAgent, dueAgent, eventsBetween, formatAgent, levelFor, listAgents, parseAgent, pending, postNote, saveAgent, seedCrew } = crew

const agent = (over = {}) => cleanAgent({ ...TEMPLATES.steward, id: 'steward', trust: 'act', ...over })

test('an agent file reads back as it was written', () => {
  const a = agent({ trust: 'suggest', enabled: false })
  const b = parseAgent(formatAgent(a), 'steward')
  assert.deepEqual(b, a)
  assert.match(formatAgent(a), /^---\nname: Steward\nmodel: claude-haiku-5-5\nwakes-on: \[runner-stopped, stale-labels, board, hourly\]/)
})

test('bad settings are cleaned, and nothing in the crew can merge', () => {
  const a = cleanAgent({ name: 'X', body: 'b', model: 'gpt-9', share: 900, trust: 'boss', wakesOn: ['hourly', 'whenever'], perms: { merge: 'allowed', label: 'sometimes' } })
  assert.equal(a.model, 'claude-haiku-5-5')
  assert.equal(a.share, 50)
  assert.equal(a.trust, 'watch')
  assert.deepEqual(a.wakesOn, ['hourly'])
  assert.equal(a.perms.merge, 'never')
  assert.equal(a.perms.label, 'never')
  assert.deepEqual(a.repos, ['*'])
  assert.throws(() => cleanAgent({ name: '', body: 'b' }), /name/)
  assert.throws(() => cleanAgent({ name: 'Y', body: '' }), /responsible/)
})

test('a new agent starts at watch, whatever was asked', () => {
  const a = saveAgent({ ...TEMPLATES.triage, trust: 'own' }, { isNew: true })
  assert.equal(a.trust, 'watch')
  assert.throws(() => saveAgent({ ...TEMPLATES.triage }, { isNew: true }), /already an agent called Triage/)
})

test('trust lowers what an agent may do on its own', () => {
  assert.equal(levelFor(agent(), 'label'), 'allowed')
  assert.equal(levelFor(agent({ trust: 'suggest' }), 'label'), 'ask')
  assert.equal(levelFor(agent({ trust: 'watch' }), 'label'), 'watch')
  assert.equal(levelFor(agent({ trust: 'watch' }), 'propose'), 'never', 'what it may never do stays refused at watch')
  assert.equal(levelFor(agent(), 'note'), 'allowed')
  assert.equal(levelFor(agent(), 'merge'), 'never')
  assert.equal(levelFor(agent({ perms: { config: 'allowed' } }), 'config'), 'ask', 'settings changes always wait for you')
})

test('an agent cannot get something done by asking one that may', () => {
  const asker = cleanAgent({ ...TEMPLATES.triage, id: 'triage', trust: 'act' }) // label: ask, runner: never
  assert.equal(levelFor(agent(), 'label', [asker]), 'ask')
  assert.equal(levelFor(agent(), 'runner', [asker]), 'never')
  assert.equal(levelFor(agent(), 'comment', [asker]), 'never')
})

test('notes: caps, repeats and threads', () => {
  const n = postNote({ from: 'steward', to: 'triage', kind: 'finding', repo: 'o/r', says: 'Flaky test', evidence: 'run 1, run 2' })
  assert.deepEqual(n.evidence, ['run 1', 'run 2'])
  assert.throws(() => postNote({ from: 'steward', to: 'triage', says: 'Flaky test' }), /already open/)
  postNote({ from: 'triage', to: 'steward', kind: 'question', says: 'Which runs?', re: n.id })
  postNote({ from: 'steward', to: 'triage', kind: 'answer', says: 'Runs 1 and 2', re: n.id })
  postNote({ from: 'triage', to: 'steward', says: 'Thanks', re: n.id })
  assert.throws(() => postNote({ from: 'steward', to: 'triage', says: 'More', re: n.id }), /closed/)
  assert.ok(board().filter((x) => x.id === n.id || x.thread === n.id).every((x) => x.status === 'closed'))
  for (let i = 0; i < crew.NOTES_PER_DAY; i++) {
    try {
      postNote({ from: 'chatty', says: `note ${i}` })
    } catch {}
  }
  assert.throws(() => postNote({ from: 'chatty', says: 'one more' }), /notes today/)
})

test('actions are posted, noted, queued for you or refused, by level', async () => {
  const watch = agent({ trust: 'watch', id: 'w' })
  const r1 = await carryOut(watch, [{ type: 'note', says: 'Runner stopped', to: 'you' }])
  assert.equal(r1[0].outcome, 'posted')
  // An action on a repo the pipeline does not know fails before any permission is used.
  const r2 = await carryOut(watch, [{ type: 'label', repo: 'nobody/here', issue: 1, add: ['agent:ready'] }])
  assert.equal(r2[0].outcome, 'failed')
  assert.match(r2[0].text, /not one of Steward's repos/)
  assert.equal(pending().length, 0)
})

test('notes posted while answering a chat are marked, so they are not read out twice', async () => {
  const lead = agent({ trust: 'watch', id: 'chatter' })
  await carryOut(lead, [{ type: 'note', says: 'Said in chat', to: 'crew-lead' }], [], {}, { inChat: true })
  await carryOut(lead, [{ type: 'note', says: 'Woke and found this', to: 'you' }])
  const mine = board().filter((n) => n.from === 'chatter')
  assert.equal(mine.find((n) => n.says === 'Said in chat').inChat, true)
  assert.equal(mine.find((n) => n.says === 'Woke and found this').inChat, undefined)
})

test('events come from what changed between two looks', () => {
  const before = { 'o/a': { runner: true, baseBroken: false, setupFailed: false, running: 1, proposals: 2 } }
  const now = { 'o/a': { runner: false, baseBroken: true, setupFailed: false, running: 1, proposals: 5 }, 'o/b': { runner: false, running: 0, proposals: 0 } }
  const ev = eventsBetween(before, now).map((e) => e.trigger)
  assert.deepEqual(ev, ['runner-stopped', 'base-broken', 'stale-labels', 'new-proposals', 'repo-added'])
  assert.deepEqual(eventsBetween(now, now), [], 'nothing new, nothing fires')
  assert.deepEqual(eventsBetween({}, now).map((e) => e.trigger), [], 'the first look sets the baseline')
})

test('who wakes: events first, each handled once, never twice in ten minutes', () => {
  const st = cleanAgent({ ...TEMPLATES.steward, id: 'steward', enabled: true })
  const bk = cleanAgent({ ...TEMPLATES['base-keeper'], id: 'base-keeper', enabled: true })
  const events = [{ id: 'e1', trigger: 'base-broken', why: 'the o/a runner stopped on a failing base branch' }]
  const now = Date.UTC(2026, 11, 17, 15, 30)
  let due = dueAgent([st, bk], { agents: {} }, events, now, [])
  assert.equal(due.agent.id, 'steward', 'nothing for the steward in that event, but it is due hourly')
  due = dueAgent([st, bk], { agents: { steward: { lastWake: now - 60_000 } } }, events, now, [])
  assert.equal(due.agent.id, 'base-keeper')
  assert.equal(due.event, 'e1')
  due = dueAgent([st, bk], { agents: { steward: { lastWake: now - 60_000 }, 'base-keeper': { handled: ['e1'] } } }, events, now, [])
  assert.equal(due, null)
  const off = cleanAgent({ ...TEMPLATES['base-keeper'], id: 'base-keeper', enabled: false })
  assert.equal(dueAgent([off], { agents: {} }, events, now, []), null, 'a switched-off agent never wakes')
  const note = [{ status: 'open', to: 'steward' }]
  assert.equal(dueAgent([st], { agents: { steward: { lastWake: now - 20 * 60_000 } } }, [], now, note).reason, 'a note was addressed to it')
})

test('the starting crew is written once, switched off and at watch', () => {
  crew.deleteAgent('triage')
  seedCrew()
  const all = listAgents()
  assert.ok(all.length >= 5)
  assert.ok(all.every((a) => a.trust === 'watch'))
  assert.ok(all.every((a) => a.enabled === false))
  seedCrew()
  assert.equal(listAgents().length, all.length, 'a second seed adds nothing')
})
