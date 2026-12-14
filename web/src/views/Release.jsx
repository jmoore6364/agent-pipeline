import { useEffect, useState } from 'react'
import { get, post } from '../api.js'
import { Button, ConfirmButton, Dot, Empty, Panel, Pill } from '../ui.jsx'

const TONE = { starting: 'cyan', running: 'cyan', passed: 'mint', failed: 'coral', error: 'coral', cancelled: 'plain' }
const WORD = { starting: 'Starting', running: 'Running', passed: 'Passed', failed: 'Failed', error: 'Could not run', cancelled: 'Cancelled' }
const live = (status) => status === 'starting' || status === 'running'
const short = (sha) => String(sha || '').slice(0, 7)

const ago = (iso) => {
  if (!iso) return ''
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000)
  if (s < 90) return `${Math.round(s)}s ago`
  if (s < 5400) return `${Math.round(s / 60)}m ago`
  if (s < 129600) return `${Math.round(s / 3600)}h ago`
  return `${Math.round(s / 86400)}d ago`
}

/** The end of a job's log, read again every few seconds while it runs. */
function Log({ repo, job }) {
  const [text, setText] = useState('')
  useEffect(() => {
    let on = true
    const read = () =>
      get('release/log', { repo: repo.name, id: job.id })
        .then((data) => on && setText(data.text))
        .catch(() => {})
    read()
    const timer = live(job.status) ? setInterval(read, 3000) : null
    return () => {
      on = false
      if (timer) clearInterval(timer)
    }
  }, [repo.name, job.id, job.status])
  return (
    <pre className="m-0 max-h-96 overflow-auto rounded border border-line bg-ink p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap text-dim">
      {text || 'Nothing logged yet.'}
    </pre>
  )
}

function JobRow({ repo, job, act }) {
  const [open, setOpen] = useState(false)
  return (
    <li className="flex flex-col gap-2 border-b border-[#16223a] py-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Pill tone={TONE[job.status]}>
          {live(job.status) && <Dot tone="cyan" pulse />}
          {WORD[job.status] || job.status}
        </Pill>
        <span className="font-semibold">
          {job.kind === 'gate' ? 'Gate' : job.kind === 'deps' ? 'Dependabot updates' : 'Deploy'} · {job.branch}
        </span>
        {job.url && (
          <a className="text-sm text-cyan" href={job.url} target="_blank" rel="noreferrer">
            #{job.pr}
          </a>
        )}
        <span className="font-mono text-xs text-dim">
          {job.sha ? short(job.sha) : ''} · {ago(job.finishedAt || job.startedAt || job.createdAt)}
        </span>
        <span className="min-w-0 flex-1 basis-60 text-sm text-dim">{live(job.status) ? `Now: ${job.stage || 'starting'}${job.cancel ? ' · stopping' : ''}` : job.summary}</span>
        {job.log && <Button onClick={() => setOpen(!open)}>{open ? 'Hide log' : 'Log'}</Button>}
        {live(job.status) && !job.cancel && <Button onClick={() => act({ action: 'cancel', id: job.id })}>Cancel</Button>}
      </div>
      {job.steps?.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {job.steps.map((s) => (
            <span key={s.name} className="flex items-center gap-2 text-sm">
              <Pill tone={TONE[s.status] || 'plain'}>
                {s.name}
                {s.status === 'skipped' ? ' · already deployed' : s.status === 'failed' ? ' · failed' : ''}
              </Pill>
              {s.url && (
                <a className="text-cyan" href={s.url} target="_blank" rel="noreferrer">
                  run
                </a>
              )}
            </span>
          ))}
        </div>
      )}
      {open && <Log repo={repo} job={job} />}
    </li>
  )
}

function GateLine({ info, promoted }) {
  const g = info.gate
  if (!g && promoted) return <Pill tone="amber">Not the same files as a gated {info.promote.from} commit</Pill>
  if (!g) return <Pill tone="amber">Not gated</Pill>
  if (promoted && g.status === 'passed') {
    return (
      <span className="flex flex-wrap items-center gap-2">
        <Pill tone="mint">Ships {g.branch} {short(g.sha)}</Pill>
        <span className="text-sm text-dim">exactly the same files, gate passed {ago(g.finishedAt)}</span>
      </span>
    )
  }
  if (live(g.status)) return <Pill tone="cyan">Gate running</Pill>
  const tone = g.status === 'passed' ? 'mint' : g.status === 'cancelled' ? 'plain' : 'coral'
  return (
    <span className="flex flex-wrap items-center gap-2">
      <Pill tone={tone}>Gate {WORD[g.status]?.toLowerCase() || g.status}</Pill>
      <span className="text-sm text-dim">
        {g.via === 'tree' ? `on ${short(g.sha)} (${g.branch}), which has exactly the same files` : ago(g.finishedAt)}
        {g.summary && g.status !== 'passed' ? ` · ${g.summary}` : ''}
      </span>
    </span>
  )
}

