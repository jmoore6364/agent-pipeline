// The crew: agents that look after the repos. Roster, editor, board and the actions waiting for you.
import { useEffect, useState } from 'react'
import { post } from '../api.js'
import PlanGauge from '../PlanGauge.jsx'
import Voices from './Voices.jsx'
import { Button, ConfirmButton, Empty, Field, Panel, Pill, inputClass, usd } from '../ui.jsx'

const LEVEL_NAME = { never: 'Never', ask: 'Ask me', allowed: 'Allowed' }
const LEVEL_TONE = { never: 'text-dim', ask: 'text-amber', allowed: 'text-mint' }
const TRUST_NAME = { watch: 'Watch', suggest: 'Suggest', act: 'Act, then tell', own: 'Own it' }
const KIND_TONE = { finding: 'mint', blocker: 'coral', question: 'violet', 'hand-off': 'amber', brief: 'cyan', answer: 'plain' }
const MODEL_NAME = { 'claude-haiku-5-5': 'Haiku 5.5', 'claude-sonnet-5-5': 'Sonnet 5.5', 'claude-opus-5-5': 'Opus 5.5', 'claude-fable-5-2': 'Fable 5.2' }
const when = (iso) => (iso ? new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '')

/** Actions crew agents asked for that wait for you. Also shown on Approvals. */
export function CrewPending({ crew, fail, toast }) {
  const decide = (id, approve) =>
    post('crew', { action: 'decide', id, approve })
      .then(() => toast({ tone: approve ? 'mint' : 'amber', title: approve ? 'Done' : 'Declined', text: approve ? 'The crew action was carried out.' : 'The agent will see it was declined.' }))
      .catch(fail)
  if (!crew?.pending?.length) return null
  return (
    <Panel title="Crew asks" aside={`${crew.pending.length} waiting`}>
      <ul className="m-0 flex list-none flex-col gap-3 p-0">
        {crew.pending.map((p) => (
          <li key={p.id} className="flex flex-col gap-2 rounded-md border border-amber/60 bg-raised p-4">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <Pill tone="amber">{p.action.agentName}</Pill>
              <span className="font-mono text-xs text-dim">{when(p.at)}</span>
            </div>
            <p className="m-0 text-[15px]">{p.text}</p>
            {p.action.why && <p className="m-0 text-sm text-dim">Why: {p.action.why}</p>}
            {p.action.change && <pre className="m-0 overflow-x-auto rounded border border-line bg-ink p-3 font-mono text-xs whitespace-pre-wrap">{p.action.change}</pre>}
            {p.action.body && p.action.type === 'comment' && <p className="m-0 border-l-2 border-line pl-3 text-sm text-dim">{p.action.body}</p>}
            <div className="flex flex-wrap gap-1">
              <Button tone="mint" shape="left" onClick={() => decide(p.id, true)}>
                {p.action.type === 'config' ? 'Accept' : 'Approve'}
              </Button>
              <Button shape="right" onClick={() => decide(p.id, false)}>
                Decline
              </Button>
            </div>
          </li>
        ))}
      </ul>
    </Panel>
  )
}

