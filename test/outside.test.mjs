// Auto-merge, notifications, and the Discord bot's pure parts.
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

const home = mkdtempSync(path.join(os.tmpdir(), 'ap-outside-'))
process.env.AGENT_PIPELINE_HOME = home
const { autoMergeTick, checksVerdict, eligible, mergeSoon, plannedMerge, ruleOf } = await import('../src/automerge.mjs')
const { cleanDiscord, digestTick, discordSettings, isQuiet, notify, setSender } = await import('../src/notify.mjs')
const { guessRepo } = await import('../src/look.mjs')
const { allowed, chunks, messageFor } = await import('../src/discord.mjs')
const { saveSettings } = await import('../src/core.mjs')

const story = { number: 4, title: 't', met: 3, criteria: 3 }
const change = (over = {}) => ({ number: 7, title: 'Fix badge', url: 'u', head: 'abc', pipeline: true, fromRunner: true, level: 'low', labels: [], stories: [story], left: [], ...over })

test('the rule reads from config, and nonsense is refused', () => {
  assert.equal(ruleOf({}), null)
  assert.deepEqual(ruleOf({ autoMerge: true }), { upTo: 'ordinary', method: 'squash', graceMinutes: 0, byRunner: true }, 'the older form stays with the runner')
  assert.deepEqual(ruleOf({ autoMerge: {} }), { upTo: 'low', method: 'squash', graceMinutes: 10 })
  assert.deepEqual(ruleOf({ autoMerge: { upTo: 'ordinary', graceMinutes: 0, method: 'rebase' } }), { upTo: 'ordinary', method: 'rebase', graceMinutes: 0 })
  assert.throws(() => ruleOf({ autoMerge: { upTo: 'all' } }), /upTo/)
})