/** Production's link to the branch it is promoted from: what waits to go, and the button that merges it. */
function Promote({ info, act, busy }) {
  const [show, setShow] = useState(false)
  const p = info.promote
  if (p.error) return <p className="m-0 text-sm text-coral">Could not compare with {p.from}: {p.error}</p>
  const fromGated = p.gate?.status === 'passed'
  const blocked = p.extra.length > 0
  const why = blocked
    ? null
    : !p.count
      ? `${info.branch} has everything on ${p.from}.`
      : !fromGated
        ? `Run the gate on ${p.from} first: its head ${short(p.fromSha)} has not passed.`
        : null
  return (
    <div className="flex flex-col gap-2 rounded border border-line p-3">
      <span className="text-sm">
        {p.count ? (
          <>
            <span className="font-semibold">{p.count} commits</span> on {p.from} not yet in {info.branch}.{' '}
          </>
        ) : (
          `Up to date with ${p.from}. `
        )}
        {p.count > 0 && (fromGated ? <Pill tone="mint">{p.from} {short(p.fromSha)} gate passed</Pill> : <Pill tone="amber">{p.from} {short(p.fromSha)} not gated</Pill>)}
      </span>
      {p.commits.length > 0 && (
        <div>
          <button type="button" className="text-sm font-semibold text-cyan" onClick={() => setShow(!show)}>
            {show ? 'Hide' : 'Show'} what promoting brings
          </button>
          {show && (
            <ul className="m-0 mt-2 flex max-h-64 list-none flex-col gap-1 overflow-auto p-0 font-mono text-xs">
              {p.commits.map((c) => (
                <li key={c.sha}>
                  <span className="text-dim">{c.sha}</span> {c.subject}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {blocked && (
        <div className="flex flex-col gap-1 text-sm text-coral">
          <span>
            {info.branch} has {p.extra.length} change(s) that are not on {p.from}. Production only ships what is on {p.from}; put these on {p.from} or take them out of {info.branch}.
          </span>
          <ul className="m-0 list-none p-0 font-mono text-xs">
            {p.extra.map((c) => (
              <li key={c.sha}>
                {c.sha} {c.subject}
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <ConfirmButton tone="cyan" disabled={busy || blocked || Boolean(why)} confirm={`Press again to merge ${p.from} into ${info.branch}`} onConfirm={() => act({ action: 'promote', confirm: true })}>
          Promote {p.from} → {info.branch}
        </ConfirmButton>
        {why && <span className="text-xs text-dim">{why}</span>}
      </div>
    </div>
  )
}

function BranchCard({ repo, info, act, busy }) {
  const [showCommits, setShowCommits] = useState(false)
  if (info.missing) return <Empty>{info.branch} does not exist on GitHub.</Empty>
  const gated = info.gate?.status === 'passed'
  const running = Boolean(info.busy) || busy
  const last = info.lastDeployed
  const promoted = Boolean(info.promote)
  return (
    <div className="flex min-w-0 flex-1 basis-96 flex-col gap-3 rounded border border-line bg-ink p-4">
      <div className="flex flex-wrap items-center gap-3">
        <h3 className="m-0 font-mono text-lg">{info.branch}</h3>
        {info.production && <Pill tone="violet">Production</Pill>}
        <span className="font-mono text-xs text-dim">
          head {short(info.head.sha)} · {ago(info.head.date)}
        </span>
      </div>
      <p className="m-0 text-sm">{info.head.subject}</p>
      <p className="m-0 text-sm text-dim">
        {last ? (
          <>
            Last deployed {short(last.sha)}, {ago(last.at)} ({last.url ? <a className="text-cyan" href={last.url} target="_blank" rel="noreferrer">{last.source}</a> : last.source}).{' '}
            {info.pending === 0 ? 'Nothing new since.' : info.pending != null ? `${info.pending} commits since.` : ''}
          </>
        ) : (
          'No deploy of this branch found yet.'
        )}
        {!promoted && info.behind?.count ? ` ${info.behind.count} commits behind ${info.behind.of}.` : ''}
      </p>
      {info.commits?.length > 0 && (
        <div>
          <button type="button" className="text-sm font-semibold text-cyan" onClick={() => setShowCommits(!showCommits)}>
            {showCommits ? 'Hide' : 'Show'} what would ship
          </button>
          {showCommits && (
            <ul className="m-0 mt-2 flex max-h-64 list-none flex-col gap-1 overflow-auto p-0 font-mono text-xs">
              {info.commits.map((c) => (
                <li key={c.sha}>
                  <span className="text-dim">{c.sha}</span> {c.subject}{' '}
                  {c.pr && (
                    <a className="text-cyan" href={`https://github.com/${repo.name}/pull/${c.pr}`} target="_blank" rel="noreferrer">
                      #{c.pr}
                    </a>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {promoted && <Promote info={info} act={act} busy={running} />}
      <GateLine info={info} promoted={promoted} />
      <div className="flex flex-wrap gap-2">
        {!promoted && (
          <Button tone="cyan" disabled={running} onClick={() => act({ action: 'gate', branch: info.branch })}>
            Run gate
          </Button>
        )}
        {info.production ? (
          <ConfirmButton tone="violet" disabled={running || !gated} confirm="Press again to deploy production" onConfirm={() => act({ action: 'deploy', branch: info.branch, confirm: true })}>
            Deploy production
          </ConfirmButton>
        ) : (
          <Button tone="mint" disabled={running || !gated} onClick={() => act({ action: 'deploy', branch: info.branch })}>
            Deploy {info.branch}
          </Button>
        )}
      </div>
      {!gated && !running && (
        <span className="text-xs text-dim">
          {promoted
            ? `Deploy is available once ${info.branch} has exactly the files of a ${info.promote.from} commit that passed the gate: promote ${info.promote.from} above.`
            : `Deploy is available once the gate passes on ${short(info.head.sha)}.`}
        </span>
      )}
    </div>
  )
}

/**
 * Releases on demand: what each deploy branch would ship, a gate run on this
 * machine against its exact head, and deploy steps that only run behind a pass.
 */
export default function Release({ repo, fail, toast }) {
  const release = repo.release
  const [overview, setOverview] = useState(null)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  // Read the branches again whenever a job starts or ends.
  const jobsKey = (release?.jobs || []).map((j) => `${j.id}:${live(j.status)}`).join(',')

  useEffect(() => {
    if (!release?.enabled) return
    let on = true
    setLoading(true)
    get('release', { repo: repo.name })
      .then((data) => on && setOverview(data))
      .catch((error) => on && fail(error))
      .finally(() => on && setLoading(false))
    return () => {
      on = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- read again for another repo or when a job starts or ends
  }, [repo.name, release?.enabled, jobsKey])

  if (!release) return null
  if (!release.enabled) {
    return (
      <Panel title="Release" aside="not set up for this repo">
        {release.error && <p className="m-0 text-sm text-coral">{release.error}</p>}
        <p className="m-0 text-sm text-dim">
          Gate a deploy branch on this machine when you choose to, then deploy it only if the gate passed. Set it up with a <code className="font-mono">release</code> block in
          the repo&apos;s config, for example <code className="font-mono">{"release: { branches: ['dev', 'main'], gate: 'npm test', deploy: [...] }"}</code>.
        </p>
      </Panel>
    )
  }

  const act = async (body) => {
    setBusy(true)
    try {
      const done = await post('release', { repo: repo.name, ...body })
      if (body.action === 'promote') {
        toast({ tone: 'mint', title: 'Promoted', text: `Merged as pull request #${done.pr}. Production can now be deployed.` })
        refresh()
      }
      if (body.action === 'gate') toast({ tone: 'cyan', title: 'Gate started', text: `Running on ${body.branch}'s head; the log is below.` })
      if (body.action === 'deploy') toast({ tone: 'mint', title: 'Deploy started', text: `Deploying ${body.branch}; each step shows below as it runs.` })
    } catch (error) {
      fail(error)
    }
    setBusy(false)
  }
  const refresh = () => {
    setLoading(true)
    get('release', { repo: repo.name })
      .then(setOverview)
      .catch(fail)
      .finally(() => setLoading(false))
  }

  return (
    <Panel title="Release" aside={overview ? `gate: ${overview.gate} · deploy: ${overview.deploySteps.join(', ') || 'no steps'}` : ''}>
      {release.error && <p className="m-0 text-sm text-coral">{release.error}</p>}
      <div className="flex flex-wrap items-center gap-3">
        <span className="flex-1 basis-72 text-sm text-dim">Nothing here runs by itself. The gate runs on this machine; its result also shows on the commit in GitHub.</span>
        <Button disabled={loading} onClick={refresh}>
          {loading ? 'Reading…' : 'Refresh'}
        </Button>
      </div>
      {!overview && <Empty>{loading ? 'Reading the branches…' : 'Could not read the branches.'}</Empty>}
      {overview && (
        <div className="flex flex-wrap gap-4">
          {overview.branches.map((info) => (
            <BranchCard key={info.branch} repo={repo} info={info} act={act} busy={busy} />
          ))}
        </div>
      )}
      {release.jobs.length > 0 && (
        <ul className="m-0 flex list-none flex-col p-0">
          {release.jobs.slice(0, 10).map((job) => (
            <JobRow key={job.id} repo={repo} job={job} act={act} />
          ))}
        </ul>
      )}
    </Panel>
  )
}
