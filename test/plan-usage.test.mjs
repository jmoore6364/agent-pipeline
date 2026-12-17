// The plan-usage gauge: readings from the status line, the estimate between them, and the pause.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

const home = mkdtempSync(path.join(os.tmpdir(), 'ap-plan-'))
process.env.AGENT_PIPELINE_HOME = home
const { parseResetTime, perUsd, planStop, planUsage, toReading } = await import('../src/plan-usage.mjs')

const H = 3600_000
const now = Date.UTC(2026, 11, 17, 18, 0)

test('a status line rate_limits object becomes a reading', () => {
  const r = toReading({ five_hour: { used_percentage: 42.5, resets_at: 1797540000 }, seven_day: { used_percentage: 12 } }, 5)
  assert.deepEqual(r, { at: 5, five: { pct: 42.5, resetsAt: 1797540000000 }, week: { pct: 12, resetsAt: null } })
  assert.equal(toReading(undefined), null)
  assert.equal(toReading({}), null)
})

test('the estimate adds agent spend since the last reading at the learned rate', () => {
  const reset = now + 3 * H
  const readings = [
    { at: now - 2 * H, five: { pct: 10, resetsAt: reset } },
    { at: now - H, five: { pct: 30, resetsAt: reset } } // 20 points for $10 of agents
  ]
  const spend = [{ at: now - 1.5 * H, usd: 10 }, { at: now - 10 * 60_000, usd: 5 }]
  assert.deepEqual(perUsd(readings, spend), { five: 2, week: null })
  const u = planUsage(now, { readings, spend, latest: readings[1] })
  assert.equal(u.five.measured, 30)
  assert.equal(u.five.estimate, 40) // 30 + $5 × 2
  assert.equal(u.five.resetsAt, reset)
  assert.ok(u.five.pauseBy > now && u.five.pauseBy < reset, 'at this pace it reaches 85% before the reset')
  assert.equal(u.week, null)
})

test('without a learned rate the gauge shows only what was measured', () => {
  const latest = { at: now - H, five: { pct: 50, resetsAt: now + H } }
  const u = planUsage(now, { readings: [latest], spend: [{ at: now - 60_000, usd: 30 }], latest })
  assert.equal(u.five.estimate, 50)
  assert.equal(u.five.pauseBy, null)
})

test('after a reset the window starts again from the spend since it', () => {
  const latest = { at: now - 4 * H, five: { pct: 90, resetsAt: now - H } }
  const readings = [{ at: now - 6 * H, five: { pct: 70, resetsAt: now - H } }, latest]
  const spend = [{ at: now - 5 * H, usd: 10 }, { at: now - 30 * 60_000, usd: 4 }]
  const u = planUsage(now, { readings, spend, latest })
  assert.equal(u.five.reset, true)
  assert.equal(u.five.measured, null)
  assert.equal(u.five.estimate, 8) // $4 since the reset × 2
})

test('new work pauses at the line, and the week wins over the 5-hour window', () => {
  const usage = { five: { estimate: 90, resetsAt: now + H }, week: { estimate: 88, resetsAt: now + 50 * H } }
  const stop = planStop(now, 85, usage)
  assert.equal(stop.window, 'week')
  assert.equal(stop.until, now + 50 * H)
  assert.match(stop.why, /About 88% of the plan's weekly limit/)
  assert.equal(planStop(now, 85, { five: { estimate: 60 }, week: { estimate: 20 } }), null)
  assert.equal(planStop(now, 0, usage), null, '0 turns it off')
})

test('the reset time is read from the limit message', () => {
  const at = new Date(2026, 11, 17, 14, 0) // Thursday 2pm local
  assert.equal(new Date(parseResetTime("You've hit your session limit · resets 3:45pm", at)).getHours(), 15)
  assert.equal(new Date(parseResetTime('resets 3:45pm', at)).getMinutes(), 45)
  const tomorrow = new Date(parseResetTime('resets 9am', at))
  assert.equal(tomorrow.getDate(), 18, 'a time already past today is tomorrow')
  const mon = new Date(parseResetTime("You've hit your weekly limit · resets Mon 12:00am", at))
  assert.equal(mon.getDay(), 1)
  assert.equal(mon.getHours(), 0)
  assert.equal(parseResetTime('no time here', at), null)
})

test('the status line script saves the reading and prints it', () => {
  const out = execFileSync(process.execPath, ['bin/statusline.mjs'], {
    input: JSON.stringify({ model: { display_name: 'Opus' }, rate_limits: { five_hour: { used_percentage: 61.6, resets_at: 1797540000 }, seven_day: { used_percentage: 38 } } }),
    env: { ...process.env, AGENT_PIPELINE_HOME: home }
  }).toString()
  assert.equal(out, 'Opus · 5h 62% · week 38%')
  const saved = JSON.parse(readFileSync(path.join(home, 'plan-usage.json'), 'utf8'))
  assert.equal(saved.five.pct, 61.6)
  // Junk in, a line out, nothing thrown.
  assert.equal(execFileSync(process.execPath, ['bin/statusline.mjs'], { input: 'not json', env: { ...process.env, AGENT_PIPELINE_HOME: home } }).toString(), '')
  writeFileSync(path.join(home, 'x'), '')
})
