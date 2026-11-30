// Shared pieces: where state lives, settings, the spend ledger, the list of
// repos, and helpers for running commands and talking to GitHub.

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

/** All state lives here, outside the repos the pipeline works on. */
export const HOME = process.env.AGENT_PIPELINE_HOME || path.join(os.homedir(), '.agent-pipeline')
export const CONFIG_NAME = 'agent-pipeline.config.mjs'
export const isWindows = process.platform === 'win32'

export function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

export function writeJson(file, data) {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(data, null, 2))
}

// ---------------------------------------------------------------- processes

/**
 * Runs a command and returns { ok, code, out, stdout }.
 * With `shell: true` the command is one string, as written in a repo's config.
 */
export function run(cmd, cmdArgs = [], opts = {}) {
  const result = spawnSync(cmd, cmdArgs, {
    cwd: opts.cwd,
    env: { ...(opts.baseEnv || process.env), ...opts.env },
    input: opts.input,
    encoding: 'utf8',
    shell: Boolean(opts.shell),
    windowsHide: true,
    maxBuffer: 256 * 1024 * 1024,
    timeout: opts.timeoutMs
  })
  const out = `${result.stdout || ''}${result.stderr || ''}${result.error ? `\n${result.error.message}` : ''}`
  return { ok: result.status === 0, code: result.status, out, stdout: result.stdout || '' }
}

const children = new Set()

/**
 * Like `run`, but does not block: agents, setup steps and checks for several
 * stories run at the same time. Resolves to the same { ok, code, out, stdout }.
 */
export function runAsync(cmd, cmdArgs = [], opts = {}) {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let failure = ''
    let timer
    let settled = false
    const finish = (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      children.delete(child)
      resolve({ ok: code === 0 && !failure, code, out: `${stdout}${stderr}${failure ? `\n${failure}` : ''}`, stdout })
    }
    const child = spawn(cmd, cmdArgs, {
      cwd: opts.cwd,
      env: { ...(opts.baseEnv || process.env), ...opts.env },
      shell: Boolean(opts.shell),
      windowsHide: true
    })
    children.add(child)
    child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk))
    child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk))
    child.on('error', (error) => {
      failure = error.message
      finish(null)
    })
    child.on('close', finish)
    child.stdin.on('error', () => {}) // the command may exit without reading its input
    child.stdin.end(opts.input || '')
    if (opts.timeoutMs) {
      timer = setTimeout(() => {
        failure = `Timed out after ${Math.round(opts.timeoutMs / 60000)} minutes.`
        killTree(child.pid)
      }, opts.timeoutMs)
    }
  })
}

/** Kills everything `runAsync` started that is still going. For when the runner exits. */
export function killChildren() {
  for (const child of children) if (child.pid) killTree(child.pid)
}

export const tail = (text, lines = 60) => String(text).trim().split('\n').slice(-lines).join('\n')

export function must(cmd, cmdArgs, opts) {
  const result = run(cmd, cmdArgs, opts)
  if (!result.ok) throw new Error(`${cmd} ${cmdArgs.join(' ')} failed:\n${tail(result.out)}`)
  return result.stdout.trim()
}

