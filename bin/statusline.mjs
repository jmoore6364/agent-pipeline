#!/usr/bin/env node
// Claude Code status line that also saves the plan's usage for agent-pipeline.
// Claude Code passes it JSON on stdin; rate_limits holds the 5-hour and weekly
// usage on a Pro or Max plan. Self-contained, so it can be copied out of the repo.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = process.env.AGENT_PIPELINE_HOME || path.join(os.homedir(), '.agent-pipeline')

let input = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (c) => (input += c))
process.stdin.on('end', () => {
  let data = {}
  try {
    data = JSON.parse(input)
  } catch {
    // print what we can
  }
  const parts = [data.model?.display_name || '']
  try {
    const rl = data.rate_limits
    const win = (w) =>
      w && Number.isFinite(Number(w.used_percentage))
        ? { pct: Math.max(0, Math.min(100, Number(w.used_percentage))), resetsAt: Number(w.resets_at) * 1000 || null }
        : null
    const reading = rl ? { at: Date.now(), five: win(rl.five_hour), week: win(rl.seven_day) } : null
    if (reading && (reading.five || reading.week)) {
      mkdirSync(HOME, { recursive: true })
      let last = null
      try {
        last = JSON.parse(readFileSync(path.join(HOME, 'plan-usage.json'), 'utf8'))
      } catch {
        // first reading
      }
      writeFileSync(path.join(HOME, 'plan-usage.json'), JSON.stringify(reading, null, 2))
      const moved = !last || ['five', 'week'].some((w) => last[w]?.pct !== reading[w]?.pct || last[w]?.resetsAt !== reading[w]?.resetsAt)
      if (moved) appendFileSync(path.join(HOME, 'plan-usage.jsonl'), JSON.stringify(reading) + '\n')
      if (reading.five) parts.push(`5h ${Math.round(reading.five.pct)}%`)
      if (reading.week) parts.push(`week ${Math.round(reading.week.pct)}%`)
    }
  } catch {
    // the status line must always print
  }
  process.stdout.write(parts.filter(Boolean).join(' · '))
})
