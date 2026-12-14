import { AnimatePresence, motion } from 'motion/react'
import { useEffect, useId, useState } from 'react'
import { post } from '../api.js'
import { minutesSince, modelName } from '../lib.js'
import { Button, ConfirmButton, Dot, Empty, Field, ModelSelect, Panel, Pill, inputClass, usd } from '../ui.jsx'

const when = (iso) => {
  if (!iso) return ''
  const minutes = minutesSince(iso)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)} h ago`
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

const TRIGGER_NAMES = {
  manual: 'You ran it',
  try: 'Tried in the builder',
  schedule: 'On its schedule',
  label: 'By its label',
  'after-checks': 'After a story’s checks',
  'pr-opened': 'Pull request opened',
  'pr-merged': 'Pull request merged',
  'story-blocked': 'Story blocked'
}

const STATUS_TONE = { running: 'cyan', done: 'mint', failed: 'coral', stopped: 'amber' }

/** The skill's triggers, in a few words. */
function triggerSummary(s, stages) {
  const parts = []
  if (!s.enabled) return 'Turned off: runs only when you press Run'
  if (s.everyHours) parts.push(`every ${s.everyHours} h`)
  if (s.label) parts.push('by label')
  for (const e of s.events) {
    if (e === 'after-checks') parts.push(s.gate === 'block' ? 'gate on every story' : s.gate === 'advisory' ? 'advisory gate' : 'after checks')
    else parts.push(e.replace('-', ' '))
  }
  if (s.addOn.length) parts.push(`in ${s.addOn.join(', ')}`)
  if (s.paths.length) parts.push(`for ${s.paths.slice(0, 2).join(', ')}${s.paths.length > 2 ? '…' : ''}`)
  return parts.length ? parts.join(' · ') : 'Runs when you press Run'
}

const scopeName = (skill) => (skill.scope === 'shared' ? 'Shared' : skill.scope.split('/')[1] || skill.scope)

// ---------------------------------------------------------------- settings form

function Check({ checked, onChange, children }) {
  return (
    <label className="flex min-h-9 items-center gap-2.5 text-sm">
      <input type="checkbox" className="h-4 w-4 accent-[#ffb454]" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      {children}
    </label>
  )
}

/** How the pipeline uses a skill: what it may do, when it runs, where its results go. */
export function SkillSettings({ value, onChange, skills, state, name, shared }) {
  const set = (key, v) => onChange({ ...value, [key]: v })
  const toggle = (key, item, on) => set(key, on ? [...new Set([...value[key], item])] : value[key].filter((x) => x !== item))
  const lines = (key) => value[key].join('\n')
  const fromLines = (key, text) => set(key, text.split('\n').map((l) => l.trim()).filter(Boolean))
  const gateOn = value.events.includes('after-checks')
  const modelId = useId()

  return (
    <div className="flex flex-col gap-5">
      <div className="grid grid-cols-[repeat(auto-fit,minmax(220px,1fr))] gap-4">
        <Field label="What it may do" hint={value.mode === 'edit' ? 'Its change goes through your checks and the review agent, then becomes a pull request.' : 'It reads the code and reports.'}>
          <select className={inputClass} value={value.mode} onChange={(e) => onChange({ ...value, mode: e.target.value, gate: e.target.value === 'edit' ? 'off' : value.gate })}>
            <option value="read">Read only</option>
            <option value="edit">Change code</option>
          </select>
        </Field>
        <Field label="Cap per run ($)" hint="A run that reaches it stops.">
          <input className={inputClass} type="number" min="0" step="any" value={value.capUsd} onChange={(e) => set('capUsd', e.target.value)} />
        </Field>
        <Field label="Model">
          <ModelSelect id={modelId} value={value.model} onChange={(v) => set('model', v)} inherit={`The pipeline's (${modelName(state.settings.model)})`} />
        </Field>
        <Field label="Commands it may run" hint="One per line, like npm test*. Everything else is denied.">
          <textarea className={`${inputClass} min-h-20 py-2`} value={lines('commands')} onChange={(e) => fromLines('commands', e.target.value)} />
        </Field>
        <Field label="Tools it needs" hint="One per line, with an exact version, like npm:eslint@9.17.0. Only for repos that run in a box.">
          <textarea className={`${inputClass} min-h-20 py-2`} value={lines('tools')} onChange={(e) => fromLines('tools', e.target.value)} />
        </Field>
      </div>

      <fieldset className="m-0 flex flex-col gap-3 rounded-md border border-line p-4">
        <legend className="label px-1">When it runs</legend>
        <p className="m-0 text-xs text-dim">You can always run it yourself. Scheduled and label runs need the runner to be going.</p>
        <Check checked={value.enabled} onChange={(v) => set('enabled', v)}>
          Triggers on
        </Check>
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <span>Every</span>
          <input className={`${inputClass} w-24`} type="number" min="0" step="any" value={value.everyHours} onChange={(e) => set('everyHours', e.target.value)} aria-label="Hours between scheduled runs" />
          <span>hours (0: no schedule)</span>
        </div>
        <Check checked={value.label} onChange={(v) => set('label', v)}>
          When the <code className="font-mono text-cyan">skill:{name || 'name'}</code> label is put on one of your issues or pull requests
        </Check>
        {Object.entries(state.skills.events).map(([event, text]) => (
          <Check key={event} checked={value.events.includes(event)} onChange={(on) => onChange({ ...value, events: on ? [...value.events, event] : value.events.filter((e) => e !== event), gate: !on && event === 'after-checks' ? 'off' : value.gate })}>
            {text}
          </Check>
        ))}
        {gateOn && (
          <div className="ml-7 flex flex-col gap-2">
            <Field
              label="As a gate"
              hint={
                value.gate === 'block'
                  ? 'A fail sends the story back to its implementer, like a failed check. It counts as a fix round.'
                  : value.gate === 'advisory'
                    ? 'It says what it would have blocked, and blocks nothing. A good way to try a gate out.'
                    : 'It reports on each story and blocks nothing.'
              }
            >
              <select className={inputClass} value={value.gate} disabled={value.mode === 'edit'} onChange={(e) => set('gate', e.target.value)}>
                <option value="off">Report only</option>
                <option value="advisory">Advisory: say what it would block</option>
                <option value="block">Block: a fail sends the story back</option>
              </select>
            </Field>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-x-5">
          <span className="text-sm">Add its instructions to</span>
          {state.skills.stages.map((stage) => (
            <Check key={stage} checked={value.addOn.includes(stage)} onChange={(on) => toggle('addOn', stage, on)}>
              {stage}
            </Check>
          ))}
        </div>
        <Field label="Only for stories that touch" hint="Globs, one per line, like app/api/**. Empty: every story.">
          <textarea className={`${inputClass} min-h-16 py-2`} value={lines('paths')} onChange={(e) => fromLines('paths', e.target.value)} />
        </Field>
      </fieldset>

      <fieldset className="m-0 flex flex-col gap-2 rounded-md border border-line p-4">
        <legend className="label px-1">Where its results go</legend>
        <p className="m-0 text-xs text-dim">Its report is always kept under Runs, with a notification.</p>
        <Check checked={value.outputs.includes('proposals')} onChange={(on) => toggle('outputs', 'proposals', on)}>
          Proposals: work it finds becomes proposals for you to approve
        </Check>
        <Check checked={value.outputs.includes('lessons')} onChange={(on) => toggle('outputs', 'lessons', on)}>
          Memory: what it learns about the repo is given to later agents
        </Check>
        <Check checked={value.outputs.includes('comment')} onChange={(on) => toggle('outputs', 'comment', on)}>
          A comment on the issue or pull request it ran on
        </Check>
      </fieldset>

      {shared && (
        <fieldset className="m-0 flex flex-col gap-2 rounded-md border border-line p-4">
          <legend className="label px-1">Repos it is used on</legend>
          <p className="m-0 text-xs text-dim">None ticked: every repo.</p>
          {state.repos.map((r) => (
            <Check key={r.name} checked={value.repos.includes(r.name)} onChange={(on) => toggle('repos', r.name, on)}>
              <span className="font-mono text-xs">{r.name}</span>
            </Check>
          ))}
        </fieldset>
      )}
    </div>
  )
}

