// The Deck: the crew as people on the ship. A portrait for each crew agent with
// what it is doing and its latest word on the board; pick one to talk to it.
// What it wants to do from a chat goes through its permissions, like any run.

import { useCallback, useEffect, useRef, useState } from 'react'
import { post } from '../api.js'
import { Button, Dot, Empty, Panel, inputClass } from '../ui.jsx'
import { say } from '../voice.js'

const ACCENT = ['#FFB454', '#5CD6FF', '#7CE3B6', '#B49CFF', '#FF8A6B', '#F2D16B']
const SKIN = ['#F1C9A5', '#D9A77F', '#B9825C', '#8D5B3E', '#E8B98E']
const HAIR = ['#2B1D14', '#5A3A22', '#9C6B3C', '#C9C2B8', '#1E2A3A', '#7A2E2E']

const hash = (s) => [...String(s)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7)

/** What a crew member carries, by role: a clipboard, a wrench, a cross, a flag, a star. */
function Prop({ id, color }) {
  if (/steward/.test(id))
    return (
      <g transform="translate(74 70)">
        <rect width="18" height="24" rx="2" fill="#E9EEF7" stroke={color} strokeWidth="2" />
        <rect x="5" y="-3" width="8" height="5" rx="1.5" fill={color} />
        <path d="M4 9h10M4 14h10M4 19h6" stroke="#5B6B86" strokeWidth="1.6" />
      </g>
    )
  if (/base|keeper/.test(id))
    return (
      <g transform="translate(72 66) rotate(35)">
        <rect x="6" y="8" width="6" height="22" rx="2" fill="#B9C4D6" />
        <path d="M2 0h14v6a7 7 0 0 1-14 0z" fill="#B9C4D6" stroke={color} strokeWidth="2" />
        <rect x="7" y="-1" width="4" height="6" fill="#0B1220" />
      </g>
    )
  if (/doctor|setup/.test(id))
    return (
      <g transform="translate(74 70)">
        <rect width="20" height="20" rx="4" fill="#E9EEF7" stroke={color} strokeWidth="2" />
        <path d="M10 4v12M4 10h12" stroke={color} strokeWidth="3.5" strokeLinecap="round" />
      </g>
    )
  if (/triage/.test(id))
    return (
      <g transform="translate(76 62)">
        <rect width="3" height="34" rx="1.5" fill="#B9C4D6" />
        <path d="M3 2h17l-5 6 5 6H3z" fill={color} />
      </g>
    )
  if (/lead/.test(id))
    return (
      <g transform="translate(84 80)">
        <path d="M0 -11l3.2 6.6 7.3 1-5.3 5.1 1.3 7.3L0 5.6l-6.5 3.4 1.3-7.3-5.3-5.1 7.3-1z" fill={color} />
      </g>
    )
  return <circle cx="84" cy="80" r="8" fill={color} />
}

/** How an agent looks, from its id: the same person every time. */
export function looks(agent) {
  const h = hash(agent.id)
  const skin = SKIN[(h >>> 3) % SKIN.length]
  // Darker skin gets lighter features, so every face reads on the dark deck.
  const deep = SKIN.indexOf(skin) >= 2
  return { accent: ACCENT[h % ACCENT.length], skin, hair: HAIR[(h >>> 6) % HAIR.length], style: (h >>> 9) % 3, deep }
}

/**
 * The person, head and shoulders, in a 100 x 100 box (head centred at 50,44, shoulders
 * to the bottom edge). With legs, the uniform carries on down to y 175, for standing.
 */
