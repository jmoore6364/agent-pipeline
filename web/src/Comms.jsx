// Ship's comms: talk to the ship from any screen. Typed now; the voice listener will feed the same line.
import { useCallback, useEffect, useRef, useState } from 'react'
import { post } from './api.js'
import { Button, Dot } from './ui.jsx'
import { chime, claim, hush, onSpeaking, onSpeechProblem, openMic, outputs, say, sendUtterance, setSpeakerId, setVoiceOn, speakerId, voiceOn } from './voice.js'

const SCREENS = new Set(['bridge', 'system', 'deck', 'queue', 'approvals', 'agents', 'crew', 'skills', 'memory', 'proposals', 'usage', 'evals', 'runs', 'limits', 'screen', 'holodeck'])

/**
 * The comms bar along the bottom of every screen: what you said, what the ship said back,
 * and Confirm or Cancel when it read something back. `go` moves the page when a reply says to.
 */
export default function Comms({ comms, crew, voice, holodeck, fail, go, big = false }) {
  const [text, setText] = useState('')
  const [open, setOpen] = useState(false)
  const [sending, setSending] = useState(false)
  const input = useRef(null)
  const messages = comms?.messages || []
  const holo = holodeck?.session || null
  const panelSaid = (holo?.messages || []).filter((m) => m.from !== 'you' && m.text)
  // The latest answer, from the ship or the Holodeck panel: the conversation goes on after it.
  const lastReplyAt = [messages.filter((m) => m.from === 'ship').at(-1)?.at, panelSaid.at(-1)?.at].filter(Boolean).sort().at(-1) ?? null
  // While the panel is still talking or drawing, the conversation stays open between speakers.
  const panelBusy = Boolean(holo?.busy || holo?.drawing)
  const pending = comms?.pending || null
  const thinking = Boolean(comms?.busy)

  // A reply that says to show a screen moves the page, once, when it is new.
  const applied = useRef(undefined)
  useEffect(() => {
    if (!comms) return
    const last = messages.filter((m) => m.from === 'ship').at(-1)
    if (applied.current === undefined) {
      applied.current = last?.at ?? null // already there when the page opened: not news
      return
    }
    if (!last || last.at === applied.current) return
    applied.current = last.at
    if (last.view && SCREENS.has(last.view.screen)) go(last.view)
    if (last.text && last.text !== 'On screen.') say(last.text, 'crew-lead')
  }, [comms, messages, go])

  // The Holodeck panel speaks in their own voices; the computer (and the chair of a session from before rooms were chosen) in the ship's.
  const heardPanel = useRef(null)
  useEffect(() => {
    const keys = panelSaid.map((m) => `${holo.id} ${m.at} ${m.from}`)
    if (heardPanel.current === null) {
      heardPanel.current = new Set(keys) // already said when the page opened
      return
    }
    for (const [i, m] of panelSaid.entries()) {
      if (heardPanel.current.has(keys[i])) continue
      heardPanel.current.add(keys[i])
      // A resumed session brings back its whole conversation: only what was just said is spoken.
      if (Date.now() - Date.parse(m.at) > 60000) continue
      say(m.text, m.from === 'chair' || m.from === 'computer' ? 'ship' : m.from)
    }
  }, [holodeck]) // eslint-disable-line react-hooks/exhaustive-deps

  // "/" from anywhere puts you on the line, as long as you are not typing somewhere else.
  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return
      const tag = document.activeElement?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || document.activeElement?.isContentEditable) return
      e.preventDefault()
      input.current?.focus()
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [])

  const send = async (words) => {
    const said = words.trim()
    if (!said || sending) return
    setSending(true)
    try {
      const reply = await post('command', { text: said })
      setText('')
      // A plain command answers at once: move now rather than at the next state push.
      if (reply?.at && reply.view && SCREENS.has(reply.view.screen) && reply.at !== applied.current) {
        applied.current = reply.at
        go(reply.view)
      }
    } catch (error) {
      fail(error)
    } finally {
      setSending(false)
    }
  }

  // On the big screen, F fills the whole display (and Escape leaves, as the browser does).
  useEffect(() => {
    if (!big) return
    const onKey = (e) => {
      if (e.key.toLowerCase() !== 'f' || e.ctrlKey || e.metaKey || e.altKey) return
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return
      if (document.fullscreenElement) document.exitFullscreen()
      else document.documentElement.requestFullscreen?.().catch(() => {})
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [big])

  const shown = open ? messages.slice(-12) : messages.slice(-2)
  if (big) {
    const said = messages.at(-1)?.from === 'ship' ? messages.slice(-2) : messages.slice(-1)
    return (
      <section aria-label="Ship's comms" className="border-t border-edge bg-deck px-[2vw] pt-[0.9vw] pb-[1vw]">
        <ol aria-live="polite" className="m-0 flex min-h-[5.5vw] list-none flex-col justify-end gap-[0.4vw] p-0">
          {said.map((m) => (
            <li key={`${m.at}-${m.from}`} className={m.from === 'you' ? 'text-[1.35vw] text-dim' : `line-clamp-2 text-[1.9vw] leading-snug ${m.error ? 'text-coral' : 'text-text'}`}>
              <span className={`mr-[0.8vw] font-mono text-[0.9vw] tracking-[0.15em] ${m.from === 'you' ? 'text-amber' : 'text-cyan'}`}>{m.from === 'you' ? 'YOU' : (m.who || 'SHIP').toUpperCase()}</span>
              {m.text}
            </li>
          ))}
          {thinking && <li className="text-[1.35vw] text-dim">Working it out…</li>}
        </ol>
        {pending && (
          <div role="alertdialog" aria-label="Waiting for your yes" className="mt-[0.8vw] flex items-center gap-[1.2vw] rounded-[0.5vw] border-2 border-amber px-[1.2vw] py-[0.8vw]">
            <span className="flex-1 text-[1.7vw] leading-snug text-amber">{pending.readback}</span>
            <span className="font-mono text-[1.1vw] text-amber">Say “confirm” or “cancel”</span>
            <Button tone="amber" onClick={() => send('confirm')} disabled={sending}>
              Confirm
            </Button>
            <Button onClick={() => send('cancel')} disabled={sending}>
              Cancel
            </Button>
          </div>
        )}
        <VoiceBar voice={voice} crew={crew} fail={fail} go={go} replyAt={lastReplyAt} waiting={Boolean(pending)} keepTalking={panelBusy} big />
      </section>
    )
  }
  return (
    <section aria-label="Ship's comms" className="sticky bottom-0 z-40 -mx-7 mt-auto border-t border-edge bg-deck/95 px-7 pt-3 pb-4 backdrop-blur">
      <div className="flex items-center justify-between gap-3">
        <h2 className="m-0 font-mono text-[11px] tracking-[0.2em] text-cyan">COMMS</h2>
        {messages.length > 2 && (
          <button type="button" onClick={() => setOpen((o) => !o)} className="font-mono text-[11px] text-dim hover:text-text" aria-expanded={open}>
            {open ? 'less' : 'earlier'}
          </button>
        )}
      </div>
      <ol aria-live="polite" className={`m-0 mt-2 flex list-none flex-col gap-1.5 p-0 ${open ? 'max-h-72 overflow-y-auto' : ''}`}>
        {shown.map((m) => (
          <li key={`${m.at}-${m.from}`} className={`text-sm ${m.from === 'you' ? 'text-dim' : m.error ? 'text-coral' : 'text-text'}`}>
            <span className={`mr-2 font-mono text-[11px] tracking-[0.08em] ${m.from === 'you' ? 'text-amber' : 'text-cyan'}`}>{m.from === 'you' ? 'YOU' : (m.who || 'SHIP').toUpperCase()}</span>
            {m.text}
          </li>
        ))}
        {thinking && (
          <li className="flex items-center gap-2 text-sm text-dim">
            <Dot tone="cyan" pulse /> Working it out…
          </li>
        )}
      </ol>
      {pending && (
        <div role="alertdialog" aria-label="Waiting for your yes" className="mt-2.5 flex flex-wrap items-center gap-3 rounded-md border border-amber/60 px-3 py-2">
          <span className="flex-1 text-sm text-amber">{pending.readback}</span>
          <Button tone="amber" onClick={() => send('confirm')} disabled={sending}>
            Confirm
          </Button>
          <Button onClick={() => send('cancel')} disabled={sending}>
            Cancel
          </Button>
        </div>
      )}
      <VoiceBar voice={voice} crew={crew} fail={fail} go={go} replyAt={lastReplyAt} waiting={Boolean(pending)} keepTalking={panelBusy} />
      <form
        className="mt-2.5 flex gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          send(text)
        }}
      >
        <label className="sr-only" htmlFor="comms-line">
          Tell the ship
        </label>
        <input
          id="comms-line"
          ref={input}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder='Tell the ship: "show peach", "stop the dojo runner", "what needs me?"  ( / to talk )'
          autoComplete="off"
          className="box-border min-w-0 flex-1 rounded-md border border-edge bg-panel px-3 py-2 text-sm text-text placeholder:text-dim focus:border-cyan focus:outline-none"
        />
        <Button tone="cyan" type="submit" disabled={sending || !text.trim()}>
          Send
        </Button>
      </form>
    </section>
  )
}

