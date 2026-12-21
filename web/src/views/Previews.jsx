// Previews: the repo's apps, run from a pull request's branch (or the main
// checkout) so a person can try a change before merging it.

import QRCode from 'qrcode'
import { useEffect, useRef, useState } from 'react'
import { get, post } from '../api.js'
import { openChat } from '../lib.js'
import { Button, ConfirmButton, Dot, Empty, Panel, Pill } from '../ui.jsx'

/** The same id the server gives a preview. */
export const previewId = (repoName, pr, chat) =>
  `${repoName.replace(/[^A-Za-z0-9]+/g, '_')}--${chat ? `chat-${chat}` : pr ? `pr-${pr}` : 'main'}`

export const live = (p) => p && (p.status === 'running' || p.status === 'starting')

/** "Fix with an agent": a code chat about this preview's app, with its log. A chat's own app goes back to its chat. */
function FixButton({ preview: p, app, fail, toast, shape }) {
  const [busy, setBusy] = useState(false)
  if (p.source === 'pr') return null
  const go = () => {
    setBusy(true)
    post('previews', { action: 'fix', id: p.id, app })
      .then(({ session }) => {
        toast({ tone: 'cyan', title: 'An agent is on it', text: 'It fixes the app in a worktree of its own, runs it, and keeps going until the pages load.' })
        openChat(session)
      }, fail)
      .finally(() => setBusy(false))
  }
  return (
    <Button tone="amber" shape={shape} onClick={go} disabled={busy}>
      {busy ? 'Starting…' : 'Fix with an agent'}
    </Button>
  )
}

function QR({ text }) {
  const [src, setSrc] = useState('')
  useEffect(() => {
    QRCode.toDataURL(text, { margin: 1, width: 200, color: { dark: '#04121f', light: '#ffffff' } }).then(setSrc, () => setSrc(''))
  }, [text])
  if (!src) return null
  return <img src={src} alt={`QR code for ${text}`} width={200} height={200} className="rounded-md" />
}

function LogView({ id, app }) {
  const [text, setText] = useState('')
  const box = useRef(null)
  useEffect(() => {
    let stop = false
    const load = () =>
      get('previews/log', { id, app })
        .then((r) => !stop && setText(r.text))
        .catch(() => {})
    load()
    const timer = setInterval(load, 2000)
    return () => {
      stop = true
      clearInterval(timer)
    }
  }, [id, app])
  useEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight
  }, [text])
  return (
    <pre ref={box} className="m-0 max-h-72 overflow-auto rounded border border-line bg-ink p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap text-dim">
      {text || '(nothing logged yet)'}
    </pre>
  )
}

function statusOf(p) {
  if (p.status === 'running') return { tone: 'mint', text: 'Running' }
  if (p.status === 'starting') return { tone: 'amber', text: p.stage ? `Starting: ${p.stage}` : 'Starting' }
  if (p.status === 'failed') return { tone: 'coral', text: 'Did not start' }
  return { tone: 'plain', text: `Stopped${p.reason ? `: ${p.reason}` : ''}` }
}

/**
 * A window app's screen, read through QEMU's monitor every two seconds while shown,
 * and a line to type into it (sent as key presses, then Enter).
 */
function Screen({ id, app, fail }) {
  const [shot, setShot] = useState(null)
  const [error, setError] = useState('')
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [tick, setTick] = useState(0)
  useEffect(() => {
    let stop = false
    const load = () =>
      get('previews/screen', { id, app })
        .then((r) => !stop && (setShot(r), setError('')))
        .catch((e) => !stop && setError(e.message))
    load()
    const timer = setInterval(load, 2000)
    return () => {
      stop = true
      clearInterval(timer)
    }
  }, [id, app, tick])
  const send = (event) => {
    event.preventDefault()
    setSending(true)
    post('previews/type', { id, app, text })
      .then(() => {
        setText('')
        setTick((t) => t + 1)
      }, fail)
      .finally(() => setSending(false))
  }
  return (
    <div className="flex flex-col gap-2">
      {shot ? <img src={shot.png} alt={`${app}'s screen`} className="max-w-full self-start rounded border border-line [image-rendering:pixelated]" /> : <Empty>{error || 'Reading the screen…'}</Empty>}
      {shot && error && <span className="text-xs text-coral">{error}</span>}
      <form onSubmit={send} className="flex flex-wrap items-center gap-2">
        <input
          className="min-h-11 min-w-0 flex-1 basis-60 rounded border border-line bg-ink px-3 font-mono text-sm"
          placeholder="Type into it, e.g. help"
          aria-label={`Type into ${app}`}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <Button tone="cyan" type="submit" disabled={sending}>
          {sending ? 'Typing…' : text ? 'Type + Enter' : 'Enter'}
        </Button>
      </form>
    </div>
  )
}

