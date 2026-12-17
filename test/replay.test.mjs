import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

process.env.AGENT_PIPELINE_HOME = mkdtempSync(path.join(os.tmpdir(), 'replay-test-'))
const { scoreSide, verdict } = await import('../src/pipeline.mjs')

test('scores average cost, fix rounds and minutes, and count passes', () => {
  assert.deepEqual(scoreSide([{ passed: true, costUsd: 6, fixRounds: 1, minutes: 10 }, { passed: false, costUsd: 4, fixRounds: 0, minutes: 20 }, null]), {
    stories: 2, passed: 1, costUsd: 5, fixRounds: 0.5, minutes: 15
  })
})

test('better only when no worse on passes, cost and fix rounds', () => {
  const now = { stories: 30, passed: 24, costUsd: 6.1, fixRounds: 0.9 }
  const few = verdict({ stories: 1, passed: 1, costUsd: 1.82, fixRounds: 0 }, { stories: 1, passed: 1, costUsd: 0.03, fixRounds: 0 })
  assert.deepEqual([few.better, few.text], [false, 'Better or as good on all three. But 1 story is too few to judge by: replay at least 10.'])
  assert.equal(verdict(now, { stories: 30, passed: 27, costUsd: 5.4, fixRounds: 0.6 }).better, true)
  const worse = verdict(now, { stories: 30, passed: 27, costUsd: 7, fixRounds: 0.6 })
  assert.deepEqual([worse.better, worse.text], [false, 'Not better: it costs more.'])
  assert.match(verdict(now, { stories: 30, passed: 20, costUsd: 5, fixRounds: 1.2 }).text, /passes 4 fewer, needs more fix rounds/)
  assert.equal(verdict(now, { stories: 0, passed: 0, costUsd: 0, fixRounds: 0 }).better, false)
})