// ---------------------------------------------------------------- running one

function RunForm({ onRun, busy, label = 'Run it' }) {
  const [text, setText] = useState('')
  const [target, setTarget] = useState('')
  const run = () => {
    const m = target.trim().match(/^(pr\s*)?#?(\d+)$/i)
    const input = { text: text.trim() }
    if (m) input[m[1] ? 'pr' : 'issue'] = Number(m[2])
    onRun(input)
  }
  return (
    <div className="flex flex-col gap-3">
      <div className="grid grid-cols-[repeat(auto-fit,minmax(200px,1fr))] gap-3">
        <Field label="On an issue or pull request" hint="#12 for an issue, PR 12 for a pull request. Empty: the whole repo.">
          <input className={inputClass} value={target} onChange={(e) => setTarget(e.target.value)} placeholder="#12 or PR 12" />
        </Field>
        <Field label="Anything to tell it">
          <input className={inputClass} value={text} onChange={(e) => setText(e.target.value)} placeholder="optional" />
        </Field>
      </div>
      <Button tone="violet" shape="left" className="self-start" disabled={busy || (target && !/^(pr\s*)?#?\d+$/i.test(target.trim()))} onClick={run}>
        {busy ? 'Starting…' : label}
      </Button>
    </div>
  )
}

function Findings({ output }) {
  if (!output) return null
  const tone = { high: 'coral', medium: 'amber', low: 'cyan' }
  return (
    <div className="flex flex-col gap-2">
      <p className="m-0 text-sm whitespace-pre-wrap">{output.summary}</p>
      {output.findings?.length > 0 && (
        <ul className="m-0 flex list-none flex-col gap-2 p-0">
          {output.findings.map((f, i) => (
            <li key={i} className="flex flex-col gap-1 rounded border border-line bg-ink p-3 text-sm">
              <span className="flex flex-wrap items-center gap-2">
                <Pill tone={tone[f.severity] || 'plain'}>{f.severity}</Pill>
                <strong>{f.title}</strong>
              </span>
              <span className="whitespace-pre-wrap text-dim">{f.detail}</span>
              {f.files?.length > 0 && <span className="font-mono text-xs break-all text-dim">{f.files.join(' · ')}</span>}
            </li>
          ))}
        </ul>
      )}
      {output.comment && (
        <details className="text-sm">
          <summary className="cursor-pointer text-cyan">The comment it wrote</summary>
          <p className="m-0 mt-2 whitespace-pre-wrap text-dim">{output.comment}</p>
        </details>
      )}
    </div>
  )
}

function RunRow({ run, repo, fail }) {
  const [open, setOpen] = useState(run.status === 'running')
  const target = run.input?.issue ? `#${run.input.issue}` : run.input?.pr ? `PR #${run.input.pr}` : ''
  const verdict = run.output?.verdict
  return (
    <motion.li layout className="flex flex-col gap-2 rounded-md border border-line bg-raised p-3.5">
      <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} className="flex min-h-9 flex-wrap items-center gap-x-3 gap-y-1 bg-transparent p-0 text-left text-text">
        <Dot tone={STATUS_TONE[run.status] || 'off'} pulse={run.status === 'running'} />
        <span className="font-semibold">{run.name}</span>
        {target && <span className="font-mono text-xs text-cyan">{target}</span>}
        <span className="text-xs text-dim">{TRIGGER_NAMES[run.trigger] || run.trigger}</span>
        {run.status === 'running' ? (
          <span className="text-xs text-cyan">{run.stage || 'working'}…</span>
        ) : verdict === 'fail' ? (
          <Pill tone={run.gate === 'block' ? 'coral' : 'amber'}>{run.gate === 'block' ? 'Blocked the story' : 'Found problems'}</Pill>
        ) : verdict === 'pass' ? (
          <Pill tone="mint">Passed</Pill>
        ) : (
          <Pill tone={STATUS_TONE[run.status] === 'mint' ? 'plain' : STATUS_TONE[run.status] || 'plain'}>{run.status}</Pill>
        )}
        <span className="flex-1" />
        <span className="font-mono text-xs text-dim">
          {usd(run.costUsd)} · {when(run.startedAt)}
        </span>
      </button>
      {open && (
        <div className="flex flex-col gap-3 border-t border-line pt-3">
          {run.error && <p className="m-0 text-sm whitespace-pre-wrap text-coral">{run.error}</p>}
          {run.pr && (
            <a href={run.pr} target="_blank" rel="noreferrer" className="text-sm text-cyan">
              Pull request: {run.pr}
            </a>
          )}
          <Findings output={run.output} />
          {run.checks?.length > 0 && <p className="m-0 font-mono text-xs text-dim">{run.checks.join(' · ')}</p>}
          {run.input?.text && <p className="m-0 text-xs text-dim">You told it: {run.input.text}</p>}
          {run.status === 'running' && (
            <ConfirmButton tone="coral" className="self-start" confirm="Press again to stop" onConfirm={() => post('skills', { action: 'stop', repo: repo.name, run: run.id }).catch(fail)}>
              Stop it
            </ConfirmButton>
          )}
        </div>
      )}
    </motion.li>
  )
}

// ---------------------------------------------------------------- the library

function SkillCard({ skill, state, repo, fail, toast, openDraft }) {
  const [panel, setPanel] = useState('')
  const [settings, setSettings] = useState(skill.settings)
  const [busy, setBusy] = useState('')
  useEffect(() => setSettings(skill.settings), [skill.settings])
  const last = repo.skillRuns.find((r) => r.skill === skill.id)
  const usable = skill.scope === 'shared' ? !skill.settings.repos.length || skill.settings.repos.includes(repo.name) : skill.scope === repo.name

  const act = async (what, body, done) => {
    setBusy(what)
    try {
      const result = await post('skills', body)
      done?.(result)
    } catch (error) {
      fail(error)
    }
    setBusy('')
  }

  if (skill.pendingPr) {
    return (
      <article className="flex flex-col gap-2 rounded-md border border-dashed border-line p-4">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="m-0 text-[16px] font-semibold">{skill.name}</h3>
          <Pill tone="amber">Waiting for its pull request</Pill>
        </div>
        <p className="m-0 text-sm text-dim">{skill.description}</p>
        <p className="m-0 text-sm">
          <a href={skill.pendingPr} target="_blank" rel="noreferrer" className="text-cyan">
            {skill.pendingPr}
          </a>{' '}
          <span className="text-dim">Merge it and update your checkout ({skill.scope}); its settings are already saved.</span>
        </p>
      </article>
    )
  }

  return (
    <motion.article layout className="flex flex-col gap-3 rounded-md border border-line bg-raised p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="m-0 text-[16px] font-semibold">{skill.title || skill.name}</h3>
        <Pill tone={skill.scope === 'shared' ? 'violet' : 'cyan'}>{scopeName(skill)}</Pill>
        <Pill tone={skill.settings.mode === 'edit' ? 'amber' : 'plain'}>{skill.settings.mode === 'edit' ? 'Changes code' : 'Read only'}</Pill>
        {skill.settings.gate === 'block' && <Pill tone="coral">Gate</Pill>}
        <span className="flex-1" />
        {last && (
          <span className="font-mono text-xs text-dim">
            last: {last.status === 'running' ? 'running now' : `${last.output?.verdict === 'fail' ? 'found problems' : last.status}`} · {when(last.startedAt)} · {usd(last.costUsd)}
          </span>
        )}
      </div>
      <p className="m-0 text-sm leading-snug text-dim">{skill.description}</p>
      <p className="m-0 text-xs text-cyan">{triggerSummary(skill.settings)}</p>
      <div className="flex flex-wrap gap-2">
        <Button tone="violet" shape="left" disabled={!usable} title={usable ? '' : `Not used on ${repo.name}`} onClick={() => setPanel(panel === 'run' ? '' : 'run')}>
          Run
        </Button>
        <Button shape="mid" onClick={() => setPanel(panel === 'settings' ? '' : 'settings')}>
          Triggers & results
        </Button>
        <Button shape="mid" disabled={Boolean(busy)} onClick={() => act('edit', { action: 'blank', repo: repo.name, from: skill.id }, openDraft)}>
          Edit
        </Button>
        <Button shape="mid" disabled={Boolean(busy)} onClick={() => act('copy', { action: 'blank', repo: repo.name, from: skill.id, copy: true }, openDraft)}>
          Duplicate
        </Button>
        <Button
          shape={skill.scope === 'shared' ? 'mid' : 'right'}
          disabled={Boolean(busy)}
          onClick={() =>
            act('improve', { action: 'draft', repo: repo.name, improve: skill.id, request: 'Improve this skill: make it more specific to this repository, and fix anything unclear.' }, (d) => {
              toast({ tone: 'cyan', title: 'The builder is improving it', text: 'Its draft appears in the builder in a minute or two.' })
              openDraft(d)
            })
          }
        >
          {busy === 'improve' ? 'Asking…' : 'Improve with an agent'}
        </Button>
        {skill.scope === 'shared' && (
          <ConfirmButton tone="ghost" shape="right" confirm="Press again to delete" onConfirm={() => act('delete', { action: 'delete', id: skill.id }, () => toast({ tone: 'cyan', title: 'Skill deleted', text: skill.name }))}>
            Delete
          </ConfirmButton>
        )}
      </div>
      {panel === 'run' && (
        <div className="rounded-md border border-line p-4">
          <RunForm
            busy={busy === 'run'}
            onRun={(input) =>
              act('run', { action: 'run', repo: repo.name, id: skill.id, input }, () => {
                toast({ tone: 'cyan', title: `${skill.name} is running`, text: 'Its report appears under Runs, with a notification when it is done.' })
                setPanel('')
              })
            }
          />
        </div>
      )}
      {panel === 'settings' && (
        <div className="flex flex-col gap-4 rounded-md border border-line p-4">
          <SkillSettings value={settings} onChange={setSettings} state={state} name={skill.name} shared={skill.scope === 'shared'} />
          <Button
            tone="amber"
            shape="left"
            className="self-start"
            disabled={busy === 'settings'}
            onClick={() =>
              act('settings', { action: 'settings', id: skill.id, settings }, () => {
                toast({ tone: 'mint', title: 'Saved', text: `${skill.name}: ${triggerSummary({ ...skill.settings, ...settings, capUsd: Number(settings.capUsd), everyHours: Number(settings.everyHours) })}` })
                setPanel('')
              })
            }
          >
            {busy === 'settings' ? 'Saving…' : 'Save'}
          </Button>
        </div>
      )}
    </motion.article>
  )
}

// ---------------------------------------------------------------- the builder

function DraftEditor({ draft, state, repo, fail, toast, close }) {
  const [form, setForm] = useState(draft.draft)
  const [settings, setSettings] = useState(draft.settings)
  const [busy, setBusy] = useState('')
  const tries = repo.skillRuns.filter((r) => r.skill === `draft:${draft.id}`)
  const editingRepo = draft.editing && !draft.editing.startsWith('shared:') ? draft.editing.slice(0, draft.editing.lastIndexOf(':')) : ''
  const editingShared = draft.editing?.startsWith('shared:')
  const [change, setChange] = useState('')
  const revising = draft.status === 'drafting'

  const saveDraft = () => post('skills', { action: 'update-draft', id: draft.id, draft: form, settings })
  const act = async (what, fn) => {
    setBusy(what)
    try {
      await saveDraft()
      await fn()
    } catch (error) {
      fail(error)
    }
    setBusy('')
  }

  const revise = () =>
    act('revise', async () => {
      await post('skills', { action: 'revise-draft', id: draft.id, request: change })
      setChange('')
    })

  return (
    <fieldset disabled={revising} className="m-0 flex min-w-0 flex-col gap-5 border-0 p-0">
      {revising ? (
        <p className="m-0 flex items-center gap-3 rounded-md border border-violet px-4 py-3 text-sm text-violet">
          <Dot tone="cyan" pulse />
          The builder is making your change: {draft.revise}
        </p>
      ) : (
        draft.error && <p className="m-0 rounded-md border border-coral px-4 py-3 text-sm text-coral">{draft.error}</p>
      )}
      {!revising && draft.notes && <p className="m-0 rounded-md border border-cyan px-4 py-3 text-sm text-cyan">The builder says: {draft.notes}</p>}
      <form
        className="flex flex-col gap-2 rounded-md border border-violet p-4"
        onSubmit={(e) => {
          e.preventDefault()
          if (change.trim()) revise()
        }}
      >
        <Field label="Change it with a prompt" hint='The builder changes the draft as it stands, edits included, and keeps the rest. For example: "also check the frontend calls it", or "make it a gate that blocks".'>
          <textarea
            className={`${inputClass} min-h-20 py-2`}
            value={change}
            onChange={(e) => setChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && change.trim()) revise()
            }}
          />
        </Field>
        <Button type="submit" tone="violet" className="self-start" disabled={Boolean(busy) || !change.trim()}>
          {busy === 'revise' ? 'Asking…' : 'Change it'}
        </Button>
      </form>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(240px,1fr))] gap-4">
        <Field label="Name" hint="Lower case, digits and dashes. Also its label: skill:name.">
          <input className={inputClass} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '-') })} />
        </Field>
        <Field label="Description" hint="What it does and when to use it. Claude Code reads this to decide when to use it.">
          <input className={inputClass} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
        </Field>
      </div>
      <Field label="Instructions" hint="The body of SKILL.md, in Markdown: the steps, and what counts as pass and fail.">
        <textarea className={`${inputClass} min-h-[320px] py-3 leading-relaxed`} value={form.body} onChange={(e) => setForm({ ...form, body: e.target.value })} />
      </Field>
      <SkillSettings value={settings} onChange={setSettings} state={state} name={form.name} shared={!editingRepo} />

      <div className="flex flex-col gap-3 rounded-md border border-violet p-4">
        <span className="label">Try it on {repo.name}</span>
        <p className="m-0 text-xs text-dim">Runs this draft once, as it is now, without saving it. Triggers do not fire for a draft.</p>
        <RunForm busy={busy === 'try'} label="Try it" onRun={(input) => act('try', () => post('skills', { action: 'try', id: draft.id, repo: repo.name, input }))} />
        <ul className="m-0 flex list-none flex-col gap-2 p-0">
          {tries.slice(0, 3).map((r) => (
            <RunRow key={r.id} run={r} repo={repo} fail={fail} />
          ))}
        </ul>
      </div>

      <div className="flex flex-wrap gap-2">
        {!editingRepo && (
          <Button
            tone="mint"
            shape="left"
            disabled={Boolean(busy)}
            onClick={() =>
              act('shared', async () => {
                const done = await post('skills', { action: 'save', id: draft.id, where: 'shared' })
                toast({ tone: 'mint', title: editingShared ? 'Skill saved' : 'Shared skill saved', text: `${done.id}. It is in the library.` })
                close()
              })
            }
          >
            {busy === 'shared' ? 'Saving…' : editingShared ? 'Save' : 'Save as a shared skill'}
          </Button>
        )}
        {!editingShared && (
          <Button
            tone="cyan"
            shape={editingRepo ? 'left' : 'mid'}
            disabled={Boolean(busy)}
            onClick={() =>
              act('repo', async () => {
                const done = await post('skills', { action: 'save', id: draft.id, where: editingRepo || repo.name })
                toast({ tone: 'mint', title: 'Pull request opened', text: `${done.pr}. Merge it and update your checkout; its settings are saved.` })
                close()
              })
            }
          >
            {busy === 'repo' ? 'Opening a pull request…' : `Open a pull request to ${(editingRepo || repo.name).split('/')[1]}`}
          </Button>
        )}
        <Button shape="mid" disabled={Boolean(busy)} onClick={() => act('keep', async () => toast({ tone: 'cyan', title: 'Draft kept', text: 'It stays in the builder.' }))}>
          Keep as a draft
        </Button>
        <ConfirmButton tone="ghost" shape="right" confirm="Press again to discard" onConfirm={() => post('skills', { action: 'discard-draft', id: draft.id }).then(close).catch(fail)}>
          Discard
        </ConfirmButton>
      </div>
    </fieldset>
  )
}

