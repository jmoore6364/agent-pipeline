// Ship's comms: run everything by talking to the ship, typed now and spoken later.
//
// What you say is matched first against a few plain forms ("show peach", "stop the
// coin-op runner", "merge dojo 809"), which answer at once. Anything else goes to a
// first officer agent that knows the ship's state and answers with commands. Every
// command goes through the same routes as the UI's buttons, with your authority:
// commands are yours, not the crew's. Anything that cannot be undone is read back
// first and waits for "confirm".
import path from 'node:path'
import { HOME, agentEnv, readJson, record, runAsync, takeSlot, writeJson } from './core.mjs'
import { closest, wakeOf } from './hearing.mjs'

const FILE = path.join(HOME, 'command.json')
const KEEP = 200
const CONFIRM_MS = 3 * 60_000

export const SCREENS = ['bridge', 'system', 'deck', 'queue', 'approvals', 'agents', 'crew', 'skills', 'memory', 'proposals', 'usage', 'evals', 'runs', 'limits', 'screen', 'holodeck']

/**
 * What can be done by command. `risk: 'confirm'` is read back and waits for a yes.
 * `call` turns arguments into a route of the server's own API; `view` is done by the
 * page itself (switching screens).
 */
export const COMMANDS = {
  open: {
    help: 'Show a screen, or a system (repo): { screen, repo? }',
    view: (a) => ({ screen: SCREENS.includes(a.screen) ? a.screen : a.repo ? 'system' : 'bridge', repo: a.repo || null })
  },
  'holodeck-start': {
    help: 'Open a design session in the Holodeck: the design panel (architect, systems engineer, senior engineer, designer, product lead) works through a topic on a system with the captain: { repo, topic }',
    call: (a) => ['/api/holodeck/start', { repo: a.repo, topic: a.topic }],
    view: () => ({ screen: 'holodeck' }),
    said: (a) => `Opening the Holodeck on ${short(a.repo)}: ${a.topic}. The panel is gathering.`
  },
  'holodeck-open': {
    help: 'Show a past Holodeck session read-only (its boards, conversation and decisions): the newest on a system, or the newest whose topic matches: { repo?, topic? }',
    call: (a) => ['/api/holodeck/past', { action: 'open', repo: a.repo, topic: a.topic }],
    view: () => ({ screen: 'holodeck' }),
    said: (a, ship, done) => `On screen: "${done?.topic}" from ${String(done?.startedAt || '').slice(0, 10)}.`
  },
  'holodeck-resume': {
    help: 'Resume a past Holodeck session, so the panel carries on where it stopped: the newest on a system, or the newest whose topic matches: { repo?, topic? }',
    call: (a) => ['/api/holodeck/past', { action: 'resume', repo: a.repo, topic: a.topic }],
    view: () => ({ screen: 'holodeck' }),
    said: (a, ship, done) => `Resuming "${done?.topic}". The panel is back.`
  },
  'holodeck-vr': {
    help: 'Go into VR in the Holodeck (the captain still presses Enter VR: the browser opens a headset only on a press), or come out of it back to the flat screen: { leave?: boolean }',
    view: (a) => ({ screen: 'holodeck', vr: a.leave ? 'leave' : 'enter' }),
    said: (a) => (a.leave ? 'Leaving VR. The Holodeck is on the flat screen.' : 'Press Enter VR to go in.')
  },
  'holodeck-end': {
    help: 'End the Holodeck session that is open; it is kept among the past ones: {}',
    call: () => ['/api/holodeck/end', {}],
    said: () => 'The Holodeck session is closed. It is kept among the past sessions.'
  },
  'runner-start': {
    help: "Start a system's runner: { repo }",
    call: (a) => ['/api/runner', { repo: a.repo, action: 'start' }],
    said: (a) => `Starting the ${short(a.repo)} runner.`
  },
  'runner-stop': {
    help: "Stop a system's runner: { repo }",
    risk: 'confirm',
    readback: (a) => `Stop the ${short(a.repo)} runner? Stories it is building stop where they are and continue when it starts again.`,
    call: (a) => ['/api/runner', { repo: a.repo, action: 'stop' }],
    said: (a) => `The ${short(a.repo)} runner is stopped.`
  },
  queue: {
    help: 'Queue a story for the agents: { repo, issue }',
    call: (a) => ['/api/queue', { repo: a.repo, issue: a.issue, queued: true }],
    said: (a) => `${short(a.repo)} #${a.issue} is queued.`
  },
  unqueue: {
    help: 'Take a story out of the queue: { repo, issue }',
    call: (a) => ['/api/queue', { repo: a.repo, issue: a.issue, queued: false }],
    said: (a) => `${short(a.repo)} #${a.issue} is out of the queue.`
  },
  merge: {
    help: "Merge an open pull request: the pipeline's are approved and merged, others (Dependabot's, people's) merged as their system's screen does. When GitHub's requirements are not met yet, it merges once they are: { repo, number }",
    risk: 'confirm',
    readback: (a, ship) => {
      const pr = ship.repos.find((r) => r.name === a.repo)?.prs.find((p) => p.number === a.number)
      const who = pr && pr.from !== 'pipeline' ? ` from ${pr.from === 'dependabot' ? 'Dependabot' : pr.from || 'someone else'}` : ''
      const checks = { passing: ' Its checks pass.', failing: ' Its checks are failing.', running: ' Its checks are still running, so it merges when they pass.', none: ' It has no checks.' }[pr?.checks] || ''
      return `Merge ${short(a.repo)} #${a.number}${pr ? `, "${pr.title}"` : ''}${who}${pr?.into ? ` into ${pr.into}` : ''}?${pr?.held ? ` It is held: ${pr.held}.` : ''}${checks} Merging cannot be undone.`
    },
    call: (a) => (a.pipeline ? ['/api/approvals', { repo: a.repo, number: a.number, action: 'approve' }] : ['/api/merge', { repo: a.repo, number: a.number }]),
    said: (a, ship, done) => {
      const how = typeof done === 'string' ? done : done?.how
      return how === 'waiting' ? `${short(a.repo)} #${a.number} will merge once GitHub's requirements are met.` : `${short(a.repo)} #${a.number} is merged.`
    }
  },
  'send-back': {
    help: 'Send a pull request back to the agents with a note: { repo, number, note }',
    risk: 'confirm',
    readback: (a) => `Send ${short(a.repo)} #${a.number} back with the note "${a.note}"? The pull request is closed and its stories are queued again.`,
    call: (a) => ['/api/approvals', { repo: a.repo, number: a.number, action: 'send-back', note: a.note }],
    said: (a) => `${short(a.repo)} #${a.number} is sent back.`
  },
  'dependabot-bring': {
    help: "Bring Dependabot pull requests that are aimed at production over to the development branch (promoteFrom), as one new pull request into it; the originals are closed: { repo, numbers }",
    risk: 'confirm',
    readback: (a, ship) => {
      const repo = ship.repos.find((r) => r.name === a.repo)
      const list = a.numbers.map((n) => `#${n}`).join(', ')
      const title = a.numbers.length === 1 ? repo?.prs.find((p) => p.number === a.numbers[0])?.title : ''
      return `Bring ${short(a.repo)} ${list}${title ? `, "${title}",` : ''} to ${repo.promoteFrom}? A pull request into ${repo.promoteFrom} is opened, and ${a.numbers.length === 1 ? 'the original is' : 'the originals are'} closed.`
    },
    call: (a) => ['/api/dependabot', { repo: a.repo, action: 'bring', numbers: a.numbers }],
    said: (a, ship) => `Bringing ${short(a.repo)} ${a.numbers.map((n) => `#${n}`).join(', ')} to ${ship.repos.find((r) => r.name === a.repo)?.promoteFrom}. Its progress is in the Release panel on ${short(a.repo)}'s screen.`
  },
  preview: {
    help: "Run a pull request (or the base branch, without number) to try it: { repo, number? }",
    call: (a) => ['/api/previews', { action: 'launch', repo: a.repo, pr: a.number || null }],
    said: (a) => `Starting ${a.number ? `#${a.number}` : 'the base branch'} of ${short(a.repo)}. The first start takes a few minutes.`
  },
  'crew-approve': {
    help: 'Approve something a crew agent asked for: { id }',
    risk: 'confirm',
    readback: (a, ship) => `Approve "${ship.crewAsks.find((x) => x.id === a.id)?.text || a.id}"?`,
    call: (a) => ['/api/crew', { action: 'decide', id: a.id, approve: true }],
    said: () => 'Approved.'
  },
  'crew-decline': {
    help: 'Decline something a crew agent asked for: { id }',
    call: (a) => ['/api/crew', { action: 'decide', id: a.id, approve: false }],
    said: () => 'Declined.'
  },
  'crew-ask': {
    help: 'Pass a message to a crew agent, who answers in its own chat on the Deck: { agent, text }',
    call: (a) => ['/api/crew', { action: 'chat', id: a.agent, text: a.text }],
    said: (a) => `Passed to ${a.agent}. Its answer will be on the Deck.`
  },
  'crew-switch': {
    help: 'Switch the crew on or off: { on }',
    risk: 'confirm',
    readback: (a) => (a.on ? 'Switch the crew on? They wake on their own and act within their permissions.' : 'Switch the crew off?'),
    call: (a) => ['/api/crew', { action: 'switch', on: Boolean(a.on) }],
    said: (a) => `The crew is ${a.on ? 'on' : 'off'}.`
  },
  model: {
    help: 'Change the model every pipeline agent runs on: { model }',
    risk: 'confirm',
    readback: (a) => `Switch every pipeline agent to ${a.model}?`,
    call: (a) => ['/api/settings', { model: a.model }],
    said: (a) => `Agents now run on ${a.model}.`
  },
  scout: {
    help: 'Send the scout to look for new proposals in a system: { repo }',
    call: (a) => ['/api/scout', { repo: a.repo }],
    said: (a) => `The scout is looking at ${short(a.repo)}.`
  }
}