function AppRow({ preview: p, app, fail, toast }) {
  const [shown, setShown] = useState('')
  const open = () => {
    post('previews', { action: 'open', id: p.id }).catch(fail)
    window.open(app.url, '_blank', 'noopener')
  }
  const up = p.status === 'running' && app.status === 'running'
  const windowed = app.kind === 'window'
  return (
    <div className="flex flex-col gap-2 border-t border-[#16223a] pt-2.5">
      <div className="flex flex-wrap items-center gap-2.5">
        <Dot tone={up ? 'mint' : app.status === 'starting' ? 'amber' : 'off'} pulse={app.status === 'starting'} />
        <span className="font-semibold">{app.name}</span>
        <span className="font-mono text-xs text-dim">{windowed ? 'in a window on this computer' : app.url}</span>
        <span className="flex-1" />
        {up && !windowed && (
          <Button tone="cyan" shape="left" onClick={open}>
            Open
          </Button>
        )}
        {up && windowed && app.monitor && (
          <Button tone="cyan" shape="left" onClick={() => setShown(shown === 'screen' ? '' : 'screen')} aria-expanded={shown === 'screen'}>
            Screen
          </Button>
        )}
        {up && app.qr && (
          <Button onClick={() => setShown(shown === 'qr' ? '' : 'qr')} aria-expanded={shown === 'qr'}>
            {app.kind === 'expo' ? 'Expo QR' : 'Phone'}
          </Button>
        )}
        <Button onClick={() => setShown(shown === 'log' ? '' : 'log')} aria-expanded={shown === 'log'}>
          Log
        </Button>
        <FixButton preview={p} app={app.name} fail={fail} toast={toast} />
      </div>
      {shown === 'qr' && (
        <div className="flex flex-wrap items-center gap-4">
          <QR text={app.qr} />
          <div className="flex max-w-sm flex-col gap-1.5 text-sm text-dim">
            <span className="font-mono text-text">{app.qr}</span>
            {app.kind === 'expo' ? (
              <span>Scan it with the Expo Go app on a phone on the same Wi-Fi as this computer.</span>
            ) : (
              <span>Scan it with a phone on the same Wi-Fi as this computer. Anyone on that network can reach it while it runs.</span>
            )}
            <span>If the phone cannot connect, allow the app through Windows Firewall on private networks.</span>
          </div>
        </div>
      )}
      {shown === 'log' && <LogView id={p.id} app={app.name} />}
      {shown === 'screen' && up && <Screen id={p.id} app={app.name} fail={fail} />}
    </div>
  )
}

export function PreviewCard({ preview: p, repo, fail, toast }) {
  const [showPrepare, setShowPrepare] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const chat = p.source === 'chat'
  const s = deleting ? { tone: 'amber', text: chat ? 'Stopping…' : 'Deleting its worktree and database…' } : statusOf(p)
  const restart = () =>
    post('previews', { action: 'launch', repo: repo.name, pr: p.pr || undefined, chat: p.chat || undefined })
      .then(() => toast({ tone: 'cyan', title: live(p) ? 'Restarting' : 'Starting', text: chat ? `chat ${p.chat}'s app` : p.pr ? `#${p.pr}` : p.branch || 'the base branch' }))
      .catch(fail)
  const stop = () => post('previews', { action: 'stop', id: p.id }).catch(fail)
  const remove = () => {
    setDeleting(true)
    post('previews', { action: 'delete', id: p.id })
      .then((r) => toast({ tone: 'mint', title: 'Preview deleted', text: r.deleted?.length ? r.deleted.join('; ') : 'Nothing else to remove.' }))
      .catch(fail)
      .finally(() => setDeleting(false))
  }
  return (
    <div className="flex flex-col gap-2.5 rounded-md border border-line bg-raised p-3.5">
      <div className="flex flex-wrap items-center gap-2.5">
        {chat ? (
          <button type="button" onClick={() => openChat(p.chat)} className="border-0 bg-transparent p-0 text-left text-[15px] font-semibold text-cyan">
            Chat {p.chat} · {p.title}
          </button>
        ) : p.pr ? (
          <a href={p.url || '#'} target="_blank" rel="noreferrer" className="text-[15px] font-semibold text-cyan">
            #{p.pr} {p.title}
          </a>
        ) : (
          <span className="text-[15px] font-semibold">{p.branch || 'Base branch'} · as on GitHub</span>
        )}
        <Pill tone={s.tone}>{s.text}</Pill>
        <span className="flex-1" />
        <Button shape="left" onClick={restart}>
          {live(p) ? 'Restart' : 'Start'}
        </Button>
        {live(p) && (
          <Button shape="mid" onClick={stop}>
            Stop
          </Button>
        )}
        <ConfirmButton tone="coral" shape="right" confirm="Press again to delete" onConfirm={remove} disabled={deleting}>
          Delete
        </ConfirmButton>
      </div>
      {p.error && <pre className="m-0 max-h-48 overflow-auto rounded bg-[#1d0e0c] p-3 font-mono text-xs whitespace-pre-wrap text-coral">{p.error}</pre>}
      {p.status === 'failed' && !(p.apps || []).length && (
        <div>
          <FixButton preview={p} fail={fail} toast={toast} />
        </div>
      )}
      {(p.apps || []).map((app) => (
        <AppRow key={app.name} preview={p} app={app} fail={fail} toast={toast} />
      ))}
      {p.worktree && (
        <div className="flex flex-wrap items-center gap-3 text-xs text-dim">
          <span>{p.worktree ? `Worktree ${p.worktree}` : ''}</span>
          <button type="button" className="font-semibold text-cyan" onClick={() => setShowPrepare(!showPrepare)} aria-expanded={showPrepare}>
            {showPrepare ? 'Hide' : 'Show'} the setup log
          </button>
        </div>
      )}
      {showPrepare && <LogView id={p.id} app="prepare" />}
    </div>
  )
}