function Person({ agent, legs = false, prop = true }) {
  const { accent, skin, hair, style, deep } = looks(agent)
  const feature = deep ? '#F6E7DA' : '#1A1A1A'
  return (
    <g>
      {legs && (
        <>
          <path d="M26 96h48l-4 44H30z" fill="#1B2A45" />
          <rect x="31" y="138" width="15" height="34" rx="3" fill="#152238" />
          <rect x="54" y="138" width="15" height="34" rx="3" fill="#152238" />
          <rect x="29" y="168" width="19" height="7" rx="3" fill="#0B1220" />
          <rect x="52" y="168" width="19" height="7" rx="3" fill="#0B1220" />
          <rect x="26" y="112" width="48" height="3" fill={accent} opacity="0.7" />
        </>
      )}
      {/* Uniform, with the accent as its collar and stripe */}
      <path d="M14 100c2-20 16-30 36-30s34 10 36 30z" fill="#1B2A45" />
      <path d="M38 71l12 12 12-12" fill="none" stroke={accent} strokeWidth="4" strokeLinejoin="round" />
      <rect x="20" y="88" width="60" height="3" fill={accent} opacity="0.7" />
      {/* Head */}
      <rect x="44" y="58" width="12" height="12" fill={skin} />
      <ellipse cx="50" cy="44" rx="17" ry="19" fill={skin} />
      {style === 0 && <path d="M33 42c0-14 8-21 17-21s17 7 17 21c-4-6-9-9-17-9s-13 3-17 9z" fill={hair} />}
      {style === 1 && <path d="M32 46c-1-17 8-25 18-25s19 8 18 25l-4-2c0-8-5-12-14-12s-14 4-14 12z" fill={hair} />}
      {style === 2 && (
        <>
          <path d="M33 40c1-12 8-18 17-18s16 6 17 18c-5-3-10-8-17-8s-12 5-17 8z" fill={hair} />
          <circle cx="50" cy="20" r="6" fill={hair} />
        </>
      )}
      {/* Face */}
      <circle cx="43.5" cy="46" r="2" fill={feature} />
      <circle cx="56.5" cy="46" r="2" fill={feature} />
      <path d="M45 54c3 2.5 7 2.5 10 0" fill="none" stroke={deep ? '#F3C9B0' : '#5A3020'} strokeWidth="1.8" strokeLinecap="round" />
      {/* Headset mic: they are on comms */}
      <path d="M33 44c-1 8 2 13 8 14" fill="none" stroke="#B9C4D6" strokeWidth="1.8" />
      <circle cx="42" cy="58" r="1.8" fill={accent} />
      {prop && <Prop id={agent.id} color={accent} />}
    </g>
  )
}

/** An original portrait: the person on a plate of their colour. */
export function Portrait({ agent, size = 96, dim = false }) {
  return (
    <svg viewBox="0 0 100 100" width={size} height={size} aria-hidden="true" className={dim ? 'opacity-90' : ''}>
      <rect width="100" height="100" rx="14" fill="#16243D" />
      <circle cx="50" cy="44" r="38" fill={looks(agent).accent} opacity="0.28" />
      <Person agent={agent} />
    </svg>
  )
}

const TRUST_LABEL = { watch: 'Watch', suggest: 'Suggest', act: 'Act, then tell', own: 'Own it' }
const STATUS = {
  working: { tone: 'cyan', text: 'Working', pulse: true },
  answering: { tone: 'cyan', text: 'Answering you', pulse: true },
  waiting: { tone: 'amber', text: 'Waiting for you', pulse: false },
  watch: { tone: 'mint', text: 'On watch', pulse: false },
  idle: { tone: 'off', text: 'Crew off: idle', pulse: false },
  off: { tone: 'off', text: 'Off duty', pulse: false }
}

/** What a crew member is doing now. */
function statusOf(crew, agent) {
  if (agent.chatting) return 'answering'
  if (crew.running?.id === agent.id) return 'working'
  if ((crew.pending || []).some((p) => p.action?.agent === agent.id)) return 'waiting'
  if (!agent.enabled) return 'off'
  return crew.enabled ? 'watch' : 'idle'
}

