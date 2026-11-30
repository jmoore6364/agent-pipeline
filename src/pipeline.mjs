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

import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import {
  HOME, LABEL, MERGE_METHODS, MIN_STAGE_BUDGET, PIPELINE_BRANCH, acceptanceCriteria, addRepo, agentEnv, dailyStop,
  ensureLabels, gh, killChildren, loadRepoConfig, mergePr, must, pidAlive, readJson, record, repoPaths, run, runAsync, setLabel,
  settings, spentToday, subStoryNumbers, tail, takeSlot, writeJson
} from './core.mjs'

const MAX_FIX_ROUNDS = 2
const MAX_REBUILDS = 1 // times a story is rebuilt because it did not combine with the batch
const MAX_BLOCKED_IN_A_ROW = 2
const MAX_BATCH = 10 // stories in one batch, and so in one pull request
const LIMIT_RETRY_MINUTES = 15
const USAGE_LIMIT = /usage limit|rate.?limit|limit reached|hit your .{0,20}limit|out of extra usage/i

/** The story cannot go on; it is labelled blocked and the rest of the batch carries on. */
class Blocked extends Error {}
/** Stops the whole runner, not just the story: a spend cap or the plan's usage limit was reached. */
class Halt extends Error {
  constructor(message, usageLimit = false) {
    super(message)
    this.usageLimit = usageLimit
  }
}

// Set once in runRepo: this process works on one repo.
let repo // { name, dir, cfg, paths, worktreeRoot, me }
let state = { work: [], running: [] }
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
const checkLock = mutex()

function log(...parts) {
  const now = new Date().toLocaleString('sv') // local time, as 2026-01-31 14:05:09
  const line = `${now.slice(11)} ${parts.join(' ')}`
  console.log(line)
  try {
    appendFileSync(repo.paths.log, `${now.slice(0, 10)} ${line}\n`)
  } catch {
    // the log is a convenience; never fail a run over it
  }
}

/** What the UI shows for this repo's runner. */
function setStatus(patch) {
  state = { ...state, ...patch, updatedAt: new Date().toISOString() }
  writeJson(repo.paths.status, state)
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

const git = (gitArgs, cwd = repo.dir) => must('git', gitArgs, { cwd })
const comment = (number, body) => gh(repo.dir, ['issue', 'comment', String(number), '--body-file', '-'], { input: body })

/** Moves a story to a pipeline label. The status keeps the list a stopped runner has to put back in the queue. */
function label(number, next) {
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
    notDone: { type: 'array', items: { type: 'string' } }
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
    problems: { type: 'array', items: { type: 'string' } }
  }
}

const READ_ONLY_TOOLS = 'Read,Glob,Grep,Bash'
const READ_ONLY_ALLOWED = 'Read,Glob,Grep,Bash(git diff *),Bash(git log *),Bash(git status *),Bash(git show *)'
const WRITE_TOOLS = 'Read,Edit,Write,Glob,Grep,Bash'
const writeAllowed = () =>
  [
    'Read', 'Edit', 'Write', 'Glob', 'Grep',
    'Bash(git diff *)', 'Bash(git status *)', 'Bash(git log *)', 'Bash(git mv *)', 'Bash(git rm *)',
    ...repo.cfg.agentCommands.map((pattern) => `Bash(${pattern})`)
  ].join(',')