test('only clean, reviewed changes within the rule are eligible', () => {
  const low = ruleOf({ autoMerge: { upTo: 'low' } })
  const ord = ruleOf({ autoMerge: { upTo: 'ordinary' } })
  assert.equal(eligible(change(), low).ok, true)
  assert.equal(eligible(change({ level: 'normal' }), low).ok, false)
  assert.equal(eligible(change({ level: 'normal' }), ord).ok, true)
  assert.match(eligible(change({ level: 'held', reasons: [{ why: 'Changes CI' }] }), ord).why, /Changes CI/)
  assert.match(eligible(change({ held: true }), low).why, /You held it/)
  assert.match(eligible(change({ stories: [{ ...story, met: 2 }] }), low).why, /#4/)
  assert.equal(eligible(change({ fromRunner: false }), low).ok, false)
  assert.equal(eligible(change({ level: 'unknown' }), ord).ok, false)
})

test('checks: all passed or none, failing, or still running', () => {
  assert.equal(checksVerdict([]).ok, true)
  assert.equal(checksVerdict([{ name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' }, { context: 'x', state: 'SUCCESS' }]).ok, true)
  assert.match(checksVerdict([{ name: 'ci', status: 'COMPLETED', conclusion: 'FAILURE' }]).why, /failing: ci/)
  assert.equal(checksVerdict([{ name: 'ci', status: 'IN_PROGRESS', conclusion: '' }]).waiting, true)
})

test('a merge is announced, waits out the grace period, then happens', async () => {
  const repo = { name: 'o/r', path: home }
  const sent = []
  const merged = []
  const hooks = { notify: (k, m) => sent.push([k, m]), merge: async (r, n) => (merged.push(n), 'merged') }
  const all = [{ repo, cfg: { autoMerge: { upTo: 'low', graceMinutes: 10 } }, changes: [change()] }]
  const ready = async () => ({ ok: true })
  const t0 = Date.UTC(2026, 11, 17, 12)
  let did = await autoMergeTick(all, hooks, t0, { ready })
  assert.equal(did[0].did, 'planned')
  assert.equal(sent[0][0], 'merge-warn')
  assert.deepEqual(sent[0][1].buttons.map((b) => b.label), ['Hold', 'Merge now'])
  did = await autoMergeTick(all, hooks, t0 + 5 * 60_000, { ready })
  assert.deepEqual(did, [], 'nothing during the grace period')
  did = await autoMergeTick(all, hooks, t0 + 11 * 60_000, { ready })
  assert.equal(did[0].did, 'merged')
  assert.deepEqual(merged, [7])
  assert.equal(plannedMerge('o/r', 7), null)
})

test('a new push restarts the grace period; a failing check calls it off; Merge now skips the wait', async () => {
  const repo = { name: 'o/s', path: home }
  const merged = []
  const hooks = { notify: () => {}, merge: async (r, n) => (merged.push(n), 'merged') }
  const t0 = Date.UTC(2026, 11, 17, 12)
  const run = (c, at, ok = true) => autoMergeTick([{ repo, cfg: { autoMerge: {} }, changes: [c] }], hooks, at, { ready: async () => (ok ? { ok } : { ok, why: 'Checks failing: ci.' }) })
  await run(change(), t0)
  await run(change({ head: 'def' }), t0 + 9 * 60_000)
  assert.equal(plannedMerge('o/s', 7).at, t0 + 19 * 60_000)
  const off = await run(change({ head: 'def' }), t0 + 10 * 60_000, false)
  assert.equal(off[0].did, 'called off')
  assert.equal(plannedMerge('o/s', 7), null)
  await run(change({ head: 'def' }), t0 + 11 * 60_000)
  mergeSoon('o/s', 7)
  await run(change({ head: 'def' }), t0 + 12 * 60_000)
  assert.deepEqual(merged, [7])
  assert.throws(() => mergeSoon('o/s', 7), /no merge planned/)
})

test('quiet hours, including ones that run past midnight', () => {
  const at = (h, m = 0) => new Date(2026, 11, 17, h, m)
  const q = { from: '22:00', until: '07:00' }
  assert.equal(isQuiet(q, at(23)), true)
  assert.equal(isQuiet(q, at(6, 59)), true)
  assert.equal(isQuiet(q, at(7)), false)
  assert.equal(isQuiet({ from: '12:00', until: '13:00' }, at(12, 30)), true)
  assert.equal(isQuiet({ from: '', until: '' }, at(3)), false)
  assert.equal(isQuiet({ from: '', until: '' }, at(15), at(16).getTime()), true, '/quiet')
})

test('settings from the UI are checked', () => {
  const d = cleanDiscord({ events: { held: 'off', bogus: 'send', merged: 'loud' }, maxPerDay: 5, quiet: { from: '23:00' } })
  assert.equal(d.events.held, 'off')
  assert.equal(d.events.merged, 'digest')
  assert.equal('bogus' in d.events, false)
  assert.equal(d.quiet.from, '23:00')
  assert.throws(() => cleanDiscord({ maxPerDay: 0 }), /between 1 and 200/)
  assert.throws(() => cleanDiscord({ quiet: { from: '25:00' } }), /times like/)
})

test('events are sent, kept for the digest, held back when quiet or capped, or dropped', async () => {
  const out = []
  setSender(async (m) => out.push(m))
  assert.equal(await notify('blocker', { title: 'x' }), 'off', 'nothing while Discord is off')
  saveSettings({ discord: { ...discordSettings(), enabled: true, maxPerDay: 2, quiet: { from: '22:00', until: '07:00' } } })
  const noon = new Date(2026, 11, 17, 12)
  assert.equal(await notify('blocker', { title: 'Base broken' }, noon), 'sent')
  assert.equal(await notify('merged', { title: 'Merged #7' }, noon), 'digest')
  assert.equal(await notify('proposal', { title: 'p' }, noon), 'off')
  assert.equal(await notify('finding', { title: 'f', direct: true }, noon), 'sent', 'a direct agent skips the digest')
  assert.equal(await notify('question', { title: 'q' }, noon), 'held', 'past the cap of 2')
  assert.equal(await notify('blocker', { title: 'b2' }, noon), 'sent', 'blockers ignore the cap')
  assert.equal(await notify('question', { title: 'late', key: 'k1' }, new Date(2026, 11, 18, 23)), 'held', 'quiet hours')
  assert.equal(await notify('question', { title: 'late', key: 'k1' }, new Date(2026, 11, 18, 23)), 'seen')
  assert.equal(out.length, 3)
  const n = await digestTick(new Date(2026, 11, 19, 7, 5))
  assert.equal(n, 3)
  assert.match(out.at(-1).text, /Merged #7/)
  assert.equal(await digestTick(new Date(2026, 11, 19, 7, 30)), 0, 'once a morning')
})

test('the repo is found in plain words, or asked for', () => {
  const names = ['me/activityplatform', 'me/Musicianist', 'me/dojo', 'me/peach']
  assert.deepEqual(guessRepo('look into why the musicianist notes save fails', names), ['me/Musicianist'])
  assert.deepEqual(guessRepo('activity platform login is slow', names), ['me/activityplatform'])
  assert.deepEqual(guessRepo('the dojo signup', names), ['me/dojo'])
  assert.deepEqual(guessRepo('peaches and dojo', names), ['me/dojo'], 'a short name must be a whole word')
  assert.deepEqual(guessRepo('why is the build slow', names), [])
})

test('the bot only answers its paired account, in its channel or threads', () => {
  const d = { userId: 'u1', channelId: 'c1' }
  assert.equal(allowed(d, 'u1', 'c1'), true)
  assert.equal(allowed(d, 'u1', 't9', 'c1'), true)
  assert.equal(allowed(d, 'u2', 'c1'), false)
  assert.equal(allowed(d, 'u1', 'c2'), false)
  assert.equal(allowed({ userId: '', channelId: '' }, '', ''), false, 'unpaired answers no one')
})

test('long text is split for Discord, and a message carries its buttons', () => {
  const parts = chunks(`${'a'.repeat(1500)}\n${'b'.repeat(1500)}`)
  assert.equal(parts.length, 2)
  assert.ok(parts.every((p) => p.length <= 1900))
  const m = messageFor({ kind: 'held', title: 'Held', text: 'why', repo: 'o/r', buttons: [{ id: 'held:y:o/r:7', label: 'Approve', style: 'ok' }] })
  assert.equal(m.components[0].components[0].style, 3)
  assert.equal(m.embeds[0].footer.text, 'o/r')
  assert.deepEqual(m.allowed_mentions, { parse: [] })
})

test('a reply after a try that never answered adds to the first request', async () => {
  const { prompt } = await import('../src/look.mjs')
  const repo = { name: 'me/dojo' }
  const look = { question: 'new signups are not reaching discord or email', rounds: [] }
  const retry = prompt(look, 'try again', repo, 'runs')
  assert.match(retry, /They ask: new signups are not reaching/)
  assert.match(retry, /They added: try again/)
  assert.match(prompt(look, look.question, repo, 'runs'), /They ask: new signups/)
  const answered = { ...look, rounds: [{ q: look.question, a: { title: 'Webhook URL unset', findings: 'x' } }] }
  const more = prompt(answered, 'and email?', repo, 'runs')
  assert.match(more, /first request was: new signups/)
  assert.match(more, /Webhook URL unset/)
  assert.match(more, /Now they say: and email\?/)
})

test('a try that ran out of budget is told to carry on, with anything you added', async () => {
  const { carryOn } = await import('../src/look.mjs')
  assert.match(carryOn('try again', 'signups fail'), /^You stopped at your budget before answering\. Carry on/)
  assert.match(carryOn('check the email sender too', 'signups fail'), /They added: check the email sender too/)
})

test('on a plan the dollars are API prices and only a runaway guard; billed, the cap is real', async () => {
  const { costText, lookCap, RUNAWAY_USD } = await import('../src/look.mjs')
  assert.deepEqual(lookCap({ useApiKey: false, discord: { lookCapUsd: 1 } }), { usd: RUNAWAY_USD, billed: false })
  assert.deepEqual(lookCap({ useApiKey: true, discord: { lookCapUsd: 2 } }), { usd: 2, billed: true })
  assert.equal(costText(0.97, false), '≈$0.97 at API prices')
  assert.equal(costText(0.97, true), '$0.97')
})
