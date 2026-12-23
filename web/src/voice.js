// The microphone: cuts what you say into utterances and hands each one on as 16 kHz 16-bit PCM.
// Nothing is sent anywhere but this computer's own server, which turns it into text locally.

const RATE = 16000
const MAX_SECONDS = 15

/** Linear resampling to 16 kHz: plenty for speech. */
function resample(input, from) {
  if (from === RATE) return Float32Array.from(input)
  const ratio = from / RATE
  const out = new Float32Array(Math.floor(input.length / ratio))
  for (let i = 0; i < out.length; i++) {
    const x = i * ratio
    const j = Math.floor(x)
    const t = x - j
    out[i] = input[j] * (1 - t) + (input[j + 1] ?? input[j]) * t
  }
  return out
}

function toPcm(chunks) {
  const length = chunks.reduce((n, c) => n + c.length, 0)
  const pcm = new Int16Array(length)
  let at = 0
  for (const c of chunks) {
    for (let i = 0; i < c.length; i++) pcm[at + i] = Math.max(-32768, Math.min(32767, Math.round(c[i] * 32767)))
    at += c.length
  }
  return pcm.buffer
}

/**
 * Opens the microphone. Listening by itself, it finds speech by loudness against the room's
 * own noise and ends an utterance at a pause; while push-to-talk is held it takes everything.
 * `onUtterance(pcm, how)` gets each one, with how = 'voice' or 'ptt'. `onLevel(0..1, speaking)`
 * drives the meter. Returns { stop, talk(down), hold(on) }: hold mutes it while the ship speaks.
 */
export async function openMic({ onUtterance, onLevel = () => {} }) {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }
  })
  const ctx = new AudioContext()
  const source = ctx.createMediaStreamSource(stream)
  const node = ctx.createScriptProcessor(4096, 1, 1)
  source.connect(node)
  node.connect(ctx.destination) // it only runs when connected; it writes silence

  const frameMs = (4096 / ctx.sampleRate) * 1000
  const preroll = Math.ceil(600 / frameMs) // the start of the first word, which is quieter than the rest
  const tail = Math.ceil(700 / frameMs)
  let floor = 0.004
  let recent = [] // the last moment before speech starts, so the first word is not clipped
  let speech = null // { chunks, quiet, loud }
  let ptt = null
  let held = false

  const finish = (chunks, how) => {
    const samples = chunks.reduce((n, c) => n + c.length, 0)
    if (samples > RATE * 0.35) onUtterance(toPcm(chunks), how)
  }

  node.onaudioprocess = (e) => {
    const chunk = resample(e.inputBuffer.getChannelData(0), ctx.sampleRate)
    let sum = 0
    for (let i = 0; i < chunk.length; i++) sum += chunk[i] * chunk[i]
    const rms = Math.sqrt(sum / chunk.length)
    const threshold = Math.max(0.012, floor * 3.2)
    onLevel(Math.min(1, rms / 0.12), Boolean(speech || ptt))

    if (held) return
    if (ptt) {
      ptt.push(chunk)
      if (ptt.length * frameMs > MAX_SECONDS * 1000) {
        finish(ptt, 'ptt')
        ptt = null
      }
      return
    }
    if (!speech) {
      recent.push(chunk)
      if (recent.length > preroll) recent.shift()
      if (rms > threshold) {
        speech = { chunks: [...recent], quiet: 0, loud: 1 }
        recent = []
      } else floor = floor * 0.95 + rms * 0.05 // the room's own noise, learned while nobody talks
      return
    }
    speech.chunks.push(chunk)
    if (rms > threshold) {
      speech.loud++
      speech.quiet = 0
    } else speech.quiet++
    const long = speech.chunks.length * frameMs > MAX_SECONDS * 1000
    if (speech.quiet >= tail || long) {
      // A click or a cough is one loud moment; speech is several.
      if (speech.loud >= 3) finish(speech.chunks, 'voice')
      speech = null
    }
  }

  return {
    talk(down) {
      if (down && !ptt) {
        ptt = [...recent]
        speech = null
      } else if (!down && ptt) {
        finish(ptt, 'ptt')
        ptt = null
      }
    },
    hold(on) {
      held = on
      speech = null
    },
    stop() {
      node.disconnect()
      source.disconnect()
      stream.getTracks().forEach((t) => t.stop())
      ctx.close()
    }
  }
}

