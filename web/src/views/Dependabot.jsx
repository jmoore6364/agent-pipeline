import { useEffect, useState } from 'react'
import { get, post } from '../api.js'
import { Button, ConfirmButton, Dot, Empty, Panel, Pill } from '../ui.jsx'

const live = (status) => status === 'starting' || status === 'running'
const SEVERITY = { critical: 'coral', high: 'coral', medium: 'amber', low: 'plain' }
const ECOSYSTEM = { npm_and_yarn: 'npm', github_actions: 'actions', pip: 'pip', docker: 'docker', bundler: 'gems', composer: 'composer', gomod: 'go', cargo: 'cargo', nuget: 'nuget' }

/** What is wanted for one pull request: close it, bring it to the branch, or merge it. */
function plan(pr, data) {
  const into = data.into
  if (pr.has === 'has') return { kind: 'close', why: `${into} already has this version or a newer one.` }
  if (pr.has === 'gone') return { kind: 'close', why: `${into} no longer uses this dependency.` }
  if (into && pr.base !== into) return { kind: 'bring' }
  if (into && pr.base === data.production) return { kind: 'none' }
  return { kind: 'merge' }
}

function Row({ pr, data, act, busy }) {
  const p = plan(pr, data)
  const into = data.into
  return (
    <li className="flex flex-col gap-2 rounded-md border border-line bg-raised p-3">
      <a href={pr.url} target="_blank" rel="noreferrer" className="text-[15px] font-semibold text-cyan">
        #{pr.number} {pr.title}
      </a>
      <span className="flex flex-wrap items-center gap-2 font-mono text-xs text-dim">
        <span className="rounded border border-line px-1.5 py-0.5">
          into <span className={`font-semibold ${into && pr.base !== into ? 'text-amber' : 'text-cyan'}`}>{pr.base}</span>
        </span>
        {ECOSYSTEM[pr.ecosystem] || pr.ecosystem}
        {pr.dir != null ? ` · /${pr.dir}` : ''}
        {pr.security ? (
          <a href={pr.security.url} target="_blank" rel="noreferrer" title={pr.security.summary}>
            <Pill tone={SEVERITY[pr.security.severity] || 'amber'}>Security · {pr.security.severity}</Pill>
          </a>
        ) : (
          <span>routine update</span>
        )}
      </span>
      {pr.updates.length > 0 && (
        <ul className="m-0 flex list-none flex-col gap-0.5 p-0 font-mono text-xs">
          {pr.updates.map((u) => (
            <li key={u.name}>
              {u.name} <span className="text-dim">{u.from}</span> → <span className="text-mint">{u.to}</span>
            </li>
          ))}
        </ul>
      )}
      <span className="text-sm">
        {pr.error ? (
          <span className="text-coral">Could not compare it with {into || pr.base}: {pr.error}</span>
        ) : p.kind === 'close' ? (
          <span className="text-mint">{p.why} Nothing left for it to do.</span>
        ) : p.kind === 'bring' ? (
          <span className="text-dim">
            Dependabot aimed it at {pr.base}, which only changes through {into}.{' '}
            {pr.fits ? `Its commit applies cleanly to ${into}.` : pr.ecosystem === 'npm_and_yarn' ? `${into}'s lockfile has moved, so npm will make the update again there.` : `Its commit does not apply to ${into} as it is.`}
          </span>
        ) : p.kind === 'none' ? (
          <span className="text-dim">It targets {pr.base}, which only changes by promoting.</span>
        ) : null}
      </span>
      {pr.lastAttempt && (
        <span className="text-sm text-coral">
          Last try: {pr.lastAttempt.why}
          {data.storyOk ? ' An agent can make the update instead.' : ''}
        </span>
      )}
      <div className="flex flex-wrap items-center gap-1.5">
        {pr.busy && (
          <Pill tone="cyan">
            <Dot tone="cyan" pulse /> Being brought to {into}
          </Pill>
        )}
        {!pr.busy && p.kind === 'close' && (
          <ConfirmButton tone="mint" shape="left" disabled={busy} confirm="Press again to close it" onConfirm={() => act({ action: 'close', number: pr.number, why: p.why })}>
            Close
          </ConfirmButton>
        )}
        {!pr.busy && p.kind === 'bring' && (
          <Button tone="cyan" shape="left" disabled={busy} onClick={() => act({ action: 'bring', number: pr.number })}>
            Bring to {into}
          </Button>
        )}
        {!pr.busy && p.kind === 'merge' && (
          <ConfirmButton tone="violet" shape="left" disabled={busy} confirm="Press again to merge" onConfirm={() => act({ action: 'merge', number: pr.number })}>
            Merge into {pr.base}
          </ConfirmButton>
        )}
        {!pr.busy && pr.lastAttempt && data.storyOk && (
          <Button disabled={busy} onClick={() => act({ action: 'story', number: pr.number })}>
            Make it a story
          </Button>
        )}
        {!pr.busy && p.kind !== 'close' && (
          <ConfirmButton disabled={busy} confirm="Press again: Dependabot will skip this version" onConfirm={() => act({ action: 'close', number: pr.number, why: 'Not wanted.' })}>
            Close
          </ConfirmButton>
        )}
      </div>
    </li>
  )
}