/** The first sentence of the agent's responsibility: its role, in its own file's words. */
const roleOf = (agent) => (agent.body || '').split('\n').find((l) => l.trim())?.replace(/^[#\-\s]+/, '').slice(0, 110) || ''

// ---------------------------------------------------------------- the bridge room

/** Each role's station; crew added later get a numbered one. */
const STATIONS = { 'crew-lead': 'First officer', steward: 'Operations', 'base-keeper': 'Engineering', 'setup-doctor': 'Systems', triage: 'Science' }
const SCREEN = { working: '#5CD6FF', answering: '#5CD6FF', waiting: '#FFB454', watch: '#7CE3B6', idle: '#3E5A7E', off: '#1A2740' }

/** The crew lead in the middle, the rest out to either side in turn. */
function seating(agents) {
  const lead = agents.filter((a) => a.id === 'crew-lead')
  const rest = agents.filter((a) => a.id !== 'crew-lead')
  const row = [...lead]
  rest.forEach((a, i) => (i % 2 ? row.push(a) : row.unshift(a)))
  return row
}

const W = 1000
const H = 560

/** Where station i of n stands: on an arc round the command chair, smaller towards the back. */
function placeOf(i, n) {
  const spread = Math.min(150, 34 * n) // degrees the arc covers
  const t = n === 1 ? 0.5 : i / (n - 1)
  const angle = ((-90 - spread / 2 + t * spread) * Math.PI) / 180
  const x = W / 2 + Math.cos(angle) * 340
  const y = 455 + Math.sin(angle) * 200
  return { x, y, scale: 0.62 + ((y - 255) / 200) * 0.3, side: x < W / 2 - 1 ? -1 : 1 }
}

const clip = (text, n) => (text.length > n ? `${text.slice(0, n - 1)}…` : text)

/**
 * One station: a chair, a console, and its crew member. On duty they sit at it,
 * lit by the screen; off duty the chair is empty and they stand beside it.
 */
function Station({ agent, status, note, place, chosen, onPick }) {
  const { accent } = looks(agent)
  const seated = status !== 'off'
  const glow = SCREEN[status]
  const label = STATIONS[agent.id] || 'Station'
  const say = `${agent.name}, ${label}: ${STATUS[status].text}. Talk to ${agent.name}.`
  return (
    <g
      transform={`translate(${place.x} ${place.y}) scale(${place.scale})`}
      role="button"
      tabIndex={0}
      aria-label={say}
      aria-pressed={chosen}
      onClick={() => onPick(agent.id)}
      onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), onPick(agent.id))}
      className="station cursor-pointer outline-none"
    >
      <title>{say}</title>
      {/* Floor light: the picked station is ringed */}
      <ellipse cx="0" cy="62" rx="118" ry="22" fill={chosen ? '#5CD6FF' : accent} opacity={chosen ? 0.35 : 0.1} />
      {/* Chair back, behind whoever sits in it */}
      <rect x="-38" y="-78" width="76" height="92" rx="16" fill="#101A2C" stroke={chosen ? '#5CD6FF' : '#24375A'} strokeWidth="3" />
      <rect x="-30" y="-70" width="60" height="6" rx="3" fill={accent} opacity="0.55" />
      {seated && (
        <g transform="translate(-50 -100)">
          <Person agent={agent} prop={false} />
        </g>
      )}
      {/* The console, between them and you: its screen lights their face */}
      <path d="M-92 8h184l-14 52H-78z" fill="#1A2A47" stroke="#2C4470" strokeWidth="2" />
      <path d="M-84 -4h168l8 12H-92z" fill="#22365A" />
      <rect x="-60" y="14" width="120" height="30" rx="4" fill="#07101F" />
      <rect x="-56" y="18" width="112" height="22" rx="3" fill={glow} opacity={status === 'off' ? 0.25 : 0.85} className={status === 'waiting' ? 'blink' : ''} />
      {(status === 'working' || status === 'answering') && <rect x="-56" y="18" width="18" height="22" fill="#E9F8FF" opacity="0.6" className="screen-scan" />}
      {seated && <path d="M-50 22h40M-50 28h64M-50 34h28" stroke="#07101F" strokeWidth="2.5" opacity="0.5" />}
      {[-76, -68, 68, 76].map((x, i) => (
        <circle key={x} cx={x} cy={i % 2 ? 30 : 22} r="2.6" fill={i === 1 ? accent : status === 'off' ? '#2C4470' : glow} />
      ))}
      {/* Off duty: standing beside the station */}
      {/* Off duty: standing beside the station, on its outer side, so no one stands in front of a neighbour */}
      {!seated && (
        <g transform={`translate(${place.side > 0 ? 66 : -161} -120) scale(0.95)`}>
          <Person agent={agent} legs />
        </g>
      )}
      {/* Name plate */}
      <text x="0" y="86" textAnchor="middle" className="fill-text text-[19px] font-bold tracking-[0.06em]">
        {agent.name}
      </text>
      <text x="0" y="108" textAnchor="middle" className="fill-dim font-mono text-[14px]">
        {label.toUpperCase()} · {STATUS[status].text.toLowerCase()}
      </text>
      {/* What they last said on the board */}
      {note && (
        <g transform={`translate(${seated ? 0 : place.side * 70} ${seated ? -132 : -150})`}>
          <rect x="-120" y="-22" width="240" height="32" rx="10" fill="#14213A" stroke="#2C4470" strokeWidth="1.5" />
          <path d="M-8 10l8 10 8-10z" fill="#14213A" />
          <text x="0" y="0" textAnchor="middle" className="fill-dim text-[14px]">
            “{clip(note, 30)}”
          </text>
        </g>
      )}
    </g>
  )
}

