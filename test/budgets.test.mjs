// The spend caps: the daily ledger, what stops a new story, what an agent stage
// has room for, and how a subscription differs from a billed API key.
// No agent, GitHub or network: the caps are checked before any of those.

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, beforeEach, test } from 'node:test'

const root = mkdtempSync(path.join(os.tmpdir(), 'budgets-test-'))
process.env.AGENT_PIPELINE_HOME = root // before core.mjs reads it
const { DEFAULT_SETTINGS, MIN_STAGE_BUDGET, agentEnv, dailyStop, record, saveSettings, settings, spentToday, takeSlot, today } = await import('../src/core.mjs')
const { Blocked, Halt, agent, batchSize, room } = await import('../src/pipeline.mjs')
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))

beforeEach(() => {
  for (const name of ['settings.json', 'ledger.json', 'slots']) rmSync(path.join(root, name), { recursive: true, force: true })
})

const apiKey = (patch = {}) => saveSettings({ useApiKey: true, ...patch })
const work = (...costs) => ({ prefix: '', label: '#1', stages: costs.map((costUsd, i) => ({ stage: `s${i}`, costUsd })) })

// ---------------------------------------------------------------- ledger

test('the ledger adds up cost and stories for today, and starts at nothing', () => {
  assert.deepEqual(spentToday(), { costUsd: 0, stories: 0 })
  record(1.23456)
  record(2, 1)
  record(0, 1)
  assert.deepEqual(spentToday(), { costUsd: 3.2346, stories: 2 })
  assert.match(today(), /^\d{4}-\d{2}-\d{2}$/)
})

test('settings reject a cap that is negative or not a number, and agents below one', () => {
  assert.throws(() => saveSettings({ dailyBudgetUsd: -1 }), /dailyBudgetUsd must be a number/)
  assert.throws(() => saveSettings({ storyBudgetUsd: 'lots' }), /storyBudgetUsd must be a number/)
  assert.throws(() => saveSettings({ maxAgents: 0 }), /maxAgents must be a whole number/)
  assert.throws(() => saveSettings({ maxAgents: 1.5 }), /maxAgents must be a whole number/)
  assert.equal(saveSettings({ dailyBudgetUsd: '20' }).dailyBudgetUsd, 20)
  assert.equal(settings().dailyBudgetUsd, 20)
})

// ---------------------------------------------------------------- daily stop

test('on a subscription the daily caps never stop a story', () => {
  assert.equal(settings().useApiKey, false)
  record(DEFAULT_SETTINGS.dailyBudgetUsd * 10, DEFAULT_SETTINGS.maxStoriesPerDay * 10)
  assert.equal(dailyStop(), '')
})

test('with an API key the daily cost cap stops new stories, with a dollar of headroom', () => {
  apiKey({ dailyBudgetUsd: 50, maxStoriesPerDay: 100 })
  record(48.99)
  assert.equal(dailyStop(), '')
  record(0.01) // 49: less than MIN_STAGE_BUDGET left, not worth starting a stage
  assert.equal(MIN_STAGE_BUDGET, 1)
  assert.equal(dailyStop(), 'Daily cap reached: $49.00 of $50 used today.')
})

test('with an API key the daily story limit stops new stories', () => {
  apiKey({ dailyBudgetUsd: 1000, maxStoriesPerDay: 2 })
  record(0, 1)
  assert.equal(dailyStop(), '')
  record(0, 1)
  assert.equal(dailyStop(), 'Daily story limit reached: 2 of 2 stories started today.')
})

test('the cost cap is reported before the story limit when both are reached', () => {
  apiKey({ dailyBudgetUsd: 10, maxStoriesPerDay: 1 })
  record(20, 5)
  assert.match(dailyStop(), /^Daily cap reached/)
})

// ---------------------------------------------------------------- batch size

test('a batch takes up to 10 stories on a subscription, whatever the daily limit', () => {
  saveSettings({ maxStoriesPerDay: 2 })
  record(0, 50)
  assert.equal(batchSize(), 10)
})

