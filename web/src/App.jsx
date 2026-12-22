import { AnimatePresence, motion } from 'motion/react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { get, listen, post } from './api.js'
import Comms from './Comms.jsx'
import { attention, chatBus, notable, parseLog } from './lib.js'
import { Button, ConfirmButton, Dot, Pill } from './ui.jsx'
import Agents from './views/Agents.jsx'
import Approvals from './views/Approvals.jsx'
import Bridge from './views/Bridge.jsx'
import Crew from './views/Crew.jsx'
import Deck from './views/Deck.jsx'
import Evals from './views/Evals.jsx'
import Holodeck from './views/Holodeck.jsx'
import Limits from './views/Limits.jsx'
import Memory from './views/Memory.jsx'
import Proposals from './views/Proposals.jsx'
import Queue from './views/Queue.jsx'
import Runs from './views/Runs.jsx'
import Screen from './views/Screen.jsx'
import Ship from './views/Ship.jsx'
import Skills from './views/Skills.jsx'
import Usage from './views/Usage.jsx'

const VIEWS = [
  { id: 'bridge', name: 'Bridge', view: Ship, ship: true },
  { id: 'system', name: 'System', view: Bridge },
  { id: 'queue', name: 'Queue', view: Queue },
  { id: 'approvals', name: 'Approvals', view: Approvals },
  { id: 'agents', name: 'Agents', view: Agents },
  { id: 'deck', name: 'Deck', view: Deck, ship: true },
  { id: 'crew', name: 'Crew', view: Crew },
  { id: 'skills', name: 'Skills', view: Skills },
  { id: 'memory', name: 'Memory', view: Memory },
  { id: 'proposals', name: 'Proposals', view: Proposals },
  { id: 'usage', name: 'Usage', view: Usage },
  { id: 'evals', name: 'Evals', view: Evals },
  { id: 'runs', name: 'Runs', view: Runs },
  { id: 'limits', name: 'Limits', view: Limits },
  // For the projector: no sidebar, sized to the screen, run by voice.
  { id: 'screen', name: 'Big screen', view: Screen, ship: true, full: true },
  // A design session with the design panel: a board in the middle, the panel either side.
  { id: 'holodeck', name: 'Holodeck', view: Holodeck, ship: true, full: true }
]

const TOAST_EDGE = { mint: 'border-mint', amber: 'border-amber', coral: 'border-coral', cyan: 'border-cyan' }

function Logo() {
  return (
    <svg aria-hidden="true" width="40" height="40" viewBox="0 0 120 120">
      <circle cx="60" cy="60" r="52" fill="none" stroke="#1D2B44" strokeWidth="6" />
      <g className="spin-slow">
        <path d="M60 8 A52 52 0 0 1 112 60" fill="none" stroke="#FFB454" strokeWidth="6" strokeLinecap="round" />
        <path d="M60 112 A52 52 0 0 1 8 60" fill="none" stroke="#5CD6FF" strokeWidth="6" strokeLinecap="round" />
      </g>
      <circle cx="60" cy="60" r="14" fill="#FFB454" />
    </svg>
  )
}

const fieldClass = 'min-h-11 box-border w-full rounded border border-edge bg-ink px-2 font-mono text-xs text-text placeholder:text-dim'

/** Registers a repo from a folder on this machine. */
function FromFolder({ fail, onAdded, onCancel }) {
  const [dir, setDir] = useState('')
  const [busy, setBusy] = useState(false)
  const add = async (event) => {
    event.preventDefault()
    setBusy(true)
    try {
      onAdded(await post('repos', { path: dir }))
    } catch (error) {
      fail(error)
      setBusy(false)
    }
  }
  return (
    <form onSubmit={add} className="flex flex-col gap-2">
      <label className="flex flex-col gap-1">
        <span className="text-xs text-dim">Folder of a git repo with a GitHub remote</span>
        <input autoFocus value={dir} onChange={(e) => setDir(e.target.value)} placeholder="C:\Projects\my-repo" className={fieldClass} />
      </label>
      <div className="flex gap-2">
        <Button tone="mint" type="submit" disabled={busy || !dir.trim()} className="flex-1">
          {busy ? 'Adding…' : 'Add'}
        </Button>
        <Button onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  )
}