/** Your chair: in front, facing the crew, with the ship on the screen behind them. */
function CommandChair() {
  return (
    <g transform={`translate(${W / 2} 500)`}>
      <ellipse cx="0" cy="40" rx="90" ry="16" fill="#FFB454" opacity="0.1" />
      <rect x="-46" y="-40" width="92" height="74" rx="18" fill="#2A1F10" stroke="#FFB454" strokeWidth="3" />
      <rect x="-62" y="0" width="22" height="34" rx="8" fill="#22180C" stroke="#7A5A2A" strokeWidth="2" />
      <rect x="40" y="0" width="22" height="34" rx="8" fill="#22180C" stroke="#7A5A2A" strokeWidth="2" />
      <text x="0" y="5" textAnchor="middle" className="fill-amber font-mono text-[15px] font-bold tracking-[0.2em]">
        YOU
      </text>
    </g>
  )
}

/** The back wall's screen: the ship at a glance, and the way to the Bridge. */
function Viewscreen({ state }) {
  const repos = state.repos || []
  const running = repos.filter((r) => r.runnerPid).length
  const waiting = repos.reduce((n, r) => n + (r.approvals || []).length, 0)
  return (
    <a href="#bridge" aria-label="Open the Bridge">
      <g transform={`translate(${W / 2 - 230} 26)`}>
        <rect width="460" height="132" rx="14" fill="#07101F" stroke="#2C4470" strokeWidth="3" />
        <rect x="10" y="10" width="440" height="112" rx="8" fill="#0B1A30" />
        {[...Array(18)].map((_, i) => (
          <circle key={i} cx={20 + ((i * 97) % 420)} cy={18 + ((i * 53) % 96)} r={i % 4 ? 1.1 : 1.8} fill="#CFE6FF" opacity="0.6" />
        ))}
        <text x="230" y="52" textAnchor="middle" className="fill-cyan font-mono text-[15px] tracking-[0.3em]">
          ALL SYSTEMS
        </text>
        <text x="230" y="86" textAnchor="middle" className="fill-text font-mono text-[22px] font-bold">
          {repos.length} systems · {running} running
        </text>
        <text x="230" y="110" textAnchor="middle" className={`font-mono text-[14px] ${waiting ? 'fill-amber' : 'fill-dim'}`}>
          {waiting ? `${waiting} pull ${waiting === 1 ? 'request needs' : 'requests need'} you` : 'nothing waiting on you'}
        </text>
      </g>
    </a>
  )
}

