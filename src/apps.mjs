// Previews: a repo's apps, launched from a pull request's branch or from the
// main checkout, so a person can try a change before merging it.
//
// Each preview is one process of its own (`agent-pipeline preview`), which
// makes the worktree, sets it up, starts the repo's apps and watches them. Its
// record lives in ~/.agent-pipeline/previews/<id>/preview.json beside the
// apps' logs, so the UI can be closed and reopened while apps keep running.

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { HOME, killTree, loadRepoConfig, pidAlive, readJson, repos, run, spawnUnlinked, writeJson } from './core.mjs'

export const PREVIEWS = path.join(HOME, 'previews')
export const MAX_RUNNING = 3
export const IDLE_HOURS = 2
const FIRST_PORT = 4400

// ---------------------------------------------------------------- records

const repoSlug = (name) => name.replace(/[^A-Za-z0-9]+/g, '_')

/** One preview per repo and source: `owner_repo--pr-12`, `owner_repo--chat-3` or `owner_repo--main`. */
export const previewId = (repoName, pr, chat) =>
  `${repoSlug(repoName)}--${chat ? `chat-${Number(chat)}` : pr ? `pr-${Number(pr)}` : 'main'}`

const ID = /^[A-Za-z0-9_]+--(pr-\d+|chat-\d+|main)$/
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
    // A machine without IPv6 cannot listen on ::1 at all: that address is not in use.
    server.once('error', (error) => resolve(host === '::1' && error.code !== 'EADDRINUSE' && error.code !== 'EACCES'))
    server.listen(port, host, () => server.close(() => resolve(true)))
  })
}

/** A port from 4400 up that nothing listens on and no other preview has taken. */
export async function freePort(taken = new Set()) {
  for (const p of listPreviews()) if (live(p)) for (const a of p.apps || []) taken.add(a.port)
  for (let port = FIRST_PORT; port < FIRST_PORT + 500; port++) {
    if (taken.has(port)) continue
    // Apps listen on localhost, which is ::1 on some machines and 127.0.0.1 on others.
    if ((await portFree(port, '0.0.0.0')) && (await portFree(port, '127.0.0.1')) && (await portFree(port, '::1'))) {
      taken.add(port)
      return port
    }
  }
  throw new Error('No free port between 4400 and 4900.')
}

/** True once something answers on the port, on either loopback address. */
export async function portAnswers(port) {
  return (await answersOn(port, '127.0.0.1')) || answersOn(port, '::1')
}

function answersOn(port, host) {
  return new Promise((resolve) => {
    const socket = net.connect(port, host)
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
    // window: a desktop window on this computer (an OS in QEMU, say), with no page to open.
    const kind = app.kind === 'expo' ? 'expo' : app.kind === 'window' ? 'window' : 'web'
    return {
      name: String(app.name || `App ${i + 1}`),
      kind,
      run: app.run || (kind === 'expo' ? 'npx expo start --port {port} --lan' : ''),
      url: kind === 'window' ? '' : app.url || 'http://localhost:{port}',
      ready: app.ready || null,
      env: app.env || {},
      cwd: app.cwd || '',
      prepare: app.prepare || [],
      phone: kind === 'expo' || Boolean(app.phone),
      // QEMU's monitor listens on {port}: the UI can then show its screen and type into it.
      monitor: kind === 'window' && Boolean(app.monitor)
    }
  })
}

// ---------------------------------------------------------------- QEMU's monitor

