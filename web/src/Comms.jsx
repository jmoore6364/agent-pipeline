// Ship's comms: talk to the ship from any screen. Typed now; the voice listener will feed the same line.
import { useEffect, useRef, useState } from 'react'
import { post } from './api.js'
import { Button, Dot } from './ui.jsx'

const SCREENS = new Set(['bridge', 'system', 'deck', 'queue', 'approvals', 'agents', 'crew', 'skills', 'memory', 'proposals', 'usage', 'evals', 'runs', 'limits'])

/**
 * The comms bar along the bottom of every screen: what you said, what the ship said back,
 * and Confirm or Cancel when it read something back. `go` moves the page when a reply says to.
 */
export default function Comms({ comms, fail, go }) {
  const [text, setText] = useState('')
  const [open, setOpen] = useState(false)
  const [sending, setSending] = useState(false)
  const input = useRef(null)
  const messages = comms?.messages || []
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
  }, [comms, messages, go])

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

  const say = async (words) => {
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

  const shown = open ? messages.slice(-12) : messages.slice(-2)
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
          <Button tone="amber" onClick={() => say('confirm')} disabled={sending}>
            Confirm
          </Button>
          <Button onClick={() => say('cancel')} disabled={sending}>
            Cancel
          </Button>
        </div>
      )}
      <form
        className="mt-2.5 flex gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          say(text)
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
