import { useEffect, useId, useState } from 'react'
import { get, post } from '../api.js'
import { modelName } from '../lib.js'
import { Button, ConfirmButton, Empty, Field, ModelSelect, Panel, Pill, inputClass, usd } from '../ui.jsx'

const STATUS = { running: 'cyan', starting: 'cyan', done: 'mint', stopped: 'amber' }

/** Current against new, on the three numbers that matter. */
function Comparison({ r }) {
  if (!r.current || !r.candidate) return null
  const rows = [
    ['Stories passed', `${r.current.passed}/${r.current.stories}`, `${r.candidate.passed}/${r.candidate.stories}`, r.candidate.passed >= r.current.passed],
    ['Average cost', usd(r.current.costUsd), usd(r.candidate.costUsd), r.candidate.costUsd <= r.current.costUsd],
    ['Fix rounds', r.current.fixRounds, r.candidate.fixRounds, r.candidate.fixRounds <= r.current.fixRounds]
  ]
  return (
    <table className="w-full max-w-xl border-collapse text-sm">
      <thead>
        <tr className="text-left text-xs tracking-[0.1em] text-dim uppercase">
          <th className="py-1 font-semibold" />
          <th className="py-1 font-semibold">Current</th>
          <th className="py-1 font-semibold">New</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(([name, now, next, ok]) => (
          <tr key={name} className="border-t border-line">
            <td className="py-1.5">{name}</td>
            <td className="py-1.5 font-mono">{now}</td>
            <td className={`py-1.5 font-mono ${ok ? 'text-mint' : 'text-coral'}`}>{next}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

function Replay({ r, repo, fail, toast, reload }) {
  const [open, setOpen] = useState(r.status === 'running')
  const act = (action) =>
    post('replays', { repo: repo.name, id: r.id, action })
      .then((done) => {
        if (action === 'adopt') toast({ tone: 'mint', title: 'Adopted', text: `Live stories now use ${modelName(done.model)}.` })
        reload()
      })
      .catch(fail)
  const what = [r.model && modelName(r.model), r.instructions && 'extra instructions'].filter(Boolean).join(' with ')
  return (
    <article className="flex flex-col gap-3 rounded-md border border-line bg-raised p-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Pill tone={STATUS[r.status] || 'plain'}>{r.status}</Pill>
        <span className="flex-1 basis-64 font-semibold">{what || 'Replay'}</span>
        <span className="font-mono text-xs text-dim">
          {new Date(r.at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })} · {r.stories.length}
          {r.issues ? ` of ${r.issues.length}` : ''} stories
        </span>
      </div>
      {r.verdict && <p className={`m-0 text-sm font-semibold ${r.verdict.better ? 'text-mint' : 'text-amber'}`}>{r.verdict.text}</p>}
      {r.stoppedBy && <p className="m-0 text-sm text-amber">Stopped: {r.stoppedBy}</p>}
      <Comparison r={r} />
      <div className="flex flex-wrap gap-2">
        {(r.status === 'running' || r.status === 'starting') && (
          <ConfirmButton tone="coral" shape="left" confirm="Press again to stop" onConfirm={() => act('stop')}>
            Stop it
          </ConfirmButton>
        )}
        {r.verdict?.better && r.model && (
          <ConfirmButton tone="mint" shape="left" confirm={`Press again: use ${modelName(r.model)} for live stories`} onConfirm={() => act('adopt')}>
            Adopt it
          </ConfirmButton>
        )}
        <Button shape="mid" onClick={() => setOpen(!open)} aria-expanded={open}>
          {open ? 'Hide stories' : 'Each story'}
        </Button>
        {r.status !== 'running' && (
          <ConfirmButton shape="right" confirm="Press again to delete" onConfirm={() => act('delete')}>
            Delete
          </ConfirmButton>
        )}
      </div>
      {r.instructions && open && <p className="m-0 rounded border border-line p-2 text-sm whitespace-pre-wrap text-dim">{r.instructions}</p>}
      {open && (
        <ul className="m-0 flex list-none flex-col gap-1.5 p-0 text-sm">
          {r.stories.map((s) => (
            <li key={s.number} className="flex flex-wrap items-baseline gap-x-3">
              <span className="font-mono text-cyan">#{s.number}</span>
              <span className="flex-1 basis-48">{s.title}</span>
              {s.replay ? (
                <span className={`font-mono text-xs ${s.replay.passed ? 'text-mint' : 'text-coral'}`}>
                  {s.replay.passed ? 'passed' : s.replay.outcome} · {usd(s.replay.costUsd)} · {s.replay.fixRounds} fix
                  {s.original ? ` (was ${usd(s.original.costUsd)} · ${s.original.fixRounds} fix)` : ''}
                </span>
              ) : (
                <span className="text-xs text-dim">{s.note || 'running…'}</span>
              )}
              {s.replay?.why && <span className="basis-full text-xs text-dim">{s.replay.why}</span>}
            </li>
          ))}
        </ul>
      )}
    </article>
  )
}

export default function Evals({ state, repo, fail, toast }) {
  const [data, setData] = useState(null)
  const [picked, setPicked] = useState(new Set())
  const [model, setModel] = useState('')
  const [instructions, setInstructions] = useState('')
  const [busy, setBusy] = useState(false)
  const modelId = useId()
  const reload = () => repo && get('replays', { repo: repo.name }).then(setData, fail)
  useEffect(() => {
    reload()
    const timer = setInterval(reload, 10_000)
    return () => clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repo?.name])
  if (!repo) return <Empty>Add a repository first.</Empty>
  if (!data) return <Empty>Reading past stories…</Empty>

  const toggle = (n, on) => setPicked((s) => {
    const next = new Set(s)
    if (on) next.add(n)
    else next.delete(n)
    return next
  })
  const chosen = data.candidates.filter((c) => picked.has(c.number))
  const estimate = chosen.reduce((sum, c) => sum + (c.costUsd || 0), 0)
  const start = async () => {
    setBusy(true)
    try {
      await post('replays', { repo: repo.name, action: 'start', issues: [...picked], model, instructions })
      toast({ tone: 'cyan', title: 'Replay started', text: `${picked.size} ${picked.size === 1 ? 'story' : 'stories'}, one after another. Nothing reaches GitHub.` })
      setPicked(new Set())
      reload()
    } catch (error) {
      fail(error)
    }
    setBusy(false)
  }

  return (
    <>
      <Panel title="Replay past stories" aside="a new model or prompt earns its place first">
        <p className="m-0 text-sm text-dim">
          Each story is built again from the commit its merged pull request started from, with what you choose below, and scored against the run that built it:
          passed, cost and fix rounds. Nothing reaches GitHub, the queue, memory or proposals. The usage is real: about what the stories cost the first time.
        </p>
        <div className="grid grid-cols-[repeat(auto-fit,minmax(260px,1fr))] gap-4">
          <Field label="Model to try" hint={`Now: ${modelName(state.settings.model)}. Every stage uses the one you pick.`}>
            <ModelSelect id={modelId} value={model} onChange={setModel} inherit="The current one" />
          </Field>
          <Field label="Instructions to add" hint="Added to every agent's rules for the replay, like a change to your prompt.">
            <textarea className={`${inputClass} min-h-20 py-2`} value={instructions} onChange={(e) => setInstructions(e.target.value)} placeholder="optional" />
          </Field>
        </div>
        {data.candidates.length === 0 ? (
          <Empty>No story has reached a pull request yet, so there is nothing to replay.</Empty>
        ) : (
          <div className="flex flex-col gap-1">
            <div className="flex flex-wrap items-center gap-3">
              <span className="label">Past stories ({data.candidates.length})</span>
              <button type="button" className="bg-transparent p-0 text-xs text-cyan" onClick={() => setPicked(new Set(data.candidates.slice(0, 10).map((c) => c.number)))}>
                Pick the latest 10
              </button>
              <button type="button" className="bg-transparent p-0 text-xs text-cyan" onClick={() => setPicked(new Set())}>
                None
              </button>
            </div>
            <div className="max-h-72 overflow-y-auto rounded border border-line p-2">
              {data.candidates.map((c) => (
                <label key={c.number} className="flex min-h-9 cursor-pointer items-center gap-3 text-sm">
                  <input type="checkbox" className="h-4 w-4 accent-[var(--color-violet,#a78bfa)]" checked={picked.has(c.number)} onChange={(e) => toggle(c.number, e.target.checked)} />
                  <span className="font-mono text-cyan">#{c.number}</span>
                  <span className="flex-1">{c.title}</span>
                  <span className="font-mono text-xs text-dim">
                    {usd(c.costUsd)} · {c.fixRounds} fix
                  </span>
                </label>
              ))}
            </div>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <Button tone="violet" disabled={busy || !picked.size || (!model && !instructions.trim())} onClick={start}>
            {busy ? 'Starting…' : `Replay ${picked.size || ''} ${picked.size === 1 ? 'story' : 'stories'}`}
          </Button>
          {picked.size > 0 && <span className="text-xs text-dim">About {usd(estimate)} of usage, judging by the first runs.</span>}
        </div>
      </Panel>

      <Panel title="Replays" aside="newest first">
        {data.replays.length === 0 && <Empty>No replays yet. Twenty to fifty past stories is enough to judge a change.</Empty>}
        <div className="flex flex-col gap-3">
          {data.replays.map((r) => (
            <Replay key={r.id} r={r} repo={repo} fail={fail} toast={toast} reload={reload} />
          ))}
        </div>
      </Panel>
    </>
  )
}