/** The crew at their stations, round your chair. */
export function BridgeRoom({ state, crew, agents, picked, onPick }) {
  const row = seating(agents)
  const placed = row.map((agent, i) => ({ agent, place: placeOf(i, row.length) }))
  // Further back is drawn first, so nearer stations stand in front of it.
  placed.sort((a, b) => a.place.y - b.place.y)
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="block h-auto w-full" role="group" aria-label="The crew at their stations">
      <defs>
        <linearGradient id="deck-floor" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#0C1526" />
          <stop offset="1" stopColor="#101C33" />
        </linearGradient>
      </defs>
      {/* Back wall and floor */}
      <rect width={W} height="190" fill="#0A1222" />
      <path d={`M0 190H${W}V${H}H0z`} fill="url(#deck-floor)" />
      <path d={`M0 190H${W}`} stroke="#24375A" strokeWidth="3" />
      {[120, 260, 740, 880].map((x) => (
        <rect key={x} x={x - 3} y="30" width="6" height="150" rx="3" fill="#1A2A47" />
      ))}
      <ellipse cx={W / 2} cy="470" rx="420" ry="150" fill="none" stroke="#24375A" strokeWidth="2" strokeDasharray="6 10" />
      <Viewscreen state={state} />
      {placed.map(({ agent, place }) => (
        <Station
          key={agent.id}
          agent={agent}
          status={statusOf(crew, agent)}
          note={(crew.board || []).filter((n) => n.from === agent.id).at(-1)?.says || ''}
          place={place}
          chosen={agent.id === picked}
          onPick={onPick}
        />
      ))}
      <CommandChair />
    </svg>
  )
}

const OUTCOME_TONE = { done: 'text-mint', posted: 'text-mint', 'waiting for you': 'text-amber', noted: 'text-amber', refused: 'text-coral', failed: 'text-coral' }
const LEVEL_TEXT = { allowed: 'may', ask: 'asks you first', never: 'may not' }