function Builder({ state, repo, fail, toast, draftId, setDraftId }) {
  const [request, setRequest] = useState('')
  const [fromRun, setFromRun] = useState('')
  const [busy, setBusy] = useState('')
  const drafts = state.skills.drafts.filter((d) => d.repo === repo.name)
  const current = drafts.find((d) => d.id === draftId)
  const runs = repo.runs.filter((r) => r.issue)

  const start = async (what, body) => {
    setBusy(what)
    try {
      const draft = await post('skills', body)
      setDraftId(draft.id)
      setRequest('')
      setFromRun('')
    } catch (error) {
      fail(error)
    }
    setBusy('')
  }

  // A draft being changed stays open, so the change lands where the owner is looking.
  if (current && (current.status === 'ready' || (current.status === 'drafting' && current.draft))) {
    return (
      <Panel title={current.editing ? `Editing ${current.draft.name}` : 'Draft'} aside={current.request?.slice(0, 120)}>
        <Button className="self-start" onClick={() => setDraftId(null)}>
          ← All drafts
        </Button>
        <DraftEditor key={`${current.id}:${current.status}:${current.revisions?.length || 0}`} draft={current} state={state} repo={repo} fail={fail} toast={toast} close={() => setDraftId(null)} />
      </Panel>
    )
  }

  const pick = runs.find((r) => `${r.issue}/${r.stamp}` === fromRun)
  return (
    <>
      <Panel title="Build a skill" aside="an agent reads the repo and drafts it">
        <Field label="What should it do?" hint='For example: "check every new API route checks the session and the role, and has a test".'>
          <textarea className={`${inputClass} min-h-24 py-2`} value={request} onChange={(e) => setRequest(e.target.value)} />
        </Field>
        <Field label="Or learn from a past run" hint="It turns how that story was built and fixed into a skill that gets it right first time.">
          <select className={inputClass} value={fromRun} onChange={(e) => setFromRun(e.target.value)}>
            <option value="">No run</option>
            {runs.map((r) => (
              <option key={`${r.issue}/${r.stamp}`} value={`${r.issue}/${r.stamp}`}>
                #{r.issue} {r.title} · {r.outcome}
                {r.fixRounds ? ` · ${r.fixRounds} fix ${r.fixRounds === 1 ? 'round' : 'rounds'}` : ''}
              </option>
            ))}
          </select>
        </Field>
        <div className="flex flex-wrap gap-2">
          <Button
            tone="violet"
            shape="left"
            disabled={Boolean(busy) || (!request.trim() && !pick)}
            onClick={() => start('draft', { action: 'draft', repo: repo.name, request, fromRun: pick ? { issue: pick.issue, stamp: pick.stamp } : null })}
          >
            {busy === 'draft' ? 'Starting…' : 'Draft it'}
          </Button>
          <Button shape="right" disabled={Boolean(busy)} onClick={() => start('blank', { action: 'blank', repo: repo.name })}>
            Write it myself
          </Button>
        </div>
      </Panel>

      <Panel title="Drafts" aside={drafts.length ? `${drafts.length} for ${repo.name}` : ''}>
        {drafts.length === 0 && <Empty>No drafts. Ask for a skill above, or edit one in the library.</Empty>}
        <ul className="m-0 flex list-none flex-col gap-2 p-0">
          {drafts.map((d) => (
            <li key={d.id} className="flex flex-wrap items-center gap-3 rounded-md border border-line bg-raised p-3.5">
              <Dot tone={d.status === 'ready' ? 'mint' : d.status === 'failed' ? 'coral' : 'cyan'} pulse={d.status === 'drafting'} />
              <span className="min-w-0 flex-1 basis-64">
                <span className="font-semibold">{d.draft?.name || (d.fromRun ? `From #${d.fromRun.issue}` : 'New skill')}</span>
                <span className="block text-xs text-dim">{d.status === 'failed' ? d.error : d.request?.slice(0, 160)}</span>
              </span>
              <span className="font-mono text-xs text-dim">
                {d.status === 'drafting' ? 'the builder is reading the repo…' : d.costUsd ? usd(d.costUsd) : ''} {when(d.createdAt)}
              </span>
              {(d.status === 'ready' || d.draft) && (
                <Button tone="mint" onClick={() => setDraftId(d.id)}>
                  Open
                </Button>
              )}
              {d.status !== 'drafting' && (
                <ConfirmButton tone="ghost" confirm="Press again" onConfirm={() => post('skills', { action: 'discard-draft', id: d.id }).catch(fail)}>
                  Discard
                </ConfirmButton>
              )}
            </li>
          ))}
        </ul>
      </Panel>
    </>
  )
}

