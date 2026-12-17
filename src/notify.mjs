// What reaches you outside the UI. Each kind of event is sent now, kept for the
// digest, or dropped, as settings.discord.events says; quiet hours and a daily
// cap apply to everything but blockers. The transport (the Discord bot) plugs
// in with setSender; without one, nothing is sent and nothing is lost from the UI.
import path from 'node:path'
import { HOME, readJson, settings, writeJson } from './core.mjs'

const STATE_FILE = path.join(HOME, 'discord', 'notify.json')

export const EVENT_KINDS = {
  blocker: { name: 'Blockers', hint: 'A base branch broken, a setup failing', mode: 'send' },
  question: { name: 'Questions for you', hint: 'An agent needs a decision', mode: 'send' },
  ask: { name: 'Crew asks waiting', hint: 'Approve or decline buttons', mode: 'send' },
  'merge-warn': { name: 'Auto-merge warnings', hint: 'At the start of the grace period, with Hold', mode: 'send' },
  merged: { name: 'Merged', hint: 'After an auto-merge', mode: 'digest' },
  review: { name: 'Pull request ready', hint: 'A story reached review and waits for you', mode: 'digest' },
  held: { name: 'Held for you', hint: 'The risk check held a change; Approve then Confirm', mode: 'send' },
  plan: { name: 'Plan usage lines', hint: 'Crossing the crew or batch pause line', mode: 'send' },
  brief: { name: 'Morning brief', hint: "The crew lead's summary", mode: 'send' },
  finding: { name: 'Findings', hint: 'Anything else agents note for you', mode: 'digest' },
  proposal: { name: 'New proposals', hint: 'From the scout and triage', mode: 'off' },
  spend: { name: 'Daily usage', hint: 'Spend and stories done', mode: 'digest' }
}
const MODES = ['send', 'digest', 'off']
// Replies you asked for are not news, so quiet hours and the cap leave them alone too.
const ALWAYS = ['blocker', 'look']

export const DISCORD_DEFAULTS = {
  enabled: false,
  messenger: 'crew-lead',
  digest: 'morning', // morning | hourly | both
  maxPerDay: 12,
  quiet: { from: '22:00', until: '07:00' },
  heldFromDiscord: true,
  lookCapUsd: 1,
  lookModel: 'claude-sonnet-5-5',
  events: Object.fromEntries(Object.entries(EVENT_KINDS).map(([k, v]) => [k, v.mode])),
  // Filled in by pairing, never typed.
  userId: '',
  channelId: '',
  guildId: ''
}

/** The Discord settings, defaults filled in. */
export function discordSettings(s = settings()) {
  const d = s.discord || {}
  return { ...DISCORD_DEFAULTS, ...d, quiet: { ...DISCORD_DEFAULTS.quiet, ...(d.quiet || {}) }, events: { ...DISCORD_DEFAULTS.events, ...(d.events || {}) } }
}

/** Checks a patch from the UI; returns the cleaned settings.discord. */
export function cleanDiscord(patch, current = discordSettings()) {
  const next = { ...current }
  if (patch.enabled !== undefined) next.enabled = Boolean(patch.enabled)
  if (patch.messenger !== undefined) next.messenger = String(patch.messenger).slice(0, 40)
  if (patch.digest !== undefined) {
    if (!['morning', 'hourly', 'both'].includes(patch.digest)) throw new Error('The digest is morning, hourly or both.')
    next.digest = patch.digest
  }
  if (patch.maxPerDay !== undefined) {
    const n = Math.round(Number(patch.maxPerDay))
    if (!(n >= 1 && n <= 200)) throw new Error('Messages a day must be between 1 and 200.')
    next.maxPerDay = n
  }
  if (patch.lookCapUsd !== undefined) {
    const n = Number(patch.lookCapUsd)
    if (!(n > 0 && n <= 20)) throw new Error('The cap per look-into must be between $0.01 and $20.')
    next.lookCapUsd = n
  }
  if (patch.lookModel !== undefined) {
    const m = String(patch.lookModel).trim()
    if (m && !/^[\w.:-]{2,80}$/.test(m)) throw new Error('That is not a model id.')
    next.lookModel = m
  }
  if (patch.heldFromDiscord !== undefined) next.heldFromDiscord = Boolean(patch.heldFromDiscord)
  if (patch.quiet) {
    const ok = (t) => t === '' || /^([01]\d|2[0-3]):[0-5]\d$/.test(t)
    if (!ok(patch.quiet.from ?? '') || !ok(patch.quiet.until ?? '')) throw new Error('Quiet hours are times like 22:00.')
    next.quiet = { from: patch.quiet.from ?? next.quiet.from, until: patch.quiet.until ?? next.quiet.until }
  }
  if (patch.events) {
    next.events = { ...next.events }
    for (const [k, v] of Object.entries(patch.events)) if (k in EVENT_KINDS && MODES.includes(v)) next.events[k] = v
  }
  return next
}

