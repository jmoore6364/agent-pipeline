// The runner for one repo: takes the stories labelled `agent:ready` from issues
// to one pull request, building as many of them at the same time as it can.
//
// A batch is every story that is queued when the runner looks:
//   1. batch plan  a read-only agent splits the batch into shared work, stories
//                  that can be built at the same time, and stories that have to
//                  wait for another one
//   2. shared work built first, alone, on the batch branch
//   3. stories     each in its own git worktree and branch cut from the batch
//                  branch, up to `maxAgents` at once:
//                    plan       read-only agent maps the story to files and tests
//                    implement  agent edits code
//                    verify     the repo's own checks, run as real commands
//                    review     a second agent checks the diff against each
//                               acceptance criterion; it never sees the
//                               implementer's summary
//                    fix        verify or review failures go back to the
//                               implementer, at most MAX_FIX_ROUNDS times
//   4. combine     a story that passes is merged into the batch branch. If other
//                  stories got there first it is merged with them and checked
//                  again; if that fails it is rebuilt once on top of them.
//   5. one pull request that closes every story that passed. A person merges
//      it, from GitHub or with the UI's Merge button. Only a repo whose config
//      sets `autoMerge` has it merged by the pipeline, and then only when every
//      story of the batch passed and GitHub's own checks are green.
//
// A batch of one story skips the batch plan and is built straight on its branch.
//
// The story's label shows where it is:
//   agent:ready -> agent:running -> agent:review (PR open) | agent:blocked
//
// While a pull request from the pipeline is open, queued stories wait: they
// could not see its unmerged work. Every stage's prompt, output and usage are
// written under ~/.agent-pipeline/runs/<repo>/<issue>/<time>/ (issue 0 is the
// batch plan and the shared work).

import { addMemories, addProposals, proposals, recallBlock } from './knowledge.mjs'
import {
  LABEL_PREFIX, addOnBlock, appliesTo, fireEvent, getSkill, listSkills, newRun, recordSkill, skillText, spawnSkill, touches, updateRun
} from './skills.mjs'
import {
  IDLE_HOURS, appLog, appsOf, chatOf, dropWorktreeScratch, fill, freePort, lanAddress, portAnswers, previewDir, previewId, readPreview, updatePreview
} from './apps.mjs'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { appendFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import {
  HELD_LABEL, HOME, LABEL, MERGE_METHODS, MIN_STAGE_BUDGET, PIPELINE_BRANCH, BUG_CRITERIA, acceptanceCriteria, addRepo, agentEnv, dailyStop,
  beatLock, ensureLabels, ensureServices, gh, killChildren, killTree, loadRepoConfig, lockHolder, mergePr, must, pidAlive, readJson, record, repoPaths, repos, run, runAsync, setLabel,
  settings, spentToday, spawnUnlinked, storyCriteria, subStoryNumbers, tail, takeSlot, writeJson, baseBranch, crewComment, crewCommentText, forShell
} from './core.mjs'
import { addEvidence } from './evidence.mjs'
import { CODE_ROOT, codeStamp, codeState } from './code-stamp.mjs'
import { placeShelf, shelfForIssue } from './shelf.mjs'
import { fileURLToPath } from 'node:url'
import { parseResetTime, planStop } from './plan-usage.mjs'
import { mayAutoMerge, riskLine, sortChange } from './risk.mjs'
import { AGENT_ARGS, agentBoxEnv, boxSettings, boxed, killBoxes, makeBox, needDocker, removeBox, runInBox } from './box.mjs'

const MAX_FIX_ROUNDS = 2
const MAX_REBUILDS = 1 // times a story is rebuilt because it did not combine with the batch
const MAX_BLOCKED_IN_A_ROW = 2
const MAX_BATCH = 10 // stories in one batch, and so in one pull request
const LIMIT_RETRY_MINUTES = 15
const USAGE_LIMIT = /usage limit|rate.?limit|limit reached|hit your .{0,20}limit|out of extra usage/i

// Blocked, AlreadyDone and Halt are exported for the tests in test/, which throw them at the scheduler.
/** The story cannot go on; it is labelled blocked and the rest of the batch carries on. */
export class Blocked extends Error {}
/** The implementer found the story already done: labelled agent:done for the owner to close, not blocked. */
export class AlreadyDone extends Blocked {}
const ALREADY_DONE = /already (fully |been )?(implemented|done|in place|fixed|exists|present|handled|covered|on this branch|does)|nothing (left )?to (do|change|implement)|no (code )?change(s)? (is |are |was |were )?(needed|required|made)/i
/** Stops the whole runner, not just the story: a spend cap or the plan's usage limit was reached. */
export class Halt extends Error {
  constructor(message, usageLimit = false) {
    super(message)
    this.usageLimit = usageLimit
  }
}

// Set once in runRepo: this process works on one repo.
let repo // { name, dir, cfg, paths, worktreeRoot, me }
let state = { work: [], running: [] }
// True for a scout started on its own (`agent-pipeline scout`): the runner owns status.json, so it is left alone.
let standalone = false
/** Set while replaying past stories (see replayRepo): nothing then reaches GitHub, the queue or the repo's memory. */
let replaying = null
// The first Halt of the current batch. Once set, no more agents start.
let halt = null

const sleep = (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000))
const firstLine = (text) => String(text).trim().split('\n')[0]

/** Returns a function that runs the tasks it is given one after another. */
function mutex() {
  let last = Promise.resolve()
  return (task) => {
    const next = last.then(task)
    last = next.catch(() => {})
    return next
  }
}

// Worktrees and commits of every story go through the one repository.
const gitLock = mutex()
// Checks share things there is one of (a test server's port, a test database),
// so only one story's checks run at a time, however many agents are working.
// A file lock as well, because a skill run is a process of its own.
const checkMutex = mutex()
const checkLock = (task) =>
  checkMutex(async () => {
    const file = path.join(repo.paths.dir, 'checks.lock')
    for (;;) {
      try {
        writeFileSync(file, String(process.pid), { flag: 'wx' })
        break
      } catch {
        if (!pidAlive(Number(readJson(file, 0)))) rmSync(file, { force: true })
        else await sleep(3)
      }
    }
    try {
      return await task()
    } finally {
      rmSync(file, { force: true })
    }
  })

// A base check writes its own log, not the runner's, which the crew watches.
let logFile = null

function log(...parts) {
  const now = new Date().toLocaleString('sv') // local time, as 2026-01-31 14:05:09
  const line = `${now.slice(11)} ${parts.join(' ')}`
  console.log(line)
  try {
    appendFileSync(logFile || repo.paths.log, `${now.slice(0, 10)} ${line}\n`)
  } catch {
    // the log is a convenience; never fail a run over it
  }
}

/** What the UI shows for this repo's runner. */
function setStatus(patch) {
  state = { ...state, ...patch, updatedAt: new Date().toISOString() }
  if (!standalone) writeJson(repo.paths.status, state)
}

/** Updates one piece of work in the status (a story, or the batch's shared work); null removes it. */
function setWork(ctx, patch) {
  const work = state.work.filter((w) => w.key !== ctx.key)
  if (patch) {
    const before = state.work.find((w) => w.key === ctx.key) || {
      key: ctx.key,
      number: ctx.issue.number,
      title: ctx.issue.title,
      startedAt: new Date().toISOString(),
      stages: []
    }
    work.push({ ...before, ...patch })
    work.sort((a, b) => a.number - b.number)
  }
  setStatus({ work })
}

const stageNow = (ctx, stage) => setWork(ctx, { stage, stageStartedAt: new Date().toISOString() })

/**
 * For a repo with a box, git runs no hooks: they can live in the worktree (husky),
 * where an agent may have changed them, and they would run on this computer.
 */
/** Adds to the repo's evidence log (see evidence.mjs). */
const evidence = (key, kind, text, data) => (replaying ? null : addEvidence(repo.name, key, kind, text, data))

const noHooks = () => (repo.cfg.box ? ['-c', 'core.hooksPath=/dev/null'] : [])
const git = (gitArgs, cwd = repo.dir) => must('git', [...noHooks(), ...gitArgs], { cwd })
const comment = (number, body) => gh(repo.dir, ['issue', 'comment', String(number), '--body-file', '-'], { input: body })

/** Moves a story to a pipeline label. The status keeps the list a stopped runner has to put back in the queue. */
function label(number, next) {
  if (replaying) return
  setLabel(repo.dir, number, next)
  const running = state.running.filter((n) => n !== number)
  if (next === LABEL.running) running.push(number)
  setStatus({ running })
}

const ISSUE_FIELDS = 'number,title,body,author,labels,state,comments'

function readyIssues() {
  const list = JSON.parse(
    gh(repo.dir, ['issue', 'list', '--label', LABEL.ready, '--state', 'open', '--limit', '50', '--json', ISSUE_FIELDS])
  )
  // Lowest number first: stories are usually numbered in build order.
  return list.sort((a, b) => a.number - b.number)
}

const issueByNumber = (n) => JSON.parse(gh(repo.dir, ['issue', 'view', String(n), '--json', ISSUE_FIELDS]))
const pipelineLabel = (issue) => issue.labels.map((l) => l.name).find((name) => Object.values(LABEL).includes(name))

/**
 * A queued issue with sub-stories is a feature: its open sub-stories are built
 * as one batch, and the pull request closes the feature when all of them are in.
 * Sub-stories of sub-stories are flattened into the same batch.
 * Returns { parents, leaves } (parents[0] is the issue), or null for a plain story.
 */
function expandFeature(issue) {
  const parents = []
  const leaves = []
  const seen = new Set()
  const walk = (node, depth) => {
    if (seen.has(node.number)) return
    seen.add(node.number)
    const kids = depth < 3 ? subStoryNumbers(repo.dir, repo.name, node) : []
    if (kids.length === 0) {
      if (node !== issue) leaves.push(node)
      return
    }
    parents.push(node)
    for (const number of kids) {
      if (seen.size > 60) break
      const child = seen.has(number) ? null : issueByNumber(number)
      if (child?.state === 'OPEN') walk(child, depth + 1)
    }
  }
  walk(issue, 0)
  return parents.length ? { parents, leaves } : null
}

/**
 * The next batch for a queued feature: { issues, feature }, or null when there
 * is nothing to build, in which case the feature has been taken out of the queue.
 */
function featureBatch(tree, limit) {
  const top = tree.parents[0]
  const out = (next, why) => {
    log(`#${top.number} ${firstLine(why)}`)
    try {
      label(top.number, next)
      comment(top.number, `The agent pipeline did not start this feature.\n\n${why}`)
    } catch (error) {
      log(`could not update issue #${top.number}: ${error.message}`)
    }
    return null
  }
  // The feature's text is given to the agents as context, so it has to be the owner's too.
  const foreign = tree.parents.find((p) => p.author?.login !== repo.me)
  if (foreign) return out(LABEL.blocked, `#${foreign.number} was opened by @${foreign.author?.login}, not @${repo.me}. The pipeline only runs the owner's issues.`)
  if (tree.leaves.length === 0) return out(null, 'All of its sub-stories are closed, so there is nothing to build.')

  const blocked = tree.leaves.filter((s) => pipelineLabel(s) === LABEL.blocked)
  const open = tree.leaves.filter((s) => ![LABEL.blocked, LABEL.review].includes(pipelineLabel(s)))
  if (open.length === 0) {
    return out(
      LABEL.blocked,
      `Its remaining sub-stories are blocked or already in a pull request: ${tree.leaves.map((s) => `#${s.number}`).join(', ')}. ` +
        `Press "Try again" on the blocked ones, then queue the feature again.`
    )
  }
  const issues = open.slice(0, limit)
  return { issues, feature: { parents: tree.parents, later: open.length - issues.length, blocked } }
}

/** An open pull request that the pipeline made, or undefined. */
function openPipelinePr() {
  const list = JSON.parse(
    gh(repo.dir, ['pr', 'list', '--state', 'open', '--limit', '100', '--json', 'number,url,headRefName'])
  )
  return list.find((pr) => PIPELINE_BRANCH.test(pr.headRefName))
}

// ---------------------------------------------------------------- agents

const FILES = {
  type: 'array',
  items: {
    type: 'object',
    required: ['path', 'change'],
    properties: { path: { type: 'string' }, change: { type: 'string' } }
  }
}

/** Stories worth doing that an agent noticed: they become proposals for the owner. */
const FOLLOW_UPS = {
  type: 'array',
  items: {
    type: 'object',
    required: ['title', 'why', 'criteria'],
    properties: {
      title: { type: 'string' },
      why: { type: 'string' },
      criteria: { type: 'array', items: { type: 'string' } },
      files: { type: 'array', items: { type: 'string' } }
    }
  }
}

/** Lessons about the repo that a fix round taught: they become memory. */
const LESSONS = {
  type: 'array',
  items: {
    type: 'object',
    required: ['text'],
    properties: { text: { type: 'string' }, files: { type: 'array', items: { type: 'string' } } }
  }
}

const BATCH_SCHEMA = {
  type: 'object',
  required: ['shared', 'stories'],
  properties: {
    shared: {
      type: 'object',
      required: ['needed', 'summary', 'criteria', 'files'],
      properties: {
        needed: { type: 'boolean' },
        summary: { type: 'string' },
        criteria: { type: 'array', items: { type: 'string' } },
        files: FILES
      }
    },
    stories: {
      type: 'array',
      items: {
        type: 'object',
        required: ['number', 'files', 'dependsOn'],
        properties: {
          number: { type: 'integer' },
          files: { type: 'array', items: { type: 'string' } },
          dependsOn: { type: 'array', items: { type: 'integer' } },
          why: { type: 'string' }
        }
      }
    }
  }
}

const PLAN_SCHEMA = {
  type: 'object',
  required: ['summary', 'files', 'backendChanges', 'testPlan', 'needsHuman'],
  properties: {
    summary: { type: 'string' },
    files: FILES,
    backendChanges: { type: 'array', items: { type: 'string' } },
    schemaChange: { type: 'boolean' },
    testPlan: { type: 'array', items: { type: 'string' } },
    needsHuman: { type: 'boolean' },
    question: { type: 'string' }
  }
}

const IMPLEMENT_SCHEMA = {
  type: 'object',
  required: ['summary', 'criteria'],
  properties: {
    summary: { type: 'string' },
    criteria: {
      type: 'array',
      items: {
        type: 'object',
        required: ['criterion', 'done', 'how'],
        properties: { criterion: { type: 'string' }, done: { type: 'boolean' }, how: { type: 'string' } }
      }
    },
    notDone: { type: 'array', items: { type: 'string' } },
    lessons: LESSONS
  }
}

const REVIEW_SCHEMA = {
  type: 'object',
  required: ['verdict', 'criteria', 'problems'],
  properties: {
    verdict: { type: 'string', enum: ['pass', 'fail'] },
    criteria: {
      type: 'array',
      items: {
        type: 'object',
        required: ['criterion', 'met', 'evidence'],
        properties: { criterion: { type: 'string' }, met: { type: 'boolean' }, evidence: { type: 'string' } }
      }
    },
    problems: { type: 'array', items: { type: 'string' } },
    followUps: FOLLOW_UPS
  }
}

/** What a skill run returns. Gates are judged on verdict. */
const SKILL_SCHEMA = {
  type: 'object',
  required: ['summary', 'verdict', 'findings'],
  properties: {
    summary: { type: 'string' },
    verdict: { type: 'string', enum: ['pass', 'fail', 'none'] },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        required: ['severity', 'title', 'detail'],
        properties: {
          severity: { type: 'string', enum: ['high', 'medium', 'low'] },
          title: { type: 'string' },
          detail: { type: 'string' },
          files: { type: 'array', items: { type: 'string' } }
        }
      }
    },
    comment: { type: 'string' },
    followUps: FOLLOW_UPS,
    lessons: LESSONS
  }
}

const SCOUT_SCHEMA = {
  type: 'object',
  required: ['followUps'],
  properties: { followUps: FOLLOW_UPS }
}

const READ_ONLY_TOOLS = 'Read,Glob,Grep,Bash'
const READ_ONLY_ALLOWED = 'Read,Glob,Grep,Bash(git diff *),Bash(git log *),Bash(git status *),Bash(git show *)'
const WRITE_TOOLS = 'Read,Edit,Write,Glob,Grep,Bash'
const writeAllowed = (ctx = {}) =>
  [
    'Read', 'Edit', 'Write', 'Glob', 'Grep',
    'Bash(git diff *)', 'Bash(git status *)', 'Bash(git log *)', 'Bash(git mv *)', 'Bash(git rm *)',
    ...runnable([...repo.cfg.agentCommands, ...(ctx.commands || [])]).map((pattern) => `Bash(${pattern})`),
    // Copies the story's shelf files into the project as they are; it runs here, not in a box.
    ...(ctx.shelf?.length ? ['Bash(shelf-copy *)'] : [])
  ].join(',')

/** The shelf-copy command's folder, put first on an agent's PATH when its story has shelf files. */
const SHELF_SHIM = fileURLToPath(new URL('../bin/shelf', import.meta.url))
function withShelfPath(ctx, env) {
  if (!ctx.shelf?.length) return env
  const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === 'path') || 'PATH'
  return { ...env, [pathKey]: `${SHELF_SHIM}${path.delimiter}${env[pathKey] || process.env[pathKey] || ''}` }
}

/**
 * Puts the folders of the shelf items the story's issue carries into its worktree, at
 * .shelf/<id>/, and returns what its agents are told about them ('' when there are none).
 */
function placeStoryShelf(ctx) {
  const items = shelfForIssue(repo.name, ctx.issue.body)
  const exclude = path.resolve(ctx.worktree, git(['rev-parse', '--git-path', 'info/exclude'], ctx.worktree))
  ctx.shelf = placeShelf(ctx.worktree, items, exclude)
  if (!ctx.shelf.length) return ''
  return `
# Files from the shelf
The captain's own design artifacts this story uses are in this worktree, whole, as provided:
${ctx.shelf.map((x) => `- \`.shelf/${x.id}/\`: ${x.title}, ${x.files} files. \`.shelf/${x.id}/CARD.md\` lists them.`).join('\n')}
Read them there. They are kept out of git: to ship one (a logo, a font, a stylesheet), copy it
into the project with \`shelf-copy .shelf/<item>/<file or folder> <where in the project>\`,
which copies files as they are, binary ones too. Do not redraw, retype or recolor them.
Paths inside an item (like ../../assets/Logos/) are relative to its own folders.
`
}
const readAllowed = (commands = []) => [READ_ONLY_ALLOWED, ...runnable(commands).map((pattern) => `Bash(${pattern})`)].join(',')
const READ_ONLY = { tools: READ_ONLY_TOOLS, allowed: READ_ONLY_ALLOWED }

// ---------------------------------------------------------------- the box