/** `owner/name` from what was typed, or '' when it is not one yet. */
const specOf = (text) => {
  const m = text
    .trim()
    .replace(/\/+$/, '')
    .replace(/\.git$/, '')
    .match(/^(?:https?:\/\/(?:www\.)?github\.com\/|git@github\.com:)?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/)
  return m ? `${m[1]}/${m[2]}` : ''
}

/** Clones one of your GitHub repos (or any owner/name) into a folder, then adds it. */
function FromGitHub({ fail, onAdded, onCancel, known }) {
  const [list, setList] = useState(null)
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [chosen, setChosen] = useState('')
  const [parent, setParent] = useState('')
  const [sep, setSep] = useState('\\')
  const [folder, setFolder] = useState('')
  const [folderEdited, setFolderEdited] = useState(false)
  const [busy, setBusy] = useState(false)
  const [picking, setPicking] = useState(false)

  const load = useCallback((fresh) => {
    setError('')
    get('github/repos', fresh ? { fresh: 1 } : undefined)
      .then((answer) => {
        setList(answer.repos)
        setSep(answer.sep)
        setParent((p) => p || answer.parent)
      })
      .catch((e) => setError(e.message))
  }, [])
  useEffect(() => load(false), [load])

  // The typed text names a repo when it is owner/name or a URL; otherwise it filters the list.
  const typed = specOf(query)
  const repo = chosen || typed
  const leaf = repo.split('/')[1] || ''
  const trimmedParent = parent.replace(/[\\/]+$/, '')
  const target = folderEdited ? folder : leaf && trimmedParent ? `${trimmedParent}${sep}${leaf}` : ''
  const isKnown = (name) => known.has(name.toLowerCase())

  const words = query.trim().toLowerCase()
  const shown = (list || [])
    .filter((r) => !r.isArchived)
    .filter((r) => !words || typed || `${r.nameWithOwner} ${r.description || ''}`.toLowerCase().includes(words))
    .slice(0, 50)

  const choose = (name) => {
    setChosen(name)
    setFolderEdited(false)
  }

  const browse = async () => {
    setPicking(true)
    try {
      const answer = await post('pick-folder', { start: trimmedParent })
      if (answer.path) {
        setParent(answer.path)
        setFolderEdited(false)
      }
    } catch (e) {
      fail(e)
    }
    setPicking(false)
  }

  const clone = async (event) => {
    event.preventDefault()
    setBusy(true)
    try {
      onAdded(await post('repos/clone', { repo, dir: target }))
    } catch (e) {
      fail(e)
      setBusy(false)
    }
  }

  return (
    <form onSubmit={clone} className="flex flex-col gap-2">
      <label className="flex flex-col gap-1">
        <span className="text-xs text-dim">Search your repos, or type owner/name or a GitHub URL</span>
        <input
          autoFocus
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            setChosen('')
            setFolderEdited(false)
          }}
          placeholder="owner/name"
          className={fieldClass}
        />
      </label>

      {!chosen && (
        <div className="max-h-56 overflow-y-auto rounded border border-edge">
          {error ? (
            <p className="m-0 p-2 text-xs text-coral">
              {error}{' '}
              <button type="button" className="text-cyan underline" onClick={() => load(true)}>
                Try again
              </button>
            </p>
          ) : !list ? (
            <p className="m-0 p-2 text-xs text-dim">Loading your repos…</p>
          ) : typed ? (
            <p className="m-0 p-2 text-xs text-dim">{isKnown(typed) ? `${typed} is already added.` : `Will clone ${typed}.`}</p>
          ) : !shown.length ? (
            <p className="m-0 p-2 text-xs text-dim">No repo matches.</p>
          ) : (
            shown.map((r) => {
              const added = isKnown(r.nameWithOwner)
              return (
                <button
                  key={r.nameWithOwner}
                  type="button"
                  disabled={added}
                  onClick={() => choose(r.nameWithOwner)}
                  title={r.description || ''}
                  className="flex w-full items-center gap-2 border-0 border-b border-edge bg-transparent px-2 py-1.5 text-left text-xs text-text last:border-b-0 hover:bg-edge/40 disabled:cursor-default disabled:opacity-40"
                >
                  <span className="min-w-0 flex-1 truncate font-mono">{r.nameWithOwner}</span>
                  {added ? <span className="text-dim">added</span> : r.isPrivate ? <Pill tone="violet">private</Pill> : null}
                </button>
              )
            })
          )}
        </div>
      )}

      {chosen && (
        <div className="flex items-center gap-2 rounded border border-cyan px-2 py-1.5 text-xs">
          <span className="min-w-0 flex-1 truncate font-mono text-text">{chosen}</span>
          <button type="button" className="text-cyan underline" onClick={() => choose('')}>
            Change
          </button>
        </div>
      )}

      {repo && (
        <>
          <div className="flex flex-col gap-1">
            <div className="flex items-baseline justify-between gap-2">
              <label htmlFor="clone-parent" className="text-xs text-dim">
                Clone into
              </label>
              <button type="button" onClick={browse} disabled={picking} className="border-0 bg-transparent p-0 text-xs text-cyan underline disabled:opacity-50">
                {picking ? 'Picking…' : 'Browse…'}
              </button>
            </div>
            <input
              id="clone-parent"
              value={parent}
              onChange={(e) => {
                setParent(e.target.value)
                setFolderEdited(false)
              }}
              className={fieldClass}
            />
          </div>
          <label className="flex flex-col gap-1">
            <span className="text-xs text-dim">Folder</span>
            <input
              value={target}
              onChange={(e) => {
                setFolder(e.target.value)
                setFolderEdited(true)
              }}
              className={fieldClass}
            />
          </label>
          {picking && <p className="m-0 text-xs text-dim">The folder picker is open on this computer. It may be behind the browser.</p>}
        </>
      )}

      <div className="flex gap-2">
        <Button tone="mint" type="submit" disabled={busy || !repo || !target.trim() || isKnown(repo)} className="flex-1">
          {busy ? 'Cloning…' : 'Clone & add'}
        </Button>
        <Button onClick={onCancel} disabled={busy}>
          Cancel
        </Button>
      </div>
      {busy && <p className="m-0 text-xs text-dim">Cloning can take a few minutes for a big repo.</p>}
    </form>
  )
}

