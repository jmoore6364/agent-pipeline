import { AnimatePresence, motion } from 'motion/react'
import { useId, useState } from 'react'
import { Bar, BarChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { post } from '../api.js'
import { PHASES, attention, minutesSince, modelName, notable, openChat, parseLog, phaseOf, shortDay } from '../lib.js'
import { Button, ConfirmButton, Dot, Empty, ModelSelect, Panel, Stat, inputClass, usd } from '../ui.jsx'
import PlanGauge from '../PlanGauge.jsx'
import Dependabot from './Dependabot.jsx'
import Environment from './Environment.jsx'
import Release from './Release.jsx'
import { filterLessons, learnedFrom } from './Memory.jsx'
import { AppsPanel, TryIt } from './Previews.jsx'
import { ProposalCard, ScoutButton } from './Proposals.jsx'

const FEED_DOT = { mint: 'mint', amber: 'amber', coral: 'coral', cyan: 'cyan' }

function Track({ stage }) {
  const at = phaseOf(stage)
  return (
    <div className="flex gap-1.5" role="img" aria-label={`Phase ${at + 1} of 5: ${PHASES[at]}`}>
      {PHASES.map((name, i) => (
        <span key={name} className={`h-2.5 flex-1 rounded-full ${i < at ? 'bg-cyan' : i === at ? 'sweep' : 'bg-line'}`} />
      ))}
    </div>
  )
}

function Work({ item, cap }) {
  const spent = item.stages?.reduce((sum, s) => sum + (s.costUsd || 0), 0) || 0
  const fixes = item.stages?.filter((s) => /fix-/.test(s.stage)).length || 0
  return (
    <motion.div layout initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} className="flex flex-col gap-2 border-b border-[#16223a] pb-3.5">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="font-mono text-sm font-bold text-amber">{item.key}</span>
        <span className="flex-1 basis-64 text-[15px] font-medium">{item.title}</span>
        <span className="font-mono text-xs text-dim">
          {item.stage || 'starting'} · {minutesSince(item.stageStartedAt)} min
        </span>
      </div>
      <Track stage={item.stage} />
      <div className="flex flex-wrap gap-x-4 gap-y-1 font-mono text-xs text-dim">
        <span>
          {usd(spent)} of {usd(cap)}
        </span>
        {fixes > 0 && <span className="text-amber">{fixes} fix {fixes === 1 ? 'round' : 'rounds'}</span>}
        <span>running {minutesSince(item.startedAt)} min</span>
      </div>
    </motion.div>
  )
}

const ALERT_EDGE = { coral: 'border-coral bg-[#2a110d]', amber: 'border-amber bg-[#261c0b]' }
const ALERT_TEXT = { coral: 'text-coral', amber: 'text-amber' }

/** Switches the model every agent runs on. Saved at once; a runner picks it up at its next agent. */
function ModelSwitch({ settings, fail, toast, label = 'Agent model' }) {
  const id = useId()
  const change = async (model) => {
    try {
      await post('settings', { model })
      toast({ tone: 'mint', title: 'Model changed', text: `Agents now run on ${modelName(model)}. A runner picks it up at its next agent.` })
    } catch (error) {
      fail(error)
    }
  }
  const split = [settings.planModel && `plan: ${modelName(settings.planModel)}`, settings.reviewModel && `review: ${modelName(settings.reviewModel)}`].filter(Boolean)
  return (
    <div className="flex flex-wrap items-center gap-2">
      <label htmlFor={id} className="label">
        {label}
      </label>
      <div className="min-w-48">
        <ModelSelect id={id} value={settings.model} onChange={change} />
      </div>
      {split.length > 0 && <span className="font-mono text-xs text-dim">{split.join(' · ')} (set under Limits)</span>}
    </div>
  )
}

