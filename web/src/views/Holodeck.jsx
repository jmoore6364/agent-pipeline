// The Holodeck: a design session with the design panel. A board in the middle shows
// the design as the panel draws it; the specialists sit either side, lit when they
// speak. Run by voice from across the room, like the big screen, or by typing.
import { useEffect, useRef, useState } from 'react'
import { post } from '../api.js'
import { Button, ConfirmButton, Field, ModelSelect, inputClass } from '../ui.jsx'
import { onSpeaker } from '../voice.js'
import { Portrait, looks } from './Deck.jsx'

const HEADS = { 'setup-doctor': 'Systems', 'base-keeper': 'Engineering', steward: 'Operations', triage: 'Science', 'crew-lead': 'First officer' }
const short = (name) => String(name || '').split('/').pop()
const clip = (text, n) => (text.length > n ? `${text.slice(0, n - 1)}…` : text)

/**
 * Faces for the panel: each looks like no one else on the panel or the crew. A face
 * comes from its id, so when two would match, the later one tries another seed.
 */
function faces(panel, crew) {
  const taken = new Set((crew || []).map((a) => JSON.stringify(looks(a))))
  const out = {}
  for (const m of panel) {
    let seed = m.id
    for (let i = 2; taken.has(JSON.stringify(looks({ id: seed }))) && i < 40; i++) seed = `${m.id}-${i}`
    taken.add(JSON.stringify(looks({ id: seed })))
    out[m.id] = { id: seed }
  }
  return out
}

/** Who is talking now, as the page plays it. */
function useSpeaker() {
  const [who, setWho] = useState(null)
  useEffect(() => onSpeaker(setWho), [])
  return who
}

export default function Holodeck({ state, fail }) {
  const h = state.holodeck
  const [editing, setEditing] = useState(false)
  if (!h) return <p className="m-0 p-[2vw] text-[1.4vw] text-dim">The Holodeck is starting…</p>
  return h.session ? (
    <Room state={state} h={h} fail={fail} editing={editing} setEditing={setEditing} />
  ) : (
    <Lobby state={state} h={h} fail={fail} />
  )
}

// ---------------------------------------------------------------- before a session