test('with an API key a batch takes only the stories left for today, at least one and at most 10', () => {
  apiKey({ maxStoriesPerDay: 5 })
  assert.equal(batchSize(), 5)
  record(0, 3)
  assert.equal(batchSize(), 2)
  record(0, 5) // over the limit: dailyStop is what stops it; the size never drops below one
  assert.equal(batchSize(), 1)
  saveSettings({ maxStoriesPerDay: 500 })
  assert.equal(batchSize(), 10)
})

// ---------------------------------------------------------------- room for a stage

test('room: what is left for the stage, the story and the day', () => {
  apiKey({ stageBudgetUsd: 15, storyBudgetUsd: 50, dailyBudgetUsd: 50 })
  record(30)
  const r = room(work(5, 8.5), 4)
  assert.equal(r.spent, 13.5)
  assert.equal(r.stageLeft, 11) // 15 less what a cut-off run of this stage already used
  assert.equal(r.storyLeft, 36.5)
  assert.equal(r.dayLeft, 20)
})

test('room: on a subscription there is no daily cap, but the stage and story caps still hold', () => {
  saveSettings({ stageBudgetUsd: 15, storyBudgetUsd: 20 })
  record(10_000)
  const r = room(work(19.5))
  assert.equal(r.dayLeft, Infinity)
  assert.equal(r.stageLeft, 15)
  assert.equal(r.storyLeft, 0.5)
})

test('with an API key an agent stage halts the runner at the daily cap, before it takes an agent slot', async () => {
  apiKey({ dailyBudgetUsd: 50 })
  record(49.5)
  await assert.rejects(agent(work(), 'plan', 'prompt', {}), (error) => {
    assert.ok(error instanceof Halt, 'a Halt stops the runner; it does not block the story')
    assert.equal(error.message, 'Daily cap of $50 reached before the plan stage.')
    return true
  })
  const slots = path.join(root, 'slots')
  assert.equal(existsSync(slots) ? readdirSync(slots).length : 0, 0)
})

test('a skill run whose own cap is used up is blocked, not halted, before it starts', async () => {
  const ctx = { ...work(4.6), capUsd: 5 }
  await assert.rejects(agent(ctx, 'run', 'prompt', {}), (error) => {
    assert.ok(error instanceof Blocked)
    assert.ok(!(error instanceof Halt))
    assert.equal(error.message, "The skill's 5 cap is used up.")
    return true
  })
})

// ---------------------------------------------------------------- subscription vs API key

test('on a subscription the API key is taken out of the agents\' environment; with useApiKey it stays', () => {
  const saved = { key: process.env.ANTHROPIC_API_KEY, token: process.env.ANTHROPIC_AUTH_TOKEN }
  process.env.ANTHROPIC_API_KEY = 'sk-test'
  process.env.ANTHROPIC_AUTH_TOKEN = 'tok-test'
  try {
    const sub = agentEnv()
    assert.equal(sub.ANTHROPIC_API_KEY, undefined)
    assert.equal(sub.ANTHROPIC_AUTH_TOKEN, undefined)
    apiKey()
    const billed = agentEnv()
    assert.equal(billed.ANTHROPIC_API_KEY, 'sk-test')
    assert.equal(billed.ANTHROPIC_AUTH_TOKEN, 'tok-test')
  } finally {
    for (const [name, value] of [['ANTHROPIC_API_KEY', saved.key], ['ANTHROPIC_AUTH_TOKEN', saved.token]]) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})

// ---------------------------------------------------------------- agent slots

test('no more agents run at once than maxAgents, and a slot given back can be taken again', () => {
  saveSettings({ maxAgents: 2 })
  const a = takeSlot()
  const b = takeSlot()
  assert.ok(a && b)
  assert.equal(takeSlot(), null)
  a()
  const c = takeSlot()
  assert.ok(c)
  assert.equal(takeSlot(), null)
  b()
  c()
})
