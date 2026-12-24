// The Holodeck: a design session with a panel of specialists.
//
// You pick a system (repo) and a topic, and the panel talks it through with you:
// an architect, a systems engineer, a senior engineer, a designer and a product
// lead, each working under one of the crew's department heads. A board in the
// middle shows the design as HTML diagrams the panel draws. A drawing goes on the
// board only when you say yes, and every version is kept.
//
// Each turn, a quick step picks who should answer (one to three of them, not all
// five); they answer in turn, each hearing the ones before. Those who may read the
// code do, read-only. Wrapping up writes a design note on this computer, hands each
// head the decisions that are theirs, and adds the stories agreed as proposals,
// which reach GitHub only when you approve them.
//
// You choose who is in the room for a session (everyone on the panel, unless you
// pick fewer) and who of them chairs it (the product lead, unless you pick another).
// The chair opens, drafts the stories onto the board when asked, and wraps up. The
// crew stay at their stations: the computer says only what the room itself says.
//
// One session is open at a time. It lives in memory and is saved on every change.

import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { HOME, agentEnv, readJson, record, repos, runAsync, takeSlot, writeJson } from './core.mjs'
import { MODELS, board as crewBoard, getAgent, postNote, slug } from './crew.mjs'
import { addProposals, attachDesign, proposals } from './knowledge.mjs'
import { stripWake } from './command.mjs'
import { closest, flat } from './hearing.mjs'
import { shelfByWords, shelfFor, shelfItem } from './shelf.mjs'

export const HOLO_DIR = path.join(HOME, 'holodeck')
const PANEL_FILE = path.join(HOLO_DIR, 'panel.json')
const SESSION_FILE = path.join(HOLO_DIR, 'session.json')
const ARCHIVE_DIR = path.join(HOLO_DIR, 'sessions')
export const NOTES_DIR = path.join(HOLO_DIR, 'notes')

/** The department heads a specialist can work under: the crew's stations. */
export const HEADS = { 'setup-doctor': 'Systems', 'base-keeper': 'Engineering', steward: 'Operations', triage: 'Science', 'crew-lead': 'First officer' }

export const PANEL_SEED = [
  {
    id: 'architect',
    name: 'Architect',
    call: 'Iris',
    head: 'setup-doctor',
    reads: true,
    role: 'You are the architect. You own the shape of the system: its parts, their boundaries, how data and requests move between them, and the trade-offs behind each choice. You draw most of the boards. Push for the simplest design that will hold up, and name what it costs.'
  },
  {
    id: 'systems-engineer',
    name: 'Systems engineer',
    call: 'Max',
    head: 'setup-doctor',
    reads: true,
    role: 'You are the systems engineer. You think about where it runs: environments, deployment, configuration and secrets, queues and jobs, failure and recovery, monitoring, limits and cost. Ask what happens when a part is slow or down.'
  },
  {
    id: 'senior-engineer',
    name: 'Senior engineer',
    call: 'Theo',
    head: 'base-keeper',
    reads: true,
    role: 'You are the senior engineer. You know the code as it is today. Ground the discussion in the real files, name what would have to change, the size of the work and its risks: migrations, tests, edge cases. Say when an idea fights the existing code.'
  },
  {
    id: 'designer',
    name: 'Designer',
    call: 'Juno',
    head: 'triage',
    reads: true,
    role: "You are the designer. You speak for the people using it: what they see, what they do step by step, what confuses them, empty and error states, accessibility. Turn talk of systems back into the user's experience."
  },
  {
    id: 'product-lead',
    name: 'Product lead',
    call: 'Ruth',
    head: 'steward',
    reads: false,
    role: 'You are the product lead. You keep the session on what matters: the problem, who has it, what done looks like, what is in and out of scope, and the order to build it in. Cut scope when it grows, and turn agreements into stories.'
  }
]

const newId = () => randomBytes(5).toString('hex')
const now = () => new Date().toISOString()
const short = (name) => String(name || '').split('/').pop()

// ---------------------------------------------------------------- the panel