function Lobby({ state, h, fail }) {
  const repos = state.repos || []
  const [repo, setRepo] = useState(repos[0]?.name || '')
  const [topic, setTopic] = useState('')
  const [busy, setBusy] = useState(false)
  const start = async (e) => {
    e.preventDefault()
    setBusy(true)
    try {
      await post('holodeck/start', { repo, topic })
    } catch (error) {
      fail(error)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-[1.4vw] overflow-auto px-[2vw] pt-[1.4vw]">
      <header className="flex flex-col gap-[0.4vw]">
        <span className="font-mono text-[0.85vw] tracking-[0.3em] text-cyan">AGENT COMMAND · HOLODECK</span>
        <h2 className="m-0 text-[2.4vw] font-bold">A design session with the panel</h2>
        <p className="m-0 max-w-[70vw] text-[1.15vw] text-dim">
          Pick a system and a topic, or say "Computer, Holodeck session on {short(repos[0]?.name) || 'dojo'} about signup alerts." The panel talks it through with you and draws the design on the board; a drawing goes up when you say yes.
        </p>
      </header>
      <form onSubmit={start} className="flex flex-wrap items-end gap-[1vw]">
        <Field label="System">
          <select className={`${inputClass} min-w-56`} value={repo} onChange={(e) => setRepo(e.target.value)}>
            {repos.map((r) => (
              <option key={r.name} value={r.name}>
                {short(r.name)}
              </option>
            ))}
          </select>
        </Field>
        <div className="min-w-80 flex-1">
          <Field label="Topic">
            <input className={inputClass} value={topic} placeholder="signup alerts, the billing model, a new onboarding flow…" onChange={(e) => setTopic(e.target.value)} />
          </Field>
        </div>
        <Button tone="mint" type="submit" disabled={busy || !repo || !topic.trim()}>
          {busy ? 'Opening…' : 'Start the session'}
        </Button>
      </form>
      <PanelEditor h={h} fail={fail} face={faces(h.panel, state.crew?.agents)} />
    </div>
  )
}

// ---------------------------------------------------------------- the panel and its settings

const BLANK = { name: '', head: 'base-keeper', model: 'claude-sonnet-5-5', reads: true, enabled: true, role: '' }

function PanelEditor({ h, fail, face, onClose }) {
  const [open, setOpen] = useState(null) // a member being edited, or BLANK for a new one
  const [saving, setSaving] = useState(false)
  const send = async (body) => {
    setSaving(true)
    try {
      await post('holodeck/panel', body)
      setOpen(null)
    } catch (error) {
      fail(error)
    } finally {
      setSaving(false)
    }
  }
  const set = (k, v) => setOpen((m) => ({ ...m, [k]: v }))
  return (
    <section aria-label="The design panel" className="flex flex-col gap-3 rounded-[1.2vw_0.3vw] border border-line bg-panel p-4">
      <div className="flex flex-wrap items-center gap-3">
        <h3 className="m-0 mr-auto text-lg font-bold tracking-[0.06em]">The design panel</h3>
        <Button onClick={() => setOpen(BLANK)}>Add a specialist</Button>
        <ConfirmButton confirm="Press again to reset" onConfirm={() => send({ action: 'reset' })}>
          Reset to the five
        </ConfirmButton>
        {onClose && <Button onClick={onClose}>Close</Button>}
      </div>
      <p className="m-0 text-sm text-dim">Each specialist works under one of the crew's department heads: they start with what the head has noted about the system, and at the end of a session the head is told what was decided. Voices are set on the Crew screen.</p>
      <ul className="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(300px,1fr))] gap-3 p-0">
        {h.panel.map((m) => (
          <li key={m.id} className={`flex gap-3 rounded-md border border-line p-3 ${m.enabled ? '' : 'opacity-60'}`}>
            <Portrait agent={face[m.id]} size={64} />
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <span className="font-bold">{m.name}</span>
              <span className="text-xs text-dim">
                {m.station} · under {m.headName} · {m.model.replace('claude-', '')} · {m.reads ? 'reads the code' : 'does not read code'}
                {m.enabled ? '' : ' · off'}
              </span>
              <span className="line-clamp-2 text-sm text-dim">{m.role}</span>
              <Button className="self-start" onClick={() => setOpen(m)}>
                Edit
              </Button>
            </div>
          </li>
        ))}
      </ul>
      {open && (
        <form
          className="flex flex-col gap-3 rounded-md border border-cyan p-4"
          onSubmit={(e) => {
            e.preventDefault()
            send({ member: open, isNew: !open.id })
          }}
        >
          <div className="flex flex-wrap gap-3">
            <div className="min-w-56 flex-1">
              <Field label="Name">
                <input className={inputClass} value={open.name} onChange={(e) => set('name', e.target.value)} />
              </Field>
            </div>
            <div className="min-w-56 flex-1">
              <Field label="Works under">
                <select className={inputClass} value={open.head} onChange={(e) => set('head', e.target.value)}>
                  {Object.entries(HEADS).map(([id, station]) => (
                    <option key={id} value={id}>
                      {station}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
            <div className="min-w-56 flex-1">
              <Field label="Model">
                <ModelSelect value={open.model} onChange={(v) => set('model', v)} />
              </Field>
            </div>
          </div>
          <Field label="What they bring" hint="Written to them: their role, what they push for, what they ask about.">
            <textarea className={`${inputClass} min-h-28 py-2`} value={open.role} onChange={(e) => set('role', e.target.value)} />
          </Field>
          <div className="flex flex-wrap items-center gap-4 text-sm">
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={open.reads} onChange={(e) => set('reads', e.target.checked)} />
              Reads the code (read-only)
            </label>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={open.enabled} onChange={(e) => set('enabled', e.target.checked)} />
              On the panel
            </label>
            <span className="mr-auto" />
            {open.id && (
              <ConfirmButton tone="coral" confirm="Press again to remove" onConfirm={() => send({ action: 'remove', id: open.id })}>
                Remove
              </ConfirmButton>
            )}
            <Button onClick={() => setOpen(null)}>Cancel</Button>
            <Button tone="mint" type="submit" disabled={saving}>
              Save
            </Button>
          </div>
        </form>
      )}
    </section>
  )
}

// ---------------------------------------------------------------- the session

function Member({ m, face, said, speaking, thinking }) {
  const last = said.findLast((x) => x.from === m.id && x.text)
  return (
    <li
      className={`flex items-start gap-[0.8vw] rounded-[1vw_0.3vw_1vw_0.3vw] border bg-panel p-[0.6vw] transition-shadow ${
        speaking ? 'border-cyan shadow-[0_0_2vw_rgba(92,214,255,0.35)]' : thinking ? 'border-amber' : 'border-line'
      }`}
    >
      <div className="w-[5vw] shrink-0">
        <Portrait agent={face} size="100%" />
      </div>
      <div className="flex min-w-0 flex-col gap-[0.2vw]">
        <span className="text-[1.25vw] leading-tight font-bold">{m.name}</span>
        <span className="text-[0.8vw] tracking-[0.08em] text-dim uppercase">{m.station}</span>
        <span className={`line-clamp-3 text-[0.95vw] leading-snug ${speaking ? 'text-text' : 'text-dim'}`}>
          {speaking ? last?.text || 'Speaking…' : thinking ? 'Thinking…' : last ? clip(last.text, 160) : 'Listening.'}
        </span>
      </div>
    </li>
  )
}

function Board({ s, fail }) {
  const shown = s.boards.find((b) => b.id === s.shown) || s.boards.at(-1) || null
  const [peek, setPeek] = useState(true) // look at a waiting drawing rather than the board
  const seen = useRef(s.proposal?.id)
  useEffect(() => {
    if (s.proposal && s.proposal.id !== seen.current) {
      seen.current = s.proposal.id
      setPeek(true)
    }
  }, [s.proposal])
  const act = (body) => post('holodeck/board', body).catch(fail)
  const waiting = s.proposal && peek ? s.proposal : null
  const html = waiting ? waiting.html : shown?.html || ''

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-[0.6vw]">
      <div className="flex flex-wrap items-center gap-[0.5vw]">
        {s.boards.map((b) => (
          <button
            key={b.id}
            onClick={() => act({ action: 'show', board: b.id })}
            className={`rounded-[0.8vw_0.2vw] border px-[0.9vw] py-[0.3vw] text-[1vw] ${b.id === shown?.id && !waiting ? 'border-cyan bg-[#0E2440] text-cyan' : 'border-line text-dim'}`}
          >
            {b.title}
          </button>
        ))}
        {shown && shown.versions > 1 && !waiting && (
          <span className="ml-auto flex items-center gap-[0.4vw] font-mono text-[0.9vw] text-dim">
            <button aria-label="Earlier version" disabled={shown.at === 0} onClick={() => act({ action: 'version', board: shown.id, version: shown.at - 1 })} className="px-[0.4vw] disabled:opacity-30">
              ‹
            </button>
            version {shown.at + 1} of {shown.versions}
            <button aria-label="Later version" disabled={shown.at === shown.versions - 1} onClick={() => act({ action: 'version', board: shown.id, version: shown.at + 1 })} className="px-[0.4vw] disabled:opacity-30">
              ›
            </button>
          </span>
        )}
        {s.drawing && (
          <span className="ml-auto animate-pulse text-[0.95vw] text-amber">
            Drawing "{s.drawing.title}"…
          </span>
        )}
      </div>
      <div className={`relative min-h-0 flex-1 overflow-hidden rounded-[1.4vw_0.4vw_1.4vw_0.4vw] border-2 bg-[#0B1220] ${waiting ? 'border-amber' : 'border-line'}`}>
        {html ? (
          // Sealed: a drawing cannot run scripts, reach the network or touch this page.
          <iframe title={waiting ? `Proposed: ${waiting.title}` : shown?.title || 'Board'} sandbox="" srcDoc={html} className="absolute inset-0 size-full border-0" />
        ) : (
          <p className="m-0 grid h-full place-items-center text-[1.4vw] text-dim">{s.drawing ? 'The first board is being drawn…' : 'Nothing on the board yet.'}</p>
        )}
        {s.proposal && (
          <div className="absolute inset-x-[1vw] bottom-[0.8vw] flex items-center gap-[0.8vw] rounded-[0.8vw] border border-amber bg-[#1A1408]/95 px-[1vw] py-[0.4vw]">
            <span className="mr-auto line-clamp-2 min-w-0 flex-1 text-[0.95vw] leading-snug text-amber" title={s.proposal.why}>
              <b>{peek ? 'Proposed' : 'Waiting'}: {s.proposal.title}.</b> <span className="text-dim">Say yes to put it up.</span> {s.proposal.why}
            </span>
            <Button onClick={() => setPeek(!peek)}>{peek ? 'Show the board' : 'Show the drawing'}</Button>
            <Button tone="ghost" onClick={() => act({ action: 'reject' })}>
              Leave it
            </Button>
            <Button tone="mint" onClick={() => act({ action: 'apply' })}>
              Put it up
            </Button>
          </div>
        )}
      </div>
    </div>
  )
}

function Transcript({ s, names }) {
  const end = useRef(null)
  const shown = s.messages.slice(-12)
  // A block, not an arrow's value: Chrome's scrollIntoView now returns a promise, and React would take it for a cleanup.
  useEffect(() => {
    end.current?.scrollIntoView({ block: 'end' })
  }, [s.messages.length])
  return (
    <ol aria-label="The conversation" className="m-0 flex max-h-[18vh] list-none flex-col gap-[0.4vw] overflow-auto p-0 pr-[0.5vw]">
      {shown.map((m) => (
        <li key={`${m.at} ${m.from}`} className="text-[1vw] leading-snug">
          <span className={`font-bold ${m.from === 'you' ? 'text-amber' : 'text-cyan'}`}>{names[m.from] || m.from}: </span>
          {m.error ? <span className="text-coral">{m.error}</span> : <span>{m.text}</span>}
        </li>
      ))}
      <li ref={end} aria-hidden="true" />
    </ol>
  )
}

function Room({ state, h, fail, editing, setEditing }) {
  const s = h.session
  const speaker = useSpeaker()
  const members = h.panel.filter((m) => m.enabled)
  const face = faces(h.panel, state.crew?.agents)
  const half = Math.ceil(members.length / 2)
  const names = { you: 'You', chair: state.crew?.agents?.find((a) => a.id === 'crew-lead')?.name || 'Chair', ...Object.fromEntries(h.panel.map((m) => [m.id, m.name])) }
  const [text, setText] = useState('')
  const send = async (e) => {
    e.preventDefault()
    const said = text.trim()
    if (!said) return
    setText('')
    try {
      await post('holodeck/say', { text: said })
    } catch (error) {
      fail(error)
    }
  }
  const side = (list) => (
    <ul className="m-0 flex w-[19vw] shrink-0 list-none flex-col gap-[0.8vw] overflow-hidden p-0">
      {list.map((m) => (
        <Member key={m.id} m={m} face={face[m.id]} said={s.messages} speaking={speaker === m.id} thinking={s.busy?.who === m.id || s.drawing?.by === m.id} />
      ))}
    </ul>
  )

  if (editing) {
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-auto px-[2vw] pt-[1.4vw]">
        <PanelEditor h={h} fail={fail} face={face} onClose={() => setEditing(false)} />
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-[0.9vw] px-[1.6vw] pt-[1.1vw]">
      <header className="flex items-end gap-[1.5vw]">
        <div className="mr-auto flex min-w-0 flex-col">
          <span className="font-mono text-[0.85vw] tracking-[0.3em] text-cyan">HOLODECK · {short(s.repo).toUpperCase()}</span>
          <h2 className="m-0 truncate text-[2.1vw] leading-tight font-bold">{s.topic}</h2>
        </div>
        {s.busy?.who === 'chair' && <span className="animate-pulse text-[1vw] text-amber">The chair is writing the note…</span>}
        <Button onClick={() => setEditing(true)}>Panel</Button>
        <Button tone="amber" disabled={Boolean(s.busy)} onClick={() => post('holodeck/say', { text: 'Wrap up' }).catch(fail)}>
          Wrap up
        </Button>
        <ConfirmButton tone="coral" confirm="Press again to end" onConfirm={() => post('holodeck/end').catch(fail)}>
          End session
        </ConfirmButton>
      </header>

      <div className="flex min-h-0 flex-1 gap-[1.2vw]">
        {side(members.slice(0, half))}
        <section aria-label="The board" className="flex min-w-0 flex-1 flex-col gap-[0.8vw]">
          <Board s={s} fail={fail} />
          {s.wrap && (
            <div className="shrink-0 rounded-[0.8vw] border border-mint px-[1vw] py-[0.5vw] text-[0.95vw]">
              <span className="font-bold text-mint">
                Wrapped up: {s.wrap.decisions.length} decisions, {s.wrap.open.length} open questions{s.wrap.stories.length ? `, ${s.wrap.stories.length} ${s.wrap.stories.length === 1 ? 'story' : 'stories'} on ${short(s.repo)}'s Proposals` : ''}.
              </span>
              <span className="block truncate font-mono text-[0.8vw] text-dim" title={s.wrap.file}>
                {s.wrap.file}
              </span>
            </div>
          )}
          <Transcript s={s} names={names} />
          <form onSubmit={send} className="flex gap-[0.6vw]">
            <label htmlFor="holo-say" className="sr-only">
              Say something to the panel
            </label>
            <input id="holo-say" className={`${inputClass} flex-1`} value={text} placeholder={s.busy ? 'The panel is talking; what you say is answered next' : 'Say something to the panel, or speak: "Computer, …"'} onChange={(e) => setText(e.target.value)} />
            <Button tone="cyan" type="submit" disabled={!text.trim()}>
              Say
            </Button>
          </form>
        </section>
        {side(members.slice(half))}
      </div>
    </div>
  )
}
