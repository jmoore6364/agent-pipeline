// "Look into it": a question you write on Discord, investigated by a read-only
// agent in one repo, answered in a thread with its evidence, and taken further
// from there: a story, a proposal, or a chat that can change code.
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { HOME, agentEnv, ensureLabelsAsync, ghAsync, readJson, record, repoPaths, repos, runAsync, settings, takeSlot, writeJson } from './core.mjs'
import { addEvidence } from './evidence.mjs'
import { addProposals } from './knowledge.mjs'
import { planStop } from './plan-usage.mjs'

const LOOKS_FILE = path.join(HOME, 'discord', 'looks.json')

export const looks = () => readJson(LOOKS_FILE, [])
const saveLooks = (all) => writeJson(LOOKS_FILE, all.slice(-200))
export const lookById = (id) => looks().find((l) => l.id === id) || null
export const lookByThread = (threadId) => looks().find((l) => l.threadId === threadId) || null

function update(id, patch) {
  const all = looks()
  const l = all.find((x) => x.id === id)
  if (!l) return null
  Object.assign(l, typeof patch === 'function' ? patch(l) : patch)
  saveLooks(all)
  return l
}

/**
 * Which repo a request is about: one whose name appears in the text, ignoring
 * case, owner and the difference between "activity platform" and "activityplatform".
 * Returns the repo names that match; one is an answer, none or several mean ask.
 */
export function guessRepo(text, names) {
  const flat = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '')
  const t = flat(text)
  const words = new Set(String(text).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean))
  return names.filter((n) => {
    const short = n.split('/').pop()
    return t.includes(flat(short)) && (flat(short).length >= 8 || words.has(short.toLowerCase()))
  })
}

export function newLook({ text, repo = '', threadId = '' }) {
  const look = { id: randomBytes(4).toString('hex'), at: new Date().toISOString(), question: String(text).slice(0, 2000), repo, threadId, status: repo ? 'queued' : 'which-repo', rounds: [], chat: null }
  saveLooks([...looks(), look])
  return look
}

export const setLook = update

const SCHEMA = {
  type: 'object',
  required: ['title', 'findings', 'evidence', 'story'],
  properties: {
    title: { type: 'string', description: 'The finding in one line, under 90 characters.' },
    findings: { type: 'string', description: 'What you found and why, for the owner on a phone: under 1200 characters, plain sentences, no headings.' },
    evidence: { type: 'array', items: { type: 'string' }, description: 'file:line references, run folders, issue or pull request numbers; at most 6.' },
    sure: { type: 'boolean', description: 'False when this is a guess that needs more looking.' },
    story: {
      type: 'object',
      required: ['title', 'body', 'criteria'],
      description: 'The work that would fix or deliver it, as a story for the pipeline.',
      properties: { title: { type: 'string' }, body: { type: 'string' }, criteria: { type: 'array', items: { type: 'string' } } }
    }
  }
}

/**
 * The agent's instructions. The original request always leads: a reply such as
 * "try again" after a try that never answered adds to it, it does not replace it.
 */
export function prompt(look, question, repo, dir = repoPaths(repo.name).dir) {
  const earlier = look.rounds.map((r) => `Q: ${r.q}\nA: ${r.a.title}. ${r.a.findings}`).join('\n\n')
  let ask
  if (earlier) ask = `Their first request was: ${look.question}\n\nEarlier in this conversation:\n\n${earlier}\n\nNow they say: ${question}`
  else if (question.trim() !== look.question.trim()) ask = `They ask: ${look.question}\n\n(An earlier try did not answer. They added: ${question})`
  else ask = `They ask: ${question}`
  return `The owner of ${repo.name} asked you, on their phone, to look into something in it. You change nothing.

${ask}

Most questions are about the app itself: how it behaves, why something fails for its users. For those, read the code in the working folder and its git history (git log, git show, git diff, git blame), and follow the flow end to end. The agent pipeline's own records (${dir}: runner.log, run folders, check output) matter only when the question is about the pipeline: stories, runs, checks, the runner.

Work efficiently: search (Grep, Glob) for the names involved before opening files, and read the parts you need rather than whole large files. Find the real cause or answer, with evidence a person can check: file:line, commits. Read before you conclude. If you cannot be sure, say what you would check next and set sure to false. Then write the story that would fix or deliver it, with acceptance criteria that can be tested.`
}

