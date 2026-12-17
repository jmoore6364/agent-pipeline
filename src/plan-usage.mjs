// How much of the Claude plan's usage limits is used: the 5-hour window and the week.
//
// Headless runs do not report it; interactive Claude Code passes it to the status
// line. bin/statusline.mjs saves each reading here. Between readings the pipeline
// estimates from what its own agents spend, using how far past readings moved per
// dollar of agent spend. Interactive use makes that ratio higher than the agents'
// share alone, so the estimate errs on the side of pausing early.
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { HOME, readJson, settings, writeJson } from './core.mjs'

export const READING_FILE = path.join(HOME, 'plan-usage.json')
export const READINGS_FILE = path.join(HOME, 'plan-usage.jsonl')
export const SPEND_FILE = path.join(HOME, 'spend.jsonl')
const WINDOWS = ['five', 'week']
const KEEP = 400 // lines kept in each history file

function lines(file) {
  try {
    return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  } catch {
    return []
  }
}

function append(file, entry) {
  try {
    mkdirSync(path.dirname(file), { recursive: true })
    appendFileSync(file, JSON.stringify(entry) + '\n')
    const all = readFileSync(file, 'utf8').split('\n').filter(Boolean)
    if (all.length > KEEP * 1.5) writeFileSync(file, all.slice(-KEEP).join('\n') + '\n')
  } catch {
    // usage tracking never stops the work it measures
  }
}

/** Every agent spend, with when it happened, so the estimate knows what came after a reading. */
export function noteSpend(usd, at = Date.now()) {
  if (usd > 0) append(SPEND_FILE, { at, usd: Number(usd.toFixed(4)) })
}

/**
 * Turns the status line's rate_limits into a reading, or null when there is none.
 * resets_at is in seconds; a window whose reset has passed is left out by Claude Code.
 */
export function toReading(rateLimits, at = Date.now()) {
  if (!rateLimits || typeof rateLimits !== 'object') return null
  const win = (w) =>
    w && Number.isFinite(Number(w.used_percentage))
      ? { pct: Math.max(0, Math.min(100, Number(w.used_percentage))), resetsAt: Number(w.resets_at) * 1000 || null }
      : null
  const five = win(rateLimits.five_hour)
  const week = win(rateLimits.seven_day)
  return five || week ? { at, five, week } : null
}

/** Saves a reading as the latest, and in the history when it moved. */
export function saveReading(reading) {
  if (!reading) return
  const last = readJson(READING_FILE, null)
  writeJson(READING_FILE, reading)
  const moved = !last || WINDOWS.some((w) => last[w]?.pct !== reading[w]?.pct || last[w]?.resetsAt !== reading[w]?.resetsAt)
  if (moved) append(READINGS_FILE, reading)
}

const median = (xs) => {
  if (!xs.length) return null
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.floor(s.length / 2)]
}

const spentBetween = (spend, from, to) => spend.filter((e) => e.at > from && e.at <= to).reduce((sum, e) => sum + e.usd, 0)

/**
 * Percentage points per dollar of agent spend, per window, learned from pairs of
 * readings in the same window during which agents spent at least a dollar.
 */
export function perUsd(readings, spend) {
  const out = {}
  for (const w of WINDOWS) {
    const ratios = []
    for (let i = 1; i < readings.length; i++) {
      const a = readings[i - 1][w]
      const b = readings[i][w]
      if (!a || !b || a.resetsAt !== b.resetsAt || b.pct <= a.pct) continue
      const usd = spentBetween(spend, readings[i - 1].at, readings[i].at)
      if (usd >= 1) ratios.push((b.pct - a.pct) / usd)
    }
    out[w] = median(ratios.slice(-20))
  }
  return out
}

/**
 * The gauge: per window the last measured percentage, the estimate now, when it
 * resets and, at the last half hour's pace, when it reaches the pause point.
 */
