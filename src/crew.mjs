// The crew: agents that look after the repos themselves rather than build stories.
//
// Each agent is a Markdown file in ~/.agent-pipeline/crew with its settings at the
// top. An agent never holds a permission itself: it answers with the actions it
// wants, and this module checks each against the agent's file and trust level,
// then does it, sends it to Approvals, or refuses it. Agents talk to each other
// only through notes on one board; the scheduler here decides who wakes.
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { HOME, agentEnv, crewMark, ghAsync, pidAlive, readJson, record, repoPaths, repos, runAsync, runnerPid, settings, takeSlot, today, writeJson } from './core.mjs'
import { addEvidence } from './evidence.mjs'
import { addProposals, proposals } from './knowledge.mjs'
import { perUsd, planStop } from './plan-usage.mjs'

export const CREW_DIR = path.join(HOME, 'crew')
const BOARD_FILE = path.join(CREW_DIR, 'board.json')
const PENDING_FILE = path.join(CREW_DIR, 'pending.json')
const STATE_FILE = path.join(CREW_DIR, 'state.json')
const CHATS_DIR = path.join(CREW_DIR, 'chats')

export const TRIGGERS = {
  'base-broken': 'A runner stops on a failing base branch',
  'setup-failed': 'A setup step fails',
  'runner-stopped': 'A runner stops',
  'stale-labels': 'Stories are left marked running',
  'repo-added': 'A repo is added',
  'new-proposals': 'New proposals arrive',
  board: 'A note is addressed to it',
  'every-15m': 'Every 15 minutes',
  hourly: 'Every hour',
  nightly: 'Nightly, 2 am',
  morning: 'Every morning, 7 am'
}

/** What an agent may ask for. Reading and posting notes are always allowed. */
export const ACTIONS = {
  comment: 'Comment on issues',
  'story-note': 'Leave notes for pipeline agents',
  label: 'Label and queue stories',
  propose: 'Add proposals',
  runner: 'Start and stop runners',
  config: 'Suggest pipeline settings',
  fix: 'Fix a broken base branch',
  merge: 'Merge'
}
export const LEVELS = ['never', 'ask', 'allowed']
export const TRUST = ['watch', 'suggest', 'act', 'own']
export const TRUST_INFO = {
  watch: 'Only posts notes. Anything else it wants is written as a note saying what it would have done.',
  suggest: 'Every action waits for you in Approvals.',
  act: 'Allowed actions happen at once; ask-first ones wait for you.',
  own: 'As act, and a base-branch fix it opens is merged once its checks pass, then the runner starts again.'
}
/** How an agent reaches you on Discord: not at all, through the messenger's settings, or at once in its own name. */
export const DISCORD = ['off', 'via-messenger', 'direct']
export const MODELS = ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5', 'claude-fable-5-2']
const NOTE_KINDS = ['finding', 'blocker', 'question', 'hand-off', 'brief', 'answer']
export const NOTES_PER_DAY = 12
const THREAD_LIMIT = 3 // replies before a thread closes
const NOTE_DAYS = 7
const MIN_GAP_MS = 10 * 60 * 1000 // no agent wakes twice within this, whatever happens

// Every action starts at never: one added later is never on until someone allows it.
const perms = (o) => ({ ...Object.fromEntries(Object.keys(ACTIONS).map((k) => [k, 'never'])), ...o })

export const TEMPLATES = {
  steward: {
    name: 'Steward',
    model: 'claude-haiku-5-5',
    wakesOn: ['runner-stopped', 'stale-labels', 'board', 'hourly'],
    repos: ['*'],
    perms: perms({ comment: 'allowed', label: 'allowed', runner: 'ask' }),
    share: 2,
    body: `Watch the runners and the story labels across the repos.

- A story labelled agent:running whose runner is not running was left behind: put it back with agent:ready.
- A runner that stopped: read the end of its log and say why in one note. If the reason is outside the code (a usage limit, a crash), ask to start it again.
- A test that fails in one run and passes in another, or fails only in the full run: post a finding for triage with the run ids.
- Do not repeat a note that is already open on the board.`
  },
  'base-keeper': {
    name: 'Base keeper',
    model: 'claude-sonnet-5-5',
    wakesOn: ['base-broken', 'setup-failed', 'nightly'],
    repos: ['*'],
    perms: perms({ comment: 'allowed', propose: 'allowed', config: 'ask', fix: 'allowed' }),
    share: 6,
    body: `Keep each repo's starting branch installing, building and passing its checks, so the runner can start stories.

When a runner stopped because the base branch fails setup or a check (its setupFailure in the context):
- Read the failing output in the run folder the log names, and the files it points at.
- If the fault is in the code (a missing dependency, a type or lint error, a lockfile out of step), ask for a fix: one fix action for the repo, with why. A code agent fixes it on a branch of its own, the pipeline runs the setup and every check on the result, and only then opens a pull request.
- Do not ask for a fix when baseFix shows one already tried for this failure, when a pull request that fixes the base is already open (point to it in a note instead), or when a service is down.
- If the check itself is wrong for this repo (it needs a server that is not running, it picks up end-to-end tests), suggest the settings change instead.
- Otherwise say what is broken and the smallest fix in a blocker note for crew-lead.`
  },
  'setup-doctor': {
    name: 'Setup doctor',
    model: 'claude-sonnet-5-5',
    wakesOn: ['repo-added', 'setup-failed', 'board'],
    repos: ['*'],
    perms: perms({ config: 'ask' }),
    share: 3,
    body: `Read a repo and suggest its pipeline settings (agent-pipeline.config.mjs).

- Every app in the repo needs its install in setup, not only the top folder.
- Services the tests need (a database, a queue) go in services with a check and a start.
- Checks must run without a live server: leave out end-to-end and integration tests that need one, and say so in a comment in the suggestion.
- Answer questions other agents address to you about how a repo is set up.`
  },
  triage: {
    name: 'Triage',
    model: 'claude-haiku-5-5',
    wakesOn: ['new-proposals', 'board', 'morning'],
    repos: ['*'],
    perms: perms({ propose: 'allowed', label: 'ask' }),
    share: 2,
    body: `Keep one ranked view of what is worth doing across the repos.

- Security problems first, then broken flows, then polish.
- Turn findings addressed to you into proposals when they describe real work.
- Post one note for you with the five most important open proposals across all repos and why, unless nothing changed since your last.
- Ask to queue a proposal (label agent:ready) only when it is security work.`
  },
  'crew-lead': {
    name: 'Crew lead',
    model: 'claude-sonnet-5-5',
    wakesOn: ['morning'],
    repos: ['*'],
    perms: perms({ runner: 'ask' }),
    share: 2,
    body: `Write the morning brief: one note for you, short.

- What each repo is doing or waiting on, and what needs you (pull requests to merge, held changes, blocked stories, open questions on the board).
- Plan usage: how much is left this week, and whether the queue fits in it.
- At most three suggestions for today, most valuable first.`
  },
  blank: {
    name: '',
    model: 'claude-haiku-5-5',
    wakesOn: ['morning'],
    repos: ['*'],
    perms: perms({}),
    share: 2,
    body: 'Describe what this agent is responsible for, what it looks at and what it should do about it.'
  }
}

