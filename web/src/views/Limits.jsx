import { useState } from 'react'
import { post } from '../api.js'
import { modelName } from '../lib.js'
import BranchesPanel from '../BranchesPanel.jsx'
import DiscordPanel from '../DiscordPanel.jsx'
import PlanGauge from '../PlanGauge.jsx'
import { Button, Field, ModelSelect, Panel, inputClass } from '../ui.jsx'

const NUMBERS = [
  { key: 'maxAgents', label: 'Agents running at once', hint: 'Counted across all repos.' },
  { key: 'stageBudgetUsd', label: 'Cap per agent stage ($)', hint: 'Also the cap for one chat message.' },
  { key: 'storyBudgetUsd', label: 'Cap per story ($)', hint: 'All of a story\'s stages together.' },
  { key: 'dailyBudgetUsd', label: 'Cap per day ($)', hint: 'Only applies when an API key is billed.' },
  { key: 'maxStoriesPerDay', label: 'Stories started per day', hint: 'Only applies when an API key is billed.' },
  { key: 'pollSeconds', label: 'Seconds between looks at the queue', hint: '' },
  { key: 'scoutEveryHours', label: 'Scout every (hours)', hint: 'Looks over the repo for proposals when the queue is empty. 0: only when you ask.' },
  { key: 'scoutBudgetUsd', label: 'Cap per scout run ($)', hint: '' },
  { key: 'skillDailyUsd', label: 'Triggered skills per day ($)', hint: 'Schedules, labels, events and gates together. Runs you start are not held by it. 0: no cap.' }
]

const MODEL_FIELDS = [
  { key: 'model', label: 'Model', hint: 'Every agent, unless set below. A repo config\'s `model` overrides it.' },
  { key: 'planModel', label: 'Model for planning', hint: 'The batch plan and each story\'s plan.' },
  { key: 'reviewModel', label: 'Model for review', hint: 'The review agent.' }
]

export default function Limits({ state, fail, toast }) {
  const [form, setForm] = useState(() => ({ ...state.settings }))
  const [saving, setSaving] = useState(false)
  const set = (key, value) => setForm((f) => ({ ...f, [key]: value }))

  const save = async (event) => {
    event.preventDefault()
    setSaving(true)
    try {
      setForm(await post('settings', form))
      toast({ tone: 'mint', title: 'Limits saved', text: 'A runner that is already going picks them up at its next stage.' })
    } catch (error) {
      fail(error)
    }
    setSaving(false)
  }

  return (
    <>
    <form onSubmit={save} className="flex flex-col gap-5">
      <Panel title="Limits" aside="shared by every repo">
        <div className="grid grid-cols-[repeat(auto-fit,minmax(240px,1fr))] gap-4">
          {NUMBERS.map((f) => (
            <Field key={f.key} label={f.label} hint={f.hint}>
              <input className={inputClass} type="number" min="0" step="any" value={form[f.key]} onChange={(e) => set(f.key, e.target.value)} />
            </Field>
          ))}
        </div>
      </Panel>

      <Panel title="Models" aside="a runner picks a change up at its next agent">
        <div className="grid grid-cols-[repeat(auto-fit,minmax(240px,1fr))] gap-4">
          {MODEL_FIELDS.map((f) => (
            <Field key={f.key} label={f.label} hint={f.hint}>
              <ModelSelect
                value={form[f.key]}
                onChange={(v) => set(f.key, v)}
                inherit={f.key === 'model' ? undefined : `Same as Model (${modelName(form.model)})`}
              />
            </Field>
          ))}
        </div>
      </Panel>

      <Panel title="Plan usage" aside="Pro and Max: the 5-hour window and the week">
        <PlanGauge state={state} fail={fail} toast={toast} />
        <div className="grid grid-cols-[repeat(auto-fit,minmax(240px,1fr))] gap-4 border-t border-line pt-4">
          <Field label="Pause new batches at (%)" hint="Stories already running finish. 0: never pause.">
            <input className={inputClass} type="number" min="0" max="100" value={form.planPauseAt} onChange={(e) => set('planPauseAt', e.target.value)} />
          </Field>
          <Field label="Crew stops waking at (%)" hint="Keeps the rest for story work. 0: never.">
            <input className={inputClass} type="number" min="0" max="100" value={form.crewPauseAt} onChange={(e) => set('crewPauseAt', e.target.value)} />
          </Field>
        </div>
      </Panel>

      <Panel title="Billing">
        <label className="flex min-h-11 items-center gap-3 text-[15px]">
          <input type="checkbox" className="h-5 w-5 accent-[#ffb454]" checked={Boolean(form.useApiKey)} onChange={(e) => set('useApiKey', e.target.checked)} />
          Bill agents to ANTHROPIC_API_KEY
        </label>
        <p className="m-0 text-sm text-dim">
          Off: agents and chats run on your Claude subscription login, and the key is removed from their environment. On: every agent is charged to the key,
          and the two daily caps apply.
        </p>
      </Panel>

      <Button type="submit" tone="amber" shape="left" className="self-start" disabled={saving}>
        {saving ? 'Saving…' : 'Save limits'}
      </Button>
    </form>
    <BranchesPanel state={state} fail={fail} toast={toast} />
    <DiscordPanel state={state} fail={fail} toast={toast} />
    </>
  )
}