/** Raise the caps in place, or give up on the waiting story. */
function RaiseCaps({ settings, repo, work, fail, toast }) {
  const spent = work.stages?.reduce((sum, s) => sum + (s.costUsd || 0), 0) || 0
  const [stage, setStage] = useState(String(settings.stageBudgetUsd))
  const [story, setStory] = useState(String(Math.max(settings.storyBudgetUsd, Math.ceil((spent + 30) / 10) * 10)))
  const stageId = useId()
  const storyId = useId()
  const save = async () => {
    try {
      await post('settings', { stageBudgetUsd: stage, storyBudgetUsd: story })
      toast({ tone: 'mint', title: 'Caps raised', text: `${work.key} carries on within a few seconds if that is enough.` })
    } catch (error) {
      fail(error)
    }
  }
  const giveUp = () => post('give-up', { repo: repo.name, key: work.key }).catch(fail)
  return (
    <div className="flex flex-wrap items-end gap-2">
      <div className="flex flex-col gap-1">
        <label htmlFor={stageId} className="label">
          Per stage $
        </label>
        <input id={stageId} className={`${inputClass} w-24`} type="number" min="0" step="any" value={stage} onChange={(e) => setStage(e.target.value)} />
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor={storyId} className="label">
          Per story $ <span className="normal-case">(used {usd(spent)})</span>
        </label>
        <input id={storyId} className={`${inputClass} w-28`} type="number" min="0" step="any" value={story} onChange={(e) => setStory(e.target.value)} />
      </div>
      <Button tone="mint" shape="left" onClick={save}>
        Raise and carry on
      </Button>
      <ConfirmButton tone="ghost" shape="right" confirm="Press again to block it" onConfirm={giveUp}>
        Give up on it
      </ConfirmButton>
    </div>
  )
}

/** The setup alert's buttons: the error itself, a code chat to fix it, and starting again. */
function SetupFix({ repo, alert, start, fail }) {
  const [busy, setBusy] = useState(false)
  const fix = async () => {
    setBusy(true)
    try {
      const { session } = await post('setup/fix', { repo: repo.name })
      openChat(session)
    } catch (error) {
      fail(error)
    }
    setBusy(false)
  }
  return (
    <div className="flex basis-full flex-col gap-3">
      {alert.output && (
        <details>
          <summary className="cursor-pointer text-sm text-cyan">What it printed</summary>
          <pre className="mt-2 max-h-72 overflow-auto rounded bg-[#0b1220] p-3 font-mono text-xs whitespace-pre-wrap text-dim">{alert.output}</pre>
        </details>
      )}
      <div className="flex flex-wrap gap-2">
        <Button tone="violet" shape="left" disabled={busy} onClick={fix}>
          {busy ? 'Starting…' : 'Fix with an agent'}
        </Button>
        {repo.configFound && (
          <Button tone="mint" shape="right" onClick={start}>
            Start runner
          </Button>
        )}
      </div>
    </div>
  )
}

function Alerts({ alerts, state, repo, fail, toast }) {
  if (alerts.length === 0) return null
  const merge = (number) => post('merge', { repo: repo.name, number }).catch(fail)
  const start = () => post('runner', { repo: repo.name, action: 'start' }).catch(fail)
  return (
    <section aria-label="Needs you" className="flex flex-col gap-3">
      <AnimatePresence>
        {alerts.map((a) => (
          <motion.div
            key={a.key}
            role={a.tone === 'coral' ? 'alert' : 'status'}
            initial={{ opacity: 0, y: -6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0 }}
            className={`flex flex-wrap items-center gap-x-5 gap-y-3 rounded-md border-l-4 px-5 py-4 ${ALERT_EDGE[a.tone]}`}
          >
            <div className="flex min-w-0 flex-1 basis-80 flex-col gap-1">
              <span className={`text-[15px] font-bold tracking-[0.06em] uppercase ${ALERT_TEXT[a.tone]}`}>{a.title}</span>
              <span className="text-sm leading-snug break-words text-dim">{a.text}</span>
            </div>
            {a.action === 'budget' && <RaiseCaps settings={state.settings} repo={repo} work={a.work} fail={fail} toast={toast} />}
            {a.action === 'model' &&<ModelSwitch settings={state.settings} fail={fail} toast={toast} label="Switch to" />}
            {a.action === 'merge' && (
              <div className="flex flex-wrap gap-2">
                <a href={a.pr.url} target="_blank" rel="noreferrer" className="flex min-h-11 items-center px-2 text-sm text-cyan">
                  Open #{a.pr.number}
                </a>
                <ConfirmButton tone="violet" shape="left" confirm="Press again to merge" onConfirm={() => merge(a.pr.number)}>
                  Merge #{a.pr.number}
                </ConfirmButton>
              </div>
            )}
            {a.action === 'start' && repo.configFound && (
              <Button tone="mint" shape="right" onClick={start}>
                Start runner
              </Button>
            )}
            {a.action === 'setup' && <SetupFix repo={repo} alert={a} start={start} fail={fail} />}
            {a.action === 'approvals' && (
              <a href="#approvals" className="flex min-h-11 items-center text-sm font-semibold text-cyan">
                Open Approvals
              </a>
            )}
            {a.action === 'queue' && (
              <a href="#queue" className="flex min-h-11 items-center text-sm font-semibold text-cyan">
                Open the queue
              </a>
            )}
          </motion.div>
        ))}
      </AnimatePresence>
    </section>
  )
}

