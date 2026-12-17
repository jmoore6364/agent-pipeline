// Skills: reusable instructions for agents, in Claude Code's own SKILL.md
// format, so the same skill also works when the owner opens `claude` by hand.
//
//   shared  ~/.agent-pipeline/skills/<name>/SKILL.md, for every repo
//   repo    <repo>/.claude/skills/<name>/SKILL.md, read from the main checkout
//           (like the config), so an agent cannot change a skill it is run with.
//           New repo skills reach the repo as a pull request.
//
// How the pipeline uses a skill (its mode, triggers, outputs, gate) is kept
// apart from the skill, in ~/.agent-pipeline/skill-settings.json, so changing a
// trigger needs no pull request and an agent cannot change it either.

import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseTool } from './box.mjs'
import { HOME, pidAlive, readJson, repoPaths, settings, spawnUnlinked, today, writeJson } from './core.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BIN = path.resolve(HERE, '..', 'bin', 'agent-pipeline.mjs')

export const SHARED_DIR = path.join(HOME, 'skills')
export const DRAFT_DIR = path.join(HOME, 'skill-drafts')
const SETTINGS_FILE = path.join(HOME, 'skill-settings.json')
const LEDGER_FILE = path.join(HOME, 'skill-ledger.json')

export const repoSkillDir = (repoPath) => path.join(repoPath, '.claude', 'skills')

/** Pipeline moments a skill can run at, each as a run of its own. */
export const EVENTS = {
  'after-checks': 'After a story passes its checks, before review (can be a gate)',
  'pr-opened': 'When the pipeline opens a pull request',
  'pr-merged': 'When a pipeline pull request is merged',
  'story-blocked': 'When a story is blocked'
}
/** Stages whose agent is given the skill's instructions, instead of a run of its own. */
export const ADD_ON_STAGES = ['plan', 'implement', 'review']
export const OUTPUTS = ['proposals', 'lessons', 'comment']
export const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/
export const LABEL_PREFIX = 'skill:'

export const DEFAULT_SKILL_SETTINGS = {
  enabled: true,
  mode: 'read', // read: it reports; edit: it changes code, and the change goes through the checks and review to a pull request
  commands: [], // shell commands it may run, like a repo's agentCommands
  tools: [], // programs its box needs, with exact versions (npm:eslint@9.17.0); only used in repos with a `box`
  capUsd: 5, // cap for one run
  model: '', // empty: the pipeline's model
  outputs: [], // besides its report: proposals, lessons, a comment on the issue or pull request it ran on
  everyHours: 0, // run on a schedule while the runner runs; 0: never
  label: false, // run when its `skill:<name>` label is put on an issue or pull request
  events: [],
  addOn: [], // plan, implement, review
  gate: 'off', // after-checks only. off: report; advisory: say what it would block; block: a fail sends the story back
  paths: [], // only stories that touch these files (globs); empty: all
  repos: [] // a shared skill: only these repos; empty: all
}

// ---------------------------------------------------------------- SKILL.md

/** Splits a SKILL.md into its frontmatter fields and its body. */
export function parseSkill(text) {
  const match = String(text).replace(/^﻿/, '').match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
  if (!match) return { fields: {}, body: String(text).trim() }
  const fields = {}
  const lines = match[1].split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const field = lines[i].match(/^([A-Za-z][\w-]*):\s*(.*)$/)
    if (!field) continue
    let value = field[2].trim()
    if (/^[|>][-+]?$/.test(value)) {
      // A block value: the indented lines after it.
      const block = []
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]) || lines[i + 1].trim() === '')) block.push(lines[++i].trim())
      value = block.join(value.startsWith('|') ? '\n' : ' ').trim()
    }
    if (/^"[\s\S]*"$/.test(value)) {
      try {
        value = JSON.parse(value)
      } catch {
        value = value.slice(1, -1)
      }
    } else value = value.replace(/^'([\s\S]*)'$/, (_, inner) => inner.replace(/''/g, "'"))
    fields[field[1]] = value
  }
  return { fields, body: match[2].trim() }
}

