// Crew notes for the pipeline's agents: the permission, the marker on GitHub comments, and the chat prompt.
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

const home = mkdtempSync(path.join(os.tmpdir(), 'ap-crew-notes-'))
process.env.AGENT_PIPELINE_HOME = home
const { crewComment, crewCommentText, crewMark } = await import('../src/core.mjs')
const crew = await import('../src/crew.mjs')
const { ACTIONS, TEMPLATES, carryOut, chatOf, chatPrompt, cleanAgent, describeAction, formatAgent, levelFor, parseAgent, pending } = crew

const lead = (over = {}) => cleanAgent({ ...TEMPLATES['crew-lead'], id: 'crew-lead', trust: 'act', ...over })

test('leaving notes for pipeline agents is a permission of its own, never by default', () => {
  assert.equal(ACTIONS['story-note'], 'Leave notes for pipeline agents')
  const a = lead()
  assert.equal(a.perms['story-note'], 'never')
  assert.equal(levelFor(a, 'story-note'), 'never')
})

test('an agent allowed to leave notes keeps that through its file, and trust still caps it', () => {
  const a = lead({ perms: { ...lead().perms, 'story-note': 'allowed' } })
  const back = parseAgent(formatAgent(a), 'crew-lead')
  assert.equal(back.perms['story-note'], 'allowed')
  assert.match(formatAgent(a), /^allowed: \[story-note\]$/m)
  assert.equal(levelFor(back, 'story-note'), 'allowed')
  assert.equal(levelFor({ ...back, trust: 'suggest' }, 'story-note'), 'ask')
  assert.equal(levelFor({ ...back, trust: 'watch' }, 'story-note'), 'watch')
  // One that may not cannot get it done by asking one that may.
  assert.equal(levelFor(back, 'story-note', [lead()]), 'never')
})

test('a note that is not allowed is refused, and one at ask waits for you', async () => {
  const file = path.join(home, 'repos.json')
  writeFileSync(file, JSON.stringify([{ name: 'me/app', path: home }]))
  const refused = await carryOut(lead(), [{ type: 'story-note', repo: 'me/app', issue: 7, body: 'Use the fetchJson helper' }])
  assert.equal(refused[0].outcome, 'refused')
  const asking = lead({ perms: { ...lead().perms, 'story-note': 'ask' } })
  const waiting = await carryOut(asking, [{ type: 'story-note', repo: 'me/app', issue: 7, body: 'Use the fetchJson helper' }])
  assert.equal(waiting[0].outcome, 'waiting for you')
  assert.equal(pending().at(-1).text, 'Note for the agents on me/app #7: Use the fetchJson helper')
  assert.equal(describeAction({ type: 'story-note', repo: 'me/app', issue: 7, body: 'x' }), 'Note for the agents on me/app #7: x')
})

test('crew comments are marked, so the pipeline never reads them as the owner', () => {
  const note = `${crewMark('note', 'crew-lead')}\nThe tests need Docker running.\n\n_A note for the pipeline's agents from the Crew lead agent. They read it at their next stage._`
  assert.deepEqual(crewComment(note), { kind: 'note', agent: 'crew-lead' })
  assert.equal(crewCommentText(note), 'The tests need Docker running.')
  const comment = `${crewMark('comment', 'steward')}\nRunner restarted.\n\n_From the Steward agent._`
  assert.deepEqual(crewComment(comment), { kind: 'comment', agent: 'steward' })
  // Comments from before the marker are still the crew's, not the owner's.
  assert.deepEqual(crewComment('Queued it again.\n\n_From the Steward agent._'), { kind: 'comment', agent: 'Steward' })
  assert.equal(crewComment('Please use the new endpoint instead.'), null)
  // An agent id cannot close the comment early.
  assert.equal(crewMark('note', 'a --> b'), '<!-- agent-pipeline crew-note: a--b -->')
})

test('a chat starts empty, and its prompt carries the conversation and the new message', () => {
  assert.deepEqual(chatOf('crew-lead'), { messages: [], busy: null })
  const prompt = chatPrompt(lead(), [], [lead()], [
    { from: 'you', text: 'What is blocked?' },
    { from: 'agent', text: 'Nothing.', results: [{ outcome: 'posted', text: 'Note for you' }] },
    { from: 'you', text: 'Tell the agents on #7 to use fetchJson.' }
  ])
  assert.match(prompt, /# This is a chat/)
  assert.match(prompt, /Owner: What is blocked\?\n\nCrew lead: Nothing\.\n\(What became of your actions: posted: Note for you\)/)
  assert.match(prompt, /# The owner's new message\n\nTell the agents on #7 to use fetchJson\./)
  assert.match(prompt, /story-note \(Leave notes for pipeline agents\): never/)
})
