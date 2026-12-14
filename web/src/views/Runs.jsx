import { useEffect, useState } from 'react'
import { get } from '../api.js'
import { Button, Empty, Panel, Pill, usd } from '../ui.jsx'

const OUTCOME_TONE = { blocked: 'coral', review: 'cyan', merged: 'mint' }

function Record({ repo, run, fail }) {
  const [files, setFiles] = useState(null)
  const [open, setOpen] = useState(null)
  const ref = { repo: repo.name, issue: run.issue, stamp: run.stamp }

  useEffect(() => {
    get('run', ref).then((data) => setFiles(data.files), fail)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run.issue, run.stamp])

  const show = (name) => get('file', { ...ref, name }).then(setOpen, fail)

  return (
    <div className="flex flex-col gap-3 rounded-md border border-line bg-raised p-4">
      {run.detail && <p className="m-0 text-sm break-words whitespace-pre-wrap text-dim">{run.detail}</p>}
      <div className="flex flex-wrap gap-x-4 gap-y-1 font-mono text-xs text-dim">
        {(run.stages || []).map((stage, i) => (
          <span key={i}>
            {stage.stage} {usd(stage.costUsd)} · {Math.round(stage.seconds / 60)} min
          </span>
        ))}
      </div>
      <div className="flex flex-wrap gap-1.5">
        {files === null && <span className="text-sm text-dim">Reading the record…</span>}
        {files?.map((file) => (
          <Button key={file.name} tone={open?.name === file.name ? 'cyan' : 'ghost'} shape="mid" className="font-mono normal-case tracking-normal" onClick={() => show(file.name)}>
            {file.name}
          </Button>
        ))}
      </div>
      {open && (
        <pre className="m-0 max-h-[480px] overflow-auto rounded border border-line bg-ink p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap text-text">
          {open.text}
        </pre>
      )}
    </div>
  )
}

export default function Runs({ repo, fail }) {
  const [openKey, setOpenKey] = useState('')
  if (!repo) return <Empty>Add a repository first.</Empty>

  return (
    <Panel title="Run records" aside="plans, reviews and check logs, newest first">
      {repo.runs.length === 0 && <Empty>No runs yet for this repo.</Empty>}
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {repo.runs.map((run) => {
          const key = `${run.issue}/${run.stamp}`
          const isOpen = key === openKey
          return (
            <li key={key} className="flex flex-col gap-2">
              <button
                type="button"
                aria-expanded={isOpen}
                onClick={() => setOpenKey(isOpen ? '' : key)}
                className={`flex min-h-11 flex-wrap items-center gap-x-4 gap-y-1 rounded border bg-transparent px-3 py-2 text-left text-text ${isOpen ? 'border-cyan' : 'border-line hover:border-edge'}`}
              >
                <span className="w-14 font-mono text-sm font-bold text-amber">{run.issue > 0 ? `#${run.issue}` : 'batch'}</span>
                <span className="min-w-0 flex-1 basis-64 text-[15px]">{run.title}</span>
                <Pill tone={OUTCOME_TONE[run.outcome] || 'plain'}>{run.outcome}</Pill>
                <span className="font-mono text-xs text-dim">
                  {usd(run.costUsd)} · {run.minutes} min{run.fixRounds ? ` · ${run.fixRounds} fix` : ''}
                </span>
                <span className="font-mono text-xs text-dim">{new Date(run.startedAt).toLocaleString()}</span>
              </button>
              {isOpen && <Record repo={repo} run={run} fail={fail} />}
            </li>
          )
        })}
      </ul>
    </Panel>
  )
}