/** Sends commands to a QEMU monitor on the port, one at a time, each after its prompt. Resolves to what it printed. */
function monitor(port, commands, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1')
    const queue = [...commands]
    let out = ''
    let seenPrompts = 0
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error('QEMU\'s monitor did not answer.'))
    }, timeoutMs)
    socket.setEncoding('utf8')
    socket.on('data', (chunk) => {
      out += chunk
      const prompts = (out.match(/\(qemu\) /g) || []).length
      if (prompts > seenPrompts) {
        seenPrompts = prompts
        const next = queue.shift()
        if (next === undefined) {
          clearTimeout(timer)
          // destroy, not end: QEMU keeps its side open, which would hold the socket forever.
          socket.destroy()
          resolve(out)
        } else socket.write(`${next}\n`)
      }
    })
    socket.on('error', (error) => {
      clearTimeout(timer)
      reject(new Error(`Could not reach QEMU's monitor on port ${port}: ${error.message}`))
    })
  })
}

function runningWindowApp(id, name) {
  const p = readPreview(id)
  if (!live(p) || p.status !== 'running') throw new Error('That preview is not running.')
  const app = (p.apps || []).find((a) => a.name === name)
  if (!app?.monitor) throw new Error(`${name} has no QEMU monitor (monitor: true in the config).`)
  return app
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
const crc32 = (buf) => {
  let c = 0xffffffff
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/** A binary PPM (P6, what QEMU's screendump writes) as a PNG. */
export function ppmToPng(ppm) {
  let at = 0
  const fields = []
  while (fields.length < 4) {
    while (/\s/.test(String.fromCharCode(ppm[at]))) at++
    if (ppm[at] === 0x23) {
      while (ppm[at] !== 0x0a) at++
      continue
    }
    let word = ''
    while (!/\s/.test(String.fromCharCode(ppm[at]))) word += String.fromCharCode(ppm[at++])
    fields.push(word)
  }
  at++ // the one whitespace after the header
  const [magic, width, height] = [fields[0], Number(fields[1]), Number(fields[2])]
  if (magic !== 'P6' || Number(fields[3]) !== 255) throw new Error('Not a screendump QEMU would write.')
  const raw = Buffer.alloc((width * 3 + 1) * height)
  for (let y = 0; y < height; y++) ppm.copy(raw, y * (width * 3 + 1) + 1, at + y * width * 3, at + (y + 1) * width * 3)
  const chunk = (type, data) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const body = Buffer.concat([Buffer.from(type), data])
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(body))
    return Buffer.concat([len, body, crc])
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8 // bit depth
  header[9] = 2 // RGB
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}

/** What a window app's screen shows now, as a PNG, through QEMU's monitor. */
export async function previewScreen(id, name) {
  const app = runningWindowApp(id, name)
  const file = path.join(previewDir(id), `${String(name).replace(/[^A-Za-z0-9]+/g, '-')}.ppm`)
  rmSync(file, { force: true })
  await monitor(app.port, [`screendump ${file}`])
  for (let i = 0; i < 40 && !existsSync(file); i++) await sleep(0.1)
  if (!existsSync(file)) throw new Error('QEMU did not write the screen.')
  await sleep(0.2) // let it finish writing
  touchPreview(id)
  return ppmToPng(readFileSync(file))
}

// QEMU's key names for what a US keyboard types.
const PLAIN = { ' ': 'spc', '-': 'minus', '=': 'equal', '[': 'bracket_left', ']': 'bracket_right', '\\': 'backslash', ';': 'semicolon', "'": 'apostrophe', ',': 'comma', '.': 'dot', '/': 'slash', '`': 'grave_accent', '\t': 'tab' }
const SHIFTED = { '!': '1', '@': '2', '#': '3', $: '4', '%': '5', '^': '6', '&': '7', '*': '8', '(': '9', ')': '0', _: 'minus', '+': 'equal', '{': 'bracket_left', '}': 'bracket_right', '|': 'backslash', ':': 'semicolon', '"': 'apostrophe', '<': 'comma', '>': 'dot', '?': 'slash', '~': 'grave_accent' }

export function keysFor(text) {
  return [...String(text)].map((ch) => {
    if (/[a-z0-9]/.test(ch)) return ch
    if (/[A-Z]/.test(ch)) return `shift-${ch.toLowerCase()}`
    if (PLAIN[ch]) return PLAIN[ch]
    if (SHIFTED[ch]) return `shift-${SHIFTED[ch]}`
    if (ch === '\n') return 'ret'
    throw new Error(`Cannot type "${ch}" into QEMU.`)
  })
}

/** Types text into a window app through QEMU's monitor, then Enter unless `enter` is false. */
export async function previewType(id, name, text, enter = true) {
  const app = runningWindowApp(id, name)
  const keys = [...keysFor(String(text).slice(0, 500)), ...(enter ? ['ret'] : [])]
  if (!keys.length) return
  await monitor(app.port, keys.map((k) => `sendkey ${k}`), 15_000 + keys.length * 200)
  touchPreview(id)
}

/** Fills {port}, {host}, {url}, {lanUrl}, {repo} and {worktree} into a string. */
// {port}, and {port:Backend} for an app started before this one. Anything unknown is left as it is.
export const fill = (text, vars) => String(text).replace(/\{(\w+(?::[^{}\s][^{}]*)?)\}/g, (all, key) => (key in vars ? String(vars[key]) : all))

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
export async function launchPreview(bin, repo, pr, chat = null) {
  const cfg = await loadRepoConfig(repo.path)
  if (!appsOf(cfg).length) throw new Error(`${repo.name} lists no apps. Add an apps list to its agent-pipeline.config.mjs.`)
  if (chat) pr = null
  const id = previewId(repo.name, pr, chat)
  const others = listPreviews().filter((p) => p.id !== id && live(p))
  if (others.length >= MAX_RUNNING) {
    throw new Error(`${others.length} previews are running already. Stop one first (the most is ${MAX_RUNNING}).`)
  }
  const old = readPreview(id)
  if (live(old)) await stopPreview(id, 'restarted')
  mkdirSync(previewDir(id), { recursive: true })
  const source = chat ? ['--chat', String(chat)] : pr ? ['--pr', String(pr)] : []
  // Not a child of the UI server, so stopping the server (or its process tree) leaves the preview running.
  const pid = await spawnUnlinked(process.execPath, [bin, 'preview', '--repo', repo.path, ...source], { cwd: repo.path })
  const now = new Date().toISOString()
  return updatePreview(id, {
    id,
    repo: repo.name,
    repoPath: repo.path,
    source: chat ? 'chat' : pr ? 'pr' : 'main',
    pr: pr ? Number(pr) : null,
    chat: chat ? Number(chat) : null,
    title: old?.title || (chat ? `Chat ${chat}` : pr ? `Pull request #${pr}` : 'The base branch'),
    status: 'starting',
    stage: 'starting',
    reason: '',
    error: '',
    pid,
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
  // A chat's preview runs in the chat's own worktree, which stays with the chat.
  if (p.worktree && repo && existsSync(p.worktree) && p.source !== 'chat') {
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

// ---------------------------------------------------------------- a chat's app

/** A chat's session and repo, for running its app from its worktree. */
export async function chatOf(chatId) {
  const { getSession } = await import('./db.mjs')
  const session = await getSession(Number(chatId))
  if (!session) throw new Error(`There is no chat ${chatId}.`)
  const repo = repos().find((r) => r.name === session.repo)
  if (!repo) throw new Error(`${session.repo} is no longer in the pipeline.`)
  if (!session.worktree || !existsSync(session.worktree)) {
    throw new Error(`Chat ${chatId} has no worktree yet. It is made the first time the agent works in code mode.`)
  }
  return { session, repo }
}

const plain = (text) => String(text || '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
const lastLines = (text, n) => plain(text).trimEnd().split('\n').slice(-n).join('\n')

/**
 * `agent-pipeline app --chat N`, for a chat's agent: starts (or restarts) the
 * app from the chat's worktree, waits until it is up or has failed, loads each
 * web app's page, and prints what happened with the end of each app's log.
 * `status` reports on the running app without restarting it; `stop` stops it.
 * Resolves to true when every page loaded.
 */
export async function chatApp(bin, chatId, { stop = false, status = false, paths = [] } = {}, print = console.log) {
  const { session, repo } = await chatOf(chatId)
  const id = previewId(repo.name, null, chatId)
  if (stop) {
    await stopPreview(id, 'stopped by the agent')
    print(`Chat ${chatId}'s app is stopped.`)
    return true
  }
  if (!status || !readPreview(id)) await launchPreview(bin, repo, null, chatId)
  print(`Chat ${chatId}'s app, run from ${session.worktree}`)

  const deadline = Date.now() + 9 * 60_000
  let p
  for (;;) {
    p = listPreviews().find((x) => x.id === id)
    if (!p || p.status !== 'starting') break
    if (Date.now() > deadline) {
      print(`It is still starting after 9 minutes (now: ${p.stage || 'starting'}). Run the same command with --status to wait for it again.`)
      return false
    }
    await sleep(2)
  }
  if (!p) {
    print('The preview record is gone: it was deleted while starting.')
    return false
  }
  if (p.status === 'failed') {
    print(`It did not start.\n${plain(p.error)}`)
    const prepare = previewLog(id, 'prepare')
    if (prepare.trim()) print(`--- last lines of the prepare log ---\n${lastLines(prepare, 30)}`)
    return false
  }
  if (p.status !== 'running') {
    print(`It is ${p.status}${p.reason ? ` (${p.reason})` : ''}.`)
    return false
  }

  let ok = true
  for (const app of p.apps || []) {
    if (app.kind === 'expo') {
      print(`${app.name} (Expo) is up: ${app.qr || app.url}`)
      continue
    }
    if (app.kind === 'window') {
      print(`${app.name} is up in a window on this computer.`)
      print(`--- last lines of ${app.name}'s log ---\n${lastLines(previewLog(id, app.name), 40)}`)
      continue
    }
    // The app listens on localhost, which is ::1 on some machines and 127.0.0.1 on others;
    // ask the address it actually answers on.
    const loopback = (await answersOn(app.port, '127.0.0.1')) ? '127.0.0.1' : '[::1]'
    const base = app.url.replace('://localhost', `://${loopback}`).replace(/\/+$/, '')
    const shown = app.url.replace(/\/+$/, '')
    print('')
    // The app's own page, then any pages the agent named with --path.
    for (const page of ['', ...paths.map((p) => (p.startsWith('/') ? p : `/${p}`))]) {
      let answer
      try {
        const res = await fetch(base + page, { signal: AbortSignal.timeout(180_000) })
        await res.text()
        answer = res.status
      } catch (error) {
        answer = `no answer (${error.cause?.code || error.name})`
      }
      const good = typeof answer === 'number' && answer < 400
      if (!good) ok = false
      print(`${app.name}: GET ${shown}${page || '/'} -> ${answer}${good ? ' (loads)' : '  <- NOT WORKING'}`)
    }
    // Give the log a moment to receive what the requests printed.
    await sleep(1.5)
    print(`--- last lines of ${app.name}'s log ---\n${lastLines(previewLog(id, app.name), 40)}`)
  }
  touchPreview(id)
  print(ok ? '\nEverything loads. The owner can open it from the chat.' : '\nFix what the log shows, then run this command again.')
  return ok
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
    const label = p.chat ? `chat ${p.chat} preview` : p.pr ? `#${p.pr} ${p.title}` : `${p.branch || 'base branch'} preview`
    // A chat's worktree is the chat's, so only its record and processes go.
    plan.previews.push({ id: p.id, repo: p.repo, label, running: p.status === 'running' || p.status === 'starting', worktree: p.source === 'chat' ? null : p.worktree || null })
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
    const known = new Set(previews.filter((p) => p.worktree && p.source !== 'chat').map((p) => path.resolve(p.worktree)))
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