const READ_ONLY = { tools: READ_ONLY_TOOLS, allowed: READ_ONLY_ALLOWED }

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
async function agent(ctx, name, prompt, { schema, tools, allowed, resume }) {
  const stage = `${ctx.prefix}${name}`
  if (halt) throw halt
  const release = await agentSlot(ctx, stage)
  try {
    if (halt) throw halt
    const s = settings()
    const spent = ctx.stages.reduce((sum, st) => sum + st.costUsd, 0)
    // The daily cap only applies when an API key is billed.
    const dayLeft = s.useApiKey ? s.dailyBudgetUsd - spentToday().costUsd : Infinity
    if (dayLeft < MIN_STAGE_BUDGET) {
      throw new Halt(`Daily cap of $${s.dailyBudgetUsd} reached before the ${stage} stage.`)
    }
    if (s.storyBudgetUsd - spent < MIN_STAGE_BUDGET) {
      throw new Blocked(
        `This story used its budget ($${spent.toFixed(2)} of $${s.storyBudgetUsd}) before the ${stage} stage. ` +
          `Raise the per-story cap or split the story.`
      )
    }
    const budget = Math.min(s.stageBudgetUsd, s.storyBudgetUsd - spent, dayLeft)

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
    const model = repo.cfg.models?.[role] || s[`${role}Model`] || repo.cfg.model || s.model
    if (model) cliArgs.push('--model', model)
    if (resume) cliArgs.push('--resume', resume)

    log(`${ctx.label} ${stage}`)
    stageNow(ctx, stage)
    writeFileSync(path.join(ctx.runDir, `${stage}.prompt.md`), prompt)
    const started = Date.now()
    const result = await runAsync('claude', cliArgs, {
      cwd: ctx.worktree,
      input: prompt,
      baseEnv: agentEnv(),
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
    const costUsd = parsed.total_cost_usd || 0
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
      // Say which cap it was: the fix is different for each.
      const cap =
        budget === s.stageBudgetUsd
          ? `the per-stage cap of $${s.stageBudgetUsd}`
          : budget === dayLeft
            ? `what was left of today's cap of $${s.dailyBudgetUsd}`
            : `what was left of the per-story cap of $${s.storyBudgetUsd}`
      throw new Blocked(
        `The ${stage} agent used up the $${budget.toFixed(2)} it was allowed, which was ${cap}. ` +
          `Raise that cap under Limits in the UI, or split the story.`
      )
    }
    if (parsed.is_error || !parsed.structured_output) {
      throw new Blocked(`The ${stage} agent failed (${parsed.subtype || 'error'}): ${String(parsed.result).slice(0, 600)}`)
    }
    writeFileSync(path.join(ctx.runDir, `${stage}.json`), JSON.stringify(parsed.structured_output, null, 2))
    return { output: parsed.structured_output, sessionId: parsed.session_id }
  } finally {
    release()
  }
}

// ---------------------------------------------------------------- prompts

/** What the owner wrote on the issue after opening it: answers to a blocked story's question, say. */
function ownerNotes(issue) {
  const notes = (issue.comments || [])
    .filter((c) => c.author?.login === repo.me && !/^The agent pipeline /.test(c.body || ''))
    .map((c) => c.body.trim())
    .filter(Boolean)
  return notes.length ? `\n\n## Notes the owner added later (they override the text above)\n${notes.join('\n\n---\n\n')}` : ''
}

const storyBlock = (issue) => `# ${issue.number ? `Story #${issue.number}: ` : ''}${issue.title}

${issue.body}${ownerNotes(issue)}`

const repoRules = () =>
  repo.cfg.rules.length ? `\n# Rules for this repository\n${repo.cfg.rules.map((r) => `- ${r}`).join('\n')}\n` : ''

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
${repoRules()}`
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
${repoRules()}`
}

function implementPrompt(issue, plan, note) {
  const commands = repo.cfg.agentCommands.length
    ? `You may run these commands: ${repo.cfg.agentCommands.map((c) => `\`${c}\``).join(', ')}.`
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
  (${repo.cfg.checks.map((c) => c.name).join(', ') || 'none configured'}) and sends you any failures.
- Do not commit, push, or touch files outside this directory.
${repoRules()}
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

Fix these problems, keeping to the same rules as before, and return the same report.`
}

function reviewPrompt(issue, base) {
  return `You are reviewing a change against a user story. You did not write it. Do not change any files.

${storyBlock(issue)}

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
${repoRules()}
verdict is "pass" only if every criterion is met and there are no problems that should
stop a merge.`
}

// ---------------------------------------------------------------- worktree

const slug = (title) =>
  title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40)

