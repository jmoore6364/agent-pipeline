// Local web UI: queue stories, start and stop runners, watch runs, set caps.
//
// It listens on 127.0.0.1 only. Because its buttons spend usage and edit
// GitHub issues, every API call must carry a token that only the served page
// knows, and the Host header must be this server. That stops another website
// open in the same browser from driving it.

import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { MODES, isRunning, removeWorktree, sendMessage, stopMessage } from './chat.mjs'
import {
  appsOf, cleanup, cleanupPlan, deletePreview, launchPreview, listPreviews, previewId, previewLog, readPreview, stopPreview,
  sweepPreviews, touchPreview
} from './apps.mjs'
import { deleteSession, getSession, listMessages, listSessions } from './db.mjs'
import { deleteMemory, memories, proposalBody, proposals, saveMemory, updateProposal } from './knowledge.mjs'
import {
  ADD_ON_STAGES, DEFAULT_SKILL_SETTINGS, EVENTS, LABEL_PREFIX, NAME, OUTPUTS, appliesTo, clearPending, cleanSettings, deleteDraft,
  deleteSharedSkill, fireEvent, formatSkill, getSkill, listDrafts, listRuns, listSkills, markPending, newDraft, readDraft, repoSkillDir,
  runDirFor, saveSharedSkill, saveSkillSettings, skillSpentToday, spawnDraft, spawnSkill, updateDraft, writeDraftSkill
} from './skills.mjs'
import {
  CONFIG_NAME, HOME, LABEL, PIPELINE_BRANCH, acceptanceCriteria, addRepo, ensureLabels, ghAsync, isWindows, killTree,
  loadRepoConfig, mergePr, pidAlive, readJson, removeRepo, repoPaths, repos, run, runnerPid, saveSettings, setLabel, settings, spentToday, subIssueCounts,
  starterConfig, subIssueCountsArgs, swapLabel, tail, taskListRefs, writeJson
} from './core.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BIN = path.resolve(HERE, '..', 'bin', 'agent-pipeline.mjs')
const TOKEN = randomBytes(24).toString('hex')
// The command center, built by `npm run build` in web/. Without a build the classic page is served.
const DIST = path.resolve(HERE, '..', 'web', 'dist')
const TYPES = { '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.woff': 'font/woff', '.png': 'image/png', '.json': 'application/json' }

// ---------------------------------------------------------------- live events

// Open event streams. Each gets the state when it changes, and chat output as it is written.
const streams = new Set()
let lastState = ''

function broadcast(event, data) {
  const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
  for (const res of streams) res.write(frame)
}

function pushState() {
  if (!streams.size) return
  const next = JSON.stringify(state())
  if (next === lastState) return
  lastState = next
  for (const res of streams) res.write(`event: state\ndata: ${next}\n\n`)
}

// ---------------------------------------------------------------- GitHub data

// repo name -> { at, issues, error, loading, edits }
// The page asks for the state every few seconds, so it is always answered from
// this cache; GitHub is read in the background when the cache is 20 seconds old.
const issueCache = new Map()
const labelsReady = new Set()
let me

function issuesFor(repo) {
  let entry = issueCache.get(repo.name)
  if (!entry) issueCache.set(repo.name, (entry = { at: 0, issues: [], prs: [], error: '', loading: false, edits: 0 }))
  if (!entry.loading && Date.now() - entry.at > 20_000) {
    entry.loading = true
    loadIssues(repo, entry)
  }
  return entry
}