const yamlString = (value) => JSON.stringify(String(value).replace(/\s+/g, ' ').trim())

export function formatSkill({ name, description, body, allowedTools }) {
  const lines = ['---', `name: ${name}`, `description: ${yamlString(description)}`]
  if (allowedTools) lines.push(`allowed-tools: ${allowedTools}`)
  lines.push('---', '', String(body || '').trim(), '')
  return lines.join('\n')
}

function readSkillDir(dir, scope, id) {
  const file = path.join(dir, 'SKILL.md')
  if (!existsSync(file)) return null
  const { fields, body } = parseSkill(readFileSync(file, 'utf8'))
  const name = path.basename(dir)
  return { id, scope, name, title: fields.name || name, description: fields.description || '', body, dir, file }
}

function skillDirs(root) {
  try {
    return readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => path.join(root, d.name))
  } catch {
    return []
  }
}

// ---------------------------------------------------------------- the store

const allSettings = () => readJson(SETTINGS_FILE, {})

export function skillSettings(id) {
  if (id.startsWith('draft:')) return { ...DEFAULT_SKILL_SETTINGS, ...(readDraft(id.slice(6))?.settings || {}) }
  return { ...DEFAULT_SKILL_SETTINGS, ...(allSettings()[id] || {}) }
}

const list = (value) =>
  (Array.isArray(value) ? value : String(value || '').split(/[\n,]/))
    .map((v) => String(v).trim())
    .filter(Boolean)

/** Checks and tidies settings from the UI. */
export function cleanSettings(patch, base = DEFAULT_SKILL_SETTINGS) {
  const next = { ...DEFAULT_SKILL_SETTINGS, ...base }
  if (patch.enabled !== undefined) next.enabled = Boolean(patch.enabled)
  if (patch.mode !== undefined) {
    if (!['read', 'edit'].includes(patch.mode)) throw new Error('mode is read or edit.')
    next.mode = patch.mode
  }
  for (const key of ['capUsd', 'everyHours']) {
    if (patch[key] === undefined) continue
    const value = Number(patch[key])
    if (!Number.isFinite(value) || value < 0) throw new Error(`${key} must be a number, 0 or more.`)
    next[key] = value
  }
  if (patch.model !== undefined) next.model = String(patch.model).trim()
  if (patch.label !== undefined) next.label = Boolean(patch.label)
  if (patch.commands !== undefined) next.commands = list(patch.commands)
  if (patch.tools !== undefined) {
    next.tools = list(patch.tools)
    next.tools.forEach(parseTool)
  }
  if (patch.paths !== undefined) next.paths = list(patch.paths)
  if (patch.repos !== undefined) next.repos = list(patch.repos)
  if (patch.outputs !== undefined) next.outputs = list(patch.outputs).filter((o) => OUTPUTS.includes(o))
  if (patch.events !== undefined) next.events = list(patch.events).filter((e) => e in EVENTS)
  if (patch.addOn !== undefined) next.addOn = list(patch.addOn).filter((s) => ADD_ON_STAGES.includes(s))
  if (patch.gate !== undefined) {
    if (!['off', 'advisory', 'block'].includes(patch.gate)) throw new Error('gate is off, advisory or block.')
    next.gate = patch.gate
  }
  if (next.gate !== 'off' && !next.events.includes('after-checks')) next.events.push('after-checks')
  if (next.mode === 'edit' && next.gate !== 'off') throw new Error('A gate only reads. Set the mode to read.')
  return next
}

export function saveSkillSettings(id, patch) {
  const all = allSettings()
  const next = cleanSettings(patch, all[id])
  all[id] = next
  writeJson(SETTINGS_FILE, all)
  return next
}

/**
 * Every skill: shared ones, and each registered repo's. Each carries its
 * settings and, for a repo skill that is waiting in a pull request, `pendingPr`.
 */