const AWAKE_MS = 8000
// After the ship answers, a follow-up needs no wake word for this long, and each one starts it again.
const FOLLOW_MS = 10000
// After a read-back, which needs a confirm or cancel, it waits longer.
const CONFIRM_FOLLOW_MS = 30000
// How long a conversation waits for its answer (the first officer can take a while) before it ends.
const ANSWER_WAIT_MS = 120000

/**
 * Voice controls: Listen keeps the mic open and acts on what starts with "Computer" or
 * "Captain to bridge"; holding Talk (or the ` key) acts on anything said while held.
 * What was heard shows as a caption, so you can see it understood before it acts.
 */
function VoiceBar({ voice, crew, fail, go, replyAt, waiting = false, keepTalking = false, big = false }) {
  const [listening, setListening] = useState(false)
  const [level, setLevel] = useState(0)
  const [talking, setTalking] = useState(false)
  const [caption, setCaption] = useState(null) // { text, kind: 'working' | 'heard' | 'ignored' | 'awake' | 'error' }
  const mic = useRef(null)
  const awakeUntil = useRef(0)
  const [speaks, setSpeaks] = useState(voiceOn)
  const [speaking, setSpeaking] = useState(false)

  // A conversation: after you say something the ship acts on, it keeps listening without the wake
  // word, for FOLLOW_MS after its answer ends. Ten quiet seconds, or Escape, and it needs the wake word again.
  const talkUntil = useRef(0)
  const followTimer = useRef(null)
  const waitingRef = useRef(waiting)
  useEffect(() => {
    waitingRef.current = waiting
  }, [waiting])
  const keepRef = useRef(keepTalking)
  useEffect(() => {
    keepRef.current = keepTalking
  }, [keepTalking])
  const followUp = useCallback(() => {
    if (!mic.current || Date.now() > talkUntil.current) return
    const wait = waitingRef.current ? CONFIRM_FOLLOW_MS : FOLLOW_MS
    awakeUntil.current = Date.now() + wait
    setCaption({ text: 'Go on, listening…', kind: 'awake' })
    clearTimeout(followTimer.current)
    followTimer.current = setTimeout(() => {
      if (Date.now() < awakeUntil.current) return // a follow-up started it again
      setCaption((c) => (c?.kind === 'awake' ? null : c))
      // The Holodeck panel has more to say: the next of them opens the window again.
      if (keepRef.current) {
        talkUntil.current = Date.now() + ANSWER_WAIT_MS
        return
      }
      talkUntil.current = 0
      setCaption((c) => (c?.kind === 'awake' ? null : c))
    }, wait + 100)
  }, [])
  const endTalk = () => {
    talkUntil.current = 0
    awakeUntil.current = 0
    clearTimeout(followTimer.current)
  }
  useEffect(() => () => clearTimeout(followTimer.current), [])

  // While the ship talks, the mic does not listen, so it never hears itself; when it stops, a conversation goes on.
  useEffect(
    () =>
      onSpeaking((on) => {
        setSpeaking(on)
        mic.current?.hold(on)
        if (!on) followUp()
      }),
    [followUp]
  )

  // An answer that is not spoken (voice off, or "On screen.") opens the window as soon as it arrives.
  const firstReply = useRef(replyAt)
  useEffect(() => {
    if (replyAt === firstReply.current) return
    firstReply.current = null
    if (!speaking) followUp()
  }, [replyAt]) // eslint-disable-line react-hooks/exhaustive-deps

  // When the ship cannot speak, say why where you are looking.
  useEffect(() => onSpeechProblem((why) => why && setCaption({ text: why, kind: 'error' })), [])

  // Which speaker the ship uses; the list fills in once the page may use the mic.
  const [speakers, setSpeakers] = useState([])
  const [speaker, setSpeaker] = useState(speakerId)
  useEffect(() => {
    const load = () => outputs().then(setSpeakers)
    load()
    navigator.mediaDevices?.addEventListener?.('devicechange', load)
    return () => navigator.mediaDevices?.removeEventListener?.('devicechange', load)
  }, [listening])

  // Escape stops the ship mid-sentence.
  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== 'Escape') return
      endTalk() // before hush, so the end of speech does not open the window again
      setCaption((c) => (c?.kind === 'awake' ? null : c))
      hush()
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [])

  // New notes from the crew are announced in their own voices, outside quiet hours.
  const seenNotes = useRef(null)
  useEffect(() => {
    const board = crew?.board || []
    const keys = board.map((n) => n.id || `${n.from}-${n.at}`)
    if (seenNotes.current === null) {
      seenNotes.current = new Set(keys)
      return
    }
    for (const [i, n] of board.entries()) {
      if (seenNotes.current.has(keys[i])) continue
      seenNotes.current.add(keys[i])
      // Notes made while answering a chat were already heard as the answer.
      // Quiet ones (the Holodeck's word to the heads) are for the board only.
      if (n.from === 'you' || n.inChat || n.quiet || !voice?.speech?.announce || voice?.quiet) continue
      const name = crew.agents?.find((a) => a.id === n.from)?.name || n.from
      say(`${name}: ${n.says}`, n.from)
    }
  }, [crew, voice])

  const heard = useCallback(
    async (pcm, how) => {
      // Whether it was inside the window is judged by when you started speaking: the clip
      // arrives only after you stop and a moment of quiet follows.
      const began = Date.now() - (pcm.byteLength / 2 / 16000) * 1000 // 16-bit samples, 16 kHz
      const mode = how === 'ptt' ? 'ptt' : began < awakeUntil.current ? 'awake' : 'wake'
      setCaption({ text: 'Hearing…', kind: 'working' })
      try {
        const out = await sendUtterance(pcm, mode)
        if (!out.text) return setCaption(null)
        if (out.awake) {
          awakeUntil.current = Date.now() + AWAKE_MS
          chime() // not words: the mic would be deaf while they were said, and you are already talking
          return setCaption({ text: `${out.text} — listening`, kind: 'awake' })
        }
        if (out.paused) {
          close()
          setListening(false)
          localStorage.removeItem('ship-listen')
          return setCaption({ text: 'Listening stopped: the mic kept hearing commands, probably the ship\'s own voice. Use headphones you wear, or Hold to talk.', kind: 'error' })
        }
        if (out.echo) return setCaption({ text: `${out.text} (the ship's own voice, ignored)`, kind: 'ignored' })
        if (!out.heard) return setCaption({ text: out.text, kind: 'ignored' })
        if (out.reply?.quiet) return setCaption({ text: out.reply.text, kind: 'working' })
        // Acted on: the conversation stays open until the answer, then for a follow-up after it.
        talkUntil.current = Date.now() + ANSWER_WAIT_MS
        awakeUntil.current = Date.now() + ANSWER_WAIT_MS
        clearTimeout(followTimer.current)
        setCaption({ text: out.text, kind: 'heard' })
        if (out.reply?.view && SCREENS.has(out.reply.view.screen)) go(out.reply.view)
      } catch (error) {
        setCaption({ text: error.message, kind: 'error' })
      }
    },
    [go]
  )

  const micLock = useRef(null)
  const open = useCallback(async () => {
    if (mic.current) return mic.current
    // One tab hears you; in a second one the mic stays closed.
    const release = await claim('ship-mic')
    if (!release) {
      const busy = new Error('Another tab of this page is already listening. Close it, or switch Listen off there.')
      busy.name = 'OtherTab'
      throw busy
    }
    micLock.current = release
    post('voice', { action: 'warm' }).catch(() => {})
    try {
      mic.current = await openMic({ onUtterance: heard, onLevel: (l) => setLevel(l) })
    } catch (error) {
      micLock.current = null
      release()
      throw error
    }
    return mic.current
  }, [heard])

  const close = () => {
    mic.current?.stop()
    mic.current = null
    micLock.current?.()
    micLock.current = null
    setLevel(0)
  }

  const toggle = async () => {
    try {
      if (listening) {
        close()
        setListening(false)
        localStorage.removeItem('ship-listen')
      } else {
        await open()
        setListening(true)
        localStorage.setItem('ship-listen', '1')
      }
    } catch (error) {
      fail(new Error(error.name === 'NotFoundError' ? 'There is no microphone connected.' : error.name === 'NotAllowedError' ? 'The browser was not allowed to use the microphone.' : error.message))
    }
  }

  const talk = useCallback(
    async (down) => {
      try {
        const m = down ? await open() : mic.current
        m?.talk(down)
        setTalking(down)
        if (!down && !listening) setTimeout(() => !listening && mic.current && close(), 200)
      } catch (error) {
        setTalking(false)
        fail(new Error(error.name === 'NotFoundError' ? 'There is no microphone connected.' : error.message))
      }
    },
    [open, listening, fail]
  )

  // A VR controller's trigger or grip holds the microphone open, as Hold to talk does.
  useEffect(() => {
    const on = (e) => talk(Boolean(e.detail))
    addEventListener('ship-talk', on)
    return () => removeEventListener('ship-talk', on)
  }, [talk])

  // Hold ` anywhere (but in a text box) to talk. On the big screen also B and ".", which are the
  // "black screen" button of most presenter clickers.
  useEffect(() => {
    const typing = () => ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName) || document.activeElement?.isContentEditable
    const isTalk = (e) => e.code === 'Backquote' || (big && (e.code === 'KeyB' || e.code === 'Period'))
    const down = (e) => isTalk(e) && !e.repeat && !typing() && (e.preventDefault(), talk(true))
    const up = (e) => isTalk(e) && talking && (e.preventDefault(), talk(false))
    addEventListener('keydown', down)
    addEventListener('keyup', up)
    return () => {
      removeEventListener('keydown', down)
      removeEventListener('keyup', up)
    }
  }, [talk, talking, big])

  // Listening again after a reload, if it was on: the projector's page comes back by itself.
  // Quietly, if another tab is the one listening.
  useEffect(() => {
    if (localStorage.getItem('ship-listen') && voice?.installed)
      open().then(
        () => setListening(true),
        (error) => error.name === 'OtherTab' && setCaption({ text: 'Another tab is listening.', kind: 'working' })
      )
    return close
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  if (!voice?.installed) return null
  const voiceButton = voice.voices?.length > 0 && (
    <Button
      tone={speaks ? 'violet' : 'ghost'}
      aria-pressed={speaks}
      title="The ship and crew speak on this screen (Escape stops them)"
      onClick={() => {
        setVoiceOn(!speaks)
        setSpeaks(!speaks)
      }}
    >
      {speaking ? 'Speaking…' : speaks ? 'Voice on' : 'Voice off'}
    </Button>
  )
  const tone = { working: 'text-dim', heard: 'text-text', ignored: 'text-dim line-through decoration-dim/40', awake: 'text-cyan', error: 'text-coral' }
  return (
    <div className={`flex flex-wrap items-center gap-3 ${big ? 'mt-[0.7vw]' : 'mt-2.5'}`}>
      <Button tone={listening ? 'cyan' : 'ghost'} onClick={toggle} aria-pressed={listening} title='Listens for "Computer" or "Captain to bridge"'>
        {listening ? 'Listening' : 'Listen'}
      </Button>
      <Button
        tone={talking ? 'amber' : 'ghost'}
        aria-pressed={talking}
        title="Hold to talk (or hold the ` key)"
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId)
          talk(true)
        }}
        onPointerUp={() => talk(false)}
        onPointerCancel={() => talk(false)}
        onKeyDown={(e) => (e.key === ' ' || e.key === 'Enter') && !e.repeat && (e.preventDefault(), talk(true))}
        onKeyUp={(e) => (e.key === ' ' || e.key === 'Enter') && (e.preventDefault(), talk(false))}
      >
        {talking ? 'Talking…' : 'Hold to talk'}
      </Button>
      {voiceButton}
      {speaks && speakers.length > 1 && (
        <select
          aria-label="Where the ship's voice comes out"
          value={speaker}
          onChange={(e) => {
            setSpeakerId(e.target.value)
            setSpeaker(e.target.value)
            say('Speaking here, Captain.', 'ship', { force: true })
          }}
          className="max-w-56 truncate rounded-md border border-edge bg-panel px-2 py-2 text-xs text-text"
        >
          <option value="">Windows' default speaker</option>
          {speakers.map((o) => (
            <option key={o.id} value={o.id}>
              {o.name}
            </option>
          ))}
        </select>
      )}
      <span aria-hidden="true" className="h-2 w-24 overflow-hidden rounded-full bg-line">
        <span className={`block h-full transition-[width] duration-75 ${talking ? 'bg-amber' : 'bg-cyan'}`} style={{ width: `${Math.round(level * 100)}%` }} />
      </span>
      <span aria-live="polite" className={`min-w-0 flex-1 truncate ${big ? 'text-[1.2vw]' : 'text-sm'} ${caption ? tone[caption.kind] : 'text-dim'}`}>
        {caption ? (caption.kind === 'ignored' ? caption.text : caption.kind === 'heard' ? `“${caption.text}”` : caption.text) : listening ? 'Say "Computer, …" or "Captain to bridge, …"' : voice.state === 'starting' ? 'Warming up the ears…' : ''}
      </span>
    </div>
  )
}