/** Adds a repo from a folder on this machine or from GitHub, and writes a starter config into it if it has none. */
function AddRepo({ fail, onAdded, repos }) {
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState('github')
  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)} className="min-h-11 rounded border border-dashed border-edge bg-transparent px-2 text-left text-xs text-cyan hover:border-cyan">
        + Add repository
      </button>
    )
  }
  const close = () => setOpen(false)
  const added = (repo) => {
    setOpen(false)
    onAdded(repo)
  }
  const known = new Set((repos || []).map((r) => r.name.toLowerCase()))
  const tabs = [
    { id: 'github', name: 'From GitHub' },
    { id: 'folder', name: 'Local folder' }
  ]
  return (
    <div className="flex flex-col gap-2">
      <div className="flex gap-1" role="tablist">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            onClick={() => setTab(t.id)}
            className={`min-h-9 flex-1 rounded border px-2 text-xs ${tab === t.id ? 'border-cyan bg-transparent text-cyan' : 'border-edge bg-transparent text-dim hover:text-text'}`}
          >
            {t.name}
          </button>
        ))}
      </div>
      {tab === 'github' ? (
        <FromGitHub fail={fail} onAdded={added} onCancel={close} known={known} />
      ) : (
        <FromFolder fail={fail} onAdded={added} onCancel={close} />
      )}
    </div>
  )
}