export function listSkills(repoList) {
  const all = allSettings()
  const out = []
  for (const dir of skillDirs(SHARED_DIR)) {
    const skill = readSkillDir(dir, 'shared', `shared:${path.basename(dir)}`)
    if (skill) out.push(skill)
  }
  for (const repo of repoList) {
    for (const dir of skillDirs(repoSkillDir(repo.path))) {
      const skill = readSkillDir(dir, repo.name, `${repo.name}:${path.basename(dir)}`)
      if (skill) out.push(skill)
    }
  }
  for (const skill of out) skill.settings = { ...DEFAULT_SKILL_SETTINGS, ...(all[skill.id] || {}) }
  // Repo skills opened as a pull request and not in the main checkout yet.
  const pending = Object.entries(all)
    .filter(([id, s]) => s.pendingPr && !out.some((k) => k.id === id))
    .map(([id, s]) => ({ id, scope: id.slice(0, id.lastIndexOf(':')), name: id.slice(id.lastIndexOf(':') + 1), pendingPr: s.pendingPr, description: s.pendingDescription || '', settings: { ...DEFAULT_SKILL_SETTINGS, ...s } }))
  return [...out, ...pending]
}

export function getSkill(id, repoList) {
  if (id.startsWith('draft:')) {
    const draft = readDraft(id.slice(6))
    if (!draft?.draft) throw new Error('That draft no longer exists.')
    const dir = path.join(DRAFT_DIR, draft.id, draft.draft.name)
    writeDraftSkill(draft)
    return { ...readSkillDir(dir, draft.repo, id), settings: skillSettings(id) }
  }
  const skill = listSkills(repoList).find((s) => s.id === id && s.dir)
  if (!skill) throw new Error(`There is no skill ${id}.`)
  return skill
}

/** Whether a skill may run on a repo. */
export const appliesTo = (skill, repoName) =>
  skill.scope === 'shared' ? !skill.settings.repos.length || skill.settings.repos.includes(repoName) : skill.scope === repoName

export function saveSharedSkill({ name, description, body }) {
  if (!NAME.test(name || '')) throw new Error('A skill name is lower case letters, digits and dashes.')
  if (!String(description || '').trim()) throw new Error('Give the skill a description: it says when to use it.')
  if (!String(body || '').trim()) throw new Error('The skill has no instructions.')
  const dir = path.join(SHARED_DIR, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'SKILL.md'), formatSkill({ name, description, body }))
  return `shared:${name}`
}

export function deleteSharedSkill(id) {
  if (!id.startsWith('shared:')) throw new Error('Only a shared skill can be deleted here. Remove a repo skill in the repo.')
  const name = id.slice(7)
  if (!NAME.test(name)) throw new Error('Unknown skill.')
  rmSync(path.join(SHARED_DIR, name), { recursive: true, force: true })
  const all = allSettings()
  delete all[id]
  writeJson(SETTINGS_FILE, all)
}

/** Settings for a repo skill that only exists in a pull request so far. */
export function markPending(id, pr, description, settingsPatch) {
  const all = allSettings()
  all[id] = { ...cleanSettings(settingsPatch || {}, all[id]), pendingPr: pr, pendingDescription: description }
  writeJson(SETTINGS_FILE, all)
}

/** Forgets the pull request once the skill is in the main checkout. */
export function clearPending(id) {
  const all = allSettings()
  if (!all[id]?.pendingPr) return
  delete all[id].pendingPr
  delete all[id].pendingDescription
  writeJson(SETTINGS_FILE, all)
}

// ---------------------------------------------------------------- matching files