// ---------------------------------------------------------------- the page

const TABS = [
  { id: 'library', name: 'Library' },
  { id: 'builder', name: 'Builder' },
  { id: 'runs', name: 'Runs' }
]

export default function Skills({ state, repo, fail, toast }) {
  const [tab, setTab] = useState('library')
  const [draftId, setDraftId] = useState(null)
  if (!repo) return <Empty>Add a repository first.</Empty>
  const skills = state.skills.list
  const here = skills.filter((s) => (s.scope === 'shared' ? !s.settings.repos.length || s.settings.repos.includes(repo.name) : s.scope === repo.name))
  const elsewhere = skills.filter((s) => !here.includes(s))
  const running = repo.skillRuns.filter((r) => r.status === 'running').length
  const cap = Number(state.settings.skillDailyUsd) || 0
  const openDraft = (d) => {
    setDraftId(d.id)
    setTab('builder')
  }

  return (
    <>
      <div className="flex flex-wrap items-center gap-3">
        <div role="tablist" aria-label="Skills" className="flex flex-wrap gap-1.5">
          {TABS.map((t, i) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={tab === t.id}
              onClick={() => setTab(t.id)}
              className={`min-h-11 px-4 text-[13px] font-bold tracking-[0.12em] uppercase ${i === 0 ? 'rounded-[22px_4px_4px_22px]' : i === TABS.length - 1 ? 'rounded-[4px_22px_22px_4px]' : 'rounded-[4px]'} ${
                tab === t.id ? 'bg-violet text-[#150b33]' : 'border border-line bg-panel text-text hover:border-cyan'
              }`}
            >
              {t.name}
              {t.id === 'runs' && running ? ` · ${running} running` : ''}
              {t.id === 'builder' && state.skills.drafts.some((d) => d.repo === repo.name) ? ` · ${state.skills.drafts.filter((d) => d.repo === repo.name).length}` : ''}
            </button>
          ))}
        </div>
        <span className="flex-1" />
        <span className="font-mono text-xs text-dim">
          triggered runs today: {usd(state.skills.spentToday)}
          {cap ? ` of ${usd(cap)}` : ''}
        </span>
      </div>

      <AnimatePresence mode="wait">
        <motion.div key={tab} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.12 }} className="flex flex-col gap-5">
          {tab === 'library' && (
            <>
              <Panel title="Skills" aside={`${here.length} for ${repo.name}`}>
                <p className="m-0 text-sm text-dim">
                  Instructions agents follow, in Claude Code's SKILL.md format. Shared ones live in ~/.agent-pipeline/skills; a repo's own are in its
                  .claude/skills and reach it as a pull request. Run one yourself, or let a schedule, a label or a pipeline event run it, or add it to a stage.
                </p>
                {here.length === 0 && (
                  <Empty>
                    No skills yet.{' '}
                    <button type="button" className="bg-transparent p-0 text-cyan" onClick={() => setTab('builder')}>
                      Build one
                    </button>
                    .
                  </Empty>
                )}
                <div className="flex flex-col gap-3">
                  {here.map((skill) => (
                    <SkillCard key={skill.id} skill={skill} state={state} repo={repo} fail={fail} toast={toast} openDraft={openDraft} />
                  ))}
                </div>
              </Panel>
              {elsewhere.length > 0 && (
                <Panel title="Other repos' skills" aside="not used on this repo">
                  <ul className="m-0 flex list-none flex-col gap-1 p-0 text-sm">
                    {elsewhere.map((s) => (
                      <li key={s.id} className="flex flex-wrap gap-2">
                        <span className="font-semibold">{s.name}</span>
                        <span className="font-mono text-xs text-dim">{s.scope}</span>
                        <span className="text-dim">{s.description}</span>
                      </li>
                    ))}
                  </ul>
                </Panel>
              )}
            </>
          )}
          {tab === 'builder' && <Builder state={state} repo={repo} fail={fail} toast={toast} draftId={draftId} setDraftId={setDraftId} />}
          {tab === 'runs' && (
            <Panel title="Runs" aside={repo.name}>
              {repo.skillRuns.length === 0 && <Empty>No skill has run on this repo yet.</Empty>}
              <ul className="m-0 flex list-none flex-col gap-2 p-0">
                {repo.skillRuns.map((run) => (
                  <RunRow key={run.id} run={run} repo={repo} fail={fail} />
                ))}
              </ul>
            </Panel>
          )}
        </motion.div>
      </AnimatePresence>
    </>
  )
}
