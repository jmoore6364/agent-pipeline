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

// ---------------------------------------------------------------- the room in 3D

let roomModule = null // three.js and the room: loaded the first time they are wanted, never for the flat screen alone
const loadRoom = () => (roomModule ||= import('../vr/room.js'))

/**
 * The session as a room: a 3D preview over the flat screen, or in a VR headset. Either
 * is only a view: the session, the flat screen and comms carry on as they are, and
 * leaving puts you back on the flat screen where you were.
 */
function useSpace({ s, members, face, names, speaker, fail }) {
  const [mode, setMode] = useState('flat') // flat | preview | vr
  const [xrOk, setXrOk] = useState(false)
  const [mod, setMod] = useState(null)
  const [prompt, setPrompt] = useState(false) // "Computer, enter VR": the browser still needs a press
  const [near, setNear] = useState(false) // standing at the board, in the 3D view
  const host = useRef(null)
  const facesEl = useRef(null)
  const room = useRef(null)

  useEffect(() => {
    navigator.xr
      ?.isSessionSupported?.('immersive-vr')
      .then((ok) => {
        setXrOk(ok)
        if (ok) loadRoom().then(setMod) // ready before the press, which must open the headset at once
      })
      .catch(() => {})
  }, [])

  const view = () => {
    const svg = (id) => {
      const el = facesEl.current?.querySelector(`[data-face="${id}"] svg`)
      return el ? new XMLSerializer().serializeToString(el) : ''
    }
    return {
      s,
      members: members.map((m) => ({ id: m.id, name: m.call || m.name, role: `${m.id === s.chair ? 'Chair · ' : ''}${m.call ? m.name : m.station}`, face: svg(m.id) })),
      speaker,
      names
    }
  }

  const ensure = (module = mod) => {
    if (room.current) return room.current
    if (!module || !host.current) return null
    room.current = module.createRoom(host.current, {
      act: (body) => post('holodeck/board', body).catch(fail),
      talk: (down) => dispatchEvent(new CustomEvent('ship-talk', { detail: down })),
      left: () => setMode('flat'),
      walked: (at) => setNear(at > 0.5)
    })
    room.current.update(view())
    return room.current
  }

  // Each change of the session reaches the room; it repaints only what changed.
  useEffect(() => {
    room.current?.update(view())
  })

  // With a headset there, the room is made ready before the press: what is slow about it
  // would otherwise hold the page up long enough for the browser to call it unresponsive.
  useEffect(() => {
    if (!xrOk || !mod) return
    const idle = setTimeout(() => ensure()?.prepare().catch(() => {}), 500)
    return () => clearTimeout(idle)
  }, [xrOk, mod]) // eslint-disable-line react-hooks/exhaustive-deps

  // Back to the flat screen: the room rests if a headset may want it again, else it is put away.
  useEffect(() => {
    if (mode !== 'flat' || !room.current || room.current.presenting) return
    if (xrOk) return room.current.rest()
    room.current.dispose()
    room.current = null
  }, [mode, xrOk])
  useEffect(() => () => room.current?.dispose(), [])

  const enter = () => {
    setPrompt(false)
    if (!xrOk) return fail(new Error('No VR headset found. Start SteamVR with the headset on, then reload this page.'))
    const r = ensure()
    if (!r) return fail(new Error('The room is still loading: press again in a moment.'))
    r.enterVR()
      .then(() => setMode('vr'))
      .catch((error) => fail(new Error(`VR did not start: ${error.message}`)))
  }
  const leave = () => {
    setPrompt(false)
    room.current?.exitVR()
    setMode('flat')
  }
  const preview = async () => {
    try {
      const module = mod || (await loadRoom())
      setMod(module)
      setMode('preview')
      requestAnimationFrame(() => {
        const r = ensure(module)
        r?.wake()
        r?.sound()
      })
    } catch (error) {
      fail(new Error(`The 3D view did not load: ${error.message}`))
    }
  }

  // "Computer, enter VR" and "Computer, leave VR", passed on by comms.
  useEffect(() => {
    const on = (e) => {
      window.holoVr = null
      if (e.detail === 'leave') leave()
      else setPrompt(true)
    }
    addEventListener('holo-vr', on)
    if (window.holoVr && Date.now() - window.holoVr.at < 5000) on({ detail: window.holoVr.want })
    return () => removeEventListener('holo-vr', on)
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const buttons = (
    <>
      <Button onClick={mode === 'preview' ? () => setMode('flat') : preview}>{mode === 'preview' ? 'Flat view' : '3D view'}</Button>
      {mode === 'preview' && <Button onClick={() => room.current?.walk(near ? 0 : 1)}>{near ? 'Back to my seat' : 'Go to the board'}</Button>}
      {xrOk &&
        (mode === 'vr' ? (
          <Button tone="coral" onClick={leave}>
            Leave VR
          </Button>
        ) : (
          <Button tone="cyan" onClick={enter} className={prompt ? 'animate-pulse' : ''}>
            Enter VR
          </Button>
        ))}
    </>
  )
  const stage = (
    <>
      <div
        ref={host}
        aria-label={mode === 'preview' ? 'The room in 3D: drag to look around, the wheel or W and S to walk to the board and back, click a button or a board to use it' : undefined}
        aria-hidden={mode !== 'preview'}
        className={mode === 'preview' ? 'absolute inset-0 z-10 overflow-hidden rounded-[1vw] border border-line' : 'pointer-events-none fixed top-0 left-0 size-px opacity-0'}
      />
      {prompt && (
        <div className="absolute inset-0 z-20 grid place-items-center bg-[#070D18]/80">
          <div className="flex flex-col items-center gap-[1vw] rounded-[1vw] border border-cyan bg-panel px-[3vw] py-[2vw] text-center">
            <span className="text-[1.6vw] font-bold">{xrOk ? 'Press Enter VR to go in' : 'No VR headset found'}</span>
            <span className="max-w-[36vw] text-[1vw] text-dim">
              {xrOk
                ? "The browser opens the headset only on a press: click it here, or from the headset through SteamVR's desktop view."
                : 'Start SteamVR with the headset on, then reload this page. Meanwhile, 3D view shows the room here.'}
            </span>
            <div className="flex gap-[0.8vw]">
              {xrOk ? (
                <Button tone="cyan" onClick={enter}>
                  Enter VR
                </Button>
              ) : (
                <Button
                  tone="cyan"
                  onClick={() => {
                    setPrompt(false)
                    preview()
                  }}
                >
                  3D view
                </Button>
              )}
              <Button tone="ghost" onClick={() => setPrompt(false)}>
                Not now
              </Button>
            </div>
          </div>
        </div>
      )}
      <div hidden ref={facesEl}>
        {members.map((m) => (
          <div key={m.id} data-face={m.id}>
            <Portrait agent={face[m.id]} size={256} />
          </div>
        ))}
      </div>
    </>
  )
  return { mode, buttons, stage }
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
  if (h.viewing) return <PastRoom state={state} h={h} fail={fail} />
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
  const [room, setRoom] = useState(null) // null: everyone switched on, the product lead in the chair
  const chosen = room || { ids: h.panel.filter((m) => m.enabled).map((m) => m.id), chair: 'product-lead' }
  const start = async (e) => {
    e.preventDefault()
    setBusy(true)
    try {
      await post('holodeck/start', { repo, topic, room: chosen.ids, chair: chosen.chair })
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
        <Button tone="mint" type="submit" disabled={busy || !repo || !topic.trim() || !chosen.ids.length}>
          {busy ? 'Opening…' : 'Start the session'}
        </Button>
      </form>
      <RoomPicker panel={h.panel} ids={chosen.ids} chair={chosen.chair} onChange={(ids, chair) => setRoom({ ids, chair })} />
      <PastList h={h} fail={fail} />
      <PanelEditor h={h} fail={fail} face={faces(h.panel, state.crew?.agents)} />
    </div>
  )
}

// ---------------------------------------------------------------- who is in the room

/** Who is in the room, ticked, and who of them chairs. The chair follows when the one chairing leaves. */
function RoomPicker({ panel, ids, chair, onChange, onClose }) {
  const lead = (list, c) => (list.includes(c) ? c : list.includes('product-lead') ? 'product-lead' : list[0] || '')
  const toggle = (id) => {
    const next = ids.includes(id) ? ids.filter((x) => x !== id) : panel.map((m) => m.id).filter((x) => x === id || ids.includes(x))
    onChange(next, lead(next, chair))
  }
  return (
    <section aria-label="Who is in the room" className="flex flex-col gap-3 rounded-[1.2vw_0.3vw] border border-line bg-panel p-4">
      <div className="flex flex-wrap items-center gap-3">
        <h3 className="m-0 mr-auto text-lg font-bold tracking-[0.06em]">Who is in the room</h3>
        <label className="flex items-center gap-2 text-sm">
          Chair
          <select aria-label="Who chairs" className={`${inputClass} w-auto`} value={lead(ids, chair)} onChange={(e) => onChange(ids, e.target.value)} disabled={!ids.length}>
            {panel
              .filter((m) => ids.includes(m.id))
              .map((m) => (
                <option key={m.id} value={m.id}>
                  {m.call ? `${m.call} (${m.name})` : m.name}
                </option>
              ))}
          </select>
        </label>
        {onClose && <Button onClick={onClose}>Done</Button>}
      </div>
      <p className="m-0 text-sm text-dim">
        A smaller room for a smaller question. The chair opens the session, answers what is put to the room, drafts the stories onto the board and wraps up. By voice: "bring Juno in", "Theo can go", "make Iris chair".
      </p>
      <ul className="m-0 flex list-none flex-wrap gap-2 p-0">
        {panel.map((m) => (
          <li key={m.id}>
            <label className={`flex min-h-11 cursor-pointer items-center gap-2 rounded-md border px-3 text-sm ${ids.includes(m.id) ? 'border-cyan text-text' : 'border-line text-dim'}`}>
              <input type="checkbox" checked={ids.includes(m.id)} onChange={() => toggle(m.id)} />
              {m.call ? `${m.call} · ${m.name}` : m.name}
              {lead(ids, chair) === m.id && <span className="font-mono text-xs text-amber">chair</span>}
            </label>
          </li>
        ))}
      </ul>
      {!ids.length && <p className="m-0 text-sm text-coral">Pick at least one.</p>}
    </section>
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
              <span className="font-bold">
                {m.call ? `${m.call} · ` : ''}
                {m.name}
              </span>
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
              <Field label="Name, to call them by">
                <input className={inputClass} value={open.call || ''} placeholder="Iris" onChange={(e) => set('call', e.target.value)} />
              </Field>
            </div>
            <div className="min-w-56 flex-1">
              <Field label="Role">
                <input className={inputClass} value={open.name} placeholder="Architect" onChange={(e) => set('name', e.target.value)} />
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

function Member({ m, face, said, speaking, thinking, chair = false }) {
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
        <span className="text-[1.25vw] leading-tight font-bold">{m.call || m.name}</span>
        <span className="text-[0.8vw] tracking-[0.08em] text-dim uppercase">
          {chair && <span className="text-amber">Chair · </span>}
          {m.call ? `${m.name} · ${m.station}` : m.station}
        </span>
        <span className={`line-clamp-3 text-[0.95vw] leading-snug ${speaking ? 'text-text' : 'text-dim'}`}>
          {speaking ? last?.text || 'Speaking…' : thinking ? 'Thinking…' : last ? clip(last.text, 160) : 'Listening.'}
        </span>
      </div>
    </li>
  )
}

/**
 * Zoom and move a drawing: the wheel or pinch zooms at the pointer, a drag moves it,
 * Fit puts it back. The drawing itself never takes the pointer, so it cannot steal one.
 */
function useZoom() {
  const box = useRef(null)
  const [z, setZ] = useState({ k: 1, x: 0, y: 0 })
  const drag = useRef(null)
  const zoomAt = (factor, cx, cy) =>
    setZ((p) => {
      const k = Math.min(6, Math.max(1, p.k * factor))
      if (k === 1) return { k: 1, x: 0, y: 0 }
      // The point under the pointer stays under it.
      return { k, x: cx - ((cx - p.x) * k) / p.k, y: cy - ((cy - p.y) * k) / p.k }
    })
  useEffect(() => {
    const el = box.current
    if (!el) return
    const wheel = (e) => {
      e.preventDefault()
      const r = el.getBoundingClientRect()
      zoomAt(Math.exp(-e.deltaY * 0.0015), e.clientX - r.left, e.clientY - r.top)
    }
    el.addEventListener('wheel', wheel, { passive: false })
    return () => el.removeEventListener('wheel', wheel)
  })
  const center = (factor) => {
    const r = box.current?.getBoundingClientRect()
    if (r) zoomAt(factor, r.width / 2, r.height / 2)
  }
  const handlers = {
    onPointerDown: (e) => {
      if (z.k === 1) return
      drag.current = { x: e.clientX, y: e.clientY, from: z }
      e.currentTarget.setPointerCapture(e.pointerId)
    },
    onPointerMove: (e) => {
      const d = drag.current
      if (d) setZ({ ...d.from, x: d.from.x + e.clientX - d.x, y: d.from.y + e.clientY - d.y })
    },
    onPointerUp: () => (drag.current = null)
  }
  const style = { transform: `translate(${z.x}px, ${z.y}px) scale(${z.k})`, transformOrigin: '0 0' }
  const full = () => (document.fullscreenElement ? document.exitFullscreen() : box.current?.parentElement?.requestFullscreen?.())
  const controls = (
    <div className="absolute top-[0.6vw] right-[0.6vw] z-10 flex gap-[0.3vw]">
      <Button aria-label="Zoom out" className="min-h-9 px-3" onClick={() => center(1 / 1.4)} disabled={z.k === 1}>
        −
      </Button>
      <Button aria-label="Zoom in" className="min-h-9 px-3" onClick={() => center(1.4)}>
        +
      </Button>
      <Button className="min-h-9" onClick={() => setZ({ k: 1, x: 0, y: 0 })} disabled={z.k === 1}>
        Fit
      </Button>
      <Button className="min-h-9" onClick={full}>
        Full screen
      </Button>
    </div>
  )
  return { box, style, handlers, controls, zoomed: z.k > 1, reset: () => setZ({ k: 1, x: 0, y: 0 }) }
}

const STATE = {
  draft: ['Draft', 'text-dim border-line'],
  issue: ['Issue', 'text-mint border-mint'],
  waiting: ['On Proposals', 'text-amber border-amber']
}

/** The stories as the chair has them: each with its checklist, the decisions it builds, and its boards to switch to. */
function StoriesBoard({ s, act }) {
  const items = s.stories?.items || []
  return (
    <div className="absolute inset-0 overflow-auto p-[1vw]">
      <p className="m-0 mb-[0.8vw] text-[1vw] text-dim">
        {s.stories?.wrapped
          ? `Written up and approved at the wrap-up: GitHub issues on ${short(s.repo)}, not queued. Queue them when you want the pipeline to start.`
          : 'A draft: nothing is filed until you wrap up, when each story becomes a GitHub issue, and two or more get an epic over them. Say what to change, then "show the stories" again.'}
      </p>
      {s.stories?.epic && (
        <a href={s.stories.epic.url} target="_blank" rel="noreferrer" className="mb-[0.8vw] flex items-baseline gap-[0.6vw] rounded-[0.8vw_0.2vw] border border-violet bg-panel px-[0.8vw] py-[0.5vw] text-violet no-underline">
          <span className="font-mono text-[0.9vw]">EPIC #{s.stories.epic.issue}</span>
          <span className="text-[1.1vw] font-bold text-text">{s.stories.epic.title}</span>
          <span className="ml-auto text-[0.85vw] text-dim">{s.stories.epic.stories} stories, in build order · queue it to build them in turn</span>
        </a>
      )}
      <ol className="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(24vw,1fr))] gap-[0.8vw] p-0">
        {items.map((x, i) => (
          <li key={x.title} className="flex flex-col gap-[0.4vw] rounded-[0.8vw_0.2vw] border border-line bg-panel p-[0.8vw]">
            <div className="flex items-start gap-[0.5vw]">
              <span className="font-mono text-[1vw] text-dim">{i + 1}</span>
              <h4 className="m-0 flex-1 text-[1.15vw] leading-tight font-bold">{x.title}</h4>
              {x.url ? (
                <a href={x.url} target="_blank" rel="noreferrer" className={`rounded border px-[0.4vw] font-mono text-[0.75vw] whitespace-nowrap ${STATE.issue[1]}`}>
                  #{x.issue}
                  {x.earlier ? ' · before' : ''}
                </a>
              ) : (
                <span className={`rounded border px-[0.4vw] font-mono text-[0.75vw] whitespace-nowrap ${STATE[x.state]?.[1] || ''}`}>{STATE[x.state]?.[0] || x.state}</span>
              )}
            </div>
            {x.added && <span className="text-[0.8vw] text-amber">Added by the chair to cover a decision</span>}
            <p className="m-0 text-[0.9vw] leading-snug text-dim">{x.why}</p>
            {x.criteria.length > 0 && (
              <ul className="m-0 flex list-none flex-col gap-[0.15vw] p-0 text-[0.85vw]">
                {x.criteria.map((c) => (
                  <li key={c}>☐ {c}</li>
                ))}
              </ul>
            )}
            {x.decisions.length > 0 && (
              <ul className="m-0 list-disc pl-[1vw] text-[0.8vw] text-dim">
                {x.decisions.map((d) => (
                  <li key={d}>{d}</li>
                ))}
              </ul>
            )}
            <div className="mt-auto flex flex-wrap gap-[0.3vw]">
              {(x.boards.length ? x.boards : s.boards.map((b) => b.title)).map((t) => {
                const b = s.boards.find((y) => y.title.toLowerCase() === t.toLowerCase()) || s.boards.find((y) => y.title.toLowerCase().includes(t.toLowerCase()))
                return b ? (
                  <button key={t} onClick={() => act({ action: 'show', board: b.id })} className="rounded-[0.6vw_0.15vw] border border-violet px-[0.6vw] py-[0.15vw] text-[0.85vw] text-violet">
                    {b.title}
                  </button>
                ) : null
              })}
            </div>
          </li>
        ))}
      </ol>
      {!items.length && <p className="m-0 text-[1.2vw] text-dim">No stories yet.</p>}
    </div>
  )
}

function Board({ s, fail }) {
  const stories = s.shown === 'stories' && s.stories
  const shown = stories ? null : s.boards.find((b) => b.id === s.shown) || s.boards.at(-1) || null
  const [peek, setPeek] = useState(true) // look at a waiting drawing rather than the board
  const seen = useRef(s.proposal?.id)
  const zoom = useZoom()
  useEffect(() => {
    if (s.proposal && s.proposal.id !== seen.current) {
      seen.current = s.proposal.id
      setPeek(true)
    }
  }, [s.proposal])
  const act = (body) => post('holodeck/board', body).catch(fail)
  const waiting = s.proposal && peek ? s.proposal : null
  const html = waiting ? waiting.html : shown?.html || ''
  // A new drawing starts at the whole picture.
  useEffect(() => zoom.reset(), [html]) // eslint-disable-line react-hooks/exhaustive-deps
  const tab = (on) => `rounded-[0.8vw_0.2vw] border px-[0.9vw] py-[0.3vw] text-[1vw] ${on ? 'border-cyan bg-[#0E2440] text-cyan' : 'border-line text-dim'}`

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-[0.6vw]">
      <div className="flex flex-wrap items-center gap-[0.5vw]">
        {s.boards.map((b) => (
          <button key={b.id} onClick={() => act({ action: 'show', board: b.id })} className={tab(b.id === shown?.id && !waiting)}>
            {b.title}
          </button>
        ))}
        {s.stories && (
          <button onClick={() => act({ action: 'show', board: 'stories' })} className={`${tab(Boolean(stories) && !waiting)} border-dashed`}>
            Stories ({s.stories.items.length})
          </button>
        )}
        <button
          onClick={() => act({ action: 'draft' })}
          disabled={Boolean(s.busy)}
          title="The chair drafts the stories onto the board, filing nothing"
          className="rounded-[0.8vw_0.2vw] border border-dashed border-amber px-[0.9vw] py-[0.3vw] text-[1vw] text-amber disabled:opacity-40"
        >
          {s.busy?.drafting ? 'Drafting the stories…' : s.stories ? 'Redraft stories' : 'Draft stories'}
        </button>
        {s.shelf?.length > 0 && (
          <select
            value=""
            onChange={(e) => e.target.value && act({ action: 'shelf', item: e.target.value })}
            title='Your design artifacts, copied here. Or say "put up" and its name.'
            className="rounded-[0.8vw_0.2vw] border border-violet bg-transparent px-[0.6vw] py-[0.3vw] text-[1vw] text-violet"
          >
            <option value="">From the shelf…</option>
            {s.shelf.map((x) => (
              <option key={x.id} value={x.id}>
                {x.title}
              </option>
            ))}
          </select>
        )}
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
        {stories && !waiting ? (
          <StoriesBoard s={s} act={act} />
        ) : html ? (
          <>
            <div ref={zoom.box} {...zoom.handlers} className={`absolute inset-0 overflow-hidden ${zoom.zoomed ? 'cursor-grab' : ''}`}>
              <div className="absolute inset-0" style={zoom.style}>
                {/* Sealed: a drawing cannot run scripts, reach the network or touch this page. */}
                <iframe title={waiting ? `Proposed: ${waiting.title}` : shown?.title || 'Board'} sandbox="" srcDoc={html} className="pointer-events-none absolute inset-0 size-full border-0" />
              </div>
            </div>
            {zoom.controls}
          </>
        ) : (
          <p className="m-0 grid h-full place-items-center text-[1.4vw] text-dim">{s.drawing ? 'The first board is being drawn…' : 'Nothing on the board yet.'}</p>
        )}
        {s.proposal && (
          <div className="absolute inset-x-[1vw] bottom-[0.8vw] z-10 flex items-center gap-[0.8vw] rounded-[0.8vw] border border-amber bg-[#1A1408]/95 px-[1vw] py-[0.4vw]">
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

function Transcript({ s, names, all = false }) {
  const end = useRef(null)
  const shown = all ? s.messages : s.messages.slice(-12)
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
  // Only those in the room: the ones chosen for this session, in the panel's order.
  const members = h.panel.filter((m) => (s.room || []).includes(m.id))
  const face = faces(h.panel, state.crew?.agents)
  const half = Math.ceil(members.length / 2)
  const names = { you: 'You', computer: 'Computer', chair: 'Chair', ...Object.fromEntries(h.panel.map((m) => [m.id, m.call || m.name])) }
  const chair = h.panel.find((m) => m.id === s.chair)
  const [text, setText] = useState('')
  const space = useSpace({ s, members, face, names, speaker, fail })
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
        <Member key={m.id} m={m} face={face[m.id]} said={s.messages} chair={m.id === s.chair} speaking={speaker === m.id} thinking={s.busy?.who === m.id || s.drawing?.by === m.id} />
      ))}
    </ul>
  )

  if (editing === 'past') {
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-auto px-[2vw] pt-[1.4vw]">
        <PastList h={h} fail={fail} onClose={() => setEditing(false)} />
      </div>
    )
  }
  if (editing === 'room') {
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-auto px-[2vw] pt-[1.4vw]">
        <RoomPicker panel={h.panel} ids={s.room || []} chair={s.chair} onChange={(room, c) => room.length && post('holodeck/room', { room, chair: c }).catch(fail)} onClose={() => setEditing(false)} />
      </div>
    )
  }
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
          <span className="font-mono text-[0.85vw] tracking-[0.3em] text-cyan">
            HOLODECK · {short(s.repo).toUpperCase()}
            {chair ? ` · ${(chair.call || chair.name).toUpperCase()} CHAIRS` : ''}
          </span>
          <h2 className="m-0 truncate text-[2.1vw] leading-tight font-bold">{s.topic}</h2>
        </div>
        {s.busy?.wrapping && <span className="animate-pulse text-[1vw] text-amber">{chair?.call || 'The chair'} is writing the note…</span>}
        {space.mode === 'vr' && <span className="animate-pulse text-[1vw] text-cyan">In VR</span>}
        {space.buttons}
        <Button onClick={() => setEditing('past')}>Past sessions</Button>
        <Button onClick={() => setEditing('room')}>Room</Button>
        <Button onClick={() => setEditing(true)}>Panel</Button>
        <Button tone="amber" disabled={Boolean(s.busy)} onClick={() => post('holodeck/say', { text: 'Wrap up' }).catch(fail)}>
          Wrap up
        </Button>
        <ConfirmButton tone="coral" confirm="Press again to end" onConfirm={() => post('holodeck/end').catch(fail)}>
          End session
        </ConfirmButton>
      </header>

      <div className="relative flex min-h-0 flex-1 gap-[1.2vw]">
        {space.stage}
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

// ---------------------------------------------------------------- past sessions

const day = (iso) => new Date(iso).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })

