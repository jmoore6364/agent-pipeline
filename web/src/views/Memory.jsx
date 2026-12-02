import { useEffect, useId, useState } from 'react'
import { get, post } from '../api.js'
import { Button, ConfirmButton, Empty, Panel, Pill, inputClass } from '../ui.jsx'

const day = (iso) => new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })

/** Where a lesson came from, in words. */
export function learnedFrom(m) {
  if (m.source?.kind === 'owner') return `Yours · ${day(m.learnedAt)}`
  if (m.source?.kind === 'skill') return `From the ${m.source.skill} skill · ${day(m.learnedAt)}`
  if (m.source?.story) return `Learned fixing #${m.source.story} · ${day(m.learnedAt)}`
  return `Learned ${day(m.learnedAt)}`
}

/** Lessons whose text or files contain every word of the query. */
export function filterLessons(lessons, query) {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (!terms.length) return lessons
  return lessons.filter((m) => {
    const hay = `${m.text} ${m.files.join(' ')}`.toLowerCase()
    return terms.every((t) => hay.includes(t))
  })
}

function Lesson({ memory: m, repo, fail }) {
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState(m.text)
  const [files, setFiles] = useState(m.files.join(', '))
  const id = useId()
  const save = async () => {
    try {
      await post('memory', { repo: repo.name, id: m.id, text, files: files.split(',').map((f) => f.trim()).filter(Boolean) })
      setEditing(false)
    } catch (error) {
      fail(error)
    }
  }
  const remove = () => post('memory', { repo: repo.name, id: m.id, action: 'delete' }).catch(fail)

  if (editing) {
    return (
      <div className="flex flex-col gap-2 rounded-md border border-cyan bg-raised p-3.5">
        <label htmlFor={`${id}-t`} className="label">
          Lesson
        </label>
        <textarea id={`${id}-t`} className={`${inputClass} min-h-24 py-2 font-sans`} value={text} onChange={(e) => setText(e.target.value)} />
        <label htmlFor={`${id}-f`} className="label">
          Files it concerns, comma separated
        </label>
        <input id={`${id}-f`} className={inputClass} value={files} onChange={(e) => setFiles(e.target.value)} />
        <div className="flex gap-2">
          <Button tone="mint" shape="left" onClick={save}>
            Save
          </Button>
          <Button shape="right" onClick={() => setEditing(false)}>
            Cancel
          </Button>
        </div>
      </div>
    )
  }
  return (
    <div className="flex flex-col gap-1.5 border-b border-[#16223a] pb-3">
      <p className="m-0 text-[15px] leading-snug">{m.text}</p>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-xs text-dim">
        <span>{learnedFrom(m)}</span>
        {m.files.length > 0 && <span className="break-all">{m.files.join(' · ')}</span>}
        <span className="flex-1" />
        <button type="button" onClick={() => setEditing(true)} className="min-h-8 bg-transparent px-1 text-cyan">
          Edit
        </button>
        <ConfirmButton tone="ghost" shape="pill" className="min-h-8 px-3" confirm="Press again to delete" onConfirm={remove}>
          Delete
        </ConfirmButton>
      </div>
    </div>
  )
}

export default function Memory({ repo, fail, toast }) {
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState(null)
  const [draft, setDraft] = useState('')
  const searchId = useId()
  const addId = useId()

  // Past runs are searched on the server, a moment after typing stops.
  useEffect(() => {
    if (!repo || query.trim().length < 3) {
      setHits(null)
      return
    }
    const timer = setTimeout(() => {
      get('search', { repo: repo.name, q: query.trim() })
        .then((r) => setHits(r.hits))
        .catch(() => setHits([]))
    }, 350)
    return () => clearTimeout(timer)
  }, [query, repo])

  if (!repo) return <Empty>Add a repository to begin.</Empty>
  const lessons = filterLessons(repo.memory, query).slice().reverse()

  const add = async (event) => {
    event.preventDefault()
    try {
      await post('memory', { repo: repo.name, text: draft })
      setDraft('')
      toast({ tone: 'mint', title: 'Lesson saved', text: 'Agents get it from their next stage.' })
    } catch (error) {
      fail(error)
    }
  }

  return (
    <>
      <Panel title="Memory recall" aside={`${repo.memory.length} ${repo.memory.length === 1 ? 'lesson' : 'lessons'} about ${repo.name}`} corner="rounded-[28px_6px_6px_6px]">
        <p className="m-0 text-sm text-dim">
          What the pipeline has learned about this repo, mostly from stories that needed fixing. Agents are given the lessons that bear on their story;
          yours always.
        </p>
        <label htmlFor={searchId} className="label">
          Search lessons and past runs
        </label>
        <input
          id={searchId}
          type="search"
          className={inputClass}
          placeholder="test server, prisma, field names…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {lessons.map((m) => (
          <Lesson key={m.id} memory={m} repo={repo} fail={fail} />
        ))}
        {lessons.length === 0 && (
          <Empty>{query ? 'No lesson matches.' : 'Nothing learned yet. Lessons appear when a story needs a fix round, or add your own below.'}</Empty>
        )}
      </Panel>

      {hits && (
        <Panel title="Past runs" aside={hits.length >= 30 ? 'the first 30 matches' : `${hits.length} ${hits.length === 1 ? 'match' : 'matches'}`}>
          {hits.length === 0 && <Empty>No run mentions that.</Empty>}
          {hits.map((h) => (
            <a
              key={`${h.issue}-${h.stamp}-${h.file}`}
              href="#runs"
              className="flex flex-col gap-1 rounded-md border border-line bg-raised p-3 text-text no-underline hover:border-cyan"
            >
              <span className="flex flex-wrap items-center gap-2 font-mono text-xs text-dim">
                <Pill tone="cyan">{h.issue ? `#${h.issue}` : 'batch'}</Pill>
                {h.stamp.slice(0, 10)} · {h.file.replace(/\.json$/, '')}
              </span>
              <span className="text-sm leading-snug break-words">…{h.snippet}…</span>
            </a>
          ))}
        </Panel>
      )}

      <form onSubmit={add}>
        <Panel title="Teach it something">
          <label htmlFor={addId} className="label">
            A lesson every agent on this repo should know
          </label>
          <textarea
            id={addId}
            className={`${inputClass} min-h-24 py-2 font-sans`}
            placeholder="Payments go through lib/billing.ts; never call Stripe from a route directly."
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
          />
          <Button type="submit" tone="amber" shape="left" className="self-start" disabled={!draft.trim()}>
            Save lesson
          </Button>
        </Panel>
      </form>
    </>
  )
}