export function planUsage(now = Date.now(), { readings = lines(READINGS_FILE), spend = lines(SPEND_FILE), latest = readJson(READING_FILE, null) } = {}) {
  const rate = perUsd(readings, spend)
  const pauseAt = settings().planPauseAt
  const recentUsd = spentBetween(spend, now - 30 * 60 * 1000, now)
  const out = { measuredAt: latest?.at || null, pauseAt, perUsd: rate }
  for (const w of WINDOWS) {
    const m = latest?.[w]
    if (!m) {
      out[w] = null
      continue
    }
    const reset = m.resetsAt && m.resetsAt <= now
    // After a reset the window starts again from what agents have spent since.
    const base = reset ? 0 : m.pct
    const since = spentBetween(spend, reset ? m.resetsAt : latest.at, now)
    const estimate = rate[w] == null ? base : Math.min(100, base + since * rate[w])
    let pauseBy = null
    if (rate[w] != null && recentUsd > 0 && estimate < pauseAt) {
      const perMs = (recentUsd * rate[w]) / (30 * 60 * 1000)
      const at = now + (pauseAt - estimate) / perMs
      if (!m.resetsAt || reset || at < m.resetsAt) pauseBy = Math.round(at)
    }
    out[w] = {
      measured: reset ? null : m.pct,
      estimate: Math.round(estimate * 10) / 10,
      resetsAt: reset ? null : m.resetsAt,
      reset,
      spentSinceUsd: Math.round(since * 100) / 100,
      pauseBy
    }
  }
  return out
}

/**
 * Why new work should wait for the plan, and until when, or null. Only on a
 * subscription; an API key has its own caps. `at` lowers the bar, for crew agents.
 */
export function planStop(now = Date.now(), at = settings().planPauseAt, usage = planUsage(now)) {
  if (settings().useApiKey || !at) return null
  const over = WINDOWS.map((w) => [w, usage[w]]).filter(([, u]) => u && u.estimate >= at)
  if (!over.length) return null
  // The week matters more: its reset is the later one.
  const [w, u] = over.sort((a, b) => (b[1].resetsAt || 0) - (a[1].resetsAt || 0))[0]
  const name = w === 'five' ? '5-hour window' : 'weekly limit'
  return {
    window: w,
    until: u.resetsAt,
    why: `About ${Math.round(u.estimate)}% of the plan's ${name} is used (pause at ${at}%).${u.resetsAt ? ` It resets ${new Date(u.resetsAt).toLocaleString()}.` : ''}`
  }
}

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']

/**
 * The reset time in a limit message such as "resets 3:45pm" or
 * "resets Mon 12:00am", as a time after `now`, or null.
 */
export function parseResetTime(text, now = new Date()) {
  const m = /resets\s+(?:(sun|mon|tue|wed|thu|fri|sat)[a-z]*\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i.exec(String(text))
  if (!m) return null
  let hour = Number(m[2]) % 12
  if (m[4].toLowerCase() === 'pm') hour += 12
  const at = new Date(now)
  at.setHours(hour, Number(m[3] || 0), 0, 0)
  if (m[1]) {
    const ahead = (DAYS.indexOf(m[1].toLowerCase()) - at.getDay() + 7) % 7
    at.setDate(at.getDate() + ahead)
  }
  if (at <= now) at.setDate(at.getDate() + (m[1] ? 7 : 1))
  return at.getTime()
}

// ---------------------------------------------------------------- the status line tap

const CLAUDE_SETTINGS = path.join(os.homedir(), '.claude', 'settings.json')
export const TAP_FILE = path.join(HOME, 'statusline.mjs')
const TAP_SOURCE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'statusline.mjs')
const tapCommand = () => `node "${TAP_FILE.replace(/\\/g, '/')}"`

/** Whether Claude Code's status line is ours, someone else's, or not set. */
export function tapState() {
  const line = readJson(CLAUDE_SETTINGS, {}).statusLine
  if (!line) return 'off'
  return String(line.command || '').includes('statusline.mjs') && String(line.command).includes('.agent-pipeline') ? 'on' : 'other'
}

/**
 * Copies the tap where it does not depend on a checkout, and points Claude Code's
 * status line at it. Another status line is left alone unless `replace`.
 */
export function installTap({ replace = false } = {}) {
  const state = tapState()
  if (state === 'other' && !replace) {
    throw new Error('Claude Code already has a status line of its own. Pass replace to swap it for the plan-usage one.')
  }
  mkdirSync(HOME, { recursive: true })
  copyFileSync(TAP_SOURCE, TAP_FILE)
  const all = readJson(CLAUDE_SETTINGS, {})
  all.statusLine = { type: 'command', command: tapCommand(), padding: 0 }
  writeJson(CLAUDE_SETTINGS, all)
  return tapState()
}

export function removeTap() {
  if (tapState() !== 'on') return tapState()
  const all = readJson(CLAUDE_SETTINGS, {})
  delete all.statusLine
  writeJson(CLAUDE_SETTINGS, all)
  return tapState()
}

export const tapInstalled = () => tapState() === 'on' && existsSync(TAP_FILE)
