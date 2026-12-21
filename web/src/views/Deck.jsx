// The Deck: the crew as people on the ship. A portrait for each crew agent with
// what it is doing and its latest word on the board; pick one to talk to it.
// What it wants to do from a chat goes through its permissions, like any run.

import { useCallback, useEffect, useRef, useState } from 'react'
import { post } from '../api.js'
import { Button, Dot, Empty, Panel, Pill, inputClass } from '../ui.jsx'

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

/** An original portrait, drawn from the agent's id: the same person every time. */
function Portrait({ agent, size = 96, dim = false }) {
  const h = hash(agent.id)
  const accent = ACCENT[h % ACCENT.length]
  const skin = SKIN[(h >>> 3) % SKIN.length]
  const hair = HAIR[(h >>> 6) % HAIR.length]
  const style = (h >>> 9) % 3
  // Darker skin gets lighter features, so every face reads on the dark deck.
  const deep = SKIN.indexOf(skin) >= 2
  const feature = deep ? '#F6E7DA' : '#1A1A1A'
  return (
    <svg viewBox="0 0 100 100" width={size} height={size} aria-hidden="true" className={dim ? 'opacity-90' : ''}>
      <rect width="100" height="100" rx="14" fill="#16243D" />
      <circle cx="50" cy="44" r="38" fill={accent} opacity="0.28" />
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
      <Prop id={agent.id} color={accent} />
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

function CrewCard({ crew, agent, chosen, onPick }) {
  const status = STATUS[statusOf(crew, agent)]
  const last = (crew.board || []).filter((n) => n.from === agent.id).at(-1)
  return (
    <button
      type="button"
      onClick={() => onPick(agent.id)}
      aria-pressed={chosen}
      className={`relative flex w-56 flex-col items-center gap-2.5 rounded-[22px_6px_22px_6px] border bg-panel px-4 pt-4 pb-3.5 text-center transition-colors ${
        chosen ? 'border-cyan' : 'border-line hover:border-edge'
      }`}
    >
      {last && (
        <span className="absolute -top-3 right-3 left-3 truncate rounded-lg border border-edge bg-raised px-2.5 py-1 text-left text-[11px] text-dim shadow" title={last.says}>
          “{last.says}”
        </span>
      )}
      <Portrait agent={agent} dim={!agent.enabled} />
      <span className="text-base font-bold tracking-[0.06em]">{agent.name}</span>
      <span className="flex items-center gap-1.5 font-mono text-[11px] text-dim">
        <Dot tone={status.tone} pulse={status.pulse} />
        {status.text}
      </span>
      <span className="line-clamp-2 min-h-8 text-xs text-dim">{roleOf(agent)}</span>
      <Pill tone={agent.trust === 'own' || agent.trust === 'act' ? 'mint' : agent.trust === 'suggest' ? 'amber' : 'plain'}>{TRUST_LABEL[agent.trust] || agent.trust}</Pill>
    </button>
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
        <Panel title="Crew" aside={`${agents.length} aboard · pick one to talk`} corner="rounded-[28px_6px_6px_6px]" className="flex-[3] basis-[520px]">
          <div className="flex flex-wrap gap-x-4 gap-y-7 pt-3">
            {agents.map((a) => (
              <CrewCard key={a.id} crew={crew} agent={a} chosen={a.id === picked} onPick={setPicked} />
            ))}
          </div>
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
