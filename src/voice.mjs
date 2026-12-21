// Voice: the ship's ears. Speech becomes text on this computer, through a local Whisper service.
//
// The service is a Python process (voice/whisper_service.py) in its own environment under
// ~/.agent-pipeline/voice/venv. It starts the first time something is heard and stays up,
// with the model warm, until the UI server stops.
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { HOME, killTree, pidAlive, readJson, writeJson } from './core.mjs'

const VOICE_DIR = path.join(HOME, 'voice')
const PYTHON = process.platform === 'win32' ? path.join(VOICE_DIR, 'venv', 'Scripts', 'python.exe') : path.join(VOICE_DIR, 'venv', 'bin', 'python')
const SERVICE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'voice', 'whisper_service.py')
const EARS = path.join(VOICE_DIR, 'ears.json')

let ears = null // { proc, port, ready: Promise<number> }
let lastError = ''

/** Whether the ears are installed, starting, up, or what went wrong. */
export function voiceStatus() {
  return {
    installed: existsSync(PYTHON),
    state: !ears ? 'off' : ears.port ? 'up' : 'starting',
    error: lastError
  }
}

/** The words that wake the ship, and the rest of what was said. */
const WAKE = /^\W*(computer|captain,? to (?:the )?bridge)\b[\s,.:;!?-]*/i
export function wakeOf(text) {
  const m = WAKE.exec(text || '')
  return m ? { wake: m[1], rest: text.slice(m[0].length).trim() } : null
}

/** Starts the service, or returns the one starting. Resolves with its port. */
function start() {
  if (ears) return ears.ready
  if (!existsSync(PYTHON)) throw new Error('Voice is not installed: there is no Python environment in ~/.agent-pipeline/voice/venv.')
  // One left over from a server that was killed hard holds the GPU: take it down first.
  const old = readJson(EARS, {})
  if (old.pid && pidAlive(old.pid)) killTree(old.pid)
  lastError = ''
  hookExit()
  const proc = spawn(PYTHON, ['-I', SERVICE, '0'], { cwd: VOICE_DIR, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  writeJson(EARS, { pid: proc.pid, at: new Date().toISOString() })
  const entry = { proc, port: 0 }
  let errors = ''
  entry.ready = new Promise((resolve, reject) => {
    proc.stdout.on('data', (chunk) => {
      const m = /READY (\d+)/.exec(String(chunk))
      if (m) {
        entry.port = Number(m[1])
        resolve(entry.port)
      }
    })
    proc.stderr.on('data', (chunk) => (errors = (errors + chunk).slice(-4000)))
    proc.on('exit', (code) => {
      if (ears === entry) ears = null
      lastError = code ? errors.trim().split('\n').filter((l) => !/warning/i.test(l)).slice(-1)[0] || `stopped with code ${code}` : ''
      reject(new Error(`The voice service stopped: ${lastError || 'it exited'}`))
    })
  })
  entry.ready.catch(() => {})
  ears = entry
  return entry.ready
}

/** Stops the service, so the GPU's memory is free again. */
export function stopEars() {
  if (ears?.proc?.pid) killTree(ears.proc.pid)
  ears = null
}

/** Turns an utterance (16 kHz mono 16-bit PCM) into text. */
export async function transcribe(pcm) {
  const port = await start()
  const res = await fetch(`http://127.0.0.1:${port}/hear`, { method: 'POST', body: pcm, headers: { 'Content-Type': 'application/octet-stream' } })
  const out = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(out.error || `The voice service answered ${res.status}.`)
  return out
}

/** Starts the service ahead of the first word, so it is warm when you speak. */
export function warmEars() {
  return start()
}

// The service goes when the server goes, Ctrl+C included (which otherwise ends Node without 'exit').
let hooked = false
function hookExit() {
  if (hooked) return
  hooked = true
  process.on('exit', stopEars)
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => process.exit(130))
}