const short = (name = '') => String(name).split('/').pop()

// ---------------------------------------------------------------- words

/** Wake words and the like, taken off the front of what was said. */
export const stripWake = (text) => {
  const said = String(text || '').trim()
  const woke = wakeOf(said)
  return (woke ? woke.rest : said).replace(/^(bridge|ship)\b[\s,.:!-]*/i, '').trim()
}

/** Each crew member's station on the Deck, so "science" means Triage. Crew added later have none. */
export const STATIONS = { 'crew-lead': 'First officer', steward: 'Operations', 'base-keeper': 'Engineering', 'setup-doctor': 'Systems', triage: 'Science' }

const YES = /^(yes|yeah|yep|confirm(ed)?|do it|go ahead|affirmative|make it so|engage|proceed)\b/i
const NO = /^(no|nope|cancel|abort|belay that|never ?mind|stop that)\b/i

/** The system a word names: its short name, ignoring case, dashes and spaces ("coin op" is coin-op). */
export function repoByWord(word, repos) {
  // By sound-alike, since speech comes spelled as it sounded: "musicians" is Musicianist.
  const name = closest(word, repos.map((r) => short(r.name)))
  return name ? repos.find((r) => short(r.name) === name) || null : null
}

const SCREEN_WORDS = { 'big screen': 'screen', big: 'screen', main: 'screen', viewscreen: 'screen', 'main screen': 'screen', screen: 'screen', bridge: 'bridge', deck: 'deck', crew: 'crew', queue: 'queue', approvals: 'approvals', agents: 'agents', chats: 'agents', skills: 'skills', memory: 'memory', proposals: 'proposals', usage: 'usage', evals: 'evals', runs: 'runs', limits: 'limits', settings: 'limits', holodeck: 'holodeck', 'holo deck': 'holodeck', 'design room': 'holodeck' }

