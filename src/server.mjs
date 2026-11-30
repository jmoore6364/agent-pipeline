// Local web UI: queue stories, start and stop runners, watch runs, set caps.
//
// It listens on 127.0.0.1 only. Because its buttons spend usage and edit
// GitHub issues, every API call must carry a token that only the served page
// knows, and the Host header must be this server. That stops another website
// open in the same browser from driving it.

import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CONFIG_NAME, LABEL, PIPELINE_BRANCH, acceptanceCriteria, addRepo, ensureLabels, ghAsync, isWindows, killTree,
  loadRepoConfig, mergePr, readJson, removeRepo, repoPaths, repos, run, runnerPid, saveSettings, setLabel, settings, spentToday, subIssueCounts,
  subIssueCountsArgs, swapLabel, tail, taskListRefs, writeJson
} from './core.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BIN = path.resolve(HERE, '..', 'bin', 'agent-pipeline.mjs')
const TOKEN = randomBytes(24).toString('hex')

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

/** The Merge button: merges one of the pipeline's open pull requests with the repo's merge method. */
async function mergePull(repo, number) {
  const entry = issueCache.get(repo.name)
  if (!entry?.prs.some((pr) => pr.number === number)) throw new Error('That is not an open pull request from the pipeline.')
  const cfg = await loadRepoConfig(repo.path)
  const how = await mergePr(repo.path, number, cfg.mergeMethod || 'squash')
  if (how === 'merged') entry.prs = entry.prs.filter((pr) => pr.number !== number)
  forget(repo)
  return { how }
}

function state() {
  return {
    settings: settings(),
    today: spentToday(),
    repos: repos().map((repo) => {
      const paths = repoPaths(repo.name)
      const pid = runnerPid(repo.name)
      const { issues, prs, error, at } = issuesFor(repo)
      return {
        ...repo,
        configFound: existsSync(path.join(repo.path, CONFIG_NAME)),
        runnerPid: pid,
        status: pid ? readJson(paths.status, {}) : null,
        log: existsSync(paths.log) ? tail(readFileSync(paths.log, 'utf8').slice(-20_000), 14) : '',
        issues,
        prs,
        issuesLoaded: at > 0,
        error,
        runs: runsFor(repo)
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
    case 'POST /api/repos':
      return addRepo(String(body.path || ''))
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
    case 'POST /api/queue':
      await queueIssue(findRepo(body.repo), Number(body.issue), Boolean(body.queued))
      return {}
    case 'POST /api/merge':
      return mergePull(findRepo(body.repo), Number(body.number))
    case 'POST /api/settings':
      return saveSettings(body)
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

    if (req.method === 'GET' && url.pathname === '/') {
      const html = readFileSync(path.join(HERE, 'ui.html'), 'utf8').replace('__TOKEN__', TOKEN)
      return send(200, 'text/html; charset=utf-8', html)
    }
    if (!url.pathname.startsWith('/api/')) return send(404, 'text/plain', 'Not found')
    if (req.headers['x-pipeline-token'] !== TOKEN) return send(403, 'application/json', '{"error":"Reload the page."}')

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
