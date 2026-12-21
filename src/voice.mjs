// Voice: the ship's ears and voices. Speech becomes text and text speech on this computer,
// through a local service (Whisper to hear, Piper to speak).
//
// The service is a Python process (voice/whisper_service.py) in its own environment under
// ~/.agent-pipeline/voice/venv. It starts the first time something is heard and stays up,
// with the model warm, until the UI server stops.
import { spawn } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { HOME, killTree, pidAlive, readJson, writeJson } from './core.mjs'

const VOICE_DIR = path.join(HOME, 'voice')
const PYTHON = process.platform === 'win32' ? path.join(VOICE_DIR, 'venv', 'Scripts', 'python.exe') : path.join(VOICE_DIR, 'venv', 'bin', 'python')
const SERVICE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'voice', 'voice_service.py')
export const VOICES_DIR = path.join(VOICE_DIR, 'voices')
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

// The words that wake the ship are matched by sound: see hearing.mjs.
export { wakeOf } from './hearing.mjs'

/** Starts the service, or returns the one starting. Resolves with its port. */
function start() {
  if (ears) return ears.ready
  if (!existsSync(PYTHON)) throw new Error('Voice is not installed: there is no Python environment in ~/.agent-pipeline/voice/venv.')
  // One left over from a server that was killed hard holds the GPU: take it down first.
  const old = readJson(EARS, {})
  if (old.pid && pidAlive(old.pid)) killTree(old.pid)
  lastError = ''
  hookExit()
  const proc = spawn(PYTHON, ['-I', SERVICE, '0', VOICES_DIR], { cwd: VOICE_DIR, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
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

/** Turns an utterance (16 kHz mono 16-bit PCM) into text, with names to listen for. */
export async function transcribe(pcm, hints = []) {
  const port = await start()
  // Names Whisper would not know (systems, crew, stations), so it spells them the ship's way.
  const words = [...new Set(hints.filter(Boolean))].join(', ').slice(0, 600)
  const res = await fetch(`http://127.0.0.1:${port}/hear${words ? `?hotwords=${encodeURIComponent(words)}` : ''}`, { method: 'POST', body: pcm, headers: { 'Content-Type': 'application/octet-stream' } })
  const out = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(out.error || `The voice service answered ${res.status}.`)
  return out
}

/** Speaks text in a Piper voice: WAV bytes. */
export async function synthesize(text, voice, speaker = null, rate = 1) {
  const port = await start()
  const res = await fetch(`http://127.0.0.1:${port}/say`, { method: 'POST', body: JSON.stringify({ text, voice, speaker, rate }), headers: { 'Content-Type': 'application/json' } })
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `The voice service answered ${res.status}.`)
  return Buffer.from(await res.arrayBuffer())
}

/** The downloaded voices: their ids and how many speakers each has. Read from disk, so it needs no service. */
export function voiceList() {
  if (!existsSync(VOICES_DIR)) return []
  return readdirSync(VOICES_DIR)
    .filter((f) => f.endsWith('.onnx') && existsSync(path.join(VOICES_DIR, `${f}.json`)))
    .map((f) => {
      const config = readJson(path.join(VOICES_DIR, `${f}.json`), {})
      return { id: f.slice(0, -'.onnx'.length), speakers: config.num_speakers || 1, quality: config.audio?.quality || '' }
    })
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

// ---------------------------------------------------------------- who speaks how

/** The voice each speaker starts with: `ship` is the ship itself, the rest are crew ids. */
export const DEFAULT_CAST = {
  ship: { voice: 'en_US-lessac-high' },
  'crew-lead': { voice: 'en_US-ryan-high' },
  steward: { voice: 'en_GB-cori-medium' },
  'base-keeper': { voice: 'en_GB-northern_english_male-medium' },
  'setup-doctor': { voice: 'en_US-kristin-medium' },
  triage: { voice: 'en_GB-alba-medium' }
}
const PACK = 'en_GB-vctk-medium' // crew added later get one of its many speakers

const hashOf = (s) => [...String(s)].reduce((h, c) => (Math.imul(h, 31) + c.charCodeAt(0)) >>> 0, 7)

/** How speech is set up: who speaks in which voice, and when the ship announces things by itself. */
export function speechSettings(saved = {}) {
  return {
    announce: saved.announce !== false,
    quietFrom: /^\d\d:\d\d$/.test(saved.quietFrom || '') ? saved.quietFrom : '22:00',
    quietTo: /^\d\d:\d\d$/.test(saved.quietTo || '') ? saved.quietTo : '07:00',
    cast: { ...DEFAULT_CAST, ...(saved.cast || {}) }
  }
}

/** The voice for a speaker: chosen, or the default cast, or a pack speaker of its own. */
export function voiceFor(who, speech) {
  const chosen = speech.cast[who]
  if (chosen?.voice) return { rate: 1, speaker: null, ...chosen }
  return { voice: PACK, speaker: hashOf(who) % 109, rate: 1 }
}

/** Checks a speech settings change before it is saved. */
export function cleanSpeech(patch, current = {}) {
  const known = new Map(voiceList().map((v) => [v.id, v]))
  const next = { ...current }
  if (patch.announce !== undefined) next.announce = Boolean(patch.announce)
  for (const key of ['quietFrom', 'quietTo']) {
    if (patch[key] === undefined) continue
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(patch[key])) throw new Error(`${key} must be a time like 22:00.`)
    next[key] = patch[key]
  }
  if (patch.cast) {
    next.cast = { ...(current.cast || {}) }
    for (const [who, pick] of Object.entries(patch.cast)) {
      if (!/^[a-z0-9-]+$/.test(who)) throw new Error('Unknown speaker.')
      const v = known.get(pick?.voice)
      if (!v) throw new Error(`The voice ${pick?.voice} is not downloaded.`)
      const speaker = v.speakers > 1 ? Math.max(0, Math.min(v.speakers - 1, Number(pick.speaker) || 0)) : null
      const rate = Math.max(0.6, Math.min(1.6, Number(pick.rate) || 1))
      next.cast[who] = { voice: v.id, speaker, rate }
    }
  }
  return next
}

/** Whether it is quiet hours now: the ship answers you, but announces nothing by itself. */
export function quietNow(speech, now = new Date()) {
  const mins = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3))
  const at = now.getHours() * 60 + now.getMinutes()
  const from = mins(speech.quietFrom)
  const to = mins(speech.quietTo)
  return from === to ? false : from < to ? at >= from && at < to : at >= from || at < to
}
