// The batch scheduler: the order stories are built in, which may run at the same
// time, and what happens when one fails or the batch is halted. Agents and GitHub
// are stood in for by fakes passed to runStories.

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, beforeEach, test } from 'node:test'

const root = mkdtempSync(path.join(os.tmpdir(), 'schedule-test-'))
process.env.AGENT_PIPELINE_HOME = root // before core.mjs reads it
const { saveSettings } = await import('../src/core.mjs')
const { AlreadyDone, Blocked, Halt, applySplit, chain, outcomeFor, runStories } = await import('../src/pipeline.mjs')
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))

// The scheduler logs as it decides; keep the test output to the results.
const lines = []
const consoleLog = console.log
beforeEach(() => {
  lines.length = 0
  console.log = (line) => lines.push(String(line))
  saveSettings({ maxAgents: 3 })
})
after(() => {
  console.log = consoleLog
})

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const story = (number, extra = {}) => ({
  number,
  dependsOn: [],
  after: [],
  files: [],
  outcome: '',
  ctx: { issue: { number }, label: `#${number}` },
  ...extra
})

/**
 * Runs the stories through runStories with a fake for building one. `outcomes`
 * says how each ends (default merged); 'halted' also halts the batch, as `fail`
 * does for a Halt. Returns what happened, in order.
 */
async function schedule(stories, { outcomes = {}, delays = {} } = {}) {
  const events = []
  const blocked = {}
  const running = new Set()
  const overlaps = []
  let most = 0
  let halt = null
  const start = async (s) => {
    for (const other of running) {
      const both = s.files.filter((f) => other.files.includes(f))
      if (both.length) overlaps.push(`#${other.number} and #${s.number} both change ${both.join(', ')}`)
    }
    running.add(s)
    most = Math.max(most, running.size)
    events.push(`start ${s.number}`)
    await sleep(delays[s.number] ?? 5)
    running.delete(s)
    const outcome = outcomes[s.number] ?? 'merged'
    if (outcome === 'halted') halt ??= new Halt('Daily cap reached.')
    events.push(`${outcome} ${s.number}`)
    return outcome
  }
  const block = (ctx, error) => {
    events.push(`blocked ${ctx.issue.number}`)
    blocked[ctx.issue.number] = error.message
    return outcomeFor(error, ctx.issue.number)
  }
  await runStories({}, stories, { start, block, halted: () => halt })
  return { events, blocked, overlaps, most, halt }
}

const startOrder = (events) => events.filter((e) => e.startsWith('start')).map((e) => Number(e.split(' ')[1]))
const before = (events, a, b) => {
  const i = events.indexOf(a)
  const j = events.indexOf(b)
  assert.ok(i >= 0 && j >= 0 && i < j, `expected "${a}" before "${b}" in ${events.join(' | ')}`)
}

// ---------------------------------------------------------------- chain

test('chain: each story waits for the one before it, only as an order', () => {
  const stories = [story(3), story(5), story(9)]
  chain(stories)
  assert.deepEqual(stories.map((s) => s.after), [[], [3], [5]])
  assert.deepEqual(stories.map((s) => s.dependsOn), [[], [], []])
})

test('a chained batch builds one at a time, and a failure does not stop the next one', async () => {
  const stories = [story(1), story(2), story(3)]
  chain(stories)
  const { events, most } = await schedule(stories, { outcomes: { 2: 'blocked' } })
  assert.equal(most, 1)
  assert.deepEqual(events, ['start 1', 'merged 1', 'start 2', 'blocked 2', 'start 3', 'merged 3'])
  assert.deepEqual(stories.map((s) => s.outcome), ['merged', 'blocked', 'merged'])
})

// ---------------------------------------------------------------- applySplit

test('applySplit: stories that change the same file are ordered, others are left free', () => {
  const stories = [story(1), story(2), story(3), story(4)]
  applySplit(stories, {
    stories: [
      { number: 1, files: ['src/a.js'] },
      { number: 2, files: ['./SRC\\A.js', 'src/b.js'] }, // the same file, written another way
      { number: 3, files: ['src/c.js'] },
      { number: 4, files: ['src/b.js', 'src/a.js'] }
    ]
  })
  assert.deepEqual(stories[0].files, ['src/a.js'])
  assert.deepEqual(stories[1].files, ['src/a.js', 'src/b.js'])
  assert.deepEqual(stories.map((s) => s.after), [[], [1], [], [1, 2]])
})

test('applySplit: dependsOn keeps only other stories of the batch, and replaces any old order', () => {
  const stories = [story(1, { after: [7] }), story(2), story(3)]
  applySplit(stories, {
    stories: [
      { number: 1, dependsOn: [2, 2, 1, 99] },
      { number: 3, dependsOn: [1] }
    ]
  })
  assert.deepEqual(stories.map((s) => s.dependsOn), [[2], [], [1]])
  assert.deepEqual(stories.map((s) => s.after), [[], [], []])
  assert.deepEqual(stories[1].files, []) // not in the plan: no files, no order
})

