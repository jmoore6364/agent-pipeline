// The plan-usage gauge: measured from Claude Code's status line, estimated in between.
import { useState } from 'react'
import { post } from './api.js'
import { Button } from './ui.jsx'

const at = (ms) => new Date(ms).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })
const time = (ms) => new Date(ms).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })

function Window({ name, w, pauseAt, crewAt }) {
  if (!w) {
    return (
      <div className="min-w-56 flex-1">
        <div className="flex justify-between text-sm">
          <span>{name}</span>
          <span className="font-mono text-dim">no reading</span>
        </div>
        <div className="mt-1.5 h-3 rounded-md bg-line" />
      </div>
    )
  }
  const tone = w.estimate >= pauseAt ? 'text-coral' : w.estimate >= crewAt ? 'text-amber' : 'text-text'
  return (
    <div className="min-w-56 flex-1">
      <div className="flex justify-between gap-3 text-sm">
        <span>{name}</span>
        <span className={`font-mono font-bold ${tone}`}>
          {w.measured != null && Math.round(w.estimate) !== Math.round(w.measured) ? `${Math.round(w.measured)}% → ~` : w.measured == null ? '~' : ''}
          {Math.round(w.estimate)}%
        </span>
      </div>
      <div className="relative mt-1.5 h-3 overflow-hidden rounded-md bg-line" role="img" aria-label={`${name}: about ${Math.round(w.estimate)}% used`}>
        <i className="absolute inset-y-0 left-0 rounded-md" style={{ width: `${Math.min(100, w.estimate)}%`, background: 'repeating-linear-gradient(115deg,#5cd6ff55 0 8px,#5cd6ff22 8px 16px)' }} />
        {w.measured != null && <i className="absolute inset-y-0 left-0 rounded-md bg-cyan" style={{ width: `${Math.min(100, w.measured)}%` }} />}
        <span className="absolute inset-y-0 w-0.5 bg-amber" style={{ left: `${crewAt}%` }} title={`Crew pauses at ${crewAt}%`} />
        <span className="absolute inset-y-0 w-0.5 bg-coral" style={{ left: `${pauseAt}%` }} title={`New batches pause at ${pauseAt}%`} />
      </div>
      <small className="mt-1 block text-xs text-dim">
        {w.reset ? 'Reset since the last reading' : w.resetsAt ? `Resets ${at(w.resetsAt)}` : ''}
        {w.pauseBy ? ` · at this pace, ${pauseAt}% by ${time(w.pauseBy)}` : ''}
      </small>
    </div>
  )
}

/** `compact` for the Bridge: the two bars and a line. */
export default function PlanGauge({ state, fail, toast, compact = false }) {
  const plan = state.plan || {}
  const s = state.settings || {}
  const [busy, setBusy] = useState(false)
  const connect = async (replace = false) => {
    setBusy(true)
    try {
      await post('plan', { action: 'connect', replace })
      toast?.({ tone: 'mint', title: 'Status line connected', text: 'Plan usage is read whenever you use Claude Code yourself.' })
    } catch (error) {
      fail?.(error)
    }
    setBusy(false)
  }
  if (s.useApiKey) return compact ? null : <p className="m-0 text-sm text-dim">Agents are billed to an API key, so the plan's limits do not apply.</p>
  const age = plan.measuredAt ? Math.round((Date.now() - plan.measuredAt) / 60000) : null
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap gap-x-6 gap-y-3">
        <Window name="5-hour window" w={plan.five} pauseAt={s.planPauseAt} crewAt={s.crewPauseAt} />
        <Window name="This week" w={plan.week} pauseAt={s.planPauseAt} crewAt={s.crewPauseAt} />
      </div>
      <p className="m-0 text-xs text-dim">
        {plan.tap !== 'on'
          ? 'Not connected: the pipeline cannot see how much of your plan is left.'
          : age == null
            ? 'Connected. The first reading comes the next time you use Claude Code yourself.'
            : `Solid: read from Claude Code ${age < 1 ? 'just now' : age < 120 ? `${age} min ago` : `${Math.round(age / 60)} h ago`}. Striped: estimated since from agent use${plan.perUsd?.five ? '' : ' (learning the rate)'}.`}
        {!compact && plan.tap === 'on' ? ` New batches pause at ${s.planPauseAt}%, the crew at ${s.crewPauseAt}%.` : ''}
      </p>
      {plan.tap !== 'on' && !compact && (
        <div className="flex flex-wrap items-center gap-3">
          <Button tone="cyan" disabled={busy} onClick={() => connect(plan.tap === 'other')}>
            {plan.tap === 'other' ? 'Replace status line and connect' : 'Connect Claude Code status line'}
          </Button>
          <span className="text-xs text-dim">
            {plan.tap === 'other'
              ? 'Claude Code already has a status line of its own; connecting replaces it.'
              : 'Sets the status line in ~/.claude/settings.json to a small script that saves plan usage. It also shows model and usage in Claude Code.'}
          </span>
        </div>
      )}
    </div>
  )
}