export function pidAlive(pid) {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Kills a process and everything it started (the agent CLI, a build, a test run). */
export function killTree(pid) {
  if (isWindows) run('taskkill', ['/PID', String(pid), '/T', '/F'])
  else run('pkill', ['-TERM', '-P', String(pid)]), run('kill', ['-TERM', String(pid)])
}

// ---------------------------------------------------------------- settings

export const DEFAULT_SETTINGS = {
  // Sized from real runs on the default model: a plan is about $5, an
  // implementation $8, a fix round $12, a story that passes first time $16.
  stageBudgetUsd: 15, // cap for one agent stage
  storyBudgetUsd: 50, // cap for one story, all stages together
  dailyBudgetUsd: 50, // cap per calendar day, all repos together; only with an API key
  maxStoriesPerDay: 3, // stories started per calendar day, all repos together; only with an API key
  maxAgents: 3, // agents running at once, all repos together
  pollSeconds: 60,
  model: '', // empty: the CLI's default
  planModel: '', // for the planning stages; empty: same as `model`
  reviewModel: '', // for the review stage; empty: same as `model`
  useApiKey: false // false: agents run on the Claude subscription login
}

const SETTINGS_FILE = path.join(HOME, 'settings.json')

/** Read fresh every time so a change made in the UI reaches a runner that is already going. */
export function settings() {
  return { ...DEFAULT_SETTINGS, ...readJson(SETTINGS_FILE, {}) }
}

export function saveSettings(patch) {
  const next = settings()
  for (const key of ['stageBudgetUsd', 'storyBudgetUsd', 'dailyBudgetUsd', 'maxStoriesPerDay', 'pollSeconds']) {
    if (patch[key] === undefined) continue
    const value = Number(patch[key])
    if (!Number.isFinite(value) || value < 0) throw new Error(`${key} must be a number, 0 or more.`)
    next[key] = value
  }
  if (patch.maxAgents !== undefined) {
    const value = Number(patch.maxAgents)
    if (!Number.isInteger(value) || value < 1) throw new Error('maxAgents must be a whole number, 1 or more.')
    next.maxAgents = value
  }
  for (const key of ['model', 'planModel', 'reviewModel']) {
    if (patch[key] !== undefined) next[key] = String(patch[key]).trim()
  }
  if (patch.useApiKey !== undefined) next.useApiKey = Boolean(patch.useApiKey)
  writeJson(SETTINGS_FILE, next)
  return next
}

/**
 * The CLI prefers an API key over the claude.ai login, so the key has to be
 * taken out of the agents' environment for them to run on the subscription.
 */
export function agentEnv() {
  const env = { ...process.env }
  if (!settings().useApiKey) {
    delete env.ANTHROPIC_API_KEY
    delete env.ANTHROPIC_AUTH_TOKEN
  }
  return env
}

// ---------------------------------------------------------------- spend ledger

// Usage per calendar day, shared by every repo and kept on disk so the caps
// hold across restarts. Amounts are the CLI's API-price estimate of usage.
const LEDGER_FILE = path.join(HOME, 'ledger.json')
export const MIN_STAGE_BUDGET = 1 // not worth starting a stage with less than this left

export const today = () => new Date().toLocaleDateString('en-CA')
export const spentToday = () => readJson(LEDGER_FILE, {})[today()] || { costUsd: 0, stories: 0 }

export function record(costUsd, stories = 0) {
  const all = readJson(LEDGER_FILE, {})
  const day = all[today()] || { costUsd: 0, stories: 0 }
  all[today()] = { costUsd: Number((day.costUsd + costUsd).toFixed(4)), stories: day.stories + stories }
  writeJson(LEDGER_FILE, all)
}

/**
 * Why no new story may start today, or '' if one may. The daily caps only apply
 * when an API key is billed: on a subscription nothing is charged and the plan's
 * own usage limit is the stop.
 */
export function dailyStop() {
  const day = spentToday()
  const s = settings()
  if (!s.useApiKey) return ''
  if (day.costUsd >= s.dailyBudgetUsd - MIN_STAGE_BUDGET) {
    return `Daily cap reached: $${day.costUsd.toFixed(2)} of $${s.dailyBudgetUsd} used today.`
  }
  if (day.stories >= s.maxStoriesPerDay) {
    return `Daily story limit reached: ${day.stories} of ${s.maxStoriesPerDay} stories started today.`
  }
  return ''
}

// ---------------------------------------------------------------- agent slots

// One file per agent that is running, so the `maxAgents` limit holds across the
// runners of every repo. A slot whose owner has died is taken over.
const SLOT_DIR = path.join(HOME, 'slots')
const held = new Set()
process.on('exit', () => held.forEach((file) => rmSync(file, { force: true })))

/** Takes a free agent slot and returns the function that gives it back, or null if all are in use. */
export function takeSlot() {
  mkdirSync(SLOT_DIR, { recursive: true })
  for (let i = 0; i < settings().maxAgents; i++) {
    const file = path.join(SLOT_DIR, `${i}.pid`)
    if (held.has(file)) continue
    if (existsSync(file) && !pidAlive(Number(readJson(file, 0)))) rmSync(file, { force: true })
    try {
      writeFileSync(file, String(process.pid), { flag: 'wx' })
    } catch {
      continue // another runner has it
    }
    held.add(file)
    return () => {
      held.delete(file)
      rmSync(file, { force: true })
    }
  }
  return null
}

// ---------------------------------------------------------------- repos

const REPOS_FILE = path.join(HOME, 'repos.json')

/** Registered repos: [{ name: 'owner/repo', path }] */
export const repos = () => readJson(REPOS_FILE, [])

export function addRepo(dir) {
  const top = run('git', ['rev-parse', '--show-toplevel'], { cwd: dir })
  if (!top.ok) throw new Error(`${dir} is not a git repository.`)
  const repoDir = path.resolve(top.stdout.trim())
  const name = must('gh', ['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner'], { cwd: repoDir })
  const list = repos().filter((r) => r.name !== name)
  list.push({ name, path: repoDir })
  writeJson(REPOS_FILE, list)
  return { name, path: repoDir }
}

export function removeRepo(name) {
  writeJson(REPOS_FILE, repos().filter((r) => r.name !== name))
}

/** Where one repo's lock, status, log and run records live. */
export function repoPaths(name) {
  const dir = path.join(HOME, 'runs', name.replace(/[^A-Za-z0-9._-]+/g, '__'))
  return {
    dir,
    lock: path.join(dir, 'runner.lock'),
    status: path.join(dir, 'status.json'),
    log: path.join(dir, 'runner.log')
  }
}

/** The pid of the runner working on this repo, or null. */
export function runnerPid(name) {
  const pid = Number(readJson(repoPaths(name).lock, 0))
  return pidAlive(pid) ? pid : null
}

/**
 * Loads a repo's config from its main checkout. Agents work in a separate
 * worktree, so they cannot change the checks they are held to.
 */
export async function loadRepoConfig(repoDir) {
  const file = path.join(repoDir, CONFIG_NAME)
  if (!existsSync(file)) return { found: false, setup: [], checks: [], agentCommands: [], rules: [] }
  const mod = await import(`${pathToFileURL(file).href}?t=${Date.now()}`)
  return { found: true, setup: [], checks: [], agentCommands: [], rules: [], ...mod.default }
}

// ---------------------------------------------------------------- GitHub

export const LABEL = {
  ready: 'agent:ready',
  running: 'agent:running',
  review: 'agent:review',
  blocked: 'agent:blocked'
}
const LABEL_INFO = {
  [LABEL.ready]: ['0E8A16', 'Queue this story for the agent pipeline'],
  [LABEL.running]: ['FBCA04', 'The agent pipeline is working on this story'],
  [LABEL.review]: ['1D76DB', 'The agent pipeline opened a pull request'],
  [LABEL.blocked]: ['B60205', 'The agent pipeline stopped and needs a person']
}

export const gh = (repoDir, ghArgs, opts) => must('gh', ghArgs, { cwd: repoDir, ...opts })

export function ensureLabels(repoDir) {
  for (const [name, [color, description]] of Object.entries(LABEL_INFO)) {
    gh(repoDir, ['label', 'create', name, '--color', color, '--description', description, '--force'])
  }
}

/** Moves an issue to one pipeline label (or none), dropping the others. */
export function setLabel(repoDir, number, next) {
  const remove = Object.values(LABEL).filter((l) => l !== next)
  // Removing a label the issue does not have is an error, so do them one by one.
  for (const label of remove) run('gh', ['issue', 'edit', String(number), '--remove-label', label], { cwd: repoDir })
  if (next) gh(repoDir, ['issue', 'edit', String(number), '--add-label', next])
}

export async function ghAsync(repoDir, ghArgs, opts) {
  const result = await runAsync('gh', ghArgs, { cwd: repoDir, ...opts })
  if (!result.ok) throw new Error(`gh ${ghArgs.join(' ')} failed:\n${tail(result.out)}`)
  return result.stdout.trim()
}

/**
 * Moves an issue from one known pipeline label to another in a single call,
 * for the UI, where the four calls of `setLabel` are a wait the user can feel.
 * `current` and `next` are label names or falsy.
 */
export async function swapLabel(repoDir, number, current, next) {
  if ((current || null) === (next || null)) return
  const ghArgs = ['issue', 'edit', String(number)]
  if (current) ghArgs.push('--remove-label', current)
  if (next) ghArgs.push('--add-label', next)
  await ghAsync(repoDir, ghArgs)
}

// ---------------------------------------------------------------- pull requests

/** Head branches of the pull requests the pipeline opens. */
export const PIPELINE_BRANCH = /^(agents\/batch-|story\/\d)/
export const MERGE_METHODS = ['squash', 'merge', 'rebase']

/**
 * Merges a pull request and deletes its branch. Returns 'merged', or 'waiting'
 * when the base branch has requirements that are not met yet (required checks,
 * say) and GitHub has been told to merge it by itself once they are.
 */
export async function mergePr(repoDir, pr, method = 'squash') {
  if (!MERGE_METHODS.includes(method)) throw new Error(`mergeMethod must be one of ${MERGE_METHODS.join(', ')}, not "${method}".`)
  const ghArgs = ['pr', 'merge', String(pr), `--${method}`, '--delete-branch']
  const direct = await runAsync('gh', ghArgs, { cwd: repoDir })
  if (direct.ok) return 'merged'
  if (/--auto|policy prohibits/i.test(direct.out)) {
    const later = await runAsync('gh', [...ghArgs, '--auto'], { cwd: repoDir })
    if (later.ok) return 'waiting'
  }
  // The merge can succeed and the command still fail afterwards, on tidying up the local branch.
  const now = await runAsync('gh', ['pr', 'view', String(pr), '--json', 'state', '-q', '.state'], { cwd: repoDir })
  if (now.stdout.trim() === 'MERGED') return 'merged'
  throw new Error(`GitHub did not merge it: ${tail(direct.out, 6)}`)
}

// ---------------------------------------------------------------- features

// A feature is an issue with sub-stories: GitHub sub-issues, or a task list of
// issue references in its body. Queueing it builds its sub-stories as one batch.

const graphql = (query, repoName, extra = []) => {
  const [owner, name] = repoName.split('/')
  return ['api', 'graphql', '-H', 'GraphQL-Features: sub_issues', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`, ...extra]
}

/** gh arguments that ask how many sub-issues each open issue has. Read the answer with `subIssueCounts`. */
export const subIssueCountsArgs = (repoName) =>
  graphql(
    'query($owner:String!,$name:String!){repository(owner:$owner,name:$name){issues(first:100,states:OPEN,orderBy:{field:CREATED_AT,direction:DESC}){nodes{number subIssuesSummary{total completed}}}}}',
    repoName
  )

/** Map of issue number -> sub-issues that are still open. */
export function subIssueCounts(json) {
  const counts = new Map()
  for (const node of JSON.parse(json).data.repository.issues.nodes) {
    const open = node.subIssuesSummary.total - node.subIssuesSummary.completed
    if (open > 0) counts.set(node.number, open)
  }
  return counts
}

/** Issue numbers a body lists as a task list: `- [ ] #12` or the issue's URL. Other repos are ignored. */
export function taskListRefs(body, repoName) {
  const refs = []
  for (const match of (body || '').matchAll(/^\s*- \[[ xX]\] (?:#(\d+)|https:\/\/github\.com\/([^\s/]+\/[^\s/]+)\/issues\/(\d+))\s*$/gm)) {
    if (match[1]) refs.push(Number(match[1]))
    else if (match[2].toLowerCase() === repoName.toLowerCase()) refs.push(Number(match[3]))
  }
  return refs
}

/** The numbers of an issue's sub-stories, from GitHub's sub-issue links and from its task list. */
export function subStoryNumbers(repoDir, repoName, issue) {
  const numbers = new Set(taskListRefs(issue.body, repoName))
  try {
    const answer = gh(
      repoDir,
      graphql(
        'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){subIssues(first:100){nodes{number}}}}}',
        repoName,
        ['-F', `number=${issue.number}`]
      )
    )
    for (const node of JSON.parse(answer).data.repository.issue.subIssues.nodes) numbers.add(node.number)
  } catch {
    // no sub-issue links to read on this GitHub; the task list still counts
  }
  numbers.delete(issue.number)
  return [...numbers].sort((a, b) => a - b)
}

/** Pulls the checklist out of a story body. */
export function acceptanceCriteria(body) {
  return [...(body || '').matchAll(/^\s*- \[[ xX]\] (.+)$/gm)]
    .map((m) => m[1].trim())
    .filter((line) => !/^(#\d+|https:\/\/github\.com\/\S+\/issues\/\d+)$/.test(line)) // a reference to a sub-story is not a criterion
}