// ---------------------------------------------------------------- agent files

export const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)
const list = (v) => (Array.isArray(v) ? v : String(v || '').split(',')).map((x) => String(x).trim()).filter(Boolean)

/** Parses an agent file: `key: value` and `key: [a, b]` lines between --- fences, then the instructions. */
export function parseAgent(text, id) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text)
  if (!m) throw new Error(`${id}: no settings block at the top.`)
  const meta = {}
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([a-z-]+):\s*(.*)$/.exec(line.trim())
    if (!kv) continue
    const v = kv[2].trim()
    meta[kv[1]] = v.startsWith('[') && v.endsWith(']') ? list(v.slice(1, -1)) : v
  }
  const p = perms({})
  for (const level of LEVELS) for (const a of list(meta[level === 'ask' ? 'ask-first' : level])) if (a in p) p[a] = level
  p.merge = 'never'
  return cleanAgent({
    id,
    name: meta.name || id,
    model: meta.model,
    wakesOn: list(meta['wakes-on']),
    repos: list(meta.repos),
    perms: p,
    share: Number(String(meta['usage-share'] || '').replace('%', '')),
    trust: meta.trust,
    discord: meta.discord,
    enabled: meta.enabled !== 'false',
    body: m[2].trim()
  })
}

export function formatAgent(a) {
  const by = (level) => Object.keys(ACTIONS).filter((k) => a.perms[k] === level)
  return [
    '---',
    `name: ${a.name}`,
    `model: ${a.model}`,
    `wakes-on: [${a.wakesOn.join(', ')}]`,
    `repos: [${a.repos.join(', ')}]`,
    `allowed: [${by('allowed').join(', ')}]`,
    `ask-first: [${by('ask').join(', ')}]`,
    `never: [${by('never').join(', ')}]`,
    `usage-share: ${a.share}%`,
    `trust: ${a.trust}`,
    `discord: ${a.discord}`,
    `enabled: ${a.enabled}`,
    '---',
    '',
    a.body.trim(),
    ''
  ].join('\n')
}

/** Fills in and checks an agent; throws with a sentence a person can act on. */
export function cleanAgent(a) {
  const name = String(a.name || '').trim().slice(0, 60)
  if (!name) throw new Error('Give the agent a name.')
  const id = a.id || slug(name)
  if (!id) throw new Error('The name needs at least one letter or digit.')
  const wakesOn = list(a.wakesOn).filter((t) => t in TRIGGERS)
  const repoNames = list(a.repos)
  const share = Math.round(Number(a.share))
  const p = perms({})
  for (const k of Object.keys(ACTIONS)) if (LEVELS.includes(a.perms?.[k])) p[k] = a.perms[k]
  p.merge = 'never' // nothing in the crew merges
  const body = String(a.body || '').trim()
  if (!body) throw new Error('Say what the agent is responsible for.')
  return {
    id,
    name,
    model: MODELS.includes(a.model) ? a.model : 'claude-haiku-5-5',
    wakesOn,
    repos: repoNames.length ? repoNames : ['*'],
    perms: p,
    share: Number.isFinite(share) ? Math.max(1, Math.min(50, share)) : 2,
    trust: TRUST.includes(a.trust) ? a.trust : 'watch',
    discord: DISCORD.includes(a.discord) ? a.discord : 'via-messenger',
    enabled: a.enabled !== false,
    body: body.slice(0, 8000)
  }
}

const fileOf = (id) => path.join(CREW_DIR, `${slug(id)}.md`)

export function listAgents() {
  if (!existsSync(CREW_DIR)) return []
  const out = []
  for (const f of readdirSync(CREW_DIR).filter((f) => f.endsWith('.md')).sort()) {
    try {
      out.push(parseAgent(readFileSync(path.join(CREW_DIR, f), 'utf8'), f.slice(0, -3)))
    } catch (error) {
      out.push({ id: f.slice(0, -3), name: f.slice(0, -3), broken: error.message })
    }
  }
  return out
}

export const getAgent = (id) => listAgents().find((a) => a.id === id && !a.broken) || null

