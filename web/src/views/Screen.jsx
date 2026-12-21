// The big screen: the ship for a projector across the room. Read from the couch, run by voice
// (or a presenter clicker): nothing here needs a mouse, and everything is sized to the screen.
import { useEffect, useState } from 'react'
import { usd } from '../ui.jsx'
import { BridgeRoom } from './Deck.jsx'
import { RANK, reading, shipLog } from './Ship.jsx'

const short = (name) => name.split('/').pop()
const TONE = { coral: 'text-coral', amber: 'text-amber', live: 'text-mint', off: 'text-dim', mint: 'text-mint', cyan: 'text-cyan' }
const DOT = { coral: 'bg-coral', amber: 'bg-amber', live: 'bg-mint', off: 'bg-line', mint: 'bg-mint', cyan: 'bg-cyan' }

function Clock() {
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 10_000)
    return () => clearInterval(t)
  }, [])
  return <span className="font-mono text-[2.2vw] font-bold tabular-nums">{now.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</span>
}

function Reading({ label, value, tone }) {
  return (
    <div className="flex flex-col">
      <span className="font-mono text-[0.85vw] tracking-[0.2em] text-dim uppercase">{label}</span>
      <span className={`font-mono text-[2.2vw] leading-tight font-bold ${tone}`}>{value}</span>
    </div>
  )
}

function Heading({ children }) {
  return <h2 className="m-0 mb-[0.6vw] font-mono text-[0.95vw] tracking-[0.25em] text-cyan uppercase">{children}</h2>
}

/** What needs the captain, most urgent first: held or waiting pull requests, crew asks, alarms. */
function needsYou(state) {
  const items = []
  for (const repo of state.repos || []) {
    for (const a of reading(state, repo).alerts) if (!/ hold? #\d+$|held #\d+$/.test(a.key)) items.push({ key: a.key, tone: a.tone, text: `${short(repo.name)}: ${a.title}` })
    for (const pr of repo.approvals || []) items.push({ key: `${repo.name} ${pr.number}`, tone: pr.level === 'held' ? 'amber' : 'cyan', text: `${short(repo.name)} #${pr.number}: ${pr.title}${pr.level === 'held' ? ' (held)' : ''}` })
  }
  for (const p of state.crew?.pending || []) items.push({ key: p.id, tone: 'amber', text: `Crew asks: ${p.text}` })
  return items.sort((a, b) => (RANK[a.tone] ?? 2) - (RANK[b.tone] ?? 2))
}

export default function Screen({ state }) {
  const repos = state.repos || []
  const rows = repos.map((repo) => ({ repo, r: reading(state, repo) })).sort((a, b) => RANK[a.r.tone] - RANK[b.r.tone] || b.r.active - a.r.active)
  const sum = (key) => rows.reduce((n, { r }) => n + r[key], 0)
  const needs = needsYou(state)
  const log = shipLog(repos).slice(0, 5)
  const agents = (state.crew?.agents || []).filter((a) => !a.broken)

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-[1.2vw] px-[2vw] pt-[1.4vw]">
      <header className="flex items-end gap-[3vw]">
        <div className="mr-auto flex flex-col">
          <span className="font-mono text-[0.85vw] tracking-[0.3em] text-cyan">AGENT COMMAND · MAIN SCREEN</span>
          <Clock />
        </div>
        <Reading label="Systems running" value={`${repos.filter((r) => r.runnerPid).length} / ${repos.length}`} tone="text-mint" />
        <Reading label="Agents working" value={`${sum('active')} / ${state.settings.maxAgents}`} tone="text-cyan" />
        <Reading label="Needs you" value={needs.length} tone={needs.length ? 'text-amber' : 'text-dim'} />
        <Reading label="Queued · blocked" value={`${sum('queued')} · ${sum('blocked')}`} tone="text-violet" />
        <Reading label="Usage today" value={usd(state.today.costUsd)} tone="text-mint" />
      </header>

      <div className="flex min-h-0 flex-1 gap-[1.6vw]">
        <section aria-label="The crew at their stations" className="min-w-0 flex-[1.8] overflow-hidden rounded-[1.6vw_0.4vw_0.4vw_0.4vw] border border-line bg-panel">
          {agents.length ? (
            <BridgeRoom state={state} crew={state.crew} agents={agents} picked="" onPick={() => (location.hash = 'deck')} />
          ) : (
            <p className="m-0 p-[2vw] text-[1.4vw] text-dim">No crew aboard yet.</p>
          )}
        </section>

        <aside className="flex min-w-0 flex-1 flex-col gap-[1.4vw] overflow-hidden">
          <section aria-label="Needs you">
            <Heading>Needs you</Heading>
            {needs.length === 0 && <p className="m-0 text-[1.3vw] text-dim">Nothing. All quiet.</p>}
            <ul className="m-0 flex list-none flex-col gap-[0.5vw] p-0">
              {needs.slice(0, 5).map((n) => (
                <li key={n.key} className="flex items-baseline gap-[0.7vw] text-[1.25vw] leading-snug">
                  <span aria-hidden="true" className={`size-[0.75vw] shrink-0 translate-y-[-0.1vw] rounded-full ${DOT[n.tone] || 'bg-cyan'}`} />
                  <span className="line-clamp-2">{n.text}</span>
                </li>
              ))}
              {needs.length > 5 && <li className="text-[1vw] text-dim">and {needs.length - 5} more</li>}
            </ul>
          </section>

          <section aria-label="Systems">
            <Heading>Systems</Heading>
            <ul className="m-0 grid list-none grid-cols-2 gap-x-[1.4vw] gap-y-[0.45vw] p-0">
              {rows.map(({ repo, r }) => (
                <li key={repo.name} className="flex min-w-0 items-center gap-[0.6vw] text-[1.15vw]">
                  <span aria-hidden="true" className={`size-[0.7vw] shrink-0 rounded-full ${DOT[r.tone]}`} />
                  <span className="truncate font-bold">{short(repo.name)}</span>
                  <span className={`ml-auto shrink-0 font-mono text-[0.85vw] ${TONE[r.tone]}`}>
                    {r.active ? `${r.active} working` : r.prs ? `${r.prs} PR` : repo.runnerPid ? 'on' : 'off'}
                  </span>
                </li>
              ))}
            </ul>
          </section>

          <section aria-label="Ship's log" className="min-h-0">
            <Heading>Ship's log</Heading>
            <ul className="m-0 flex list-none flex-col gap-[0.5vw] p-0">
              {log.map((line) => (
                <li key={`${line.repo} ${line.key}`} className="flex items-baseline gap-[0.7vw] text-[1.05vw] leading-snug">
                  <span aria-hidden="true" className={`size-[0.6vw] shrink-0 rounded-full ${DOT[line.note.tone] || 'bg-cyan'}`} />
                  <span className="min-w-0 truncate">
                    <span className="text-dim">{short(line.repo)} · </span>
                    {line.note.title}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        </aside>
      </div>
    </div>
  )
}
