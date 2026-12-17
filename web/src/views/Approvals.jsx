import { AnimatePresence, motion } from 'motion/react'
import { useEffect, useState } from 'react'
import { get, post } from '../api.js'
import { Button, ConfirmButton, Empty, Field, Panel, Pill, Stat, inputClass, usd } from '../ui.jsx'
import { CrewPending } from './Crew.jsx'

const LEVEL = {
  held: { tone: 'coral', name: 'Held for you' },
  normal: { tone: 'cyan', name: 'Waits for your review' },
  low: { tone: 'mint', name: 'Low risk' },
  unknown: { tone: 'plain', name: 'Sorting…' }
}

const KIND_TONE = { blocked: 'text-coral', halted: 'text-amber', policy: 'text-violet', approved: 'text-mint', merged: 'text-mint', 'sent-back': 'text-amber', gate: 'text-coral', package: 'text-amber' }

const clock = (iso) => {
  const d = new Date(iso)
  const today = new Date().toDateString() === d.toDateString()
  return today ? d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) : d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

/** The evidence for one pull request: what happened, oldest first. */
export function Timeline({ events }) {
  if (!events.length) return <p className="m-0 text-sm text-dim">No evidence recorded yet. The runner records it from this version on.</p>
  return (
    <ol className="m-0 flex list-none flex-col gap-1.5 p-0">
      {events.map((e) => (
        <li key={e.hash} className="grid grid-cols-[4.5rem_4rem_1fr] items-baseline gap-x-3 text-sm">
          <span className="font-mono text-xs text-dim">{clock(e.at)}</span>
          <span className={`font-mono text-xs ${KIND_TONE[e.kind] || 'text-cyan'}`}>{e.key}</span>
          <span className="break-words">{e.text}</span>
        </li>
      ))}
    </ol>
  )
}