/**
 * The plain forms, matched without asking an agent. Returns { id, args } or null.
 * Kept deliberately narrow: anything unusual goes to the first officer.
 */
export function quickMatch(text, repos) {
  const t = text.toLowerCase().replace(/[.!?]+$/, '').replace(/\s+/g, ' ').trim()
  let m
  // A name alone ("the deck", "peach", "big screen") is a place to go.
  if ((m = /^(?:the |my )?([a-z0-9 -]+?)(?: screen| system| page)?(?: please)?$/.exec(t)) && t.split(' ').length <= 3) {
    if (SCREEN_WORDS[m[1]]) return { id: 'open', args: { screen: SCREEN_WORDS[m[1]] } }
    const repo = repoByWord(m[1], repos)
    if (repo) return { id: 'open', args: { screen: 'system', repo: repo.name } }
  }
  // VR in the Holodeck: "enter VR", "leave virtual reality". Whisper writes VR as "VR", "V.R." or "vr".
  const vr = t.replace(/\bv\.? ?r\b\.?/g, 'vr').replace(/virtual reality/g, 'vr')
  if (/^(?:enter|go into|go in to|start|open|switch to|put me in)(?: the)? vr(?: mode)?$|^vr(?: mode)? on$/.test(vr)) return { id: 'holodeck-vr', args: {} }
  if (/^(?:leave|exit|quit|close|end|get out of|stop|switch off|take me out of)(?: the)? vr(?: mode)?$|^vr(?: mode)? off$|^(?:back to |switch to )?(?:the )?flat(?: screen| view)?$/.test(vr)) return { id: 'holodeck-vr', args: { leave: true } }
  // A past Holodeck session: "open the last Holodeck session on coin-op", "resume the launcher session".
  if (/\bsession$|\bsession (?:on|for|in|about)\b/.test(t) && (m = /^(open|show|resume|continue|pick up|reopen)(?: the| my)? (.*?)\s*session(?: (?:on|for|in) ([a-z0-9 -]+?))?(?:(?:,| about)\s*(.+))?$/.exec(t))) {
    const words = m[2].replace(/\b(last|latest|previous|past|holodeck|holo deck|design)\b/g, '').trim()
    const repo = m[3] ? repoByWord(m[3], repos) : null
    if (m[3] && !repo) return null
    const topic = [words, m[4]].filter(Boolean).join(' ').trim()
    return { id: /resume|continue|pick up/.test(m[1]) ? 'holodeck-resume' : 'holodeck-open', args: { ...(repo ? { repo: repo.name } : {}), ...(topic ? { topic } : {}) } }
  }
  if ((m = /^(?:show|open|see|view|display|bring up|pull up|put up|go to|switch to|on screen|take me to|take us to)(?: me| us)?(?: the)? ([a-z0-9 -]+?)(?: screen| system| page)?(?: on screen| please)?$/.exec(t))) {
    if (SCREEN_WORDS[m[1]]) return { id: 'open', args: { screen: SCREEN_WORDS[m[1]] } }
    const repo = repoByWord(m[1], repos)
    if (repo) return { id: 'open', args: { screen: 'system', repo: repo.name } }
    const screen = closest(m[1], Object.keys(SCREEN_WORDS))
    if (screen) return { id: 'open', args: { screen: SCREEN_WORDS[screen] } }
    return null
  }
  if ((m = /^(?:open (?:the |a )?(?:holodeck|holo deck)|(?:start |open |begin )?(?:a |the )?(?:holodeck|holo deck|design) session)(?: on| for| with| in)? ([a-z0-9 -]+?)(?:[:,]| about| on| for| to discuss| topic)\s*(.+)$/.exec(t))) {
    const repo = repoByWord(m[1], repos)
    return repo ? { id: 'holodeck-start', args: { repo: repo.name, topic: m[2].trim() } } : null
  }
  if ((m = /^(start|stop) (?:the )?([a-z0-9 -]+?) runner$/.exec(t)) || (m = /^(start|stop) (?:the )?runner (?:on|for|in) ([a-z0-9 -]+)$/.exec(t))) {
    const repo = repoByWord(m[2], repos)
    return repo ? { id: m[1] === 'start' ? 'runner-start' : 'runner-stop', args: { repo: repo.name } } : null
  }
  if ((m = /^(?:merge|approve) ([a-z0-9 -]+?) (?:pr |pull request |number )?#?(\d+)$/.exec(t))) {
    const repo = repoByWord(m[1], repos)
    return repo ? { id: 'merge', args: { repo: repo.name, number: Number(m[2]) } } : null
  }
  if ((m = /^(un)?queue ([a-z0-9 -]+?) (?:story |issue |number )?#?(\d+)$/.exec(t))) {
    const repo = repoByWord(m[2], repos)
    return repo ? { id: m[1] ? 'unqueue' : 'queue', args: { repo: repo.name, issue: Number(m[3]) } } : null
  }
  if ((m = /^(?:bring|move|take) ([a-z0-9 -]+?) (?:pr |pull request |number )?#?(\d+) (?:over )?(?:to|into|onto) ([a-z0-9-]+)(?: branch)?$/.exec(t))) {
    const repo = repoByWord(m[1], repos)
    return repo ? { id: 'dependabot-bring', args: { repo: repo.name, numbers: [Number(m[2])], to: m[3] } } : null
  }
  if ((m = /^(?:try|preview|run) ([a-z0-9 -]+?) (?:pr |pull request |number )?#?(\d+)$/.exec(t))) {
    const repo = repoByWord(m[1], repos)
    return repo ? { id: 'preview', args: { repo: repo.name, number: Number(m[2]) } } : null
  }
  return null
}

// ---------------------------------------------------------------- the conversation

export const readComms = () => {
  const c = readJson(FILE, { messages: [], pending: null, busy: null })
  // A first officer that was thinking in a server that has since stopped will never answer.
  if (c.busy && c.busy.pid !== process.pid) c.busy = null
  return c
}
const saveComms = (c) => writeJson(FILE, { ...c, messages: c.messages.slice(-KEEP) })

/** For the page: the recent messages, what waits for a yes, and whether the first officer is thinking. */
export function commsState() {
  const c = readComms()
  const pending = c.pending && Date.parse(c.pending.at) > Date.now() - CONFIRM_MS ? c.pending : null
  return { messages: c.messages.slice(-40), pending, busy: Boolean(c.busy && Date.parse(c.busy.at) > Date.now() - 5 * 60_000) }
}

/** Checks a command's arguments against the ship, so a mistyped repo or number fails with a sentence. */
function check(cmd, ship) {
  const spec = COMMANDS[cmd.id]
  if (!spec) throw new Error(`I do not know how to ${cmd.id}.`)
  const a = { ...(cmd.args || {}) }
  if (('repo' in a && (a.repo != null || !/^holodeck-(open|resume)$/.test(cmd.id))) || /runner|queue|merge|send-back|preview|scout|dependabot/.test(cmd.id)) {
    const repo = ship.repos.find((r) => r.name === a.repo) || repoByWord(a.repo, ship.repos)
    if (!repo && cmd.id !== 'open') throw new Error(`There is no system called ${a.repo || '(none given)'}.`)
    if (repo) a.repo = repo.name
  }
  for (const k of ['number', 'issue']) if (k in a && a[k] != null) a[k] = Number(a[k])
  if (cmd.id === 'holodeck-start' && !String(a.topic || '').trim()) throw new Error('What should the session be about?')
  if (cmd.id === 'holodeck-end' && !ship.holodeck?.open) throw new Error('No Holodeck session is open.')
  if (cmd.id === 'send-back') {
    const pr = ship.repos.find((r) => r.name === a.repo)?.prs.find((p) => p.number === a.number && p.from === 'pipeline')
    if (!pr) throw new Error(`${short(a.repo)} has no open pull request #${a.number} from the pipeline.`)
  }
  if (cmd.id === 'merge') {
    const repo = ship.repos.find((r) => r.name === a.repo)
    const pr = repo?.prs.find((p) => p.number === a.number)
    if (!pr) throw new Error(`${short(a.repo)} has no open pull request #${a.number}.`)
    // Production only changes by promoting: an update aimed at it is brought to the development branch instead.
    if (repo.promoteFrom && pr.from === 'dependabot' && pr.into && pr.into !== repo.promoteFrom) {
      throw new Error(`${short(a.repo)} #${a.number} is aimed at ${pr.into}, which only changes by promoting ${repo.promoteFrom}. Say "bring ${short(a.repo)} ${a.number} to ${repo.promoteFrom}" instead.`)
    }
    a.pipeline = pr.from === 'pipeline' || !pr.from
  }
  if (cmd.id === 'dependabot-bring') {
    const repo = ship.repos.find((r) => r.name === a.repo)
    if (!repo.promoteFrom) throw new Error(`${short(a.repo)} has no development branch to bring updates to: release.promoteFrom is not set in its config.`)
    if (a.to && a.to !== repo.promoteFrom) throw new Error(`${short(a.repo)} brings updates to ${repo.promoteFrom}, not ${a.to}.`)
    a.numbers = [...new Set([].concat(a.numbers ?? a.number).map(Number))]
    delete a.number
    delete a.to
    for (const n of a.numbers) {
      const pr = repo.prs.find((p) => p.number === n)
      if (!pr || pr.from !== 'dependabot') throw new Error(`${short(a.repo)} has no open Dependabot pull request #${n}.`)
      if (pr.into === repo.promoteFrom) throw new Error(`${short(a.repo)} #${n} is already aimed at ${repo.promoteFrom}.`)
    }
    if (!a.numbers.length) throw new Error('Which pull requests?')
  }
  if (cmd.id === 'send-back' && !String(a.note || '').trim()) throw new Error('Say what to change: the agents get your note.')
  return { id: cmd.id, args: a }
}

/**
 * Runs a checked command. `dispatch(path, body)` is the server's own route, so a
 * command does exactly what the button does. Returns what to say and, for a screen,
 * where the page should go.
 */
async function execute(cmd, ship, dispatch) {
  const spec = COMMANDS[cmd.id]
  if (spec.view && !spec.call) return { said: spec.said ? spec.said(cmd.args) : '', view: spec.view(cmd.args) }
  const [route, body] = spec.call(cmd.args)
  const done = await dispatch(route, body)
  return { said: spec.said(cmd.args, ship, done), ...(spec.view ? { view: spec.view(cmd.args) } : {}) }
}

/**
 * One thing said to the ship. `ship` is a compact picture of the ship (see shipPicture),
 * `dispatch` runs a route, `ask` asks the first officer (an agent) when no plain form fits.
 * Answers at once for confirmations and plain forms; the agent's answer is saved when it comes.
 */
export async function hear(raw, { ship, dispatch, ask, officer = 'First officer' }) {
  const text = stripWake(raw).slice(0, 2000)
  if (!text) return { said: 'Listening.' }
  const c = readComms()
  const now = () => new Date().toISOString()
  // Word for word what the ship said a moment ago is the ship's reply coming back, from a page or a
  // speaker, never the captain: acting on it would answer itself for ever.
  const flat = wordsOf(text).join(' ')
  if (flat.split(' ').length > 2 && c.messages.some((m) => m.from === 'ship' && Date.parse(m.at) > Date.now() - 60_000 && wordsOf(m.text).join(' ') === flat)) {
    return { text: '', echo: true, quiet: true }
  }
  c.messages.push({ from: 'you', text, at: now() })
  const reply = (entry) => {
    const msg = { from: 'ship', who: officer, at: now(), ...entry }
    c.messages.push(msg)
    saveComms(c)
    return msg
  }

  // A yes or no answers what is waiting, if anything is.
  const pending = c.pending && Date.parse(c.pending.at) > Date.now() - CONFIRM_MS ? c.pending : null
  if (pending && YES.test(text)) {
    c.pending = null
    try {
      const done = await execute(pending.command, ship, dispatch)
      return reply({ text: done.said, view: done.view, did: [pending.command.id] })
    } catch (error) {
      return reply({ text: `That did not work: ${firstLine(error)}`, error: true })
    }
  }
  if (pending && NO.test(text)) {
    c.pending = null
    return reply({ text: 'Cancelled.' })
  }
  if (!pending && (YES.test(text) || NO.test(text)) && text.split(' ').length <= 3) return reply({ text: 'Nothing is waiting for a yes or no.' })

  const quick = quickMatch(text, ship.repos)
  if (quick) return reply(await run([quick], c, ship, dispatch))

  // Anything else: the first officer. Saved now as thinking; the answer is added when it comes.
  if (c.busy && Date.parse(c.busy.at) > Date.now() - 5 * 60_000) {
    // Said once, as a caption, and not kept: it is not worth hearing, or saying again.
    c.messages.pop()
    saveComms(c)
    return { text: 'Still working on the last one. Give me a moment.', quiet: true }
  }
  c.busy = { at: now(), pid: process.pid }
  saveComms(c)
  ;(async () => {
    let entry
    try {
      const out = await ask(text, c.messages.slice(-12, -1), ship)
      const later = readComms()
      later.busy = null
      const ran = await run(out.commands || [], later, ship, dispatch)
      // The officer often says it is opening the screen already: "On screen." after that is noise.
      const extra = ran.text === 'On screen.' && out.reply ? '' : ran.text
      entry = { text: [out.reply, extra].filter(Boolean).join(' '), view: ran.view, did: ran.did, costUsd: out.costUsd }
      later.messages.push({ from: 'ship', who: officer, at: now(), ...entry })
      saveComms(later)
    } catch (error) {
      const later = readComms()
      later.busy = null
      later.messages.push({ from: 'ship', who: officer, at: now(), text: `I could not work that out: ${firstLine(error)}`, error: true })
      saveComms(later)
    }
  })()
  return { thinking: true }
}

/**
 * Carries out commands in order: safe ones at once, and the first that needs a yes is
 * read back and waits; any after it are left for you to ask again.
 */
async function run(commands, c, ship, dispatch) {
  const said = []
  const did = []
  let view = null
  for (let i = 0; i < commands.length; i++) {
    let cmd
    try {
      cmd = check(commands[i], ship)
    } catch (error) {
      said.push(firstLine(error))
      continue
    }
    if (COMMANDS[cmd.id].risk === 'confirm') {
      c.pending = { at: new Date().toISOString(), command: cmd, readback: COMMANDS[cmd.id].readback(cmd.args, ship) }
      said.push(c.pending.readback, 'Say confirm or cancel.')
      if (i < commands.length - 1) said.push('Ask me for the rest once this is settled.')
      break
    }
    try {
      const done = await execute(cmd, ship, dispatch)
      if (done.view) view = done.view
      if (done.said) said.push(done.said)
      did.push(cmd.id)
    } catch (error) {
      said.push(`${cmd.id} did not work: ${firstLine(error)}`)
    }
  }
  // Each line once: two screens opened in one go are not "On screen. On screen."
  return { text: [...new Set(said)].join(' ') || (view ? 'On screen.' : ''), view, did }
}

const firstLine = (error) => String(error?.message || error).split('\n')[0]

/** Words reduced to their letters, for comparing what was heard with what was said. */
const wordsOf = (text) => String(text || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(Boolean)

/** The longest run of `said`, word for word in order, found anywhere in `words`. */
function longestRun(said, words) {
  let best = 0
  for (let i = 0; i < said.length; i++) {
    for (let j = 0; j < words.length; j++) {
      let k = 0
      while (i + k < said.length && j + k < words.length && said[i + k] === words[j + k]) k++
      if (k > best) best = k
    }
  }
  return best
}

/**
 * Whether what was heard is the ship's own voice coming back: a stretch of something the
 * ship (or the Holodeck panel) said in the last minute, word for word and in order, making
 * up nearly all of what was heard. Using the same words is not enough: answering "let's
 * build that epic" to a line about building an epic is you, not an echo. Short commands
 * ("yes", "show peach") are only an echo if the ship said exactly that, and anything you
 * start with a wake word is you, since the ship does not say its own wake words.
 */
export function echoOf(heard, messages, now = Date.now()) {
  const said = wordsOf(heard)
  if (!said.length) return false
  if (/^(computer|captain (to|the) bridge)\b/.test(said.join(' ')) && said.length > 1) return false
  const recent = messages.filter((m) => m.from === 'ship' && Date.parse(m.at) > now - 60_000)
  // The bare wake answer, said by the page itself.
  const lines = [...recent.map((m) => m.text), 'Listening.']
  for (const line of lines) {
    const words = wordsOf(line)
    if (!words.length) continue
    if (said.length <= 2) {
      if (said.join(' ') === words.join(' ')) return true
      continue
    }
    // Whisper may drop or change a word or two of the echo, so nearly all, not every word.
    if (longestRun(said, words) >= Math.max(3, Math.ceil(said.length * 0.8))) return true
  }
  return false
}

// ---------------------------------------------------------------- the first officer

/** Why a pull request is held, in words: each reason once, with the files it is about. */
export function holdText(reasons = []) {
  const byWhy = new Map()
  for (const r of reasons) {
    const why = String(r?.why || r || '').trim()
    if (!why) continue
    if (!byWhy.has(why)) byWhy.set(why, [])
    if (r?.file) byWhy.get(why).push(r.file)
  }
  if (!byWhy.size) return 'held for a look'
  return [...byWhy].map(([why, files]) => (files.length ? `${why} (${files.slice(0, 3).join(', ')}${files.length > 3 ? ` and ${files.length - 3} more` : ''})` : why)).join('; ')
}

/** GitHub's checks on a pull request, in a word: passing, failing, running, or none. */
export function checksOf(rollup = []) {
  if (!rollup?.length) return 'none'
  const words = rollup.map((c) => String(c.conclusion || c.state || c.status || '').toUpperCase())
  if (words.some((w) => ['FAILURE', 'ERROR', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE'].includes(w))) return 'failing'
  if (words.some((w) => ['PENDING', 'IN_PROGRESS', 'QUEUED', 'WAITING', 'EXPECTED', 'REQUESTED', ''].includes(w))) return 'running'
  return 'passing'
}

/** The ship as the first officer sees it: small, so it answers fast. Built from the page's state. */
export function shipPicture(state) {
  return {
    repos: (state.repos || []).map((r) => ({
      name: r.name,
      runner: r.runnerPid ? r.status?.state || 'running' : 'stopped',
      working: (r.status?.work || []).map((w) => `${w.key} ${w.stage || ''}`.trim()),
      queued: (r.issues || []).filter((i) => i.state === 'ready').map((i) => ({ number: i.number, title: i.title })),
      blocked: (r.issues || []).filter((i) => i.state === 'blocked').map((i) => ({ number: i.number, title: i.title })),
      // Every open pull request that is not a draft: the pipeline's with their risk, and the rest (Dependabot, yours, others') as they are.
      prs: (r.prs?.length ? r.prs : r.approvals || []).map((pr) => {
        const p = (r.approvals || []).find((a) => a.number === pr.number)
        const by = /dependabot/i.test(pr.author || '') ? 'dependabot' : pr.author || ''
        return {
          number: pr.number,
          title: pr.title,
          from: p || pr.pipeline ? 'pipeline' : by,
          branch: pr.branch || '', // the pull request's own branch
          checks: pr.checks || 'unknown', // GitHub's checks: passing, failing, running, none
          into: pr.into || '', // the branch it merges into
          ...(p
            ? { stories: (p.stories || []).map((x) => x.number), risk: p.level, held: p.held || p.level === 'held' ? holdText(p.reasons) : '' }
            : {})
        }
      }),
      setupFailure: r.setupFailure?.title || '',
      promoteFrom: r.release?.promoteFrom || null // the development branch, where Dependabot's updates for production are brought
    })),
    crewAsks: (state.crew?.pending || []).map((p) => ({ id: p.id, text: p.text })),
    crew: (state.crew?.agents || []).filter((a) => !a.broken).map((a) => ({ id: a.id, name: a.name, station: STATIONS[a.id] || '' })),
    model: state.settings?.model || '',
    usageTodayUsd: Number((state.today?.costUsd || 0).toFixed(2)),
    // The Holodeck: the design session open now, if any, and the last few that ended.
    holodeck: {
      open: state.holodeck?.session ? { repo: state.holodeck.session.repo, topic: state.holodeck.session.topic, since: state.holodeck.session.startedAt } : null,
      past: (state.holodeck?.past || []).slice(0, 5).map((p) => ({ repo: p.repo, topic: p.topic, date: String(p.startedAt).slice(0, 10), wrappedUp: p.wrapped }))
    }
  }
}

export const ASK_SCHEMA = {
  type: 'object',
  required: ['reply', 'commands'],
  properties: {
    reply: { type: 'string', description: 'What you say back: one to three short spoken sentences.' },
    commands: {
      type: 'array',
      maxItems: 6,
      items: {
        type: 'object',
        required: ['id', 'args'],
        properties: { id: { enum: Object.keys(COMMANDS) }, args: { type: 'object' } }
      }
    }
  }
}

export function askPrompt(text, earlier, ship, officer, { spoken = false } = {}) {
  return `You are ${officer}, the first officer of a ship whose systems are software repositories. Agents build the stories in them (GitHub issues) and open pull requests; the captain, who is talking to you, decides. The captain talks to you by text or by voice on a big screen, so answer like someone speaking: one to three short sentences, no lists, no markdown, numbers said plainly.

You act only through these commands, with the captain's authority. Use the exact repo names from the ship below. Commands marked "confirm" are read back to the captain and wait for a yes; you do not need to ask first yourself.
${Object.entries(COMMANDS).map(([id, c]) => `- ${id}${c.risk === 'confirm' ? ' (confirm)' : ''}: ${c.help}`).join('\n')}
Screens for open: ${SCREENS.join(', ')} (screen is the big screen, for the projector).

The crew below stand at stations on the Deck: when the captain names a station ("science", "engineering", "operations"), they mean the crew member at it, not a system. Ask a crew member something with crew-ask.
${spoken ? `\nThe captain spoke this; it reached you through speech recognition, which mishears names and small words ("musicians" for Musicianist, "see" for "show"). Read it as what they most likely meant, using the names below. When two readings are both likely and the difference matters, ask which they meant, in a few words.\n` : ''}
When the captain asks a question, answer it from the ship below and give no commands. When they ask for something, give the commands and say briefly what you are doing. Showing a screen changes nothing, so when the captain most likely wants to see something, open it without asking ("free the deck" is "view the deck"). For anything that changes something, when it is unclear which system or number they mean, ask instead of guessing. Never invent pull request or story numbers. Each system lists every open pull request that is not a draft; merge works on any of them; send-back only on the pipeline's own (from: pipeline). When asked whether one is ready, answer from its checks and whether it is held; nothing else about it is known. A Dependabot pull request aimed at production (not at the system's promoteFrom) is brought to promoteFrom with dependabot-bring, several at once in one pull request. Write branch, file and system names exactly as they are (story/608-new-alerts, not "story slash 608"): your answer is shown as text and the voice says it aloud by itself.

# The ship now
\`\`\`json
${JSON.stringify(ship).slice(0, 40000)}
\`\`\`
${earlier.length ? `\n# Said just before\n${earlier.map((m) => `${m.from === 'you' ? 'Captain' : officer}: ${m.text}`).join('\n')}\n` : ''}
# The captain says
${text}
`
}

/** Asks the first officer, as a headless agent run that only reads what it is given. */
export async function askOfficer(text, earlier, ship, { model = 'claude-haiku-5-5', officer = 'First officer', spoken = false } = {}) {
  let release = null
  try {
    while (!(release = takeSlot())) await new Promise((r) => setTimeout(r, 1000))
    const args = ['-p', '--output-format', 'json', '--json-schema', JSON.stringify(ASK_SCHEMA), '--permission-mode', 'dontAsk', '--tools', '', '--max-budget-usd', '0.5', '--model', model]
    const result = await runAsync('claude', args, { cwd: HOME, input: askPrompt(text, earlier, ship, officer, { spoken }), baseEnv: agentEnv(), timeoutMs: 3 * 60_000 })
    let parsed
    try {
      parsed = JSON.parse(result.stdout)
    } catch {
      throw new Error(`no answer: ${result.out.trim().split('\n').slice(-1)[0] || 'empty'}`)
    }
    record(parsed.total_cost_usd || 0)
    if (parsed.is_error || !parsed.structured_output) throw new Error(String(parsed.result || parsed.subtype).slice(0, 200))
    return { ...parsed.structured_output, costUsd: parsed.total_cost_usd || 0 }
  } finally {
    release?.()
  }
}
