// Keeps the UI server running in the background, so nobody has to start it:
// it starts the server, starts it again if it stops, and restarts it when the
// pipeline's own code changes (building the web UI first when that changed).
// Started unlinked from whatever ran it, so closing a terminal or a Claude Code
// session does not take it down. State in ~/.agent-pipeline/ui.json, output in ui.log.

import { spawn } from 'node:child_process'
import { appendFileSync, closeSync, existsSync, openSync, renameSync, rmSync, statSync, watch, writeFileSync } from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { HOME, isWindows, pidAlive, readJson, runAsync, spawnUnlinked, writeJson } from './core.mjs'

const SELF = fileURLToPath(import.meta.url)
const ROOT = path.resolve(path.dirname(SELF), '..')
const BIN = path.join(ROOT, 'bin', 'agent-pipeline.mjs')
const STATE = path.join(HOME, 'ui.json')
export const UI_LOG = path.join(HOME, 'ui.log')
const BEAT_MS = 10_000

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function log(message) {
  try {
    appendFileSync(UI_LOG, `[${new Date().toISOString()}] ${message}\n`)
  } catch {
    // nowhere better to say it
  }
}

/** The background UI if it is running: { pid, serverPid, port, url, ... }, else null. */
export function uiStatus() {
  const state = readJson(STATE, null)
  // The heartbeat guards against a reused pid after a crash or a reboot.
  if (!state || !pidAlive(state.pid) || Date.now() - (state.beat || 0) > 6 * BEAT_MS) return null
  return state
}

/** Whether a pipeline UI answers on this port. */
export function uiAnswers(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/', timeout: 2000 }, (res) => {
      res.resume()
      resolve(res.statusCode === 200)
    })
    req.on('timeout', () => req.destroy())
    req.on('error', () => resolve(false))
  })
}

/** Starts the background UI unless it is running, and waits until it answers. */
export async function startBackground({ port = 4317 } = {}) {
  const running = uiStatus()
  if (running) return { ...running, already: true }
  // A UI started by hand in a terminal: the background one takes over when that one is closed.
  const taken = await uiAnswers(port)
  await spawnUnlinked(process.execPath, [BIN, 'supervise', '--port', String(port)], { cwd: ROOT })
  if (taken) return { port, url: `http://127.0.0.1:${port}`, taken: true }
  for (let i = 0; i < 80; i++) {
    await sleep(500)
    const state = uiStatus()
    if (state && (await uiAnswers(state.port))) return state
  }
  throw new Error(`The UI did not come up. See ${UI_LOG}`)
}

/** Stops the background UI. Chats, previews and runners go on. Returns false if it was not running. */
export function stopBackground() {
  const state = uiStatus()
  if (!state) return false
  // The supervisor first, so it does not start the server again.
  for (const pid of [state.pid, state.serverPid]) {
    try {
      if (pid && pidAlive(pid)) process.kill(pid)
    } catch {
      // already gone
    }
  }
  rmSync(STATE, { force: true })
  log('Stopped by `agent-pipeline ui-stop`.')
  return true
}