/** Saves an agent. A new one starts at watch whatever was asked: trust is earned. */
export function saveAgent(input, { isNew = false } = {}) {
  const a = cleanAgent(isNew ? { ...input, id: undefined, trust: 'watch' } : input)
  if (isNew && existsSync(fileOf(a.id))) throw new Error(`There is already an agent called ${a.name}.`)
  mkdirSync(CREW_DIR, { recursive: true })
  writeFileSync(fileOf(a.id), formatAgent(a))
  return a
}

export function deleteAgent(id) {
  rmSync(fileOf(id), { force: true })
}

/** Writes the starting crew once, all at watch and switched off until you turn them on. */
export function seedCrew() {
  if (listAgents().length) return
  for (const [key, t] of Object.entries(TEMPLATES)) {
    if (key === 'blank') continue
    saveAgent({ ...t, id: key, trust: 'watch', enabled: false })
  }
}

// ---------------------------------------------------------------- the board

// The server listens here, to pass notes and asks on to Discord.
const listeners = []
export const onCrewEvent = (fn) => listeners.push(fn)
const emit = (type, data) => {
  for (const fn of listeners) {
    try {
      fn(type, data)
    } catch (error) {
      console.error(`Crew listener: ${error.message}`)
    }
  }
}

const newId = () => randomBytes(5).toString('hex')

export function board(now = Date.now()) {
  const keep = now - NOTE_DAYS * 86400_000
  return readJson(BOARD_FILE, []).filter((n) => n.status === 'open' || Date.parse(n.at) > keep)
}

const saveBoard = (notes) => writeJson(BOARD_FILE, notes.slice(-500))

/**
 * Posts a note. A capped agent, a thread past its replies, or an exact repeat of
 * an open note is refused with the reason.
 */
export function postNote({ from, to = 'you', kind = 'finding', repo = '', says, evidence = [], re = null, inChat = false, quiet = false }, now = Date.now()) {
  const text = String(says || '').trim().slice(0, 1200)
  if (!text) throw new Error('A note needs something to say.')
  const notes = board(now)
  const day = new Date(now).toLocaleDateString('en-CA')
  if (from !== 'you' && notes.filter((n) => n.from === from && n.day === day).length >= NOTES_PER_DAY) {
    throw new Error(`${from} has posted ${NOTES_PER_DAY} notes today.`)
  }
  if (notes.some((n) => n.status === 'open' && n.from === from && n.to === to && n.says === text)) throw new Error('The same note is already open.')
  let thread = null
  if (re) {
    const parent = notes.find((n) => n.id === re)
    if (!parent) throw new Error('That note is gone.')
    thread = parent.thread || parent.id
    if (notes.filter((n) => n.thread === thread).length >= THREAD_LIMIT) {
      for (const n of notes) if (n.id === thread || n.thread === thread) n.status = 'closed'
      saveBoard(notes)
      throw new Error(`That thread already has ${THREAD_LIMIT} replies and is closed.`)
    }
    if (kind === 'answer') parent.status = 'closed'
  }
  const note = {
    id: newId(),
    at: new Date(now).toISOString(),
    day,
    from,
    to,
    kind: NOTE_KINDS.includes(kind) ? kind : 'finding',
    repo: String(repo || ''),
    says: text,
    evidence: list(evidence).slice(0, 8).map((e) => e.slice(0, 300)),
    thread,
    status: 'open',
    // Posted while answering you in chat: the answer already said it, so it is not read out again.
    ...(inChat ? { inChat: true } : {}),
    // For the board only, never read aloud: the Holodeck's word to the heads, while you are in the room.
    ...(quiet ? { quiet: true } : {})
  }
  notes.push(note)
  saveBoard(notes)
  emit('note', note)
  return note
}

export function closeNote(id, by = 'you') {
  const notes = board()
  const n = notes.find((x) => x.id === id)
  if (!n) throw new Error('That note is gone.')
  n.status = 'closed'
  n.closedBy = by
  saveBoard(notes)
  return n
}

export const notesFor = (id, now = Date.now()) => board(now).filter((n) => n.status === 'open' && n.to === id)

// ---------------------------------------------------------------- permissions

const RANK = { never: 0, ask: 1, allowed: 2 }
const BY_RANK = ['never', 'ask', 'allowed']

/**
 * The level an action gets: the agent's own, lowered by its trust, and by the
 * permissions of every agent whose note woke it (an agent cannot get something
 * done by asking one that is allowed to). Notes are always allowed.
 */
export function levelFor(agent, type, askers = []) {
  if (type === 'note') return 'allowed'
  if (!(type in ACTIONS) || type === 'merge') return 'never'
  let rank = RANK[agent.perms[type] || 'never']
  for (const other of askers) rank = Math.min(rank, RANK[other.perms?.[type] || 'never'])
  if (agent.trust === 'watch') return rank === 0 ? 'never' : 'watch'
  if (agent.trust === 'suggest' && rank === 2) rank = 1
  // A settings change is a suggestion whatever the level: it waits for you.
  if (type === 'config' && rank === 2) rank = 1
  return BY_RANK[rank]
}

export const pending = () => readJson(PENDING_FILE, [])
const savePending = (list) => writeJson(PENDING_FILE, list.slice(-300))

export function describeAction(a) {
  switch (a.type) {
    case 'note':
      return `Note for ${a.to || 'you'}${a.repo ? ` on ${a.repo}` : ''}: ${String(a.says || a.body || '').slice(0, 200)}`
    case 'comment':
      return `Comment on ${a.repo} #${a.issue}: ${String(a.body || '').slice(0, 140)}`
    case 'story-note':
      return `Note for the agents on ${a.repo} #${a.issue}: ${String(a.body || '').slice(0, 140)}`
    case 'label':
      return `${a.repo} #${a.issue}: ${[...(a.add || []).map((l) => `add ${l}`), ...(a.remove || []).map((l) => `remove ${l}`)].join(', ')}`
    case 'propose':
      return `Proposal for ${a.repo}: ${a.title}`
    case 'runner':
      return `${a.do === 'stop' ? 'Stop' : 'Start'} the ${a.repo} runner`
    case 'config':
      return `Settings change for ${a.repo}: ${String(a.why || '').slice(0, 140)}`
    case 'fix':
      return `Fix the base branch of ${a.repo}${a.why ? `: ${String(a.why).slice(0, 140)}` : ''}`
    default:
      return `${a.type} on ${a.repo || 'the crew'}`
  }
}