test('applySplit: no extra order when one already waits for the other through dependsOn', () => {
  const stories = [story(1), story(2), story(3)]
  applySplit(stories, {
    stories: [
      { number: 1, files: ['x'], dependsOn: [3] },
      { number: 2, files: [] },
      { number: 3, files: ['x'] }
    ]
  })
  assert.deepEqual(stories.map((s) => s.after), [[], [], []]) // #1 already waits for #3; #3 must not wait for #1 as well
})

test('two stories that touch the same file never run at the same time', async () => {
  const stories = [story(1), story(2), story(3), story(4)]
  applySplit(stories, {
    stories: [
      { number: 1, files: ['shared.js'] },
      { number: 2, files: ['other.js'] },
      { number: 3, files: ['shared.js'] },
      { number: 4, files: ['more.js'] }
    ]
  })
  const { events, overlaps, most } = await schedule(stories, { delays: { 1: 20 } })
  assert.deepEqual(overlaps, [])
  assert.equal(most, 3)
  assert.deepEqual(startOrder(events).slice(0, 3), [1, 2, 4])
  before(events, 'merged 1', 'start 3')
})

test('random plans: no two stories that share a file overlap, and every story ends', async () => {
  let seed = 12345
  const rand = (n) => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31
    return seed % n
  }
  const fileNames = ['a', 'b', 'c', 'd', 'e']
  for (let round = 0; round < 150; round++) {
    saveSettings({ maxAgents: 1 + rand(4) })
    const count = 2 + rand(6)
    const numbers = []
    for (let n = 10; numbers.length < count; n += 1 + rand(3)) numbers.push(n)
    const stories = numbers.map((n) => story(n))
    const plan = {
      stories: numbers.map((number) => ({
        number,
        files: fileNames.filter(() => rand(3) === 0),
        dependsOn: rand(3) === 0 ? [numbers[rand(count)]] : [] // may point at itself or go in a circle
      }))
    }
    applySplit(stories, plan)
    const outcomes = Object.fromEntries(numbers.map((n) => [n, rand(4) === 0 ? 'blocked' : 'merged']))
    const delays = Object.fromEntries(numbers.map((n) => [n, rand(4)]))
    const { overlaps } = await schedule(stories, { outcomes, delays })
    const context = JSON.stringify(plan)
    assert.deepEqual(overlaps, [], context)
    for (const s of stories) assert.ok(['merged', 'blocked'].includes(s.outcome), `#${s.number} ended as "${s.outcome}" in ${context}`)
  }
})

// ---------------------------------------------------------------- dependsOn

test('a story that depends on another waits until it is merged', async () => {
  const stories = [story(1), story(2, { dependsOn: [1] }), story(3)]
  const { events } = await schedule(stories, { delays: { 1: 15 } })
  assert.deepEqual(startOrder(events).slice(0, 2), [1, 3])
  before(events, 'merged 1', 'start 2')
  assert.equal(stories[1].outcome, 'merged')
})

test('maxAgents limits how many stories run at once', async () => {
  saveSettings({ maxAgents: 2 })
  const stories = [1, 2, 3, 4, 5].map((n) => story(n))
  const { most } = await schedule(stories)
  assert.equal(most, 2)
  assert.ok(stories.every((s) => s.outcome === 'merged'))
})