/** Runs the supervisor itself, until it is stopped. */
export async function supervise({ port = 4317, after } = {}) {
  // Nobody watches its console, so whatever goes wrong goes in the log.
  process.on('uncaughtException', (error) => log(`Supervisor error: ${error.stack || error.message}`))
  process.on('unhandledRejection', (error) => log(`Supervisor error: ${error?.stack || error}`))
  // Handed over from an older supervisor: wait for it to be gone.
  if (after) for (let i = 0; i < 150 && pidAlive(after); i++) await sleep(200)
  const other = uiStatus()
  if (other && other.pid !== process.pid) return log(`Another background UI is running (pid ${other.pid}); this one leaves it be.`)
  // A server whose supervisor was killed would hold the port forever.
  const old = readJson(STATE, null)
  if (old?.serverPid && pidAlive(old.serverPid) && !pidAlive(old.pid) && (await uiAnswers(old.port))) {
    try {
      process.kill(old.serverPid)
      log(`Stopped the server left behind by an earlier supervisor (pid ${old.serverPid}).`)
    } catch {
      // gone already
    }
  }

  const url = `http://127.0.0.1:${port}`
  const since = new Date().toISOString()
  let server = null
  let stopping = false
  let restarting = false
  let failures = 0
  let startedAt = 0
  let retry = null

  const save = () => writeJson(STATE, { pid: process.pid, serverPid: server?.pid || null, port, url, since, beat: Date.now() })
  setInterval(save, BEAT_MS)

  const start = () => {
    retry = null
    trimLog()
    const out = openSync(UI_LOG, 'a')
    server = spawn(process.execPath, [BIN, 'ui', '--foreground', '--no-open', '--port', String(port)], {
      cwd: ROOT,
      stdio: ['ignore', out, out],
      windowsHide: true
    })
    closeSync(out)
    startedAt = Date.now()
    save()
    server.on('exit', (code) => {
      server = null
      save()
      if (stopping) return
      if (restarting) {
        restarting = false
        failures = 0
        return start()
      }
      // Quick failures (a syntax error, the port in use) wait longer each time, up to a minute.
      failures = Date.now() - startedAt > 60_000 ? 1 : failures + 1
      const wait = Math.min(60_000, 2000 * 2 ** (failures - 1))
      const how = code === null || code > 255 ? 'it was killed' : `exit code ${code}`
      log(`The server stopped (${how}); starting it again in ${wait / 1000}s.`)
      retry = setTimeout(start, wait)
    })
  }

  const restart = (why) => {
    log(`Restarting the server: ${why}`)
    if (server) {
      restarting = true
      server.kill()
    } else if (retry) {
      // It is waiting after a failure: the new code may fix it, so try now.
      clearTimeout(retry)
      failures = 0
      start()
    }
  }

  // This file changed: a new supervisor takes over, if the new code loads.
  const handOver = async () => {
    const check = await runAsync(process.execPath, ['-e', `import(${JSON.stringify(pathToFileURL(SELF).href)})`], { cwd: ROOT })
    if (!check.ok) return log(`The supervisor's new code does not load, so the old one keeps going:\n${check.out.slice(-2000)}`)
    log('The supervisor changed; handing over to a new one.')
    stopping = true
    clearTimeout(retry)
    if (server) {
      const gone = new Promise((resolve) => server.once('exit', resolve))
      server.kill()
      await gone
    }
    rmSync(STATE, { force: true })
    await spawnUnlinked(process.execPath, [BIN, 'supervise', '--port', String(port), '--after', String(process.pid)], { cwd: ROOT })
    process.exit(0)
  }

  let pending = new Set()
  let timer = null
  let busy = false
  const flush = async () => {
    if (busy) {
      timer = setTimeout(flush, 1500)
      return
    }
    busy = true
    const kinds = pending
    pending = new Set()
    try {
      if (kinds.has('self')) return await handOver()
      if (kinds.has('web')) {
        log('The web UI changed; building it.')
        const build = await runAsync('npm run build', [], { cwd: path.join(ROOT, 'web'), shell: true, timeoutMs: 5 * 60_000 })
        if (!build.ok) {
          log(`The web UI build failed; the last build stays in use.\n${build.out.slice(-3000)}`)
          if (!kinds.has('server')) return
        }
      }
      // Restarting gives open pages a new token, so they reload and show the new UI too.
      restart([...kinds].join(' and ') + ' code changed')
    } finally {
      busy = false
    }
  }
  const changed = (kind) => {
    pending.add(kind)
    clearTimeout(timer)
    timer = setTimeout(flush, 1500)
  }
  const watchDir = (dir, recursive, onFile) => {
    if (!existsSync(dir)) return
    try {
      watch(dir, { recursive }, (_event, file) => onFile(String(file || '').replace(/\\/g, '/')))
    } catch (error) {
      log(`Not watching ${dir} for changes: ${error.message}`)
    }
  }
  watchDir(path.join(ROOT, 'src'), true, (file) => {
    if (file === path.basename(SELF)) changed('self')
    else if (/\.(mjs|js|html)$/.test(file)) changed('server')
  })
  watchDir(path.join(ROOT, 'bin'), false, () => changed('server'))
  watchDir(path.join(ROOT, 'web', 'src'), true, () => changed('web'))
  watchDir(path.join(ROOT, 'web'), false, (file) => ['index.html', 'vite.config.js'].includes(file) && changed('web'))

  log(`Supervisor started (pid ${process.pid}); the UI is at ${url}.`)
  start()
}

function trimLog() {
  try {
    if (statSync(UI_LOG).size > 2 * 1024 * 1024) renameSync(UI_LOG, `${UI_LOG}.old`)
  } catch {
    // no log yet
  }
}

// ---------------------------------------------------------------- start at login

const STARTUP_FILE = () =>
  path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'agent-pipeline-ui.vbs')

/** Turns starting the background UI at Windows login on or off. Returns where. */
export function autostart(on, { port = 4317 } = {}) {
  if (!isWindows || !process.env.APPDATA) throw new Error('Starting at login is only set up on Windows so far.')
  const file = STARTUP_FILE()
  if (!on) {
    rmSync(file, { force: true })
    return file
  }
  const q = (text) => `""${text}""`
  const command = `${q(process.execPath)} ${q(BIN)} ui --no-open${port === 4317 ? '' : ` --port ${port}`}`
  // Window style 0 keeps it hidden; False means do not wait for it.
  const script = [
    "' Starts the agent-pipeline UI in the background when you log in.",
    "' Made by `agent-pipeline autostart on`; `agent-pipeline autostart off` removes it.",
    `CreateObject("WScript.Shell").Run "${command}", 0, False`,
    ''
  ].join('\r\n')
  writeFileSync(file, script)
  return file
}

export function autostartOn() {
  return isWindows && existsSync(STARTUP_FILE())
}
