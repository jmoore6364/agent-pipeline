// Previews: a repo's apps, launched from a pull request's branch or from the
// main checkout, so a person can try a change before merging it.
//
// Each preview is one process of its own (`agent-pipeline preview`), which
// makes the worktree, sets it up, starts the repo's apps and watches them. Its
// record lives in ~/.agent-pipeline/previews/<id>/preview.json beside the
// apps' logs, so the UI can be closed and reopened while apps keep running.

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { HOME, killTree, loadRepoConfig, pidAlive, readJson, repos, run, writeJson } from './core.mjs'

export const PREVIEWS = path.join(HOME, 'previews')
export const MAX_RUNNING = 3
export const IDLE_HOURS = 2
const FIRST_PORT = 4400

// ---------------------------------------------------------------- records

const repoSlug = (name) => name.replace(/[^A-Za-z0-9]+/g, '_')

/** One preview per repo and source: `owner_repo--pr-12` or `owner_repo--main`. */
export const previewId = (repoName, pr) => `${repoSlug(repoName)}--${pr ? `pr-${Number(pr)}` : 'main'}`

const ID = /^[A-Za-z0-9_]+--(pr-\d+|main)$/
export function previewDir(id) {
  if (!ID.test(id)) throw new Error('Bad preview id.')
  return path.join(PREVIEWS, id)
}

export const readPreview = (id) => readJson(path.join(previewDir(id), 'preview.json'), null)

export function updatePreview(id, patch) {
  const file = path.join(previewDir(id), 'preview.json')
  const next = { ...readJson(file, {}), ...patch, updatedAt: new Date().toISOString() }
  writeJson(file, next)
  return next
}

export const appLog = (id, name) => path.join(previewDir(id), `${String(name).replace(/[^A-Za-z0-9]+/g, '-')}.log`)

const live = (p) => p && ['starting', 'running'].includes(p.status) && pidAlive(Number(p.pid))

/** Every preview, with a record that says running but whose process is gone shown as stopped. */
export function listPreviews() {
  if (!existsSync(PREVIEWS)) return []
  const all = []
  for (const id of readdirSync(PREVIEWS)) {
    if (!ID.test(id)) continue
    const p = readPreview(id)
    if (!p) continue
    if (['starting', 'running'].includes(p.status) && !pidAlive(Number(p.pid))) {
      Object.assign(p, { status: p.status === 'starting' ? 'failed' : 'stopped', error: p.error || (p.status === 'starting' ? 'The preview process ended before the app was up.' : ''), reason: p.reason || 'its process ended' })
      p.apps = (p.apps || []).map((a) => ({ ...a, status: 'stopped' }))
    }
    all.push(p)
  }
  return all.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)))
}

// ---------------------------------------------------------------- ports and addresses

function portFree(port, host) {
  return new Promise((resolve) => {
    const server = net.createServer()
    server.once('error', () => resolve(false))
    server.listen(port, host, () => server.close(() => resolve(true)))
  })
}

/** A port from 4400 up that nothing listens on and no other preview has taken. */
export async function freePort(taken = new Set()) {
  for (const p of listPreviews()) if (live(p)) for (const a of p.apps || []) taken.add(a.port)
  for (let port = FIRST_PORT; port < FIRST_PORT + 500; port++) {
    if (taken.has(port)) continue
    if ((await portFree(port, '0.0.0.0')) && (await portFree(port, '127.0.0.1'))) {
      taken.add(port)
      return port
    }
  }
  throw new Error('No free port between 4400 and 4900.')
}

/** True once something answers on the port. */
export function portAnswers(port) {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1')
    socket.setTimeout(1500)
    socket.once('connect', () => (socket.destroy(), resolve(true)))
    socket.once('error', () => resolve(false))
    socket.once('timeout', () => (socket.destroy(), resolve(false)))
  })
}

