import { AnimatePresence, motion } from 'motion/react'
import { useEffect, useRef, useState } from 'react'
import { get, post } from '../api.js'
import { minutesSince } from '../lib.js'
import { Button, ConfirmButton, Empty, Panel, Pill } from '../ui.jsx'

/** Where a proposal came from, in words. */
export function origin(p) {
  if (p.source?.kind === 'scout') return 'Found by the scout'
  if (p.source?.kind === 'skill') return `From the ${p.source.skill} skill`
  if (p.source?.story) return `Noticed while reviewing #${p.source.story}`
  if (p.source === 'holodeck') return p.design ? `From the Holodeck: ${p.design.topic}` : 'From the Holodeck'
  return 'Proposed by an agent'
}

const when = (iso) => {
  const minutes = minutesSince(iso)
  if (minutes < 60) return `${minutes} min ago`
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)} h ago`
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

/** A board attached to a proposal, in a dialog: the drawing in a sealed frame, and the board in words below. */
function BoardDialog({ repo, proposal, index, onClose }) {
  const ref = useRef(null)
  const [board, setBoard] = useState(null)
  const [error, setError] = useState('')
  useEffect(() => {
    ref.current?.showModal()
    get('proposals/board', { repo: repo.name, id: proposal.id, board: index })
      .then(setBoard)
      .catch((e) => setError(e.message))
  }, [repo.name, proposal.id, index])
  const title = proposal.design.boards[index]?.title
  return (
    <dialog
      ref={ref}
      onClose={onClose}
      aria-label={title}
      className="m-auto w-[min(1200px,94vw)] rounded-md border border-line bg-raised p-0 text-text backdrop:bg-black/70"
    >
      <div className="flex items-center gap-3 border-b border-line px-4 py-2.5">
        <h3 className="m-0 flex-1 text-[16px] font-semibold">{title}</h3>
        <span className="font-mono text-xs text-dim">{proposal.title}</span>
        <Button onClick={() => ref.current?.close()} className="min-h-9">
          Close
        </Button>
      </div>
      {error ? (
        <p className="m-0 p-4 text-sm text-coral">{error}</p>
      ) : !board ? (
        <p className="m-0 p-4 text-sm text-dim">Opening the board…</p>
      ) : (
        <>
          <div className="relative aspect-video w-full bg-[#0B1220]">
            <iframe title={board.title} sandbox="" srcDoc={board.html} className="absolute inset-0 size-full border-0" />
          </div>
          {board.text && <p className="m-0 max-h-48 overflow-auto px-4 py-3 text-sm leading-snug whitespace-pre-line text-dim">{board.text}</p>}
        </>
      )}
    </dialog>
  )
}

/** The design a proposal carries from a Holodeck session: its boards to open, and the decisions it builds. */
function DesignRow({ proposal: p, repo, open }) {
  const [showing, setShowing] = useState(null)
  const d = p.design
  if (!d?.boards?.length && !d?.decisions?.length) return null
  return (
    <div className="flex flex-col gap-1.5">
      {d.boards?.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-dim">Design:</span>
          {d.boards.map((b, i) => (
            <Button key={b.title} className="min-h-8 text-xs" onClick={() => setShowing(i)}>
              {b.title}
            </Button>
          ))}
        </div>
      )}
      {open && d.decisions?.length > 0 && (
        <ul className="m-0 flex list-disc flex-col gap-0.5 pl-5 text-xs text-dim">
          {d.decisions.map((x) => (
            <li key={x}>{x}</li>
          ))}
        </ul>
      )}
      {showing !== null && <BoardDialog repo={repo} proposal={p} index={showing} onClose={() => setShowing(null)} />}
    </div>
  )
}

/** One open proposal with its three answers. `compact` leaves the criteria folded away. */
export function ProposalCard({ proposal: p, repo, fail, toast, compact = false }) {
  const [busy, setBusy] = useState('')
  const [open, setOpen] = useState(!compact)
  const act = async (action) => {
    setBusy(action)
    try {
      const done = await post('proposals', { repo: repo.name, id: p.id, action })
      if (action === 'dismiss') toast({ tone: 'cyan', title: 'Dismissed', text: `"${p.title}" will not be proposed again.` })
      else toast({ tone: 'mint', title: action === 'queue' ? 'Story created and queued' : 'Story created', text: `#${done.issue} ${p.title}` })
    } catch (error) {
      fail(error)
    }
    setBusy('')
  }
  return (
    <motion.article
      layout
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, x: 30 }}
      className="flex flex-col gap-2.5 rounded-md border border-line bg-raised p-4"
    >
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h3 className="m-0 flex-1 basis-64 text-[16px] font-semibold">{p.title}</h3>
        <span className="font-mono text-xs text-dim">
          {origin(p)} · {when(p.createdAt)}
        </span>
      </div>
      {p.why && <p className="m-0 text-sm leading-snug text-dim">{p.why}</p>}
      {compact && (
        <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} className="min-h-8 self-start bg-transparent p-0 text-left text-xs text-cyan">
          {open ? 'Hide the criteria' : `Show ${p.criteria.length} acceptance ${p.criteria.length === 1 ? 'criterion' : 'criteria'}`}
        </button>
      )}
      {open && (
        <>
          <ul className="m-0 flex list-none flex-col gap-1 p-0 text-sm">
            {p.criteria.map((c) => (
              <li key={c} className="flex gap-2">
                <span aria-hidden="true" className="text-dim">
                  ☐
                </span>
                <span>{c}</span>
              </li>
            ))}
          </ul>
          {p.files.length > 0 && <p className="m-0 font-mono text-xs break-all text-dim">{p.files.join(' · ')}</p>}
        </>
      )}
      <DesignRow proposal={p} repo={repo} open={open} />
      <div className="flex flex-wrap gap-2">
        <Button tone="mint" shape="left" disabled={Boolean(busy)} onClick={() => act('approve')}>
          {busy === 'approve' ? 'Creating…' : 'Approve'}
        </Button>
        <Button tone="cyan" shape="mid" disabled={Boolean(busy)} onClick={() => act('queue')}>
          {busy === 'queue' ? 'Creating…' : 'Approve and queue'}
        </Button>
        <ConfirmButton tone="ghost" shape="right" disabled={Boolean(busy)} confirm="Press again to dismiss" onConfirm={() => act('dismiss')}>
          Dismiss
        </ConfirmButton>
      </div>
    </motion.article>
  )
}