/** Sends an utterance to the server's ears. */
export async function sendUtterance(pcm, mode) {
  const res = await fetch(`/api/voice/hear?mode=${encodeURIComponent(mode)}`, {
    method: 'POST',
    headers: { 'x-pipeline-token': window.PIPELINE_TOKEN, 'Content-Type': 'application/octet-stream' },
    body: pcm
  })
  const out = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(out.error || `The server answered ${res.status}.`)
  return out
}

// ---------------------------------------------------------------- one tab at a time

/**
 * Holds a lock shared by every tab of this page, so one tab listens and one speaks: with two
 * open, a command would otherwise run twice and every reply be said twice. Resolves with a
 * release function, or null when another tab has it (with wait, once that tab lets go).
 */
export function claim(name, { wait = false } = {}) {
  if (!navigator.locks) return Promise.resolve(() => {})
  return new Promise((resolve) => {
    navigator.locks
      .request(name, { ifAvailable: !wait }, (lock) => {
        if (!lock) return resolve(null)
        return new Promise((release) => resolve(release))
      })
      .catch(() => resolve(null))
  })
}

// ---------------------------------------------------------------- speaking

const queue = []
let current = null // { audio, url }
const listeners = new Set()
const notify = (on) => listeners.forEach((fn) => fn(on))
// Who is talking right now ('ship', a crew id, a Holodeck specialist's id), or null.
const voices = new Set()
const nowSpeaking = (who) => voices.forEach((fn) => fn(who))

// Where clips go instead of straight out: the Holodeck room sends each from its speaker's seat.
let router = null
/** fn(audio, who) takes each clip before it plays; returns a function that stops it. */
export function routeVoice(fn) {
  router = fn
  return () => {
    if (router === fn) router = null
  }
}

/** Calls fn(who) as each clip starts, and fn(null) when the ship falls quiet. */
export function onSpeaker(fn) {
  voices.add(fn)
  return () => voices.delete(fn)
}

/** Whether this screen speaks: on unless switched off here (each screen decides for itself). */
export const voiceOn = () => localStorage.getItem('ship-speak') !== '0'
export function setVoiceOn(on) {
  localStorage.setItem('ship-speak', on ? '1' : '0')
  if (on) takeVoice()
  else {
    hush()
    voiceLock?.()
    voiceLock = null
  }
}

// The tab that speaks: the first with voice on, then the next when it closes.
let voiceLock = null
let asking = false
function takeVoice() {
  if (voiceLock || asking) return
  asking = true
  claim('ship-voice', { wait: true }).then((release) => {
    asking = false
    if (!voiceOn()) return release?.()
    voiceLock = release
  })
}
if (voiceOn()) takeVoice()

// Why the ship last failed to speak, for the comms bar to show: a blocked autoplay needs a click.
const problems = new Set()
export function onSpeechProblem(fn) {
  problems.add(fn)
  return () => problems.delete(fn)
}

/** Where the ship's voice comes out: a device id from outputs(), or '' for the system's default. */
export const speakerId = () => localStorage.getItem('ship-speaker') || ''
export const setSpeakerId = (id) => (id ? localStorage.setItem('ship-speaker', id) : localStorage.removeItem('ship-speaker'))

/** The sound outputs the browser can play to (named once the page may use the mic). */
export async function outputs() {
  const all = await navigator.mediaDevices?.enumerateDevices?.().catch(() => []) || []
  return all.filter((d) => d.kind === 'audiooutput' && d.deviceId !== 'default' && d.deviceId !== 'communications').map((d) => ({ id: d.deviceId, name: d.label || 'Speaker' }))
}

