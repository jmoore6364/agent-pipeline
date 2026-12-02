import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { costByKind, shortDay } from '../lib.js'
import { Empty, Panel, Stat, usd } from '../ui.jsx'

const axis = { stroke: '#8FA3C2', tick: { fontSize: 12, fontFamily: 'JetBrains Mono' }, tickLine: false }
const tip = { cursor: { fill: '#111C30' }, contentStyle: { background: '#111C30', border: '1px solid #2B3F60', borderRadius: 6, color: '#DCE8FA' } }

export default function Usage({ state, repo }) {
  const days = Object.entries(state.ledger)
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(-30)
    .map(([day, v]) => ({ day: shortDay(day), usd: Number(v.costUsd.toFixed(2)), stories: v.stories }))
  const total = days.reduce((sum, d) => sum + d.usd, 0)

  // Stories only: the batch plan and shared work are filed under issue 0.
  const runs = (repo?.runs || []).filter((run) => run.issue > 0 && run.costUsd > 0)
  const recent = runs
    .slice(0, 14)
    .reverse()
    .map((run) => {
      const kinds = costByKind(run.stages)
      return { name: `#${run.issue}`, Plan: +kinds.plan.toFixed(2), Build: +kinds.build.toFixed(2), Review: +kinds.review.toFixed(2) }
    })
  const passed = runs.filter((run) => run.outcome !== 'blocked')
  const clean = passed.filter((run) => !run.fixRounds).length
  const average = runs.length ? runs.reduce((sum, run) => sum + run.costUsd, 0) / runs.length : 0

  return (
    <>
      <section aria-label="Totals" className="flex flex-wrap gap-3.5">
        <Stat label="Today · est." value={usd(state.today.costUsd)} note={`${state.today.stories} stories started`} tone="amber" />
        <Stat label={`Last ${days.length} days · est.`} value={usd(total)} note="At API prices" tone="cyan" />
        <Stat label="Average per story run" value={usd(average)} note={`${runs.length} recent runs`} tone="violet" />
        <Stat label="Passed without a fix" value={passed.length ? `${clean} / ${passed.length}` : '0'} note="Of the runs that passed" tone="mint" />
      </section>

      <Panel title="Usage by day" aside="estimated, at API prices">
        {days.length === 0 ? (
          <Empty>No usage recorded yet.</Empty>
        ) : (
          <div className="h-72">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={days} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
                <CartesianGrid stroke="#16223A" vertical={false} />
                <XAxis dataKey="day" {...axis} axisLine={{ stroke: '#1D2B44' }} />
                <YAxis {...axis} axisLine={false} tickFormatter={(v) => `$${v}`} />
                <Tooltip {...tip} formatter={(v) => [usd(v), 'Usage']} />
                <Bar dataKey="usd" fill="#FFB454" radius={[4, 4, 0, 0]} maxBarSize={64} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        )}
      </Panel>

      <Panel title="Where a story's usage goes" aside="most recent story runs, oldest first">
        {recent.length === 0 ? (
          <Empty>No story runs recorded for this repo yet.</Empty>
        ) : (
          <div className="h-80">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={recent} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
                <CartesianGrid stroke="#16223A" vertical={false} />
                <XAxis dataKey="name" {...axis} axisLine={{ stroke: '#1D2B44' }} />
                <YAxis {...axis} axisLine={false} tickFormatter={(v) => `$${v}`} />
                <Tooltip {...tip} formatter={(v, name) => [usd(v), name]} />
                <Legend wrapperStyle={{ fontSize: 13 }} />
                <Bar dataKey="Plan" stackId="a" fill="#5CD6FF" maxBarSize={48} />
                <Bar dataKey="Build" stackId="a" fill="#FFB454" maxBarSize={48} />
                <Bar dataKey="Review" stackId="a" fill="#B79CFF" radius={[4, 4, 0, 0]} maxBarSize={48} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        )}
        <p className="m-0 text-sm text-dim">Build includes fix rounds, which is why a story that needed fixes stands taller.</p>
      </Panel>
    </>
  )
}