async function loadIssues(repo, entry) {
  const edits = entry.edits
  let issues
  let prs
  let error = ''
  try {
    me ??= await ghAsync(repo.path, ['api', 'user', '-q', '.login'])
    const [list, subs, pulls] = await Promise.all([
      ghAsync(repo.path, ['issue', 'list', '--state', 'open', '--limit', '200', '--json', 'number,title,labels,author,body,url']),
      // Sub-issue links are extra: without them a feature can still list its sub-stories as a task list.
      ghAsync(repo.path, subIssueCountsArgs(repo.name)).then(subIssueCounts, () => new Map()),
      ghAsync(repo.path, ['pr', 'list', '--state', 'open', '--limit', '100', '--json', 'number,title,url,headRefName,isDraft'])
    ])
    // Only the pipeline's own pull requests get a Merge button.
    prs = JSON.parse(pulls)
      .filter((pr) => PIPELINE_BRANCH.test(pr.headRefName) && !pr.isDraft)
      .map((pr) => ({ number: pr.number, title: pr.title, url: pr.url }))
    issues = JSON.parse(list)
      .map((issue) => {
        const labels = issue.labels.map((l) => l.name)
        const agentLabel = Object.values(LABEL).find((l) => labels.includes(l))
        return {
          number: issue.number,
          title: issue.title,
          url: issue.url,
          state: agentLabel ? agentLabel.slice('agent:'.length) : '',
          labels: labels.filter((l) => !l.startsWith('agent:')),
          criteria: acceptanceCriteria(issue.body).length,
          subStories: Math.max(subs.get(issue.number) || 0, taskListRefs(issue.body, repo.name).length),
          mine: issue.author?.login === me
        }
      })
      .sort((a, b) => a.number - b.number)
  } catch (failure) {
    error = failure.message.split('\n').slice(0, 3).join(' ')
  }
  entry.loading = false
  if (entry.edits !== edits) {
    // A label was changed from the page while this was being read, so the answer may be out of date.
    entry.at = 0
    return
  }
  if (issues) entry.issues = issues
  if (prs) entry.prs = prs
  entry.error = error
  entry.at = Date.now()
}

// ---------------------------------------------------------------- run records

const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}$/

function runsFor(repo) {
  const { dir } = repoPaths(repo.name)
  const runs = []
  if (!existsSync(dir)) return runs
  for (const issue of readdirSync(dir)) {
    if (!/^\d+$/.test(issue)) continue
    for (const stamp of readdirSync(path.join(dir, issue))) {
      const summary = readJson(path.join(dir, issue, stamp, 'summary.json'), null)
      if (summary) runs.push({ ...summary, stamp, detail: String(summary.detail || '').slice(0, 2000) })
    }
  }
  return runs.sort((a, b) => b.stamp.localeCompare(a.stamp)).slice(0, 50)
}

function runDir(repo, issue, stamp) {
  if (!/^\d+$/.test(issue) || !STAMP.test(stamp)) throw new Error('Bad run reference.')
  return path.join(repoPaths(repo.name).dir, issue, stamp)
}

// ---------------------------------------------------------------- actions

function findRepo(name) {
  const repo = repos().find((r) => r.name === name)
  if (!repo) throw new Error(`Unknown repo ${name}.`)
  return repo
}

function startRunner(repo) {
  if (runnerPid(repo.name)) throw new Error('A runner is already working on this repo.')
  const child = spawn(process.execPath, [BIN, 'run', '--repo', repo.path], {
    cwd: repo.path,
    detached: true,
    stdio: 'ignore',
    windowsHide: true
  })
  child.unref()
}

function stopRunner(repo) {
  const pid = runnerPid(repo.name)
  if (!pid) return
  const paths = repoPaths(repo.name)
  const status = readJson(paths.status, {})
  killTree(pid)
  rmSync(paths.lock, { force: true })
  // A killed runner cannot tidy up, so put its stories back in the queue here.
  for (const number of status.running || []) {
    try {
      setLabel(repo.path, number, LABEL.ready)
    } catch {
      // the label can be fixed by hand; stopping matters more
    }
  }
  writeJson(paths.status, { ...status, state: 'stopped', pid: null, batch: null, work: [], running: [], note: '', updatedAt: new Date().toISOString() })
  forget(repo)
}

const forget = (repo) => {
  const entry = issueCache.get(repo.name)
  if (entry) {
    entry.at = 0
    entry.edits++
  }
}

async function queueIssue(repo, number, queued) {
  if (!Number.isInteger(number)) throw new Error('Bad issue number.')
  const next = queued ? LABEL.ready : null
  const entry = issueCache.get(repo.name)
  const known = entry?.issues.find((issue) => issue.number === number)
  if (entry) entry.edits++
  try {
    // One call when the issue's current label is known, which it is for anything the page shows.
    if (!known) throw new Error('not in the cache')
    await swapLabel(repo.path, number, known.state && `agent:${known.state}`, next)
    known.state = queued ? 'ready' : ''
  } catch {
    // The labels may not exist in this repo yet, or the cache was out of date: do it the thorough way.
    if (!labelsReady.has(repo.name)) {
      ensureLabels(repo.path)
      labelsReady.add(repo.name)
    }
    setLabel(repo.path, number, next)
    forget(repo)
  }
}