/** Calls fn(true) when the ship starts speaking and fn(false) when it is done. */
export function onSpeaking(fn) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

/** Text as it should be said: no markdown, links or owners, numbers said as numbers. */
export function spoken(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/https?:\/\/\S+/g, 'a link')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*|__|~~/g, '')
    .replace(/^\s*(#+|>|[-*]\s)\s*/gm, '')
    .replace(/(?<![\w/.])(?=[\w-]*\d)[\w-]+\/([\w.-]+)(?![\w/])/g, '$1') // owner/repo (a GitHub login, with digits) is just repo
    .replace(/(?<![\w/.])[\w.-]+(?:\/[\w.-]+)+/g, (m) => m.replace(/[/_-]+/g, ' ')) // a branch or path: story/608-new-alerts is "story 608 new alerts"
    .replace(/#(\d+)/g, 'number $1')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Queues something to say in a speaker's voice (`who`: 'ship' or a crew id), or a voice to try. */
export function say(text, who = 'ship', { trial = null, force = false } = {}) {
  const words = spoken(text)
  // ▶ Play speaks wherever it is pressed; everything else only in the tab that has the voice.
  if (!words || (!force && (!voiceOn() || !voiceLock))) return
  queue.push({ words, who, trial })
  playNext()
}

/** Stops speaking now, and forgets what was waiting. */
export function hush() {
  queue.length = 0
  if (current) {
    current.audio.pause()
    URL.revokeObjectURL(current.url)
    current = null
    notify(false)
    nowSpeaking(null)
  }
}

async function playNext() {
  if (current || !queue.length) return
  const { words, who, trial } = queue.shift()
  current = { audio: null, url: '' }
  notify(true)
  const done = () => {
    if (current?.url) URL.revokeObjectURL(current.url)
    current = null
    if (!queue.length) nowSpeaking(null)
    // A moment of quiet before listening again: Bluetooth and HDMI audio lag well behind the page,
    // so the end of the ship's sentence is still coming out of the speaker after it has ended here.
    setTimeout(() => (current ? null : notify(false)), 1200)
    playNext()
  }
  try {
    const res = await fetch('/api/voice/say', {
      method: 'POST',
      headers: { 'x-pipeline-token': window.PIPELINE_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: words, who, try: trial })
    })
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `The server answered ${res.status}.`)
    if (!current) return // hushed while it was being made
    current.url = URL.createObjectURL(await res.blob())
    current.audio = new Audio(current.url)
    current.audio.onended = done
    current.audio.onerror = done
    const routed = router?.(current.audio, who)
    const sink = speakerId()
    if (!routed && sink && current.audio.setSinkId) await current.audio.setSinkId(sink).catch(() => setSpeakerId(''))
    await current.audio.play()
    nowSpeaking(who)
    problems.forEach((fn) => fn(null))
  } catch (error) {
    const why = error.name === 'NotAllowedError' ? 'Chrome holds back sound until you click this page once. Click anywhere, and the ship will speak.' : `The ship could not speak: ${error.message}`
    console.warn(why)
    problems.forEach((fn) => fn(why))
    if (current) done()
  }
}

/**
 * A short soft tone: "I am listening", without words. It does not hold the mic, so you can
 * talk straight after the wake word, and it is too short and plain for Whisper to make words of.
 */
export function chime() {
  if (!voiceOn()) return
  try {
    const ctx = new AudioContext()
    const tone = ctx.createOscillator()
    const gain = ctx.createGain()
    tone.type = 'sine'
    tone.frequency.setValueAtTime(660, ctx.currentTime)
    tone.frequency.setValueAtTime(880, ctx.currentTime + 0.07)
    gain.gain.setValueAtTime(0.0001, ctx.currentTime)
    gain.gain.exponentialRampToValueAtTime(0.12, ctx.currentTime + 0.02)
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.16)
    tone.connect(gain).connect(ctx.destination)
    tone.start()
    tone.stop(ctx.currentTime + 0.18)
    tone.onended = () => ctx.close()
  } catch {}
}