/** Does an action. `hooks` come from the server: startRunner and stopRunner by repo name. */
export async function doAction(a, hooks = {}) {
  const repo = repos().find((r) => r.name === a.repo)
  if (!repo) throw new Error(`Unknown repo ${a.repo}.`)
  switch (a.type) {
    // Both are marked, so the pipeline never mistakes them for the owner's own notes.
    case 'comment':
      await ghAsync(repo.path, ['issue', 'comment', String(Number(a.issue)), '--body', `${crewMark('comment', a.agent)}\n${String(a.body).slice(0, 4000)}\n\n_From the ${a.agentName || 'crew'} agent._`])
      return
    case 'story-note':
      await ghAsync(repo.path, [
        'issue', 'comment', String(Number(a.issue)), '--body',
        `${crewMark('note', a.agent)}\n${String(a.body).slice(0, 2000)}\n\n_A note for the pipeline's agents from the ${a.agentName || 'crew'} agent. They read it at their next stage, as advice: the story and your notes come first._`
      ])
      return
    case 'label': {
      const args = ['issue', 'edit', String(Number(a.issue))]
      for (const l of a.add || []) args.push('--add-label', String(l))
      for (const l of a.remove || []) args.push('--remove-label', String(l))
      if (args.length > 3) await ghAsync(repo.path, args)
      return
    }
    case 'propose':
      addProposals(repo.name, [{ title: a.title, why: a.why, criteria: a.criteria || [] }], `crew:${a.agent}`)
      return
    case 'runner':
      if (a.do === 'stop') await hooks.stopRunner?.(repo.name)
      else await hooks.startRunner?.(repo.name)
      return
    case 'fix': {
      // Started here; it runs on in the server, and says how it went on the board.
      if (!hooks.fixBase) throw new Error('Fixes start from the UI server.')
      await hooks.fixBase(repo.name, getAgent(a.agent) || { id: a.agent, name: a.agentName, trust: 'act' })
      return
    }
    case 'config':
      // Accepted: you apply it. Kept as a note so the text is easy to find again.
      postNote({ from: a.agent, to: 'you', kind: 'answer', repo: repo.name, says: `Settings change you accepted: ${a.why}\n\n${a.change}`.slice(0, 1200) })
      return
    default:
      throw new Error(`Crew agents cannot ${a.type}.`)
  }
}

/** Approve or decline an action that waited for you. Permissions are checked again, as they may have changed. */
export async function decidePending(id, approve, hooks) {
  const all = pending()
  const p = all.find((x) => x.id === id)
  if (!p || p.status !== 'waiting') throw new Error('That action is no longer waiting.')
  if (approve) {
    const agent = getAgent(p.action.agent)
    if (!agent || agent.perms[p.action.type] === 'never') throw new Error(`${p.action.agentName} is no longer allowed to do that.`)
    await doAction(p.action, hooks)
  }
  p.status = approve ? 'approved' : 'declined'
  p.decidedAt = new Date().toISOString()
  savePending(all)
  track(p.action.agent, approve ? 'accepted' : 'declined')
  if (p.action.repo) addEvidence(p.action.repo, `crew ${p.action.agent}`, approve ? 'approved' : 'declined', describeAction(p.action))
  return p
}

// ---------------------------------------------------------------- state and record

const crewState = () => readJson(STATE_FILE, { agents: {}, seen: {}, running: null })
const saveState = (s) => writeJson(STATE_FILE, s)

function track(id, field, n = 1) {
  const s = crewState()
  const a = (s.agents[id] ||= {})
  a.record ||= { suggested: 0, accepted: 0, declined: 0, done: 0, refused: 0, notes: 0 }
  a.record[field] = (a.record[field] || 0) + n
  saveState(s)
}

/** What the UI shows: each agent with its last run, record and the spend in this window. */
export function crewSummary() {
  const s = crewState()
  return {
    enabled: Boolean(settings().crewEnabled),
    running: s.running,
    agents: listAgents().map((a) => ({ ...a, ...(s.agents[a.id] || {}), file: fileOf(a.id), chatting: !a.broken && Boolean(chatOf(a.id).busy) })),
    board: board(),
    pending: pending().filter((p) => p.status === 'waiting'),
    recent: pending().filter((p) => p.status !== 'waiting').slice(-20).reverse(),
    templates: TEMPLATES,
    triggers: TRIGGERS,
    actions: ACTIONS,
    trust: TRUST_INFO,
    models: MODELS
  }
}

// ---------------------------------------------------------------- what an agent sees

const tailLines = (file, n) => {
  try {
    return readFileSync(file, 'utf8').trim().split('\n').slice(-n).join('\n')
  } catch {
    return ''
  }
}

export const inScope = (agent, repoName) => agent.repos.includes('*') || agent.repos.some((r) => r.toLowerCase() === repoName.toLowerCase() || r.toLowerCase() === repoName.split('/').pop().toLowerCase())