/**
 * Approve: the proposal becomes a GitHub issue in the owner's name, written so
 * the pipeline can run it, and is queued too when asked.
 */
async function approveProposal(repo, id, queue) {
  const proposal = proposals(repo.name).find((p) => p.id === id)
  if (!proposal) throw new Error('That proposal is gone.')
  if (proposal.status !== 'open') throw new Error(`That proposal was already ${proposal.status}.`)
  if (!proposal.criteria.length) throw new Error('That proposal has no acceptance criteria, so the pipeline could not run it.')
  if (queue && !labelsReady.has(repo.name)) {
    ensureLabels(repo.path)
    labelsReady.add(repo.name)
  }
  const create = (labels) =>
    ghAsync(repo.path, ['issue', 'create', '--title', proposal.title, '--body-file', '-', ...labels.flatMap((l) => ['--label', l])], {
      input: proposalBody(proposal)
    })
  const labels = queue ? [LABEL.ready] : []
  let url
  try {
    url = await create(['story', ...labels])
  } catch {
    url = await create(labels) // the repo has no "story" label
  }
  const number = Number(url.match(/\/issues\/(\d+)/)?.[1]) || null
  forget(repo)
  return updateProposal(repo.name, id, { status: 'approved', issue: number, url, queued: Boolean(queue) })
}

/** Searches past runs (plans, reviews, summaries) for some text. */
function searchRuns(repo, query) {
  const q = String(query || '').trim().toLowerCase()
  if (q.length < 3) return []
  const { dir } = repoPaths(repo.name)
  const hits = []
  if (!existsSync(dir)) return hits
  const issues = readdirSync(dir).filter((d) => /^\d+$/.test(d))
  for (const issue of issues) {
    for (const stamp of readdirSync(path.join(dir, issue)).sort().reverse()) {
      const runPath = path.join(dir, issue, stamp)
      let files
      try {
        files = readdirSync(runPath).filter((f) => /\.json$/.test(f) && !/raw\.json$/.test(f))
      } catch {
        continue
      }
      for (const file of files) {
        let text
        try {
          text = readFileSync(path.join(runPath, file), 'utf8')
        } catch {
          continue
        }
        const at = text.toLowerCase().indexOf(q)
        if (at < 0) continue
        const snippet = text
          .slice(Math.max(0, at - 160), at + q.length + 200)
          .replace(/\\n/g, ' ')
          .replace(/\s+/g, ' ')
          .replace(/^[^ ]* /, '')
        hits.push({ issue: Number(issue), stamp, file, snippet })
        if (hits.length >= 30) return hits
      }
    }
  }
  return hits
}

/** The Merge button: merges one of the pipeline's open pull requests with the repo's merge method. */
async function mergePull(repo, number) {
  const entry = issueCache.get(repo.name)
  if (!entry?.prs.some((pr) => pr.number === number)) throw new Error('That is not an open pull request from the pipeline.')
  const cfg = await loadRepoConfig(repo.path)
  const how = await mergePr(repo.path, number, cfg.mergeMethod || 'squash')
  if (how === 'merged') {
    entry.prs = entry.prs.filter((pr) => pr.number !== number)
    fireEvent(repo, 'pr-merged', { pr: number })
    // Its preview has nothing left to show.
    if (readPreview(previewId(repo.name, number))) deletePreview(previewId(repo.name, number), 'pull request merged').catch(() => {})
  }
  forget(repo)
  return { how }
}

// ---------------------------------------------------------------- previews

// repo name -> { at, apps: [{ name, kind, phone }], error }. The config is
// imported, so it is read in the background and the state answers from here.
const appsCache = new Map()