/** This computer's address on the local network, for a phone on the same Wi-Fi. */
export function lanAddress() {
  const virtual = /vEthernet|VirtualBox|VMware|WSL|Hyper-V|Loopback|docker|vbox|utun|tailscale|zerotier/i
  const candidates = []
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    if (virtual.test(name)) continue
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) candidates.push(a.address)
  }
  const home = candidates.find((a) => /^(192\.168|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a))
  return home || candidates[0] || null
}

// ---------------------------------------------------------------- config

/** The apps a repo's config lists, with defaults filled in. */
export function appsOf(cfg) {
  return (cfg.apps || []).map((app, i) => {
    const kind = app.kind === 'expo' ? 'expo' : 'web'
    return {
      name: String(app.name || `App ${i + 1}`),
      kind,
      run: app.run || (kind === 'expo' ? 'npx expo start --port {port} --lan' : ''),
      url: app.url || 'http://localhost:{port}',
      ready: app.ready || null,
      env: app.env || {},
      cwd: app.cwd || '',
      prepare: app.prepare || [],
      phone: kind === 'expo' || Boolean(app.phone)
    }
  })
}

/** Fills {port}, {host}, {url}, {lanUrl}, {repo} and {worktree} into a string. */
export const fill = (text, vars) => String(text).replace(/\{(\w+)\}/g, (all, key) => (key in vars ? String(vars[key]) : all))