/** A short, factual picture of the repos an agent looks after. GitHub reads that fail are noted, not fatal. */
export async function gatherContext(agent) {
  const out = []
  for (const repo of repos().filter((r) => inScope(agent, r.name))) {
    const paths = repoPaths(repo.name)
    const status = readJson(paths.status, {})
    const entry = {
      repo: repo.name,
      path: repo.path,
      runner: runnerPid(repo.name) ? status.state || 'running' : 'stopped',
      note: status.note || '',
      setupFailure: readJson(path.join(paths.dir, 'setup-failure.json'), null),
      baseFix: readJson(path.join(paths.dir, 'base-fix.json'), null),
      logTail: tailLines(paths.log, 25),
      openProposals: proposals(repo.name).filter((p) => p.status === 'open').slice(-15).map((p) => ({ id: p.id, title: p.title, source: p.source })),
      stories: [],
      pullRequests: []
    }
    try {
      const issues = JSON.parse(await ghAsync(repo.path, ['issue', 'list', '--state', 'open', '--limit', '100', '--json', 'number,title,labels,updatedAt']))
      entry.stories = issues
        .map((i) => ({ number: i.number, title: i.title, labels: i.labels.map((l) => l.name).filter((n) => n.startsWith('agent:')), updatedAt: i.updatedAt }))
        .filter((i) => i.labels.length)
      entry.openIssues = issues.length
      const prs = JSON.parse(await ghAsync(repo.path, ['pr', 'list', '--state', 'open', '--json', 'number,title,headRefName,createdAt,isDraft']))
      entry.pullRequests = prs
    } catch (error) {
      entry.githubError = String(error.message).split('\n')[0]
    }
    out.push(entry)
  }
  return out
}

export const OUTPUT_SCHEMA = {
  type: 'object',
  required: ['summary', 'actions'],
  properties: {
    summary: { type: 'string', description: 'One or two sentences: what you looked at and what you found.' },
    actions: {
      type: 'array',
      maxItems: 12,
      items: {
        type: 'object',
        required: ['type'],
        properties: {
          type: { enum: ['note', 'comment', 'story-note', 'label', 'propose', 'runner', 'config', 'fix'] },
          repo: { type: 'string', description: 'owner/name, as in the context' },
          issue: { type: 'integer' },
          body: { type: 'string' },
          add: { type: 'array', items: { type: 'string' } },
          remove: { type: 'array', items: { type: 'string' } },
          title: { type: 'string' },
          why: { type: 'string' },
          criteria: { type: 'array', items: { type: 'string' } },
          do: { enum: ['start', 'stop'] },
          change: { type: 'string', description: 'For config: the new or changed lines of agent-pipeline.config.mjs' },
          to: { type: 'string', description: 'For a note: an agent id, or "you"' },
          kind: { enum: NOTE_KINDS },
          says: { type: 'string' },
          evidence: { type: 'array', items: { type: 'string' } },
          re: { type: 'string', description: 'For a note: the id of the note it answers' }
        }
      }
    }
  }
}

export function crewPrompt(agent, context, notes, crew, reason) {
  const levels = Object.keys(ACTIONS)
    .filter((k) => k !== 'merge')
    .map((k) => `- ${k} (${ACTIONS[k]}): ${levelFor(agent, k)}`)
    .join('\n')
  return `You are ${agent.name}, one of the crew agents of agent-pipeline, a tool that turns GitHub issues into pull requests with coding agents. Crew agents look after the repos themselves; other agents build the stories.

You were woken because: ${reason}.

# Your responsibility

${agent.body}

# How you act

You do not run commands or change files. You may read files under the repos and the run folders to understand a problem. Then answer with the actions you want. The pipeline checks each one against your permissions:

${levels}
- note (post to the crew board): always

A story-note (repo, issue, body) is advice for the pipeline's agents building that story: they read it at the start of their next stage (plan, build, or a fix round) and nothing is interrupted. It cannot change the story or its acceptance criteria, and the reviewer never sees it, so use it to point at things the agents would miss: a file, a helper, a past failure, how the tests run. Keep it short and specific.

A fix (repo and why) starts a code agent on a branch of the repo's base branch with what failed; the pipeline runs the setup and every check on its work and opens a pull request only if they pass, and says how it went on the board. Ask for one only for a base branch that fails setup or a check.

"allowed" happens at once, "ask" waits for the owner's approval, "watch" is written as a note saying what you would have done, "never" is refused. Ask only for what the evidence supports. Prefer one clear note over several small ones. Do nothing when nothing needs doing: an empty action list is a good answer.

Notes go to "you" (the owner) or to another agent by id: ${crew.filter((a) => a.id !== agent.id).map((a) => `${a.id} (${a.name})`).join(', ') || 'none'}. Give evidence: run folders, log lines, issue and pull request numbers.

Labels the pipeline uses: agent:ready (queued), agent:running, agent:review, agent:blocked, agent:held.

# Notes addressed to you

${notes.length ? notes.map((n) => `- [${n.id}] from ${n.from}, ${n.kind}${n.repo ? `, ${n.repo}` : ''}: ${n.says}`).join('\n') : 'None.'}

# The repos you look after

\`\`\`json
${JSON.stringify(context, null, 1).slice(0, 60000)}
\`\`\`
`
}

// ---------------------------------------------------------------- running an agent

const DRY_OUTCOME = { allowed: 'would do', ask: 'would ask you', watch: 'would note (watch)', never: 'would be refused' }