function appsFor(repo) {
  let entry = appsCache.get(repo.name)
  if (!entry) appsCache.set(repo.name, (entry = { at: 0, apps: [], error: '', loading: false }))
  if (!entry.loading && Date.now() - entry.at > 15_000) {
    entry.loading = true
    loadRepoConfig(repo.path)
      .then((cfg) => {
        entry.apps = appsOf(cfg).map((a) => ({ name: a.name, kind: a.kind, phone: a.phone }))
        entry.error = ''
      })
      .catch((error) => {
        entry.error = error.message.split('\n')[0]
      })
      .finally(() => {
        entry.loading = false
        entry.at = Date.now()
      })
  }
  return entry.apps
}

async function previewAction(body) {
  const id = body.id ? String(body.id) : null
  switch (body.action) {
    case 'launch': {
      const repo = findRepo(body.repo)
      const pr = body.pr ? Number(body.pr) : null
      if (pr && !issuesFor(repo).prs.some((p) => p.number === pr)) throw new Error('Previews run open pull requests from the pipeline.')
      return launchPreview(BIN, repo, pr)
    }
    case 'stop':
      return stopPreview(id)
    case 'delete':
      return deletePreview(id)
    case 'open':
      touchPreview(id)
      return {}
    case 'cleanup-plan':
      return cleanupPlan()
    case 'cleanup':
      return cleanup()
    default:
      throw new Error('Unknown preview action.')
  }
}

// ---------------------------------------------------------------- skills

/**
 * A repo skill reaches the repo as a pull request: a branch from the base with
 * the SKILL.md on it. Nothing in the owner's checkout is touched.
 */
async function proposeRepoSkill(repo, skill) {
  if (!NAME.test(skill.name || '')) throw new Error('A skill name is lower case letters, digits and dashes.')
  if (!String(skill.description || '').trim() || !String(skill.body || '').trim()) throw new Error('A skill needs a description and instructions.')
  const cfg = await loadRepoConfig(repo.path)
  const base = cfg.baseBranch || (await ghAsync(repo.path, ['repo', 'view', '--json', 'defaultBranchRef', '-q', '.defaultBranchRef.name']))
  const root = path.resolve(repo.path, cfg.worktreeRoot || `../${path.basename(repo.path)}-agents`)
  const dir = path.join(root, `skill-pr-${skill.name}`)
  const branch = `skills/${skill.name}`
  const git = (args, cwd = repo.path) => {
    const result = run('git', args, { cwd })
    if (!result.ok) throw new Error(`git ${args.join(' ')} failed: ${tail(result.out, 6)}`)
    return result.stdout.trim()
  }
  git(['fetch', 'origin', base])
  run('git', ['worktree', 'remove', '--force', dir], { cwd: repo.path })
  git(['worktree', 'add', '-B', branch, dir, `origin/${base}`])
  try {
    const target = path.join(dir, '.claude', 'skills', skill.name)
    mkdirSync(target, { recursive: true })
    writeFileSync(path.join(target, 'SKILL.md'), formatSkill(skill))
    git(['add', '-A'], dir)
    const existed = existsSync(path.join(repoSkillDir(repo.path), skill.name, 'SKILL.md'))
    const subject = `${existed ? 'Update' : 'Add'} the ${skill.name} skill`
    git(['commit', '-m', `${subject}\n\n${skill.description}\n\nCo-Authored-By: Claude <noreply@anthropic.com>`], dir)
    git(['push', '--force', '-u', 'origin', branch], dir)
    const open = run('gh', ['pr', 'list', '--head', branch, '--state', 'open', '--json', 'url', '-q', '.[0].url'], { cwd: repo.path }).stdout.trim()
    if (open) return open
    return await ghAsync(dir, ['pr', 'create', '--base', base, '--head', branch, '--title', subject, '--body-file', '-'], {
      input: `${skill.description}\n\nA skill for the agent pipeline and for Claude Code, in \`.claude/skills/${skill.name}/SKILL.md\`. Once this is merged and your checkout is up to date, the pipeline uses it.\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)`
    })
  } finally {
    run('git', ['worktree', 'remove', '--force', dir], { cwd: repo.path })
    run('git', ['branch', '-D', branch], { cwd: repo.path })
  }
}