/** Fills in and checks a specialist; throws with a sentence a person can act on. */
export function cleanMember(m) {
  const name = String(m.name || '').trim().slice(0, 40)
  if (!name) throw new Error('Give the specialist a name.')
  const id = m.id || slug(name)
  if (!id) throw new Error('The name needs at least one letter or digit.')
  if (id in HEADS) throw new Error(`${name} would share an id with a crew member: pick another name.`)
  const role = String(m.role || '').trim()
  if (!role) throw new Error('Say what the specialist brings to a design session.')
  // The first name they answer to ("Iris, what about the database?"); the seed's when none was given.
  const call = String(m.call ?? PANEL_SEED.find((x) => x.id === id)?.call ?? '').trim().replace(/[^\p{L}' -]/gu, '').slice(0, 20)
  if (/^(computer|captain|chair|you)$/i.test(call)) throw new Error(`${call} is taken by the ship: pick another name.`)
  return {
    id,
    name,
    call,
    head: m.head in HEADS ? m.head : 'crew-lead',
    model: MODELS.includes(m.model) ? m.model : 'claude-sonnet-5-5',
    reads: m.reads !== false,
    enabled: m.enabled !== false,
    role: role.slice(0, 4000)
  }
}

export function panel() {
  const saved = readJson(PANEL_FILE, null)
  return (saved || PANEL_SEED).map((m) => {
    try {
      return cleanMember(m)
    } catch {
      return null
    }
  }).filter(Boolean)
}

const savePanel = (list) => {
  mkdirSync(HOLO_DIR, { recursive: true })
  writeJson(PANEL_FILE, list)
}

/** Saves a specialist, new or changed. */
export function saveMember(input, { isNew = false } = {}) {
  const list = panel()
  const m = cleanMember(isNew ? { ...input, id: undefined } : input)
  const at = list.findIndex((x) => x.id === m.id)
  if (isNew && at >= 0) throw new Error(`There is already a specialist called ${m.name}.`)
  const twin = m.call && list.find((x) => x.id !== m.id && x.call?.toLowerCase() === m.call.toLowerCase())
  if (twin) throw new Error(`${twin.name} is already called ${m.call}: pick another name.`)
  if (!isNew && at < 0) throw new Error(`No specialist called ${input.id}.`)
  if (at >= 0) list[at] = m
  else list.push(m)
  savePanel(list)
  return m
}

export function removeMember(id) {
  const list = panel()
  if (list.length <= 1) throw new Error('The panel needs at least one specialist.')
  savePanel(list.filter((m) => m.id !== id))
}

/** Puts the panel back as it started. */
export function resetPanel() {
  savePanel(PANEL_SEED.map(cleanMember))
}

// ---------------------------------------------------------------- the session

let S // the open session, or null
function load() {
  if (S !== undefined) return S
  S = readJson(SESSION_FILE, null)
  // Read from disk means the server started again: nothing it was doing is still going.
  if (S) Object.assign(S, { busy: null, drawing: null, waiting: [] })
  return S
}
const save = () => {
  mkdirSync(HOLO_DIR, { recursive: true })
  writeJson(SESSION_FILE, S)
}

/** For tests: forget what is in memory, so the next read comes from disk. */
export const _reset = () => {
  S = undefined
}

/** The open session, or null. */
export const session = () => load()

/** "Iris (Architect)", or the role alone for a specialist with no name. */
export const label = (m) => (m.call ? `${m.call} (${m.name})` : m.name)
/** Who someone in the transcript is, by id ('chair' is how sessions before the room choice named the chair). */
const whoName = (id) => (id === 'you' ? 'Captain' : id === 'computer' ? 'Computer' : id === 'chair' ? 'Chair' : (panel().find((m) => m.id === id) && label(panel().find((m) => m.id === id))) || id)

// ---------------------------------------------------------------- who is in the room

export const DEFAULT_CHAIR = 'product-lead'

/** Who is in a session's room, by id: the ones chosen, or for a session that never chose, everyone switched on. */
function roomOf(s) {
  const all = panel()
  const on = all.filter((m) => m.enabled).map((m) => m.id)
  const ids = (s?.room || on).filter((id) => all.some((m) => m.id === id))
  return ids.length ? ids : on
}

/** Who chairs: the one chosen, if in the room; else the product lead, if in the room; else the first in it. */
function chairOf(s) {
  const ids = roomOf(s)
  return ids.includes(s?.chair) ? s.chair : ids.includes(DEFAULT_CHAIR) ? DEFAULT_CHAIR : ids[0]
}

const inRoom = () => {
  const ids = roomOf(S)
  return panel().filter((m) => ids.includes(m.id))
}
const chairMember = () => panel().find((m) => m.id === chairOf(S)) || null

/** A room as asked for: known ids only, at least one, and a chair among them. */
function chooseRoom(room, chair) {
  const all = panel()
  const ids = room == null ? all.filter((m) => m.enabled).map((m) => m.id) : [...new Set([].concat(room).map(String))].filter((id) => all.some((m) => m.id === id))
  if (!ids.length) throw new Error('Pick at least one specialist for the room.')
  const c = ids.includes(chair) ? chair : ids.includes(DEFAULT_CHAIR) ? DEFAULT_CHAIR : ids[0]
  return { room: ids, chair: c }
}

/** Changes who is in the open session's room, or who chairs it. */
export function setRoom({ room, chair } = {}, hooks = {}) {
  const s = load()
  if (!s) throw new Error('No Holodeck session is open.')
  const next = chooseRoom(room ?? roomOf(s), chair ?? chairOf(s))
  S.room = next.room
  S.chair = next.chair
  save()
  hooks.changed?.()
  return holoState().session
}

/** A specialist named in what was said ("Juno", "the designer", "Juneau"), if one is. */
function memberByWords(words, members = panel()) {
  const w = flat(String(words || '').replace(/^the /i, ''))
  if (!w) return null
  const hit = members.find((m) => flat(m.call || '') === w || flat(m.name) === w || flat(m.name.split(' ')[0]) === w)
  if (hit) return hit
  const near = closest(w, members.filter((m) => m.call).map((m) => m.call))
  return near ? members.find((m) => m.call === near) : null
}

/** What the page shows: the panel, with their heads, and the session as it stands. */
export function holoState() {
  const s = load()
  const crewNames = Object.fromEntries(Object.keys(HEADS).map((id) => [id, getAgent(id)?.name || HEADS[id]]))
  return {
    panel: panel().map((m) => ({ ...m, headName: crewNames[m.head], station: HEADS[m.head] })),
    session: s && {
      id: s.id,
      repo: s.repo,
      topic: s.topic,
      room: roomOf(s),
      chair: chairOf(s),
      stories: s.stories || null,
      epic: s.epic || null,
      shelf: shelfFor(s.repo).map(({ id, title, about, syncedAt }) => ({ id, title, about, syncedAt })),
      startedAt: s.startedAt,
      busy: s.busy,
      drawing: s.drawing,
      messages: s.messages.slice(-80),
      boards: s.boards.map((b) => ({ id: b.id, title: b.title, versions: b.versions.length, at: b.at, html: b.versions[b.at]?.html || '', by: b.versions[b.at]?.by || '', why: b.versions[b.at]?.why || '' })),
      shown: s.shown,
      proposal: s.proposal,
      wrap: s.wrap
    },
    past: pastSessions().filter((p) => p.id !== s?.id),
    // The past session being looked at: whole, since the page shows its boards.
    viewing: (() => {
      if (!viewing) return null
      try {
        return pastSession(viewing)
      } catch {
        viewing = null
        return null
      }
    })()
  }
}

/** Opens a session on a system and topic; one that was open is put away first. */
export function startSession({ repo, topic, room, chair }, hooks = {}) {
  const r = repos().find((x) => x.name === repo)
  if (!r) throw new Error(`There is no system called ${repo || '(none given)'}.`)
  const what = String(topic || '').trim().slice(0, 200)
  if (!what) throw new Error('Say what the session is about.')
  if (room == null && !panel().some((m) => m.enabled)) throw new Error('Every specialist is switched off: turn one on first.')
  const chosen = chooseRoom(room, chair)
  if (load()) endSession()
  viewing = null
  S = { id: newId(), repo: r.name, topic: what, startedAt: now(), room: chosen.room, chair: chosen.chair, messages: [], boards: [], shown: null, proposal: null, busy: null, drawing: null, wrap: null, stories: null, waiting: [] }
  save()
  turn({ opening: true }, hooks)
  return holoState().session
}

/** Ends the session: kept on disk among the past ones, and no longer open. */
export function endSession() {
  const s = load()
  if (!s) return null
  mkdirSync(ARCHIVE_DIR, { recursive: true })
  // Resumed and ended again, a session keeps its one file.
  for (const f of archiveFiles().filter((f) => f.endsWith(`-${s.id}.json`))) rmSync(path.join(ARCHIVE_DIR, f), { force: true })
  writeJson(path.join(ARCHIVE_DIR, `${s.startedAt.slice(0, 10)}-${slug(short(s.repo))}-${slug(s.topic)}-${s.id}.json`), { ...s, endedAt: now(), busy: null, drawing: null, waiting: [] })
  S = null
  save()
  return s
}

// ---------------------------------------------------------------- past sessions

const archiveFiles = () => (existsSync(ARCHIVE_DIR) ? readdirSync(ARCHIVE_DIR).filter((f) => f.endsWith('.json')) : [])

// file name -> summary; a file is read once, not on every look at the state.
const summaries = new Map()

/** The sessions that have ended, newest first: what each was, not its boards. */
export function pastSessions() {
  const files = archiveFiles()
  for (const f of summaries.keys()) if (!files.includes(f)) summaries.delete(f)
  for (const f of files) {
    if (summaries.has(f)) continue
    const s = readJson(path.join(ARCHIVE_DIR, f), null)
    if (!s?.id) continue
    summaries.set(f, {
      id: s.id,
      repo: s.repo,
      topic: s.topic,
      startedAt: s.startedAt,
      endedAt: s.endedAt || '',
      boards: s.boards.length,
      said: s.messages.filter((m) => m.text).length,
      wrapped: Boolean(s.wrap),
      speakers: [...new Set(s.messages.map((m) => m.from).filter((f) => f !== 'you' && f !== 'chair' && f !== 'computer'))]
    })
  }
  return [...summaries.values()].sort((a, b) => (b.endedAt || b.startedAt).localeCompare(a.endedAt || a.startedAt))
}

/** A past session, whole. */
export function pastSession(id) {
  const f = archiveFiles().find((x) => x.endsWith(`-${id}.json`))
  if (!f) throw new Error('That session is gone.')
  return readJson(path.join(ARCHIVE_DIR, f), null)
}

/** The newest past session on a system (any, if none named) whose topic shares words with what was said. */
export function findPast({ repo, topic } = {}) {
  const words = (t) => String(t || '').toLowerCase().match(/[a-z0-9]{3,}/g) || []
  const want = words(topic).filter((w) => !['the', 'session', 'about', 'one', 'last', 'latest'].includes(w))
  const all = pastSessions().filter((p) => !repo || p.repo === repo || short(p.repo) === short(repo))
  const hit = want.length ? all.find((p) => want.some((w) => words(p.topic).includes(w))) : all[0]
  if (!hit) throw new Error(`There is no past Holodeck session${repo ? ` on ${short(repo)}` : ''}${want.length ? ` about ${topic}` : ''}.`)
  return hit
}

// The past session on screen, if one is: the page shows it read-only.
let viewing = null

/** Shows a past session read-only, or closes it (null). */
export function viewPast(id, hooks = {}) {
  if (id) pastSession(id) // throws when it is gone
  viewing = id || null
  hooks.changed?.()
  return viewing
}

/**
 * Makes a past session the open one again, with its boards and conversation, so it
 * goes on where it stopped. A session that was open is put away first.
 */
export function resumeSession(id, hooks = {}) {
  const past = pastSession(id)
  if (load()?.id === id) return holoState().session
  if (load()) endSession()
  S = { ...past, endedAt: undefined, busy: null, drawing: null, waiting: [], proposal: null, resumedAt: now() }
  delete S.endedAt
  // A session from before the room was chosen gets today's: everyone on, the product lead in the chair.
  S.room = roomOf(S)
  S.chair = chairOf(S)
  S.messages.push({ from: 'computer', text: `Resuming "${S.topic}" from ${S.startedAt.slice(0, 10)}.`, at: now(), resumed: true })
  save()
  viewing = null
  hooks.changed?.()
  return holoState().session
}

const say = (from, text, extra = {}) => {
  S.messages.push({ from, text: String(text || '').trim().slice(0, 4000), at: now(), ...extra })
  save()
}

// ---------------------------------------------------------------- what the captain says

const YES = /^(yes|yeah|yep|sure|ok(ay)?|do it|go ahead|put it up|put it on the board|apply( it)?|approved?|looks good|make it so)\b/
const NO = /^(no|nope|not yet|scrap (it|that)|reject( it)?|leave it|don'?t)\b/
const BACK = /^(go back|undo|previous version|back one|revert( that)?)\b/
// Anywhere in a short sentence: "guess we can wrap up", "ok let's end the session".
const WRAP = /\b(wrap (it |this |things )?up|sum (it |this )?up|summari[sz]e (it|this|the session)|close (it|this) out)\b/
const END = /\b(end|close|leave|exit|finish) (the |this )?(session|holodeck|meeting)\b/
const short_ = (t, n) => t.split(/\s+/).length <= n
const SHOW = /^(?:show|open|switch to|go to|bring up|pull up)(?: me)?(?: the)? (.+?)(?: board| tab| diagram| one)?$/
// "Show the stories", "draft the stories", "let's see the stories".
const STORIES = /\b(show|draft|write( up)?|list|see|put up|redo|redraft|update)( me)?( the| our)?( draft)? stories\b/
// "Bring Juno in", "Theo can go", "make Iris chair".
const BRING = /^(?:bring|invite|call|add) (.+?) (?:in|back|back in|into the (?:room|session)|to the (?:room|session))$/
// "Put up Spike & Slate", "put the Spike and Slate design system on the board".
const PUT = /^(?:put up|put|get|bring|pull)(?: me)?(?: up)?(?: the| our| my)? (.+?)(?: up)?(?: on the (?:board|screen|wall))?$/
const SEND = /^(?:send (.+?) out|(.+?) can (?:go|leave)|let (.+?) go)$/
const CHAIR = /^(?:make (.+?) (?:the )?chair|(.+?) (?:is|will be|can be) (?:the )?chair|(.+?) chairs?(?: this| the session)?)$/

/** Where a board's title best matches what was said, if it does. */
function boardByWords(words, boards) {
  const w = String(words || '').trim().toLowerCase()
  if (!w) return null
  return boards.find((b) => b.title.toLowerCase() === w) || boards.find((b) => b.title.toLowerCase().includes(w) || w.includes(b.title.toLowerCase())) || null
}

/** A specialist named at the start ("Iris, …", "Designer, what does the user see?"), if any. */
function addressed(text, members) {
  const t = text.toLowerCase()
  const byRole = members.filter((m) => {
    const names = [m.name.toLowerCase(), m.name.toLowerCase().split(' ')[0]]
    if (m.call) names.push(m.call.toLowerCase())
    return names.some((n) => n.length >= 3 && (t.startsWith(n) || t.startsWith(`${n},`) || new RegExp(`\\b(ask|over to|what does|what do you think,?|and) (the )?${n}\\b`).test(t)))
  })
  if (byRole.length) return byRole
  // A name as Whisper heard it ("Juneau, …" for Juno): the first word, matched by sound.
  const calls = members.filter((m) => m.call).map((m) => m.call)
  const first = /^([\p{L}']+),/u.exec(t)?.[1] // only when said as an address, with a pause after it
  // By spelling, then by sound: the first letter and the consonants ("Juneau" and "Juno" are both "jn").
  const bones = (w) => flat(w).slice(0, 1) + flat(w).slice(1).replace(/[aeiouy]/g, '')
  const alike = first ? calls.filter((c) => bones(c) === bones(first)) : []
  const heard = first && (closest(first, calls) || (alike.length === 1 ? alike[0] : null))
  return heard ? members.filter((m) => m.call === heard) : []
}

/**
 * Something the captain said in the session. Controls (yes, go back, show a board,
 * wrap up, end) act at once; anything else is a turn for the panel. Returns
 * { said } for the comms bar, or { ship: true } when it was meant for the ship.
 */
export async function hearHolo(raw, hooks = {}) {
  const s = load()
  if (!s) throw new Error('No Holodeck session is open.')
  // Without the wake words: "Computer, yes, put it up" is a yes, "Computer, designer, …" names the designer.
  const text = stripWake(String(raw || '')).trim().slice(0, 2000)
  const t = text.toLowerCase().replace(/[.!?]+$/, '').trim()
  if (!t) return { said: '' }
  const changed = () => hooks.changed?.()

  if (s.proposal && YES.test(t) && t.split(' ').length <= 6) {
    say('you', text)
    applyProposal()
    changed()
    return { said: `"${s.boards.find((b) => b.id === s.shown)?.title}" is on the board.` }
  }
  if (s.proposal && NO.test(t) && t.split(' ').length <= 4) {
    say('you', text)
    S.proposal = null
    save()
    changed()
    return { said: 'Left off the board. Say what to change.' }
  }
  if (BACK.test(t)) {
    say('you', text)
    const b = s.boards.find((x) => x.id === s.shown)
    if (!b || b.at === 0) return { said: 'That is the first version.' }
    b.at -= 1
    save()
    changed()
    return { said: `Back to version ${b.at + 1} of "${b.title}".` }
  }
  let m
  if ((m = SHOW.exec(t)) && s.boards.length) {
    const b = boardByWords(m[1], s.boards)
    if (b) {
      S.shown = b.id
      save()
      changed()
      return { said: `"${b.title}" is on the board.` }
    }
  }
  // Who is in the room, and who chairs.
  if ((m = BRING.exec(t) || SEND.exec(t) || CHAIR.exec(t)) && short_(t, 8)) {
    const who = memberByWords(m.slice(1).find(Boolean))
    if (who) {
      const ids = roomOf(s)
      if (BRING.test(t)) setRoom({ room: [...ids, who.id] }, hooks)
      else if (SEND.test(t)) {
        if (ids.length === 1 && ids[0] === who.id) return { said: `${who.call || who.name} is the only one in the room.` }
        setRoom({ room: ids.filter((id) => id !== who.id), chair: chairOf(s) === who.id ? undefined : chairOf(s) }, hooks)
      } else setRoom({ room: ids.includes(who.id) ? ids : [...ids, who.id], chair: who.id }, hooks)
      const chair = chairMember()
      say('computer', `In the room: ${inRoom().map((x) => x.call || x.name).join(', ')}. ${chair.call || chair.name} chairs.`)
      changed()
      return { said: '' }
    }
  }
  // Something from the shelf: the captain's own design artifacts, put up as they are.
  if ((m = SHOW.exec(t) || PUT.exec(t)) && short_(t, 12)) {
    const item = shelfByWords(m[1], s.repo)
    if (item) {
      say('you', text)
      const b = putUp(item, 'computer')
      say('computer', `"${b.title}" is on the board, from the shelf.`)
      changed()
      return { said: '' }
    }
  }
  if (STORIES.test(t) && short_(t, 10)) {
    // Shown again as it is when nothing was said since it was drafted; otherwise drafted afresh.
    const since = s.stories && s.messages.filter((x) => x.from === 'you' && x.at > s.stories.at).length === 0
    say('you', text)
    if (since) {
      S.shown = 'stories'
      save()
      changed()
      return { said: 'The stories are on the board.' }
    }
    draftStories(hooks)
    return { said: `${chairMember()?.call || 'The chair'} is drafting the stories onto the board.` }
  }
  if (WRAP.test(t) && short_(t, 10) && !END.test(t)) {
    say('you', text)
    wrapUp(hooks)
    return { said: `Wrapping up: ${chairMember()?.call || 'the chair'} is writing the design note.` }
  }
  if (END.test(t) && short_(t, 10)) {
    endSession()
    changed()
    return { said: 'The session is closed. Its note and boards are kept.', ended: true }
  }

  say('you', text)
  changed()
  if (s.busy) {
    // The panel is still talking: this is answered when they finish.
    S.waiting.push(text)
    save()
    return { said: '' }
  }
  const picked = await pick(text, hooks)
  if (picked.ship) {
    S.messages.pop()
    save()
    changed()
    return { ship: true }
  }
  turn({ speakers: picked.speakers }, hooks)
  return { said: '' }
}

// ---------------------------------------------------------------- making issues

// The server's way of approving a proposal (an issue in your name, not queued); without one, stories wait on the Proposals.
let approver = null
export const useApprover = (fn) => {
  approver = fn || null
}

// The server's way of making or updating the session's epic: an issue over its stories,
// listing them in build order. Called with (repo, { number, title, body, issues }), where
// number is the epic made before (or null); answers { issue, url }.
let epicMaker = null
export const useEpic = (fn) => {
  epicMaker = fn || null
}

/**
 * The epic's text: the design in a few lines, then its stories as a task list in build
 * order, which is how the pipeline reads a parent issue (queued, it builds them in turn).
 */
export function epicBody({ topic, summary, decisions = [], boards = [], issues = [] }) {
  return [
    String(summary || '').trim(),
    `## Stories, in build order\n\n${issues.map((n) => `- [ ] #${n}`).join('\n')}`,
    decisions.length ? `## Decisions\n\n${decisions.map((d) => `- ${d}`).join('\n')}` : '',
    boards.length ? `Boards: ${boards.join(', ')}. Each story carries the ones it needs.` : '',
    `Queue this epic to build its stories one after another, or queue a story on its own. ${tag(topic)}`
  ]
    .filter(Boolean)
    .join('\n\n')
}

// ---------------------------------------------------------------- running a model

// What one answer may cost at most, in dollars: a spoken line is small; the chair's draft and
// write-up read every board's drawing and the whole conversation, and write a lot back.
export const BUDGET = { draft: 3, wrap: 6 }

/** Runs one specialist (or the chair, or the picker) and returns its structured answer. */
async function ask({ model, prompt, schema, cwd, reads, budget = 1, who }) {
  let release = null
  try {
    while (!(release = takeSlot())) await new Promise((r) => setTimeout(r, 2000))
    const args = ['-p', '--output-format', 'json', '--json-schema', JSON.stringify(schema), '--permission-mode', 'dontAsk', '--max-budget-usd', String(budget), '--model', model]
    if (reads) args.push('--tools', 'Read,Glob,Grep', '--allowedTools', 'Read,Glob,Grep')
    else args.push('--tools', '')
    const result = await runAsync('claude', args, { cwd: cwd || HOLO_DIR, input: prompt, baseEnv: agentEnv(), timeoutMs: 6 * 60 * 1000 })
    let parsed
    try {
      parsed = JSON.parse(result.stdout)
    } catch {
      throw new Error(`${who} returned nothing: ${result.out.trim().split('\n').slice(-2).join(' ')}`)
    }
    record(parsed.total_cost_usd || 0)
    if (parsed.subtype === 'error_max_budget_usd') throw new Error(`${who} ran past the $${budget} allowed for one answer, so nothing came of it. Try again; a long session's write-up costs the most.`)
    if (parsed.is_error || !parsed.structured_output) throw new Error(`${who} could not answer: ${String(parsed.result || parsed.subtype).slice(0, 200)}`)
    return parsed.structured_output
  } finally {
    release?.()
  }
}

// Tests replace the model with their own.
let runModel = ask
export const _useModel = (fn) => {
  runModel = fn || ask
}

const repoPath = (name) => repos().find((r) => r.name === name)?.path

// ---------------------------------------------------------------- who answers

const PICK_SCHEMA = {
  type: 'object',
  required: ['speakers', 'ship'],
  properties: {
    speakers: { type: 'array', items: { type: 'string' }, description: 'Ids of the specialists who should answer, most relevant first: one to three.' },
    ship: { type: 'boolean', description: 'True only when the captain is giving the ship a command that has nothing to do with this session (open a screen, start a runner, merge a pull request).' }
  }
}

/** Who should answer: those named, or the ones the picker chooses. */
async function pick(text, hooks) {
  const members = inRoom()
  const chair = chairMember()
  const named = addressed(text, members)
  if (named.length) return { speakers: named.map((m) => m.id), ship: false }
  if (members.length === 1) return { speakers: [members[0].id], ship: false }
  try {
    const out = await runModel({
      who: 'The picker',
      model: 'claude-haiku-5-5',
      budget: 0.2,
      schema: PICK_SCHEMA,
      prompt: `A design session on ${short(S.repo)} about "${S.topic}". The panel:\n${members.map((m) => `- ${m.id}${m.call ? ` (${m.call})` : ''}: ${m.role.split('.')[0]}.`).join('\n')}\n\nThe last few things said:\n${S.messages.slice(-6).map((x) => `${whoName(x.from)}: ${x.text}`).join('\n')}\n\nThe captain just said: "${text}"\n\nPick who should answer, one to three, most relevant first. Pick only those with something of their own to add; a quick question needs one. ${chair ? `${chair.id} chairs the session: pick them for a question to the room as a whole, about where the session stands or what comes next. ` : ''}Use the ids above.`
    })
    const ids = (out.speakers || []).filter((id) => members.some((m) => m.id === id)).slice(0, 3)
    return { speakers: ids.length ? ids : [(chair || members[0]).id], ship: Boolean(out.ship) }
  } catch {
    return { speakers: [(chair || members[0]).id], ship: false }
  }
}

// ---------------------------------------------------------------- a turn

const TALK_SCHEMA = {
  type: 'object',
  required: ['say', 'draw_board', 'draw_change'],
  properties: {
    say: { type: 'string', description: 'What you say aloud to the room: one to four sentences, spoken, no markdown, no lists.' },
    draw_board: { type: 'string', description: 'The title of a board to draw or redraw (an existing title to change it, a new one to add it), or empty when nothing needs drawing.' },
    draw_change: { type: 'string', description: 'What the drawing should show or change, in a sentence or two; empty when draw_board is.' }
  }
}

/** What a specialist knows coming in: its head and the notes the head has left about this system. */
function headBrief(m) {
  const head = getAgent(m.head)
  const name = head?.name || HEADS[m.head]
  const notes = crewBoard()
    .filter((n) => n.from === m.head && (!n.repo || short(n.repo) === short(S.repo)))
    .slice(-8)
    .map((n) => `- ${n.says}`)
  return `You work under ${name}, the ship's ${HEADS[m.head]} head${head ? `, whose job is: ${head.body.split('\n').find((l) => l.trim())?.replace(/^[#\-\s]+/, '').slice(0, 200)}` : ''}. What you decide here is reported to them.${notes.length ? `\nWhat ${name} has noted about this system lately:\n${notes.join('\n')}` : ''}`
}

const transcript = (n = 30) => S.messages.slice(-n).map((x) => `${whoName(x.from)}: ${x.text}`).join('\n\n')

// A board as the panel reads it: a drawing's HTML, or an item from the shelf in words.
const boardContent = (b, n = 12000) => {
  const v = b.versions[b.at]
  return v.text ? `It is the captain's own "${b.title}", from the shelf (not drawn here; do not redraw it). In words:\n${v.text.slice(0, n)}` : `Its HTML, which you can read to see what it shows:\n${v.html.slice(0, n)}`
}

// What is on the shelf for this system, for the panel to ask for by title.
function shelfBrief() {
  const items = shelfFor(S.repo)
  if (!items.length) return ''
  return `\nOn the shelf, the captain's own design artifacts, ready to go on the board as they are: ${items.map((x) => `"${x.title}"${x.about ? ` (${x.about})` : ''}`).join('; ')}. When one bears on what is being designed, ask for it with draw_board, giving its title exactly; it goes up as it is, so never redraw it. Hold new drawings to it.`
}

function boardsBrief() {
  if (!S.boards.length) return `The board is empty: nothing has been drawn yet.${shelfBrief()}`
  const shown = S.boards.find((b) => b.id === S.shown)
  return `Boards so far: ${S.boards.map((b) => `"${b.title}" (version ${b.at + 1} of ${b.versions.length})`).join(', ')}.${shown ? `\nOn the board now, "${shown.title}". ${boardContent(shown)}` : ''}${S.proposal ? `\nWaiting for the captain's yes: ${whoName(S.proposal.by)}'s drawing "${S.proposal.title}" (${S.proposal.why}).` : ''}${shelfBrief()}`
}

function talkPrompt(m, { opening, others }) {
  return `You are ${m.call ? `${m.call}, the ${m.name.toLowerCase()}` : m.name}, on a design panel in the ship's Holodeck: a working session with the captain (the owner of these systems) about ${short(S.repo)}, on "${S.topic}".

${m.role}

${headBrief(m)}

The others in the room: ${others.map(label).join(', ')}; call them by their names.${m.call ? ` The captain may call you ${m.call} or by your role.` : ''} ${m.reads ? `You may read the code (read-only), in ${repoPath(S.repo)}; do so when it helps you speak about what is really there, briefly.` : 'You do not read the code: speak from the conversation and your role.'}

${chairOf(S) === m.id ? `You chair this session: keep it moving towards a design the captain can build, answer what is put to the room as a whole, and say where things stand when asked. When the captain says "show the stories" you draft them onto the board; when they say "wrap up" you write the design note and make the stories GitHub issues. ` : `${(() => { const c = chairMember(); return c ? `${c.call || c.name} chairs this session.` : '' })()} `}

How to speak: this is spoken aloud in a room, so say one to four sentences, plain and conversational, no markdown or lists. Speak as yourself, to the captain and the others; add what only you would add, agree or disagree with what was said before you, and ask the captain a question when a decision is theirs. Do not repeat what others said.

The board: when the conversation settles something worth seeing (a system diagram, a data model, a flow, a sequence, a screen), ask for it to be drawn with draw_board and draw_change. It is drawn after the turn and goes up only when the captain says yes. Do not ask for a drawing every turn. A design is not finished without its pictures: the architecture (the parts and how they connect), a data model (an ERD: tables, keys, relations) whenever the design stores data, and the deployment when servers or hosting come up. When the conversation reaches one that is missing, ask for it. The boards go with the stories, so the agents who build them see what you drew.

Stories: when the captain says "wrap up", the chair writes the session's note and makes each story agreed a GitHub issue, with its boards, not queued. When the session has two or more stories, the wrap-up also makes one epic: an issue over them that lists them in build order, so queueing it builds them one after another; later wrap-ups add to the same epic. That is all the wrap-up does on GitHub: no labels, milestones, projects or assignments, and nobody in the room can do anything on GitHub in between. ${S.epic ? `This session's epic is #${S.epic.issue}, "${S.epic.title}".` : 'This session has no epic yet.'} So name and order the stories in the conversation when it helps, but do not offer to write, file or label them yourself, and never promise what the wrap-up does not do; say what will be in the wrap-up. Every decision that needs code has to land in a story. When the design changes how the system is built inside (how it stores data, its locks, how the process or its modules are laid out), that rebuild is a story of its own, ordered before the features that depend on it, never a line tucked inside a feature story. When a decision like that is made, say which story it goes in.

${boardsBrief()}

${opening ? `The session is just starting. Open it: say in a sentence or two how you see the problem${m.reads ? ' from what is in the code' : ''}, and ask for the first board to be drawn, the one that gives everyone the picture.` : `The conversation so far:\n\n${transcript()}\n\nAnswer what the captain said last, in your own role.`}`
}

/**
 * A turn: each speaker answers in order, hearing the ones before. Whatever the
 * captain said while they talked is answered by another turn straight after.
 */
async function turn({ speakers = [], opening = false }, hooks = {}) {
  const changed = () => hooks.changed?.()
  const members = inRoom()
  const chair = chairMember()
  // Opening: the architect (or whoever else is in the room) gives the picture, then the chair.
  const first = members.find((m) => m.id === 'architect' && m.id !== chair?.id) || members.find((m) => m.id !== chair?.id)
  const who = opening ? [...new Set([first, chair].filter(Boolean))] : speakers.map((id) => members.find((m) => m.id === id)).filter(Boolean)
  const id = S.id
  for (const m of who) {
    if (!S || S.id !== id) return
    S.busy = { who: m.id, at: now() }
    save()
    changed()
    try {
      const out = await runModel({
        who: m.name,
        model: m.model,
        reads: m.reads,
        cwd: repoPath(S.repo),
        schema: TALK_SCHEMA,
        prompt: talkPrompt(m, { opening: opening && m === who[0], others: members.filter((o) => o.id !== m.id) })
      })
      if (!S || S.id !== id) return
      say(m.id, out.say)
      if (out.draw_board?.trim() && !S.drawing) draw(m, out.draw_board.trim(), out.draw_change || '', { direct: !S.boards.length }, hooks)
    } catch (error) {
      if (!S || S.id !== id) return
      say(m.id, '', { error: String(error.message).split('\n')[0] })
    }
    changed()
  }
  if (!S || S.id !== id) return
  S.busy = null
  save()
  changed()
  // Something said while the panel talked: answer it now.
  if (S.waiting.length) {
    const said = S.waiting.join(' ')
    S.waiting = []
    save()
    const picked = await pick(said, hooks)
    turn({ speakers: picked.speakers }, hooks)
  }
}

// ---------------------------------------------------------------- drawing

const DRAW_SCHEMA = {
  type: 'object',
  required: ['title', 'html', 'why'],
  properties: {
    title: { type: 'string', description: 'The board title: a few words ("System overview", "Signup flow", "Data model").' },
    html: { type: 'string', description: 'The whole drawing as one self-contained HTML document.' },
    why: { type: 'string', description: 'One sentence: what this drawing shows or what changed from the last version.' }
  }
}

const DRAW_RULES = `The drawing is shown on a large dark screen, in a sealed frame: no scripts run and nothing outside the document loads. So:
- One complete HTML document, with inline <style> and inline <svg>. No <script>, no external fonts, images, stylesheets or links.
- Draw it in one <svg viewBox="0 0 1600 900" width="100%" height="100%"> filling the body (html and body margin 0, height 100%), so it scales to any screen. It must read from across a room: labels at least 18 units, few words per box.
- Dark background (#0B1220 or close), light text (#E6EDF7), lines in #5B7299, and these accents for kinds of thing: #5CD6FF (services and apps), #7CE3B6 (data stores), #FFB454 (people and outside systems), #B49CFF (queues, jobs, events), #FF8A6B (problems and risks).
- Pick the right form: boxes and arrows for a system, tables with keys and crow's-foot or labelled lines for a data model (ERD), lanes and arrows for a flow or sequence, a frame of the screen for UI.
- Arrows labelled with what moves along them. A small legend when colours carry meaning.
- Use the real names from the code and the conversation.`

/** Draws a board (or a new version of one) in the background; it waits for the captain's yes unless the board was empty. */
async function draw(m, title, change, { direct = false, keepTitle = false, said = '' } = {}, hooks = {}) {
  const changed = () => hooks.changed?.()
  const onShelf = shelfByWords(title, S.repo)
  if (onShelf) {
    const b = putUp(onShelf, m.id)
    say(m.id, `I've put ${b.title} up, from the shelf.`, { board: true })
    changed()
    return
  }
  const id = S.id
  S.drawing = { by: m.id, title, at: now() }
  save()
  changed()
  const existing = boardByWords(title, S.boards)
  try {
    const out = await runModel({
      who: m.name,
      model: m.model,
      reads: m.reads,
      cwd: repoPath(S.repo),
      budget: 2,
      schema: DRAW_SCHEMA,
      prompt: `You are ${m.call ? `${m.call}, the ${m.name.toLowerCase()},` : m.name} in a design session on ${short(S.repo)} about "${S.topic}". Draw ${existing ? `a new version of the board "${existing.title}"` : `a new board, "${title}"`}: ${change || 'the picture the conversation needs'}.

${DRAW_RULES}

${existing ? `The board as it is now (change it; keep what still holds):\n${existing.versions[existing.at].html.slice(0, 20000)}\n\n` : ''}The conversation so far:\n\n${transcript(24)}`
    })
    if (!S || S.id !== id) return
    const html = String(out.html || '')
    if (!/<(svg|div|table|body|html)/i.test(html)) throw new Error('the drawing came back empty')
    const proposal = { id: newId(), by: m.id, board: existing?.id || null, title: existing?.title || String((keepTitle ? title : out.title) || title).slice(0, 60), html: html.slice(0, 200_000), why: String(out.why || change).slice(0, 300), at: now() }
    S.drawing = null
    if (direct) {
      S.proposal = proposal
      applyProposal()
      say(m.id, said || `The first board is up: ${proposal.title}.`, { board: true })
    } else {
      S.proposal = proposal
      save()
      say(m.id, `I've drawn ${existing ? `a new version of ${proposal.title}` : proposal.title}: ${proposal.why} Say yes to put it on the board.`, { board: true })
    }
  } catch (error) {
    if (!S || S.id !== id) return
    S.drawing = null
    say(m.id, '', { error: `Could not draw "${title}": ${String(error.message).split('\n')[0]}` })
  }
  changed()
}

/**
 * Puts an item from the shelf on the board, as it is: a board of its own, or a new version of
 * it when the shelf's copy changed since it went up. It carries its words, which the panel
 * reads in place of the page, and which go with the stories into the issues.
 */
function putUp(item, by) {
  const full = shelfItem(item.id)
  if (!full?.html) throw new Error(`"${item.title}" is missing from the shelf.`)
  const version = { html: full.html, text: full.text, by, why: `From the shelf: ${full.about || full.title}${full.url ? ` (${full.url})` : ''}`, at: now() }
  let b = S.boards.find((x) => x.shelf === full.id)
  if (!b) {
    b = { id: newId(), title: full.title, shelf: full.id, versions: [version], at: 0 }
    S.boards.push(b)
  } else if (b.versions[b.at].html !== full.html) {
    b.versions = [...b.versions.slice(0, b.at + 1), version]
    b.at = b.versions.length - 1
  }
  S.shown = b.id
  save()
  return b
}

/** Puts the waiting drawing on the board, as a new board or a new version of one. */
function applyProposal() {
  const p = S.proposal
  if (!p) return
  const version = { html: p.html, by: p.by, why: p.why, at: now() }
  let b = p.board && S.boards.find((x) => x.id === p.board)
  if (b) {
    // A version after the one shown replaces any that had been gone back over.
    b.versions = [...b.versions.slice(0, b.at + 1), version]
    b.at = b.versions.length - 1
  } else {
    b = { id: newId(), title: p.title, versions: [version], at: 0 }
    S.boards.push(b)
  }
  S.shown = b.id
  S.proposal = null
  save()
}

/** The captain picks a board, a version, or answers a drawing from the page. */
export function boardAction({ action, board, version, item: shelfId }, hooks = {}) {
  const s = load()
  if (!s) throw new Error('No Holodeck session is open.')
  if (action === 'show') {
    if (board === 'stories') {
      if (!s.stories) throw new Error('No stories have been drafted yet: press Draft stories.')
    } else if (!s.boards.some((b) => b.id === board)) throw new Error('That board is gone.')
    S.shown = board
  } else if (action === 'draft') {
    if (s.busy) throw new Error('The room is busy: draft the stories when it is quiet.')
    say('you', 'Show the stories.')
    draftStories(hooks)
  } else if (action === 'version') {
    const b = s.boards.find((x) => x.id === board)
    if (!b || !Number.isInteger(version) || version < 0 || version >= b.versions.length) throw new Error('That version is gone.')
    b.at = version
    S.shown = b.id
  } else if (action === 'apply') {
    if (!s.proposal) throw new Error('No drawing is waiting.')
    // Said for the record, so the panel and the wrap-up know it went up.
    say('you', `Yes, put "${s.proposal.title}" on the board.`)
    applyProposal()
  } else if (action === 'shelf') {
    const item = shelfFor(s.repo).find((x) => x.id === shelfId)
    if (!item) throw new Error('That is not on the shelf.')
    say('you', `Put up "${item.title}".`)
    const b = putUp(item, 'computer')
    say('computer', `"${b.title}" is on the board, from the shelf.`)
  } else if (action === 'reject') {
    if (s.proposal) say('you', `Leave "${s.proposal.title}" off the board.`)
    S.proposal = null
  } else throw new Error('Unknown board action.')
  save()
  hooks.changed?.()
  return holoState().session
}

// ---------------------------------------------------------------- wrapping up

const WRAP_SCHEMA = {
  type: 'object',
  required: ['summary', 'decisions', 'open_questions', 'stories', 'for_heads'],
  properties: {
    summary: { type: 'string', description: 'Two or three sentences, spoken aloud to the room: what was designed and where it landed. Not the stories: the room is told those separately.' },
    decisions: { type: 'array', items: { type: 'string' } },
    open_questions: { type: 'array', items: { type: 'string' } },
    stories: {
      type: 'array',
      description: 'Stories the session agreed to build, in the order to build them, plus any needed to cover a decision no agreed story covers; none when nothing was agreed.',
      items: {
        type: 'object',
        required: ['title', 'why', 'criteria', 'decisions', 'boards', 'added'],
        properties: {
          title: { type: 'string' },
          why: { type: 'string' },
          criteria: { type: 'array', items: { type: 'string' } },
          decisions: { type: 'array', items: { type: 'string' }, description: 'The decisions, from the decisions list, that this story builds.' },
          boards: { type: 'array', items: { type: 'string' }, description: 'Titles of the boards the agent building this story needs to see.' },
          added: { type: 'boolean', description: 'True when the panel did not name this story and you added it to cover a decision.' }
        }
      }
    },
    build_order: {
      type: 'array',
      items: { type: 'string' },
      description: "The titles of every story of this session, those already on the Proposals or GitHub and the new ones, in the order to build them: a story before the ones that depend on it."
    },
    epic_title: { type: 'string', description: 'A short title for the epic over this session\'s stories, naming what they build together, such as "Shop MVP: one server, no lost orders".' },
    attach: {
      type: 'array',
      description: 'For stories already on the Proposals from an earlier wrap-up of this session: the decisions and boards each one carries. Empty when there are none.',
      items: { type: 'object', required: ['title', 'decisions', 'boards'], properties: { title: { type: 'string' }, decisions: { type: 'array', items: { type: 'string' } }, boards: { type: 'array', items: { type: 'string' } } } }
    },
    boards_text: {
      type: 'array',
      description: 'Each board described in words, for someone who cannot see it: the parts and what connects them, or the tables with their keys, fields and relations, or the steps of a flow. Real names, a short paragraph or list each.',
      items: { type: 'object', required: ['title', 'text'], properties: { title: { type: 'string' }, text: { type: 'string' } } }
    },
    for_heads: {
      type: 'array',
      description: "What each department head should know from the session, for the heads whose specialists took part; only what is theirs to act on or keep in mind.",
      items: { type: 'object', required: ['head', 'says'], properties: { head: { type: 'string', enum: Object.keys(HEADS) }, says: { type: 'string' } } }
    }
  }
}

const NEED_SCHEMA = {
  type: 'object',
  required: ['needed', 'title', 'change'],
  properties: {
    needed: { type: 'boolean', description: 'True when the design stores data and no board drawn so far shows its data model.' },
    title: { type: 'string', description: 'The board title, such as "Data model".' },
    change: { type: 'string', description: 'What the data model should show: the tables or records, their keys and fields, and how they relate, from what was said.' }
  }
}

// A board that already shows the data model.
const DATA_BOARD = /\b(data ?model|erd|schema|tables?|entities|database)\b/i

const boardsWithHtml = () =>
  S.boards.map((b) => `"${b.title}" (${b.versions.length} version${b.versions.length === 1 ? '' : 's'}; latest: ${b.versions[b.at].why}). ${b.versions[b.at].text ? `From the shelf, in words:\n${b.versions[b.at].text.slice(0, 12000)}` : `Its drawing:\n${b.versions[b.at].html.slice(0, 12000)}`}`).join('\n\n') || 'none'

/** Before the stories are written: a design that stores data gets its data model drawn, if nobody drew one. */
async function drawDataModel(model, hooks) {
  if (!S.boards.length || S.boards.some((b) => DATA_BOARD.test(b.title))) return null
  const need = await runModel({
    who: 'The chair',
    model,
    schema: NEED_SCHEMA,
    prompt: `You chaired a design session in the ship's Holodeck on ${short(S.repo)} about "${S.topic}". Before writing it up: does the design store data (a database, files, saved records) without a board showing its data model? If so, say what the data model should show, from what was actually said.

Boards drawn: ${S.boards.map((b) => `"${b.title}" (${b.versions[b.at].why})`).join('; ')}.

The whole conversation:\n\n${transcript(200)}`
  })
  if (!need?.needed || !S) return null
  const members = inRoom()
  const m = members.find((x) => x.id === 'architect') || chairMember() || members[0]
  if (!m) return null
  const title = String(need.title || 'Data model').trim().slice(0, 60) || 'Data model'
  const before = S.boards.length
  await draw(m, title, need.change || 'the data model', { direct: true, keepTitle: true, said: `Before the wrap-up, I drew the ${title.toLowerCase()} from what we agreed, so the stories carry it.` }, hooks)
  return S && S.boards.length > before ? title : null
}

/** The boards a story asked for, as attachments: the latest drawing's file in the note, and the board in words. */
function attached(titles, files, texts) {
  const picked = []
  for (const t of titles || []) {
    const b = boardByWords(t, S.boards)
    if (b && !picked.includes(b)) picked.push(b)
  }
  // A story with no board named still gets the picture of the whole design.
  const boards = picked.length ? picked : S.boards
  // A shelf item goes in its own words (its rules and tokens), not as described by the chair.
  return boards.map((b) => ({ title: b.title, file: files[b.id], ...(b.shelf ? { shelf: b.shelf } : {}), text: b.versions[b.at].text?.slice(0, 20000) || texts.find((x) => boardByWords(x.title, [b]))?.text || b.versions[b.at].why }))
}

const tag = (topic) => `(From the Holodeck session "${topic}".)`

/**
 * The stories this session has on the Proposals, read from the Proposals themselves,
 * so no wrap-up can lose track of them: those it carries the design of, and older ones
 * by the session's mark in their why. Dismissed ones count too, so they come back never.
 */
function sessionProposals() {
  return proposals(S.repo).filter((p) => p.source === 'holodeck' && (p.design?.session === S.id || String(p.why || '').includes(tag(S.topic))))
}

// What makes a good set of stories, for the draft and the wrap-up alike.
const STORY_RULES = `Stories are for what the captain agreed to build; each with a short title, why, and acceptance criteria someone could check.

The stories must cover the design. Go through the decisions one by one: each that needs code must be built by a story, and list it in that story's decisions. When the design changes how the system is built inside (how it stores data, its locks, how the process or its modules are laid out), that rebuild is always its own story, ordered before the feature stories that depend on it, even when the panel folded it into a feature story or a feature story's checklist already lists those parts: move them to the rebuild story and keep the feature story to what is left. Add a story for any decision no story covers, with added set true. Give each story the boards its builder needs to see.`

const DRAFT_SCHEMA = {
  type: 'object',
  required: ['decisions', 'stories'],
  properties: { decisions: WRAP_SCHEMA.properties.decisions, stories: WRAP_SCHEMA.properties.stories }
}

const storiesBrief = () => {
  const items = S.stories?.items || []
  return items.length ? items.map((x, i) => `${i + 1}. ${x.title}: ${x.why}${x.state === 'filed' || x.state === 'earlier' ? ' (already on the Proposals)' : ''}`).join('\n') : ''
}

/** The stories as the chair would file them, on the Stories tab, filed nowhere: for the captain to see and change before the wrap-up. */
async function draftStories(hooks = {}) {
  const changed = () => hooks.changed?.()
  const s = load()
  const chair = chairMember()
  if (!s || !chair || s.busy) return
  const id = s.id
  S.busy = { who: chair.id, at: now(), drafting: true }
  save()
  changed()
  const filed = sessionProposals().filter((p) => p.status !== 'dismissed')
  try {
    const out = await runModel({
      who: chair.name,
      model: chairModel(),
      schema: DRAFT_SCHEMA,
      budget: BUDGET.draft,
      prompt: `You are ${label(chair)}, chairing a design session in the ship's Holodeck on ${short(S.repo)} about "${S.topic}". The captain asked to see the stories as they stand: draft them, to be shown on the board. Nothing is filed yet.

Boards drawn: ${S.boards.map((b) => `"${b.title}" (${b.versions[b.at].why})`).join('; ') || 'none'}.
${storiesBrief() ? `\nThe stories you drafted before (keep them unless the conversation since changed them):\n${storiesBrief()}\n` : ''}${filed.length ? `\nAlready on the Proposals from this session: ${filed.map((p) => `"${p.title}"`).join('; ')}. Include them only if they still belong, unchanged in title.\n` : ''}
The whole conversation:\n\n${transcript(200)}

Write only what was actually said and agreed. ${STORY_RULES}`
    })
    if (!S || S.id !== id) return
    const known = new Set(filed.map((p) => p.title.toLowerCase()))
    S.stories = { at: now(), wrapped: false, items: (out.stories || []).map((x) => ({ ...cleanStory(x), state: known.has(String(x.title).toLowerCase()) ? 'earlier' : 'draft' })) }
    S.shown = 'stories'
    const n = S.stories.items.length
    say(chair.id, n ? `The stories are on the board: ${n} of them, in the order to build them. Tell me what to change, or say wrap up to make them issues.` : 'Nothing is agreed enough for a story yet.')
  } catch (error) {
    if (!S || S.id !== id) return
    say('computer', '', { error: String(error.message).split('\n')[0] })
  }
  if (S && S.id === id) {
    S.busy = null
    save()
  }
  changed()
}

const cleanStory = (x) => ({
  title: String(x.title || '').trim(),
  why: String(x.why || '').trim(),
  criteria: (x.criteria || []).map(String).filter(Boolean),
  decisions: (x.decisions || []).map(String).filter(Boolean),
  boards: (x.boards || []).map(String).filter(Boolean),
  added: Boolean(x.added)
})

/** The chair's model: the one they talk with, unless that is the quick one, which is not enough to write the note. */
function chairModel() {
  const m = chairMember()?.model
  return m && m !== 'claude-haiku-5-5' ? m : 'claude-sonnet-5-5'
}

/** The chair sums up: the note, the heads' notes (quietly), the stories as proposals with their designs. */
async function wrapUp(hooks = {}) {
  const changed = () => hooks.changed?.()
  const s = load()
  const chair = chairMember()
  if (!s || !chair || s.busy?.wrapping) return
  const id = s.id
  const busy = () => {
    S.busy = { who: chair.id, at: now(), wrapping: true }
    save()
    changed()
  }
  busy()
  const members = inRoom()
  const model = chairModel()
  try {
    const drew = await drawDataModel(model, hooks)
    if (!S || S.id !== id) return
    busy()
    // What this session already has on the Proposals, from the Proposals: never added twice.
    const mine = sessionProposals()
    const filed = mine.filter((p) => p.status !== 'dismissed').map((p) => p.title)
    const dismissed = mine.filter((p) => p.status === 'dismissed').map((p) => p.title)
    const out = await runModel({
      who: chair.name,
      model,
      schema: WRAP_SCHEMA,
      budget: BUDGET.wrap,
      prompt: `You are ${label(chair)}, and you chaired a design session in the ship's Holodeck on ${short(S.repo)} about "${S.topic}". Sum it up for the captain.

The people in the room and the heads they work under: ${members.map((m) => `${label(m)} (${HEADS[m.head]}, head id ${m.head})`).join('; ')}.

Boards drawn, with each one's latest drawing:\n\n${boardsWithHtml()}
${storiesBrief() ? `\nThe stories as last drafted on the board for the captain (keep them unless the conversation since changed them):\n${storiesBrief()}\n` : ''}
The whole conversation:\n\n${transcript(200)}

Write only what was actually said and agreed. The summary is about the design: what was designed and where it landed. Do not count, list or announce stories in it: the room is told what was filed separately.

${STORY_RULES}

Describe every board in boards_text, from its drawing.${filed.length ? `

These stories from this session are already on the Proposals: ${filed.map((t) => `"${t}"`).join('; ')}. Do not list them again, even reworded; list only stories that are not among them. Give every one of them its decisions and boards in attach.` : ''}${dismissed.length ? `\n\nThe captain dismissed these, so do not propose them again: ${dismissed.map((t) => `"${t}"`).join('; ')}.` : ''}`
    })
    if (!S || S.id !== id) return
    const { file, dir, files } = writeNote(out)
    const texts = out.boards_text || []
    const designFor = (x) => ({ session: S.id, topic: S.topic, date: S.startedAt.slice(0, 10), note: dir, decisions: (x.decisions || []).map(String).filter(Boolean), boards: attached(x.boards, files, texts) })
    const stories = (out.stories || []).map(cleanStory).filter((x) => x.title)
    const added = stories.length ? addProposals(S.repo, stories.map((x) => ({ title: x.title, why: `${x.why} ${tag(S.topic)}`, criteria: x.criteria, design: designFor(x) })), 'holodeck', filed) : []
    const fresh = new Set(added.map((p) => p.title))
    const extra = stories.filter((x) => x.added && fresh.has(x.title)).map((x) => x.title)
    // Every story of this session that is still open gets the design: those listed in attach,
    // and those the model listed again although they were filed (added skipped them).
    const again = [...stories.filter((x) => !fresh.has(x.title)), ...(out.attach || [])] // attach last: what it names wins
    const reattached = attachDesign(S.repo, again.map((x) => ({ title: x.title, design: designFor(x) })))
    S.filed = [...new Set([...filed, ...added.map((p) => p.title)])]
    // The heads are told, on the crew board, without a word said: only the room talks here.
    for (const h of out.for_heads || []) {
      if (!(h.head in HEADS) || !String(h.says || '').trim()) continue
      try {
        postNote({ from: h.head, to: 'you', kind: 'finding', repo: S.repo, says: `From the Holodeck session "${S.topic}": ${h.says}`.slice(0, 1000), quiet: true })
      } catch {}
    }
    // Written up in the room is approved: every story of this session still waiting on the
    // Proposals becomes a GitHub issue now, in the order to build them, with its design.
    // Not queued: the pipeline starts on them when you queue them.
    if (S.id !== id) return
    const order = [...added.map((p) => p.id), ...sessionProposals().filter((p) => p.status === 'open' && !fresh.has(p.title)).map((p) => p.id)]
    const made = [] // { id, issue, url } or { id, error }
    for (const pid of order) {
      if (!approver) break
      try {
        const done = await approver(S.repo, pid)
        made.push({ id: pid, issue: done.issue, url: done.url })
      } catch (error) {
        made.push({ id: pid, error: String(error.message).split('\n')[0].slice(0, 200) })
      }
      if (!S || S.id !== id) return
    }
    // The Stories tab: each story of this session, and what became of it.
    const now_ = new Set(made.filter((x) => x.issue).map((x) => x.id))
    const failed = made.filter((x) => x.error)
    const ours = sessionProposals().filter((p) => p.status !== 'dismissed')
    const item = (p) => ({
      title: p.title,
      why: String(p.why || '').replace(tag(S.topic), '').trim(),
      criteria: p.criteria || [],
      decisions: p.design?.decisions || [],
      boards: (p.design?.boards || []).map((b) => b.title),
      added: stories.some((x) => x.added && x.title === p.title),
      state: p.status === 'approved' ? 'issue' : 'waiting',
      issue: p.issue || null,
      url: p.url || '',
      earlier: !fresh.has(p.title) && !now_.has(p.id)
    })
    // In build order, as the chair gave it; any the chair left out keep their place after.
    const rank = new Map((out.build_order || []).map((t, i) => [String(t).trim().toLowerCase(), i]))
    const listed = [...order.map((pid) => ours.find((p) => p.id === pid)).filter(Boolean), ...ours.filter((p) => !order.includes(p.id))]
    const built = listed.map((p, i) => [p, rank.get(p.title.toLowerCase()) ?? rank.size + i]).sort((a, b) => a[1] - b[1]).map(([p]) => p)
    // Two stories or more get an epic over them, in build order; one made before is kept up to date.
    const numbers = built.filter((p) => p.status === 'approved' && p.issue).map((p) => p.issue)
    let epic = null
    let epicError = ''
    if (epicMaker && (S.epic || numbers.length >= 2)) {
      const title = String(S.epic?.title || out.epic_title || S.topic).trim().slice(0, 120)
      try {
        const done = await epicMaker(S.repo, { number: S.epic?.issue || null, title, issues: numbers, body: epicBody({ topic: S.topic, summary: out.summary, decisions: out.decisions || [], boards: S.boards.map((b) => b.title), issues: numbers }) })
        if (!S || S.id !== id) return
        epic = { made: !S.epic }
        S.epic = { issue: done.issue, url: done.url, title, stories: numbers.length }
      } catch (error) {
        if (!S || S.id !== id) return
        epicError = String(error.message).split('\n')[0].slice(0, 200)
      }
    }
    S.stories = { at: now(), wrapped: true, epic: S.epic || null, items: built.map(item) }
    S.wrap = { at: now(), file, summary: out.summary, decisions: out.decisions || [], open: out.open_questions || [], stories: added.map((p) => p.title), heads: (out.for_heads || []).map((h) => HEADS[h.head]).filter(Boolean) }
    const story = (n) => `${n} ${n === 1 ? 'story' : 'stories'}`
    const issues = made.filter((x) => x.issue).map((x) => `#${x.issue}`)
    const titleOf = (pid) => ours.find((p) => p.id === pid)?.title || 'a story'
    // What was filed is said from what was done, not from what the model thought it would do.
    say(
      chair.id,
      [
        out.summary,
        issues.length
          ? `${story(issues.length)} ${issues.length === 1 ? 'is' : 'are'} now ${issues.length === 1 ? 'an issue' : 'issues'} on ${short(S.repo)}: ${issues.join(', ')}, with the boards they need. They are not queued; queue them when you want the pipeline to start.`
          : approver
            ? 'No new stories: everything agreed is already an issue.'
            : added.length
              ? `${story(added.length)} ${added.length === 1 ? 'is' : 'are'} on ${short(S.repo)}'s Proposals.`
              : '',
        failed.length ? `${failed.map((x) => `"${titleOf(x.id)}"`).join(' and ')} stayed on the Proposals: ${failed[0].error}` : '',
        epic?.made
          ? `Epic #${S.epic.issue}, "${S.epic.title}", holds all ${S.epic.stories} in build order: queue it to build them one after another, or queue a story on its own.`
          : epic && issues.length
            ? `Epic #${S.epic.issue} now lists all ${S.epic.stories}, in build order.`
            : '',
        epicError ? `The epic was not made: ${epicError}` : '',
        extra.length ? `I added ${extra.map((t) => `"${t}"`).join(' and ')}, to cover ${extra.length === 1 ? 'a decision no story covered' : 'decisions no story covered'}.` : '',
        drew ? `The ${drew.toLowerCase()} is on the board and goes with them.` : '',
        reattached.length ? `The design went with the ${story(reattached.length)} filed before.` : ''
      ]
        .filter(Boolean)
        .join(' ')
    )
    say('computer', 'The design note is saved. The stories are on the Stories tab.')
  } catch (error) {
    if (!S || S.id !== id) return
    say('computer', '', { error: String(error.message).split('\n')[0] })
  }
  if (S && S.id === id) {
    S.busy = null
    save()
  }
  changed()
}

/** The design note: markdown, with each board's latest version beside it as HTML. Returns where, and each board's file by its id. */
function writeNote(out) {
  const dir = path.join(NOTES_DIR, slug(short(S.repo)), `${S.startedAt.slice(0, 10)}-${slug(S.topic)}`)
  mkdirSync(dir, { recursive: true })
  const files = {}
  const boards = S.boards.map((b) => {
    const file = `${slug(b.title) || b.id}.html`
    writeFileSync(path.join(dir, file), b.versions[b.at].html)
    files[b.id] = file
    return { title: b.title, file, why: b.versions[b.at].why }
  })
  const described = (b) => out.boards_text?.find((x) => boardByWords(x.title, [{ title: b.title }]))?.text
  const list = (items) => (items?.length ? items.map((x) => `- ${x}`).join('\n') : '- None.')
  const text = `# ${S.topic}

${short(S.repo)} · Holodeck session, ${S.startedAt.slice(0, 10)}

${out.summary}

## Decisions

${list(out.decisions)}

## Open questions

${list(out.open_questions)}

## Boards

${boards.length ? boards.map((b) => `- [${b.title}](${b.file}): ${b.why}${described(b) ? `\n\n  ${described(b).replace(/\n/g, '\n  ')}` : ''}`).join('\n') : '- None drawn.'}

## Stories

${
  out.stories?.length
    ? out.stories
        .map(
          (x) =>
            `### ${x.title}\n\n${x.why}${x.added ? '\n\n_Added by the chair to cover a decision._' : ''}\n\n${x.criteria.map((c) => `- [ ] ${c}`).join('\n')}${x.decisions?.length ? `\n\nDecisions it builds:\n${x.decisions.map((d) => `- ${d}`).join('\n')}` : ''}${x.boards?.length ? `\n\nBoards: ${x.boards.join(', ')}` : ''}`
        )
        .join('\n\n')
    : 'None agreed.'
}

## Transcript

${S.messages.filter((x) => x.text).map((x) => `**${whoName(x.from)}:** ${x.text}`).join('\n\n')}
`
  const file = path.join(dir, 'note.md')
  writeFileSync(file, text)
  return { file, dir, files }
}

export const notesExist = () => existsSync(NOTES_DIR)