/** Is `at` inside quiet hours? Hours may run past midnight. Empty from or until: never quiet. */
export function isQuiet(quiet, at = new Date(), quietUntil = 0) {
  if (quietUntil > at.getTime()) return true
  if (!quiet?.from || !quiet?.until || quiet.from === quiet.until) return false
  const mins = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3))
  const now = at.getHours() * 60 + at.getMinutes()
  const from = mins(quiet.from)
  const until = mins(quiet.until)
  return from < until ? now >= from && now < until : now >= from || now < until
}

const dayOf = (at) => at.toLocaleDateString('en-CA')
const readState = () => readJson(STATE_FILE, { day: '', sent: 0, digest: [], held: [], seen: [], lastDigest: {} })
const saveState = (s) => writeJson(STATE_FILE, s)

let sender = null
/** The transport: an async function(message) that delivers one message. */
export function setSender(fn) {
  sender = fn
}

/**
 * Decides what happens to one event: 'sent', 'digest', 'held' (quiet or capped,
 * kept for the digest), 'off', or 'unsent' (no transport). Never throws.
 * `message`: { title, text, repo, url, from, buttons: [{ id, label, style }], thread }.
 */
export async function notify(kind, message, at = new Date()) {
  const d = discordSettings()
  if (!d.enabled) return 'off'
  // An agent set to message you directly skips the digest, though not quiet hours or the cap.
  const set = d.events[kind] || 'digest'
  const mode = message.direct && set === 'digest' ? 'send' : set
  if (mode === 'off') return 'off'
  const state = readState()
  if (state.day !== dayOf(at)) Object.assign(state, { day: dayOf(at), sent: 0 })
  // A key stops the same thing being announced twice (a held change seen on every look).
  if (message.key) {
    if (state.seen.includes(message.key)) return 'seen'
    state.seen = [...state.seen, message.key].slice(-500)
  }
  const item = { kind, at: at.toISOString(), title: message.title, text: message.text || '', repo: message.repo || '', url: message.url || '', from: message.from || '' }
  const always = ALWAYS.includes(kind)
  const hasButtons = Boolean(message.buttons?.length)
  if (mode === 'digest' && !hasButtons) {
    state.digest = [...state.digest, item].slice(-100)
    saveState(state)
    return 'digest'
  }
  if (!always && (isQuiet(d.quiet, at, d.quietUntil) || state.sent >= d.maxPerDay)) {
    // Kept, and sent with the next digest; buttons are dropped there, the UI still has them.
    state.digest = [...state.digest, { ...item, late: true }].slice(-100)
    saveState(state)
    return 'held'
  }
  if (!sender) {
    saveState(state)
    return 'unsent'
  }
  state.sent += 1
  saveState(state)
  try {
    await sender({ kind, ...message })
    return 'sent'
  } catch (error) {
    console.error(`Discord: ${error.message}`)
    return 'failed'
  }
}

/** Sends the digest when it is due: 7 am for morning, on the hour for hourly. Returns the number of items sent. */
export async function digestTick(at = new Date()) {
  const d = discordSettings()
  if (!d.enabled || !sender) return 0
  const state = readState()
  if (!state.digest.length) return 0
  const hourMark = `${dayOf(at)}T${at.getHours()}`
  const morning = (d.digest === 'morning' || d.digest === 'both') && at.getHours() === 7 && state.lastDigest.morning !== dayOf(at)
  const hourly = (d.digest === 'hourly' || d.digest === 'both') && state.lastDigest.hourly !== hourMark && !isQuiet(d.quiet, at, d.quietUntil)
  if (!morning && !hourly) return 0
  const items = state.digest
  state.digest = []
  if (morning) state.lastDigest.morning = dayOf(at)
  state.lastDigest.hourly = hourMark
  saveState(state)
  const lines = items.map((i) => `• ${i.repo ? `**${i.repo.split('/').pop()}** ` : ''}${i.title}${i.text ? ` — ${i.text.split('\n')[0].slice(0, 160)}` : ''}`)
  try {
    await sender({ kind: 'digest', title: morning ? 'Overnight' : 'This hour', text: lines.join('\n').slice(0, 3900) })
  } catch (error) {
    console.error(`Discord digest: ${error.message}`)
  }
  return items.length
}

/** For the UI: today's count and what waits for the digest. */
export function notifyState() {
  const s = readState()
  return { sentToday: s.day === dayOf(new Date()) ? s.sent : 0, waiting: s.digest.length }
}