function Cleanup({ fail, toast }) {
  const [plan, setPlan] = useState(null)
  const [busy, setBusy] = useState(false)
  const look = () => {
    setBusy(true)
    post('previews', { action: 'cleanup-plan' })
      .then(setPlan, fail)
      .finally(() => setBusy(false))
  }
  const go = () => {
    setBusy(true)
    post('previews', { action: 'cleanup' })
      .then((r) => {
        setPlan(null)
        toast({
          tone: r.failed.length ? 'amber' : 'mint',
          title: `Cleaned up ${r.done.length} ${r.done.length === 1 ? 'thing' : 'things'}`,
          text: r.failed.length ? `Could not remove: ${r.failed.join('; ')}` : 'Previews, their worktrees and stray scratch databases are gone.'
        })
      }, fail)
      .finally(() => setBusy(false))
  }
  if (!plan) {
    return (
      <Button onClick={look} disabled={busy}>
        {busy ? 'Looking…' : 'Clean up'}
      </Button>
    )
  }
  const count = plan.previews.length + plan.worktrees.length + plan.databases.length
  return (
    <div className="flex w-full flex-col gap-2.5 rounded-md border border-amber/40 bg-[#1c160b] p-3.5 text-sm">
      <span className="font-semibold text-amber">{count ? 'Clean up will remove:' : 'Nothing to clean up.'}</span>
      {plan.previews.length > 0 && (
        <span>
          {plan.previews.length} {plan.previews.length === 1 ? 'preview' : 'previews'} ({plan.previews.filter((p) => p.running).length} running, which stop first), with their worktrees and
          databases: {plan.previews.map((p) => `${p.repo} ${p.label}`).join(', ')}
        </span>
      )}
      {plan.worktrees.length > 0 && <span>{plan.worktrees.length} leftover preview {plan.worktrees.length === 1 ? 'worktree' : 'worktrees'}: {plan.worktrees.map((w) => w.path).join(', ')}</span>}
      {plan.databases.length > 0 && (
        <details>
          <summary className="cursor-pointer">
            {plan.databases.length} scratch {plan.databases.length === 1 ? 'database' : 'databases'} no worktree uses any more
          </summary>
          <span className="font-mono text-xs text-dim">{plan.databases.map((d) => d.name).join(', ')}</span>
        </details>
      )}
      {plan.notes.map((n) => (
        <span key={n} className="text-dim">
          {n}
        </span>
      ))}
      <span className="text-xs text-dim">Never your main checkout, its database, or a worktree an agent is using.</span>
      <div className="flex gap-2">
        {count > 0 && (
          <Button tone="coral" onClick={go} disabled={busy}>
            {busy ? 'Removing…' : `Remove ${count}`}
          </Button>
        )}
        <Button onClick={() => setPlan(null)} disabled={busy}>
          {count ? 'Cancel' : 'Close'}
        </Button>
      </div>
    </div>
  )
}

/**
 * Suggest apps, for a repo whose config lists none: shows the apps found in the
 * repo and the text for its config, and writes it there when the person agrees.
 */