/** Makes the skill:<name> label in each repo a labelled skill can run on. */
function ensureSkillLabel(skill) {
  for (const repo of repos()) {
    if (!appliesTo(skill, repo.name)) continue
    run('gh', ['label', 'create', `${LABEL_PREFIX}${skill.name}`, '--color', '7E57C2', '--description', `Run the ${skill.name} skill on this`, '--force'], { cwd: repo.path })
  }
}

function cleanInput(input = {}) {
  const out = {}
  if (input.text) out.text = String(input.text).slice(0, 20_000)
  const issue = Number(input.issue)
  const pr = Number(input.pr)
  if (Number.isInteger(issue) && issue > 0) out.issue = issue
  if (Number.isInteger(pr) && pr > 0) out.pr = pr
  return out
}

async function skillAction(body) {
  const id = String(body.id || '')
  switch (body.action) {
    case 'draft': {
      // The builder: an agent drafts a skill from the owner's words, a past run, or a skill to improve.
      const repo = findRepo(body.repo)
      const request = String(body.request || '').trim().slice(0, 10_000)
      let fromRun = null
      if (body.fromRun) {
        const dir = runDir(repo, String(body.fromRun.issue), String(body.fromRun.stamp))
        fromRun = { issue: Number(body.fromRun.issue), stamp: String(body.fromRun.stamp), dir }
      }
      let existing = null
      if (body.improve) {
        const skill = getSkill(String(body.improve), repos())
        existing = { name: skill.name, description: skill.description, body: skill.body }
      }
      if (!request && !fromRun && !existing) throw new Error('Say what the skill should do, or pick a run to learn from.')
      const draft = newDraft({ repo: repo.name, request, fromRun, existing, editing: existing ? String(body.improve) : null })
      spawnDraft(draft.id)
      return draft
    }
    case 'blank': {
      // A draft to write by hand: empty, a copy of a skill, or a skill to edit.
      const repo = findRepo(body.repo)
      const from = body.from ? getSkill(String(body.from), repos()) : null
      return newDraft({
        repo: repo.name,
        status: 'ready',
        request: from ? `${body.copy ? 'Copy of' : 'Editing'} ${from.name}` : 'Written by hand',
        editing: from && !body.copy ? from.id : null,
        draft: from
          ? { name: body.copy ? `${from.name}-copy` : from.name, description: from.description, body: from.body }
          : { name: 'new-skill', description: '', body: '' },
        settings: from ? from.settings : { ...DEFAULT_SKILL_SETTINGS }
      })
    }
    case 'update-draft': {
      const draft = readDraft(id)
      if (!draft) throw new Error('That draft is gone.')
      const d = body.draft || {}
      return updateDraft(id, {
        draft: { name: String(d.name || '').trim(), description: String(d.description || ''), body: String(d.body || '') },
        settings: cleanSettings(body.settings || {}, draft.settings)
      })
    }
    case 'discard-draft':
      deleteDraft(id)
      return {}
    case 'try': {
      const draft = readDraft(id)
      if (!draft?.draft) throw new Error('That draft is gone.')
      writeDraftSkill(draft)
      const repo = findRepo(body.repo || draft.repo)
      spawnSkill(repo, `draft:${id}`, 'try', cleanInput(body.input))
      return {}
    }
    case 'save': {
      // Saves a draft as a shared skill, or opens a pull request with it in a repo.
      const draft = readDraft(id)
      if (!draft?.draft) throw new Error('That draft is gone.')
      const { name, description, body: text } = draft.draft
      const where = String(body.where || 'shared')
      if (where === 'shared') {
        if (draft.editing !== `shared:${name}` && listSkills([]).some((k) => k.id === `shared:${name}`)) {
          throw new Error(`There is already a shared skill called ${name}. Rename this one, or edit that one.`)
        }
        const skillId = saveSharedSkill({ name, description, body: text })
        const saved = saveSkillSettings(skillId, draft.settings || {})
        if (saved.label) ensureSkillLabel({ name, scope: 'shared', settings: saved })
        deleteDraft(id)
        return { id: skillId }
      }
      const repo = findRepo(where)
      const pr = await proposeRepoSkill(repo, { name, description, body: text })
      const skillId = `${repo.name}:${name}`
      markPending(skillId, pr, description, draft.settings || {})
      if (draft.settings?.label) ensureSkillLabel({ name, scope: repo.name, settings: { ...DEFAULT_SKILL_SETTINGS, ...draft.settings } })
      deleteDraft(id)
      return { id: skillId, pr }
    }
    case 'settings': {
      const saved = saveSkillSettings(id, body.settings || {})
      const skill = listSkills(repos()).find((k) => k.id === id)
      if (saved.label && skill) ensureSkillLabel(skill)
      return saved
    }
    case 'delete':
      deleteSharedSkill(id)
      return {}
    case 'run': {
      const repo = findRepo(body.repo)
      const skill = getSkill(id, repos())
      if (!appliesTo(skill, repo.name)) throw new Error(`${skill.name} is not used on ${repo.name}. Add the repo to the skill's repos.`)
      spawnSkill(repo, id, 'manual', cleanInput(body.input))
      return {}
    }
    case 'stop': {
      const repo = findRepo(body.repo)
      const record = readJson(path.join(runDirFor(repo.name, String(body.run)), 'run.json'), null)
      if (record?.pid && pidAlive(Number(record.pid))) killTree(Number(record.pid))
      return {}
    }
    default:
      throw new Error('Unknown action.')
  }
}

