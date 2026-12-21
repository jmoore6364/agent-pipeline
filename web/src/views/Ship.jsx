// The Bridge: the whole ship at a glance. Each repo is a system that keeps the ship
// running; this shows what every system is doing and what needs you, and opens a
// system's own screen for the detail.

import { AnimatePresence, motion } from 'motion/react'
import { post } from '../api.js'
import { PHASES, attention, minutesSince, notable, parseLog, phaseOf } from '../lib.js'
import { Button, ConfirmButton, Dot, Empty, Panel, Stat, usd } from '../ui.jsx'
import PlanGauge from '../PlanGauge.jsx'

const TONE_TEXT = { coral: 'text-coral', amber: 'text-amber', mint: 'text-mint', cyan: 'text-cyan' }
const ROW_EDGE = { coral: 'border-l-coral', amber: 'border-l-amber', live: 'border-l-mint', off: 'border-l-line' }

const short = (name) => name.split('/').pop()
const working = (repo) => (repo.status?.work || []).filter((w) => w.stage && !/waiting/.test(w.stage))
const previewsOf = (state, repo) => (state.previews || []).filter((p) => p.repo === repo.name && (p.status === 'running' || p.status === 'starting'))

/** What a system's row says about it, and how urgent it is: coral, amber, live or off. */
export function reading(state, repo) {
  const alerts = attention(repo)
  const issues = repo.issues || []
  return {
    alerts,
    tone: alerts.some((a) => a.tone === 'coral') ? 'coral' : alerts.length || (repo.approvals || []).length ? 'amber' : repo.runnerPid ? 'live' : 'off',
    work: repo.status?.work || [],
    active: working(repo).length,
    queued: issues.filter((i) => i.state === 'ready').length,
    blocked: issues.filter((i) => i.state === 'blocked').length,
    prs: (repo.approvals || []).length,
    previews: previewsOf(state, repo).length,
    proposals: (repo.proposals || []).filter((p) => p.status === 'open').length
  }
}

export const RANK = { coral: 0, amber: 1, live: 2, off: 3 }

/** One story's place in the five phases, small. */
function MiniTrack({ item }) {
  const at = phaseOf(item.stage)
  return (
    <div className="flex min-w-0 flex-1 basis-56 items-center gap-2">
      <span className="w-12 shrink-0 font-mono text-xs font-bold text-amber">{item.key}</span>
      <div className="flex flex-1 gap-1" role="img" aria-label={`${item.key}: ${PHASES[at]}`}>
        {PHASES.map((name, i) => (
          <span key={name} className={`h-1.5 flex-1 rounded-full ${i < at ? 'bg-cyan' : i === at ? 'sweep' : 'bg-line'}`} />
        ))}
      </div>
      <span className="w-24 shrink-0 truncate font-mono text-[11px] text-dim" title={item.stage}>
        {item.stage || 'starting'}
      </span>
    </div>
  )
}

function Count({ n, label, tone }) {
  if (!n) return null
  return (
    <span className={`font-mono text-xs ${tone ? TONE_TEXT[tone] : 'text-dim'}`}>
      {n} {label}
    </span>
  )
}

/** One system: its runner, its batch, its counts, what needs you, and Open. */
function SystemRow({ repo, r, open, fail }) {
  const runner = (action) => post('runner', { repo: repo.name, action }).catch(fail)
  const quiet = r.tone === 'off' && !r.queued && !r.blocked && !r.prs && !r.previews
  return (
    <motion.li
      layout
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      className={`flex flex-col gap-2.5 rounded-md border border-l-4 border-line bg-ink/40 px-4 ${quiet ? 'py-2' : 'py-3'} ${ROW_EDGE[r.tone]}`}
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <button type="button" onClick={() => open(repo.name)} className="flex min-h-9 min-w-0 items-center gap-2.5 text-left hover:text-cyan">
          <Dot tone={repo.runnerPid ? 'mint' : 'off'} pulse={Boolean(repo.runnerPid)} />
          <span className="text-base font-bold tracking-[0.06em]">{short(repo.name)}</span>
        </button>
        <span className="font-mono text-xs text-dim">
          {repo.runnerPid
            ? r.work.length
              ? `${r.active} working · batch ${minutesSince(repo.status?.batch?.startedAt)} min`
              : repo.status?.note || 'watching the queue'
            : repo.configFound
              ? 'runner off'
              : 'no config'}
        </span>
        <div className="flex flex-1 flex-wrap items-center justify-end gap-x-3 gap-y-1">
          <Count n={r.queued} label="queued" />
          <Count n={r.blocked} label="blocked" tone="coral" />
          <Count n={r.prs} label={r.prs === 1 ? 'PR waiting' : 'PRs waiting'} tone="amber" />
          <Count n={r.previews} label={r.previews === 1 ? 'preview up' : 'previews up'} tone="mint" />
          <Count n={r.proposals} label={r.proposals === 1 ? 'proposal' : 'proposals'} tone="cyan" />
          {!repo.issuesLoaded && repo.configFound && <span className="font-mono text-xs text-dim">reading GitHub…</span>}
          {repo.runnerPid ? (
            <ConfirmButton tone="coral" confirm="Press again to stop" onConfirm={() => runner('stop')}>
              Stop
            </ConfirmButton>
          ) : (
            repo.configFound && (
              <Button tone="mint" onClick={() => runner('start')}>
                Start
              </Button>
            )
          )}
          <Button tone="cyan" onClick={() => open(repo.name)}>
            Open
          </Button>
        </div>
      </div>
      {r.work.length > 0 && (
        <div className="flex flex-wrap gap-x-6 gap-y-1.5">
          {r.work.map((item) => (
            <MiniTrack key={item.key} item={item} />
          ))}
        </div>
      )}
      {r.alerts.map((a) => (
        <span key={a.key} className={`text-sm ${TONE_TEXT[a.tone] || 'text-amber'}`}>
          {a.title}
        </span>
      ))}
    </motion.li>
  )
}