test('a failed dependency blocks its dependents, and theirs, without building them', async () => {
  const stories = [story(1), story(2, { dependsOn: [1] }), story(3, { dependsOn: [2] }), story(4)]
  const { events, blocked } = await schedule(stories, { outcomes: { 1: 'blocked' } })
  assert.deepEqual(startOrder(events), [1, 4])
  assert.deepEqual(stories.map((s) => s.outcome), ['blocked', 'blocked', 'blocked', 'merged'])
  assert.match(blocked[2], /builds on #1, which did not finish/)
  assert.match(blocked[3], /builds on #2, which did not finish/)
})

test('a story that only comes after a failed one is still built', async () => {
  const stories = [story(1), story(2, { after: [1] })]
  const { events } = await schedule(stories, { outcomes: { 1: 'blocked' } })
  assert.deepEqual(events, ['start 1', 'blocked 1', 'start 2', 'merged 2'])
})

// ---------------------------------------------------------------- circles

test('stories that wait for each other: the first starts without waiting, the other after it', async () => {
  const stories = [story(1, { dependsOn: [2] }), story(2, { dependsOn: [1] })]
  const { events } = await schedule(stories)
  assert.deepEqual(events, ['start 1', 'merged 1', 'start 2', 'merged 2'])
  assert.ok(lines.some((l) => l.includes('#1 starts without waiting for #2: they wait for each other')), lines.join('\n'))
  assert.deepEqual(stories[0].dependsOn, [])
})

test('a circle of three through dependsOn and after is broken once and the rest follow in order', async () => {
  const stories = [story(1, { after: [3] }), story(2, { dependsOn: [1] }), story(3, { dependsOn: [2] })]
  const { events } = await schedule(stories)
  assert.deepEqual(startOrder(events), [1, 2, 3])
  assert.ok(stories.every((s) => s.outcome === 'merged'))
})

test('a circle is not broken while something is still running', async () => {
  const stories = [story(1, { dependsOn: [2] }), story(2, { dependsOn: [1] }), story(3)]
  const { events } = await schedule(stories, { delays: { 3: 15 } })
  // #3 runs first; only when it is done and nothing else can start is the circle broken.
  before(events, 'merged 3', 'start 1')
})

// The circle here is #2 <-> #3; #1 only depends on #2. Breaking the circle at #1, the
// first story waiting, starts #1 before #2 is merged, though #1 is not in the circle.
test('a story that only hangs off a circle still waits for its dependency', async () => {
  const stories = [story(1, { dependsOn: [2] }), story(2, { dependsOn: [3] }), story(3, { dependsOn: [2] })]
  const { events } = await schedule(stories)
  before(events, 'merged 2', 'start 1')
})

// ---------------------------------------------------------------- halting

test('outcomeFor: a Halt puts the story back, other errors block it, AlreadyDone marks it done', () => {
  assert.equal(outcomeFor(new Halt('cap'), 4), 'halted')
  assert.equal(outcomeFor(new Halt('usage limit', true), 4), 'halted')
  assert.equal(outcomeFor(new Blocked('needs a decision'), 4), 'blocked')
  assert.equal(outcomeFor(new Error('crash'), 4), 'blocked')
  assert.equal(outcomeFor(new AlreadyDone('already implemented'), 4), 'done')
  assert.equal(outcomeFor(new AlreadyDone('already implemented'), 0), 'blocked') // the batch's shared work is never "done"
})

test('a Halt during a batch: nothing new starts, running stories finish, and the rest go back as halted', async () => {
  saveSettings({ maxAgents: 2 })
  const stories = [story(1), story(2), story(3), story(4, { dependsOn: [1] }), story(5)]
  const { events, halt } = await schedule(stories, { outcomes: { 1: 'halted' }, delays: { 1: 2, 2: 20 } })
  assert.deepEqual(startOrder(events), [1, 2]) // #3 and #5 were free to start, but the halt came first
  assert.ok(!events.includes('blocked 4'), 'a story whose dependency was halted is not blocked')
  assert.equal(stories[1].outcome, 'merged') // the story already running finished
  assert.deepEqual(stories.slice(2).map((s) => s.outcome), ['', '', ''])

  // runBatch then puts every story without an outcome back with the batch's Halt.
  for (const s of stories) if (!s.outcome) s.outcome = outcomeFor(halt || new Halt('The batch stopped before this story started.'), s.number)
  assert.deepEqual(stories.map((s) => s.outcome), ['halted', 'merged', 'halted', 'halted', 'halted'])
})

test('a halt does not break a circle: the stories in it stay waiting for the next run', async () => {
  const stories = [story(1), story(2, { dependsOn: [3] }), story(3, { dependsOn: [2] })]
  const { events } = await schedule(stories, { outcomes: { 1: 'halted' } })
  assert.deepEqual(events, ['start 1', 'halted 1'])
  assert.deepEqual(stories.map((s) => s.outcome), ['halted', '', ''])
  assert.ok(!lines.some((l) => l.includes('starts without waiting')))
})

test('a dependency found already done counts as there to build on', async () => {
  const stories = [story(1), story(2, { dependsOn: [1] })]
  const { events } = await schedule(stories, { outcomes: { 1: 'done' } })
  assert.ok(!events.includes('blocked 2'), events.join(' | '))
  before(events, 'done 1', 'start 2')
})

test('a story that throws is blocked, and the batch still finishes', async () => {
  const stories = [story(1), story(2)]
  const events = []
  const start = async (s) => {
    events.push(`start ${s.number}`)
    if (s.number === 1) throw new Error('writing the summary failed')
    return 'merged'
  }
  const block = (ctx, error) => {
    events.push(`blocked ${ctx.issue.number}: ${error.message}`)
    return 'blocked'
  }
  await runStories({}, stories, { start, block, halted: () => null })
  assert.deepEqual(stories.map((s) => s.outcome), ['blocked', 'merged'])
  assert.ok(events.includes('blocked 1: writing the summary failed'))
})