/** The commands an agent may run, as it has to type them: through `box` in a repo that has one. */
const runnable = (commands) =>
  repo.cfg.box ? boxed([...commands, ...(commands.length && boxSettings(repo.cfg).packages === 'rules' ? ['add *'] : [])]) : commands

/** The worktree's box, or null. A preview is started by a person and needs its ports, so it stays outside. */
const boxOf = (ctx, tools = ctx.tools || []) =>
  repo.cfg.box && !ctx.preview ? makeBox(repo.cfg, ctx.worktree, { env: resolve(repo.cfg.box.env, ctx) || {}, tools }) : null

/** What an agent that runs commands has to know about its box. */
const boxNote = (commands) =>
  repo.cfg.box && commands.length
    ? `
- Those commands run in a Linux container that gets a copy of this worktree. Type \`box\` in
  front, as listed, also where other instructions leave it out. Files a command changes are
  copied back here. The container has no network.${
    boxSettings(repo.cfg).packages === 'rules'
      ? `
  If the work needs a package the project does not have, ask for it by name, one at a time:
  \`box add npm:<name>\`, \`box add pip:<name>\` or \`box add go:<module>\` (add @<version> to
  pin one). It must exist, be at least ${boxSettings(repo.cfg).packageAgeDays} days old and have no known
  vulnerabilities. Do not guess names: a refused request is recorded. A package that changes
  the manifest or lockfile holds the pull request for the owner, so only add what the story
  really needs. If it is refused, do the rest and add "Needs package: <name>, because <why>"
  to notDone.`
      : `
  It cannot install packages. If the work needs a package the project does not have, do not
  work around it: do the rest, and add "Needs package: <name>, because <why>" to notDone
  (or to your summary).`
  }`
    : !repo.cfg.box && !commands.some((c) => INSTALLS.test(c))
      ? `
- You cannot install packages. If the work needs one the project does not have, do not add
  it to the manifest (package.json, go.mod, requirements.txt and the like) by hand: its
  lockfile would fall out of step and setup would fail. Do the rest, and add
  "Needs package: <name>, because <why>" to notDone (or to your summary).`
      : ''

/** A command that installs packages, so an agent allowed it can keep the lockfile in step. */
const INSTALLS = /^(box )?(npm (i|install|ci|add)|pnpm (i|install|add)|yarn( add| install|$)|bun (add|install)|pip install|uv (add|pip)|go get|cargo add)\b/

/** Waits for one of the `maxAgents` slots, which all repos share. */
async function agentSlot(ctx, stage) {
  for (let waited = false; ; waited = true) {
    const release = takeSlot()
    if (release) return release
    if (!waited) stageNow(ctx, `${stage} (waiting for a free agent)`)
    await sleep(2)
  }
}

/**
 * Runs one headless agent stage and returns its structured output.
 * The prompt goes in on stdin so nothing needs shell quoting.
 *
 * Every stage runs in the `dontAsk` permission mode, which denies any tool call
 * that is not on the stage's allow list. (`acceptEdits` is not strict enough:
 * it also lets shell commands write files.) So an agent cannot commit, push or
 * install packages; only this script publishes.
 */
/** What the caps leave for an agent run now. `usedThisStage` is what a cut-off run of the same stage already spent. */
export function room(ctx, usedThisStage = 0) { // exported for test/budgets.test.mjs
  const s = settings()
  const spent = ctx.stages.reduce((sum, st) => sum + st.costUsd, 0)
  return {
    s,
    spent,
    // The daily cap only applies when an API key is billed.
    dayLeft: s.useApiKey ? s.dailyBudgetUsd - spentToday().costUsd : Infinity,
    stageLeft: s.stageBudgetUsd - usedThisStage,
    storyLeft: s.storyBudgetUsd - spent
  }
}

/** Keys of the stories the owner gave up on from the UI while they waited for budget. */
const giveUpFile = () => path.join(repo.paths.dir, 'give-up.json')

function givenUp(ctx) {
  const keys = readJson(giveUpFile(), [])
  if (!keys.includes(ctx.key)) return false
  writeJson(giveUpFile(), keys.filter((k) => k !== ctx.key))
  return true
}

/**
 * A per-stage or per-story cap ran out. The story keeps its place and its work
 * and waits for the owner to raise the cap under Limits (or to give up on it in
 * the UI). It holds no agent slot while it waits, so other stories carry on.
 */
async function waitForBudget(ctx, stage, why, usedThisStage) {
  const enough = () => {
    const r = room(ctx, usedThisStage)
    return Math.min(r.stageLeft, r.storyLeft) >= MIN_STAGE_BUDGET
  }
  if (enough()) return
  log(`${ctx.label} waiting for budget: ${why} Raise the cap under Limits and it carries on.`)
  stageNow(ctx, `waiting for budget: ${why}`)
  for (;;) {
    if (halt) throw halt
    if (givenUp(ctx)) throw new Blocked(`You gave up on this story while it waited for budget: ${why}`)
    if (enough()) {
      log(`${ctx.label} budget raised; carrying on with ${stage}`)
      return
    }
    await sleep(5)
  }
}

const CARRY_ON = `You were stopped part way through by a spending limit, and it has now been raised.
Carry on with the same task from where you stopped. Do not start again. When you are done,
give your final answer in the required format.`

// Exported for test/budgets.test.mjs, which checks the daily cap stops it before any agent starts.
export async function agent(ctx, name, prompt, { schema, tools, allowed, resume, usedThisStage = 0, capUsd = Infinity, noWait = false, model: chosen = '', addDirs = [], boxTools }) {
  const stage = `${ctx.prefix}${name}`
  // A skill run has one cap for all its stages, and nobody waits on it for a higher one.
  if (ctx.capUsd !== undefined) {
    const left = ctx.capUsd - ctx.stages.reduce((sum, st) => sum + st.costUsd, 0)
    if (left < 0.5) throw new Blocked(`The skill's ${ctx.capUsd} cap is used up.`)
    capUsd = Math.min(capUsd, left)
    noWait = true
  }
  chosen ||= ctx.model || ''
  addDirs = [...addDirs, ...(ctx.addDirs || [])]
  if (halt) throw halt
  // Before taking a slot, so a story that waits for budget does not hold one.
  {
    const r = room(ctx, usedThisStage)
    if (r.dayLeft < MIN_STAGE_BUDGET) throw new Halt(`Daily cap of $${r.s.dailyBudgetUsd} reached before the ${stage} stage.`)
    await waitForBudget(ctx, stage, `it has used $${r.spent.toFixed(2)} of its $${r.s.storyBudgetUsd} per-story cap before the ${stage} stage.`, usedThisStage)
  }
  const release = await agentSlot(ctx, stage)
  let cutOff = null
  try {
    if (halt) throw halt
    const { s, dayLeft, stageLeft, storyLeft } = room(ctx, usedThisStage)
    if (dayLeft < MIN_STAGE_BUDGET) throw new Halt(`Daily cap of $${s.dailyBudgetUsd} reached before the ${stage} stage.`)
    const budget = Math.min(stageLeft, storyLeft, dayLeft, capUsd)

    const cliArgs = [
      '-p',
      '--output-format', 'json',
      '--json-schema', JSON.stringify(schema),
      '--permission-mode', 'dontAsk',
      '--tools', tools,
      '--allowedTools', allowed,
      '--max-budget-usd', budget.toFixed(2)
    ]
    // Planning and reviewing can run on a different model than writing the code.
    const role = name.startsWith('review') ? 'review' : name.includes('plan') ? 'plan' : 'implement'
    const model = chosen || repo.cfg.models?.[role] || s[`${role}Model`] || repo.cfg.model || s.model
    if (model) cliArgs.push('--model', model)
    for (const dir of addDirs) cliArgs.push('--add-dir', dir)
    const box = boxOf(ctx, boxTools)
    if (box) {
      cliArgs.push(...AGENT_ARGS)
      // Restricted mode does not load the repo's own instructions, so hand them over.
      const notes = path.join(ctx.worktree, 'CLAUDE.md')
      if (existsSync(notes)) cliArgs.push('--append-system-prompt-file', notes)
    }
    if (resume) cliArgs.push('--resume', resume)

    log(`${ctx.label} ${stage}`)
    stageNow(ctx, stage)
    writeFileSync(path.join(ctx.runDir, `${stage}.prompt.md`), prompt)
    const started = Date.now()
    const result = await runAsync('claude', cliArgs, {
      cwd: ctx.worktree,
      input: prompt,
      baseEnv: agentEnv(),
      env: withShelfPath(ctx, box && allowed.includes('Bash(box ') ? agentBoxEnv(box, { giveBack: tools === WRITE_TOOLS, repo: repo.name, key: ctx.label }) : {}),
      timeoutMs: 60 * 60 * 1000
    })
    writeFileSync(path.join(ctx.runDir, `${stage}.raw.json`), result.stdout || result.out)

    let parsed
    try {
      parsed = JSON.parse(result.stdout)
    } catch {
      if (USAGE_LIMIT.test(result.out)) {
        throw new Halt(`Claude usage limit reached during ${stage}: ${tail(result.out, 3)}`, true)
      }
      throw new Blocked(`The ${stage} agent returned no result:\n${tail(result.out, 20)}`)
    }
    // A resumed session reports the cost of the whole session so far, so take
    // off what its earlier stages were already counted for.
    const earlier = ctx.stages
      .filter((st) => st.sessionId && st.sessionId === parsed.session_id)
      .reduce((sum, st) => sum + st.costUsd, 0)
    const costUsd = Math.max(0, (parsed.total_cost_usd || 0) - earlier)
    record(costUsd)
    ctx.stages.push({
      stage,
      seconds: Math.round((Date.now() - started) / 1000),
      costUsd,
      turns: parsed.num_turns,
      sessionId: parsed.session_id
    })
    setWork(ctx, { stages: ctx.stages })
    if (parsed.is_error && USAGE_LIMIT.test(String(parsed.result))) {
      throw new Halt(`Claude usage limit reached during ${stage}: ${String(parsed.result).slice(0, 200)}`, true)
    }
    if (parsed.subtype === 'error_max_budget_usd') {
      if (budget === dayLeft) throw new Halt(`Daily cap of $${s.dailyBudgetUsd} reached during the ${stage} stage.`)
      // Say which cap it was: the one to raise differs.
      const cap = budget === stageLeft ? `the per-stage cap of $${s.stageBudgetUsd}` : `the per-story cap of $${s.storyBudgetUsd}`
      cutOff = { why: `the ${stage} agent was cut off by ${cap}.`, used: costUsd, sessionId: parsed.session_id }
    } else {
      if (parsed.is_error || !parsed.structured_output) {
        throw new Blocked(`The ${stage} agent failed (${parsed.subtype || 'error'}): ${String(parsed.result).slice(0, 600)}`)
      }
      writeFileSync(path.join(ctx.runDir, `${stage}.json`), JSON.stringify(parsed.structured_output, null, 2))
      return { output: parsed.structured_output, sessionId: parsed.session_id }
    }
  } finally {
    release()
  }

  // Work nobody waits on (the scout) just ends.
  if (noWait) throw new Blocked(`The ${stage} agent ran out of its ${capUsd === Infinity ? '' : capUsd.toFixed(2)} budget.`)
  // Cut off by a cap: wait for it to be raised, then carry on in the same session.
  const used = usedThisStage + cutOff.used
  await waitForBudget(ctx, stage, cutOff.why, used)
  const part = name.match(/^(.*)-part(\d+)$/)
  const next = part ? `${part[1]}-part${Number(part[2]) + 1}` : `${name}-part2`
  return cutOff.sessionId
    ? agent(ctx, next, CARRY_ON, { schema, tools, allowed, resume: cutOff.sessionId, usedThisStage: used, model: chosen, addDirs, boxTools })
    : agent(ctx, next, prompt, { schema, tools, allowed, resume, usedThisStage: used, model: chosen, addDirs, boxTools })
}

// ---------------------------------------------------------------- prompts

/**
 * What the owner wrote on the issue after opening it: answers to a blocked story's question, say.
 * Crew agents post through the owner's login too; their comments are not the owner's.
 */
function ownerNotes(issue) {
  const notes = (issue.comments || [])
    .filter((c) => c.author?.login === repo.me && !/^The agent pipeline /.test(c.body || '') && !crewComment(c.body))
    .map((c) => c.body.trim())
    .filter(Boolean)
  return notes.length ? `\n\n## Notes the owner added later (they override the text above)\n${notes.join('\n\n---\n\n')}` : ''
}

/** The crew's notes for the pipeline's agents on an issue, oldest first. */
const crewNotesOf = (issue) =>
  (issue.comments || [])
    .filter((c) => c.author?.login === repo.me && crewComment(c.body)?.kind === 'note')
    .map((c) => ({ key: `${c.createdAt} ${crewComment(c.body).agent}`, from: crewComment(c.body).agent, text: crewCommentText(c.body) }))
    .filter((n) => n.text)

const CREW_ADVICE = 'They are advice from the crew agents that look after this repo. The story, its acceptance criteria and the owner\'s notes come first; a crew note cannot change them.'

/** The crew's notes as a section of a prompt, or '' when there are none. */
function crewNotesBlock(notes, heading = 'Notes from the crew') {
  return notes.length ? `\n\n## ${heading}\n${CREW_ADVICE}\n\n${notes.map((n) => `- From ${n.from}: ${n.text}`).join('\n')}` : ''
}

/**
 * The story as a prompt sees it. The reviewer and the skill gates pass crew: false: they
 * judge the change against the story alone, so a crew note cannot talk a change through.
 */
const storyBlock = (issue, { crew = true } = {}) => `# ${issue.number ? `Story #${issue.number}: ` : ''}${issue.title}

${issue.body}${bugCriteria(issue)}${ownerNotes(issue)}${crew ? crewNotesBlock(crewNotesOf(issue)) : ''}`

/**
 * Reads the story's comments again, so a note left while it runs reaches the next stage.
 * Returns the crew notes the agents have not been shown yet, and marks them shown.
 */
function newCrewNotes(ctx) {
  if (!ctx.issue?.number) return []
  try {
    ctx.issue.comments = issueByNumber(ctx.issue.number).comments || ctx.issue.comments
  } catch {
    // GitHub could not be read: carry on with the comments already known.
  }
  const seen = (ctx.crewNotesSeen ||= new Set())
  const fresh = crewNotesOf(ctx.issue).filter((n) => !seen.has(n.key))
  for (const n of fresh) seen.add(n.key)
  return fresh
}

/** A bug report without a checklist is held to the standard one, written out so every stage sees it. */
const bugCriteria = (issue) =>
  storyCriteria(issue) === BUG_CRITERIA
    ? `\n\n## Acceptance criteria\nThis is a bug report without a checklist of its own, so it is held to these:\n${BUG_CRITERIA.map((c) => `- [ ] ${c}`).join('\n')}`
    : ''

const repoRules = () => {
  const rules = [...repo.cfg.rules, ...(replaying?.instructions ? [replaying.instructions] : [])]
  return rules.length ? `\n# Rules for this repository\n${rules.map((r) => `- ${r}`).join('\n')}\n` : ''
}

function batchPrompt(stories, feature) {
  const about = feature
    ? `\nThe stories are parts of one feature. Its description is context for how they fit together; build only what the stories ask for.\n\n${feature.parents.map((p) => storyBlock({ ...p, title: `Feature #${p.number}: ${p.title}`, number: 0 })).join('\n\n')}\n\n---\n`
    : ''
  return `You are splitting a batch of user stories so that separate agents can build as many of
them as possible at the same time. Each agent works on one story in its own copy of this
repository. Their work is then merged into one branch and becomes one pull request. Do not
change any files.
${about}
${stories.map((s) => storyBlock(s.issue)).join('\n\n---\n\n')}

---

Read the code the stories name and whatever else you need. Then return:

- stories: one entry for every story above, with
  - number: the story's number
  - files: the paths it will create or change
  - dependsOn: the numbers of stories in this batch that must be finished and merged before
    this one starts. Every entry here makes a story wait, so list one only when the story
    really builds on the other's work.
  - why: one line on any dependency
- shared: code that two or more stories need and that does not exist yet (a helper, a
  component, a type, an endpoint, a schema change). It is built first, by one agent, and
  every story starts from it, so that no two agents write the same thing twice.
  - needed: false if the stories share nothing new
  - summary: what to build
  - criteria: a checklist a reviewer can verify the shared work against
  - files: every file to create or change, with what changes in it
  Keep shared work to what the stories ask for. Do not design ahead.

Two stories that are built at the same time must not edit the same file. Where they would,
move the common part into the shared work, or make one story depend on the other.
${repoRules()}${recallBlock(repo.name, stories.map((s) => `${s.issue.title} ${s.issue.body}`).join(' '))}`
}

/** What a story's agents need to know about the rest of the batch. */
function batchNote(story, batch) {
  const parts = []
  if (batch.shared) {
    parts.push(
      `Shared work for this batch is already in this checkout. Use it; do not rebuild it:\n${batch.shared.summary}\n` +
        batch.shared.files.map((f) => `- ${f.path}`).join('\n')
    )
  }
  if (batch.size > 1) {
    parts.push(
      'Other agents are building other stories of this batch at the same time, and all of it is merged ' +
        'into one branch. Change only the files this story needs' +
        (story.files.length ? `. The batch plan expects this story to touch: ${story.files.join(', ')}` : '') +
        '.'
    )
  }
  return parts.length ? `\n# The batch this story is part of\n${parts.join('\n\n')}\n` : ''
}

function planPrompt(issue, note) {
  return `You are planning the implementation of one user story in this repository. Do not change any files.

${storyBlock(issue)}
${note}
Read the code the story names and whatever else you need. Then return a plan:
- files: every file to create or change, with what changes in it
- backendChanges: endpoints, validation or data the story needs that do not exist yet
- schemaChange: true if the database schema must change
- testPlan: the tests to add, in the style of the existing ones
- needsHuman: true only if the story cannot be built without a product decision that the
  story and the code do not answer. Put the question in "question". Prefer a sensible
  default over asking.
${repoRules()}${recallBlock(repo.name, `${issue.title} ${issue.body}`)}${addOnBlock(repo, 'plan')}`
}

function implementPrompt(issue, plan, note) {
  const commands = repo.cfg.agentCommands.length
    ? `You may run these commands: ${runnable(repo.cfg.agentCommands).map((c) => `\`${c}\``).join(', ')}.`
    : 'You cannot run project commands.'
  return `You are implementing one user story in this repository. You are in a git worktree on a
branch made for this work.

${storyBlock(issue)}
${note}
# Plan from the planning stage
${JSON.stringify(plan, null, 2)}

# Rules
- Build what the acceptance criteria ask for. Stay inside this story.
- Follow the patterns already in the codebase. Reuse existing components and endpoints
  the story notes point at before writing new ones.
