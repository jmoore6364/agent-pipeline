import { useState } from 'react'
import { post } from '../api.js'
import { Button, Empty, Panel, Pill, inputClass } from '../ui.jsx'

const STATE_TONE = { ready: 'violet', running: 'amber', review: 'cyan', blocked: 'coral', done: 'mint' }
const STATE_NAME = { ready: 'Queued', running: 'Running', review: 'In review', blocked: 'Blocked', done: 'Already done' }
const FILTERS = [
  { id: 'all', name: 'All' },
  { id: 'ready', name: 'Queued' },
  { id: 'running', name: 'Running' },
  { id: 'blocked', name: 'Blocked' },
  { id: 'done', name: 'Already done' },
  { id: 'idle', name: 'Not queued' }
]

/** Why a story cannot be queued, or '' if it can. */
function refusal(issue) {
  if (!issue.mine) return 'Opened by someone else'
  if (!issue.criteria && !issue.subStories) return 'No acceptance criteria and not a bug'
  return ''
}

/** Labels worth showing: "story" and "feature" are already said by the line itself. */
const extra = (issue) => issue.labels.filter((l) => l !== "story" && l !== "feature").join(", ")

export default function Queue({ repo, fail }) {
  const [filter, setFilter] = useState('all')
  const [find, setFind] = useState('')
  const [busy, setBusy] = useState(() => new Set())

  if (!repo) return <Empty>Add a repository first.</Empty>

  const shown = repo.issues.filter((issue) => {
    if (filter === 'idle' ? issue.state : filter !== 'all' && issue.state !== filter) return false
    return !find || `#${issue.number} ${issue.title}`.toLowerCase().includes(find.toLowerCase())
  })

  const queue = async (issue, queued) => {
    setBusy((set) => new Set(set).add(issue.number))
    try {
      await post('queue', { repo: repo.name, issue: issue.number, queued })
    } catch (error) {
      fail(error)
    }
    setBusy((set) => {
      const next = new Set(set)
      next.delete(issue.number)
      return next
    })
  }

  const close = async (issue) => {
    setBusy((set) => new Set(set).add(issue.number))
    try {
      await post('issue/close', { repo: repo.name, issue: issue.number })
    } catch (error) {
      fail(error)
    }
    setBusy((set) => {
      const next = new Set(set)
      next.delete(issue.number)
      return next
    })
  }

  return (
    <Panel title="Stories" aside={`${repo.issues.length} open issues`}>
      <div className="flex flex-wrap items-center gap-3">
        <div role="group" aria-label="Show" className="flex flex-wrap gap-1">
          {FILTERS.map((f, i) => (
            <Button
              key={f.id}
              aria-pressed={filter === f.id}
              tone={filter === f.id ? 'cyan' : 'ghost'}
              shape={i === 0 ? 'left' : i === FILTERS.length - 1 ? 'right' : 'mid'}
              onClick={() => setFilter(f.id)}
            >
              {f.name}
            </Button>
          ))}
        </div>
        <label className="flex flex-1 basis-56 flex-col">
          <span className="sr-only">Find a story</span>
          <input className={inputClass} placeholder="Find by number or title" value={find} onChange={(e) => setFind(e.target.value)} />
        </label>
      </div>

      {!repo.issuesLoaded && <Empty>Reading issues from GitHub…</Empty>}
      {repo.issuesLoaded && shown.length === 0 && <Empty>No stories match.</Empty>}

      <ul className="m-0 flex list-none flex-col p-0">
        {shown.map((issue) => {
          const why = refusal(issue)
          const waiting = busy.has(issue.number)
          return (
            <li key={issue.number} className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-[#16223a] py-3">
              <a href={issue.url} target="_blank" rel="noreferrer" className="w-14 font-mono text-sm font-bold text-amber">
                #{issue.number}
              </a>
              <div className="flex min-w-0 flex-1 basis-72 flex-col gap-1">
                <span className="text-[15px] font-medium">{issue.title}</span>
                <span className="font-mono text-xs text-dim">
                  {issue.subStories ? `feature · ${issue.subStories} sub-stories` : `${issue.criteria} criteria`}
                  {extra(issue) ? ` · ${extra(issue)}` : ''}
                </span>
              </div>
              {issue.state && <Pill tone={STATE_TONE[issue.state]}>{STATE_NAME[issue.state]}</Pill>}
              {issue.state === 'ready' && (
                <Button disabled={waiting} onClick={() => queue(issue, false)}>
                  Remove
                </Button>
              )}
              {issue.state === 'done' && (
                <div className="flex gap-0">
                  <Button tone="mint" shape="left" disabled={waiting} onClick={() => close(issue)}>
                    Close as done
                  </Button>
                  <Button tone="ghost" shape="right" disabled={waiting} onClick={() => queue(issue, true)}>
                    Try again
                  </Button>
                </div>
              )}
              {issue.state === 'blocked' && (
                <Button tone="violet" disabled={waiting} onClick={() => queue(issue, true)}>
                  Try again
                </Button>
              )}
              {!issue.state &&
                (why ? (
                  <span className="text-xs text-dim">{why}</span>
                ) : (
                  <Button tone="violet" disabled={waiting} onClick={() => queue(issue, true)}>
                    Queue
                  </Button>
                ))}
            </li>
          )
        })}
      </ul>
    </Panel>
  )
}