/** Notes the crew left for you: the morning brief, blockers, questions. */
function CrewNotes({ state, fail }) {
  const notes = (state.crew?.board || []).filter((n) => n.status === 'open' && n.to === 'you').slice(-4).reverse()
  if (!notes.length) return null
  const name = (id) => state.crew.agents.find((a) => a.id === id)?.name || id
  return (
    <Panel title="From the crew" aside={<a href="#crew" className="text-cyan">board</a>}>
      <ul className="m-0 flex list-none flex-col p-0">
        {notes.map((n) => (
          <li key={n.id} className="flex flex-wrap items-start gap-x-3 gap-y-1 border-t border-line py-2.5 first:border-t-0">
            <b className="w-28 shrink-0 text-sm">{name(n.from)}</b>
            <span className="min-w-0 flex-1 basis-80 text-[15px] whitespace-pre-wrap">
              {n.repo && <span className="font-mono text-xs text-dim">{n.repo} · </span>}
              {n.says}
            </span>
            <button type="button" className="min-h-9 text-sm text-dim hover:text-text" onClick={() => post('crew', { action: 'close', id: n.id }).catch(fail)}>
              Done
            </button>
          </li>
        ))}
      </ul>
    </Panel>
  )
}

export default function Bridge({ state, repo, fail, toast }) {
  const [recallQuery, setRecallQuery] = useState('')
  const recallId = useId()
  if (!repo) return <Empty>Add a repository to begin: run `agent-pipeline init` in it.</Empty>

  const openProposals = repo.proposals.filter((p) => p.status === 'open')
  const recalled = filterLessons(repo.memory, recallQuery).slice().reverse().slice(0, 3)

  const status = repo.status
  const work = status?.work || []
  const queued = repo.issues.filter((i) => i.state === 'ready')
  const blocked = repo.issues.filter((i) => i.state === 'blocked')
  const feed = parseLog(repo.log)
    .map((line) => ({ ...line, note: notable(line.text) }))
    .filter((line) => line.note)
    .reverse()
    .slice(0, 8)
  const days = Object.entries(state.ledger)
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(-14)
    .map(([day, v]) => ({ day: shortDay(day), usd: Number(v.costUsd.toFixed(2)) }))

  const merge = (number) => post('merge', { repo: repo.name, number }).catch(fail)

  return (
    <>
      <Alerts alerts={attention(repo)} state={state} repo={repo} fail={fail} toast={toast} />

      <section aria-label="Key numbers" className="flex flex-wrap gap-3.5">
        <Stat
          label="Usage today · est."
          value={usd(state.today.costUsd)}
          note={state.settings.useApiKey ? `Cap ${usd(state.settings.dailyBudgetUsd)} a day` : 'At API prices. Nothing charged.'}
          tone="amber"
        />
        <Stat label="Agents working" value={`${work.filter((w) => w.stage && !/waiting/.test(w.stage)).length} / ${state.settings.maxAgents}`} note="Checks run one story at a time." tone="cyan" />
        <Stat label="In queue" value={repo.issuesLoaded ? queued.length : "…"} note={!repo.issuesLoaded ? "Reading GitHub" : queued.length ? queued.slice(0, 4).map((i) => `#${i.number}`).join(', ') + (queued.length > 4 ? '…' : '') : 'Nothing waiting'} tone="violet" />
        <Stat label="Blocked" value={repo.issuesLoaded ? blocked.length : "…"} note={!repo.issuesLoaded ? "Reading GitHub" : blocked.length ? blocked.slice(0, 4).map((i) => `#${i.number}`).join(', ') : 'None'} tone="mint" />
      </section>

      {!state.settings.useApiKey && (
        <Panel title="Plan usage" aside={state.plan?.tap === 'on' ? 'from Claude Code' : 'not connected: see Limits'}>
          <PlanGauge state={state} fail={fail} toast={toast} compact />
        </Panel>
      )}

      <CrewNotes state={state} fail={fail} />

      {(repo.apps?.length > 0 || state.previews?.some((p) => p.repo === repo.name)) && <AppsPanel state={state} repo={repo} fail={fail} toast={toast} />}

      <div className="flex flex-wrap items-stretch gap-5">
        <Panel
          title="Active batch"
          aside={status?.batch ? `${status.batch.stories.map((n) => `#${n}`).join(' ')} · started ${minutesSince(status.batch.startedAt)} min ago` : ''}
          corner="rounded-[28px_6px_6px_6px]"
          className="flex-[3] basis-[520px] overflow-hidden"
        >
          {repo.runnerPid && <div aria-hidden="true" className="scan absolute top-0 left-0 h-0.5 w-[30%] bg-gradient-to-r from-transparent via-cyan to-transparent" />}
          {work.length > 0 && (
            <div className="flex gap-1.5 text-[11px] tracking-[0.14em] text-dim uppercase">
              {PHASES.map((p) => (
                <span key={p} className="flex-1">
                  {p}
                </span>
              ))}
            </div>
          )}
          <AnimatePresence>
            {work.map((item) => (
              <Work key={item.key} item={item} cap={state.settings.storyBudgetUsd} />
            ))}
          </AnimatePresence>
          {work.length === 0 && (
            <Empty>
              {repo.runnerPid
                ? status?.note || 'The runner is watching for stories labelled agent:ready.'
                : 'The runner is stopped. Start it to work through the queue.'}
            </Empty>
          )}
          {status?.note && work.length > 0 && <p className="m-0 text-sm text-amber">{status.note}</p>}
          <div className="mt-auto border-t border-[#16223a] pt-3.5">
            <ModelSwitch settings={state.settings} fail={fail} toast={toast} />
          </div>
        </Panel>

        <Panel title="Usage by day" aside="estimated, at API prices" corner="rounded-[6px_28px_6px_6px]" className="flex-[2] basis-80">
          {days.length === 0 ? (
            <Empty>No usage recorded yet.</Empty>
          ) : (
            <div className="h-56">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={days} margin={{ top: 8, right: 4, bottom: 0, left: -8 }}>
                  <XAxis dataKey="day" stroke="#8FA3C2" tick={{ fontSize: 12, fontFamily: 'JetBrains Mono' }} tickLine={false} axisLine={{ stroke: '#1D2B44' }} />
                  <YAxis stroke="#8FA3C2" tick={{ fontSize: 12, fontFamily: 'JetBrains Mono' }} tickLine={false} axisLine={false} tickFormatter={(v) => `$${v}`} />
                  <Tooltip cursor={{ fill: '#111C30' }} contentStyle={{ background: '#111C30', border: '1px solid #2B3F60', borderRadius: 6, color: '#DCE8FA' }} formatter={(v) => [usd(v), 'Usage']} />
                  <Bar dataKey="usd" fill="#FFB454" radius={[4, 4, 0, 0]} maxBarSize={56} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
          <p className="m-0 text-sm text-dim">
            {state.today.stories} {state.today.stories === 1 ? 'story' : 'stories'} started today.
          </p>
        </Panel>
      </div>

      <div className="flex flex-wrap items-stretch gap-5">
        <Panel title="Highlights" aside="from the runner's log" className="flex-[3] basis-96">
          {feed.length === 0 && <Empty>Nothing notable in the recent log.</Empty>}
          {feed.map((line) => (
            <div key={line.key} className="flex gap-3">
              <span className="mt-1.5">
                <Dot tone={FEED_DOT[line.note.tone]} />
              </span>
              <div className="flex min-w-0 flex-col gap-0.5">
                <span className="text-[15px] font-semibold">{line.note.title}</span>
                <span className="text-sm leading-snug break-words text-dim">{line.text}</span>
                <span className="font-mono text-xs text-dim">
                  {line.date} {line.time}
                </span>
              </div>
            </div>
          ))}
        </Panel>

        <Panel title="Pull requests" aside="open, not drafts" corner="rounded-[6px_6px_28px_6px]" className="flex-[2] basis-80">
          {repo.prs.length === 0 && <Empty>No open pull requests.</Empty>}
          {repo.prs.map((pr) => (
            <div key={pr.number} className="flex flex-col gap-2 rounded-md border border-line bg-raised p-3">
              <a href={pr.url} target="_blank" rel="noreferrer" className="text-[15px] font-semibold text-cyan">
                #{pr.number} {pr.title}
              </a>
              <span className="flex flex-wrap items-center gap-2 font-mono text-xs text-dim">
                <span className="rounded border border-line px-1.5 py-0.5">
                  into <span className="font-semibold text-cyan">{pr.into}</span>
                </span>
                {pr.pipeline ? 'from the pipeline' : 'opened outside the pipeline'} · {pr.branch}
                {pr.fork ? ` · from a fork by ${pr.author}` : ''}
              </span>
              <div className="flex flex-wrap gap-1.5">
                <ConfirmButton tone="violet" shape="left" confirm="Press again to merge" onConfirm={() => merge(pr.number)}>
                  Merge
                </ConfirmButton>
                {!pr.fork && <TryIt state={state} repo={repo} pr={pr.number} fail={fail} toast={toast} />}
              </div>
            </div>
          ))}
          <p className="m-0 text-sm text-dim">While one of the pipeline&apos;s own is open, queued stories wait until it is merged or closed.</p>
        </Panel>
      </div>

      <div className="flex flex-wrap items-stretch gap-5">
        <Panel
          title="Proposals"
          aside={openProposals.length ? `${openProposals.length} waiting for you` : 'nothing waiting'}
          corner="rounded-[6px_6px_6px_28px]"
          className="flex-[3] basis-96"
        >
          <AnimatePresence>
            {openProposals.slice(0, 2).map((p) => (
              <ProposalCard key={p.id} proposal={p} repo={repo} fail={fail} toast={toast} compact />
            ))}
          </AnimatePresence>
          {openProposals.length === 0 && <Empty>Stories the agents think are worth doing show up here for you to approve.</Empty>}
          <div className="flex flex-wrap items-center gap-3">
            {openProposals.length > 2 && (
              <a href="#proposals" className="text-sm font-semibold text-cyan">
                All {openProposals.length} proposals
              </a>
            )}
            <span className="flex-1" />
            <ScoutButton repo={repo} fail={fail} toast={toast} />
          </div>
        </Panel>

        <Panel title="Memory recall" aside={`${repo.memory.length} ${repo.memory.length === 1 ? 'lesson' : 'lessons'}`} className="flex-[2] basis-80">
          <label htmlFor={recallId} className="label">
            Search what it has learned
          </label>
          <input
            id={recallId}
            type="search"
            className={inputClass}
            placeholder="test server, prisma…"
            value={recallQuery}
            onChange={(e) => setRecallQuery(e.target.value)}
          />
          {recalled.map((m) => (
            <div key={m.id} className="flex flex-col gap-1 border-b border-[#16223a] pb-2.5">
              <span className="text-sm leading-snug">{m.text}</span>
              <span className="font-mono text-xs text-dim">
                {learnedFrom(m)}
                {m.files.length ? ` · ${m.files.join(' · ')}` : ''}
              </span>
            </div>
          ))}
          {recalled.length === 0 && <Empty>{recallQuery ? 'No lesson matches.' : 'Nothing learned yet.'}</Empty>}
          <a href="#memory" className="text-sm font-semibold text-cyan">
            Search past runs and edit lessons
          </a>
        </Panel>
      </div>

      <Dependabot repo={repo} fail={fail} toast={toast} />
      <Release repo={repo} fail={fail} toast={toast} />
      <Environment repo={repo} fail={fail} toast={toast} />
    </>
  )
}