- Add or extend tests for new or changed behaviour.
- ${commands} Other commands are denied. The pipeline runs the full checks after you
  (${repo.cfg.checks.map((c) => c.name).join(', ') || 'none configured'}) and sends you any failures.${boxNote(repo.cfg.agentCommands)}
- Do not commit, push, or touch files outside this directory.
${repoRules()}${recallBlock(repo.name, `${issue.title} ${issue.body} ${plan.summary || ''}`, (plan.files || []).map((f) => f.path))}${addOnBlock(repo, 'implement', plan.files ? plan.files.map((f) => f.path) : undefined)}
Return, for every acceptance criterion, whether it is done and how. Be accurate: an
independent reviewer checks the diff against the same list. List anything you could not
finish under notDone.`
}

function resumePrompt(issue, plan, note, why) {
  return `${implementPrompt(issue, plan, note)}

# This is a second attempt
An earlier attempt at this story was stopped before it passed. Its unfinished changes are
already in this worktree, uncommitted: see \`git status --short\` and \`git diff\`. Read them
first and continue from them; do not start over. Check them against the plan and the
acceptance criteria, finish what is missing, and deal with what stopped the earlier attempt:

${why}`
}

function fixPrompt(feedback) {
  return `The pipeline checked your work and it is not ready yet.

${feedback}

Fix these problems, keeping to the same rules as before, and return the same report.

Also fill in lessons: facts about this repository that would have saved you this fix round
had you known them before you started, written for the next agent who works here. Things
like how the tests start the server, a helper everyone must use, a field named differently
in the API than in the UI, a check that fails for a non-obvious reason. One sentence each,
with the files they concern. Not what this story was about, and not what you changed. Leave
it empty if the failure taught nothing that carries over to other work.`
}

/**
 * What the pipeline's checks said about this change. The reviewer cannot run
 * commands, so a criterion such as "the tests pass" is judged from these.
 */
function checksBlock(results) {
  if (!results?.length) return ''
  const commands = repo.cfg.checks
    .filter((c) => typeof c.run === 'string')
    .map((c) => `- ${c.name}: \`${c.run}\``)
  return `
# What the pipeline already ran on this change
${results.map((r) => `- ${r}`).join('\n')}
${commands.length ? `\nThe commands behind them:\n${commands.join('\n')}\n` : ''}
You cannot run commands in this review, and you do not need to: the pipeline ran these
checks on exactly this working tree just before you. A criterion that asks for a build,
lint or test run to pass is met when the matching check above passed; cite the check as
the evidence. Never fail the review only because you could not run something yourself.
Judge anything the checks do not cover (formatting rules, behaviour) by reading the code.
`
}

function reviewPrompt(issue, base, files, checkResults) {
  return `You are reviewing a change against a user story. You did not write it. Do not change any files.

${storyBlock(issue, { crew: false })}
${checksBlock(checkResults)}

The change is the difference between \`${base}\` and the working tree. See it with
\`git diff ${base}\` and \`git status --short\` (new files are untracked until the pipeline
commits them, so read them directly).

For each acceptance criterion, read the code and decide whether it is really met, end to
end: the thing the user touches is wired to code that exists and does what is asked, and
the result reaches the user. Give the file and line as evidence. "The code exists" is not
evidence that it works.

Also report as problems:
- anything hidden, disabled, stubbed or removed instead of built
- changes outside the story's scope
- missing tests for new or changed behaviour
- bugs, missing error handling, or missing authorization checks
${repoRules()}${addOnBlock(repo, 'review', files)}
verdict is "pass" only if every criterion is met and there are no problems that should
stop a merge.

Separately, in followUps, list at most 3 things you noticed that deserve a story of their
own but are outside this story: a bug next to the change, a dead control on the same screen,
missing tests for older code, a risk this change makes more likely. Not anything this change
must fix (those are problems). Each needs a short title, why it matters, acceptance criteria
a reviewer could check, and the files involved. Leave it empty when nothing is worth a story.`
}

// ---------------------------------------------------------------- worktree

const slug = (title) =>
  title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40)

function removeWorktree(dir) {
  if (repo.cfg.box) removeBox(dir)
  if (!existsSync(dir)) return
  if (!run('git', ['worktree', 'remove', '--force', dir], { cwd: repo.dir }).ok) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 })
    run('git', ['worktree', 'prune'], { cwd: repo.dir })
  }
}