/** The chat with one crew member. */
function ChatPanel({ crew, agent, fail }) {
  const [chat, setChat] = useState(null)
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const end = useRef(null)
  const load = useCallback(() => post('crew', { action: 'chat-read', id: agent.id }).then(setChat, fail), [agent.id, fail])

  useEffect(() => {
    setChat(null)
    load()
  }, [load])
  // While it answers, look again every two seconds; the state says when it is done too.
  const busy = Boolean(chat?.busy) || agent.chatting
  useEffect(() => {
    if (!busy) return
    const t = setInterval(load, 2000)
    return () => clearInterval(t)
  }, [busy, load])
  useEffect(() => {
    if (!agent.chatting) load()
  }, [agent.chatting, load])
  useEffect(() => {
    end.current?.scrollIntoView({ block: 'nearest' })
  }, [chat?.messages?.length, busy])
  // A new answer is spoken in this crew member's own voice; the ones already there when it opened are not.
  const heardUpTo = useRef(null)
  useEffect(() => {
    if (!chat) return
    const last = chat.messages?.at(-1)
    if (heardUpTo.current === null) {
      heardUpTo.current = last?.at || ''
      return
    }
    if (!last || last.at === heardUpTo.current) return
    heardUpTo.current = last.at
    if (last.from === 'agent' && last.text) say(last.text, agent.id)
  }, [chat, agent.id])

  const send = async (event) => {
    event.preventDefault()
    if (!text.trim()) return
    setSending(true)
    try {
      await post('crew', { action: 'chat', id: agent.id, text })
      setText('')
      await load()
    } catch (error) {
      fail(error)
    }
    setSending(false)
  }

  const noteLevel = agent.perms?.['story-note'] || 'never'
  return (
    <Panel title={agent.name} aside={`${TRUST_LABEL[agent.trust]} · ${agent.model}`} corner="rounded-[6px_28px_6px_6px]" className="flex-[2] basis-96 self-stretch">
      <div className="flex items-start gap-3.5">
        <Portrait agent={agent} size={64} dim={!agent.enabled} />
        <div className="flex min-w-0 flex-col gap-1 text-sm">
          <span className="text-dim">{roleOf(agent)}</span>
          <span className="text-xs text-dim">
            Notes for the pipeline's agents: <b className={noteLevel === 'allowed' ? 'text-mint' : noteLevel === 'ask' ? 'text-amber' : 'text-coral'}>{LEVEL_TEXT[noteLevel]}</b>
            {agent.trust === 'watch' && noteLevel !== 'never' ? ' (at Watch it only says what it would have done)' : ''}. Change it on the Crew screen.
          </span>
        </div>
      </div>

      <div className="flex max-h-[52vh] min-h-48 flex-col gap-3 overflow-y-auto rounded-md border border-line bg-ink/50 p-3.5">
        {!chat && <span className="text-sm text-dim">Opening the chat…</span>}
        {chat && chat.messages.length === 0 && (
          <span className="text-sm text-dim">
            Ask {agent.name} what it sees, or ask it to do something. It reads the repos it looks after; whatever it wants to do is checked against its permissions, and anything you must approve goes to Approvals.
          </span>
        )}
        {chat?.messages.map((m, i) =>
          m.from === 'you' ? (
            <div key={i} className="ml-10 self-end rounded-[14px_14px_4px_14px] bg-[#13304a] px-3.5 py-2 text-[15px] whitespace-pre-wrap">
              {m.text}
            </div>
          ) : (
            <div key={i} className="mr-10 flex flex-col gap-1.5 self-start">
              <div className={`rounded-[14px_14px_14px_4px] px-3.5 py-2 text-[15px] whitespace-pre-wrap ${m.error ? 'border border-coral text-coral' : 'bg-raised'}`}>
                {m.error ? `Could not answer: ${m.error}` : m.text}
              </div>
              {(m.results || []).map((r, j) => (
                <span key={j} className="font-mono text-[11px] text-dim">
                  <b className={OUTCOME_TONE[r.outcome] || 'text-dim'}>{r.outcome}</b> · {r.text}
                </span>
              ))}
            </div>
          )
        )}
        {busy && (
          <span className="flex items-center gap-2 self-start font-mono text-xs text-cyan">
            <Dot tone="cyan" pulse /> {agent.name} is looking into it…
          </span>
        )}
        <div ref={end} />
      </div>

      <form onSubmit={send} className="flex gap-2">
        <label className="sr-only" htmlFor="deck-chat">
          Message to {agent.name}
        </label>
        <textarea
          id="deck-chat"
          rows={2}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) send(e)
          }}
          placeholder={busy ? `${agent.name} is answering…` : `Message ${agent.name}`}
          disabled={busy}
          className={`${inputClass} flex-1 resize-y py-2 font-sans`}
        />
        <Button tone="cyan" type="submit" disabled={busy || sending || !text.trim()}>
          {sending ? 'Sending…' : 'Send'}
        </Button>
      </form>
      <span className="text-xs text-dim">Each message is one agent run, from {agent.name}'s share of plan usage.</span>
    </Panel>
  )
}

export default function Deck({ state, fail }) {
  const crew = state.crew
  const agents = (crew?.agents || []).filter((a) => !a.broken)
  const [picked, setPicked] = useState('')
  const agent = agents.find((a) => a.id === picked) || null
  if (!agents.length) return <Empty>No crew yet. Add crew agents on the Crew screen.</Empty>
  return (
    <>
      {!crew.enabled && (
        <p className="m-0 rounded-md border border-line px-4 py-3 text-sm text-dim">
          The crew is switched off, so nobody wakes on their own. You can still talk to any of them here; switch the crew on from the Crew screen.
        </p>
      )}
      <div className="flex flex-wrap items-start gap-5">
        <Panel title="Stations" aside={`${agents.length} aboard · on duty sit at their consoles · pick one to talk`} corner="rounded-[28px_6px_6px_6px]" className="flex-[3] basis-[620px] overflow-hidden">
          <BridgeRoom state={state} crew={crew} agents={agents} picked={picked} onPick={setPicked} />
        </Panel>
        {agent ? (
          <ChatPanel key={agent.id} crew={crew} agent={agent} fail={fail} />
        ) : (
          <Panel title="Comms" corner="rounded-[6px_28px_6px_6px]" className="flex-[2] basis-96">
            <Empty>Pick a crew member to talk to them.</Empty>
          </Panel>
        )}
      </div>
    </>
  )
}