function skillsState() {
  const list = listSkills(repos())
  for (const skill of list) if (skill.dir && skill.settings.pendingPr) clearPending(skill.id)
  return {
    list: list.map(({ file, ...rest }) => rest),
    drafts: listDrafts(),
    spentToday: skillSpentToday(),
    events: EVENTS,
    stages: ADD_ON_STAGES,
    outputs: OUTPUTS
  }
}

function state() {
  return {
    previews: listPreviews(),
    skills: skillsState(),
    settings: settings(),
    today: spentToday(),
    ledger: readJson(path.join(HOME, 'ledger.json'), {}),
    modes: MODES,
    repos: repos().map((repo) => {
      const paths = repoPaths(repo.name)
      const pid = runnerPid(repo.name)
      const { issues, prs, error, at } = issuesFor(repo)
      return {
        ...repo,
        configFound: existsSync(path.join(repo.path, CONFIG_NAME)),
        runnerPid: pid,
        status: pid ? readJson(paths.status, {}) : null,
        log: existsSync(paths.log) ? tail(readFileSync(paths.log, 'utf8').slice(-40_000), 60) : '',
        issues,
        prs,
        issuesLoaded: at > 0,
        error,
        runs: runsFor(repo),
        // Open proposals, and the latest decided ones so the page can show what became of them.
        proposals: (() => {
          const all = proposals(repo.name)
          const open = all.filter((p) => p.status === 'open')
          const decided = all.filter((p) => p.status !== 'open').sort((a, b) => String(b.decidedAt).localeCompare(String(a.decidedAt))).slice(0, 20)
          return [...open, ...decided]
        })(),
        memory: memories(repo.name),
        skillRuns: listRuns(repo.name, 30),
        apps: appsFor(repo),
        scout: (() => {
          const record = readJson(path.join(paths.dir, 'scout.json'), {})
          return { ...record, running: pidAlive(Number(record.pid)) }
        })()
      }
    })
  }
}

// ---------------------------------------------------------------- http

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = ''
    req.on('data', (chunk) => {
      data += chunk
      if (data.length > 100_000) reject(new Error('Request too large.'))
    })
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {})
      } catch {
        reject(new Error('Bad JSON.'))
      }
    })
  })
}