function Board({ crew, fail, toast }) {
  const [to, setTo] = useState('crew-lead')
  const [says, setSays] = useState('')
  const [replyTo, setReplyTo] = useState(null)
  const open = crew.board.filter((n) => n.status === 'open')
  const send = async (e) => {
    e.preventDefault()
    try {
      await post('crew', { action: 'note', to: replyTo ? replyTo.from : to, says, re: replyTo?.id })
      setSays('')
      setReplyTo(null)
      toast({ tone: 'mint', title: 'Note posted', text: 'The agent reads it the next time it wakes.' })
    } catch (error) {
      fail(error)
    }
  }
  const name = (id) => (id === 'you' ? 'You' : crew.agents.find((a) => a.id === id)?.name || id)
  return (
    <Panel title="Crew board" aside={`${open.length} open · agents pass work along here`}>
      {open.length === 0 ? (
        <Empty>No open notes. Agents post findings, blockers, questions and hand-offs here.</Empty>
      ) : (
        <ul className="m-0 flex list-none flex-col p-0">
          {open
            .slice()
            .reverse()
            .map((n) => (
              <li key={n.id} className="grid grid-cols-[minmax(0,10rem)_minmax(0,1fr)] gap-x-4 gap-y-1 border-t border-line py-3 max-sm:grid-cols-1">
                <div className="text-sm">
                  <b>{name(n.from)}</b>
                  <span className="block text-xs text-dim">
                    to {name(n.to)} · {when(n.at)}
                  </span>
                </div>
                <div className="flex flex-col gap-1.5">
                  <p className="m-0 text-[15px]">
                    <Pill tone={KIND_TONE[n.kind]}>{n.kind}</Pill> {n.repo && <span className="font-mono text-xs text-dim">{n.repo} · </span>}
                    <span className="whitespace-pre-wrap">{n.says}</span>
                  </p>
                  {n.evidence?.length > 0 && <p className="m-0 font-mono text-xs text-dim">{n.evidence.join(' · ')}</p>}
                  <div className="flex gap-2">
                    {n.from !== 'you' && (
                      <button type="button" className="min-h-9 text-sm text-cyan underline-offset-2 hover:underline" onClick={() => setReplyTo(n)}>
                        Reply
                      </button>
                    )}
                    <button type="button" className="min-h-9 text-sm text-dim underline-offset-2 hover:underline" onClick={() => post('crew', { action: 'close', id: n.id }).catch(fail)}>
                      Close
                    </button>
                  </div>
                </div>
              </li>
            ))}
        </ul>
      )}
      <form onSubmit={send} className="flex flex-col gap-2 border-t border-line pt-4">
        {replyTo ? (
          <p className="m-0 text-sm">
            Replying to {name(replyTo.from)}: <span className="text-dim">{replyTo.says.slice(0, 120)}</span>{' '}
            <button type="button" className="text-cyan" onClick={() => setReplyTo(null)}>
              cancel
            </button>
          </p>
        ) : (
          <label className="flex flex-wrap items-center gap-2 text-sm" htmlFor="crew-note-to">
            Note for
            <select id="crew-note-to" className={inputClass} value={to} onChange={(e) => setTo(e.target.value)}>
              {crew.agents.filter((a) => !a.broken).map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <textarea id="crew-note" className={`${inputClass} min-h-20 py-2 font-sans text-[15px]`} value={says} onChange={(e) => setSays(e.target.value)} placeholder="Ask a question, or hand an agent something to look at" />
        <Button tone="cyan" type="submit" className="self-start" disabled={!says.trim()}>
          Post note
        </Button>
      </form>
    </Panel>
  )
}

function blankFrom(crew, key) {
  const t = crew.templates[key]
  return { ...structuredClone(t), id: '', trust: 'watch', enabled: false, isNew: true, name: key === 'blank' ? '' : `${t.name}${crew.agents.some((a) => a.name === t.name) ? ' 2' : ''}` }
}

function Editor({ crew, state, agent, onSaved, onDeleted, fail, toast }) {
  const [form, setForm] = useState(agent)
  const [busy, setBusy] = useState(false)
  useEffect(() => setForm(agent), [agent])
  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }))
  const toggle = (k, v) => set(k, form[k].includes(v) ? form[k].filter((x) => x !== v) : [...form[k], v])
  const repoNames = state.repos.map((r) => r.name)
  const save = async () => {
    setBusy(true)
    try {
      const saved = await post('crew', { action: 'save', isNew: Boolean(form.isNew), agent: form })
      toast({ tone: 'mint', title: 'Agent saved', text: form.isNew ? `${saved.name} starts at Watch: it only posts notes until you raise its trust.` : `${saved.name} is updated.` })
      onSaved(saved.id)
    } catch (error) {
      fail(error)
    }
    setBusy(false)
  }
  const run = async (dryRun) => {
    try {
      await post('crew', { action: 'run', id: form.id, dryRun })
      toast({ tone: 'cyan', title: dryRun ? 'Dry run started' : 'Running', text: `${form.name} is looking at its repos. Its result appears on its card.` })
    } catch (error) {
      fail(error)
    }
  }
  const allRepos = form.repos.includes('*')
  return (
    <Panel title={form.isNew ? 'New agent' : form.name} aside={form.isNew ? 'starts at Watch' : form.file}>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(240px,1fr))] gap-4">
        <Field label="Name">
          <input id="crew-name" className={`${inputClass} font-sans text-base`} value={form.name} onChange={(e) => set('name', e.target.value)} disabled={!form.isNew} />
        </Field>
        <Field label="Model">
          <select id="crew-model" className={inputClass} value={form.model} onChange={(e) => set('model', e.target.value)}>
            {crew.models.map((m) => (
              <option key={m} value={m}>
                {MODEL_NAME[m] || m}
              </option>
            ))}
          </select>
        </Field>
        <Field label={`Share of plan usage: ${form.share}%`} hint="A ceiling per 5-hour window, not a reservation.">
          <input id="crew-share" type="range" min="1" max="30" value={form.share} onChange={(e) => set('share', Number(e.target.value))} className="min-h-11 accent-[#ffb454]" />
        </Field>
      </div>
      <Field label="Responsibility" hint="What it looks after and what it should do about it. This is the agent's instructions.">
        <textarea id="crew-body" className={`${inputClass} min-h-44 py-2 font-sans text-[15px] leading-relaxed`} value={form.body} onChange={(e) => set('body', e.target.value)} />
      </Field>
      <fieldset className="m-0 border-0 p-0">
        <legend className="label mb-2">Wakes up when</legend>
        <div className="flex flex-wrap gap-2">
          {Object.entries(crew.triggers).map(([k, label]) => (
            <label key={k} htmlFor={`crew-t-${k}`} className={`flex min-h-10 cursor-pointer items-center gap-2 rounded-full border px-3 text-sm ${form.wakesOn.includes(k) ? 'border-amber' : 'border-edge'}`}>
              <input id={`crew-t-${k}`} type="checkbox" className="h-4 w-4 accent-[#ffb454]" checked={form.wakesOn.includes(k)} onChange={() => toggle('wakesOn', k)} />
              {label}
            </label>
          ))}
        </div>
      </fieldset>
      <fieldset className="m-0 border-0 p-0">
        <legend className="label mb-2">Looks after</legend>
        <div className="flex flex-wrap gap-2">
          <label htmlFor="crew-r-all" className={`flex min-h-10 cursor-pointer items-center gap-2 rounded-full border px-3 text-sm ${allRepos ? 'border-amber' : 'border-edge'}`}>
            <input id="crew-r-all" type="checkbox" className="h-4 w-4 accent-[#ffb454]" checked={allRepos} onChange={() => set('repos', allRepos ? [] : ['*'])} />
            All repos
          </label>
          {!allRepos &&
            repoNames.map((r) => (
              <label key={r} htmlFor={`crew-r-${r}`} className={`flex min-h-10 cursor-pointer items-center gap-2 rounded-full border px-3 text-sm ${form.repos.includes(r) ? 'border-amber' : 'border-edge'}`}>
                <input id={`crew-r-${r}`} type="checkbox" className="h-4 w-4 accent-[#ffb454]" checked={form.repos.includes(r)} onChange={() => toggle('repos', r)} />
                {r.split('/').pop()}
              </label>
            ))}
        </div>
      </fieldset>
      <fieldset className="m-0 border-0 p-0">
        <legend className="label mb-2">May</legend>
        <table className="w-full max-w-xl border-collapse text-[15px]">
          <tbody>
            <tr className="border-b border-line">
              <td className="py-2">Read repos, runs and logs; post notes</td>
              <td className="w-40 py-2 text-mint">Always</td>
            </tr>
            {Object.entries(crew.actions).map(([k, label]) => (
              <tr key={k} className="border-b border-line">
                <td className="py-1.5">
                  {k === 'merge' ? label : <label htmlFor={`crew-p-${k}`}>{label}</label>}
                </td>
                <td className="w-40 py-1.5">
                  {k === 'merge' ? (
                    // Not a choice: merging stays yours, for every agent.
                    <span id={`crew-p-${k}`} className="flex min-h-11 items-center px-3 text-sm text-dim">
                      Never · only you merge
                    </span>
                  ) : (
                    <select
                      id={`crew-p-${k}`}
                      className={`${inputClass} w-full ${LEVEL_TONE[form.perms[k]]}`}
                      value={form.perms[k]}
                      onChange={(e) => set('perms', { ...form.perms, [k]: e.target.value })}
                    >
                      {['never', 'ask', 'allowed'].map((v) => (
                        <option key={v} value={v}>
                          {LEVEL_NAME[v]}
                        </option>
                      ))}
                    </select>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="mt-2 mb-0 text-xs text-dim">Settings changes always wait for you, even when Allowed. Merging is never an agent's choice: only you merge, except a base-branch fix at Own trust, once its checks pass.</p>
      </fieldset>
      {!form.isNew && (
        <div className="grid grid-cols-[repeat(auto-fit,minmax(240px,1fr))] gap-4">
          <Field label="Trust" hint={crew.trust[form.trust]}>
            <select id="crew-trust" className={inputClass} value={form.trust} onChange={(e) => set('trust', e.target.value)}>
              {Object.keys(TRUST_NAME).map((t) => (
                <option key={t} value={t}>
                  {TRUST_NAME[t]}
                </option>
              ))}
            </select>
          </Field>
          <label htmlFor="crew-enabled" className="flex min-h-11 items-center gap-3 self-end text-[15px]">
            <input id="crew-enabled" type="checkbox" className="h-5 w-5 accent-[#ffb454]" checked={form.enabled} onChange={(e) => set('enabled', e.target.checked)} />
            Wakes by itself on its triggers
          </label>
          <Field label="On Discord" hint={form.discord === 'direct' ? 'Its notes for you are sent at once, in its own name.' : form.discord === 'off' ? 'Its notes stay on the board.' : 'Its notes for you follow the event settings in Limits.'}>
            <select id="crew-discord" className={inputClass} value={form.discord || 'via-messenger'} onChange={(e) => set('discord', e.target.value)}>
              <option value="via-messenger">Via the messenger</option>
              <option value="direct">Messages you directly</option>
              <option value="off">Off</option>
            </select>
          </Field>
        </div>
      )}
      <div className="flex flex-wrap gap-1">
        <Button tone="amber" shape="left" disabled={busy} onClick={save}>
          {busy ? 'Saving…' : 'Save agent'}
        </Button>
        {!form.isNew && (
          <>
            <Button shape="mid" onClick={() => run(true)} disabled={crew.running}>
              Dry run
            </Button>
            <Button shape="mid" onClick={() => run(false)} disabled={crew.running}>
              Run now
            </Button>
            <ConfirmButton shape="right" confirm="Press again to delete" onConfirm={() => post('crew', { action: 'delete', id: form.id }).then(onDeleted).catch(fail)}>
              Delete
            </ConfirmButton>
          </>
        )}
      </div>
    </Panel>
  )
}

function LastRun({ a }) {
  const l = a.last
  if (!l) return <span className="text-xs text-dim">Not run yet</span>
  if (l.error) return <span className="text-xs text-coral">{l.error}</span>
  return (
    <span className="text-xs text-dim">
      {l.dryRun ? 'Dry run ' : ''}
      {when(l.at)} · {usd(l.costUsd)} · {l.summary.slice(0, 110)}
    </span>
  )
}

export default function Crew({ state, fail, toast }) {
  const crew = state.crew
  const [sel, setSel] = useState(null)
  const [draft, setDraft] = useState(null)
  if (!crew) return <Empty>The server has no crew yet. Restart the UI.</Empty>
  const agents = crew.agents
  const chosen = draft || agents.find((a) => a.id === sel) || null
  const r = (a) => a.record || {}
  const toggleCrew = () => post('crew', { action: 'switch', on: !crew.enabled }).catch(fail)
  const selected = agents.find((a) => a.id === sel)
  return (
    <div className="flex flex-col gap-5">
      <Panel title="Crew" aside="agents that look after the repos, not the stories">
        <PlanGauge state={state} fail={fail} toast={toast} compact />
        <div className="flex flex-wrap items-center gap-3 border-t border-line pt-4">
          <Button tone={crew.enabled ? 'amber' : 'ghost'} onClick={toggleCrew}>
            {crew.enabled ? 'Crew is on' : 'Crew is off'}
          </Button>
          <span className="text-sm text-dim">
            {crew.enabled
              ? `Agents switched on wake by themselves, one at a time, until plan usage reaches ${state.settings.crewPauseAt}%.`
              : 'No agent wakes by itself. Run now and dry runs still work.'}
            {crew.running ? ` ${crew.running.id} is running now (${crew.running.reason}).` : ''}
          </span>
        </div>
      </Panel>

      <CrewPending crew={crew} fail={fail} toast={toast} />

      <div className="grid grid-cols-[repeat(auto-fill,minmax(250px,1fr))] gap-3">
        {agents.map((a) => (
          <button
            type="button"
            key={a.id}
            aria-pressed={sel === a.id && !draft}
            onClick={() => {
              setDraft(null)
              setSel(a.id)
            }}
            className={`flex flex-col gap-2 rounded-md border bg-panel p-4 text-left ${sel === a.id && !draft ? 'border-amber' : 'border-line hover:border-edge'}`}
          >
            <span className="flex items-center justify-between gap-2">
              <b className="text-[17px]">{a.name}</b>
              {a.broken ? <Pill tone="coral">broken</Pill> : crew.running?.id === a.id ? <Pill tone="cyan">running</Pill> : <Pill tone={a.enabled ? 'mint' : 'plain'}>{a.enabled ? 'on' : 'off'}</Pill>}
            </span>
            {a.broken ? (
              <span className="text-xs text-coral">{a.broken}</span>
            ) : (
              <>
                <span className="text-sm text-dim">
                  {TRUST_NAME[a.trust]} · {MODEL_NAME[a.model] || a.model} · {a.share}%
                </span>
                <span className="font-mono text-xs text-dim">
                  {r(a).notes || 0} notes · {r(a).accepted || 0}/{(r(a).accepted || 0) + (r(a).declined || 0)} accepted · {r(a).done || 0} done
                </span>
                <LastRun a={a} />
              </>
            )}
          </button>
        ))}
        <div className="flex flex-col justify-center gap-2 rounded-md border border-dashed border-edge p-4">
          <label htmlFor="crew-new" className="label">
            New agent from
          </label>
          <select
            id="crew-new"
            className={inputClass}
            value=""
            onChange={(e) => {
              if (!e.target.value) return
              setSel(null)
              setDraft(blankFrom(crew, e.target.value))
            }}
          >
            <option value="">Pick a template…</option>
            {Object.entries(crew.templates).map(([k, t]) => (
              <option key={k} value={k}>
                {t.name || 'Blank agent'}
              </option>
            ))}
          </select>
        </div>
      </div>

      {chosen && !chosen.broken && (
        <Editor
          key={chosen.id || 'new'}
          crew={crew}
          state={state}
          agent={chosen}
          fail={fail}
          toast={toast}
          onSaved={(id) => {
            setDraft(null)
            setSel(id)
          }}
          onDeleted={() => {
            setSel(null)
            toast({ tone: 'amber', title: 'Agent deleted', text: 'Its file is gone; its notes stay on the board until they expire.' })
          }}
        />
      )}

      {selected?.last?.results?.length > 0 && !draft && (
        <Panel title={`${selected.name}: last run`} aside={`${when(selected.last.at)} · ${selected.last.reason}`}>
          <p className="m-0 text-[15px]">{selected.last.summary}</p>
          <ul className="m-0 flex list-none flex-col gap-1 p-0 text-sm">
            {selected.last.results.map((x, i) => (
              <li key={i}>
                <span className={`font-mono text-xs ${/^(done|posted|would do)$/.test(x.outcome) ? 'text-mint' : /refused|failed/.test(x.outcome) ? 'text-coral' : 'text-amber'}`}>{x.outcome}</span> {x.text}
              </li>
            ))}
          </ul>
        </Panel>
      )}

      <Board crew={crew} fail={fail} toast={toast} />
      <Voices state={state} fail={fail} />
    </div>
  )
}
