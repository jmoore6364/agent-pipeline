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
  const preroll = Math.ceil(300 / frameMs)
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
