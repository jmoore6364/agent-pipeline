// Local web UI: queue stories, start and stop runners, watch runs, set caps.
//
// It listens on 127.0.0.1 only. Because its buttons spend usage and edit
// GitHub issues, every API call must carry a token that only the served page
// knows, and the Host header must be this server. That stops another website
// open in the same browser from driving it.

import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { MODES, chatPullRequest, inTerminal, isRunning, liveReply, openInTerminal, openPullRequest, removeWorktree, resumeChats, sendMessage, stopMessage } from './chat.mjs'
import {
  appsOf, cleanup, cleanupPlan, deletePreview, launchPreview, listPreviews, previewId, previewLog, previewScreen, previewType, readPreview, stopPreview,
  sweepPreviews, touchPreview
} from './apps.mjs'
import { cancelJob, jobLog, logTail, promote, reconcileJobs, releaseOverview, releaseSettings, releaseState, startJob } from './release.mjs'
import { closePull, dependabotOverview, storyFor } from './dependabot.mjs'
import { deleteSession, getSession, listMessages, listSessions } from './db.mjs'
import { approvalsFor, evidenceState, noteEvidence } from './approvals.mjs'
import { autoMergeTick, holdMerge, mergeSoon, plannedMerge, reasonText } from './automerge.mjs'
import { baseFix, fixPrompt, startBaseFix } from './basefix.mjs'
import { chatAgent, chatOf, clearStaleRun, closeNote, crewSummary, crewTick, decidePending, deleteAgent, eventsBetween, getAgent, listAgents, observe, onCrewEvent, postNote, runAgent, saveAgent, seedCrew } from './crew.mjs'
import { STATIONS, askOfficer, checksOf, commsState, echoOf, hear, quickMatch, readComms, shipPicture, stripWake } from './command.mjs'
import { NOTES_DIR, boardAction, endSession, findPast, hearHolo, holoState, removeMember, resetPanel, resumeSession, saveMember, session as holoSession, setRoom, startSession, useApprover, useEpic, viewPast } from './holodeck.mjs'
import { cleanSpeech, quietNow, speechSettings, stopEars, synthesize, transcribe, voiceFor, voiceList, voiceStatus, wakeOf, warmEars } from './voice.mjs'
import { discordStatus, forgetToken, openThread, refreshCommands, saveToken, say, sendTest, sendTo, startDiscord, startPairing, stopDiscord } from './discord.mjs'
import { answerMessage, chatOpening, costText, lookCap, guessRepo, lookById, lookByThread, lookRunning, lookToProposal, lookToStory, newLook, runLook, setLook } from './look.mjs'
import { EVENT_KINDS, cleanDiscord, digestTick, discordSettings, notify, notifyState } from './notify.mjs'
import { installTap, planUsage, removeTap, tapState } from './plan-usage.mjs'
import { deleteMemory, designBoardHtml, memories, proposalBody, proposals, saveMemory, updateProposal } from './knowledge.mjs'
import {
  ADD_ON_STAGES, DEFAULT_SKILL_SETTINGS, EVENTS, LABEL_PREFIX, NAME, OUTPUTS, appliesTo, clearPending, cleanSettings, deleteDraft,
  deleteSharedSkill, fireEvent, formatSkill, getSkill, listDrafts, listRuns, listSkills, markPending, newDraft, readDraft, repoSkillDir,
  runDirFor, saveSharedSkill, saveSkillSettings, skillSpentToday, spawnDraft, spawnSkill, updateDraft, writeDraftSkill
} from './skills.mjs'
import {
  CONFIG_NAME, HELD_LABEL, HOME, LABEL, PIPELINE_BRANCH, addRepo, storyCriteria, ensureLabels, ensureLabelsAsync, ghAsync, isWindows, killTree, runAsync,
  loadRepoConfig, mergePr, pidAlive, readJson, removeRepo, repoPaths, repos, run, runnerPid, saveSettings, setLabel, settings, spentToday, subIssueCounts,
  spawnUnlinked, starterConfig, subIssueCountsArgs, swapLabel, tail, taskListRefs, writeJson,
  baseBranchAsync, baseSetting, remoteBranches, setRepoBase, addAppsToConfig, appsSuggestion
} from './core.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BIN = path.resolve(HERE, '..', 'bin', 'agent-pipeline.mjs')
const TOKEN = randomBytes(24).toString('hex')
// The command center, built by `npm run build` in web/. Without a build the classic page is served.
const DIST = path.resolve(HERE, '..', 'web', 'dist')
const DOCS = path.resolve(HERE, '..', 'docs')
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
  if (!entry) issueCache.set(repo.name, (entry = { at: 0, issues: [], prs: [], cfg: {}, error: '', loading: false, edits: 0 }))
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
      ghAsync(repo.path, ['pr', 'list', '--state', 'open', '--limit', '100', '--json', 'number,title,url,headRefName,headRefOid,baseRefName,isDraft,isCrossRepository,author,labels,body'])
    ])
    // The repo's risk policy, for sorting pull requests the runner did not sort itself.
    entry.cfg = await loadRepoConfig(repo.path).catch(() => entry.cfg)
    // Every open pull request that is ready, the pipeline's own first. Only the
    // pipeline's hold the queue; one from a fork never gets a preview, since that
    // would run someone else's code on this machine.
    prs = JSON.parse(pulls)
      .filter((pr) => !pr.isDraft)
      .map((pr) => ({
        number: pr.number,
        title: pr.title,
        url: pr.url,
        branch: pr.headRefName,
        into: pr.baseRefName,
        pipeline: PIPELINE_BRANCH.test(pr.headRefName),
        fork: Boolean(pr.isCrossRepository),
        author: pr.author?.login || '',
        head: pr.headRefOid,
        held: (pr.labels || []).some((l) => l.name === HELD_LABEL),
        closes: [...new Set([...String(pr.body || '').matchAll(/\bcloses #(\d+)/gi)].map((m) => Number(m[1])))]
      }))
      .sort((a, b) => b.pipeline - a.pipeline || a.number - b.number)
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
          criteria: storyCriteria(issue).length,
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

// ---------------------------------------------------------------- replays

/** Stories that reached a pull request, with what their run cost: what a replay can choose from. */
function replayable(repo) {
  const { dir } = repoPaths(repo.name)
  const out = []
  if (!existsSync(dir)) return out
  for (const issue of readdirSync(dir)) {
    if (!/^\d+$/.test(issue) || issue === '0') continue
    let best = null
    for (const stamp of readdirSync(path.join(dir, issue))) {
      const s = readJson(path.join(dir, issue, stamp, 'summary.json'), null)
      if (s?.outcome === 'review' && (!best || stamp > best.stamp)) best = { number: Number(issue), title: s.title, costUsd: s.costUsd, fixRounds: s.fixRounds, minutes: s.minutes, stamp }
    }
    if (best) out.push(best)
  }
  return out.sort((a, b) => b.number - a.number)
}

function replays(repo) {
  const dir = path.join(repoPaths(repo.name).dir, 'evals')
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => readJson(path.join(dir, f), null))
    .filter(Boolean)
    .map((r) => (r.status === 'running' && !pidAlive(Number(r.pid)) ? { ...r, status: 'stopped' } : r))
    .sort((a, b) => String(b.at).localeCompare(String(a.at)))
    .slice(0, 20)
}

async function replayAction(repo, body) {
  const dir = path.join(repoPaths(repo.name).dir, 'evals')
  if (body.action === 'start') {
    const issues = [...new Set((body.issues || []).map(Number).filter((n) => n > 0))].slice(0, 50)
    if (!issues.length) throw new Error('Pick at least one past story.')
    const model = String(body.model || '').trim()
    const instructions = String(body.instructions || '').trim().slice(0, 5000)
    if (!model && !instructions) throw new Error('Choose a model or write instructions to try: otherwise it is the same as now.')
    if (model && !/^[\w.[\]:-]{1,100}$/.test(model)) throw new Error('That is not a model id.')
    if (replays(repo).some((r) => r.status === 'running')) throw new Error('A replay is already running for this repo.')
    const id = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
    mkdirSync(dir, { recursive: true })
    const file = path.join(dir, `${id}.json`)
    writeJson(file, { id, at: new Date().toISOString(), model, instructions, issues, status: 'starting', stories: [] })
    const pid = await spawnUnlinked(process.execPath, [BIN, 'replay', '--repo', repo.path, '--id', id, '--issues', issues.join(',')], { cwd: repo.path, errFile: path.join(dir, `${id}.err`) })
    writeJson(file, { ...readJson(file, {}), pid })
    return { id }
  }
  const id = String(body.id || '')
  if (!/^[\w-]{1,80}$/.test(id)) throw new Error('Unknown replay.')
  const file = path.join(dir, `${id}.json`)
  const record = readJson(file, null)
  if (!record) throw new Error('That replay is gone.')
  if (body.action === 'stop') {
    if (pidAlive(Number(record.pid))) killTree(Number(record.pid))
    return {}
  }
  if (body.action === 'adopt') {
    if (!record.model) throw new Error('This replay tried instructions, not a model: add them to rules in the repo config to keep them.')
    saveSettings({ model: record.model })
    return { model: record.model }
  }
  if (body.action === 'delete') {
    if (pidAlive(Number(record.pid))) throw new Error('Stop it first.')
    rmSync(file, { force: true })
    rmSync(path.join(dir, id), { recursive: true, force: true })
    for (const ext of ['log', 'err']) rmSync(path.join(dir, `${id}.${ext}`), { force: true })
    return {}
  }
  throw new Error('Unknown action.')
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

// ---------------------------------------------------------------- the env file

// The repo's env file in its main checkout, edited from the Environment panel. It is
// copied into every worktree the pipeline makes (config `envFile`). Values are only
// ever sent to the page one at a time, when asked for, and never logged.

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/
const ENV_LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/

function envLines(file) {
  return existsSync(file) ? readFileSync(file, 'utf8').split(/\r?\n/) : []
}

function envValue(raw) {
  const v = raw.trim()
  const quoted = v.match(/^(['"])(.*)\1$/)
  if (!quoted) return v.replace(/\s+#.*$/, '')
  return quoted[1] === '"' ? quoted[2].replace(/\\(["\\])/g, '$1') : quoted[2]
}

const envQuote = (value) => (/^[A-Za-z0-9_./:@+-]*$/.test(value) ? value : `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`)

async function envInfo(repo) {
  const cfg = await loadRepoConfig(repo.path)
  const name = cfg.envFile || '.env'
  const file = path.join(repo.path, name)
  const keys = envLines(file).map((l) => l.match(ENV_LINE)).filter(Boolean).map((m) => ({ key: m[1], set: envValue(m[2]) !== '' }))
  const have = new Set(keys.map((k) => k.key))
  const exampleName = ['.env.example', '.env.sample', '.env.template'].find((n) => existsSync(path.join(repo.path, n)))
  const missing = exampleName
    ? envLines(path.join(repo.path, exampleName))
        .map((l) => l.match(ENV_LINE))
        .filter((m) => m && !have.has(m[1]))
        // Placeholders for secrets are not worth copying; plain settings are.
        .map((m) => ({ key: m[1], example: /KEY|SECRET|TOKEN|PASSWORD/i.test(m[1]) ? '' : envValue(m[2]) }))
    : []
  const ignored = run('git', ['check-ignore', '-q', name], { cwd: repo.path }).ok
  return { file: name, exists: existsSync(file), enabled: Boolean(cfg.envFile), configFound: cfg.found, ignored, keys, missing, example: exampleName || null }
}

/** Sets (or, with value null, removes) one key, keeping the rest of the file as it is. */
async function envSet(repo, key, value) {
  if (!ENV_KEY.test(String(key || ''))) throw new Error('A key is letters, digits and _ and does not start with a digit.')
  if (value !== null && /[\r\n]/.test(String(value))) throw new Error('A value is one line.')
  const cfg = await loadRepoConfig(repo.path)
  const name = cfg.envFile || '.env'
  if (!run('git', ['check-ignore', '-q', name], { cwd: repo.path }).ok) {
    throw new Error(`${name} is not ignored by git in this repo, so its secrets could be committed. Add it to .gitignore first.`)
  }
  const file = path.join(repo.path, name)
  const lines = envLines(file)
  const at = lines.findIndex((l) => l.match(ENV_LINE)?.[1] === key)
  if (value === null) {
    if (at >= 0) lines.splice(at, 1)
  } else if (at >= 0) {
    lines[at] = `${key}=${envQuote(String(value))}`
  } else {
    while (lines.length && lines[lines.length - 1] === '') lines.pop()
    lines.push(`${key}=${envQuote(String(value))}`)
  }
  writeFileSync(file, `${lines.join('\n').replace(/\n+$/, '')}\n`)
  if (!cfg.envFile) enableEnvFile(repo, name)
  return envInfo(repo)
}

/** Turns on `envFile` in the repo's config, so worktrees get a copy. */
function enableEnvFile(repo, name) {
  const file = path.join(repo.path, CONFIG_NAME)
  if (!existsSync(file)) throw new Error(`Saved, but there is no ${CONFIG_NAME} to turn on envFile in.`)
  const text = readFileSync(file, 'utf8')
  const line = `envFile: '${name}',`
  const next = /^(\s*)\/\/\s*envFile:.*$/m.test(text)
    ? text.replace(/^(\s*)\/\/\s*envFile:.*$/m, (_, indent) => `${indent}${line}`)
    : text.replace(/export default \{\r?\n/, (head) => `${head}  ${line}\n`)
  if (next === text) throw new Error(`Saved, but envFile could not be turned on in ${CONFIG_NAME}: add \`${line}\` to it.`)
  writeFileSync(file, next)
}

// Unlinked from the server, so a runner goes on when the server restarts or is stopped.
async function startRunner(repo) {
  if (runnerPid(repo.name)) throw new Error('A runner is already working on this repo.')
  // The runner refuses to start without checks; say so here rather than let it exit unseen.
  const cfg = await loadRepoConfig(repo.path)
  if (!cfg.found || cfg.checks.length === 0) {
    throw new Error(`${repo.name} has no checks configured, so the runner will not start. Add the commands that prove a change works to checks in ${CONFIG_NAME}.`)
  }
  const paths = repoPaths(repo.name)
  mkdirSync(paths.dir, { recursive: true })
  const errFile = path.join(paths.dir, 'runner.err')
  const pid = await spawnUnlinked(process.execPath, [BIN, 'run', '--repo', repo.path], { cwd: repo.path, errFile })
  // A runner that fails its own start-up checks exits within seconds: report why.
  for (let waited = 0; waited < 8000; waited += 250) {
    await new Promise((resolve) => setTimeout(resolve, 250))
    if (runnerPid(repo.name)) return
    if (!pidAlive(pid)) {
      const why = existsSync(errFile) ? readFileSync(errFile, 'utf8').trim() : ''
      throw new Error(`The runner stopped as it started${why ? `: ${why.split('\n').slice(-5).join(' ')}` : '.'}`)
    }
  }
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
// A Holodeck wrap-up approves the stories it writes up: issues in your name, not queued.
useApprover((repoName, id) => approveProposal(findRepo(repoName), id, false))
useEpic((repoName, epic) => makeEpic(findRepo(repoName), epic))

/**
 * Makes a Holodeck session's epic, or updates the one made before: an issue in your name,
 * not queued, whose task list names its stories in build order. They are linked as GitHub
 * sub-issues too, for GitHub's progress bar; the task list is what the pipeline reads, so a
 * link GitHub refuses (one already there, say) changes nothing.
 */
async function makeEpic(repo, { number, title, body, issues = [] }) {
  const why = (error) => new Error(`GitHub said: ${String(error.message).split('\n').map((l) => l.trim()).filter(Boolean).at(-1) || 'no answer'}`)
  let url
  try {
    if (number) {
      await ghAsync(repo.path, ['issue', 'edit', String(number), '--title', title, '--body-file', '-'], { input: body })
      url = `https://github.com/${repo.name}/issues/${number}`
    } else {
      const create = (labels) => ghAsync(repo.path, ['issue', 'create', '--title', title, '--body-file', '-', ...labels.flatMap((l) => ['--label', l])], { input: body })
      try {
        url = await create(['epic'])
      } catch {
        url = await create([]) // the repo has no "epic" label
      }
      number = Number(url.match(/\/issues\/(\d+)/)?.[1]) || null
    }
  } catch (error) {
    throw why(error)
  }
  for (const n of issues) {
    try {
      const sid = await ghAsync(repo.path, ['api', `repos/${repo.name}/issues/${n}`, '-q', '.id'])
      await ghAsync(repo.path, ['api', '-X', 'POST', `repos/${repo.name}/issues/${number}/sub_issues`, '-F', `sub_issue_id=${sid}`])
    } catch {}
  }
  forget(repo)
  return { issue: number, url }
}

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

/**
 * Approvals: approve (merge it, for a held one with your yes on record) or send it back:
 * the note goes on each of its stories, which are queued again, and the pull request is closed.
 */
async function decide(repo, number, action, note = '') {
  const entry = issueCache.get(repo.name)
  const pr = entry?.prs.find((p) => p.number === number)
  if (!pr?.pipeline) throw new Error('That is not an open pull request from the pipeline.')
  if (action === 'approve') {
    noteEvidence(repo.name, `pr ${number}`, 'approved', `Approved by you${pr.held ? ', over the hold' : ''}${note ? `: ${note}` : ''}`)
    if (pr.held) await ghAsync(repo.path, ['pr', 'edit', String(number), '--remove-label', HELD_LABEL]).catch(() => {})
    return mergePull(repo, number)
  }
  if (action !== 'send-back') throw new Error('Unknown action.')
  const why = String(note || '').trim().slice(0, 5000)
  if (!why) throw new Error('Say what to change: the agents get your note.')
  const stories = pr.closes.length ? pr.closes : []
  if (!stories.length) throw new Error(`#${number} does not say which stories it closes, so there is nothing to send them back to. Close it on GitHub instead.`)
  for (const story of stories) {
    await ghAsync(repo.path, ['issue', 'comment', String(story), '--body-file', '-'], { input: `Sent back from pull request #${number}:\n\n${why}` })
  }
  await ghAsync(repo.path, ['pr', 'close', String(number), '--delete-branch', '--comment', `Sent back by the owner; the stories are queued again with this note:\n\n${why}`])
  if (!labelsReady.has(repo.name)) {
    await ensureLabelsAsync(repo.path)
    labelsReady.add(repo.name)
  }
  for (const story of stories) setLabel(repo.path, story, LABEL.ready)
  noteEvidence(repo.name, `pr ${number}`, 'sent-back', `Sent back by you: ${why}`, { stories })
  for (const story of stories) noteEvidence(repo.name, `#${story}`, 'sent-back', `Sent back from #${number}: ${firstLineOf(why)}`)
  entry.prs = entry.prs.filter((p) => p.number !== number)
  forget(repo)
  return { stories }
}

const firstLineOf = (text) => String(text).trim().split('\n')[0].slice(0, 200)

/** The Merge button: merges one of the repo's open pull requests with the repo's merge method. */
async function mergePull(repo, number, by = 'you', method = '') {
  const entry = issueCache.get(repo.name)
  const pr = entry?.prs.find((p) => p.number === number)
  if (!pr) throw new Error('That is not an open pull request in this repo, or it is a draft.')
  // With promotion set up, production only changes by promoting: nothing else merges into it.
  const { rs } = await releaseFor(repo)
  if (rs?.promoteFrom && pr.into === rs.production && pr.branch !== rs.promoteFrom) {
    throw new Error(`#${number} targets ${rs.production}, which only changes by promoting ${rs.promoteFrom}. Bring it to ${rs.promoteFrom} instead${pr.author === 'app/dependabot' ? ' (the Dependabot panel does that)' : ''}, or change its base to ${rs.promoteFrom} on GitHub.`)
  }
  const cfg = await loadRepoConfig(repo.path)
  const how = await mergePr(repo.path, number, method || cfg.autoMerge?.method || cfg.mergeMethod || 'squash')
  noteEvidence(repo.name, `pr ${number}`, how === 'merged' ? 'merged' : 'merging', how === 'merged' ? `Merged by ${by}` : `${by === 'you' ? 'You' : by} asked GitHub to merge it once its requirements are met`)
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

/** Sends a chat message; resolves to the session once the agent has started. The reply arrives on the event stream. */
function startChat(message) {
  return new Promise((resolve, reject) => {
    sendMessage(message, (event) => {
      if (event.type === 'start') resolve(event.session)
      broadcast('chat', event)
    }).catch(reject)
  })
}

const plainText = (text) => String(text || '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')

/**
 * "Fix with an agent": a code chat about a preview that failed, with the
 * error and the end of the app's log. A chat's own app goes back to that chat.
 */
async function fixPreview(p, appName) {
  if (p.source === 'pr') throw new Error('A pull request is fixed by its story in the pipeline, not by a chat.')
  const app = (p.apps || []).find((a) => a.name === appName) || (p.apps || [])[0]
  const log = app ? plainText(previewLog(p.id, app.name)).trimEnd().split('\n').slice(-60).join('\n') : ''
  const prepare = plainText(previewLog(p.id, 'prepare')).trimEnd().split('\n').slice(-30).join('\n')
  const where = p.source === 'chat' ? 'from your worktree' : `from ${p.branch || 'the base branch'}`
  const errorLine = plainText(p.error).split('\n').find((l) => l.trim()) || (log.match(/^.*(error|cannot|failed).*$/im) || [''])[0]
  const text = [
    `Fix the ${app?.name || 'app'}${errorLine ? `: ${errorLine.trim().slice(0, 100)}` : ''}`,
    '',
    `The app fails when run ${where}.${p.status === 'failed' && p.error ? `\n\nThe preview says:\n\`\`\`\n${plainText(p.error).slice(0, 3000)}\n\`\`\`` : ''}`,
    log ? `\nThe end of ${app.name}'s log:\n\`\`\`\n${log}\n\`\`\`` : '',
    prepare.trim() && p.status === 'failed' ? `\nThe end of the setup log:\n\`\`\`\n${prepare}\n\`\`\`` : '',
    '\nFind the cause and fix it in your worktree. Then run the app and keep going until every page loads.'
  ].join('\n')
  return { session: await startChat({ sessionId: p.source === 'chat' ? p.chat : null, repoName: p.repo, mode: 'code', text }) }
}

/**
 * "Fix with an agent" on the setup alert: a code chat, on a worktree of the base
 * branch, given what failed. Its fix becomes a pull request with Open PR.
 */
async function fixSetup(repo) {
  const failure = readJson(path.join(repoPaths(repo.name).dir, 'setup-failure.json'), null)
  if (!failure) throw new Error('Nothing is failing: the last batch set up fine.')
  const cfg = await loadRepoConfig(repo.path)
  return { session: await startChat({ sessionId: null, repoName: repo.name, mode: 'code', text: fixPrompt(failure, cfg) }) }
}

async function previewAction(body) {
  const id = body.id ? String(body.id) : null
  switch (body.action) {
    case 'launch': {
      const repo = findRepo(body.repo)
      const chat = body.chat ? Number(body.chat) : null
      if (chat) {
        const session = await getSession(chat)
        if (!session || session.repo !== repo.name) throw new Error('No such chat for this repo.')
        if (!session.worktree || !existsSync(session.worktree)) throw new Error('This chat has no worktree yet: it is made when the agent first works in code mode.')
        return launchPreview(BIN, repo, null, chat)
      }
      const pr = body.pr ? Number(body.pr) : null
      if (pr && !issuesFor(repo).prs.some((p) => p.number === pr && !p.fork)) throw new Error('Previews run open pull requests from branches of this repo, never from a fork.')
      return launchPreview(BIN, repo, pr)
    }
    case 'fix': {
      const p = listPreviews().find((x) => x.id === id)
      if (!p) throw new Error('No such preview.')
      return fixPreview(p, body.app)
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
  const base = await baseBranchAsync(repo, cfg)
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
    case 'revise-draft': {
      // The builder changes a draft as it stands, as the owner asks in their own words.
      const draft = readDraft(id)
      if (!draft?.draft) throw new Error('That draft is gone.')
      if (draft.status === 'drafting') throw new Error('The builder is already working on this draft.')
      const request = String(body.request || '').trim().slice(0, 10_000)
      if (!request) throw new Error('Say what to change.')
      const next = updateDraft(id, { status: 'drafting', revise: request, error: null, revisions: [...(draft.revisions || []), request] })
      spawnDraft(id)
      return next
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

// ---------------------------------------------------------------- releases

// Each repo's release settings as of the last look: { rs } or { rs: null, error }.
const releaseConfigs = new Map()

async function releaseFor(repo) {
  let entry
  try {
    entry = { rs: releaseSettings(await loadRepoConfig(repo.path)) }
  } catch (error) {
    entry = { rs: null, error: error.message.split('\n')[0] }
  }
  releaseConfigs.set(repo.name, entry)
  return entry
}

/** The release settings a state is built with: read once in the background, so comms knows each repo's development branch before its panel is opened. */
function loadRelease(repo) {
  releaseConfigs.set(repo.name, { rs: null, loading: true })
  releaseFor(repo).then(pushState, () => {})
  return releaseConfigs.get(repo.name)
}

async function releaseRequired(repo) {
  const { rs, error } = await releaseFor(repo)
  if (!rs) throw new Error(error || `Release is not set up for this repo: add a release block to its ${CONFIG_NAME}.`)
  return rs
}

/** Every half minute: reread the settings, and close out jobs whose process died. Nothing is started here. */
async function releaseTick() {
  for (const repo of repos()) {
    const { rs } = await releaseFor(repo)
    if (rs) await reconcileJobs(repo, rs).catch(() => {})
  }
}

function state() {
  return {
    previews: listPreviews(),
    skills: skillsState(),
    settings: settings(),
    today: spentToday(),
    ledger: readJson(path.join(HOME, 'ledger.json'), {}),
    plan: { ...planUsage(), tap: tapState() },
    crew: crewSummary(),
    comms: commsState(),
    holodeck: holoState(),
    voice: (() => {
      const speech = speechSettings(settings().speech)
      return { ...voiceStatus(), voices: voiceList(), speech, quiet: quietNow(speech) }
    })(),
    discord: { ...discordStatus(), settings: discordSettings(), kinds: EVENT_KINDS, ...notifyState() },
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
        // What stopped the runner before any agent started: setup failing on the base branch, or a service down.
        setupFailure: readJson(path.join(paths.dir, 'setup-failure.json'), null),
        baseFix: baseFix(repo.name),
        // The branch stories start from, and where that is set: config, limits, or '' for GitHub's default.
        base: baseSetting(repo.name, issuesFor(repo).cfg),
        release: releaseState(repo.name, releaseConfigs.get(repo.name) ?? loadRelease(repo)),
        log: existsSync(paths.log) ? tail(readFileSync(paths.log, 'utf8').slice(-40_000), 60) : '',
        issues,
        prs,
        approvals: approvalsFor(repo, prs, issuesFor(repo).cfg, issues).map((c) => ({ ...c, autoMerge: plannedMerge(repo.name, c.number) })),
        autoMergeRule: issuesFor(repo).cfg?.autoMerge || null,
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

// ---------------------------------------------------------------- outside: auto-merge, notifications, Discord

const shortName = (name) => name.split('/').pop()

/** The open pipeline pull requests of every repo, as the auto-merge rule and the notifier see them. */
function changesByRepo() {
  return repos().map((repo) => {
    const entry = issuesFor(repo)
    return { repo, cfg: entry.cfg || {}, changes: entry.at ? approvalsFor(repo, entry.prs, entry.cfg, entry.issues) : [] }
  })
}

const outsideHooks = {
  merge: async (repoOrName, number, by = 'you', method) => {
    const repo = typeof repoOrName === 'string' ? findRepo(repoOrName) : repoOrName
    return (await mergePull(repo, Number(number), by, method)).how
  },
  notify: (kind, m) => notify(kind, m)
}

let lastPlanBand = null
const seenProposals = new Map()
let seenRepoState = null

/** Turns what changed since the last look into notifications. Each is announced once (notify keeps the keys). */
async function announce(all) {
  for (const { repo, changes } of all) {
    for (const c of changes) {
      if (c.level === 'held') {
        notify('held', {
          key: `held:${repo.name}#${c.number}:${c.head}`,
          repo: repo.name,
          title: `Held for you: #${c.number} ${c.title}`.slice(0, 240),
          text: `Why: ${reasonText(c.reasons)}.${discordSettings().heldFromDiscord ? '\nApprove, then Confirm within a minute, merges it.' : ''}`,
          url: c.url,
          buttons: discordSettings().heldFromDiscord ? [{ id: `held:y:${repo.name}:${c.number}`, label: 'Approve', style: 'ok' }] : []
        })
      } else if (c.fromRunner && !plannedMerge(repo.name, c.number)) {
        notify('review', { key: `review:${repo.name}#${c.number}`, repo: repo.name, title: `Ready for review: #${c.number} ${c.title}`.slice(0, 240), text: `${c.level === 'low' ? 'Low' : 'Ordinary'} risk · ${c.stories.length} stor${c.stories.length === 1 ? 'y' : 'ies'}`, url: c.url })
      }
    }
    const open = proposals(repo.name).filter((p) => p.status === 'open')
    const before = seenProposals.get(repo.name)
    if (before !== undefined && open.length > before) {
      const fresh = open.slice(-(open.length - before))
      notify('proposal', { repo: repo.name, title: `${fresh.length} new proposal${fresh.length === 1 ? '' : 's'}`, text: fresh.map((p) => `• ${p.title}`).join('\n') })
    }
    seenProposals.set(repo.name, open.length)
  }
  // Blockers: a base branch that fails, a setup step that fails.
  const now = observe()
  if (seenRepoState) {
    for (const e of eventsBetween(seenRepoState, now)) {
      if (e.trigger === 'base-broken' || e.trigger === 'setup-failed') notify('blocker', { title: e.why.replace(/^the /, 'The '), text: 'The runner stopped. The Base keeper looks into it if the crew is on.' })
    }
  }
  seenRepoState = now
  // Plan usage crossing the crew's line or the batch pause line, either way.
  const s = settings()
  if (!s.useApiKey) {
    const u = planUsage()
    const pct = Math.max(u.five?.estimate || 0, u.week?.estimate || 0)
    const band = pct >= s.planPauseAt && s.planPauseAt ? 2 : pct >= s.crewPauseAt && s.crewPauseAt ? 1 : 0
    if (lastPlanBand !== null && band !== lastPlanBand) {
      const text = ['Under the crew line again: everything runs.', `Past ${s.crewPauseAt}%: crew agents stop waking.`, `Past ${s.planPauseAt}%: new batches pause until the reset.`][band]
      notify('plan', { title: `Plan usage about ${Math.round(pct)}%`, text })
    }
    lastPlanBand = band
  }
}

let outsideBusy = false
async function outsideTick() {
  if (outsideBusy) return
  outsideBusy = true
  try {
    const all = changesByRepo()
    const did = await autoMergeTick(all, outsideHooks)
    if (did.some((d) => d.did === 'merged')) pushState()
    if (discordSettings().enabled) {
      await announce(all)
      await digestTick()
    }
  } catch (error) {
    console.error(`Auto-merge and notifications: ${error.message}`)
  } finally {
    outsideBusy = false
  }
}

// Crew notes for you, and crew asks, go out through the messenger.
onCrewEvent((type, data) => {
  const d = discordSettings()
  if (!d.enabled) return
  const agents = listAgents()
  const nameOf = (id) => agents.find((a) => a.id === id)?.name || id
  if (type === 'pending') {
    notify('ask', {
      repo: data.action.repo,
      from: nameOf(data.action.agent),
      title: `${nameOf(data.action.agent)} asks: ${data.text}`.slice(0, 240),
      text: data.action.why || '',
      buttons: [
        { id: `ask:y:${data.id}`, label: 'Approve', style: 'ok' },
        { id: `ask:n:${data.id}`, label: 'Decline', style: 'no' }
      ]
    })
    return
  }
  if (type !== 'note' || data.to !== 'you' || data.from === 'you') return
  const agent = agents.find((a) => a.id === data.from)
  const isMessenger = data.from === d.messenger
  if (!agent || (!isMessenger && agent.discord === 'off')) return
  const kind = { blocker: 'blocker', question: 'question', brief: 'brief' }[data.kind] || 'finding'
  const [first, ...more] = data.says.split('\n')
  notify(kind, {
    repo: data.repo,
    from: isMessenger ? agent.name : `${agent.name}${agent.discord === 'direct' ? '' : ` · via ${nameOf(d.messenger)}`}`,
    title: first.slice(0, 240),
    text: [more.join('\n').trim(), data.evidence?.length ? data.evidence.map((e) => `\`${e}\``).join(' · ') : ''].filter(Boolean).join('\n\n'),
    direct: agent.discord === 'direct',
    replyTo: kind === 'question' || kind === 'blocker' ? { noteId: data.id, agent: data.from } : null
  })
})

/** /status: one line per repo. */
function statusText() {
  const lines = repos().map((repo) => {
    const entry = issuesFor(repo)
    const pid = runnerPid(repo.name)
    const st = pid ? readJson(repoPaths(repo.name).status, {}) : null
    const ready = entry.issues.filter((i) => i.state === 'ready').length
    const waiting = entry.prs.filter((p) => p.pipeline).length
    return `**${shortName(repo.name)}** · ${pid ? st?.state || 'running' : 'stopped'} · ${ready} queued · ${waiting} PR${waiting === 1 ? '' : 's'} waiting`
  })
  const u = planUsage()
  if (!settings().useApiKey && (u.five || u.week)) lines.push(`Plan: 5-hour about ${Math.round(u.five?.estimate || 0)}%, week about ${Math.round(u.week?.estimate || 0)}%`)
  return lines.join('\n') || 'No repos yet.'
}

/** Discord: a request to look into something. Finds the repo, opens a thread, runs the look and answers there. */
async function startLook({ text, repo, channelId, messageId }) {
  const names = repos().map((r) => r.name)
  const guess = repo ? [repo] : guessRepo(text, names)
  const threadId = await openThread(channelId, messageId, text)
  const look = newLook({ text, repo: guess.length === 1 ? guess[0] : '', threadId })
  if (guess.length !== 1) {
    const choices = (guess.length ? guess : names).slice(0, 5)
    await sendTo(threadId, {
      kind: 'look',
      title: 'Which repo?',
      text: guess.length ? 'More than one repo matches.' : 'I could not tell from the message.',
      buttons: choices.map((n) => ({ id: `look:repo:${look.id}:${n}`, label: shortName(n) }))
    })
    return
  }
  await lookRound(look.id, text)
}

async function lookRound(id, question) {
  const look = lookById(id)
  const cap = lookCap()
  await say(look.threadId, `Looking into it in ${shortName(look.repo)} · ${cap.billed ? `cap $${cap.usd.toFixed(2)}` : 'on your plan'}${lookRunning() ? ' · after the one running now' : ''}`)
  try {
    const done = await runLook(id, question)
    // Always answered in its thread: you asked for it.
    await sendTo(look.threadId, answerMessage(done))
  } catch (error) {
    console.error(`Look into it (${look.repo}): ${error.message}`)
    await say(look.threadId, `Could not look into it: ${String(error.message).split('\n')[0]}`)
  }
}

/** A message in one of our threads: more for the look, or the next message of its chat. */
async function threadMessage(threadId, text) {
  const look = lookByThread(threadId)
  if (!look) return
  if (look.chat) return chatInThread(look, text)
  if (!look.repo) return say(threadId, 'Pick the repo with a button above first.')
  return lookRound(look.id, text)
}

/** Sends a chat message and posts the agent's reply to the thread when it is done. */
function chatInThread(look, text) {
  let reply = ''
  let tools = 0
  const message = look.chat ? { sessionId: look.chat, mode: 'code', text } : { repoName: look.repo, mode: 'code', text }
  return new Promise((resolve) => {
    sendMessage(message, (event) => {
      broadcast('chat', event)
      if (event.type === 'start' && !look.chat) setLook(look.id, { chat: event.session })
      if (event.type === 'delta') reply += event.text
      if (event.type === 'tool') tools += 1
      if (event.type === 'done') say(look.threadId, `${reply.trim() || 'Done.'}${tools ? `\n\n_${tools} tool use${tools === 1 ? '' : 's'}${event.costUsd ? ` · ${costText(Number(event.costUsd))}` : ''}_` : ''}`).finally(resolve)
      if (event.type === 'error') say(look.threadId, `The chat stopped: ${event.problem || 'error'}`).finally(resolve)
    }).catch((error) => say(look.threadId, `Could not start the chat: ${error.message}`).finally(resolve))
  })
}

const discordHooks = {
  agents: () => listAgents().filter((a) => !a.broken),
  status: async () => statusText(),
  startRunner: async (name) => {
    await startRunner(findRepo(name))
    return `${shortName(name)} runner started.`
  },
  stopRunner: async (name) => {
    stopRunner(findRepo(name))
    return `${shortName(name)} runner stopped; its running stories went back to the queue.`
  },
  askAgent: (agent, text) => {
    postNote({ from: 'you', to: agent, kind: 'question', says: text })
    return `Asked. ${getAgent(agent)?.name || agent} reads it the next time it wakes${settings().crewEnabled ? '' : ' (the crew is off: run it from the Crew screen)'}.`
  },
  brief: async () => {
    const id = discordSettings().messenger
    runAgent(id, { reason: 'you asked for a brief on Discord', hooks: crewHooks }).catch((error) => console.error(`Brief: ${error.message}`))
    return `${getAgent(id)?.name || id} is writing a brief; it arrives here in a minute or two.`
  },
  decideCrew: (id, approve) => decidePending(id, approve, crewHooks),
  merge: (name, number, by) => outsideHooks.merge(name, number, by),
  hold: (name, number) => holdMerge(findRepo(name), number, 'you, from Discord').then(() => forget(findRepo(name))),
  mergeNow: async (name, number) => {
    mergeSoon(name, number)
    await outsideTick()
  },
  answerNote: ({ noteId, agent }, text) => postNote({ from: 'you', to: agent, kind: 'answer', says: text, re: noteId }),
  threadParent: (channelId) => (lookByThread(channelId) ? discordSettings().channelId : null),
  threadMessage,
  look: startLook,
  lookButton: async (verb, rest, i) => {
    const id = rest[0]
    const look = lookById(id)
    if (!look) throw new Error('That request is gone.')
    if (verb === 'repo') {
      setLook(id, { repo: rest.slice(1).join(':'), status: 'queued' })
      lookRound(id, look.question)
      return `Looking in ${shortName(rest.slice(1).join(':'))}`
    }
    if (verb === 'story') return `Story: ${await lookToStory(id)}`
    if (verb === 'prop') return lookToProposal(id)
    if (verb === 'chat') {
      chatInThread(look, chatOpening(look))
      return 'Chat started: write here to talk to it'
    }
    return null
  }
}

async function discordAction(body) {
  switch (body.action) {
    case 'token':
      saveToken(body.token)
      stopDiscord()
      startDiscord(discordHooks)
      return discordStatus()
    case 'forget':
      stopDiscord('Disconnected; the token is deleted.')
      forgetToken()
      saveSettings({ discord: { ...discordSettings(), enabled: false, userId: '', channelId: '', guildId: '' } })
      return discordStatus()
    case 'pair':
      return { code: startPairing() }
    case 'test':
      await sendTest()
      return { ok: true }
    case 'settings':
      saveSettings({ discord: cleanDiscord(body.discord || {}) })
      refreshCommands()
      return discordSettings()
    default:
      throw new Error('Unknown action.')
  }
}

// ---------------------------------------------------------------- crew

// What crew agents may ask the server to do for them, once their permissions allow it.
const crewHooks = {
  startRunner: (name) => startRunner(findRepo(name)),
  stopRunner: (name) => stopRunner(findRepo(name)),
  // A fix of a broken base branch: started here, it runs on and reports on the board.
  fixBase: (name, agent) =>
    startBaseFix(findRepo(name), agent, {
      chat: (message) => sendMessage(message, (event) => broadcast('chat', event)),
      merge: async (repoName, number, by) => {
        const repo = findRepo(repoName)
        await loadIssues(repo, issuesFor(repo)) // the new pull request is in the list it merges from
        return (await mergePull(repo, Number(number), by)).how
      },
      startRunner: (repoName) => startRunner(findRepo(repoName)),
      note: ({ kind = 'finding', says, evidence = [] }) => postNote({ from: agent.id, to: 'you', kind, repo: name, says, evidence })
    })
}

async function crewAction(body) {
  switch (body.action) {
    case 'save':
      return saveAgent(body.agent || {}, { isNew: Boolean(body.isNew) })
    case 'delete':
      if (!getAgent(body.id)) throw new Error('No such agent.')
      deleteAgent(body.id)
      return { ok: true }
    case 'run':
      // Answers at once; the run shows up in the state when it is done.
      runAgent(body.id, { dryRun: Boolean(body.dryRun), reason: body.dryRun ? 'a dry run you started' : 'you asked it to run', hooks: crewHooks }).catch((error) =>
        console.error(`Crew ${body.id}: ${error.message}`)
      )
      return { started: true }
    case 'switch':
      return saveSettings({ crewEnabled: Boolean(body.on) })
    case 'note':
      return postNote({ from: 'you', to: body.to || 'crew-lead', kind: body.re ? 'answer' : 'question', says: body.says, re: body.re || null })
    case 'close':
      return closeNote(body.id)
    case 'decide':
      return decidePending(body.id, Boolean(body.approve), crewHooks)
    case 'chat': {
      // Answers at once; the reply lands in the chat (and the state) when the agent is done.
      if (!getAgent(body.id)) throw new Error('No such agent.')
      if (chatOf(body.id).busy) throw new Error('It is still answering.')
      chatAgent(body.id, body.text, crewHooks)
        .catch((error) => console.error(`Crew chat ${body.id}: ${error.message}`))
        .finally(pushState)
      return { started: true }
    }
    case 'chat-read':
      return chatOf(String(body.id || ''))
    default:
      throw new Error('Unknown action.')
  }
}

// ---------------------------------------------------------------- http

/** The raw bytes of a request, for audio. */
function readBytes(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('That clip is too long.'))
        req.destroy()
      } else chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

// What Whisper tends to "hear" in a quiet room: never a command.
const PHANTOM = /^\W*(thank you( (so much|very much|for watching))?|thanks( for watching)?|you|bye( bye)?|okay|oh|so|hmm+|um+|uh+|please subscribe|subscribe|\.+)?\W*$/i

/**
 * Something said aloud. `mode` is how the page was listening: 'wake' acts only on what
 * starts with a wake word ("Computer", "Captain to bridge"), 'awake' (just after a bare
 * wake word) and 'ptt' (push to talk) act on anything.
 */
const heardTimes = []
const HEARD_LOG = path.join(HOME, 'voice', 'heard.jsonl')

/** Every utterance and what became of it, kept on this computer, so a miss can be looked into. */
function logHeard(entry) {
  try {
    const lines = existsSync(HEARD_LOG) ? readFileSync(HEARD_LOG, 'utf8').split('\n').filter(Boolean).slice(-299) : []
    lines.push(JSON.stringify({ at: new Date().toISOString(), ...entry }))
    writeFileSync(HEARD_LOG, `${lines.join('\n')}\n`)
  } catch {}
}

/** What the ship and the Holodeck panel said lately, to tell their voices coming back from the captain's. */
function spokenLately() {
  const panel = (holoSession()?.messages || []).filter((m) => m.from !== 'you' && m.text).map((m) => ({ ...m, from: 'ship' }))
  return [...readComms().messages, ...panel]
}

async function heardAloud(pcm, mode) {
  const out = await heardAloudInner(pcm, mode)
  logHeard({ mode, text: out.text, ms: out.ms, seconds: Math.round((pcm.length / 32000) * 10) / 10, outcome: out.heard ? 'acted' : out.awake ? 'woke' : out.echo ? 'echo' : out.paused ? 'paused' : out.text ? 'no wake word' : 'nothing' })
  return out
}

async function heardAloudInner(pcm, mode) {
  // The ship's own names, so Whisper hears "Musicianist", not "musicians".
  const crew = listAgents().filter((a) => !a.broken)
  const hints = ['Captain to bridge', 'Computer', ...repos().map((r) => shortName(r.name)), ...crew.map((a) => a.name), ...crew.map((a) => STATIONS[a.id]), ...holoState().panel.map((m) => m.call)]
  const { text = '', ms = 0 } = await transcribe(pcm, hints)
  if (PHANTOM.test(text)) return { text: '', ms }
  // The ship's own words, back through the speakers: never a command.
  if (echoOf(text, spokenLately())) return { text, ms, heard: false, echo: true }
  // No one gives five spoken commands in twenty seconds: something is feeding the mic. Stop listening.
  const now = Date.now()
  while (heardTimes.length && heardTimes[0] < now - 20_000) heardTimes.shift()
  if (heardTimes.length >= 5) {
    heardTimes.length = 0
    return { text, ms, heard: false, paused: true }
  }
  if (mode === 'wake') {
    const woke = wakeOf(text)
    if (!woke) return { text, ms, heard: false }
    if (!woke.rest || PHANTOM.test(woke.rest)) return { text, ms, heard: false, awake: true }
    if (echoOf(woke.rest, spokenLately())) return { text, ms, heard: false, echo: true }
    heardTimes.push(now)
    return { text, ms, heard: true, reply: await command(woke.rest, { spoken: true }) }
  }
  heardTimes.push(now)
  return { text, ms, heard: true, reply: await command(text, { spoken: true }) }
}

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

// ---------------------------------------------------------------- adding repos

const CLONE_FILE = path.join(HOME, 'clone.json')
const unquote = (text) => String(text || '').trim().replace(/^["']|["']$/g, '').trim()

/** Registers a repo, and writes the starter config into it if it has none. */
function register(dir) {
  const repo = addRepo(dir)
  const file = path.join(repo.path, CONFIG_NAME)
  const wrote = !existsSync(file)
  const starter = wrote ? starterConfig(repo.path) : null
  if (starter) writeFileSync(file, starter.text)
  return { ...repo, wroteConfig: wrote, config: file, kind: starter?.kind ?? null }
}

/** Where clones go by default: the last folder cloned into, else the folder the newest repo sits in. */
function cloneParent() {
  const saved = readJson(CLONE_FILE, {}).parent
  if (saved) return saved
  const list = repos()
  return list.length ? path.dirname(list[list.length - 1].path) : path.join(os.homedir(), 'Projects')
}

let githubCache = null

/** The signed-in account's own repos, newest first. Kept for a minute. */
async function githubRepos(fresh) {
  if (!fresh && githubCache && Date.now() - githubCache.at < 60_000) return githubCache.list
  const out = await ghAsync(os.homedir(), [
    'repo', 'list', '--limit', '300', '--json', 'nameWithOwner,description,isPrivate,isArchived,isFork,updatedAt'
  ])
  const list = JSON.parse(out).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
  githubCache = { at: Date.now(), list }
  return list
}

/** `owner/name` from `owner/name`, an https URL or an ssh URL. */
function repoSpec(text) {
  const s = unquote(text).replace(/\/+$/, '').replace(/\.git$/, '')
  const m = s.match(/^(?:https?:\/\/(?:www\.)?github\.com\/|git@github\.com:)?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/)
  if (!m) throw new Error('Name the repo as owner/name, or paste its GitHub URL.')
  return `${m[1]}/${m[2]}`
}

/** Clones a GitHub repo into a new or empty folder, then registers it like Add does. */
async function cloneRepo(body) {
  const name = repoSpec(body.repo)
  if (repos().some((r) => r.name.toLowerCase() === name.toLowerCase())) throw new Error(`${name} is already in the pipeline.`)
  const raw = unquote(body.dir)
  if (!raw) throw new Error('Choose the folder to clone into.')
  if (!path.isAbsolute(raw)) throw new Error('Give the full path of the folder to clone into.')
  const dir = path.resolve(raw)
  const existed = existsSync(dir)
  if (existed && (!statSync(dir).isDirectory() || readdirSync(dir).length)) {
    throw new Error(`${dir} already has files in it. Choose a new or empty folder.`)
  }
  mkdirSync(path.dirname(dir), { recursive: true })
  const result = await runAsync('gh', ['repo', 'clone', name, dir], { cwd: path.dirname(dir), timeoutMs: 20 * 60_000 })
  if (!result.ok) {
    // Leave nothing half-made behind: remove what the clone created.
    rmSync(dir, { recursive: true, force: true })
    if (existed) mkdirSync(dir, { recursive: true })
    const reason = result.out.trim().split('\n').map((l) => l.trim()).filter(Boolean).pop() || `exit code ${result.code}`
    throw new Error(`Cloning ${name} failed: ${reason}`)
  }
  // A clone of a fork makes the upstream gh's default repo; the pipeline works on the repo that was cloned.
  await runAsync('gh', ['repo', 'set-default', name], { cwd: dir })
  writeJson(CLONE_FILE, { parent: path.dirname(dir) })
  const added = register(dir)
  let labels = true
  try {
    await ensureLabelsAsync(added.path)
  } catch {
    labels = false
  }
  return { ...added, cloned: true, labels }
}

/** Opens the system's folder picker on this machine. Resolves to the chosen folder, or '' when cancelled. */
async function pickFolder(start) {
  if (!isWindows) throw new Error('The folder picker is only on Windows for now. Type the folder instead.')
  // The start folder goes in through the environment, so no path needs quoting inside the script.
  const script = [
    'Add-Type -AssemblyName System.Windows.Forms',
    '$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false }',
    '$dialog = New-Object System.Windows.Forms.FolderBrowserDialog',
    "$dialog.Description = 'Choose the folder to clone into'",
    '$dialog.ShowNewFolderButton = $true',
    'if ($env:AP_START -and (Test-Path -LiteralPath $env:AP_START)) { $dialog.SelectedPath = $env:AP_START }',
    "if ($dialog.ShowDialog($owner) -eq 'OK') { [Console]::Out.Write($dialog.SelectedPath) }"
  ].join('; ')
  const result = await runAsync('powershell.exe', ['-NoProfile', '-STA', '-Command', script], {
    env: { AP_START: start || cloneParent() },
    timeoutMs: 10 * 60_000
  })
  if (!result.ok) throw new Error('The folder picker did not open.')
  return result.stdout.trim()
}

async function api(req, url) {
  return handle(req.method, url, req.method === 'POST' ? await readBody(req) : {})
}

/** Talking to the ship: a command runs the same route its button does, then the page hears of it. */
async function command(text, { spoken = false } = {}) {
  const dispatch = async (pathname, body) => {
    const out = await handle('POST', new URL(pathname, 'http://local'), body)
    pushState()
    return out
  }
  const plain = stripWake(text).toLowerCase().replace(/[.!?]+$/, '').trim()
  // Looking at a past session: "close it" puts it away.
  if (holoState().viewing && /^(close|leave|exit|done with)(?: the| this| that)?(?: past)?(?: session| it| that| one)?$/.test(plain)) {
    viewPast(null, { changed: pushState })
    return { from: 'holodeck', text: 'Closed.', at: new Date().toISOString(), holo: true }
  }
  // Starting, opening or resuming a session is for the ship, even during one.
  const forShip = /^holodeck-/.test(quickMatch(plain, repos().map((r) => ({ name: r.name })))?.id || '')
  // In a Holodeck session, what is said is for the panel, unless it was meant for the ship.
  if (holoSession() && !forShip) {
    const out = await hearHolo(text, { changed: pushState })
    if (!out.ship) {
      pushState()
      return { from: 'holodeck', text: out.said || 'The panel is answering.', at: new Date().toISOString(), holo: true, ...(out.ended ? { view: { screen: 'screen' } } : {}) }
    }
  }
  const officer = getAgent('crew-lead')?.name || 'First officer'
  const ship = shipPicture(state())
  await withChecks(ship)
  const out = await hear(text, {
    ship,
    dispatch,
    officer,
    ask: (said, earlier, ship) => askOfficer(said, earlier, ship, { officer, spoken }).finally(() => pushState())
  })
  pushState()
  return out
}

// repo name -> { at, checks: Map(number -> passing | failing | running | none) }.
// Checks cost GitHub far more than the rest of a pull request, so they are read
// only when comms is spoken to, and at most once a minute for each system.
const checksCache = new Map()

async function withChecks(ship) {
  await Promise.all(
    ship.repos.filter((r) => r.prs.length).map(async (r) => {
      let entry = checksCache.get(r.name)
      if (!entry || Date.now() - entry.at > 60_000) {
        const repo = repos().find((x) => x.name === r.name)
        if (!repo) return
        try {
          const list = JSON.parse(await ghAsync(repo.path, ['pr', 'list', '--state', 'open', '--limit', '30', '--json', 'number,statusCheckRollup']))
          entry = { at: Date.now(), checks: new Map(list.map((pr) => [pr.number, checksOf(pr.statusCheckRollup)])) }
          checksCache.set(r.name, entry)
        } catch {
          return
        }
      }
      for (const pr of r.prs) pr.checks = entry.checks.get(pr.number) || 'unknown'
    })
  )
}

async function handle(method, url, body) {
  const q = url.searchParams
  const route = `${method} ${url.pathname}`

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
      const dir = unquote(body.path)
      if (!dir) throw new Error('Paste the folder of a git repository.')
      if (!existsSync(dir)) throw new Error(`There is no folder ${dir}.`)
      return register(dir)
    }
    case 'GET /api/github/repos':
      return { repos: await githubRepos(q.get('fresh') === '1'), parent: cloneParent(), sep: path.sep }
    case 'POST /api/repos/clone':
      return cloneRepo(body)
    case 'POST /api/pick-folder':
      return { path: await pickFolder(unquote(body.start)) }
    case 'GET /api/branches':
      return remoteBranches(findRepo(url.searchParams.get('repo')))
    case 'POST /api/repos/base': {
      const repo = findRepo(body.repo)
      setRepoBase(repo.name, body.branch)
      pushState()
      return { base: baseSetting(repo.name, await loadRepoConfig(repo.path)) }
    }
    case 'POST /api/repos/apps': {
      // Suggest apps: what detection finds in the repo, and with write, put into its config.
      const repo = findRepo(body.repo)
      if (!body.write) return appsSuggestion(repo.path)
      const added = addAppsToConfig(repo.path)
      // Read the config again now, so Try it and Run main show up at once.
      const cfg = await loadRepoConfig(repo.path)
      appsCache.set(repo.name, { at: Date.now(), apps: appsOf(cfg).map((a) => ({ name: a.name, kind: a.kind, phone: a.phone })), error: '', loading: false })
      pushState()
      return added
    }
    case 'POST /api/repos/remove':
      if (runnerPid(body.repo)) throw new Error('Stop the runner first.')
      removeRepo(findRepo(body.repo).name)
      return {}
    case 'GET /api/release': {
      const repo = findRepo(url.searchParams.get('repo'))
      const rs = await releaseRequired(repo)
      const cfg = await loadRepoConfig(repo.path)
      const base = await baseBranchAsync(repo, cfg)
      return releaseOverview(repo, rs, base)
    }
    case 'GET /api/dependabot': {
      const repo = findRepo(url.searchParams.get('repo'))
      const { rs } = await releaseFor(repo)
      const cfg = await loadRepoConfig(repo.path)
      const base = await baseBranchAsync(repo, cfg)
      return dependabotOverview(repo, rs, base)
    }
    case 'POST /api/dependabot': {
      const repo = findRepo(body.repo)
      const numbers = [].concat(body.numbers ?? body.number).map(Number)
      if (!numbers.length || !numbers.every(Number.isInteger)) throw new Error('Which pull requests?')
      const { rs } = await releaseFor(repo)
      let done = {}
      if (body.action === 'bring') {
        if (!rs) throw new Error(`Release is not set up for this repo, so there is no branch to bring updates to: add release.promoteFrom to its ${CONFIG_NAME}.`)
        done = await startJob(repo, rs, 'deps', rs.promoteFrom, { prs: numbers })
      } else if (body.action === 'close') {
        const why = String(body.why || '').slice(0, 300) || 'Not wanted.'
        for (const n of numbers) await closePull(repo, n, why)
      } else if (body.action === 'story') {
        if (!rs?.promoteFrom) throw new Error('Stories for updates are for repos with release.promoteFrom.')
        done = await storyFor(repo, numbers[0], rs.promoteFrom)
      } else throw new Error('Unknown action.')
      forget(repo)
      pushState()
      return done
    }
    case 'GET /api/release/log': {
      const repo = findRepo(url.searchParams.get('repo'))
      return { text: logTail(jobLog(repo.name, url.searchParams.get('id') || ''), Number(url.searchParams.get('lines')) || 400) }
    }
    case 'POST /api/release': {
      const repo = findRepo(body.repo)
      const rs = await releaseRequired(repo)
      if (body.action === 'gate' || body.action === 'deploy') await startJob(repo, rs, body.action, String(body.branch || ''), { confirm: body.confirm === true })
      else if (body.action === 'cancel') cancelJob(repo, String(body.id))
      else if (body.action === 'promote') {
        if (body.confirm !== true) throw new Error('Promoting needs confirming.')
        const done = await promote(repo, rs)
        forget(repo)
        pushState()
        return done
      } else throw new Error('Unknown action.')
      pushState()
      return {}
    }
    case 'POST /api/runner': {
      const repo = findRepo(body.repo)
      if (body.action === 'start') await startRunner(repo)
      else if (body.action === 'stop') stopRunner(repo)
      else throw new Error('Unknown action.')
      return {}
    }
    case 'GET /api/proposals/board': {
      // A board attached to a proposal, read from the Holodeck design note it was saved in, and only from there.
      const repo = findRepo(url.searchParams.get('repo'))
      const p = proposals(repo.name).find((x) => x.id === url.searchParams.get('id'))
      const board = p?.design?.boards?.[Number(url.searchParams.get('board'))]
      if (!board) throw new Error('That board is not attached to the proposal.')
      const inside = path.resolve(p.design.note || '').startsWith(path.resolve(NOTES_DIR) + path.sep)
      const html = inside ? designBoardHtml(p.design, board) : ''
      if (!html) throw new Error('The drawing is gone from the design note.')
      return { title: board.title, text: board.text || '', html }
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
      const pid = await spawnUnlinked(process.execPath, [BIN, 'scout', '--repo', repo.path], { cwd: repo.path })
      writeJson(file, { ...record, requestedAt: new Date().toISOString(), lastAt: new Date().toISOString(), pid })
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
    case 'GET /api/replays': {
      const repo = findRepo(url.searchParams.get('repo'))
      return { candidates: replayable(repo), replays: replays(repo) }
    }
    case 'POST /api/replays':
      return replayAction(findRepo(body.repo), body)
    case 'POST /api/approvals':
      return decide(findRepo(body.repo), Number(body.number), String(body.action || ''), body.note)
    case 'GET /api/evidence':
      return evidenceState(findRepo(url.searchParams.get('repo')).name)
    case 'POST /api/merge':
      return mergePull(findRepo(body.repo), Number(body.number))
    case 'POST /api/previews':
      return previewAction(body)
    case 'GET /api/previews/screen': {
      // A window app's screen through QEMU's monitor, as a data URL for an <img>.
      const png = await previewScreen(String(q.get('id') || ''), String(q.get('app') || ''))
      return { png: `data:image/png;base64,${png.toString('base64')}`, at: new Date().toISOString() }
    }
    case 'POST /api/previews/type':
      await previewType(String(body.id || ''), String(body.app || ''), String(body.text ?? ''), body.enter !== false)
      return {}
    case 'GET /api/previews/log': {
      const id = String(q.get('id') || '')
      const preview = readPreview(id)
      if (!preview) throw new Error('No such preview.')
      // An app's log by its name; `prepare` is the setup steps' log.
      return { text: previewLog(id, q.get('app') || 'prepare') }
    }
    case 'POST /api/settings': {
      // Discord settings change only through /api/discord, so an old form cannot undo a pairing.
      const { discord, ...rest } = body
      return saveSettings(rest)
    }
    case 'POST /api/plan':
      // Points Claude Code's status line at the tap that saves plan usage, or takes it away.
      if (body.action === 'connect') return { tap: installTap({ replace: Boolean(body.replace) }) }
      if (body.action === 'disconnect') return { tap: removeTap() }
      throw new Error('Unknown action.')
    case 'POST /api/crew':
      return crewAction(body)
    case 'POST /api/command':
      return command(String(body.text || ''))
    case 'POST /api/holodeck/start':
      return startSession({ repo: findRepo(body.repo).name, topic: body.topic, room: body.room, chair: body.chair }, { changed: pushState })
    case 'POST /api/holodeck/room':
      return setRoom({ room: body.room, chair: body.chair }, { changed: pushState })
    case 'POST /api/holodeck/say':
      return hearHolo(String(body.text || ''), { changed: pushState })
    case 'POST /api/holodeck/board':
      return boardAction({ action: body.action, board: body.board, version: body.version, item: body.item }, { changed: pushState })
    case 'POST /api/holodeck/past': {
      // Open a past session read-only, resume it, or close it; by id, or found by system and topic.
      const id = body.id || (body.action === 'close' ? null : findPast({ repo: body.repo, topic: body.topic }).id)
      if (body.action === 'resume') return resumeSession(id, { changed: pushState })
      viewPast(body.action === 'close' ? null : id, { changed: pushState })
      return body.action === 'close' ? { ok: true } : holoState().past.find((p) => p.id === id)
    }
    case 'POST /api/holodeck/end':
      endSession()
      pushState()
      return { ok: true }
    case 'POST /api/holodeck/panel':
      if (body.action === 'remove') removeMember(String(body.id || ''))
      else if (body.action === 'reset') resetPanel()
      else saveMember(body.member || {}, { isNew: Boolean(body.isNew) })
      pushState()
      return holoState().panel
    case 'POST /api/voice':
      // Starting the ears ahead of the first word keeps the first command quick; stopping frees the GPU.
      if (body.action === 'warm') {
        warmEars().catch(() => {})
        return voiceStatus()
      }
      if (body.action === 'stop') {
        stopEars()
        return voiceStatus()
      }
      if (body.action === 'speech') {
        saveSettings({ speech: cleanSpeech(body.speech || {}, settings().speech || {}) })
        return {}
      }
      throw new Error('Unknown action.')
    case 'POST /api/discord':
      return discordAction(body)
    case 'POST /api/automerge': {
      const repo = findRepo(body.repo)
      if (body.action === 'hold') {
        await holdMerge(repo, Number(body.number))
        forget(repo)
        return { ok: true }
      }
      if (body.action === 'now') {
        mergeSoon(repo.name, Number(body.number))
        await outsideTick()
        return { ok: true }
      }
      throw new Error('Unknown action.')
    }
    case 'GET /api/chat/sessions':
      return (await listSessions()).map((session) => ({ ...session, running: isRunning(session.id), terminal: inTerminal(session.id) }))
    case 'GET /api/chat/messages': {
      const id = Number(q.get('session'))
      return { session: await getSession(id), running: isRunning(id), terminal: inTerminal(id), live: liveReply(id), messages: await listMessages(id) }
    }
    case 'POST /api/chat/terminal':
      return openInTerminal(Number(body.session))
    case 'POST /api/chat/send':
      return { session: await startChat({ sessionId: Number(body.session) || null, repoName: String(body.repo || ''), mode: String(body.mode || 'plan'), text: body.text }) }
    case 'GET /api/chat/pr': {
      const session = await getSession(Number(q.get('session')))
      return { pr: session ? chatPullRequest(session) : null }
    }
    case 'POST /api/chat/pr':
      return openPullRequest(Number(body.session), body.title)
    case 'GET /api/env':
      return envInfo(findRepo(q.get('repo')))
    case 'GET /api/env/value': {
      const repo = findRepo(q.get('repo'))
      const cfg = await loadRepoConfig(repo.path)
      const line = envLines(path.join(repo.path, cfg.envFile || '.env')).map((l) => l.match(ENV_LINE)).find((m) => m && m[1] === q.get('key'))
      if (!line) throw new Error('No such key.')
      return { value: envValue(line[2]) }
    }
    case 'POST /api/env':
      return envSet(findRepo(body.repo), body.key, body.remove ? null : String(body.value ?? ''))
    case 'POST /api/issue/close': {
      // "Close as done" on a story the agent found already done.
      const repo = findRepo(body.repo)
      const number = Number(body.issue)
      if (!Number.isInteger(number)) throw new Error('Bad issue number.')
      await ghAsync(repo.path, ['issue', 'close', String(number), '--reason', 'completed', '--comment', 'Closed as already done, as the agent pipeline found.'])
      await ghAsync(repo.path, ['issue', 'edit', String(number), '--remove-label', LABEL.done]).catch(() => {})
      forget(repo)
      return {}
    }
    case 'POST /api/setup/fix':
      return fixSetup(findRepo(body.repo))
    case 'POST /api/chat/stop':
      stopMessage(Number(body.session))
      return {}
    case 'POST /api/chat/delete': {
      const session = await getSession(Number(body.session))
      if (!session) return {}
      if (isRunning(session.id)) throw new Error('Stop the agent first.')
      if (inTerminal(session.id)) throw new Error('The chat is open in a terminal window. Close that first.')
      // Its app runs from its worktree: stop that before the worktree goes.
      const app = previewId(session.repo, null, session.id)
      if (readPreview(app)) await deletePreview(app, 'its chat was deleted')
      removeWorktree(session)
      await deleteSession(session.id)
      return {}
    }
    default:
      throw Object.assign(new Error('Not found.'), { status: 404 })
  }
}

/**
 * With background false the server only serves the UI, with no chat pickup, preview sweep,
 * releases, crew, auto-merge or Discord: for a second copy beside the real one (a branch of
 * the UI on another port), so those jobs do not run twice.
 */
export function startServer({ port = 4317, open = true, background = true } = {}) {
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
    if (req.method === 'GET' && (url.pathname === '/docs' || url.pathname.startsWith('/docs/'))) {
      // The site in the repo's docs folder: the index, designs/ and tour/ pages, and assets/ stylesheets, nothing else
      if (url.pathname === '/docs') { res.writeHead(302, { Location: '/docs/' }); return res.end() }
      const rest = url.pathname.slice('/docs/'.length)
      const page = rest === '' ? 'index.html' : rest === 'designs/' ? 'designs/index.html' : /^(designs|tour)\/[a-z0-9-]+\.html$|^assets\/[a-z0-9-]+\.css$/.test(rest) ? rest : null
      const file = page && path.join(DOCS, page)
      if (!file || !existsSync(file)) return send(404, 'text/plain', 'Not found')
      return send(200, page.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/html; charset=utf-8', readFileSync(file, 'utf8'))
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

    if (req.method === 'POST' && url.pathname === '/api/voice/say') {
      // Speech for the page to play: who says it decides the voice (or a voice to try, from the picker).
      try {
        const body = await readBody(req)
        const speech = speechSettings(settings().speech)
        const pick = body.try ? cleanSpeech({ cast: { trial: body.try } }).cast.trial : voiceFor(String(body.who || 'ship'), speech)
        const wav = await synthesize(String(body.text || '').slice(0, 1500), pick.voice, pick.speaker, pick.rate)
        res.writeHead(200, { 'Content-Type': 'audio/wav', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
        return res.end(wav)
      } catch (error) {
        return send(400, 'application/json', JSON.stringify({ error: error.message }))
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/voice/hear') {
      try {
        const pcm = await readBytes(req, 16000 * 2 * 30)
        return send(200, 'application/json', JSON.stringify(await heardAloud(pcm, String(url.searchParams.get('mode') || 'wake'))))
      } catch (error) {
        return send(400, 'application/json', JSON.stringify({ error: error.message }))
      }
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
  if (background) {
    // Chats answer in processes of their own: pick up the ones still answering from before a restart.
    resumeChats((event) => broadcast('chat', event)).catch(() => {})
    // Previews of pull requests that were merged or closed (on GitHub too) are deleted.
    const sweep = () =>
      sweepPreviews(async (repo, n) => JSON.parse(await ghAsync(repo.path, ['pr', 'view', String(n), '--json', 'state'])).state)
        .then((gone) => gone.length && console.log(`Deleted previews of merged or closed pull requests: ${gone.join(', ')}`))
        .catch(() => {})
    setInterval(sweep, 5 * 60 * 1000).unref()
    // Releases start only from the UI; this rereads their settings and tidies up after dead jobs.
    let releaseBusy = false
    const releases = () => {
      if (releaseBusy) return
      releaseBusy = true
      releaseTick()
        .catch((error) => console.error(`Release: ${error.message}`))
        .finally(() => (releaseBusy = false))
    }
    setInterval(releases, 30_000).unref()
    setTimeout(releases, 3_000).unref()
    // The crew: one look a minute; it wakes at most one agent, and only when switched on.
    clearStaleRun(pidAlive)
    seedCrew()
    setInterval(() => crewTick(crewHooks).catch((error) => console.error(`Crew: ${error.message}`)), 60_000).unref()
    // Auto-merge, and what goes out to Discord.
    setInterval(outsideTick, 60_000).unref()
    setTimeout(outsideTick, 25_000).unref()
    startDiscord(discordHooks)
    setTimeout(sweep, 20_000).unref()
  } else {
    console.log('Background jobs are off (--no-background): no crew, auto-merge, Discord, releases, chat pickup or preview sweeps here.')
  }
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