function removeWorktree(dir) {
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

async function setup(ctx) {
  for (const step of repo.cfg.setup) {
    const command = resolve(step, ctx)
    log(`${ctx.label} setup: ${command}`)
    const result = await runAsync(command, [], { cwd: ctx.worktree, shell: true, timeoutMs: 20 * 60 * 1000 })
    if (!result.ok) throw new Error(`Setup step \`${command}\` failed:\n${tail(result.out, 30)}`)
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
  copyEnv(ctx)
  await setup(ctx)
}

function commit(ctx, subject, body) {
  git(['add', '-A'], ctx.worktree)
  must('git', ['commit', '-F', '-'], {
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
    const result = await runAsync(resolve(check.run, ctx), [], {
      cwd: ctx.worktree,
      shell: true,
      env: resolve(check.env, ctx) || {},
      timeoutMs: (check.timeoutMinutes || 20) * 60 * 1000
    })
    writeFileSync(path.join(ctx.runDir, `${file}${attempt ? `-run-${attempt + 1}` : ''}.log`), result.out)
    result.flaky = result.ok && attempt > 0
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
    throw new Halt(
      `The base branch \`${ctx.batch.base}\` fails "${check.name}" before any agent has changed anything, so no story ` +
        `could pass. Fix the base branch, then start the runner again. The output is in ${ctx.runDir}.\n\n` +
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
  return { ok: failures.length === 0, report: failures.join('\n\n') }
}

// ---------------------------------------------------------------- one piece of work

/**
 * implement -> verify -> review, with fix rounds, in ctx.worktree. Returns the
 * implementer's report and the passing review; the change is left uncommitted.
 */
async function build(ctx, plan, note, resumeWhy = null) {
  let feedback = ''
  let session
  for (let round = 0; round <= MAX_FIX_ROUNDS; round++) {
    // `resumeWhy` is set when an earlier attempt's unfinished work is already in the worktree.
    const first = resumeWhy === null
      ? ['implement', implementPrompt(ctx.issue, plan, note)]
      : ['resume', resumePrompt(ctx.issue, plan, note, resumeWhy)]
    const [name, prompt] = round === 0 ? first : [`fix-${round}`, fixPrompt(feedback)]
    const result = await agent(ctx, name, prompt, {
      schema: IMPLEMENT_SCHEMA, tools: WRITE_TOOLS, allowed: writeAllowed(), resume: session
    })
    const report = result.output
    session = result.sessionId

    if (!git(['status', '--porcelain'], ctx.worktree)) {
      throw new Blocked(`The implementer changed nothing. It said: ${report.summary}`)
    }

    const checks = await verify(ctx)
    if (!checks.ok) {
      feedback = checks.report
      continue
    }

    const review = (
      await agent(ctx, `review-${round + 1}`, reviewPrompt(ctx.issue, ctx.start), { schema: REVIEW_SCHEMA, ...READ_ONLY })
    ).output
    if (review.verdict === 'pass') return { report, review }
    const unmet = review.criteria.filter((c) => !c.met).map((c) => `- Not met: ${c.criterion}\n  ${c.evidence}`)
    feedback = `## Review failed\n${[...unmet, ...review.problems.map((p) => `- ${p}`)].join('\n')}`
  }
  throw new Blocked(
    `Still failing after ${MAX_FIX_ROUNDS} fix rounds. The work is on branch \`${ctx.branch}\` ` +
      `in \`${ctx.worktree}\`.\n\n${feedback}`
  )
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

/** A story did not make it: back in the queue after a Halt, blocked with a comment otherwise. */
function fail(ctx, error) {
  const number = ctx.issue.number
  const detail = error.message
  let outcome = 'blocked'
  if (error instanceof Halt) {
    // Not the story's fault: put it back in the queue. The runner stops.
    halt ??= error
    outcome = 'halted'
    log(`${ctx.label} halted: ${firstLine(detail)}`)
    try {
      label(number, LABEL.ready)
    } catch (inner) {
      log(`could not update issue #${number}: ${inner.message}`)
    }
  } else {
    log(`${ctx.label} blocked: ${firstLine(detail)}`)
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
  if (!ctx.issue.number || !ctx.plan || !existsSync(ctx.worktree)) return
  try {
    await gitLock(() => {
      if (!git(['status', '--porcelain'], ctx.worktree)) return
      git(['add', '-A'], ctx.worktree)
      must('git', ['commit', '-m', `Unfinished: ${ctx.issue.title} (#${ctx.issue.number})`], { cwd: ctx.worktree })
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
  run('git', ['branch', '-D', wipBranch(ctx)], { cwd: repo.dir })
  rmSync(wipFile(ctx), { force: true })
}

// ---------------------------------------------------------------- one story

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
    const merge = await gitLock(() => run('git', ['merge', '--no-edit', batch.branch], { cwd: ctx.worktree }))
    if (!merge.ok) {
      run('git', ['merge', '--abort'], { cwd: ctx.worktree })
      return `it conflicts with work merged earlier in the batch.\n\n\`\`\`\n${tail(merge.out, 15)}\n\`\`\``
    }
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
  const note = batchNote(story, batch)
  try {
    log(`${ctx.label} ${issue.title}`)
    for (let attempt = 0; ; attempt++) {
      ctx.prefix = attempt ? 'rebuild-' : ''
      if (!inline) await prepareWorktree(ctx, batch.branch)

      // Continue from what an earlier, stopped attempt left, if it still applies.
      const saved = attempt === 0 ? loadWip(ctx) : null
      let plan
      let resumeWhy = null
      if (saved && (await applyWip(ctx))) {
        log(`${ctx.label} continuing from the unfinished work of its last attempt`)
        await setup(ctx) // the unfinished work may have changed the dependencies
        plan = saved.plan
        resumeWhy = saved.why
      } else {
        plan = (await agent(ctx, 'plan', planPrompt(issue, note), { schema: PLAN_SCHEMA, ...READ_ONLY })).output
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

/** One after another, in number order: the fallback when the batch cannot be split safely. */
function chain(stories) {
  stories.forEach((story, i) => {
    story.dependsOn = i ? [stories[i - 1].number] : []
  })
}

/** Takes the planner's split, and makes sure no two stories that edit the same file run at once. */
function applySplit(stories, plan) {
  const inBatch = new Map(stories.map((s) => [s.number, s]))
  for (const story of stories) {
    const entry = (plan.stories || []).find((p) => p.number === story.number) || {}
    story.files = [...new Set((entry.files || []).map(normalPath))]
    story.dependsOn = [...new Set(entry.dependsOn || [])].filter((n) => inBatch.has(n) && n !== story.number)
  }
  const waitsFor = (story, other, seen = new Set()) =>
    story.dependsOn.some((n) => {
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
        later.dependsOn.push(earlier.number)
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

/** Runs the stories, as many at once as `maxAgents` and their dependencies allow. */
function runStories(batch, stories) {
  const waiting = new Map(stories.map((s) => [s.number, s]))
  const running = new Set()
  const merged = new Set()
  const failed = new Set()

  return new Promise((done) => {
    const pump = () => {
      let again = true
      while (again && !halt) {
        again = false
        for (const story of waiting.values()) {
          const lost = story.dependsOn.find((n) => failed.has(n))
          if (lost) {
            waiting.delete(story.number)
            failed.add(story.number)
            story.outcome = fail(story.ctx, new Blocked(`This story builds on #${lost}, which did not finish. Unblock #${lost} and queue both again.`))
            again = true
            continue
          }
          if (running.size >= settings().maxAgents) break
          if (!story.dependsOn.every((n) => merged.has(n))) continue
          waiting.delete(story.number)
          running.add(story.number)
          runStory(story, batch).then((outcome) => {
            story.outcome = outcome
            running.delete(story.number)
            ;(outcome === 'merged' ? merged : failed).add(story.number)
            pump()
          })
        }
      }
      if (running.size > 0) return
      if (waiting.size > 0 && !halt) {
        // Nothing is running and nothing can start: the dependencies go in a circle.
        const next = waiting.values().next().value
        log(`#${next.number} starts without waiting for ${next.dependsOn.map((n) => `#${n}`).join(', ')}: they wait for each other`)
        next.dependsOn = []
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
${left.map((s) => `- #${s.number} ${s.issue.title}: ${s.outcome === 'halted' ? 'back in the queue' : 'blocked, see the issue'}`).join('\n')}`)
  }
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
  if (acceptanceCriteria(issue.body).length === 0) {
    return 'This story has no acceptance criteria checklist (`- [ ] ...`), so there is nothing to verify against.'
  }
  return ''
}

/**
 * Takes a set of stories to one pull request. `feature` is set when they are
 * the sub-stories of a queued feature (see featureBatch).
 * Returns { merged, blocked, halt } where halt is the Halt that stopped it, if any.
 */
async function runBatch(issues, base, feature = null) {
  halt = null
  const batch = {
    stamp: new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19),
    base,
    feature,
    lock: mutex(), // one story at a time is combined with the batch branch
    baseline: {},
    shared: null
  }
  const all = issues.map((issue) => {
    const story = { issue, number: issue.number, dependsOn: [], files: [], outcome: '' }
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
    await prepareWorktree(own, `origin/${base}`)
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
  // Only a batch in which everything passed is merged without a person.
  if (pr && repo.cfg.autoMerge && merged.length === all.length) {
    const said = await autoMerge(pr)
    log(`auto-merge: ${firstLine(said)}`)
    run('gh', ['pr', 'comment', pr, '--body-file', '-'], { cwd: repo.dir, input: said })
  }
  const passed = stories.filter((s) => s.outcome === 'merged').length
  if (feature) finishFeature(feature, all, pr)
  setStatus({ state: 'idle', batch: null, work: [], running: [], note: '', last: { stories: all.map((s) => s.number), pr } })
  return { merged: passed, blocked: all.filter((s) => s.outcome === 'blocked').length, halt }
}

// ---------------------------------------------------------------- runner

function takeLock() {
  mkdirSync(repo.paths.dir, { recursive: true })
  const pid = Number(readJson(repo.paths.lock, 0))
  if (pidAlive(pid)) throw new Error(`Another runner is already working on ${repo.name} (pid ${pid}).`)
  writeFileSync(repo.paths.lock, String(process.pid))
  process.on('exit', () => {
    killChildren()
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
async function waitForUsageLimit() {
  log(`Usage limit reached. Trying again every ${LIMIT_RETRY_MINUTES} minutes; queued stories stay queued.`)
  for (;;) {
    setStatus({ state: 'paused', note: 'Waiting for the Claude usage limit to reset' })
    await sleep(LIMIT_RETRY_MINUTES * 60)
    const probe = await runAsync('claude', ['-p', '--output-format', 'json', '--permission-mode', 'dontAsk', '--max-budget-usd', '1'], {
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
function batchSize() {
  const s = settings()
  return s.useApiKey ? Math.max(1, Math.min(MAX_BATCH, s.maxStoriesPerDay - spentToday().stories)) : MAX_BATCH
}

/**
 * @param {string} dir a path inside the repo
 * @param {{ once?: boolean, issue?: string, dryRun?: boolean }} options
 */
export async function runRepo(dir, { once = false, issue: single, dryRun = false } = {}) {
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
  const base = cfg.baseBranch || gh(repo.dir, ['repo', 'view', '--json', 'defaultBranchRef', '-q', '.defaultBranchRef.name'])
  if (dryRun) {
    const queue = single ? [issueByNumber(single)] : readyIssues()
    console.log(`${repo.name}: ${cfg.found ? `${cfg.checks.length} checks configured` : 'no config file, so no checks'}`)
    if (queue.length === 0) console.log(`No open issues labelled ${LABEL.ready}.`)
    const line = (issue) => `#${issue.number} ${issue.title} (${acceptanceCriteria(issue.body).length} criteria)`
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

  takeLock()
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
  let blockedInARow = 0
  let waitingOn = ''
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
        if (!result.halt.usageLimit || settings().useApiKey || once || !(await waitForUsageLimit())) {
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
    if (once) return
    await sleep(settings().pollSeconds)
  }
}