/** How many dollars of agent spend an agent's share is worth in one 5-hour window. */
export function shareUsd(agent) {
  const rate = perUsd(
    (() => {
      try {
        return readFileSync(path.join(HOME, 'plan-usage.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
      } catch {
        return []
      }
    })(),
    (() => {
      try {
        return readFileSync(path.join(HOME, 'spend.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
      } catch {
        return []
      }
    })()
  ).five
  // Until readings have taught the rate, each 1% counts as $1.
  return rate ? agent.share / rate : agent.share
}

/**
 * Wakes one agent: gathers what it looks after, asks it what to do, and checks
 * and carries out each action. A dry run asks the agent but carries out nothing.
 */
export async function runAgent(id, opts = {}) {
  try {
    return await wake(id, opts)
  } catch (error) {
    // Kept on the agent, so the Crew screen says why a run did not happen.
    const st = crewState()
    ;(st.agents[id] ||= {}).last = { at: new Date().toISOString(), reason: opts.reason || 'you asked it to run', dryRun: Boolean(opts.dryRun), error: String(error.message).split('\n')[0] }
    saveState(st)
    throw error
  }
}

async function wake(id, { reason = 'you asked it to run', dryRun = false, hooks = {} } = {}) {
  const agent = getAgent(id)
  if (!agent) throw new Error(`No agent called ${id}.`)
  const s = crewState()
  if (s.running && pidAlive(s.running.pid)) throw new Error(`${s.running.id} is already running.`)
  const crew = listAgents().filter((a) => !a.broken)
  const notes = notesFor(agent.id)
  const askers = notes.map((n) => crew.find((a) => a.id === n.from)).filter(Boolean)
  const spentWindow = (s.agents[agent.id]?.spend || []).filter((e) => e.at > Date.now() - 5 * 3600_000).reduce((x, e) => x + e.usd, 0)
  const left = shareUsd(agent) - spentWindow
  if (left < 0.1 && !dryRun) throw new Error(`${agent.name} has used its share of this 5-hour window.`)

  s.running = { id: agent.id, pid: process.pid, at: new Date().toISOString(), reason, dryRun }
  saveState(s)
  let release = null
  try {
    while (!(release = takeSlot())) await new Promise((r) => setTimeout(r, 2000))
    const context = await gatherContext(agent)
    const prompt = crewPrompt(agent, context, notes, crew, reason)
    const addDirs = [...new Set(context.flatMap((c) => [c.path, repoPaths(c.repo).dir]))]
    const cliArgs = [
      '-p', '--output-format', 'json', '--json-schema', JSON.stringify(OUTPUT_SCHEMA),
      '--permission-mode', 'dontAsk', '--tools', 'Read,Glob,Grep', '--allowedTools', 'Read,Glob,Grep',
      '--max-budget-usd', String(Math.max(0.25, Math.min(3, dryRun ? 1 : left))),
      '--model', agent.model
    ]
    for (const d of addDirs) cliArgs.push('--add-dir', d)
    const result = await runAsync('claude', cliArgs, { cwd: CREW_DIR, input: prompt, baseEnv: agentEnv(), timeoutMs: 15 * 60 * 1000 })
    let parsed
    try {
      parsed = JSON.parse(result.stdout)
    } catch {
      throw new Error(`${agent.name} returned nothing: ${result.out.trim().split('\n').slice(-2).join(' ')}`)
    }
    const costUsd = parsed.total_cost_usd || 0
    record(costUsd) // with all agent spend, for the plan-usage estimate
    if (parsed.is_error || !parsed.structured_output) throw new Error(`${agent.name} failed: ${String(parsed.result || parsed.subtype).slice(0, 300)}`)
    const out = parsed.structured_output
    const results = dryRun ? (out.actions || []).map((a) => ({ ...a, outcome: DRY_OUTCOME[levelFor(agent, a.type, askers)], text: describeAction(a) })) : await carryOut(agent, out.actions || [], askers, hooks)
    if (!dryRun) for (const n of notes) closeNote(n.id, agent.id)
    const st = crewState()
    const entry = (st.agents[agent.id] ||= {})
    entry.last = { at: new Date().toISOString(), reason, summary: String(out.summary || '').slice(0, 600), costUsd, dryRun, results: results.map((r) => ({ outcome: r.outcome, text: r.text })) }
    entry.spend = [...(entry.spend || []).filter((e) => e.at > Date.now() - 8 * 86400_000), { at: Date.now(), usd: costUsd }]
    entry.lastWake = Date.now()
    st.running = null
    saveState(st)
    return entry.last
  } finally {
    release?.()
    const st = crewState()
    if (st.running?.id === agent.id) {
      st.running = null
      saveState(st)
    }
  }
}

/** Checks each action against the agent's permissions and does, queues or refuses it. */
export async function carryOut(agent, actions, askers = [], hooks = {}, { inChat = false } = {}) {
  const results = []
  for (const raw of actions) {
    const a = { ...raw, agent: agent.id, agentName: agent.name }
    const text = describeAction(a)
    try {
      if (a.type !== 'note' && (!a.repo || !inScope(agent, a.repo) || !repos().some((r) => r.name === a.repo))) {
        throw new Error(`${a.repo || 'no repo'} is not one of ${agent.name}'s repos.`)
      }
      const level = levelFor(agent, a.type, askers)
      if (a.type === 'note') {
        const note = postNote({ from: agent.id, to: a.to || 'you', kind: a.kind, repo: a.repo, says: a.says || a.body, evidence: a.evidence, re: a.re, inChat })
        track(agent.id, 'notes')
        results.push({ outcome: 'posted', text: `Note for ${note.to}: ${note.says.slice(0, 140)}` })
      } else if (level === 'never') {
        track(agent.id, 'refused')
        results.push({ outcome: 'refused', text })
      } else if (level === 'watch') {
        postNote({ from: agent.id, to: 'you', kind: 'finding', repo: a.repo, says: `Would have: ${text}${a.why ? `. Why: ${a.why}` : ''}`.slice(0, 1200), inChat })
        results.push({ outcome: 'noted', text })
      } else if (level === 'ask') {
        const all = pending()
        const p = { id: newId(), at: new Date().toISOString(), status: 'waiting', action: a, text }
        all.push(p)
        savePending(all)
        emit('pending', p)
        track(agent.id, 'suggested')
        results.push({ outcome: 'waiting for you', text })
      } else {
        await doAction(a, hooks)
        track(agent.id, 'done')
        results.push({ outcome: 'done', text })
      }
      if (a.repo && a.type !== 'note') addEvidence(a.repo, `crew ${agent.id}`, results.at(-1).outcome, text)
    } catch (error) {
      results.push({ outcome: 'failed', text: `${text}: ${String(error.message).split('\n')[0]}` })
    }
  }
  return results
}

// ---------------------------------------------------------------- the scheduler

const TIMED = { 'every-15m': 15 * 60_000, hourly: 60 * 60_000 }
const DAILY = { nightly: 2, morning: 7 }

/**
 * What has happened since the last look, per repo: the facts the event triggers
 * are made of. Cheap: files only, no GitHub.
 */
export function observe() {
  const now = {}
  for (const repo of repos()) {
    const paths = repoPaths(repo.name)
    const logEnd = tailLines(paths.log, 6)
    const status = readJson(paths.status, {})
    now[repo.name] = {
      runner: Boolean(runnerPid(repo.name)),
      baseBroken:
        readJson(path.join(paths.dir, 'setup-failure.json'), null)?.kind === 'check' ||
        (/fails "[^"]+" before any agent has changed anything/.test(logEnd) && /Stopping the runner/.test(logEnd)),
      setupFailed: ['setup', 'service'].includes(readJson(path.join(paths.dir, 'setup-failure.json'), null)?.kind),
      running: (status.running || []).length,
      proposals: proposals(repo.name).filter((p) => p.status === 'open').length
    }
  }
  return now
}

/** The triggers that fire between two observations, as { trigger, why }. */
export function eventsBetween(before, now) {
  const fired = []
  const fire = (trigger, why) => fired.push({ trigger, why })
  for (const [name, n] of Object.entries(now)) {
    const b = before[name]
    if (!b) {
      if (Object.keys(before).length) fire('repo-added', `${name} was added`)
      continue
    }
    if (b.runner && !n.runner) fire('runner-stopped', `the ${name} runner stopped`)
    if (n.baseBroken && !b.baseBroken) fire('base-broken', `the ${name} runner stopped on a failing base branch`)
    if (n.setupFailed && !b.setupFailed) fire('setup-failed', `a setup step failed in ${name}`)
    if (!n.runner && n.running > 0 && !(b.running > 0 && !b.runner)) fire('stale-labels', `${name} has stories marked running with no runner`)
    if (n.proposals > b.proposals) fire('new-proposals', `${n.proposals - b.proposals} new proposals in ${name}`)
  }
  return fired
}

/**
 * Which agent should wake now and why, or null. Event triggers first, then notes,
 * then time. Each agent handles each event once; events are { id, trigger, why }.
 */
export function dueAgent(agents, state, events, now = Date.now(), notes = board(now)) {
  const d = new Date(now)
  for (const a of agents) {
    if (a.broken || !a.enabled) continue
    const st = state.agents[a.id] || {}
    if (st.lastWake && now - st.lastWake < MIN_GAP_MS) continue
    for (const e of events) {
      if (!a.wakesOn.includes(e.trigger) || (st.handled || []).includes(e.id)) continue
      const repo = e.why.split(' ').find((w) => w.includes('/'))
      if (repo && !inScope(a, repo)) continue
      return { agent: a, reason: e.why, event: e.id }
    }
    if (a.wakesOn.includes('board') && notes.some((n) => n.status === 'open' && n.to === a.id)) return { agent: a, reason: 'a note was addressed to it' }
    for (const [t, ms] of Object.entries(TIMED)) if (a.wakesOn.includes(t) && (!st.lastWake || now - st.lastWake >= ms)) return { agent: a, reason: TRIGGERS[t].toLowerCase() }
    for (const [t, hour] of Object.entries(DAILY)) {
      if (!a.wakesOn.includes(t) || d.getHours() !== hour) continue
      const mark = `${t}:${today()}`
      if (st.daily !== mark) return { agent: a, reason: TRIGGERS[t].toLowerCase(), mark }
    }
  }
  return null
}

let ticking = false

/**
 * One look, called every minute by the UI server. Wakes at most one agent, and
 * none while the crew is off, an agent is running, or the plan is past the crew's line.
 */
export async function crewTick(hooks = {}, now = Date.now()) {
  if (ticking || !settings().crewEnabled) return null
  ticking = true
  try {
    const s = crewState()
    const seen = observe()
    // Events are kept for six hours, so an agent busy or paused now still sees them.
    const fresh = eventsBetween(s.seen || {}, seen).map((e) => ({ ...e, id: newId(), at: now }))
    s.events = [...(s.events || []).filter((e) => e.at > now - 6 * 3600_000), ...fresh].slice(-50)
    s.seen = seen
    saveState(s)
    if (s.running) return null
    const stop = planStop(now, settings().crewPauseAt)
    if (stop) return null
    const due = dueAgent(listAgents(), s, s.events, now)
    if (!due) return null
    const st = crewState()
    const mine = (st.agents[due.agent.id] ||= {})
    if (due.event) mine.handled = [...(mine.handled || []), due.event].slice(-50)
    if (due.mark) mine.daily = due.mark
    mine.lastWake = now
    saveState(st)
    return await runAgent(due.agent.id, { reason: due.reason, hooks }).catch(() => null)
  } finally {
    ticking = false
  }
}

/** Clears a running marker left by a process that died mid-run. */
export function clearStaleRun(alive) {
  const s = crewState()
  if (s.running && !alive(s.running.pid)) {
    s.running = null
    saveState(s)
  }
}

export const contentHash = (a) => createHash('sha1').update(formatAgent(a)).digest('hex').slice(0, 8)

// ---------------------------------------------------------------- chatting with an agent

const chatFile = (id) => path.join(CHATS_DIR, `${slug(id)}.json`)
const CHAT_KEEP = 200

/** A crew agent's chat with you: { messages: [{ from: 'you' | 'agent', text, at, results? }], busy } */
export function chatOf(id) {
  const chat = readJson(chatFile(id), { messages: [], busy: null })
  // A message whose run died (the UI restarted, say) is not waited for forever.
  if (chat.busy && (!pidAlive(chat.busy.pid) || Date.now() - Date.parse(chat.busy.at) > 20 * 60_000)) chat.busy = null
  return chat
}

const saveChat = (id, chat) => {
  mkdirSync(CHATS_DIR, { recursive: true })
  writeJson(chatFile(id), { ...chat, messages: chat.messages.slice(-CHAT_KEEP) })
}

/** Which agents are answering a chat message now. */
export const chatting = () => listAgents().filter((a) => !a.broken && chatOf(a.id).busy).map((a) => a.id)

export const CHAT_SCHEMA = {
  type: 'object',
  required: ['reply', 'actions'],
  properties: {
    reply: { type: 'string', description: 'What you say back to the owner: plain words, short.' },
    actions: OUTPUT_SCHEMA.properties.actions
  }
}

export function chatPrompt(agent, context, crew, messages) {
  const earlier = messages.slice(0, -1).slice(-20)
  const said = messages.at(-1)
  return `${crewPrompt(agent, context, [], crew, 'the owner is talking to you in a chat')}
# This is a chat

The owner is talking to you directly. Answer in \`reply\`: plain words, short, as yourself. Add actions only when the owner asks for something or agrees to one you suggested; each is checked against your permissions as above, and the owner sees what became of it. When something is not yours to do, say so and say who could.

${earlier.length ? `# The conversation so far\n\n${earlier.map((m) => `${m.from === 'you' ? 'Owner' : agent.name}: ${m.text}${m.results?.length ? `\n(What became of your actions: ${m.results.map((r) => `${r.outcome}: ${r.text}`).join('; ')})` : ''}`).join('\n\n')}\n\n` : ''}# The owner's new message

${said.text}
`
}

/**
 * Sends the owner's message to a crew agent and waits for its answer. The agent
 * reads only, as on a wake, and the actions it asks for go through carryOut: its
 * permissions and trust apply to a chat exactly as to a scheduled run.
 */
export async function chatAgent(id, text, hooks = {}) {
  const agent = getAgent(id)
  if (!agent) throw new Error(`No agent called ${id}.`)
  const said = String(text || '').trim().slice(0, 4000)
  if (!said) throw new Error('Write a message first.')
  const chat = chatOf(id)
  if (chat.busy) throw new Error(`${agent.name} is still answering.`)
  const s = crewState()
  const spentWindow = (s.agents[agent.id]?.spend || []).filter((e) => e.at > Date.now() - 5 * 3600_000).reduce((x, e) => x + e.usd, 0)
  const left = shareUsd(agent) - spentWindow
  if (left < 0.1) throw new Error(`${agent.name} has used its share of this 5-hour window.`)

  chat.messages.push({ from: 'you', text: said, at: new Date().toISOString() })
  chat.busy = { pid: process.pid, at: new Date().toISOString() }
  saveChat(id, chat)
  emit('chat', { agent: id })
  let release = null
  try {
    while (!(release = takeSlot())) await new Promise((r) => setTimeout(r, 2000))
    const crew = listAgents().filter((a) => !a.broken)
    const context = await gatherContext(agent)
    const addDirs = [...new Set(context.flatMap((c) => [c.path, repoPaths(c.repo).dir]))]
    const cliArgs = [
      '-p', '--output-format', 'json', '--json-schema', JSON.stringify(CHAT_SCHEMA),
      '--permission-mode', 'dontAsk', '--tools', 'Read,Glob,Grep', '--allowedTools', 'Read,Glob,Grep',
      '--max-budget-usd', String(Math.max(0.25, Math.min(2, left))),
      '--model', agent.model
    ]
    for (const d of addDirs) cliArgs.push('--add-dir', d)
    const result = await runAsync('claude', cliArgs, { cwd: CREW_DIR, input: chatPrompt(agent, context, crew, chat.messages), baseEnv: agentEnv(), timeoutMs: 10 * 60 * 1000 })
    let parsed
    try {
      parsed = JSON.parse(result.stdout)
    } catch {
      throw new Error(`${agent.name} returned nothing: ${result.out.trim().split('\n').slice(-2).join(' ')}`)
    }
    const costUsd = parsed.total_cost_usd || 0
    record(costUsd)
    const st = crewState()
    const entry = (st.agents[agent.id] ||= {})
    entry.spend = [...(entry.spend || []).filter((e) => e.at > Date.now() - 8 * 86400_000), { at: Date.now(), usd: costUsd }]
    saveState(st)
    if (parsed.is_error || !parsed.structured_output) throw new Error(`${agent.name} could not answer: ${String(parsed.result || parsed.subtype).slice(0, 300)}`)
    const out = parsed.structured_output
    const results = await carryOut(agent, out.actions || [], [], hooks, { inChat: true })
    const done = chatOf(id)
    done.messages.push({ from: 'agent', text: String(out.reply || '').slice(0, 4000), at: new Date().toISOString(), costUsd, results: results.map((r) => ({ outcome: r.outcome, text: r.text })) })
    done.busy = null
    saveChat(id, done)
    return done
  } catch (error) {
    const failed = chatOf(id)
    failed.messages.push({ from: 'agent', text: '', error: String(error.message).split('\n')[0], at: new Date().toISOString() })
    failed.busy = null
    saveChat(id, failed)
    throw error
  } finally {
    release?.()
    emit('chat', { agent: id })
  }
}