function SuggestApps({ repo, fail, toast }) {
  const [plan, setPlan] = useState(null)
  const [busy, setBusy] = useState(false)
  const look = () => {
    setBusy(true)
    post('repos/apps', { repo: repo.name })
      .then(setPlan, fail)
      .finally(() => setBusy(false))
  }
  const write = () => {
    setBusy(true)
    post('repos/apps', { repo: repo.name, write: true })
      .then((r) => {
        setPlan(null)
        toast({ tone: 'mint', title: `Added ${r.apps.join(', ')}`, text: 'Try it and Run main can start it now. Read the comments above it in the config first.' })
      }, fail)
      .finally(() => setBusy(false))
  }
  if (!plan) {
    return (
      <Button onClick={look} disabled={busy}>
        {busy ? 'Looking…' : 'Suggest apps'}
      </Button>
    )
  }
  return (
    <div className="flex w-full flex-col gap-2.5 rounded-md border border-cyan/40 bg-[#0b161c] p-3.5 text-sm">
      {plan.apps.length ? (
        <>
          <span className="font-semibold text-cyan">
            Found in this {plan.kind} repo: {plan.apps.map((a) => a.name).join(', ')}
          </span>
          <pre className="max-h-80 overflow-auto rounded bg-black/40 p-2.5 font-mono text-xs text-dim">{plan.text}</pre>
          <span className="text-xs text-dim">
            {plan.canWrite
              ? 'This replaces the empty apps list in agent-pipeline.config.mjs in your main checkout.'
              : 'The config has no empty apps list to replace, so copy this into it by hand.'}
          </span>
        </>
      ) : (
        <span className="text-dim">No app was recognised in this repo. Add its apps list to agent-pipeline.config.mjs by hand.</span>
      )}
      <div className="flex gap-2">
        {plan.canWrite && (
          <Button tone="cyan" onClick={write} disabled={busy}>
            {busy ? 'Adding…' : 'Add to config'}
          </Button>
        )}
        <Button onClick={() => setPlan(null)} disabled={busy}>
          {plan.canWrite ? 'Cancel' : 'Close'}
        </Button>
      </div>
    </div>
  )
}

/** The Apps panel: what is running for this repo, Run main, and Clean up. */
export function AppsPanel({ state, repo, fail, toast }) {
  const previews = (state.previews || []).filter((p) => p.repo === repo.name)
  const running = previews.filter(live).length
  const runMain = () =>
    post('previews', { action: 'launch', repo: repo.name })
      .then(() => toast({ tone: 'cyan', title: 'Starting the base branch', text: 'From GitHub, in a worktree of its own. The first start sets it up, so it takes a few minutes.' }))
      .catch(fail)
  return (
    <Panel title="Apps" aside={repo.apps?.length ? `${repo.apps.map((a) => a.name).join(', ')} · ${running} running` : 'none in the config'}>
      {previews.map((p) => (
        <PreviewCard key={p.id} preview={p} repo={repo} fail={fail} toast={toast} />
      ))}
      {previews.length === 0 && (
        <Empty>
          {repo.apps?.length
            ? 'Press Try it on a pull request to run it here, or Run main to run the base branch beside it.'
            : 'Add an apps list to this repo’s agent-pipeline.config.mjs to try pull requests here, or let Suggest apps find them.'}
        </Empty>
      )}
      {!repo.apps?.length && <SuggestApps repo={repo} fail={fail} toast={toast} />}
      <div className="flex flex-wrap items-center gap-3">
        {repo.apps?.length > 0 && (
          <Button tone="violet" onClick={runMain} disabled={live(previews.find((p) => p.source === 'main'))}>
            Run main
          </Button>
        )}
        <span className="flex-1 text-xs text-dim">Previews stop after 2 hours unused, and are deleted when their pull request is merged or closed.</span>
        <Cleanup fail={fail} toast={toast} />
      </div>
    </Panel>
  )
}

/** "Try it" for one pull request: starts its preview, or shows it is up. */
export function TryIt({ state, repo, pr, fail, toast }) {
  if (!repo.apps?.length) return null
  const p = (state.previews || []).find((x) => x.id === previewId(repo.name, pr))
  if (live(p)) {
    const app = p.apps?.find((a) => a.status === 'running')
    if (p.status === 'running' && app?.kind === 'window') return <span className="self-center text-sm font-semibold text-mint">Running · in a window, under Apps</span>
    return p.status === 'running' && app ? (
      <a href={app.url} target="_blank" rel="noreferrer" className="self-center text-sm font-semibold text-mint" onClick={() => post('previews', { action: 'open', id: p.id }).catch(() => {})}>
        Running · open
      </a>
    ) : (
      <span className="self-center text-sm text-amber">Starting…</span>
    )
  }
  const go = () =>
    post('previews', { action: 'launch', repo: repo.name, pr })
      .then(() => toast({ tone: 'cyan', title: `Starting #${pr}`, text: 'Its worktree is set up first, so the first start takes a few minutes. It shows under Apps.' }))
      .catch(fail)
  return (
    <Button tone="cyan" shape="right" onClick={go}>
      Try it
    </Button>
  )
}