/** Sessions that have ended, newest first: open one to look back over it, or resume it. */
function PastList({ h, fail, onClose }) {
  const [system, setSystem] = useState('')
  const act = (action, id) => post('holodeck/past', { action, id }).then(() => onClose?.(), fail)
  const systems = [...new Set(h.past.map((p) => p.repo))]
  const shown = h.past.filter((p) => !system || p.repo === system)
  const names = Object.fromEntries(h.panel.map((m) => [m.id, m.call || m.name]))
  return (
    <section aria-label="Past sessions" className="flex flex-col gap-3 rounded-[1.2vw_0.3vw] border border-line bg-panel p-4">
      <div className="flex flex-wrap items-center gap-3">
        <h3 className="m-0 mr-auto text-lg font-bold tracking-[0.06em]">Past sessions</h3>
        {systems.length > 1 && (
          <select aria-label="Which system" className={`${inputClass} w-auto`} value={system} onChange={(e) => setSystem(e.target.value)}>
            <option value="">Every system</option>
            {systems.map((r) => (
              <option key={r} value={r}>
                {short(r)}
              </option>
            ))}
          </select>
        )}
        {onClose && <Button onClick={onClose}>Close</Button>}
      </div>
      {!shown.length && <p className="m-0 text-sm text-dim">None yet. A session is kept here when it ends; say "Computer, open the last Holodeck session" to look at one.</p>}
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {shown.map((p) => (
          <li key={p.id} className="flex flex-wrap items-center gap-3 border-b border-line pb-2">
            <span className="w-28 shrink-0 font-mono text-xs text-dim">{day(p.endedAt || p.startedAt)}</span>
            <span className="flex min-w-60 flex-1 flex-col">
              <span className="font-bold">{p.topic}</span>
              <span className="text-xs text-dim">
                {short(p.repo)} · {p.boards} {p.boards === 1 ? 'board' : 'boards'} · {p.speakers.map((id) => names[id] || id).join(', ') || 'no one spoke'} · {p.wrapped ? 'wrapped up' : 'not wrapped up'}
              </span>
            </span>
            <Button onClick={() => act('open', p.id)}>Open</Button>
            <Button tone="mint" onClick={() => act('resume', p.id)}>
              Resume
            </Button>
          </li>
        ))}
      </ul>
    </section>
  )
}