/** The notable lines of every system's log, newest first, each with its system. */
export function shipLog(repos) {
  return repos
    .flatMap((repo) =>
      parseLog(repo.log)
        .map((line) => ({ ...line, repo: repo.name, note: notable(line.text) }))
        .filter((line) => line.note)
    )
    .sort((a, b) => `${b.date} ${b.time}`.localeCompare(`${a.date} ${a.time}`))
    .slice(0, 14)
}

export default function Ship({ state, fail, toast, openSystem }) {
  const repos = state.repos || []
  if (!repos.length) return <Empty>No systems yet. Add a repository in the sidebar: each one is a system of the ship.</Empty>

  const rows = repos
    .map((repo) => ({ repo, r: reading(state, repo) }))
    .sort((a, b) => RANK[a.r.tone] - RANK[b.r.tone] || b.r.active - a.r.active || short(a.repo.name).localeCompare(short(b.repo.name)))
  const sum = (key) => rows.reduce((n, { r }) => n + r[key], 0)
  const online = repos.filter((r) => r.runnerPid).length
  // A held pull request is both a pull request and an alert: count it once.
  const others = rows.reduce((n, { r }) => n + r.alerts.filter((a) => !/ hold? #\d+$|held #\d+$/.test(a.key)).length, 0)
  const needs = sum('prs') + others
  const log = shipLog(repos)
  const today = new Date().toISOString().slice(0, 10)

  return (
    <>
      <section aria-label="Ship status" className="flex flex-wrap gap-3.5">
        <Stat label="Agents working" value={`${sum('active')} / ${state.settings.maxAgents}`} note={`${online} of ${repos.length} ${repos.length === 1 ? 'system' : 'systems'} running`} tone="cyan" />
        <Stat
          label="Needs you"
          value={needs}
          note={needs ? `${sum('prs')} pull ${sum('prs') === 1 ? 'request' : 'requests'}, ${others} ${others === 1 ? 'alert' : 'alerts'}` : 'All quiet'}
          tone="amber"
        />
        <Stat label="Queued · blocked" value={`${sum('queued')} · ${sum('blocked')}`} note={`${sum('previews')} ${sum('previews') === 1 ? 'preview' : 'previews'} up`} tone="violet" />
        <Stat
          label="Usage today · est."
          value={usd(state.today.costUsd)}
          note={state.settings.useApiKey ? `Cap ${usd(state.settings.dailyBudgetUsd)} a day` : 'At API prices. Nothing charged.'}
          tone="mint"
        />
      </section>

      {!state.settings.useApiKey && (
        <Panel title="Plan usage" aside={state.plan?.tap === 'on' ? 'from Claude Code' : 'not connected: see Limits'}>
          <PlanGauge state={state} fail={fail} toast={toast} compact />
        </Panel>
      )}

      <div className="flex flex-wrap items-start gap-5">
        <Panel title="Systems" aside="what needs you first" corner="rounded-[28px_6px_6px_6px]" className="flex-[3] basis-[560px]">
          <ul className="m-0 flex list-none flex-col gap-2 p-0">
            <AnimatePresence>
              {rows.map(({ repo, r }) => (
                <SystemRow key={repo.name} repo={repo} r={r} open={openSystem} fail={fail} />
              ))}
            </AnimatePresence>
          </ul>
        </Panel>

        <Panel title="Ship's log" aside="every system" corner="rounded-[6px_28px_6px_6px]" className="flex-[2] basis-80">
          {log.length === 0 && <Empty>Nothing notable yet.</Empty>}
          <ul className="m-0 flex list-none flex-col gap-3 p-0">
            {log.map((line) => (
              <li key={`${line.repo} ${line.key}`} className="flex gap-3">
                <span className="mt-1.5">
                  <Dot tone={line.note.tone} />
                </span>
                <div className="flex min-w-0 flex-col gap-0.5">
                  <span className="text-sm font-semibold">{line.note.title}</span>
                  <span className="font-mono text-[11px] text-dim">
                    <button type="button" className="text-cyan hover:underline" onClick={() => openSystem(line.repo)}>
                      {short(line.repo)}
                    </button>{' '}
                    · {line.date === today ? line.time : `${line.date.slice(5)} ${line.time}`}
                  </span>
                  <span className="text-xs break-words text-dim">{line.text}</span>
                </div>
              </li>
            ))}
          </ul>
        </Panel>
      </div>
    </>
  )
}