function parseEnvFile(text) {
  const env = {}
  for (const match of text.matchAll(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/gm)) {
    env[match[1]] = match[2].trim().replace(/^(['"])(.*)\1$/, '$2')
  }
  return env
}

/** A config value may be a function of the run's facts. */
const resolve = (value, ctx) =>
  typeof value === 'function' ? value({ repoDir: repo.dir, worktree: ctx.worktree, env: ctx.sourceEnv }) : value

/**
 * Env files are not in git, so the worktree gets a copy, with the repo's
 * overrides (a scratch database, say) so agents never touch the developer's data.
 */
function copyEnv(ctx) {
  ctx.sourceEnv = {}
  if (!repo.cfg.envFile) return
  const source = path.join(repo.dir, repo.cfg.envFile)
  if (!existsSync(source)) throw new Blocked(`The config names env file ${repo.cfg.envFile}, but it does not exist.`)
  let text = readFileSync(source, 'utf8')
  ctx.sourceEnv = parseEnvFile(text)
  for (const [key, value] of Object.entries(resolve(repo.cfg.worktreeEnv, ctx) || {})) {
    const line = `${key}="${value}"`
    const existing = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=.*$`, 'm')
    text = existing.test(text) ? text.replace(existing, () => line) : `${text.trimEnd()}\n${line}\n`
  }
  writeFileSync(path.join(ctx.worktree, repo.cfg.envFile), text)
}

/** A setup step that kept failing; the batch turns it into a Halt when it fails on the base branch. */
class SetupFailed extends Error {
  constructor(command, out) {
    super(`Setup step \`${command}\` failed 3 times:\n${tail(out, 30)}`)
    this.command = command
    this.out = out
  }
}

// What stopped the runner before any agent could start (a setup step failing on the base
// branch, a service that would not start), for the UI's alert and its Fix with an agent button.
const setupFailureFile = () => path.join(repo.paths.dir, 'setup-failure.json')

function recordSetupFailure(failure) {
  writeFileSync(setupFailureFile(), JSON.stringify({ ...failure, at: new Date().toISOString() }, null, 2))
}

function clearSetupFailure() {
  rmSync(setupFailureFile(), { force: true })
}

/** Starts the repo's services if they are down. One that stays down stops the runner. */
async function services(ctx) {
  try {
    if (boxOf(ctx)) await needDocker()
    await ensureServices(repo.cfg, ctx.worktree || repo.dir, (line) => log(`${ctx.label} ${line}`))
  } catch (error) {
    // A preview or a fix being checked only fails; the runner's alert is for the runner.
    if (ctx.preview || ctx.verifying) throw error
    recordSetupFailure({ kind: 'service', title: firstLine(error.message), output: error.message })
    throw new Halt(`A service the repo needs is down: ${firstLine(error.message)}`)
  }
}

async function setup(ctx) {
  await services(ctx)
  for (const step of repo.cfg.setup) {
    const command = resolve(step, ctx)
    log(`${ctx.label} setup: ${command}`)
    // Installs fail now and then for reasons that pass (a dropped download, a file
    // Windows still has locked), so a failed step is tried twice more before it counts.
    let result
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (halt) throw halt
      const box = boxOf(ctx)
      result = box
        ? await runInBox(box, command, { install: true })
        : await runAsync(command, [], { cwd: ctx.worktree, shell: true, timeoutMs: 20 * 60 * 1000 })
      if (result.ok) break
      if (attempt < 3) {
        log(`${ctx.label} setup step failed; trying it again in 30 seconds`)
        await sleep(30)
      }
    }
    if (!result.ok) throw new SetupFailed(command, result.out)
  }
}

/** A fresh worktree on a new branch cut from `from`, set up and ready for an agent. */
async function prepareWorktree(ctx, from) {
  stageNow(ctx, 'setup')
  await gitLock(() => {
    mkdirSync(repo.worktreeRoot, { recursive: true })
    removeWorktree(ctx.worktree)
    if (run('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${ctx.branch}`], { cwd: repo.dir }).ok) {
      // A re-run starts over rather than building on a failed attempt.
      git(['branch', '-D', ctx.branch])
    }
    git(['worktree', 'add', '-b', ctx.branch, ctx.worktree, from])
  })
  // What the reviewer compares the finished work against.
  ctx.start = git(['rev-parse', 'HEAD'], ctx.worktree)
  evidence(ctx.label, 'started', `Worktree ready at commit ${ctx.start.slice(0, 8)}${repo.cfg.box ? '; its commands run in a box' : ''}`, { commit: ctx.start })
  copyEnv(ctx)
  await setup(ctx)
}

function commit(ctx, subject, body) {
  git(['add', '-A'], ctx.worktree)
  must('git', [...noHooks(), 'commit', '-F', '-'], {
    cwd: ctx.worktree,
    input: `${subject}\n\n${body}\n\nCo-Authored-By: Claude <noreply@anthropic.com>\n`
  })
}

// ---------------------------------------------------------------- verify

/**
 * Runs one check. A check with `retries` is run again when it fails, so that a
 * flaky failure costs minutes instead of an agent's fix round. `result.flaky`
 * is set when it only passed on a later run.
 */
async function runCheck(ctx, check, kind) {
  const file = `${kind}-${check.name.replace(/[^A-Za-z0-9]+/g, '-')}`
  for (let attempt = 0; ; attempt++) {
    const env = resolve(check.env, ctx) || {}
    const timeoutMs = (check.timeoutMinutes || 20) * 60 * 1000
    const box = boxOf(ctx)
    const result = box
      ? await runInBox(box, resolve(check.run, ctx), { env, timeoutMs })
      : await runAsync(resolve(check.run, ctx), [], { cwd: ctx.worktree, shell: true, env, timeoutMs })
    writeFileSync(path.join(ctx.runDir, `${file}${attempt ? `-run-${attempt + 1}` : ''}.log`), result.out)
    result.flaky = result.ok && attempt > 0
    if (result.refusedHosts?.length) evidence(ctx.label, 'gate', `The package gate refused ${result.refusedHosts.join(', ')} during ${check.name}`)
    if (result.refusedModels?.length) evidence(ctx.label, 'gate', `The model gate refused ${result.refusedModels.join('; ')} during ${check.name}`)
    if (result.ok || check.noNewFindings || attempt >= (check.retries || 0)) return result
    log(`${ctx.label} ${check.name} failed; running it again to rule out a flaky failure`)
  }
}

/** Every `key` string anywhere in a check's JSON output: the identity of each finding. */
function findingKeys(stdout) {
  const keys = new Set()
  const walk = (value) => {
    if (Array.isArray(value)) value.forEach(walk)
    else if (value && typeof value === 'object') {
      if (typeof value.key === 'string') keys.add(value.key)
      Object.values(value).forEach(walk)
    }
  }
  try {
    walk(JSON.parse(stdout))
    return keys
  } catch {
    return null
  }
}

/**
 * Runs every check on the base branch, before anything changes. Once per
 * batch: every story in it is held to the same baseline.
 *
 * A check that fails here would fail for every story, and the agents would
 * spend their fix rounds on a problem they did not cause. So unless the check
 * is one that is allowed to fail on the base, the batch stops before any agent
 * starts and the stories go back in the queue.
 */
async function baseline(ctx) {
  const failed = new Set()
  for (const check of repo.cfg.checks) {
    if (check.needs && failed.has(check.needs)) continue
    log(`${ctx.label} baseline: ${check.name}`)
    stageNow(ctx, `baseline: ${check.name}`)
    const result = await checkLock(() => runCheck(ctx, check, 'baseline'))
    ctx.batch.baseline[check.name] = { ok: result.ok, keys: check.noNewFindings ? findingKeys(result.stdout) : null }
    if (result.ok || check.noNewFindings) continue
    failed.add(check.name)
    if (check.skipIfFailingOnBase) continue
    // Kept for the Bridge's alert and its Fix with an agent button, and for the crew's Base keeper.
    recordSetupFailure({
      kind: 'check',
      base: ctx.batch.base,
      check: check.name,
      command: typeof check.run === 'string' ? check.run : '',
      title: `"${check.name}" fails on ${ctx.batch.base}`,
      output: tail(result.out, 80),
      runDir: ctx.runDir
    })
    throw new Halt(
      `The base branch \`${ctx.batch.base}\` fails "${check.name}" before any agent has changed anything, so no story ` +
        `could pass. Fix the base branch (Fix with an agent on the Bridge), then start the runner again. The output is in ${ctx.runDir}.\n\n` +
        `\`\`\`\n${tail(result.out, 40)}\n\`\`\``
    )
  }
}

/** Runs the repo's checks. Returns { ok, report } where report goes back to the implementer. */
async function verify(ctx, kind = 'verify') {
  stageNow(ctx, `${kind} (waiting for another story's checks)`)
  return checkLock(() => runChecks(ctx, kind))
}

async function runChecks(ctx, kind) {
  const failures = []
  const failed = new Set()
  ctx.checks = []
  for (const check of repo.cfg.checks) {
    const before = ctx.batch.baseline[check.name]
    if (check.skipIfFailingOnBase && !before.ok) {
      ctx.checks.push(`${check.name}: skipped, it was already failing on the base branch`)
      continue
    }
    if (check.needs && failed.has(check.needs)) continue

    log(`${ctx.label} ${kind}: ${check.name}`)
    stageNow(ctx, `${kind}: ${check.name}`)
    const result = await runCheck(ctx, check, `${ctx.prefix}${kind}`)

    if (check.noNewFindings) {
      const after = findingKeys(result.stdout)
      if (!after || !before.keys) {
        ctx.checks.push(`${check.name}: skipped, its output was not JSON`)
        continue
      }
      const added = [...after].filter((key) => !before.keys.has(key))
      const fixed = [...before.keys].filter((key) => !after.has(key)).length
      if (added.length) {
        failed.add(check.name)
        failures.push(`## ${check.name} failed\nThis change adds findings the base branch did not have:\n${added.map((k) => `- ${k}`).join('\n')}`)
      } else {
        ctx.checks.push(`${check.name}: no new findings${fixed ? `; ${fixed} existing ones fixed` : ''}`)
      }
    } else if (!result.ok) {
      failed.add(check.name)
      failures.push(`## ${check.name} failed\n\`\`\`\n${tail(result.out, 80)}\n\`\`\``)
    } else {
      ctx.checks.push(`${check.name}: passed${result.flaky ? ' on a second run (the first run failed)' : ''}`)
    }
  }
  if (failures.length) {
    failures.unshift('Every check below passed on the base branch before your change, so these failures come from the change.')
  }
  evidence(ctx.label, 'checks', failures.length ? `${kind}: ${[...failed].join(', ')} failed` : `${kind}: checks passed${ctx.checks.length ? ` (${ctx.checks.join('; ')})` : ''}`)
  return { ok: failures.length === 0, report: failures.join('\n\n') }
}

// ---------------------------------------------------------------- one piece of work

/**
 * implement -> verify -> review, with fix rounds, in ctx.worktree. Returns the
 * implementer's report and the passing review; the change is left uncommitted.
 */
async function build(ctx, plan, note, resumeWhy = null, firstPrompt = null) {
  let feedback = ''
  let session
  for (let round = 0; round <= MAX_FIX_ROUNDS; round++) {
    // The story is read again first, so a crew note left since the last stage is seen.
    const fresh = newCrewNotes(ctx)
    if (fresh.length) log(`${ctx.label} crew notes: ${fresh.length} new from ${[...new Set(fresh.map((n) => n.from))].join(', ')}`)
    // `resumeWhy` is set when an earlier attempt's unfinished work is already in the worktree.
    const first = firstPrompt
      ? ['skill', firstPrompt]
      : resumeWhy === null
      ? ['implement', implementPrompt(ctx.issue, plan, note)]
      : ['resume', resumePrompt(ctx.issue, plan, note, resumeWhy)]
    // Round 0's prompt holds the whole story, notes included; a fix round gets only the new ones.
    const [name, prompt] = round === 0 ? first : [`fix-${round}`, fixPrompt(feedback + crewNotesBlock(fresh, 'New notes from the crew since you started'))]
    const result = await agent(ctx, name, prompt, {
      schema: IMPLEMENT_SCHEMA, tools: WRITE_TOOLS, allowed: writeAllowed(ctx), resume: session
    })
    const report = result.output
    session = result.sessionId
    if (round > 0) learn(ctx, report.lessons)
    for (const line of report.notDone || []) {
      if (!/^needs package:/i.test(line)) continue
      log(`${ctx.label} ${line}`)
      evidence(ctx.label, 'package', line)
    }

    if (!git(['status', '--porcelain'], ctx.worktree)) {
      // Nothing to change because the work is already there (often a duplicate story): not a failure.
      if (round === 0 && ALREADY_DONE.test(report.summary || '')) throw new AlreadyDone(`The implementer changed nothing. It said: ${report.summary}`)
      throw new Blocked(`The implementer changed nothing. It said: ${report.summary}`)
    }

    const checks = await verify(ctx)
    if (!checks.ok) {
      feedback = checks.report
      continue
    }

    const gates = await runGates(ctx, round)
    if (gates) {
      feedback = gates
      continue
    }

    const review = (
      await agent(ctx, `review-${round + 1}`, reviewPrompt(ctx.issue, ctx.start, changedFiles(ctx), ctx.checks), { schema: REVIEW_SCHEMA, ...READ_ONLY })
    ).output
    propose(ctx, review.followUps, 'review')
    const met = review.criteria.filter((c) => c.met).length
    evidence(ctx.label, 'review', `Review ${review.verdict === 'pass' ? 'passed' : 'failed'}, ${met} of ${review.criteria.length} criteria met${review.problems.length ? `; ${review.problems.length} problem(s)` : ''}`, { round: round + 1 })
    if (review.verdict === 'pass') return { report, review }
    const unmet = review.criteria.filter((c) => !c.met).map((c) => `- Not met: ${c.criterion}\n  ${c.evidence}`)
    feedback = `## Review failed\n${[...unmet, ...review.problems.map((p) => `- ${p}`)].join('\n')}`
  }
  throw new Blocked(
    `Still failing after ${MAX_FIX_ROUNDS} fix rounds. The work is on branch \`${ctx.branch}\` ` +
      `in \`${ctx.worktree}\`.\n\n${feedback}`
  )
}

/** Lessons a fix round taught, kept for later agents. */
function learn(ctx, lessons) {
  if (replaying) return
  try {
    const added = addMemories(repo.name, lessons, { kind: ctx.skillName ? 'skill' : 'fix', skill: ctx.skillName || null, story: ctx.issue.number || null, batch: ctx.batch?.stamp || null })
    if (added.length) log(`${ctx.label} memory: learned ${added.length} ${added.length === 1 ? 'lesson' : 'lessons'}: ${firstLine(added[0].text)}`)
  } catch (error) {
    log(`${ctx.label} could not save lessons: ${firstLine(error.message)}`)
  }
}

/** Stories an agent thinks are worth doing, kept for the owner to approve or dismiss. */
function propose(ctx, followUps, kind) {
  if (replaying) return []
  try {
    const open = readyAndOpenTitles()
    const added = addProposals(repo.name, followUps, { kind, story: ctx.issue.number || null, skill: ctx.skillName || null }, open)
    if (added.length) {
      const from = kind === 'scout' ? 'the scout' : kind === 'skill' ? ctx.label : `${ctx.label}'s review`
      log(`proposals: ${added.length} new from ${from}: ${added.map((p) => p.title).join('; ')}`)
    }
    return added
  } catch (error) {
    log(`${ctx.label} could not save proposals: ${firstLine(error.message)}`)
    return []
  }
}

/**
 * Titles of the repo's open issues and its latest closed ones, so a proposal does not repeat
 * one, nor something already done (proposals that repeated closed stories became duplicates).
 * Cached for a few minutes.
 */
let openTitlesCache = { at: 0, titles: [] }
function readyAndOpenTitles() {
  if (Date.now() - openTitlesCache.at < 5 * 60 * 1000) return openTitlesCache.titles
  const result = run('gh', ['issue', 'list', '--state', 'all', '--limit', '400', '--json', 'title', '-q', '.[].title'], { cwd: repo.dir })
  openTitlesCache = { at: Date.now(), titles: result.ok ? result.stdout.split(/\r?\n/).filter(Boolean) : [] }
  return openTitlesCache.titles
}

function newWork(batch, issue, { key, branch, worktree }) {
  const ctx = {
    key,
    label: issue.number ? `#${issue.number}` : 'batch',
    issue,
    branch,
    worktree,
    batch,
    runDir: path.join(repo.paths.dir, String(issue.number), batch.stamp),
    stages: [],
    prefix: '',
    started: Date.now()
  }
  mkdirSync(ctx.runDir, { recursive: true })
  return ctx
}

function writeSummary(ctx, outcome, detail) {
  writeJson(path.join(ctx.runDir, 'summary.json'), {
    issue: ctx.issue.number,
    title: ctx.issue.title,
    outcome,
    detail,
    startedAt: new Date(ctx.started).toISOString(),
    minutes: Math.round((Date.now() - ctx.started) / 60000),
    costUsd: Number(ctx.stages.reduce((sum, s) => sum + s.costUsd, 0).toFixed(4)),
    fixRounds: ctx.stages.filter((s) => s.stage.includes('fix-')).length,
    stages: ctx.stages
  })
}

/**
 * What a story that did not make it ends as. Taken out of `fail` unchanged, so the
 * tests can check it without GitHub: a Halt puts the story back, it never blocks it.
 */
export const outcomeFor = (error, number) => (error instanceof Halt ? 'halted' : error instanceof AlreadyDone && number ? 'done' : 'blocked')

/** A story did not make it: back in the queue after a Halt, blocked with a comment otherwise. */
function fail(ctx, error) {
  if (replaying) {
    const outcome = error instanceof Halt ? 'halted' : error instanceof AlreadyDone ? 'done' : 'blocked'
    if (error instanceof Halt) halt ??= error
    log(`${ctx.label} ${outcome}: ${firstLine(error.message)}`)
    ctx.failure = error.message
    writeSummary(ctx, outcome, error.message)
    if (repo.cfg.box) removeBox(ctx.worktree)
    setWork(ctx, null)
    return outcome
  }
  const number = ctx.issue.number
  const detail = error.message
  const outcome = outcomeFor(error, number)
  if (outcome === 'halted') {
    // Not the story's fault: put it back in the queue. The runner stops.
    halt ??= error
    log(`${ctx.label} halted: ${firstLine(detail)}`)
    try {
      label(number, LABEL.ready)
    } catch (inner) {
      log(`could not update issue #${number}: ${inner.message}`)
    }
  } else if (outcome === 'done') {
    log(`${ctx.label} already done: ${firstLine(detail)}`)
    try {
      label(number, LABEL.done)
      comment(
        number,
        `The agent pipeline found nothing to change: this story looks already done.\n\n${detail}\n\n` +
          `Close it as done (the queue has a button for it), or put \`${LABEL.ready}\` back on if something is still missing, ` +
          `saying what in a comment.`
      )
    } catch (inner) {
      log(`could not update issue #${number}: ${inner.message}`)
    }
  } else {
    log(`${ctx.label} blocked: ${firstLine(detail)}`)
    if (number && !ctx.skillRun) announce('story-blocked', { issue: number })
    try {
      label(number, LABEL.blocked)
      const why = error instanceof Blocked ? detail : `The pipeline hit an error:\n\n\`\`\`\n${tail(detail, 30)}\n\`\`\``
      comment(
        number,
        `The agent pipeline stopped on this story.\n\n${why}\n\n` +
          `To answer a question or add detail, edit the story or comment on it; the agents read both. ` +
          `Then put \`${LABEL.ready}\` back on to try again.`
      )
    } catch (inner) {
      log(`could not update issue #${number}: ${inner.message}`)
    }
  }
  writeSummary(ctx, outcome, detail)
  evidence(ctx.label, outcome, firstLine(detail))
  if (repo.cfg.box) removeBox(ctx.worktree) // a blocked story keeps its worktree; its next try gets a new box
  setWork(ctx, null)
  return outcome
}

// ---------------------------------------------------------------- unfinished work

// A story that is stopped part-way (a cap, the fix rounds, a usage limit) has
// already been planned and mostly written. Its changes are kept as one commit
// on a side branch, with the plan, so the next try continues from them instead
// of paying for the plan and the implementation again.
const wipBranch = (ctx) => `agent-wip/story-${ctx.issue.number}`
const wipFile = (ctx) => path.join(repo.paths.dir, String(ctx.issue.number), 'resume.json')

async function saveWip(ctx, why) {
  if (replaying || !ctx.issue.number || !ctx.plan || !existsSync(ctx.worktree)) return
  try {
    await gitLock(() => {
      if (!git(['status', '--porcelain'], ctx.worktree)) return
      git(['add', '-A'], ctx.worktree)
      must('git', [...noHooks(), 'commit', '-m', `Unfinished: ${ctx.issue.title} (#${ctx.issue.number})`], { cwd: ctx.worktree })
      git(['branch', '-f', wipBranch(ctx), 'HEAD'], ctx.worktree)
      // Leave the worktree as it was, with the changes uncommitted, for a person to look at.
      git(['reset', '--mixed', 'HEAD~1'], ctx.worktree)
      writeJson(wipFile(ctx), { plan: ctx.plan, why: String(why).slice(0, 6000), savedAt: new Date().toISOString() })
      log(`${ctx.label} kept its unfinished work on ${wipBranch(ctx)}; the next try continues from it`)
    })
  } catch (error) {
    log(`${ctx.label} could not keep its unfinished work: ${firstLine(error.message)}`)
  }
}

/** The plan and reason saved with a story's unfinished work, or null. */
function loadWip(ctx) {
  const saved = readJson(wipFile(ctx), null)
  const kept = run('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${wipBranch(ctx)}`], { cwd: repo.dir }).ok
  return saved?.plan && kept ? saved : null
}

/** Puts the unfinished work into a fresh worktree. False if it no longer applies to the code. */
async function applyWip(ctx) {
  return gitLock(() => {
    if (run('git', ['cherry-pick', '--no-commit', wipBranch(ctx)], { cwd: ctx.worktree }).ok) {
      git(['reset'], ctx.worktree) // uncommitted and unstaged, as an implementer leaves it
      return true
    }
    // The code has moved on under it. Start the story from nothing instead.
    run('git', ['cherry-pick', '--abort'], { cwd: ctx.worktree })
    git(['reset', '--hard'], ctx.worktree)
    git(['clean', '-fd'], ctx.worktree)
    log(`${ctx.label} its earlier unfinished work no longer applies; starting over`)
    return false
  })
}

function clearWip(ctx) {
  if (replaying) return
  run('git', ['branch', '-D', wipBranch(ctx)], { cwd: repo.dir })
  rmSync(wipFile(ctx), { force: true })
}

// ---------------------------------------------------------------- one story

/**
 * Merges the batch branch into a story's worktree. Returns '' when it merged, or
 * why not, with the merge aborted. Taken out of `land` unchanged so test/land.test.mjs
 * can run it on a real repo without a runner; `hooks` is only passed by the tests.
 */
export async function mergeBatchInto(worktree, batchBranch, hooks = noHooks()) {
  const merge = await gitLock(() => run('git', [...hooks, 'merge', '--no-edit', batchBranch], { cwd: worktree }))
  if (!merge.ok) {
    run('git', ['merge', '--abort'], { cwd: worktree })
    return `it conflicts with work merged earlier in the batch.\n\n\`\`\`\n${tail(merge.out, 15)}\n\`\`\``
  }
  return ''
}

/**
 * Brings a story that passed into the batch branch. Returns '' when it is in, or
 * why it does not combine with what the other stories merged in the meantime.
 * Runs under the batch's lock, one story at a time.
 */
async function land(ctx, batch, report) {
  const { issue } = ctx
  await gitLock(() => commit(ctx, `${issue.title} (#${issue.number})`, report.summary))
  if (git(['rev-parse', batch.branch]) !== ctx.start) {
    // Other stories were merged since this one was cut. What passed alone has to pass with them.
    log(`${ctx.label} combining with the batch`)
    stageNow(ctx, 'combine')
    const conflict = await mergeBatchInto(ctx.worktree, batch.branch)
    if (conflict) return conflict
    await setup(ctx) // the merged work may have changed the dependencies
    const checks = await verify(ctx, 'combine')
    if (!checks.ok) return `the checks fail once it is combined with the rest of the batch.\n\n${checks.report}`
  }
  await gitLock(() => {
    git(['merge', '--ff-only', ctx.branch], batch.worktree)
    removeWorktree(ctx.worktree)
    run('git', ['branch', '-D', ctx.branch], { cwd: repo.dir }) // its commits are on the batch branch now
  })
  return ''
}

async function runStory(story, batch) {
  const ctx = story.ctx
  const { issue } = ctx
  // A batch of one is built straight on the batch branch, which is the story's own.
  const inline = ctx.worktree === batch.worktree
  let note = batchNote(story, batch)
  try {
    log(`${ctx.label} ${issue.title}`)
    for (let attempt = 0; ; attempt++) {
      ctx.prefix = attempt ? 'rebuild-' : ''
      if (!inline) await prepareWorktree(ctx, batch.branch)
      if (attempt === 0) {
        const shelfNote = placeStoryShelf(ctx)
        if (shelfNote) {
          note += shelfNote
          log(`${ctx.label} shelf: ${ctx.shelf.map((x) => `${x.title} (${x.files} files)`).join(', ')} in .shelf/`)
          evidence(ctx.label, 'started', `Shelf files placed: ${ctx.shelf.map((x) => `${x.id} (${x.files})`).join(', ')}`)
        }
      } else if (ctx.shelf?.length) placeStoryShelf(ctx)

      // Continue from what an earlier, stopped attempt left, if it still applies.
      const saved = attempt === 0 && !replaying ? loadWip(ctx) : null
      let plan
      let resumeWhy = null
      if (saved && (await applyWip(ctx))) {
        log(`${ctx.label} continuing from the unfinished work of its last attempt`)
        try {
          await setup(ctx) // the unfinished work may have changed the dependencies
          plan = saved.plan
          resumeWhy = saved.why
        } catch (error) {
          if (!(error instanceof SetupFailed)) throw error
          // Setup passed on the base branch, so the unfinished work broke it (often a
          // manifest edited by hand, out of step with its lockfile). Start the story over.
          log(`${ctx.label} setup fails with its earlier unfinished work (\`${error.command}\`); starting over without it`)
          evidence(ctx.label, 'started', `Setup failed with the earlier unfinished work, so it was dropped: \`${error.command}\``)
          await gitLock(() => {
            git(['reset', '--hard'], ctx.worktree)
            git(['clean', '-fd'], ctx.worktree)
          })
          clearWip(ctx)
          await setup(ctx)
        }
      }
      if (!plan) {
        newCrewNotes(ctx)
        plan = (await agent(ctx, 'plan', planPrompt(issue, note), { schema: PLAN_SCHEMA, ...READ_ONLY })).output
        evidence(ctx.label, 'plan', `Planned: ${firstLine(plan.summary || '')}`)
        if (plan.needsHuman) throw new Blocked(`The planner needs a decision:\n\n${plan.question || plan.summary}`)
      }
      ctx.plan = plan
      const built = await build(ctx, plan, note, resumeWhy)

      let problem = ''
      if (inline) {
        await gitLock(() => commit(ctx, `${issue.title} (#${issue.number})`, built.report.summary))
      } else {
        stageNow(ctx, 'waiting to merge')
        problem = await batch.lock(() => land(ctx, batch, built.report))
      }
      if (!problem) {
        Object.assign(story, built, { checks: ctx.checks })
        log(`${ctx.label} merged into ${batch.branch}`)
        evidence(ctx.label, 'landed', `Passed; added to ${batch.branch}`)
        clearWip(ctx)
        setWork(ctx, null)
        return 'merged'
      }
      if (attempt >= MAX_REBUILDS) {
        throw new Blocked(
          `This story passed on its own but could not be combined with the rest of its batch, even after ` +
            `it was rebuilt on top of them: ${problem}`
        )
      }
      log(`${ctx.label} does not combine with the batch; rebuilding it on top`)
    }
  } catch (error) {
    await saveWip(ctx, error.message)
    return fail(ctx, error)
  }
}

// ---------------------------------------------------------------- one batch

const normalPath = (file) => String(file).replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase()
const numbersOf = (stories) => stories.map((s) => `#${s.number}`).join(', ')

/**
 * One after another, in the order given: the fallback when the batch cannot be split safely.
 * This is only an order (`after`). A story that fails does not take the next one with it,
 * unless the planner said that one builds on it (`dependsOn`).
 */
export function chain(stories) { // exported, with applySplit and runStories, for test/schedule.test.mjs
  stories.forEach((story, i) => {
    story.after = i ? [stories[i - 1].number] : []
  })
}

/** Takes the planner's split, and makes sure no two stories that edit the same file run at once. */
export function applySplit(stories, plan) {
  const inBatch = new Map(stories.map((s) => [s.number, s]))
  for (const story of stories) {
    const entry = (plan.stories || []).find((p) => p.number === story.number) || {}
    story.files = [...new Set((entry.files || []).map(normalPath))]
    story.dependsOn = [...new Set(entry.dependsOn || [])].filter((n) => inBatch.has(n) && n !== story.number)
    story.after = []
  }
  const waitsFor = (story, other, seen = new Set()) =>
    [...story.dependsOn, ...story.after].some((n) => {
      if (n === other.number) return true
      if (seen.has(n)) return false
      seen.add(n)
      return waitsFor(inBatch.get(n), other, seen)
    })
  for (const later of stories) {
    for (const earlier of stories) {
      if (earlier.number >= later.number) continue
      const both = later.files.filter((f) => earlier.files.includes(f))
      if (both.length && !waitsFor(later, earlier) && !waitsFor(earlier, later)) {
        // Only an order: if the earlier one fails, the later one is still built.
        later.after.push(earlier.number)
        log(`#${later.number} waits for #${earlier.number}: both change ${both.slice(0, 3).join(', ')}`)
      }
    }
  }
}

/** Splits the batch and builds its shared work on the batch branch. */
async function planBatch(batch, ctx, stories) {
  const giveUp = (what, error) => {
    if (error instanceof Halt) throw error
    log(`${what} (${firstLine(error.message)}). Building the stories one after another instead.`)
    chain(stories)
  }

  let plan
  try {
    plan = (await agent(ctx, 'batch-plan', batchPrompt(stories, batch.feature), { schema: BATCH_SCHEMA, ...READ_ONLY })).output
  } catch (error) {
    return giveUp('The batch could not be split', error)
  }
  applySplit(stories, plan)

  const shared = plan.shared
  if (!shared?.needed || !shared.criteria?.length) return
  ctx.issue = {
    number: 0,
    title: `Shared work for ${numbersOf(stories)}`,
    body: `${shared.summary}\n\n## Acceptance criteria\n${shared.criteria.map((c) => `- [ ] ${c}`).join('\n')}`
  }
  setWork(ctx, { title: ctx.issue.title })
  log(`batch shared work: ${firstLine(shared.summary)}`)
  try {
    const built = await build(ctx, { summary: shared.summary, files: shared.files }, '')
    await gitLock(() => commit(ctx, ctx.issue.title, built.report.summary))
    batch.shared = { summary: built.report.summary, files: shared.files, review: built.review, checks: ctx.checks }
  } catch (error) {
    // Without it the stories would each write their own version, so they go one at a time.
    git(['reset', '--hard'], ctx.worktree)
    git(['clean', '-fd'], ctx.worktree)
    copyEnv(ctx)
    giveUp('The shared work did not pass', error)
  }
}

/**
 * Runs the stories, as many at once as `maxAgents` and their dependencies allow.
 * `start`, `block` and `halted` are only passed by the tests, to stand in for the agents and GitHub.
 */
export function runStories(batch, stories, { start = (story) => runStory(story, batch), block = fail, halted = () => halt } = {}) {
  const waiting = new Map(stories.map((s) => [s.number, s]))
  const running = new Set()
  const merged = new Set()
  const failed = new Set()

  return new Promise((done) => {
    const pump = () => {
      let again = true
      while (again && !halted()) {
        again = false
        for (const story of waiting.values()) {
          const lost = story.dependsOn.find((n) => failed.has(n))
          if (lost) {
            waiting.delete(story.number)
            failed.add(story.number)
            story.outcome = block(story.ctx, new Blocked(`This story builds on #${lost}, which did not finish. Unblock #${lost} and queue both again.`))
            again = true
            continue
          }
          if (running.size >= settings().maxAgents) break
          if (!story.dependsOn.every((n) => merged.has(n))) continue
          if (!story.after.every((n) => merged.has(n) || failed.has(n))) continue
          waiting.delete(story.number)
          running.add(story.number)
          // A story that throws, even while recording its own failure, must not leave the batch waiting forever.
          Promise.resolve()
            .then(() => start(story))
            .catch((error) => {
              try {
                return block(story.ctx, error)
              } catch {
                return 'blocked'
              }
            })
            .then((outcome) => {
              story.outcome = outcome
              running.delete(story.number)
              // Work found already done is there to build on, like merged work.
              ;(outcome === 'merged' || outcome === 'done' ? merged : failed).add(story.number)
              pump()
            })
        }
      }
      if (running.size > 0) return
      if (waiting.size > 0 && !halted()) {
        // Nothing is running and nothing can start: the dependencies go in a circle.
        // Break it at a story in the circle, so one that only hangs off it still waits.
        const waitsOn = (s) => [...s.dependsOn, ...s.after].filter((n) => waiting.has(n))
        const inCircle = (s) => {
          const seen = new Set()
          const walk = [...waitsOn(s)]
          while (walk.length) {
            const n = walk.pop()
            if (n === s.number) return true
            if (seen.has(n)) continue
            seen.add(n)
            walk.push(...waitsOn(waiting.get(n)))
          }
          return false
        }
        const next = [...waiting.values()].find(inCircle) || waiting.values().next().value
        log(`#${next.number} starts without waiting for ${[...next.dependsOn, ...next.after].map((n) => `#${n}`).join(', ')}: they wait for each other`)
        next.dependsOn = []
        next.after = []
        return pump()
      }
      done()
    }
    pump()
  })
}

function storySection(story, heading) {
  const fixRounds = story.ctx.stages.filter((s) => s.stage.includes('fix-')).length
  return `${heading}
${story.report.summary}

**Acceptance criteria**
${story.review.criteria.map((c) => `- [${c.met ? 'x' : ' '}] ${c.criterion}\n  ${c.evidence}`).join('\n')}

**Verification**
${story.checks.map((line) => `- ${line}`).join('\n')}
- Independent review agent: pass, after ${fixRounds} fix round(s)
${story.report.notDone?.length ? `\n**Not done**\n${story.report.notDone.map((n) => `- ${n}`).join('\n')}\n` : ''}`
}

/** Pushes the batch branch and opens the one pull request. Returns its URL. */
function publish(batch, merged, left, cost) {
  git(['push', '--force-with-lease', '-u', 'origin', batch.branch], batch.worktree)
  const policy = repo.cfg.risk || {}
  batch.risk = sortChange(git(['diff', `origin/${batch.base}...${batch.branch}`], batch.worktree), { protect: policy.protect || [], defaults: policy.defaults !== false })
  const solo = batch.size === 1
  const feature = batch.feature
  const top = feature?.parents[0]
  const title = feature
    ? `${top.title} (#${top.number})${feature.complete ? '' : `: ${numbersOf(merged)}`}`.slice(0, 200)
    : solo
      ? `${merged[0].issue.title} (#${merged[0].number})`
      : `${merged.length === 1 ? 'Story' : 'Stories'} ${numbersOf(merged)}`.slice(0, 200)

  // The feature is closed with its last sub-story, not before.
  const closes = [...merged, ...(feature?.complete ? feature.parents : [])].map((s) => `Closes #${s.number}`)
  const parts = [closes.join('\n')]
  if (feature && !feature.complete) {
    parts.push(`Part of feature #${top.number} (${top.title}), which stays open until the rest of its sub-stories are in.`)
  }
  if (batch.shared) {
    parts.push(`## Shared work
Built first; every story below starts from it.

${batch.shared.summary}

${batch.shared.review.criteria.map((c) => `- [${c.met ? 'x' : ' '}] ${c.criterion}\n  ${c.evidence}`).join('\n')}`)
  }
  for (const story of merged) {
    parts.push(storySection(story, solo && !feature ? '## Summary' : `## #${story.number} ${story.issue.title}`))
  }
  if (left.length) {
    parts.push(`## Not in this pull request
${left.map((s) => `- #${s.number} ${s.issue.title}: ${s.outcome === 'halted' ? 'back in the queue' : s.outcome === 'done' ? 'already done, see the issue' : 'blocked, see the issue'}`).join('\n')}`)
  }
  parts.push(`## Risk
${riskLine(batch.risk)}${batch.risk.reasons.map((r) => `\n- \`${r.file}\`: ${r.why}`).join('')}`)
  parts.push(`Built and checked locally by the agent pipeline in clean worktrees${solo ? '' : ', one per story; each story was checked again after it was combined with the others'}.
Estimated usage: $${cost.toFixed(2)} at API prices

🤖 Generated with [Claude Code](https://claude.com/claude-code)
`)

  return gh(
    batch.worktree,
    ['pr', 'create', '--base', batch.base, '--head', batch.branch, '--title', title, '--body-file', '-'],
    { input: parts.join('\n\n') }
  )
}

/**
 * Keeps what the Approvals screen shows about a pull request: its risk and its stories.
 * A held one gets the held label, so it shows on GitHub too.
 */
function recordChange(batch, pr, merged, all) {
  const number = Number(pr.match(/\/pull\/(\d+)/)?.[1]) || 0
  if (!number) return
  const risk = batch.risk
  writeJson(path.join(repo.paths.dir, 'changes', `${number}.json`), {
    number,
    url: pr,
    branch: batch.branch,
    base: batch.base,
    at: new Date().toISOString(),
    level: risk.level,
    reasons: risk.reasons,
    kinds: risk.kinds,
    stories: merged.map((s) => ({ number: s.number, title: s.issue.title, met: s.review?.criteria.filter((c) => c.met).length || 0, criteria: s.review?.criteria.length || 0, fixRounds: s.ctx.stages.filter((x) => x.stage.includes('fix-')).length })),
    left: all.filter((s) => s.outcome !== 'merged').map((s) => ({ number: s.number, title: s.issue.title, outcome: s.outcome })),
    costUsd: Number([...new Set([...all.map((s) => s.ctx)])].flatMap((w) => w.stages).reduce((sum, s) => sum + s.costUsd, 0).toFixed(4))
  })
  evidence(`pr ${number}`, 'policy', riskLine(risk), { level: risk.level, reasons: risk.reasons, stories: merged.map((s) => s.number) })
  for (const story of merged) evidence(story.ctx.label, 'opened', `In pull request #${number}`)
  if (risk.level === 'held') {
    const added = run('gh', ['pr', 'edit', pr, '--add-label', HELD_LABEL], { cwd: repo.dir })
    if (!added.ok) log(`could not label ${pr} as held: ${firstLine(added.out)}`)
    log(`policy: ${pr} is held for your approval: ${risk.reasons.map((r) => `${r.file} (${r.why.toLowerCase()})`).join(', ')}`)
  }
}

/** Moves the feature's own issues on once a batch of its sub-stories is over, and says where it stands. */
function finishFeature(feature, all, pr) {
  const passed = all.filter((s) => s.outcome === 'merged' && pr)
  const stuck = [...feature.blocked.map((s) => s.number), ...all.filter((s) => s.outcome === 'blocked').map((s) => s.number)]
  const list = (numbers) => numbers.map((n) => `#${n}`).join(', ')
  let next
  let text
  if (halt) {
    next = LABEL.ready
    text = ''
  } else if (pr && passed.length === all.length && !feature.later && !stuck.length) {
    next = LABEL.review
    text = `The agent pipeline opened ${pr} with every sub-story of this feature. Merging it closes the feature.`
  } else if (feature.later) {
    // Stays queued: the runner takes the rest when the open pull request is merged.
    next = LABEL.ready
    text =
      (pr ? `The agent pipeline opened ${pr} with ${list(passed.map((s) => s.number))}. ` : 'No sub-story passed in this round. ') +
      `${feature.later} more sub-${feature.later === 1 ? 'story follows' : 'stories follow'}${pr ? ' once it is merged' : ''}.` +
      (stuck.length ? ` Blocked: ${list(stuck)}.` : '')
  } else {
    next = LABEL.blocked
    text =
      (pr ? `The agent pipeline opened ${pr} with ${list(passed.map((s) => s.number))}. ` : '') +
      `These sub-stories are blocked: ${list(stuck)}. Each has a comment saying why. ` +
      `Press "Try again" on them, then queue the feature again.`
  }
  for (const parent of feature.parents) {
    try {
      label(parent.number, parent === feature.parents[0] ? next : null)
    } catch (error) {
      log(`could not update issue #${parent.number}: ${error.message}`)
    }
  }
  try {
    if (text) comment(feature.parents[0].number, text)
  } catch (error) {
    log(`could not comment on #${feature.parents[0].number}: ${error.message}`)
  }
}

/**
 * For a repo whose config sets `autoMerge`: waits for GitHub's own checks on
 * the pull request, then merges it. Returns what happened, as a sentence.
 */
async function autoMerge(pr) {
  log(`auto-merge: waiting for GitHub's checks on ${pr}`)
  setStatus({ note: "Waiting for GitHub's checks before merging" })
  await sleep(20) // checks take a moment to show up on a new pull request
  const checks = await runAsync('gh', ['pr', 'checks', pr, '--watch', '--interval', '30'], { cwd: repo.dir, timeoutMs: 90 * 60 * 1000 })
  if (!checks.ok && !/no checks reported/i.test(checks.out)) {
    return `It was not merged automatically, because GitHub's checks did not pass:\n\n\`\`\`\n${tail(checks.out, 15)}\n\`\`\``
  }
  try {
    const how = await mergePr(repo.dir, pr, repo.cfg.mergeMethod)
    return how === 'merged'
      ? 'The agent pipeline merged it automatically: every story passed and the checks are green.'
      : 'The agent pipeline asked GitHub to merge it automatically as soon as the base branch requirements are met.'
  } catch (error) {
    return `It was not merged automatically. ${error.message}`
  }
}

function ineligible(issue) {
  // The issue body becomes agent instructions, so only run stories the repo owner wrote.
  if (issue.author?.login !== repo.me) {
    return `This story was opened by @${issue.author?.login}, not @${repo.me}. The pipeline only runs the owner's stories.`
  }
  if (storyCriteria(issue).length === 0) {
    return 'This story has no acceptance criteria checklist (`- [ ] ...`) and is not labelled bug, so there is nothing to verify against.'
  }
  return ''
}

/**
 * The base branch now: it can change while the runner is going, in the config
 * or in Limits → Branches. `fallback` if GitHub cannot be asked.
 */
function currentBase(fallback) {
  try {
    return baseBranch(repo, repo.cfg)
  } catch {
    return fallback
  }
}

/**
 * Takes a set of stories to one pull request. `feature` is set when they are
 * the sub-stories of a queued feature (see featureBatch).
 * Returns { merged, blocked, halt } where halt is the Halt that stopped it, if any.
 */
async function runBatch(issues, base, feature = null) {
  halt = null
  await reloadConfig()
  const picked = currentBase(base)
  if (picked !== base) log(`base branch: ${picked} (was ${base})`)
  base = picked
  const batch = {
    stamp: new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19),
    base,
    feature,
    lock: mutex(), // one story at a time is combined with the batch branch
    baseline: {},
    shared: null
  }
  const all = issues.map((issue) => {
    const story = { issue, number: issue.number, dependsOn: [], after: [], files: [], outcome: '' }
    story.ctx = newWork(batch, issue, {
      key: `#${issue.number}`,
      branch: `story/${issue.number}-${slug(issue.title)}`,
      worktree: path.join(repo.worktreeRoot, `story-${issue.number}`)
    })
    const reason = ineligible(issue)
    if (reason) story.outcome = fail(story.ctx, new Blocked(reason))
    return story
  })
  const stories = all.filter((s) => !s.outcome)
  if (stories.length === 0) {
    if (feature) finishFeature(feature, all, '')
    return { merged: 0, blocked: all.length, halt: null }
  }

  const solo = stories.length === 1
  batch.size = stories.length
  // The batch's own work: its worktree holds the branch that becomes the pull request.
  const own = solo
    ? stories[0].ctx
    : newWork(batch, { number: 0, title: `Batch plan for ${numbersOf(stories)}`, body: '' }, {
        key: 'batch',
        branch: `agents/batch-${batch.stamp}`,
        worktree: path.join(repo.worktreeRoot, 'batch')
      })
  batch.branch = own.branch
  batch.worktree = own.worktree
  setStatus({ state: 'batch', note: '', batch: { branch: batch.branch, stories: stories.map((s) => s.number), startedAt: new Date().toISOString() } })
  log(
    (feature ? `feature #${feature.parents[0].number}, ` : '') +
      (solo ? `story ${numbersOf(stories)}` : `batch of ${stories.length}: ${numbersOf(stories)}`)
  )

  try {
    for (const parent of feature?.parents || []) label(parent.number, LABEL.running)
    for (const story of stories) {
      label(story.number, LABEL.running)
      record(0, 1)
    }
    git(['fetch', 'origin', base])
    try {
      await prepareWorktree(own, `origin/${base}`)
    } catch (error) {
      if (!(error instanceof SetupFailed)) throw error
      // The base branch itself does not set up: no story can pass, and none is to blame.
      // They go back in the queue and the runner stops until the base is fixed.
      recordSetupFailure({ kind: 'setup', base, command: error.command, title: `Setup fails on ${base}: \`${error.command}\``, output: tail(error.out, 80) })
      throw new Halt(`Setup fails on the base branch ${base}: \`${error.command}\`. The stories are back in the queue; fix the base branch (Fix with an agent on the Bridge), then start the runner.`)
    }
    clearSetupFailure()
    await baseline(own)
    if (!solo) {
      await planBatch(batch, own, stories)
      setWork(own, null)
    }
    await runStories(batch, stories)
  } catch (error) {
    // Something every story depends on failed: the setup, the baseline, or a limit during the batch plan.
    if (error instanceof Halt) halt ??= error
    for (const story of stories) if (!story.outcome) story.outcome = fail(story.ctx, error)
  }
  // Stories that never started because the batch was halted go back in the queue.
  for (const story of stories) if (!story.outcome) story.outcome = fail(story.ctx, halt || new Halt('The batch stopped before this story started.'))

  const merged = stories.filter((s) => s.outcome === 'merged')
  if (feature) feature.complete = merged.length === all.length && !feature.later && !feature.blocked.length
  let pr = ''
  if (merged.length) {
    setStatus({ note: 'Opening the pull request' })
    try {
      const works = new Set([own, ...all.map((s) => s.ctx)])
      const cost = [...works].flatMap((w) => w.stages).reduce((sum, s) => sum + s.costUsd, 0)
      pr = publish(batch, merged, all.filter((s) => s.outcome !== 'merged'), cost)
      for (const story of merged) {
        writeSummary(story.ctx, 'review', pr)
        label(story.number, LABEL.review)
        comment(story.number, `The agent pipeline opened ${pr}${solo ? '' : `, which also holds ${numbersOf(merged.filter((s) => s !== story)) || 'no other stories'}`}. It needs a person to review and merge.`)
      }
      log(`done: ${pr} closes ${numbersOf(merged)}`)
      recordChange(batch, pr, merged, all)
      announce('pr-opened', { pr })
    } catch (error) {
      for (const story of merged) story.outcome = fail(story.ctx, error)
      pr = ''
    }
  }
  if (!solo) writeSummary(own, pr ? 'review' : halt ? 'halted' : 'blocked', pr || halt?.message || 'No story in this batch passed, so there is no pull request.')

  // A blocked story keeps its worktree so a person can look at it. The batch's own is only scaffolding.
  if (pr || !solo) {
    await gitLock(() => {
      removeWorktree(batch.worktree)
      if (!pr) run('git', ['branch', '-D', batch.branch], { cwd: repo.dir })
    })
  }
  // Only a batch in which everything passed, and the risk policy allows, is merged without a person.
  const allIn = merged.length === all.length
  if (pr && repo.cfg.autoMerge && allIn && mayAutoMerge(repo.cfg.autoMerge, batch.risk?.level || 'normal')) {
    const said = await autoMerge(pr)
    log(`auto-merge: ${firstLine(said)}`)
    if (/merged it automatically/.test(said)) announce('pr-merged', { pr })
    run('gh', ['pr', 'comment', pr, '--body-file', '-'], { cwd: repo.dir, input: said })
  } else if (pr && typeof repo.cfg.autoMerge === 'object' && allIn && batch.risk?.level !== 'held') {
    // The newer rule is applied by the UI, with a warning and a Hold first.
    log(`auto-merge: ${pr} is left to the repo's rule: it merges itself after the warning period if its checks pass and nobody holds it`)
  } else if (pr && repo.cfg.autoMerge && allIn) {
    const said = `The agent pipeline did not merge this automatically. ${riskLine(batch.risk)}${batch.risk.level === 'held' ? ' Approve it on the Approvals screen, or send it back.' : ''}`
    log(`auto-merge: not merging ${pr}: ${riskLine(batch.risk)}`)
    run('gh', ['pr', 'comment', pr, '--body-file', '-'], { cwd: repo.dir, input: said })
  } else if (pr && repo.cfg.autoMerge) {
    const left = all.filter((s) => s.outcome !== 'merged').map((s) => `#${s.number}`)
    const said = `The agent pipeline did not merge this automatically: ${left.join(', ')} ${left.length === 1 ? 'was' : 'were'} left out of the batch. Merge it yourself if it is fine without ${left.length === 1 ? 'it' : 'them'}.`
    log(`auto-merge: not merging ${pr}, because ${left.join(', ')} ${left.length === 1 ? 'was' : 'were'} left out. Merge it yourself.`)
    run('gh', ['pr', 'comment', pr, '--body-file', '-'], { cwd: repo.dir, input: said })
  }
  const passed = stories.filter((s) => s.outcome === 'merged').length
  if (feature) finishFeature(feature, all, pr)
  setStatus({ state: 'idle', batch: null, work: [], running: [], note: '', last: { stories: all.map((s) => s.number), pr } })
  return { merged: passed, blocked: all.filter((s) => s.outcome === 'blocked').length, halt }
}

// ---------------------------------------------------------------- scout

/** When the scout last ran, and the owner's request for a run now (the UI writes it). */
const scoutFile = () => path.join(repo.paths.dir, 'scout.json')

/** True when an idle runner should look over the repo: asked for, or due. */
function scoutDue() {
  const record = readJson(scoutFile(), {})
  if (pidAlive(Number(record.pid))) return false // one is looking already
  if (record.requestedAt && (!record.lastAt || record.requestedAt > record.lastAt)) return true
  const hours = Number(settings().scoutEveryHours) || 0
  if (!hours) return false
  return !record.lastAt || Date.now() - new Date(record.lastAt).getTime() >= hours * 3600 * 1000
}

function scoutPrompt(openTitles) {
  const known = proposals(repo.name)
  const list = (title, items) => (items.length ? `\n# ${title}\n${items.map((t) => `- ${t}`).join('\n')}\n` : '')
  return `You are looking over this repository for the next useful pieces of work, as user stories
its owner could hand to coding agents. Do not change any files.

Read the code: screens, API routes, tests, recent commits (\`git log\`). Look for:
- controls that do nothing, or call routes that do not exist
- bugs: wrong field names, missing error handling, missing authorization checks
- important behaviour with no tests
- unfinished features: half-built screens, TODOs that matter to users
- small improvements a user would notice

Return at most 5 in followUps, the most valuable first. Each is one story: a short title,
why it matters to the user or the code, acceptance criteria a reviewer could check, and the
files involved. Only what you have seen in the code; say nothing you have not checked.
Skip anything already covered by the lists below.
${list('Issues, open and closed (closed ones are done or decided)', openTitles.slice(0, 250))}${list('Already proposed', known.filter((p) => p.status === 'open').map((p) => p.title))}${list('The owner dismissed these: do not propose them again', known.filter((p) => p.status === 'dismissed').map((p) => p.title))}${repoRules()}${recallBlock(repo.name, '')}`
}

/** Runs the read-only scout on a fresh checkout of the base branch and keeps what it proposes. */
async function runScout(base) {
  writeJson(scoutFile(), { ...readJson(scoutFile(), {}), lastAt: new Date().toISOString(), pid: process.pid })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const worktree = path.join(repo.worktreeRoot, 'scout')
  const ctx = {
    key: 'scout',
    label: 'scout',
    issue: { number: 0, title: 'Scout: looking for proposals', body: '' },
    worktree,
    runDir: path.join(repo.paths.dir, 'scout', stamp),
    stages: [],
    prefix: '',
    started: Date.now()
  }
  mkdirSync(ctx.runDir, { recursive: true })
  setStatus({ state: 'scouting' })
  try {
    await gitLock(() => {
      git(['fetch', 'origin', base])
      mkdirSync(repo.worktreeRoot, { recursive: true })
      removeWorktree(worktree)
      git(['worktree', 'add', '--detach', worktree, `origin/${base}`])
    })
    const s = settings()
    const { output } = await agent(ctx, 'scout', scoutPrompt(readyAndOpenTitles()), {
      schema: SCOUT_SCHEMA,
      ...READ_ONLY,
      capUsd: Number(s.scoutBudgetUsd) || 5,
      noWait: true
    })
    const added = propose(ctx, output.followUps, 'scout')
    if (!added.length) log('scout: nothing new to propose')
  } catch (error) {
    if (error === halt) throw error
    log(`scout: ${firstLine(error.message)}`)
  } finally {
    await gitLock(() => removeWorktree(worktree))
    writeJson(scoutFile(), { ...readJson(scoutFile(), {}), pid: null })
    setWork(ctx, null)
    setStatus({ state: 'idle' })
  }
}

// ---------------------------------------------------------------- skills

/** The files a piece of work has changed so far, tracked or new. */
function changedFiles(ctx) {
  if (!ctx.start || !existsSync(ctx.worktree)) return undefined
  const changed = run('git', ['diff', '--name-only', ctx.start], { cwd: ctx.worktree }).stdout
  const added = run('git', ['ls-files', '--others', '--exclude-standard'], { cwd: ctx.worktree }).stdout
  return `${changed}\n${added}`.split(/\r?\n/).filter(Boolean)
}

/** Starts the skills that listen for a pipeline event. */
function announce(event, input) {
  if (replaying) return
  try {
    const started = fireEvent(repo, event, input)
    if (started.length) log(`skills: ${started.join(', ')} started on ${event}`)
  } catch (error) {
    log(`skills: could not start them on ${event}: ${firstLine(error.message)}`)
  }
}

const asks = (skill) =>
  [
    'Shell commands: run one plain command per call (no cd, &&, ;, pipes or $(...)), from the directory you are in; ' +
      'anything else is denied. Allowed: git diff, git log, git show, git status' +
      (skill.settings.commands.length ? `, ${skill.settings.commands.join(', ')}` : '') +
      '. Use the Read, Grep and Glob tools for everything else.',
    skill.settings.outputs.includes('comment') && 'In comment, write what to post on the issue or pull request it ran on (Markdown, short).',
    skill.settings.outputs.includes('proposals') && 'In followUps, list work worth a story of its own (title, why, acceptance criteria, files).',
    skill.settings.outputs.includes('lessons') && 'In lessons, note facts about this repository a later agent should know (one sentence each, with files).'
  ]
    .filter(Boolean)
    .join('\n')

const findingsText = (output) =>
  (output.findings || []).map((f) => `- **${f.severity}** ${f.title}${f.files?.length ? ` (${f.files.join(', ')})` : ''}\n  ${f.detail}`).join('\n')

function gatePrompt(skill, ctx) {
  return `You are checking a change, using the skill below. You did not write the change. Do not change any files.

${storyBlock(ctx.issue, { crew: false })}

The change is the difference between \`${ctx.start}\` and the working tree. See it with
\`git diff ${ctx.start}\` and \`git status --short\` (new files are untracked; read them directly).
Judge only what this change adds or alters.

${skillText(skill)}

verdict is "fail" only for problems this change brings in that should stop it being merged,
"pass" otherwise. Each finding names the file and what to do about it.
${asks(skill)}`
}

/**
 * Runs the skills that check a story after its checks pass. Returns the
 * failures of the blocking ones, for a fix round, or ''.
 */
async function runGates(ctx, round) {
  if (ctx.skillRun || replaying) return ''
  const files = changedFiles(ctx)
  const gates = listSkills([{ name: repo.name, path: repo.dir }]).filter(
    (k) => k.dir && k.settings.enabled && k.settings.events.includes('after-checks') && appliesTo(k, repo.name) && touches(k.settings.paths, files)
  )
  const blocking = []
  for (const skill of gates) {
    const { dir } = newRun(repo.name, skill, 'after-checks', { issue: ctx.issue.number || null, round: round + 1 })
    const before = ctx.stages.length
    try {
      const { output } = await agent(ctx, `skill-${skill.name}-${round + 1}`, gatePrompt(skill, ctx), {
        schema: SKILL_SCHEMA,
        tools: READ_ONLY_TOOLS,
        allowed: readAllowed(skill.settings.commands),
        model: skill.settings.model,
        addDirs: [skill.dir],
        boxTools: skill.settings.tools,
        capUsd: skill.settings.capUsd || 5,
        noWait: true
      })
      const costUsd = ctx.stages.slice(before).reduce((sum, st) => sum + st.costUsd, 0)
      recordSkill(costUsd)
      updateRun(dir, { status: 'done', pid: null, endedAt: new Date().toISOString(), costUsd, output, gate: skill.settings.gate, stage: '' })
      useOutputs(ctx, skill, output, {})
      if (output.verdict !== 'fail') continue
      const what = `${ctx.label} skill ${skill.name}`
      if (skill.settings.gate === 'block') {
        log(`${what} blocks the change: ${firstLine(output.summary)}`)
        blocking.push(`## The "${skill.name}" check failed\n${output.summary}\n${findingsText(output)}`)
      } else if (skill.settings.gate === 'advisory') {
        log(`${what} would block the change (advisory): ${firstLine(output.summary)}`)
      } else {
        log(`${what} found problems: ${firstLine(output.summary)}`)
      }
    } catch (error) {
      if (error instanceof Halt) throw error
      const costUsd = ctx.stages.slice(before).reduce((sum, st) => sum + st.costUsd, 0)
      recordSkill(costUsd)
      updateRun(dir, { status: 'failed', pid: null, endedAt: new Date().toISOString(), costUsd, error: error.message, stage: '' })
      log(`${ctx.label} skill ${skill.name} did not finish, so it does not count: ${firstLine(error.message)}`)
    }
  }
  return blocking.join('\n\n')
}

/** Proposals, lessons and a comment, as the skill's settings ask. */
function useOutputs(ctx, skill, output, subject) {
  if (!output) return
  const outputs = skill.settings.outputs
  const sub = { ...ctx, label: `skill ${skill.name}`, skillName: skill.name }
  if (outputs.includes('proposals')) propose(sub, output.followUps, 'skill')
  if (outputs.includes('lessons')) learn(sub, output.lessons)
  if (outputs.includes('comment') && (subject.issue || subject.pr)) {
    const text = output.comment?.trim() || `${output.summary}\n\n${findingsText(output)}`
    const body = `**Skill \`${skill.name}\`**\n\n${text}\n\n_Posted by the agent pipeline._`
    const kind = subject.pr ? 'pr' : 'issue'
    const result = run('gh', [kind, 'comment', String(subject.pr || subject.issue), '--body-file', '-'], { cwd: repo.dir, input: body })
    if (!result.ok) log(`skill ${skill.name}: could not comment: ${firstLine(result.out)}`)
  }
}

/** What a run works on: the repo, an issue, a pull request, the owner's words. Only the owner's issues and pull requests. */
function skillSubject(input, base) {
  const parts = []
  const subject = { ref: `origin/${base}`, into: base, issue: null, pr: null }
  git(['fetch', 'origin', base])
  if (input.issue) {
    const issue = JSON.parse(gh(repo.dir, ['issue', 'view', String(input.issue), '--json', 'number,title,body,author,comments']))
    if (issue.author?.login !== repo.me) throw new Error(`#${issue.number} was opened by @${issue.author?.login}. Skills only run on your own issues.`)
    subject.issue = issue.number
    parts.push(`# Issue #${issue.number}: ${issue.title}\n\n${issue.body}${ownerNotes(issue)}`)
  }
  if (input.pr) {
    const pr = JSON.parse(gh(repo.dir, ['pr', 'view', String(input.pr), '--json', 'number,title,body,author,url,headRefName,baseRefName']))
    if (pr.author?.login !== repo.me) throw new Error(`Pull request #${pr.number} is by @${pr.author?.login}. Skills only run on your own.`)
    git(['fetch', 'origin', pr.baseRefName, `+refs/pull/${pr.number}/head:refs/remotes/pr/${pr.number}`])
    subject.pr = pr.number
    subject.ref = `refs/remotes/pr/${pr.number}`
    subject.into = pr.headRefName
    parts.push(`# Pull request #${pr.number}: ${pr.title}\n${pr.url}\n\n${pr.body || ''}\n\nYou are on its branch. Its changes: \`git diff origin/${pr.baseRefName}...HEAD\`.`)
  }
  if (input.text) parts.push(`# From the owner\n${String(input.text).slice(0, 20_000)}`)
  if (!parts.length) parts.push(`# What it runs on\nThe whole repository, at the tip of \`${base}\`.`)
  subject.text = parts.join('\n\n')
  return subject
}

function skillReadPrompt(skill, subject) {
  return `You are running a skill on this repository. Do not change any files.

${skillText(skill)}

${subject.text}

${repo.cfg.box && skill.settings.commands.length ? `You may run: ${runnable(skill.settings.commands).map((c) => `\`${c}\``).join(', ')}. Other commands are denied.${boxNote(skill.settings.commands)}

` : ''}Follow the skill. Return a summary of what you found, the findings (most important
first, each with its files), and a verdict: "fail" if what the skill checks fails, "pass"
if it passes, "none" if the skill does not judge pass or fail.
${asks(skill)}${recallBlock(repo.name, `${skill.description} ${skill.body}`)}`
}

function skillEditPrompt(skill, subject, commands) {
  const allowed = runnable([...repo.cfg.agentCommands, ...commands])
  return `You are running a skill on this repository, in a git worktree on a branch of its own.

${skillText(skill)}

${subject.text}

Follow the skill and make the changes it asks for.
- Follow the patterns already in the codebase, and add or update tests for changed behaviour.
- ${allowed.length ? `You may run: ${allowed.map((c) => `\`${c}\``).join(', ')}.` : 'You cannot run project commands.'} Other commands are denied, and so is
  anything chained (cd, &&, ;, pipes): one plain command per call, from the directory you are in.
- Do not commit or push. The pipeline runs the checks (${repo.cfg.checks.map((c) => c.name).join(', ') || 'none'})
  after you and sends you any failures, and a reviewer reads the change.${boxNote(allowed)}
${repoRules()}${recallBlock(repo.name, `${skill.description} ${skill.body}`)}
Return a summary, and in criteria each thing you did and how (done: true). List anything
you could not do under notDone.`
}

/** Runs one skill, in a process of its own (`agent-pipeline skill`). */
export async function runSkill(dir, { id, trigger = 'manual', input = {} }) {
  standalone = true
  const base = await openRepo(dir)
  const skill = getSkill(id, repos())
  if (!id.startsWith('draft:') && !appliesTo(skill, repo.name)) throw new Error(`The skill ${skill.name} is not used on ${repo.name}.`)
  const s = skill.settings
  const { dir: runDir, record } = newRun(repo.name, skill, trigger, input)
  const now = () => new Date().toISOString()
  const short = record.id.slice(-6)
  const ctx = {
    key: `skill-${record.id}`,
    label: `skill ${skill.name}`,
    skillRun: true,
    skillName: skill.name,
    issue: { number: 0, title: `Skill: ${skill.name}`, body: '' },
    worktree: path.join(repo.worktreeRoot, `skill-${skill.name}-${short}`),
    branch: `skill/${skill.name}-${short}`,
    runDir,
    stages: [],
    prefix: '',
    started: Date.now(),
    capUsd: s.capUsd || 5,
    model: s.model,
    addDirs: [skill.dir],
    commands: s.commands,
    tools: s.tools,
    batch: { stamp: record.id, base, baseline: {} }
  }
  const spent = () => ctx.stages.reduce((sum, st) => sum + st.costUsd, 0)
  const step = (stage) => updateRun(runDir, { stage, costUsd: spent() })
  let finished = false
  process.on('exit', () => {
    killChildren()
    killBoxes()
    if (!finished) updateRun(runDir, { status: 'stopped', pid: null, endedAt: now(), costUsd: spent(), stage: '' })
  })
  process.on('SIGINT', () => process.exit(130))
  process.on('SIGTERM', () => process.exit(143))

  log(`skill ${skill.name}: started (${trigger}${input.issue ? `, #${input.issue}` : input.pr ? `, pull request #${input.pr}` : ''})`)
  let outcome = { status: 'done' }
  try {
    step('reading what it runs on')
    const subject = skillSubject(input, base)
    if (s.mode === 'edit') {
      ctx.issue = { number: 0, title: `Skill: ${skill.name}`, body: `${skill.description}\n\n${subject.text}` }
      step('setting up a worktree')
      await prepareWorktree(ctx, subject.ref)
      step('checks on the starting point')
      await baseline(ctx)
      step('working')
      let built = null
      try {
        built = await build(ctx, { summary: skill.description }, '', null, skillEditPrompt(skill, subject, s.commands))
      } catch (error) {
        if (!/^The implementer changed nothing/.test(error.message)) throw error
        outcome = { status: 'done', output: { summary: `Nothing to change. ${error.message.replace(/^[\s\S]*It said: /, '')}`, verdict: 'pass', findings: [] } }
      }
      if (built) {
        step('opening a pull request')
        const summary = built.report.summary
        await gitLock(() => commit(ctx, `${skill.name}: ${firstLine(summary)}`.slice(0, 120), summary))
        git(['push', '--force-with-lease', '-u', 'origin', ctx.branch], ctx.worktree)
        const body = [
          subject.issue ? `For #${subject.issue}.` : subject.pr ? `For #${subject.pr}.` : '',
          `## What the skill \`${skill.name}\` did\n${summary}`,
          built.report.criteria.map((c) => `- [${c.done ? 'x' : ' '}] ${c.criterion}\n  ${c.how}`).join('\n'),
          `## Checks\n${(ctx.checks || []).map((c) => `- ${c}`).join('\n')}`,
          `## Review\n${built.review.criteria.map((c) => `- [${c.met ? 'x' : ' '}] ${c.criterion}\n  ${c.evidence}`).join('\n')}`,
          `Estimated usage: $${spent().toFixed(2)} at API prices\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)`
        ].filter(Boolean)
        const pr = gh(ctx.worktree, ['pr', 'create', '--base', subject.into, '--head', ctx.branch, '--title', `${skill.name}: ${firstLine(summary)}`.slice(0, 200), '--body-file', '-'], {
          input: body.join('\n\n')
        })
        outcome = { status: 'done', pr, output: { summary, verdict: 'none', findings: [] } }
        log(`skill ${skill.name}: opened ${pr}`)
      }
      useOutputs(ctx, skill, outcome.output, subject)
    } else {
      step('setting up a worktree')
      await gitLock(() => {
        mkdirSync(repo.worktreeRoot, { recursive: true })
        removeWorktree(ctx.worktree)
        git(['worktree', 'add', '--detach', ctx.worktree, subject.ref])
      })
      if (s.commands.length) {
        step('setting up the worktree')
        if (boxOf(ctx)) await needDocker()
        copyEnv(ctx)
        await setup(ctx)
      }
      step('working')
      const { output } = await agent(ctx, 'skill', skillReadPrompt(skill, subject), { schema: SKILL_SCHEMA, tools: READ_ONLY_TOOLS, allowed: readAllowed(s.commands) })
      outcome = { status: 'done', output }
      useOutputs(ctx, skill, output, subject)
      const verdict = output.verdict === 'fail' ? 'found problems' : output.verdict === 'pass' ? 'passed' : 'done'
      log(`skill ${skill.name}: ${verdict}: ${firstLine(output.summary)}`)
    }
  } catch (error) {
    outcome = { status: 'failed', error: error.message }
    log(`skill ${skill.name}: did not finish: ${firstLine(error.message)}`)
  } finally {
    try {
      await gitLock(() => {
        removeWorktree(ctx.worktree)
        if (s.mode === 'edit') run('git', ['branch', '-D', ctx.branch], { cwd: repo.dir })
      })
    } catch {
      // the worktree can be removed by hand
    }
    recordSkill(spent())
    finished = true
    updateRun(runDir, { ...outcome, pid: null, endedAt: now(), costUsd: spent(), stage: '', checks: ctx.checks || [] })
  }
}

// ---------------------------------------------------------------- previews

/**
 * Runs a repo's apps so a person can try them: from a pull request's branch in
 * a preview worktree of its own (with a fresh scratch database, set up and
 * prepared), or from the main checkout as it is. A process of its own
 * (`agent-pipeline preview`), alive as long as the apps are. It stops them when
 * one exits, or when nobody has used them for IDLE_HOURS.
 */
export async function runPreview(dir, { pr = null, chat = null } = {}) {
  standalone = true
  const base = await openRepo(dir)
  if (chat) pr = null
  const id = previewId(repo.name, pr, chat)
  const label = `preview ${chat ? `chat ${chat}` : pr ? `#${pr}` : 'main'}`
  const now = () => new Date().toISOString()
  const set = (patch) => updatePreview(id, patch)
  const children = []
  let ended = false
  const end = (patch) => {
    if (ended) return
    ended = true
    for (const child of children) if (child.exitCode === null && child.pid) killTree(child.pid)
    const current = readPreview(id) || {}
    // A record the UI already marked stopped (Stop, Delete, restart) keeps its reason.
    if (['starting', 'running'].includes(current.status) && Number(current.pid) === process.pid) {
      set({ stage: '', stoppedAt: now(), pid: null, ...patch, apps: (current.apps || []).map((a) => ({ ...a, status: 'stopped' })) })
    }
  }
  process.on('exit', () => {
    killChildren()
    killBoxes()
    end({ status: 'stopped', reason: 'its process ended' })
  })
  process.on('SIGINT', () => process.exit(130))
  process.on('SIGTERM', () => process.exit(143))
  const before = readPreview(id) || {}
  // Started by the UI the record exists already; from the command line it starts here.
  set({
    id,
    repo: repo.name,
    repoPath: repo.dir,
    source: chat ? 'chat' : pr ? 'pr' : 'main',
    pr: pr || null,
    chat: chat || null,
    title: before.title || (chat ? `Chat ${chat}` : pr ? `Pull request #${pr}` : 'The base branch'),
    startedAt: before.status === 'starting' && before.startedAt ? before.startedAt : now(),
    lastUsedAt: now(),
    readyAt: null,
    stoppedAt: null,
    error: '',
    reason: '',
    apps: [],
    pid: process.pid,
    status: 'starting',
    stage: 'reading the config'
  })

  try {
    const apps = appsOf(repo.cfg)
    if (!apps.length) throw new Error(`${repo.name} lists no apps in its config.`)
    // What to run: the pull request's head, or the tip of the base branch on GitHub.
    // Either way in a preview worktree of its own, never your checkout, so it does not
    // collide with a dev server you have running there or touch your data.
    let ref
    let head
    let worktree
    let fresh
    const previous = readPreview(id) || {}
    if (chat) {
      // A chat's app runs from the chat's own worktree, as the agent left it. It is
      // set up again whenever what it installs from has changed.
      const { session } = await chatOf(chat)
      if (session.repo !== repo.name) throw new Error(`Chat ${chat} is about ${session.repo}, not ${repo.name}.`)
      worktree = session.worktree
      head = dependencyFingerprint(worktree)
      fresh = previous.prepared !== head
      set({ title: session.title || `Chat ${chat}`, branch: `chat/${chat}`, head })
    } else if (pr) {
      set({ stage: 'reading the pull request' })
      const info = JSON.parse(gh(repo.dir, ['pr', 'view', String(pr), '--json', 'number,title,author,state,headRefOid,headRefName,url']))
      // Running a pull request runs its code on this computer: only your own.
      if (info.author?.login !== repo.me) throw new Error(`Pull request #${pr} is by @${info.author?.login}. Previews only run your own pull requests.`)
      if (info.state !== 'OPEN') throw new Error(`Pull request #${pr} is ${info.state.toLowerCase()}.`)
      set({ title: info.title, url: info.url, branch: info.headRefName })
      git(['fetch', 'origin', `+refs/pull/${pr}/head:refs/remotes/pr/${pr}`])
      ref = `refs/remotes/pr/${pr}`
      head = info.headRefOid
    } else {
      set({ stage: `reading ${base}`, title: `${base} on GitHub`, branch: base })
      git(['fetch', 'origin', base])
      ref = `origin/${base}`
      head = git(['rev-parse', ref])
    }
    if (!chat) {
      set({ head })
      worktree = path.join(repo.worktreeRoot, pr ? `preview-pr-${pr}` : 'preview-main')
      const current = existsSync(worktree) && run('git', ['rev-parse', 'HEAD'], { cwd: worktree }).stdout?.trim()
      // The same commit, already set up and prepared: start straight away.
      fresh = current !== head || previous.prepared !== head
    }
    if (fresh && !chat) {
      set({ stage: 'making the worktree', prepared: null })
      // The old commit's scratch database goes with its worktree; the new one gets a fresh database.
      if (existsSync(worktree)) {
        try {
          dropWorktreeScratch({ name: repo.name, path: repo.dir }, repo.cfg, worktree)
        } catch (error) {
          log(`${label}: could not drop the old scratch database: ${firstLine(error.message)}`)
        }
      }
      await gitLock(() => {
        mkdirSync(repo.worktreeRoot, { recursive: true })
        removeWorktree(worktree)
        git(['worktree', 'add', '--detach', worktree, ref])
      })
    }
    set({ worktree })
    const cwd = worktree
    const ctx = { worktree, label, preview: true }
    copyEnv(ctx)
    // The database and other services may have stopped since the preview was set up.
    set({ stage: 'checking the services it needs' })
    await services(ctx)
    if (fresh) {
      rmSync(path.join(previewDir(id), 'prepare.log'), { force: true })
      set({ stage: 'setting up (installing what it needs)' })
      await setup(ctx)
      // Steps such as seeding the fresh scratch database, once per fresh worktree.
      for (const step of [...new Set(apps.flatMap((a) => a.prepare))]) {
        set({ stage: `preparing: ${step}` })
        const result = await runAsync(step, [], { cwd, shell: true, timeoutMs: 15 * 60 * 1000 })
        writeFileSync(path.join(previewDir(id), 'prepare.log'), `$ ${step}\n${result.out || ''}\n`, { flag: 'a' })
        if (!result.ok) throw new Error(`The prepare step \`${step}\` failed:\n${tail(result.out, 25)}`)
      }
      // A chat's install changes what it is fingerprinted from (node_modules appears, a lockfile is rewritten).
      set({ prepared: chat ? dependencyFingerprint(worktree) : head })
    }

    const lan = lanAddress()
    const taken = new Set()
    const started = []
    // Every app's port is chosen before any starts, so each can be told where the
    // others listen: {port:Backend} and {url:Backend} (a frontend its API, a backend
    // the frontend's origin to allow).
    const ports = []
    const others = {}
    for (const app of apps) {
      const port = await freePort(taken)
      ports.push(port)
      others[`port:${app.name}`] = port
      others[`url:${app.name}`] = fill(app.url, { port, host: 'localhost' })
    }
    for (const [index, app] of apps.entries()) {
      const port = ports[index]
      const phone = app.phone && lan
      // localhost, not 127.0.0.1: Next.js and its middleware (Clerk's, say) call the app back on
      // localhost, and fail with "Failed to proxy" when it only listens on 127.0.0.1.
      const vars = { ...others, port, host: phone ? '0.0.0.0' : 'localhost', repo: repo.dir, worktree: cwd }
      vars.url = fill(app.url, vars)
      vars.lanUrl = phone ? `http://${lan}:${port}` : ''
      const qr = app.kind === 'expo' ? (lan ? `exp://${lan}:${port}` : '') : vars.lanUrl
      const command = fill(app.run, vars)
      if (!command) throw new Error(`The app ${app.name} has no run command.`)
      const env = { ...process.env, PORT: String(port), HOST: vars.host, ...(app.kind === 'expo' ? { CI: '1' } : {}) }
      for (const [key, value] of Object.entries(app.env)) env[key] = fill(value, vars)
      const logFile = appLog(id, app.name)
      writeFileSync(logFile, `$ ${command}\n`)
      const out = createWriteStream(logFile, { flags: 'a' })
      set({ stage: `starting ${app.name}` })
      // A window app's window is the point, so it is not hidden.
      const child = spawn(forShell(command), { cwd: app.cwd ? path.join(cwd, app.cwd) : cwd, env, shell: true, windowsHide: app.kind !== 'window', stdio: ['ignore', 'pipe', 'pipe'] })
      children.push(child)
      const entry = { name: app.name, kind: app.kind, port, url: vars.url, lanUrl: vars.lanUrl, qr, phone: Boolean(app.phone), monitor: app.monitor, status: 'starting', command }
      const ready = app.ready ? new RegExp(app.ready) : null
      Object.defineProperty(entry, 'waitsForLine', { value: Boolean(ready), enumerable: false })
      let seen = ''
      const watch = (chunk) => {
        out.write(chunk)
        if (ready && entry.status === 'starting') {
          seen = (seen + chunk.toString()).slice(-4000)
          if (ready.test(seen)) entry.status = 'running'
        }
      }
      child.stdout.on('data', watch)
      child.stderr.on('data', watch)
      child.on('exit', (code) => {
        entry.exited = code ?? 'killed'
        out.end(`\n[the app exited${code === null ? '' : ` with code ${code}`}]\n`)
      })
      started.push(entry)
    }
    const publish = () => set({ apps: started.map(({ exited, ...a }) => a) })
    publish()

    // Up when each app prints its ready line, or answers on its port.
    const deadline = Date.now() + 10 * 60 * 1000
    while (started.some((a) => a.status === 'starting')) {
      const dead = started.find((a) => a.exited !== undefined)
      if (dead) throw new Error(`${dead.name} exited before it was up:\n${tail(readFileSync(appLog(id, dead.name), 'utf8'), 25)}`)
      if (Date.now() > deadline) throw new Error(`${started.filter((a) => a.status === 'starting').map((a) => a.name).join(', ')} did not come up within 10 minutes.`)
      // An app with a ready line is up when it prints it: a port can answer a moment before the app gives up.
      for (const a of started) if (a.status === 'starting' && !a.waitsForLine && (await portAnswers(a.port))) a.status = 'running'
      publish()
      await sleep(1)
    }
    set({ status: 'running', stage: '', readyAt: now(), lastUsedAt: now() })
    publish()
    log(`${label}: ${started.map((a) => (a.kind === 'window' ? `${a.name} in a window` : `${a.name} on ${a.url}`)).join(', ')}`)

    // Watch: an app that exits ends the preview; so does a long time without use.
    for (;;) {
      await sleep(20)
      const dead = started.find((a) => a.exited !== undefined)
      if (dead) {
        end({ status: 'failed', error: `${dead.name} exited:\n${tail(readFileSync(appLog(id, dead.name), 'utf8'), 25)}` })
        break
      }
      const record = readPreview(id) || {}
      if (Number(record.pid) !== process.pid || !['running', 'starting'].includes(record.status)) break
      const lastLog = Math.max(...started.map((a) => statSync(appLog(id, a.name)).mtimeMs))
      const used = Math.max(lastLog, Date.parse(record.lastUsedAt) || 0, Date.parse(record.readyAt) || 0)
      if (Date.now() - used > IDLE_HOURS * 3600 * 1000) {
        end({ status: 'stopped', reason: `unused for ${IDLE_HOURS} hours` })
        log(`${label}: stopped after ${IDLE_HOURS} hours unused`)
        break
      }
    }
  } catch (error) {
    end({ status: 'failed', error: error.message.slice(0, 4000) })
    log(`${label}: did not start: ${firstLine(error.message)}`)
  }
  process.exit(0)
}

// What a worktree installs from. A chat's app is set up again when this changes.
const DEPENDENCY_FILES = [
  'package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb',
  'go.mod', 'go.sum', 'Cargo.toml', 'Cargo.lock', 'requirements.txt', 'requirements-dev.txt', 'pyproject.toml',
  'poetry.lock', 'uv.lock', 'Gemfile.lock', 'composer.lock'
]

function dependencyFingerprint(dir) {
  const hash = createHash('sha1')
  for (const name of DEPENDENCY_FILES) {
    const file = path.join(dir, name)
    if (existsSync(file)) hash.update(`${name}\0`).update(readFileSync(file)).update('\0')
  }
  // Without node_modules (say, removed by hand) a Node app needs installing whatever the files say.
  if (existsSync(path.join(dir, 'package.json'))) hash.update(existsSync(path.join(dir, 'node_modules')) ? 'modules' : 'none')
  return `deps-${hash.digest('hex').slice(0, 16)}`
}

/** Skills on a schedule, and `skill:<name>` labels on issues and pull requests. Called by a watching runner every minute. */
function skillTriggers() {
  const skills = listSkills([{ name: repo.name, path: repo.dir }]).filter((k) => k.dir && k.settings.enabled && appliesTo(k, repo.name))
  const file = path.join(repo.paths.dir, 'skill-schedule.json')
  const last = readJson(file, {})
  for (const skill of skills.filter((k) => k.settings.everyHours > 0)) {
    const at = last[skill.id]
    // The clock starts when the schedule is first seen, so turning one on does not run it at once.
    if (at && Date.now() - new Date(at).getTime() < skill.settings.everyHours * 3600 * 1000) continue
    last[skill.id] = new Date().toISOString()
    if (!at) continue
    const why = spawnSkill({ path: repo.dir }, skill.id, 'schedule', {})
    log(why ? `skill ${skill.name}: not run on its schedule. ${why}` : `skill ${skill.name}: started on its schedule`)
  }
  writeJson(file, last)

  const labelled = skills.filter((k) => k.settings.label)
  if (!labelled.length) return
  for (const kind of ['issue', 'pr']) {
    const listed = run('gh', [kind, 'list', '--state', 'open', '--limit', '100', '--json', 'number,labels,author'], { cwd: repo.dir })
    if (!listed.ok) continue
    for (const item of JSON.parse(listed.stdout)) {
      for (const { name } of item.labels || []) {
        const skill = name.startsWith(LABEL_PREFIX) && labelled.find((k) => k.name === name.slice(LABEL_PREFIX.length))
        if (!skill) continue
        run('gh', [kind, 'edit', String(item.number), '--remove-label', name], { cwd: repo.dir })
        if (item.author?.login !== repo.me) {
          log(`skill ${skill.name}: not run on #${item.number}, which @${item.author?.login} opened`)
          continue
        }
        const why = spawnSkill({ path: repo.dir }, skill.id, 'label', { [kind]: item.number })
        log(why ? `skill ${skill.name}: not run on #${item.number}. ${why}` : `skill ${skill.name}: started on #${item.number} by its label`)
      }
    }
  }
}

// ---------------------------------------------------------------- runner

function takeLock() {
  mkdirSync(repo.paths.dir, { recursive: true })
  // A lock left by a runner that is gone (a reboot, say) does not count, even when its
  // process number now belongs to another program.
  const pid = lockHolder(repo.paths.lock)
  if (pid) throw new Error(`Another runner is already working on ${repo.name} (pid ${pid}).`)
  writeFileSync(repo.paths.lock, String(process.pid))
  beatLock(repo.paths.lock)
  process.on('exit', () => {
    killChildren()
    killBoxes()
    rmSync(repo.paths.lock, { force: true })
    try {
      writeJson(repo.paths.status, { ...state, state: 'stopped', pid: null, updatedAt: new Date().toISOString() })
    } catch {
      // exiting anyway
    }
  })
  process.on('SIGINT', () => process.exit(130))
  process.on('SIGTERM', () => process.exit(143))
}

/**
 * On a subscription the usage limit resets by itself, so the runner waits for
 * it instead of stopping. Returns false if the agents fail for another reason.
 */
async function waitForUsageLimit(message = '') {
  // The message usually says when: "resets 3:45pm". Then sleep until just after it.
  let resetAt = parseResetTime(message)
  log(
    resetAt
      ? `Usage limit reached. It resets ${new Date(resetAt).toLocaleString()}; waiting until then. Queued stories stay queued.`
      : `Usage limit reached. Trying again every ${LIMIT_RETRY_MINUTES} minutes; queued stories stay queued.`
  )
  // Limits are per model, so a change of model in the UI is worth trying at once.
  const models = () => {
    const s = settings()
    return [s.model, s.planModel, s.reviewModel, repo.cfg.model].join('|')
  }
  for (;;) {
    setStatus({ state: 'paused', note: 'Waiting for the Claude usage limit to reset, or for another model to be chosen' })
    const before = models()
    const wait = resetAt ? Math.max(60, Math.ceil((resetAt - Date.now()) / 1000) + 60) : LIMIT_RETRY_MINUTES * 60
    resetAt = null // past the reset, fall back to trying every few minutes
    for (let waited = 0; waited < wait && models() === before; waited += 10) await sleep(10)
    if (models() !== before) log('The model was changed. Trying it now.')
    const model = repo.cfg.model || settings().model
    const probe = await runAsync('claude', ['-p', '--output-format', 'json', '--permission-mode', 'dontAsk', '--max-budget-usd', '1', ...(model ? ['--model', model] : [])], {
      cwd: HOME,
      input: 'Reply with the one word: ok',
      baseEnv: agentEnv(),
      timeoutMs: 5 * 60 * 1000
    })
    let parsed = null
    try {
      parsed = JSON.parse(probe.stdout)
    } catch {
      // not JSON: judged by its text below
    }
    if (parsed) record(parsed.total_cost_usd || 0)
    if (parsed && !parsed.is_error) {
      log('The usage limit has reset. Carrying on.')
      setStatus({ state: 'idle', note: '' })
      return true
    }
    if (!USAGE_LIMIT.test(`${probe.out}${parsed?.result || ''}`)) {
      log(`The agents fail for another reason: ${tail(parsed?.result || probe.out, 3)}`)
      return false
    }
  }
}

/** How many queued stories the next batch may take. */
export function batchSize() { // exported for test/budgets.test.mjs
  const s = settings()
  return s.useApiKey ? Math.max(1, Math.min(MAX_BATCH, s.maxStoriesPerDay - spentToday().stories)) : MAX_BATCH
}

/**
 * @param {string} dir a path inside the repo
 * @param {{ once?: boolean, issue?: string, dryRun?: boolean }} options
 */
/** Sets this process up to work on the repo at dir, and returns its base branch. */
async function openRepo(dir) {
  const registered = addRepo(dir)
  const cfg = await loadRepoConfig(registered.path)
  repo = {
    name: registered.name,
    dir: registered.path,
    cfg,
    paths: repoPaths(registered.name),
    worktreeRoot: path.resolve(registered.path, cfg.worktreeRoot || `../${path.basename(registered.path)}-agents`)
  }
  mkdirSync(repo.paths.dir, { recursive: true })
  repo.me = gh(repo.dir, ['api', 'user', '-q', '.login'])
  return baseBranch(repo, cfg)
}

/**
 * Reads the repo's config again, so edits to it apply from the next batch
 * without restarting the runner. A config that no longer loads is reported
 * and the last good one is kept.
 */
async function reloadConfig() {
  try {
    const cfg = await loadRepoConfig(repo.dir)
    repo.cfg = cfg
    repo.worktreeRoot = path.resolve(repo.dir, cfg.worktreeRoot || `../${path.basename(repo.dir)}-agents`)
  } catch (err) {
    log(`config: agent-pipeline.config.mjs did not load (${err.message.split('\n')[0]}); keeping the last good one`)
  }
}

/** Runs the scout once, now, beside whatever the runner is doing (the UI's "Look for proposals now"). */
// ---------------------------------------------------------------- replays

/** Where a replay keeps its results: runs/<repo>/evals/<id>.json, and its stories' records beside it. */
const evalFile = (id) => path.join(repo.paths.dir, 'evals', `${id}.json`)

/** The commit a story's merged pull request was built on: the base just before it was merged. */
function baseOfStory(number) {
  const refs = JSON.parse(gh(repo.dir, ['issue', 'view', String(number), '--json', 'closedByPullRequestsReferences'])).closedByPullRequestsReferences || []
  for (const ref of refs) {
    const pr = JSON.parse(gh(repo.dir, ['pr', 'view', String(ref.number), '--json', 'state,mergeCommit,number']))
    if (pr.state !== 'MERGED' || !pr.mergeCommit?.oid) continue
    git(['fetch', '--quiet', 'origin', pr.mergeCommit.oid])
    return { pr: pr.number, base: git(['rev-parse', `${pr.mergeCommit.oid}^1`]) }
  }
  return null
}

/** The run that took the story to its pull request: what the replay is compared with. */
function originalRun(number) {
  const dir = path.join(repo.paths.dir, String(number))
  if (!existsSync(dir)) return null
  for (const stamp of readdirSync(dir).sort().reverse()) {
    const summary = readJson(path.join(dir, stamp, 'summary.json'), null)
    if (summary?.outcome === 'review') return { costUsd: summary.costUsd, fixRounds: summary.fixRounds, minutes: summary.minutes, stamp }
  }
  return null
}

/** Averages for one side of the comparison. */
export function scoreSide(rows) {
  const done = rows.filter(Boolean)
  const avg = (key) => (done.length ? Number((done.reduce((sum, r) => sum + (Number(r[key]) || 0), 0) / done.length).toFixed(2)) : 0)
  return { stories: done.length, passed: done.filter((r) => r.passed).length, costUsd: avg('costUsd'), fixRounds: avg('fixRounds'), minutes: avg('minutes') }
}

/** Fewer replayed stories than this say too little to adopt a change on. */
const REPLAY_MIN = 10

/** The verdict: better only when it passes at least as many, and costs and fix rounds are no worse. */
export function verdict(current, candidate, minStories = REPLAY_MIN) {
  if (!candidate.stories) return { better: false, text: 'Nothing was replayed.' }
  if (candidate.stories < minStories) {
    const v = verdict(current, candidate, 0)
    return { better: false, text: `${v.text.replace(/ Ready to adopt\.$/, '')} But ${candidate.stories} ${candidate.stories === 1 ? 'story is' : 'stories are'} too few to judge by: replay at least ${minStories}.` }
  }
  const passes = candidate.passed - current.passed
  const cheaper = candidate.costUsd <= current.costUsd
  const fewer = candidate.fixRounds <= current.fixRounds
  if (passes >= 0 && cheaper && fewer) return { better: true, text: passes > 0 || candidate.costUsd < current.costUsd || candidate.fixRounds < current.fixRounds ? 'Better or as good on all three. Ready to adopt.' : 'The same on all three.' }
  const worse = [passes < 0 && `passes ${-passes} fewer`, !cheaper && 'costs more', !fewer && 'needs more fix rounds'].filter(Boolean)
  return { better: false, text: `Not better: it ${worse.join(', ')}.` }
}

/**
 * Builds past stories again with a candidate model or extra instructions, each from the
 * commit its merged pull request was built on, and scores it against the run that built it.
 * Nothing reaches GitHub, the queue, the repo's memory or its proposals; only the usage is real.
 */
export async function replayRepo(dir, { id, issues, model = '', instructions = '' }) {
  standalone = true
  await openRepo(dir)
  if (!/^[\w-]{1,80}$/.test(id)) throw new Error('A replay id is letters, digits and dashes.')
  const file = evalFile(id)
  mkdirSync(path.dirname(file), { recursive: true })
  repo.paths = { ...repo.paths, log: path.join(path.dirname(file), `${id}.log`) }
  // The UI writes the request first, so long instructions never pass through a command line.
  const asked = readJson(file, null)
  model ||= asked?.model || ''
  instructions ||= asked?.instructions || ''
  replaying = { id, model, instructions }
  const result = { id, at: new Date().toISOString(), ...asked, model, instructions, stories: [] }
  const save = (patch) => writeJson(file, Object.assign(result, patch, { updatedAt: new Date().toISOString() }))
  process.on('exit', () => {
    killChildren()
    killBoxes()
    if (result.status === 'running') save({ status: 'stopped', pid: null })
  })
  process.on('SIGINT', () => process.exit(130))
  process.on('SIGTERM', () => process.exit(143))
  save({ status: 'running', pid: process.pid })
  log(`replay ${id}: ${issues.map((n) => `#${n}`).join(', ')} with ${model || 'the current model'}${instructions ? ' and extra instructions' : ''}`)

  for (const number of issues) {
    const row = { number, title: '', original: originalRun(number), replay: null, note: '' }
    result.stories.push(row)
    save({})
    let ctx
    try {
      const issue = issueByNumber(number)
      row.title = issue.title
      const from = baseOfStory(number)
      if (!from) {
        row.note = 'Its pull request was not merged, so there is no starting point to replay from.'
        continue
      }
      if (!row.original) row.note = 'No record of the original run is left to compare with.'
      const batch = { stamp: `replay-${id}`, base: from.base, feature: null, lock: mutex(), baseline: {}, shared: null, size: 1 }
      ctx = newWork(batch, issue, { key: `#${number}`, branch: `agent-replay/${id}-${number}`, worktree: path.join(repo.worktreeRoot, `replay-${number}`) })
      ctx.runDir = path.join(path.dirname(file), id, String(number))
      mkdirSync(ctx.runDir, { recursive: true })
      ctx.model = model
      batch.worktree = ctx.worktree
      batch.branch = ctx.branch
      await prepareWorktree(ctx, from.base)
      await baseline(ctx)
      const story = { issue, number, dependsOn: [], after: [], files: [], outcome: '', ctx }
      const outcome = await runStory(story, batch)
      const cost = ctx.stages.reduce((sum, s) => sum + s.costUsd, 0)
      row.replay = {
        passed: outcome === 'merged',
        outcome,
        costUsd: Number(cost.toFixed(4)),
        fixRounds: ctx.stages.filter((s) => s.stage.includes('fix-')).length,
        minutes: Math.round((Date.now() - ctx.started) / 60000),
        why: outcome === 'merged' ? '' : firstLine(ctx.failure || '')
      }
      log(`replay #${number}: ${row.replay.passed ? 'passed' : outcome} for $${row.replay.costUsd.toFixed(2)}`)
    } catch (error) {
      row.note = firstLine(error.message)
      log(`replay #${number}: could not run: ${row.note}`)
      if (error instanceof Halt) halt ??= error
    } finally {
      if (ctx) {
        await gitLock(() => {
          removeWorktree(ctx.worktree)
          run('git', ['branch', '-D', ctx.branch], { cwd: repo.dir })
        })
        if (repo.cfg.box) removeBox(ctx.worktree)
      }
      save({})
    }
    if (halt) break
  }
  const compared = result.stories.filter((r) => r.original && r.replay)
  const current = scoreSide(compared.map((r) => ({ ...r.original, passed: true })))
  const candidate = scoreSide(compared.map((r) => r.replay))
  save({ status: halt ? 'stopped' : 'done', pid: null, current, candidate, verdict: verdict(current, candidate), stoppedBy: halt ? firstLine(halt.message) : '' })
  log(`replay ${id}: ${result.verdict.text}`)
}

export async function scoutRepo(dir) {
  standalone = true
  const base = await openRepo(dir)
  const record = readJson(scoutFile(), {})
  if (pidAlive(Number(record.pid)) && Number(record.pid) !== process.pid) throw new Error('The scout is already looking.')
  process.on('exit', () => {
    killChildren()
    killBoxes()
    const now = readJson(scoutFile(), {})
    if (Number(now.pid) === process.pid) writeJson(scoutFile(), { ...now, pid: null })
  })
  process.on('SIGINT', () => process.exit(130))
  process.on('SIGTERM', () => process.exit(143))
  log('scout: looking over the repo for proposals')
  await runScout(base)
}

/**
 * Checks a fix for a broken base branch the way a batch would: a fresh worktree
 * of `ref`, the repo's setup, then every check that must pass on the base. Writes
 * { ok, failed, why, at } to `out`/result.json, with each check's log beside it,
 * so the agent's word that it passes is not what the fix is judged by.
 */
export async function verifyBase(dir, { ref, out }) {
  standalone = true
  await openRepo(dir)
  if (!ref) throw new Error('Name the commit to check: --ref <sha>')
  mkdirSync(out, { recursive: true })
  logFile = path.join(out, 'base-check.log')
  const ctx = {
    key: 'base-check',
    label: 'base check',
    issue: { number: 0, title: 'base check' },
    worktree: path.join(repo.worktreeRoot, 'base-check'),
    runDir: out,
    verifying: true
  }
  const result = { ok: false, failed: [], why: '', ref, at: '' }
  process.on('exit', () => {
    killChildren()
    killBoxes()
  })
  try {
    await gitLock(() => {
      mkdirSync(repo.worktreeRoot, { recursive: true })
      removeWorktree(ctx.worktree)
      git(['worktree', 'add', '--detach', ctx.worktree, ref])
    })
    copyEnv(ctx)
    await setup(ctx)
    const failed = new Set()
    for (const check of repo.cfg.checks) {
      if (check.needs && failed.has(check.needs)) continue
      log(`base check: ${check.name}`)
      const r = await runCheck(ctx, check, 'base-check')
      // The same rule as the baseline: these may fail on the base without stopping a batch.
      if (r.ok || check.noNewFindings || check.skipIfFailingOnBase) continue
      failed.add(check.name)
      result.failed.push(check.name)
      writeFileSync(path.join(out, `failed-${check.name.replace(/[^A-Za-z0-9]+/g, '-')}.txt`), tail(r.out, 80))
    }
    result.ok = result.failed.length === 0
    result.why = result.ok ? 'Setup and every check pass.' : `Still failing: ${result.failed.join(', ')}.`
  } catch (error) {
    result.why = error instanceof SetupFailed ? `Setup fails: \`${error.command}\`` : firstLine(error.message)
    writeFileSync(path.join(out, 'failed-setup.txt'), String(error.out || error.message).slice(-8000))
  } finally {
    result.at = new Date().toISOString()
    writeFileSync(path.join(out, 'result.json'), JSON.stringify(result, null, 2))
    try {
      if (existsSync(ctx.worktree)) dropWorktreeScratch({ name: repo.name, path: repo.dir }, repo.cfg, ctx.worktree)
    } catch {}
    await gitLock(() => removeWorktree(ctx.worktree)).catch(() => {})
  }
  log(`base check of ${String(ref).slice(0, 8)}: ${result.why}`)
  return result
}

export async function runRepo(dir, { once = false, issue: single, dryRun = false, after = null } = {}) {
  // The code this runner starts with, so it can tell later when that has changed or gone.
  const stamp = codeStamp()
  const base = await openRepo(dir)
  const cfg = repo.cfg
  boxSettings(cfg) // a mistake in `box` is said now, not in the middle of a story
  if (dryRun) {
    const queue = single ? [issueByNumber(single)] : readyIssues()
    console.log(`${repo.name}: ${cfg.found ? `${cfg.checks.length} checks configured` : 'no config file, so no checks'}`)
    if (queue.length === 0) console.log(`No open issues labelled ${LABEL.ready}.`)
    const line = (issue) => `#${issue.number} ${issue.title} (${storyCriteria(issue).length} criteria)`
    for (const issue of queue) {
      const tree = expandFeature(issue)
      if (!tree) console.log(line(issue))
      else {
        console.log(`#${issue.number} ${issue.title} (feature, ${tree.leaves.length} open sub-stories, its own batch)`)
        for (const leaf of tree.leaves) console.log(`    ${line(leaf)}${pipelineLabel(leaf) ? `  [${pipelineLabel(leaf)}]` : ''}`)
      }
    }
    const open = queue.length && !single ? openPipelinePr() : null
    if (open) console.log(`They wait until ${open.url} is merged or closed.`)
    else if (queue.length) console.log(`Each batch takes up to ${batchSize()} stories and becomes one pull request. Plain stories that are queued together share a batch.`)
    return
  }

  /** What to build next from the queue: { issues, feature }, or null if its first entry had nothing to build. */
  const nextBatch = (queue) => {
    const limit = batchSize()
    const tree = expandFeature(queue[0])
    if (tree) return featureBatch(tree, limit)
    // Plain stories that are queued together share a batch. A feature further down gets its own, later.
    const issues = [queue[0]]
    for (const issue of queue.slice(1)) {
      if (issues.length >= limit) break
      if (!expandFeature(issue)) issues.push(issue)
    }
    return { issues, feature: null }
  }

  if (!cfg.found || cfg.checks.length === 0) {
    throw new Error(
      `${repo.name} has no checks configured. Without checks nothing stands between an agent and a pull request. ` +
        `Run \`agent-pipeline init\` in the repo and fill in the checks.`
    )
  }

  if (cfg.mergeMethod && !MERGE_METHODS.includes(cfg.mergeMethod)) {
    throw new Error(`mergeMethod in the config must be one of ${MERGE_METHODS.join(', ')}, not "${cfg.mergeMethod}".`)
  }

  const s = settings()
  const auth = JSON.parse(must('claude', ['auth', 'status'], { baseEnv: agentEnv() }))
  if (!s.useApiKey && auth.authMethod !== 'claude.ai') {
    throw new Error('The agents have no Claude subscription login. Run `claude` and /login, or turn on "use API key" in the settings.')
  }

  // Taking over from a runner on older code: it exits as soon as it has started this one.
  for (let waited = 0; after && pidAlive(after) && waited < 60_000; waited += 250) await sleep(0.25)
  takeLock()
  rmSync(giveUpFile(), { force: true }) // a give-up only counts for a story waiting in this run
  clearSetupFailure() // the owner has started it again: the next batch shows whether it is fixed
  setStatus({ pid: process.pid, repo: repo.name, state: 'idle', batch: null, work: [], running: [], note: '', startedAt: new Date().toISOString() })
  log(`runner started for ${repo.name}; agents bill ${s.useApiKey ? 'the API key' : `the Claude ${auth.subscriptionType || ''} subscription`}`)
  log(
    `limits: ${s.maxAgents} agents at once, $${s.stageBudgetUsd}/stage, $${s.storyBudgetUsd}/story` +
      (s.useApiKey ? `, $${s.dailyBudgetUsd}/day, ${s.maxStoriesPerDay} stories/day` : '; no daily caps on a subscription')
  )
  if (cfg.autoMerge) log(`auto-merge is on: a batch in which every story passes is merged (${cfg.mergeMethod || 'squash'}) without a person`)
  ensureLabels(repo.dir)

  if (single) {
    const issue = issueByNumber(single)
    if (issue.state !== 'OPEN') throw new Error(`Issue #${single} is not open.`)
    const stop = dailyStop()
    if (stop) throw new Error(`${stop} Not starting #${single}.`)
    const next = nextBatch([issue])
    if (next) await runBatch(next.issues, base, next.feature)
    return
  }

  log(`watching for issues labelled ${LABEL.ready} (base branch ${base})`)
  setInterval(() => {
    try {
      skillTriggers()
    } catch (error) {
      log(`skills: ${firstLine(error.message)}`)
    }
  }, 60_000)
  let blockedInARow = 0
  let waitingOn = ''
  let planPaused = ''
  for (;;) {
    let queue = []
    let open
    try {
      queue = readyIssues()
      if (queue.length) open = openPipelinePr()
    } catch (error) {
      log(`could not read GitHub: ${firstLine(error.message)}`)
      queue = []
    }
    if (queue.length > 0 && open) {
      // Its work is not on the base branch yet, so stories started now could not build on it.
      if (waitingOn !== open.url) {
        log(`${queue.length} queued ${queue.length === 1 ? 'story waits' : 'stories wait'} until ${open.url} is merged or closed.`)
        setStatus({ note: `Waiting for ${open.url} to be merged or closed` })
      }
      waitingOn = open.url
    } else if (queue.length > 0) {
      waitingOn = ''
      const stop = dailyStop()
      if (stop) {
        log(`${stop} Stopping; ${queue.length} stories stay labelled ${LABEL.ready}.`)
        return
      }
      const plan = planStop()
      if (plan) {
        if (planPaused !== plan.why.slice(0, 40)) log(`${plan.why} No new batch starts until it is under the line; ${queue.length} stories stay queued.`)
        planPaused = plan.why.slice(0, 40)
        setStatus({ state: 'paused', note: plan.why })
        if (once) return
        await sleep(settings().pollSeconds)
        continue
      }
      if (planPaused) {
        log('Plan usage is under the pause line again. Carrying on.')
        planPaused = ''
        setStatus({ state: 'idle', note: '' })
      }
      // Before any work: is this runner still on the code in its folder? One whose folder is
      // gone (a removed worktree) would fail on the first file of its own it reads; one whose
      // code changed (a pull) would build with old code.
      const code = once ? 'same' : codeState(stamp)
      if (code === 'gone') {
        const why = `This runner's code is gone: ${CODE_ROOT} was removed (a deleted worktree?) after it started. It stopped before starting anything; ${queue.length === 1 ? 'the story stays' : `the ${queue.length} stories stay`} queued. Start the runner again from the app.`
        log(why)
        setStatus({ note: why })
        return
      }
      if (code === 'changed') {
        log(`The pipeline's code changed since this runner started. Handing over to a new runner on the new code, from ${CODE_ROOT}.`)
        try {
          await spawnUnlinked(process.execPath, [path.join(CODE_ROOT, 'bin', 'agent-pipeline.mjs'), 'run', '--repo', repo.dir, '--after', String(process.pid)], { cwd: repo.dir, errFile: path.join(repo.paths.dir, 'runner.err') })
          return
        } catch (error) {
          log(`Could not start the new runner (${firstLine(error.message)}); carrying on with this one.`)
        }
      }
      // One batch, then look again: labels may have changed while it ran.
      let next = null
      try {
        next = nextBatch(queue)
      } catch (error) {
        log(`could not read the queue's sub-stories: ${firstLine(error.message)}`)
      }
      const result = next ? await runBatch(next.issues, base, next.feature) : null
      if (!result) {
        // Nothing to build from the first entry; look again after the usual wait.
      } else if (result.halt) {
        log(firstLine(result.halt.message))
        if (!result.halt.usageLimit || settings().useApiKey || once || !(await waitForUsageLimit(result.halt.message))) {
          log(result.halt.usageLimit ? 'Stopping the runner. Start it again when the limit has reset.' : 'Stopping the runner.')
          return
        }
        continue
      } else {
        blockedInARow = result.merged ? 0 : blockedInARow + result.blocked
        if (blockedInARow >= MAX_BLOCKED_IN_A_ROW) {
          log(`${blockedInARow} stories blocked in a row. Stopping so a shared problem does not use up the queue.`)
          return
        }
        continue
      }
    } else if (waitingOn) {
      waitingOn = ''
      setStatus({ note: '' })
    }
    // Nothing to build: a good time to look for what to build next.
    if (queue.length === 0 && !once && !halt && scoutDue()) {
      try {
        await runScout(currentBase(base))
      } catch (error) {
        log(firstLine(error.message))
        if (error === halt) return
      }
    }
    if (once) return
    await sleep(settings().pollSeconds)
  }
}