/** A past session, read-only: its boards with every version, the conversation, and what it decided. Nothing is spoken or run. */
function PastRoom({ state, h, fail }) {
  const v = h.viewing
  const [pick, setPick] = useState({ board: v.shown || v.boards[0]?.id || null, at: null })
  const board = v.boards.find((b) => b.id === pick.board) || v.boards[0] || null
  const at = pick.board === board?.id && pick.at != null ? pick.at : board ? board.at : 0
  const version = board?.versions[at]
  const face = faces(h.panel, state.crew?.agents)
  const members = h.panel.filter((m) => v.messages.some((x) => x.from === m.id))
  const names = { you: 'You', computer: 'Computer', chair: 'Chair', ...Object.fromEntries(h.panel.map((m) => [m.id, m.call || m.name])) }
  const act = (action) => post('holodeck/past', { action, id: v.id }).catch(fail)
  const half = Math.ceil(members.length / 2)
  const side = (list) => (
    <ul className="m-0 flex w-[17vw] shrink-0 list-none flex-col gap-[0.8vw] overflow-hidden p-0">
      {list.map((m) => (
        <Member key={m.id} m={m} face={face[m.id]} said={v.messages} speaking={false} thinking={false} />
      ))}
    </ul>
  )
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-[0.9vw] px-[1.6vw] pt-[1.1vw]">
      <header className="flex items-end gap-[1.5vw]">
        <div className="mr-auto flex min-w-0 flex-col">
          <span className="font-mono text-[0.85vw] tracking-[0.3em] text-violet">
            HOLODECK · PAST SESSION · {short(v.repo).toUpperCase()} · {day(v.startedAt).toUpperCase()}
          </span>
          <h2 className="m-0 truncate text-[2.1vw] leading-tight font-bold">{v.topic}</h2>
        </div>
        <Button tone="mint" onClick={() => act('resume')}>
          Resume
        </Button>
        <Button onClick={() => act('close')}>{h.session ? 'Back to the session' : 'Close'}</Button>
      </header>
      <div className="flex min-h-0 flex-1 gap-[1.2vw]">
        {side(members.slice(0, half))}
        <section aria-label="The boards" className="flex min-w-0 flex-1 flex-col gap-[0.8vw]">
          <div className="flex flex-wrap items-center gap-[0.5vw]">
            {v.boards.map((b) => (
              <button key={b.id} onClick={() => setPick({ board: b.id, at: null })} className={`rounded-[0.8vw_0.2vw] border px-[0.9vw] py-[0.3vw] text-[1vw] ${b.id === board?.id ? 'border-violet bg-[#1C1636] text-violet' : 'border-line text-dim'}`}>
                {b.title}
              </button>
            ))}
            {board && board.versions.length > 1 && (
              <span className="ml-auto flex items-center gap-[0.4vw] font-mono text-[0.9vw] text-dim">
                <button aria-label="Earlier version" disabled={at === 0} onClick={() => setPick({ board: board.id, at: at - 1 })} className="px-[0.4vw] disabled:opacity-30">
                  ‹
                </button>
                version {at + 1} of {board.versions.length}
                <button aria-label="Later version" disabled={at === board.versions.length - 1} onClick={() => setPick({ board: board.id, at: at + 1 })} className="px-[0.4vw] disabled:opacity-30">
                  ›
                </button>
              </span>
            )}
          </div>
          <div className="relative min-h-0 flex-1 overflow-hidden rounded-[1.4vw_0.4vw_1.4vw_0.4vw] border-2 border-line bg-[#0B1220]">
            {version ? (
              <iframe title={board.title} sandbox="" srcDoc={version.html} className="absolute inset-0 size-full border-0" />
            ) : (
              <p className="m-0 grid h-full place-items-center text-[1.4vw] text-dim">Nothing was drawn in this session.</p>
            )}
          </div>
          {version?.why && <p className="m-0 text-[0.95vw] text-dim">{version.why}</p>}
          {v.wrap && (
            <div className="grid shrink-0 grid-cols-2 gap-[1.2vw] rounded-[0.8vw] border border-mint px-[1vw] py-[0.6vw] text-[0.95vw]">
              <div className="min-w-0">
                <span className="font-bold text-mint">Decided</span>
                <ul className="m-0 max-h-[12vh] list-disc overflow-auto pl-[1.2vw]">
                  {v.wrap.decisions.map((d) => (
                    <li key={d}>{d}</li>
                  ))}
                </ul>
              </div>
              <div className="min-w-0">
                <span className="font-bold text-amber">Still open</span>
                <ul className="m-0 max-h-[12vh] list-disc overflow-auto pl-[1.2vw]">
                  {v.wrap.open.map((d) => (
                    <li key={d}>{d}</li>
                  ))}
                </ul>
              </div>
            </div>
          )}
          <Transcript s={v} names={names} all />
        </section>
        {side(members.slice(half))}
      </div>
    </div>
  )
}