/**
 * Dependabot's open pull requests and what each needs. With release.promoteFrom set,
 * one aimed at production is brought to that branch instead of merged there.
 */
export default function Dependabot({ repo, fail, toast }) {
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  // Read again when one opens or closes, or a job bringing them over starts or ends.
  const prsKey = repo.prs.filter((p) => p.author === 'app/dependabot').map((p) => p.number).join(',')
  const jobs = (repo.release?.jobs || []).filter((j) => j.kind === 'deps')
  const jobsKey = jobs.map((j) => `${j.id}:${live(j.status)}`).join(',')
  const running = jobs.find((j) => live(j.status))

  const load = (on = () => true) => {
    setLoading(true)
    return get('dependabot', { repo: repo.name })
      .then((d) => on() && setData(d))
      .catch((error) => on() && fail(error))
      .finally(() => on() && setLoading(false))
  }
  useEffect(() => {
    let on = true
    load(() => on)
    return () => {
      on = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- read again for another repo, or when the pull requests or jobs change
  }, [repo.name, prsKey, jobsKey])

  const act = async (body) => {
    setBusy(true)
    try {
      if (body.action === 'merge') {
        await post('merge', { repo: repo.name, number: body.number })
        toast({ tone: 'mint', title: 'Merged', text: `#${body.number} is merged.` })
      } else {
        const done = await post('dependabot', { repo: repo.name, ...body })
        if (body.action === 'bring') toast({ tone: 'cyan', title: `Bringing to ${data.into}`, text: 'Its progress and log are in the Release panel below.' })
        if (body.action === 'close') toast({ tone: 'mint', title: 'Closed', text: body.numbers ? `${body.numbers.length} pull requests closed.` : `#${body.number} is closed.` })
        if (body.action === 'story') toast({ tone: 'violet', title: 'Story made', text: done.url })
      }
      await load()
    } catch (error) {
      fail(error)
    }
    setBusy(false)
  }

  if (!data && !loading) return null
  if (data && data.pulls.length === 0 && !running) return null
  const rows = data?.pulls || []
  const bringable = rows.filter((pr) => !pr.busy && !pr.error && plan(pr, data).kind === 'bring')
  const closable = rows.filter((pr) => !pr.busy && plan(pr, data).kind === 'close')
  const lastJob = jobs[0]

  return (
    <Panel title="Dependabot" aside={data ? `${rows.length} open${rows.some((r) => r.security) ? ` · ${rows.filter((r) => r.security).length} security` : ''}` : 'reading…'}>
      <div className="flex flex-wrap items-center gap-3">
        <span className="flex-1 basis-72 text-sm text-dim">
          {data?.into
            ? `Updates belong on ${data.into}: ${data.production} only changes by promoting it. Nothing here runs by itself.`
            : 'Nothing here runs by itself.'}
        </span>
        {bringable.length > 1 && (
          <Button tone="cyan" disabled={busy || Boolean(running)} onClick={() => act({ action: 'bring', numbers: bringable.map((p) => p.number) })}>
            Bring all {bringable.length} to {data.into}
          </Button>
        )}
        {closable.length > 1 && (
          <ConfirmButton tone="mint" disabled={busy} confirm={`Press again to close ${closable.length}`} onConfirm={() => act({ action: 'close', numbers: closable.map((p) => p.number), why: `${data.into} already has these.` })}>
            Close the {closable.length} done
          </ConfirmButton>
        )}
        <Button disabled={loading} onClick={() => load()}>
          {loading ? 'Reading…' : 'Refresh'}
        </Button>
      </div>
      {running && (
        <p className="m-0 flex items-center gap-2 text-sm text-cyan">
          <Dot tone="cyan" pulse /> Bringing {running.prs.map((n) => `#${n}`).join(', ')} to {running.branch}: {running.stage || 'starting'}. The log is in the Release panel.
        </p>
      )}
      {!running && lastJob && (
        <p className={`m-0 text-sm ${lastJob.status === 'passed' ? 'text-dim' : 'text-coral'}`}>
          Last time: {lastJob.summary}
          {lastJob.url && (
            <>
              {' '}
              <a className="text-cyan" href={lastJob.url} target="_blank" rel="noreferrer">
                open #{lastJob.pr}
              </a>
            </>
          )}
        </p>
      )}
      {!data && <Empty>Reading Dependabot&apos;s pull requests…</Empty>}
      {rows.length > 0 && (
        <ul className="m-0 flex list-none flex-col gap-2.5 p-0">
          {rows.map((pr) => (
            <Row key={pr.number} pr={pr} data={data} act={act} busy={busy || Boolean(running)} />
          ))}
        </ul>
      )}
      {rows.some((r) => r.security) && data?.into && (
        <p className="m-0 text-xs text-dim">
          A security alert closes when {data.production} has the fixed version, so once it is on {data.into}, promote {data.into} to clear it.
        </p>
      )}
    </Panel>
  )
}