export default function App() {
  const [state, setState] = useState(null)
  const [linked, setLinked] = useState(false)
  const [view, setView] = useState(() => location.hash.slice(1) || 'bridge')
  const [repoName, setRepoName] = useState('')
  const [toasts, setToasts] = useState([])
  const [alerts, setAlerts] = useState(() => ('Notification' in window ? Notification.permission : 'denied'))
  const seen = useRef(null)

  const toast = useCallback((entry) => {
    const id = `${Date.now()}-${Math.random()}`
    setToasts((list) => [...list.slice(-3), { id, ...entry }])
    setTimeout(() => setToasts((list) => list.filter((t) => t.id !== id)), 9000)
  }, [])

  const fail = useCallback((error) => toast({ tone: 'coral', title: 'That did not work', text: error.message }), [toast])

  // New log lines worth knowing about, and new alerts, become toasts, and
  // desktop notifications whenever this page is not the window in front.
  const announce = useCallback(
    (next) => {
      const keys = new Set()
      const fresh = []
      for (const repo of next.repos) {
        for (const line of parseLog(repo.log)) {
          const key = `${repo.name} ${line.key}`
          keys.add(key)
          const note = notable(line.text)
          if (note && seen.current && !seen.current.has(key)) fresh.push({ repo, title: note.title, tone: note.tone, text: line.text, key })
        }
        for (const alert of attention(repo)) {
          keys.add(alert.key)
          if (seen.current && !seen.current.has(alert.key)) fresh.push({ repo, ...alert })
        }
      }
      // The first state only sets what has been seen, so opening the page does not replay old news.
      const first = !seen.current
      seen.current = keys
      if (first) return
      for (const item of fresh) {
        toast({ tone: item.tone, title: item.title, text: item.text })
        if ((document.hidden || !document.hasFocus()) && 'Notification' in window && Notification.permission === 'granted') {
          const n = new Notification(`${item.title} · ${item.repo.name}`, {
            body: item.text,
            tag: item.key,
            requireInteraction: item.tone === 'coral'
          })
          n.onclick = () => {
            window.focus()
            // Opens the system it came from.
            setRepoName(item.repo.name)
            location.hash = 'system'
            n.close()
          }
        }
      }
    },
    [toast]
  )

  // The tab title counts what needs you, so it shows from another tab too.
  useEffect(() => {
    const count = state ? state.repos.reduce((sum, r) => sum + attention(r).length, 0) : 0
    document.title = count ? `(${count}) Agent Command` : 'Agent Command'
  }, [state])

  useEffect(
    () =>
      listen((event, data) => {
        if (event === 'state') {
          setState(data)
          announce(data)
        } else if (event === 'chat') {
          chatBus.dispatchEvent(new CustomEvent('chat', { detail: data }))
        }
      }, setLinked),
    [announce]
  )

  useEffect(() => {
    const onHash = () => setView(location.hash.slice(1) || 'bridge')
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])

  const repo = state?.repos.find((r) => r.name === repoName) || state?.repos.find((r) => r.runnerPid) || state?.repos[0] || null
  const current = VIEWS.find((v) => v.id === view) || VIEWS[0]
  const View = current.view

  const runner = (action) => post('runner', { repo: repo.name, action }).catch(fail)
  // From the Bridge, picking a system opens its screen; elsewhere it changes the system shown.
  const openSystem = (name) => {
    setRepoName(name)
    if (current.ship) location.hash = 'system'
  }
  // Where comms says to go: a screen, and for a system's screen which system.
  const go = useCallback((to) => {
    if (to.repo) setRepoName(to.repo)
    location.hash = to.screen
    // Going into or out of VR: kept a moment for the Holodeck, which may only now be opening.
    if (to.vr) {
      window.holoVr = { want: to.vr, at: Date.now() }
      setTimeout(() => dispatchEvent(new CustomEvent('holo-vr', { detail: to.vr })), 0)
    }
  }, [])

  return (
    <div className="flex min-h-full flex-wrap items-stretch">
      {!current.full && (
      <nav aria-label="Sections" className="box-border flex flex-1 basis-52 flex-col gap-5 border-r border-line bg-deck px-4 py-6">
        <div className="flex items-center gap-3">
          <Logo />
          <div className="flex flex-col gap-0.5">
            <span className="text-lg font-bold tracking-[0.14em]">AGENT COMMAND</span>
            <span className="font-mono text-[11px] tracking-[0.08em] text-dim">LOCAL · {location.host}</span>
          </div>
        </div>
        <div className="flex flex-col gap-1.5">
          {VIEWS.map((v, i) => (
            <a
              key={v.id}
              href={`#${v.id}`}
              aria-current={v.id === current.id ? 'page' : undefined}
              className={`flex min-h-11 items-center rounded-[22px_4px_4px_22px] px-4 text-sm font-semibold tracking-[0.12em] uppercase no-underline transition-colors ${
                v.id === current.id ? 'bg-amber font-bold text-[#1a1203]' : 'border border-line bg-panel text-text hover:border-cyan'
              }`}
            >
              {String(i + 1).padStart(2, '0')} · {v.name}
              {v.id === 'approvals' && (repo?.approvals?.length || 0) + (state?.crew?.pending?.length || 0)
                ? ` · ${(repo?.approvals?.length || 0) + (state?.crew?.pending?.length || 0)}`
                : ''}
            </a>
          ))}
        </div>
        <div className="flex flex-col gap-2.5 rounded-md border border-line bg-panel p-3.5">
          <span className="label">Systems</span>
          {state?.repos.length === 0 && <span className="text-xs text-dim">None yet. Add a repository below.</span>}
          {state?.repos.map((r) => (
            <button
              key={r.name}
              type="button"
              onClick={() => openSystem(r.name)}
              aria-pressed={!current.ship && repo?.name === r.name}
              className={`flex min-h-11 items-center gap-2 rounded border bg-transparent px-2 text-left font-mono text-xs ${
                !current.ship && repo?.name === r.name ? 'border-cyan text-text' : 'border-transparent text-dim hover:border-edge'
              }`}
            >
              <Dot tone={r.runnerPid ? 'mint' : 'off'} pulse={Boolean(r.runnerPid)} />
              <span className="min-w-0 truncate" title={r.name}>
                {r.name.split('/').pop()}
              </span>
            </button>
          ))}
          <AddRepo
            fail={fail}
            repos={state?.repos}
            onAdded={(added) => {
              setRepoName(added.name)
              toast({
                tone: 'mint',
                title: `${added.name} ${added.cloned ? `cloned into ${added.path}` : 'added'}`,
                text: added.wroteConfig
                  ? added.kind
                    ? `Wrote ${added.config} for a ${added.kind} repo. Run its checks on your base branch once, and skip any test that already fails there, before you start the runner.`
                    : `A starter config is in ${added.config}, but no language was recognised. Add its setup and checks before you start the runner.`
                  : 'It already had a config, so it is ready for a runner.'
              })
            }}
          />
        </div>
        <a href="/docs/" target="_blank" rel="noreferrer" className="mt-auto text-xs text-dim">
          Design notes
        </a>
        <a href="/classic" className="text-xs text-dim">
          Open the classic page
        </a>
      </nav>
      )}

      <main className={`box-border flex min-w-0 flex-[999] basis-[560px] flex-col ${current.full ? 'h-screen gap-0 overflow-hidden' : 'gap-5 px-7 pt-6 pb-0'}`}>
        {!current.full && (
        <header className="flex flex-wrap items-center gap-x-5 gap-y-3">
          <div className="flex flex-1 basis-72 flex-col gap-1">
            <span className={`text-xs tracking-[0.2em] ${linked ? 'text-cyan' : 'text-coral'}`}>
              {current.name.toUpperCase()} · {linked ? 'LIVE' : 'RECONNECTING'}
            </span>
            <h1 className="m-0 text-3xl font-bold tracking-[0.04em]">
              {current.id === 'deck' ? 'The crew' : current.ship ? `The ship · ${state?.repos.length || 0} ${state?.repos.length === 1 ? 'system' : 'systems'}` : repo ? repo.name : 'No repository yet'}
            </h1>
          </div>
          {current.ship && alerts === 'default' && (
            <Button tone="amber" onClick={() => Notification.requestPermission().then(setAlerts)}>
              Turn on desktop alerts
            </Button>
          )}
          {repo && !current.ship && (
            <div className="flex flex-wrap items-center gap-2">
              <Pill tone={repo.runnerPid ? 'mint' : 'plain'}>
                <Dot tone={repo.runnerPid ? 'mint' : 'off'} pulse={Boolean(repo.runnerPid)} />
                {repo.runnerPid ? 'Runner online' : 'Runner stopped'}
              </Pill>
              <Pill>{state.settings.useApiKey ? 'API key' : 'Subscription'}</Pill>
              {alerts === 'default' && (
                <Button tone="amber" onClick={() => Notification.requestPermission().then(setAlerts)}>
                  Turn on desktop alerts
                </Button>
              )}
              {alerts === 'denied' && <Pill tone="coral">Desktop alerts blocked: allow notifications for this site</Pill>}
              {alerts === 'granted' && <Pill tone="mint">Desktop alerts on</Pill>}
              {repo.runnerPid ? (
                <ConfirmButton tone="coral" shape="right" confirm="Press again to stop" onConfirm={() => runner('stop')}>
                  Stop runner
                </ConfirmButton>
              ) : (
                <Button tone="mint" shape="right" disabled={!repo.configFound} onClick={() => runner('start')}>
                  Start runner
                </Button>
              )}
            </div>
          )}
        </header>
        )}

        {!state && <p className="text-dim">Connecting to the local server…</p>}
        {state && repo && !current.ship && !repo.configFound && (
          <p className="m-0 rounded-md border border-amber px-4 py-3 text-sm text-amber">
            This repo has no agent-pipeline.config.mjs, so a runner cannot start. Run `agent-pipeline init` in it.
          </p>
        )}
        {state && !current.ship && repo?.error && (
          <p className="m-0 rounded-md border border-coral px-4 py-3 text-sm text-coral">GitHub could not be read: {repo.error}</p>
        )}

        {state && (
          <AnimatePresence mode="wait">
            <motion.div
              key={current.ship ? current.id : `${current.id}-${repo?.name}`}
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.18 }}
              className={`flex min-w-0 flex-col gap-5 ${current.full ? 'min-h-0 flex-1' : ''}`}
            >
              <View state={state} repo={repo} fail={fail} toast={toast} openSystem={openSystem} />
            </motion.div>
          </AnimatePresence>
        )}
        {state && <Comms comms={state.comms} crew={state.crew} voice={state.voice} holodeck={state.holodeck} fail={fail} go={go} big={Boolean(current.full)} />}
      </main>

      <div aria-live="polite" className="pointer-events-none fixed right-5 bottom-44 z-50 flex w-[min(380px,calc(100vw-40px))] flex-col gap-2">
        <AnimatePresence>
          {toasts.map((t) => (
            <motion.div
              key={t.id}
              layout
              initial={{ opacity: 0, x: 40 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: 40 }}
              className={`pointer-events-auto rounded-[14px_4px_14px_4px] border-l-4 bg-raised px-4 py-3 shadow-[0_8px_30px_rgba(0,0,0,0.5)] ${TOAST_EDGE[t.tone] || 'border-cyan'}`}
            >
              <div className="text-sm font-bold tracking-[0.08em] uppercase">{t.title}</div>
              {t.text && <div className="mt-1 text-sm break-words text-dim">{t.text}</div>}
            </motion.div>
          ))}
        </AnimatePresence>
      </div>
    </div>
  )
}