function Change({ change, repo, fail, toast }) {
  const [busy, setBusy] = useState('')
  const [sending, setSending] = useState(false)
  const [note, setNote] = useState('')
  const [showEvidence, setShowEvidence] = useState(change.level === 'held')
  const level = LEVEL[change.level] || LEVEL.unknown

  const act = async (action) => {
    setBusy(action)
    try {
      const done = await post('approvals', { repo: repo.name, number: change.number, action, note: action === 'send-back' ? note : '' })
      if (action === 'approve') {
        toast({ tone: 'mint', title: done.how === 'merged' ? `Merged #${change.number}` : `#${change.number} merges when GitHub allows`, text: change.title })
      } else {
        toast({ tone: 'amber', title: `Sent back #${change.number}`, text: `${done.stories.map((n) => `#${n}`).join(', ')} queued again with your note.` })
      }
    } catch (error) {
      fail(error)
    }
    setBusy('')
  }

  return (
    <motion.article layout initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, x: 30 }} className={`flex flex-col gap-3 rounded-md border bg-raised p-4 ${change.level === 'held' ? 'border-coral' : 'border-line'}`}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Pill tone={level.tone}>{level.name}</Pill>
        <a href={change.url} target="_blank" rel="noreferrer" className="flex-1 basis-64 text-[16px] font-semibold text-text">
          #{change.number} {change.title}
        </a>
        {change.costUsd != null && <span className="font-mono text-xs text-dim">{usd(change.costUsd)}</span>}
      </div>

      {change.level === 'held' && (
        <div className="flex flex-col gap-1.5">
          <p className="m-0 text-sm">Checks and review passed. Held because it changes protected things:</p>
          <ul className="m-0 flex list-none flex-col gap-1 p-0">
            {change.reasons.map((r, i) => (
              <li key={i} className="flex flex-wrap gap-x-3 text-sm">
                <code className="font-mono text-coral">{r.file}</code>
                <span className="text-dim">{r.why}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {change.level === 'low' && <p className="m-0 text-sm text-dim">Only docs, comments or new tests.{repo.autoMergeRule ? '' : " With autoMerge: 'low' in the repo's config it would merge by itself."}</p>}
      {change.level === 'normal' && <p className="m-0 text-sm text-dim">An ordinary code change. Nothing protected was touched.</p>}
      {change.autoMerge && (
        <div className="flex flex-wrap items-center gap-3 rounded border border-mint/60 px-3 py-2">
          <span className="flex-1 basis-60 text-sm">
            {change.autoMerge.at > Date.now()
              ? `Merges itself at ${new Date(change.autoMerge.at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}: checks passed, review approved, within the repo's rule.`
              : 'Merging now.'}
          </span>
          <Button shape="left" onClick={() => post('automerge', { repo: repo.name, number: change.number, action: 'hold' }).then(() => toast({ tone: 'amber', title: `Held #${change.number}`, text: 'It waits for you.' })).catch(fail)}>
            Hold
          </Button>
          <Button tone="mint" shape="right" onClick={() => post('automerge', { repo: repo.name, number: change.number, action: 'now' }).catch(fail)}>
            Merge now
          </Button>
        </div>
      )}

      {change.stories.length > 0 && (
        <ul className="m-0 flex list-none flex-col gap-1 p-0 text-sm">
          {change.stories.map((s) => (
            <li key={s.number} className="flex flex-wrap gap-x-3">
              <span className="font-mono text-cyan">#{s.number}</span>
              <span>{s.title || ''}</span>
              {s.criteria > 0 && (
                <span className="text-xs text-dim">
                  {s.met} of {s.criteria} criteria met · {s.fixRounds} fix {s.fixRounds === 1 ? 'round' : 'rounds'}
                </span>
              )}
            </li>
          ))}
          {change.left.map((s) => (
            <li key={s.number} className="flex flex-wrap gap-x-3 text-dim">
              <span className="font-mono">#{s.number}</span>
              <span>{s.title}: not in it ({s.outcome})</span>
            </li>
          ))}
        </ul>
      )}

      <div className="flex flex-wrap gap-2">
        <ConfirmButton tone="mint" shape="left" disabled={Boolean(busy)} confirm={change.level === 'held' ? 'Press again: approve and merge' : 'Press again to merge'} onConfirm={() => act('approve')}>
          {busy === 'approve' ? 'Merging…' : change.level === 'held' ? 'Approve' : 'Merge'}
        </ConfirmButton>
        <a href={`${change.url}/files`} target="_blank" rel="noreferrer" className="inline-flex min-h-11 items-center rounded-[4px] border border-edge bg-ink px-4 text-[13px] font-bold tracking-[0.12em] text-text uppercase no-underline hover:border-cyan">
          See diff
        </a>
        <Button shape="mid" disabled={Boolean(busy)} onClick={() => setSending(!sending)} aria-expanded={sending}>
          Send back
        </Button>
        <Button shape="right" onClick={() => setShowEvidence(!showEvidence)} aria-expanded={showEvidence}>
          {showEvidence ? 'Hide evidence' : `Evidence (${change.evidence.length})`}
        </Button>
      </div>

      {sending && (
        <div className="flex flex-col gap-2 rounded border border-line p-3">
          <Field label="What should change?" hint="Goes on each of its stories as your comment. The agents read it, the stories are queued again, and this pull request is closed.">
            <textarea className={`${inputClass} min-h-20 py-2`} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Keep the existing login test; add the new case beside it." />
          </Field>
          <Button tone="amber" className="self-start" disabled={Boolean(busy) || !note.trim()} onClick={() => act('send-back')}>
            {busy === 'send-back' ? 'Sending back…' : 'Send it back'}
          </Button>
        </div>
      )}

      {showEvidence && (
        <div className="flex flex-col gap-2 border-t border-line pt-3">
          <span className="label">Evidence for #{change.number}</span>
          <Timeline events={change.evidence} />
        </div>
      )}
    </motion.article>
  )
}

/** The whole evidence log of the repo, newest first, with the state of its chain. */
function EvidenceLog({ repo, fail }) {
  const [data, setData] = useState(null)
  const [filter, setFilter] = useState('')
  useEffect(() => {
    let live = true
    const load = () => get('evidence', { repo: repo.name }).then((d) => live && setData(d), fail)
    load()
    const timer = setInterval(load, 15_000)
    return () => {
      live = false
      clearInterval(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repo.name])
  if (!data) return <p className="m-0 text-sm text-dim">Reading the log…</p>
  const q = filter.trim().toLowerCase()
  const shown = q ? data.events.filter((e) => `${e.key} ${e.kind} ${e.text}`.toLowerCase().includes(q)) : data.events
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-3">
        {data.check.ok ? (
          <Pill tone="mint">Chain intact · {data.check.events} events</Pill>
        ) : (
          <Pill tone="coral">Changed after it was written: line {data.check.broken}</Pill>
        )}
        <input className={`${inputClass} flex-1 basis-60`} value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter: #42, review, gate…" aria-label="Filter the evidence" />
      </div>
      {shown.length === 0 ? <Empty>No events{q ? ' match' : ' yet'}.</Empty> : <Timeline events={[...shown].reverse()} />}
    </div>
  )
}

export default function Approvals({ state, repo, fail, toast }) {
  const [tab, setTab] = useState('approvals')
  if (!repo) return state.crew?.pending?.length ? <CrewPending crew={state.crew} fail={fail} toast={toast} /> : <Empty>Add a repository first.</Empty>
  const changes = repo.approvals || []
  const held = changes.filter((c) => c.level === 'held')
  const today = new Date().toISOString().slice(0, 10)
  const openedToday = (repo.runs || []).filter((r) => r.outcome === 'review' && r.issue && String(r.startedAt || '').startsWith(today)).length
  const running = repo.status?.work?.length || 0

  return (
    <>
      <section aria-label="Key numbers" className="flex flex-wrap gap-3.5">
        <Stat label="Held for you" value={held.length} note="Needs your yes" tone={held.length ? 'amber' : 'mint'} />
        <Stat label="Waiting for review" value={changes.length - held.length} note="Ordinary and low-risk changes" tone="cyan" />
        <Stat label="Stories in progress" value={running} note={repo.runnerPid ? 'Runner is on' : 'Runner is off'} tone="violet" />
        <Stat label="Passed today" value={openedToday} note="Stories that reached a pull request" tone="mint" />
      </section>

      <div role="tablist" aria-label="Approvals" className="flex flex-wrap gap-1.5">
        {[
          ['approvals', `Approvals${changes.length ? ` · ${changes.length}` : ''}`],
          ['evidence', 'Evidence log']
        ].map(([id, name], i) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            onClick={() => setTab(id)}
            className={`min-h-11 px-4 text-[13px] font-bold tracking-[0.12em] uppercase ${i === 0 ? 'rounded-[22px_4px_4px_22px]' : 'rounded-[4px_22px_22px_4px]'} ${
              tab === id ? 'bg-violet text-[#150b33]' : 'border border-line bg-panel text-text hover:border-cyan'
            }`}
          >
            {name}
          </button>
        ))}
      </div>

      {tab === 'approvals' && <CrewPending crew={state.crew} fail={fail} toast={toast} />}

      {tab === 'approvals' ? (
        <Panel title="Changes waiting for you" aside="held ones first, with the reason">
          {changes.length === 0 && <Empty>Nothing waits for you. Pull requests from the pipeline show here until they are merged or sent back.</Empty>}
          <div className="flex flex-col gap-3">
            <AnimatePresence>
              {changes.map((c) => (
                <Change key={c.number} change={c} repo={repo} fail={fail} toast={toast} />
              ))}
            </AnimatePresence>
          </div>
          <p className="m-0 text-xs text-dim">
            What holds a change: removed or switched-off tests; build files, CI, dependencies and lockfiles; the pipeline's own settings; and paths about logins,
            sessions, payments, migrations and secrets. Add your own with <code className="font-mono">risk: {'{'} protect: ['game/economy.go'] {'}'}</code> in the
            repo's config.
          </p>
        </Panel>
      ) : (
        <Panel title="Evidence log" aside="append-only; each line carries the hash of the one before">
          <EvidenceLog repo={repo} fail={fail} />
        </Panel>
      )}
    </>
  )
}