export function globRegex(glob) {
  let out = ''
  const g = String(glob).replace(/\\/g, '/').replace(/^\.\//, '')
  for (let i = 0; i < g.length; i++) {
    const c = g[i]
    if (c === '*' && g[i + 1] === '*') {
      out += '.*'
      i++
      if (g[i + 1] === '/') i++
    } else if (c === '*') out += '[^/]*'
    else if (c === '?') out += '[^/]'
    else out += c.replace(/[.+^${}()|[\]]/g, '\\$&')
  }
  // A plain folder matches everything under it.
  return new RegExp(`^${out}${/[*?]/.test(g) ? '' : '(/.*)?'}$`, 'i')
}

/** True when no paths are set, the files are not known yet, or one of the files matches. */
export function touches(paths, files) {
  if (!paths?.length || !files) return true
  const res = paths.map(globRegex)
  return files.some((f) => res.some((re) => re.test(String(f).replace(/\\/g, '/').replace(/^\.\//, ''))))
}

// ---------------------------------------------------------------- what an agent is told

export function skillText(skill) {
  return `## Skill: ${skill.title || skill.name}
${skill.description}

${skill.body}

(The skill's own folder is ${skill.dir}. Read files there if the instructions mention them.)`
}

/** The add-on skills for a stage, for the stage's prompt. */
export function addOns(repo, stage, files) {
  const skills = listSkills([{ name: repo.name, path: repo.dir }]).filter(
    (s) => s.dir && s.settings.enabled && s.settings.addOn.includes(stage) && appliesTo(s, repo.name) && touches(s.settings.paths, files)
  )
  return skills
}

export function addOnBlock(repo, stage, files) {
  const skills = addOns(repo, stage, files)
  if (!skills.length) return ''
  return `\n# Skills to apply in this stage\nThe owner asked for these to be followed here, as part of this stage's work.\n\n${skills.map(skillText).join('\n\n')}\n`
}

// ---------------------------------------------------------------- runs

export const runsDir = (repoName) => path.join(repoPaths(repoName).dir, 'skills')

export function newRun(repoName, skill, trigger, input) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const id = `${stamp}-${randomBytes(3).toString('hex')}`
  const dir = path.join(runsDir(repoName), id)
  const record = {
    id,
    skill: skill.id,
    name: skill.name,
    trigger,
    input: input || {},
    mode: skill.settings.mode,
    status: 'running',
    pid: process.pid,
    startedAt: new Date().toISOString(),
    costUsd: 0,
    stage: 'starting'
  }
  writeJson(path.join(dir, 'run.json'), record)
  return { dir, record }
}

export function updateRun(dir, patch) {
  const file = path.join(dir, 'run.json')
  const next = { ...readJson(file, {}), ...patch }
  writeJson(file, next)
  return next
}

/** The latest runs of a repo's skills, newest first. A run whose process died is shown as stopped. */
export function listRuns(repoName, limit = 40) {
  const root = runsDir(repoName)
  let ids = []
  try {
    ids = readdirSync(root).filter((d) => /^\d{4}-/.test(d)).sort().reverse().slice(0, limit)
  } catch {
    return []
  }
  return ids
    .map((id) => {
      const r = readJson(path.join(root, id, 'run.json'), null)
      if (!r) return null
      if (r.status === 'running' && !pidAlive(Number(r.pid))) r.status = 'stopped'
      return r
    })
    .filter(Boolean)
}

export function runDirFor(repoName, runId) {
  if (!/^[\w-]+$/.test(runId)) throw new Error('Bad run reference.')
  return path.join(runsDir(repoName), runId)
}

// ---------------------------------------------------------------- spending

export const skillSpentToday = () => readJson(LEDGER_FILE, {})[today()] || 0

export function recordSkill(costUsd) {
  const all = readJson(LEDGER_FILE, {})
  all[today()] = Number(((all[today()] || 0) + costUsd).toFixed(4))
  writeJson(LEDGER_FILE, all)
}

/** Why a triggered run may not start now, or ''. Runs the owner starts are not held by the daily cap. */
export function triggeredStop() {
  const cap = Number(settings().skillDailyUsd) || 0
  const spent = skillSpentToday()
  return cap && spent >= cap ? `Triggered skills have used $${spent.toFixed(2)} of their $${cap} a day.` : ''
}

// ---------------------------------------------------------------- starting a run

/**
 * Starts a skill run in a process of its own, so it goes on whatever the runner
 * or the UI is doing. Returns '' or why it did not start.
 */
export function spawnSkill(repo, skillId, trigger, input = {}) {
  if (trigger !== 'manual') {
    const stop = triggeredStop()
    if (stop) return stop
  }
  // Unlinked, so the run goes on if the UI server or the runner that started it stops.
  spawnUnlinked(
    process.execPath,
    [BIN, 'skill', '--repo', repo.path, '--id', skillId, '--trigger', trigger, '--input', Buffer.from(JSON.stringify(input)).toString('base64')],
    { cwd: repo.path }
  ).catch((error) => console.error(`The skill ${skillId} did not start: ${error.message}`))
  return ''
}

/** Starts every enabled skill that listens for this event on this repo. Returns the names started. */
export function fireEvent(repo, event, input) {
  const started = []
  for (const skill of listSkills([{ name: repo.name, path: repo.dir || repo.path }])) {
    if (!skill.dir || !skill.settings.enabled || !skill.settings.events.includes(event) || !appliesTo(skill, repo.name)) continue
    if (event === 'after-checks') continue // run inside the story, not on their own
    if (!spawnSkill({ path: repo.dir || repo.path }, skill.id, event, input)) started.push(skill.name)
  }
  return started
}

// ---------------------------------------------------------------- drafts (the builder)

const draftFile = (id) => path.join(DRAFT_DIR, `${id}.json`)

/** A draft saved before a setting existed has no value for it, and the settings form reads every one. */
const loadDraft = (file) => {
  const draft = readJson(file, null)
  return draft?.settings ? { ...draft, settings: { ...DEFAULT_SKILL_SETTINGS, ...draft.settings } } : draft
}

export function readDraft(id) {
  if (!/^[a-f0-9]{8,}$/.test(id)) return null
  return loadDraft(draftFile(id))
}

export function listDrafts() {
  try {
    return readdirSync(DRAFT_DIR)
      .filter((f) => f.endsWith('.json'))
      .map((f) => loadDraft(path.join(DRAFT_DIR, f)))
      .filter(Boolean)
      .map((d) =>
        d.status === 'drafting' && d.pid && !pidAlive(Number(d.pid))
          ? { ...d, status: d.draft ? 'ready' : 'failed', error: d.draft ? 'The builder stopped before it finished the change.' : 'The builder stopped.' }
          : d
      )
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
  } catch {
    return []
  }
}

export function newDraft(fields) {
  const id = randomBytes(6).toString('hex')
  const draft = { id, status: 'drafting', createdAt: new Date().toISOString(), ...fields }
  writeJson(draftFile(id), draft)
  return draft
}

export function updateDraft(id, patch) {
  const next = { ...readDraft(id), ...patch }
  writeJson(draftFile(id), next)
  return next
}

export function deleteDraft(id) {
  if (!readDraft(id)) return
  rmSync(draftFile(id), { force: true })
  rmSync(path.join(DRAFT_DIR, id), { recursive: true, force: true })
}

/** Writes a draft out as a SKILL.md, so "Try it" runs exactly what would be saved. */
export function writeDraftSkill(draft) {
  const d = draft.draft
  if (!NAME.test(d?.name || '')) throw new Error('A skill name is lower case letters, digits and dashes.')
  const dir = path.join(DRAFT_DIR, draft.id, d.name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'SKILL.md'), formatSkill(d))
  return dir
}

// ---------------------------------------------------------------- the builder agent

const DRAFT_SCHEMA = {
  type: 'object',
  required: ['name', 'description', 'instructions', 'mode'],
  properties: {
    name: { type: 'string', description: 'lower-case-with-dashes' },
    description: { type: 'string', description: 'One or two sentences: what it does and when to use it' },
    instructions: { type: 'string', description: 'The SKILL.md body, in Markdown' },
    mode: { type: 'string', enum: ['read', 'edit'] },
    commands: { type: 'array', items: { type: 'string' } },
    outputs: { type: 'array', items: { type: 'string', enum: OUTPUTS } },
    events: { type: 'array', items: { type: 'string', enum: Object.keys(EVENTS) } },
    addOn: { type: 'array', items: { type: 'string', enum: ADD_ON_STAGES } },
    gate: { type: 'string', enum: ['off', 'advisory', 'block'] },
    paths: { type: 'array', items: { type: 'string' } },
    everyHours: { type: 'number' },
    notes: { type: 'string', description: 'Anything the owner should know about this draft' }
  }
}

/** What the builder is told about how skills run, for a new draft and for a change. */
const SETTINGS_GUIDE = `# How the pipeline runs skills
- mode "read": the agent reads the code and returns a report: a summary, findings, a
  verdict (pass/fail/none), optionally a comment, proposals for new stories, lessons.
- mode "edit": the agent changes code in a worktree; the change goes through the repo's
  checks and a review agent, then becomes a pull request.
- commands: shell commands it may run (e.g. "npm test*"); everything else is denied.
  It cannot install anything: say in the instructions if it needs a program the repo lacks.
- events: after-checks (inside a story, after its checks pass, before review; with gate
  "block" a fail sends the story back to be fixed, "advisory" only says what it would
  block), pr-opened, pr-merged, story-blocked.
- addOn: plan, implement, review: instead of a run of its own, its instructions are
  added to that stage's agent.
- paths: globs; it only runs for stories that touch those files.
- everyHours: run on a schedule; 0 for never.
- outputs: proposals, lessons, comment (on the issue or pull request it ran on).`

/** What a past run left on disk, as text for the builder: plans, reviews, fix rounds. */
function runMaterial(runDir) {
  let text = ''
  for (const file of readdirSync(runDir).sort()) {
    if (file.endsWith('.raw.json') || !/\.(json|md)$/.test(file) || /^(implement|resume)\.prompt\.md$/.test(file)) continue
    if (file.endsWith('.prompt.md') && !file.startsWith('fix-')) continue
    text += `\n### ${file}\n${readFileSync(path.join(runDir, file), 'utf8').slice(0, 8000)}\n`
    if (text.length > 40_000) break
  }
  return text
}

/** The builder's prompt for changing a draft that exists: the draft as it stands, and what to change. */
function revisePrompt(draft) {
  return `You are changing a skill for coding agents that work on this repository. A skill is a
SKILL.md: a name, a one-line description of what it does and when to use it, and
instructions in Markdown that another agent follows. You can read the repository; do
not change anything.

# The skill as it stands
${formatSkill(draft.draft)}

# Its settings
${JSON.stringify(draft.settings || {}, null, 2)}
${draft.request ? `\n# What it was first asked for\n${draft.request}\n` : ''}
# What the owner wants changed
${draft.revise}

# Write
- Make the change asked for, and keep everything else as it is: the name, the wording
  of untouched steps, and the settings, unless the change is about them.
- Read the code where the change needs it, so new instructions name real files, helpers
  and commands.
- Return the whole skill, not only the changed part. In notes, say in a sentence or two
  what you changed.

${SETTINGS_GUIDE}`
}

function draftPrompt(draft) {
  if (draft.revise) return revisePrompt(draft)
  const source = draft.fromRun ? runMaterial(draft.fromRun.dir) : ''
  const existing = draft.existing ? `\n# The skill to improve\n${formatSkill(draft.existing)}\n` : ''
  return `You are writing a skill for coding agents that work on this repository. A skill is a
SKILL.md: a name, a one-line description of what it does and when to use it, and
instructions in Markdown that another agent follows. You can read the repository; do
not change anything.

# What the owner asked for
${draft.request || '(see the run below)'}
${existing}${source ? `\n# A past run to learn from\nTurn what this run shows (how the work was done, what went wrong and how it was fixed) into a skill that gets it right first time.\n${source}\n` : ''}
${SETTINGS_GUIDE}

# Write
- Instructions that are specific to this repository: real file paths, real helpers,
  real commands, the conventions you can see in the code. Read the code first.
- Steps the agent can follow and check, and what counts as pass and fail.
- Suggest the triggers that fit the request. Keep a gate off unless the owner asked for
  one to block work.`
}

/** Runs the builder for a draft. Called in a process of its own (`agent-pipeline skill-draft`). */
export async function buildDraft(id, { runAsync, agentEnv, takeSlot, loadRepoConfig, repoList }) {
  let draft = readDraft(id)
  if (!draft) throw new Error('No such draft.')
  updateDraft(id, { pid: process.pid, status: 'drafting' })
  const repo = repoList.find((r) => r.name === draft.repo)
  if (!repo) throw new Error('Unknown repo.')
  try {
    let release = null
    while (!(release = takeSlot())) await new Promise((r) => setTimeout(r, 2000))
    try {
      const cfg = await loadRepoConfig(repo.path)
      const s = settings()
      const cliArgs = [
        '-p', '--output-format', 'json', '--json-schema', JSON.stringify(DRAFT_SCHEMA),
        '--permission-mode', 'dontAsk', '--tools', 'Read,Glob,Grep,Bash',
        '--allowedTools', 'Read,Glob,Grep,Bash(git log *),Bash(git show *),Bash(git diff *)',
        '--max-budget-usd', String(Math.min(Number(s.stageBudgetUsd) || 5, 5))
      ]
      const model = cfg.models?.plan || s.planModel || cfg.model || s.model
      if (model) cliArgs.push('--model', model)
      if (draft.fromRun) cliArgs.push('--add-dir', draft.fromRun.dir)
      const result = await runAsync('claude', cliArgs, { cwd: repo.path, input: draftPrompt(draft), baseEnv: agentEnv(), timeoutMs: 30 * 60 * 1000 })
      let parsed
      try {
        parsed = JSON.parse(result.stdout)
      } catch {
        throw new Error(`The builder returned nothing: ${result.out.trim().split('\n').slice(-3).join(' ')}`)
      }
      const costUsd = parsed.total_cost_usd || 0
      recordSkill(costUsd)
      if (parsed.is_error || !parsed.structured_output) throw new Error(`The builder failed: ${String(parsed.result || parsed.subtype).slice(0, 300)}`)
      const o = parsed.structured_output
      const base = draft.revise ? draft.settings || DEFAULT_SKILL_SETTINGS : DEFAULT_SKILL_SETTINGS
      const name = String(o.name || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'new-skill'
      let suggested
      try {
        // A change starts from the draft's settings, so what the builder is not asked about (repos, model, cap) stays.
        suggested = cleanSettings({ mode: o.mode, commands: o.commands || [], outputs: o.outputs || [], events: o.events || [], addOn: o.addOn || [], gate: o.mode === 'edit' ? 'off' : o.gate || 'off', paths: o.paths || [], everyHours: o.everyHours || 0 }, base)
      } catch {
        suggested = draft.revise ? base : cleanSettings({ mode: o.mode === 'edit' ? 'edit' : 'read' })
      }
      draft = updateDraft(id, {
        status: 'ready',
        pid: null,
        error: null,
        revise: null,
        // A change keeps the draft's earlier work in what it cost.
        costUsd: (draft.revise ? Number(draft.costUsd) || 0 : 0) + costUsd,
        notes: o.notes || '',
        draft: { name, description: o.description, body: o.instructions },
        settings: suggested
      })
    } finally {
      release()
    }
  } catch (error) {
    // A change that fails leaves the draft as it was, to change by hand or ask again.
    if (draft.draft) updateDraft(id, { status: 'ready', pid: null, revise: null, error: `The change did not work: ${error.message}` })
    else updateDraft(id, { status: 'failed', pid: null, error: error.message })
  }
}

export function spawnDraft(id) {
  spawnUnlinked(process.execPath, [BIN, 'skill-draft', '--id', id]).catch((error) => console.error(`The skill draft did not start: ${error.message}`))
}