/** What a resumed try is told: answer from what it has, reading only what it still needs. */
export function carryOn(reply, first) {
  const r = reply.trim()
  const extra = r && r !== first.trim() && !/^(try again|again|retry|go on|continue|carry on)[.!]*$/i.test(r) ? ` They added: ${r}` : ''
  return `You stopped at your budget before answering.${extra} Carry on from what you have already read: read only what you still need to be sure, then give your answer. If you still cannot be sure, answer with your best explanation and set sure to false.`
}

/**
 * What limits a look. Billed to an API key, the dollars are real: the cap you set.
 * On a subscription they are only API prices; plan usage is the real limit (looks
 * stop past the crew's line), and a high guard only stops a runaway.
 */
export const RUNAWAY_USD = 10
export function lookCap(s = settings()) {
  return s.useApiKey ? { usd: Number(s.discord?.lookCapUsd) || 1, billed: true } : { usd: RUNAWAY_USD, billed: false }
}

/** A cost as the person should read it: dollars when billed, API prices otherwise. */
export const costText = (usd, billed = lookCap().billed) => (billed ? `$${usd.toFixed(2)}` : `≈$${usd.toFixed(2)} at API prices`)

let queue = Promise.resolve()
let running = null
export const lookRunning = () => running

/** Runs one round of a look, after any already running. Resolves with the updated look. */
export function runLook(id, question) {
  const job = queue.then(() => round(id, question))
  queue = job.catch(() => {})
  return job
}

async function round(id, question) {
  const look = lookById(id)
  if (!look) throw new Error('That request is gone.')
  const repo = repos().find((r) => r.name === look.repo)
  if (!repo) throw new Error(`${look.repo || 'No repo'} is not one the pipeline looks after.`)
  const stop = planStop(Date.now(), settings().crewPauseAt)
  if (stop) throw new Error(`Plan usage is past the crew's line (${stop.why}). It can look after ${new Date(stop.until).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}.`)
  const { usd: cap, billed } = lookCap()
  running = id
  update(id, { status: 'running' })
  let release = null
  try {
    while (!(release = takeSlot())) await new Promise((r) => setTimeout(r, 2000))
    const args = [
      '-p', '--output-format', 'json', '--json-schema', JSON.stringify(SCHEMA),
      '--permission-mode', 'dontAsk', '--tools', 'Read,Glob,Grep,Bash',
      '--allowedTools', 'Read,Glob,Grep,Bash(git log *),Bash(git show *),Bash(git diff *),Bash(git blame *)',
      '--max-budget-usd', String(cap), '--add-dir', repoPaths(repo.name).dir,
      // Its own model: the CLI's default may be one whose first step alone costs more than the cap.
      '--model', settings().discord?.lookModel || 'claude-sonnet-5-5'
    ]
    // A try that ran out of budget carries on in the same session, with what it already read.
    if (look.resume) args.push('--resume', look.resume)
    const input = look.resume ? carryOn(question, look.question) : prompt(look, question, repo)
    const result = await runAsync('claude', args, { cwd: repo.path, input, baseEnv: agentEnv(), timeoutMs: 20 * 60_000 })
    let out
    try {
      out = JSON.parse(result.stdout)
    } catch {
      throw new Error('The agent returned nothing it could read.')
    }
    const cost = out.total_cost_usd || 0
    record(cost)
    if (out.is_error || !out.structured_output) {
      const budget = /budget/i.test(String(out.subtype))
      update(id, { status: 'failed', resume: budget && out.session_id ? out.session_id : null })
      const more = 'Reply here and it carries on from where it stopped, with what it has already read.'
      throw new Error(budget ? (billed ? `It used its $${cap} cap before it finished. ${more}` : `It reached the $${cap} runaway guard (API prices; your plan is not charged by the dollar). ${more}`) : `It failed: ${String(out.result || out.subtype).slice(0, 200)}`)
    }
    const a = out.structured_output
    addEvidence(repo.name, 'discord', 'looked into', `${question.slice(0, 200)} → ${a.title}`, { costUsd: cost })
    return update(id, (l) => ({ status: 'done', resume: null, rounds: [...l.rounds, { q: question, a, costUsd: cost, at: new Date().toISOString() }] }))
  } finally {
    release?.()
    running = null
  }
}