export function parseEnv(text) {
  const env = {}
  for (const match of text.matchAll(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/gm)) {
    env[match[1]] = match[2].trim().replace(/^(['"])(.*)\1$/, '$2')
  }
  return env
}

const envOf = (dir, cfg) => {
  const file = cfg.envFile && path.join(dir, cfg.envFile)
  return file && existsSync(file) ? parseEnv(readFileSync(file, 'utf8')) : {}
}

/** The scratch database a worktree uses, by the repo's `scratchDatabases.of`, or null. */
function scratchOf(dir, cfg) {
  if (!cfg.scratchDatabases?.of) return null
  try {
    return cfg.scratchDatabases.of(envOf(dir, cfg)) || null
  } catch {
    return null
  }
}

function dropScratch(repo, cfg, name) {
  cfg.scratchDatabases.drop({ env: envOf(repo.path, cfg), repoDir: repo.path }, name)
}

/** Drops the scratch database a worktree's env file points at, if the repo says how. Returns its name. */
export function dropWorktreeScratch(repo, cfg, dir) {
  const db = cfg.scratchDatabases?.drop ? scratchOf(dir, cfg) : null
  if (db && db !== scratchOf(repo.path, cfg)) dropScratch(repo, cfg, db)
  return db
}

// ---------------------------------------------------------------- launch, stop, delete

const sleep = (s) => new Promise((resolve) => setTimeout(resolve, s * 1000))

/**
 * Starts a preview process. A preview of the same source that is running is
 * restarted. At most MAX_RUNNING run at once.
 */
export async function launchPreview(bin, repo, pr) {
  const cfg = await loadRepoConfig(repo.path)
  if (!appsOf(cfg).length) throw new Error(`${repo.name} lists no apps. Add an apps list to its agent-pipeline.config.mjs.`)
  const id = previewId(repo.name, pr)
  const others = listPreviews().filter((p) => p.id !== id && live(p))
  if (others.length >= MAX_RUNNING) {
    throw new Error(`${others.length} previews are running already. Stop one first (the most is ${MAX_RUNNING}).`)
  }
  const old = readPreview(id)
  if (live(old)) await stopPreview(id, 'restarted')
  mkdirSync(previewDir(id), { recursive: true })
  const child = spawn(process.execPath, [bin, 'preview', '--repo', repo.path, ...(pr ? ['--pr', String(pr)] : [])], {
    cwd: repo.path,
    detached: true,
    stdio: 'ignore',
    windowsHide: true
  })
  child.unref()
  const now = new Date().toISOString()
  return updatePreview(id, {
    id,
    repo: repo.name,
    repoPath: repo.path,
    source: pr ? 'pr' : 'main',
    pr: pr ? Number(pr) : null,
    title: old?.title || (pr ? `Pull request #${pr}` : 'The base branch'),
    status: 'starting',
    stage: 'starting',
    reason: '',
    error: '',
    pid: child.pid,
    startedAt: now,
    lastUsedAt: now,
    readyAt: null,
    stoppedAt: null,
    apps: []
  })
}

async function waitDead(pid, seconds = 15) {
  for (let i = 0; i < seconds * 4 && pidAlive(pid); i++) await sleep(0.25)
}

export async function stopPreview(id, reason = 'stopped by you') {
  const p = readPreview(id)
  if (!p) return null
  const pid = Number(p.pid)
  // Marked first, so the process does not record its own end as a crash.
  updatePreview(id, { status: 'stopped', reason, stage: '', stoppedAt: new Date().toISOString(), apps: (p.apps || []).map((a) => ({ ...a, status: 'stopped' })) })
  if (pidAlive(pid)) {
    killTree(pid)
    await waitDead(pid)
  }
  return readPreview(id)
}

function removeTree(repoPath, dir) {
  if (!existsSync(dir)) return
  if (!run('git', ['worktree', 'remove', '--force', dir], { cwd: repoPath }).ok) {
    // Windows holds files a moment after the process that used them ends.
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 750 })
    run('git', ['worktree', 'prune'], { cwd: repoPath })
  }
}

/** Stops a preview and deletes what it made: its worktree, its scratch database and its record. */
export async function deletePreview(id, reason = 'deleted by you') {
  const p = readPreview(id)
  if (!p) return { deleted: [] }
  await stopPreview(id, reason)
  const deleted = []
  const repo = repos().find((r) => r.name === p.repo)
  if (p.worktree && repo && existsSync(p.worktree)) {
    const cfg = await loadRepoConfig(repo.path)
    try {
      const db = dropWorktreeScratch(repo, cfg, p.worktree)
      if (db) deleted.push(`database ${db}`)
    } catch (error) {
      deleted.push(`its database could not be dropped: ${error.message.split('\n')[0]}`)
    }
    removeTree(repo.path, p.worktree)
    deleted.push(`worktree ${p.worktree}`)
  }
  rmSync(previewDir(id), { recursive: true, force: true, maxRetries: 5, retryDelay: 500 })
  return { deleted }
}

export function touchPreview(id) {
  const p = readPreview(id)
  if (p) updatePreview(id, { lastUsedAt: new Date().toISOString() })
}

export function previewLog(id, name) {
  const file = appLog(id, name)
  if (!existsSync(file)) return ''
  const text = readFileSync(file, 'utf8')
  return text.length > 60_000 ? text.slice(-60_000) : text
}

// ---------------------------------------------------------------- merged pull requests

/** Deletes previews whose pull request was merged or closed. `prState(repo, n)` answers MERGED, CLOSED or OPEN. */
export async function sweepPreviews(prState) {
  const gone = []
  for (const p of listPreviews().filter((x) => x.pr)) {
    const repo = repos().find((r) => r.name === p.repo)
    if (!repo) continue
    let stateNow
    try {
      stateNow = await prState(repo, p.pr)
    } catch {
      continue
    }
    if (stateNow === 'MERGED' || stateNow === 'CLOSED') {
      await deletePreview(p.id, `pull request ${stateNow.toLowerCase()}`)
      gone.push(`${p.repo} #${p.pr}`)
    }
  }
  return gone
}

// ---------------------------------------------------------------- clean up

function worktreeRootOf(repo, cfg) {
  return path.resolve(repo.path, cfg.worktreeRoot || `../${path.basename(repo.path)}-agents`)
}

function worktreePaths(repoPath) {
  const out = run('git', ['worktree', 'list', '--porcelain'], { cwd: repoPath })
  if (!out.ok) return []
  return out.stdout.split('\n').filter((l) => l.startsWith('worktree ')).map((l) => path.resolve(l.slice(9).trim()))
}

/**
 * What a clean up would remove, without removing anything: running previews,
 * preview worktrees (with their databases), and scratch databases that no
 * worktree uses any more. Never the main checkout, its database, or a worktree
 * an agent has.
 */
export async function cleanupPlan() {
  const previews = listPreviews()
  const plan = { previews: [], worktrees: [], databases: [], notes: [] }
  for (const p of previews) {
    plan.previews.push({ id: p.id, repo: p.repo, label: p.pr ? `#${p.pr} ${p.title}` : `${p.branch || 'base branch'} preview`, running: p.status === 'running' || p.status === 'starting', worktree: p.worktree || null })
  }
  for (const repo of repos()) {
    let cfg
    try {
      cfg = await loadRepoConfig(repo.path)
    } catch (error) {
      plan.notes.push(`${repo.name}: its config did not load (${error.message.split('\n')[0]}), so it was left alone.`)
      continue
    }
    const root = worktreeRootOf(repo, cfg)
    const known = new Set(previews.filter((p) => p.worktree).map((p) => path.resolve(p.worktree)))
    const strays = existsSync(root)
      ? readdirSync(root).filter((n) => n.startsWith('preview-')).map((n) => path.join(root, n)).filter((d) => !known.has(path.resolve(d)) && statSync(d).isDirectory())
      : []
    for (const dir of strays) plan.worktrees.push({ repo: repo.name, path: dir, database: scratchOf(dir, cfg) })

    if (!cfg.scratchDatabases?.list) continue
    // A database is in use while any worktree other than a preview's points at it, or it is the main checkout's.
    const leaving = new Set([...known, ...strays.map((d) => path.resolve(d))].filter((d) => d.startsWith(path.resolve(root))))
    const inUse = new Set()
    for (const dir of worktreePaths(repo.path)) {
      if (leaving.has(dir)) continue
      const db = scratchOf(dir, cfg)
      if (db) inUse.add(db)
    }
    const mainDb = scratchOf(repo.path, cfg)
    if (mainDb) inUse.add(mainDb)
    const previewDbs = new Set([...plan.previews.filter((p) => p.repo === repo.name && p.worktree).map((p) => scratchOf(p.worktree, cfg)), ...plan.worktrees.filter((w) => w.repo === repo.name).map((w) => w.database)].filter(Boolean))
    let all = []
    try {
      all = cfg.scratchDatabases.list({ env: envOf(repo.path, cfg), repoDir: repo.path }) || []
    } catch (error) {
      plan.notes.push(`${repo.name}: could not list its scratch databases (${error.message.split('\n')[0]}).`)
    }
    for (const name of all) if (!inUse.has(name) && !previewDbs.has(name)) plan.databases.push({ repo: repo.name, name })
  }
  return plan
}

/** Does what cleanupPlan describes. Returns what it removed and anything it could not. */
export async function cleanup() {
  const plan = await cleanupPlan()
  const done = []
  const failed = []
  for (const p of plan.previews) {
    try {
      const { deleted } = await deletePreview(p.id, 'cleaned up')
      done.push(`preview ${p.repo} ${p.label}`, ...deleted)
    } catch (error) {
      failed.push(`preview ${p.repo} ${p.label}: ${error.message.split('\n')[0]}`)
    }
  }
  for (const w of plan.worktrees) {
    const repo = repos().find((r) => r.name === w.repo)
    try {
      const cfg = await loadRepoConfig(repo.path)
      const db = dropWorktreeScratch(repo, cfg, w.path)
      if (db) done.push(`database ${db}`)
      removeTree(repo.path, w.path)
      done.push(`worktree ${w.path}`)
    } catch (error) {
      failed.push(`worktree ${w.path}: ${error.message.split('\n')[0]}`)
    }
  }
  for (const d of plan.databases) {
    const repo = repos().find((r) => r.name === d.repo)
    try {
      dropScratch(repo, await loadRepoConfig(repo.path), d.name)
      done.push(`database ${d.name}`)
    } catch (error) {
      failed.push(`database ${d.name}: ${error.message.split('\n')[0]}`)
    }
  }
  return { done, failed, notes: plan.notes }
}