/** Starts the scout now, in its own process, beside whatever the runner is doing. */
export function ScoutButton({ repo, fail, toast }) {
  const [starting, setStarting] = useState(false)
  const scouting = repo.scout?.running || repo.status?.state === 'scouting'
  const ask = () => {
    setStarting(true)
    post('scout', { repo: repo.name })
      .then(() =>
        toast({ tone: 'cyan', title: 'The scout is looking', text: 'It reads the repo for a few minutes. Its proposals appear here, with a notification.' })
      )
      .catch(fail)
      .finally(() => setStarting(false))
  }
  return (
    <Button tone="violet" shape="pill" disabled={starting || scouting} onClick={ask}>
      {scouting ? 'Scout is looking…' : starting ? 'Starting the scout…' : 'Look for proposals now'}
    </Button>
  )
}

export default function Proposals({ state, repo, fail, toast }) {
  if (!repo) return <Empty>Add a repository to begin.</Empty>
  const open = repo.proposals.filter((p) => p.status === 'open')
  const decided = repo.proposals.filter((p) => p.status !== 'open')
  const every = Number(state.settings.scoutEveryHours) || 0

  const reopen = (p) => post('proposals', { repo: repo.name, id: p.id, action: 'reopen' }).catch(fail)

  return (
    <>
      <Panel title="Proposals" aside={open.length ? `${open.length} waiting for you` : 'nothing waiting'} corner="rounded-[28px_6px_6px_6px]">
        <div className="flex flex-wrap items-center gap-3">
          <p className="m-0 flex-1 basis-80 text-sm text-dim">
            Stories the agents think are worth doing. Reviewers note what they see beyond the story they check, and the scout looks over the repo{' '}
            {every ? `every ${every} hours when the queue is empty` : 'when you ask'}
            {repo.scout?.lastAt ? `; it last looked ${when(repo.scout.lastAt)}` : ''}. Approve makes it a GitHub issue in your name, ready for the pipeline.
          </p>
          <ScoutButton repo={repo} fail={fail} toast={toast} />
        </div>
        <AnimatePresence>
          {open.map((p) => (
            <ProposalCard key={p.id} proposal={p} repo={repo} fail={fail} toast={toast} />
          ))}
        </AnimatePresence>
        {open.length === 0 && <Empty>No proposals waiting. They appear here as reviews finish and the scout looks around.</Empty>}
      </Panel>

      {decided.length > 0 && (
        <Panel title="Decided" aside="the latest 20">
          {decided.map((p) => (
            <div key={p.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-[#16223a] pb-2.5">
              <Pill tone={p.status === 'approved' ? 'mint' : 'plain'}>{p.status === 'approved' ? (p.queued ? 'Queued' : 'Approved') : 'Dismissed'}</Pill>
              {p.url ? (
                <a href={p.url} target="_blank" rel="noreferrer" className="flex-1 basis-64 text-sm text-cyan">
                  #{p.issue} {p.title}
                </a>
              ) : (
                <span className="flex-1 basis-64 text-sm">{p.title}</span>
              )}
              <span className="font-mono text-xs text-dim">{when(p.decidedAt)}</span>
              {p.status === 'dismissed' && (
                <Button onClick={() => reopen(p)} className="min-h-9">
                  Bring back
                </Button>
              )}
            </div>
          ))}
        </Panel>
      )}
    </>
  )
}