/** The answer as a Discord message. */
export function answerMessage(look) {
  const r = look.rounds.at(-1)
  const total = look.rounds.reduce((s, x) => s + x.costUsd, 0)
  return {
    kind: 'look',
    title: `${r.a.sure === false ? 'Not sure yet: ' : ''}${r.a.title}`,
    text: `${r.a.findings}${r.a.evidence?.length ? `\n\n${r.a.evidence.map((e) => `\`${e}\``).join(' · ')}` : ''}\n\n${costText(r.costUsd)}${look.rounds.length > 1 ? ` (${costText(total)} in all)` : ''} · reply here to dig further`,
    repo: look.repo,
    buttons: look.chat
      ? []
      : [
          { id: `look:story:${look.id}`, label: 'Make it a story', style: 'ok' },
          { id: `look:prop:${look.id}`, label: 'Add as proposal' },
          { id: `look:chat:${look.id}`, label: 'Open a chat' }
        ]
  }
}

/** Make it a story: a GitHub issue, queued for the runner. Returns its URL. */
export async function lookToStory(id) {
  const look = lookById(id)
  const r = look?.rounds.at(-1)
  if (!r) throw new Error('Nothing to make a story from yet.')
  if (look.story) return look.story
  const repo = repos().find((x) => x.name === look.repo)
  await ensureLabelsAsync(repo.path)
  const s = r.a.story
  const body = `${s.body}\n\n## Acceptance criteria\n\n${s.criteria.map((c) => `- [ ] ${c}`).join('\n')}\n\n## Found while looking into it\n\n${r.a.findings}\n\n${r.a.evidence.map((e) => `- \`${e}\``).join('\n')}\n\n_Asked on Discord: ${look.question.slice(0, 300)}_`
  const url = (await ghAsync(repo.path, ['issue', 'create', '--title', s.title.slice(0, 200), '--body', body, '--label', 'agent:ready'])).trim()
  update(id, { story: url })
  addEvidence(repo.name, 'discord', 'story from a look', url)
  return url
}

export function lookToProposal(id) {
  const look = lookById(id)
  const r = look?.rounds.at(-1)
  if (!r) throw new Error('Nothing to propose yet.')
  const added = addProposals(look.repo, [{ title: r.a.story.title, why: r.a.findings, criteria: r.a.story.criteria, files: (r.a.evidence || []).filter((e) => /\.\w+(:\d+)?$/.test(e)).map((e) => e.split(':')[0]) }], 'discord')
  update(id, { proposed: true })
  return added.length ? 'Added to Proposals' : 'Already in Proposals'
}

/** The text that starts a chat from a look: the question, what was found, and the story. */
export function chatOpening(look) {
  const r = look.rounds.at(-1)
  return `I asked you to look into this: ${look.question}\n\nWhat you found: ${r.a.title}. ${r.a.findings}\n\nEvidence: ${(r.a.evidence || []).join(', ')}\n\nPlease make the change: ${r.a.story.title}\n${r.a.story.body}\n\nAcceptance criteria:\n${r.a.story.criteria.map((c) => `- ${c}`).join('\n')}`
}