async function api(req, url) {
  const q = url.searchParams
  const route = `${req.method} ${url.pathname}`
  const body = req.method === 'POST' ? await readBody(req) : {}

  switch (route) {
    case 'GET /api/state':
      return state()
    case 'GET /api/run': {
      const dir = runDir(findRepo(q.get('repo')), q.get('issue'), q.get('stamp'))
      return {
        summary: readJson(path.join(dir, 'summary.json'), null),
        files: readdirSync(dir)
          .filter((name) => !name.endsWith('.raw.json') && name !== 'summary.json')
          .map((name) => ({ name, size: statSync(path.join(dir, name)).size }))
      }
    }
    case 'GET /api/file': {
      const dir = runDir(findRepo(q.get('repo')), q.get('issue'), q.get('stamp'))
      const name = path.basename(q.get('name') || '')
      const text = readFileSync(path.join(dir, name), 'utf8')
      return { name, text: text.length > 400_000 ? `(showing the last 400,000 characters)\n${text.slice(-400_000)}` : text }
    }
    case 'POST /api/repos': {
      // Registers the repo, and writes the starter config into it if it has none.
      const dir = String(body.path || '').trim().replace(/^["']|["']$/g, '')
      if (!dir) throw new Error('Paste the folder of a git repository.')
      if (!existsSync(dir)) throw new Error(`There is no folder ${dir}.`)
      const repo = addRepo(dir)
      const file = path.join(repo.path, CONFIG_NAME)
      const wrote = !existsSync(file)
      const starter = wrote ? starterConfig(repo.path) : null
      if (starter) writeFileSync(file, starter.text)
      return { ...repo, wroteConfig: wrote, config: file, kind: starter?.kind ?? null }
    }
    case 'POST /api/repos/remove':
      if (runnerPid(body.repo)) throw new Error('Stop the runner first.')
      removeRepo(findRepo(body.repo).name)
      return {}
    case 'POST /api/runner': {
      const repo = findRepo(body.repo)
      if (body.action === 'start') startRunner(repo)
      else if (body.action === 'stop') stopRunner(repo)
      else throw new Error('Unknown action.')
      return {}
    }
    case 'POST /api/proposals': {
      const repo = findRepo(body.repo)
      if (body.action === 'approve' || body.action === 'queue') return approveProposal(repo, String(body.id), body.action === 'queue')
      if (body.action === 'dismiss') return updateProposal(repo.name, String(body.id), { status: 'dismissed' })
      if (body.action === 'reopen') return updateProposal(repo.name, String(body.id), { status: 'open' })
      throw new Error('Unknown action.')
    }
    case 'POST /api/memory': {
      const repo = findRepo(body.repo)
      if (body.action === 'delete') {
        deleteMemory(repo.name, String(body.id))
        return {}
      }
      return saveMemory(repo.name, { id: body.id, text: body.text, files: body.files })
    }
    case 'POST /api/scout': {
      // Its own process, so it starts now even while the runner is busy or stopped.
      const repo = findRepo(body.repo)
      const file = path.join(repoPaths(repo.name).dir, 'scout.json')
      const record = readJson(file, {})
      if (pidAlive(Number(record.pid))) throw new Error('The scout is already looking.')
      const child = spawn(process.execPath, [BIN, 'scout', '--repo', repo.path], { cwd: repo.path, detached: true, stdio: 'ignore', windowsHide: true })
      child.unref()
      writeJson(file, { ...record, requestedAt: new Date().toISOString(), lastAt: new Date().toISOString(), pid: child.pid })
      return {}
    }
    case 'POST /api/skills':
      return skillAction(body)
    case 'GET /api/search':
      return { hits: searchRuns(findRepo(url.searchParams.get('repo')), url.searchParams.get('q')) }
    case 'POST /api/give-up': {
      // The runner reads this while a story waits for budget, and blocks that story.
      const repo = findRepo(body.repo)
      const key = String(body.key || '')
      if (!/^(#\d+|batch)$/.test(key)) throw new Error('Unknown story.')
      const file = path.join(repoPaths(repo.name).dir, 'give-up.json')
      const keys = readJson(file, [])
      if (!keys.includes(key)) writeJson(file, [...keys, key])
      return {}
    }
    case 'POST /api/queue':
      await queueIssue(findRepo(body.repo), Number(body.issue), Boolean(body.queued))
      return {}
    case 'POST /api/merge':
      return mergePull(findRepo(body.repo), Number(body.number))
    case 'POST /api/previews':
      return previewAction(body)
    case 'GET /api/previews/log': {
      const id = String(q.get('id') || '')
      const preview = readPreview(id)
      if (!preview) throw new Error('No such preview.')
      // An app's log by its name; `prepare` is the setup steps' log.
      return { text: previewLog(id, q.get('app') || 'prepare') }
    }
    case 'POST /api/settings':
      return saveSettings(body)
    case 'GET /api/chat/sessions':
      return (await listSessions()).map((session) => ({ ...session, running: isRunning(session.id) }))
    case 'GET /api/chat/messages': {
      const id = Number(q.get('session'))
      return { session: await getSession(id), running: isRunning(id), messages: await listMessages(id) }
    }
    case 'POST /api/chat/send': {
      // Answers at once with the session; the reply itself arrives on the event stream.
      let started
      const ready = new Promise((resolve, reject) => {
        started = { resolve, reject }
      })
      sendMessage({ sessionId: Number(body.session) || null, repoName: String(body.repo || ''), mode: String(body.mode || 'plan'), text: body.text }, (event) => {
        if (event.type === 'start') started.resolve(event.session)
        broadcast('chat', event)
      }).catch((error) => started.reject(error))
      return { session: await ready }
    }
    case 'POST /api/chat/stop':
      stopMessage(Number(body.session))
      return {}
    case 'POST /api/chat/delete': {
      const session = await getSession(Number(body.session))
      if (!session) return {}
      if (isRunning(session.id)) throw new Error('Stop the agent first.')
      removeWorktree(session)
      await deleteSession(session.id)
      return {}
    }
    default:
      throw Object.assign(new Error('Not found.'), { status: 404 })
  }
}

export function startServer({ port = 4317, open = true } = {}) {
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`])

  const server = http.createServer(async (req, res) => {
    const send = (status, type, text) => {
      res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
      res.end(text)
    }
    if (!hosts.has(req.headers.host)) return send(403, 'text/plain', 'Forbidden')
    const url = new URL(req.url, `http://${req.headers.host}`)

    const built = existsSync(path.join(DIST, 'index.html'))
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/classic')) {
      const file = built && url.pathname === '/' ? path.join(DIST, 'index.html') : path.join(HERE, 'ui.html')
      return send(200, 'text/html; charset=utf-8', readFileSync(file, 'utf8').replace('__TOKEN__', TOKEN))
    }
    if (req.method === 'GET' && url.pathname.startsWith('/assets/')) {
      const file = path.join(DIST, 'assets', path.basename(url.pathname))
      if (!existsSync(file)) return send(404, 'text/plain', 'Not found')
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' })
      return res.end(readFileSync(file))
    }
    if (!url.pathname.startsWith('/api/')) return send(404, 'text/plain', 'Not found')
    if (req.headers['x-pipeline-token'] !== TOKEN) return send(403, 'application/json', '{"error":"Reload the page."}')

    if (req.method === 'GET' && url.pathname === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
      res.write(`event: state\ndata: ${JSON.stringify(state())}\n\n`)
      streams.add(res)
      req.on('close', () => streams.delete(res))
      return
    }

    try {
      send(200, 'application/json', JSON.stringify(await api(req, url)))
    } catch (error) {
      send(error.status || 400, 'application/json', JSON.stringify({ error: error.message.split('\n')[0] }))
    }
  })

  server.on('error', (error) => {
    console.error(error.code === 'EADDRINUSE' ? `Port ${port} is in use. Is the UI already open? Try --port.` : error.message)
    process.exit(1)
  })
  setInterval(pushState, 2000).unref()
  // Previews of pull requests that were merged or closed (on GitHub too) are deleted.
  const sweep = () =>
    sweepPreviews(async (repo, n) => JSON.parse(await ghAsync(repo.path, ['pr', 'view', String(n), '--json', 'state'])).state)
      .then((gone) => gone.length && console.log(`Deleted previews of merged or closed pull requests: ${gone.join(', ')}`))
      .catch(() => {})
  setInterval(sweep, 5 * 60 * 1000).unref()
  setTimeout(sweep, 20_000).unref()
  // A comment line now and then keeps an idle stream from being dropped.
  setInterval(() => streams.forEach((res) => res.write(': ping\n\n')), 25_000).unref()
  server.listen(port, '127.0.0.1', () => {
    const address = `http://127.0.0.1:${port}`
    console.log(`Agent pipeline UI: ${address}  (Ctrl+C closes the UI; runners keep going)`)
    if (open) {
      if (isWindows) run('cmd', ['/c', 'start', '', address])
      else run(process.platform === 'darwin' ? 'open' : 'xdg-open', [address])
    }
  })
  return server
}
