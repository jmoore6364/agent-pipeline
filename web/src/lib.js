// Reading the runner's status and log into what the screens show.

/** Chat output arrives on the one event stream; the chat screen listens here. */
export const chatBus = new EventTarget()

// A chat to show when the Agents view opens, set from elsewhere (Fix with an agent).
let wantedChat = null

/** Shows a chat in the Agents view, from any view. */
export function openChat(id) {
  wantedChat = id
  chatBus.dispatchEvent(new CustomEvent('open', { detail: id }))
  location.hash = 'agents'
}

export function takeWantedChat() {
  const id = wantedChat
  wantedChat = null
  return id
}

export const PHASES = ['Plan', 'Build', 'Verify', 'Review', 'Merge']

/** Which of the five phases a runner stage belongs to. */
export function phaseOf(stage = '') {
  if (/combin|merg/i.test(stage)) return 4
  if (/review/i.test(stage)) return 3
  if (/verify|baseline/i.test(stage)) return 2
  if (/implement|resume|fix|shared/i.test(stage)) return 1
  return 0
}

export function parseLog(log = '') {
  return log
    .split('\n')
    .map((line) => {
      const m = line.match(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d):\d\d (.*)$/)
      return m ? { key: line, date: m[1], time: m[2], text: m[3] } : null
    })
    .filter(Boolean)
}

/** The log lines worth a notification, with a title and a colour. */
export function notable(text) {
  const story = text.match(/^(#\d+) /)?.[1]
  if (/^auto-merge: .*merged it automatically/.test(text)) return { tone: 'mint', title: 'Batch merged automatically' }
  if (/^auto-merge: not merging/.test(text)) return { tone: 'amber', title: 'Not merged automatically: a story was left out' }
  if (/^auto-merge: /.test(text) && !/waiting for/.test(text)) return { tone: 'amber', title: 'Automatic merge' }
  if (/^done: /.test(text)) return { tone: 'cyan', title: 'Pull request opened' }
  if (/ blocked: /.test(text)) return { tone: 'coral', title: `${story || 'A story'} is blocked` }
  if (/ merged into /.test(text)) return { tone: 'mint', title: `${story || 'A story'} passed` }
  if (/usage limit/i.test(text)) return { tone: 'coral', title: 'Usage limit reached' }
  if (/Stopping|^stopped|fails ".*" before any agent/.test(text)) return { tone: 'coral', title: 'Runner stopped' }
  if (/did not pass|could not be split/.test(text)) return { tone: 'amber', title: 'Shared work dropped' }
  if (/^feature #\d+, batch of|^batch of \d+/.test(text)) return { tone: 'cyan', title: 'Batch started' }
  const skill = text.match(/^skill ([\w-]+): (.*)$/)
  if (skill) {
    const [, name, rest] = skill
    if (/^found problems/.test(rest)) return { tone: 'amber', title: `The ${name} skill found problems` }
    if (/^passed/.test(rest)) return { tone: 'mint', title: `The ${name} skill passed` }
    if (/^done/.test(rest)) return { tone: 'cyan', title: `The ${name} skill is done` }
    if (/^opened /.test(rest)) return { tone: 'cyan', title: `The ${name} skill opened a pull request` }
    if (/^did not finish|^not run/.test(rest)) return { tone: 'coral', title: `The ${name} skill did not run through` }
    return null
  }
  if (/ skill [\w-]+ blocks the change/.test(text)) return { tone: 'coral', title: `${story || 'A story'} was sent back by a skill` }
  if (/ skill [\w-]+ would block the change/.test(text)) return { tone: 'amber', title: `A skill would have sent ${story || 'a story'} back` }
  if (/^scout: nothing new/.test(text)) return { tone: 'cyan', title: 'The scout found nothing new' }
  if (/^scout: (?!looking)/.test(text)) return { tone: 'amber', title: 'The scout stopped' }
  if (/^proposals: \d+ new/.test(text)) return { tone: 'cyan', title: 'New proposals for you' }
  if (/^preview (#\d+|main|chat \d+): did not start/.test(text)) return { tone: 'coral', title: 'A preview did not start' }
  if (/^preview (#\d+|main|chat \d+): .* on http/.test(text)) return { tone: 'mint', title: 'A preview is up' }
  if (/^preview (#\d+|main|chat \d+): stopped after/.test(text)) return { tone: 'cyan', title: 'An unused preview was stopped' }
  if (/ memory: learned /.test(text)) return { tone: 'mint', title: 'Learned something about the repo' }
  if (/^runner started/.test(text)) return { tone: 'cyan', title: 'Runner started' }
  if (/ waiting for budget: /.test(text)) return { tone: 'coral', title: `${story || 'The shared work'} is waiting for a higher cap` }
  if (/ budget raised; carrying on/.test(text)) return { tone: 'mint', title: `${story || 'The shared work'} is carrying on` }
  if (/^The usage limit has reset/.test(text)) return { tone: 'mint', title: 'Agents are running again' }
  if (/^The model was changed/.test(text)) return { tone: 'cyan', title: 'Trying the new model' }
  return null
}

/** Models the agents can run on. Empty means whatever Claude Code's own default is. */
export const MODELS = [
  { id: '', name: 'Claude Code default' },
  { id: 'claude-opus-5-5', name: 'Opus 5.5' },
  { id: 'claude-sonnet-5-5', name: 'Sonnet 5.5' },
  { id: 'claude-haiku-5-5', name: 'Haiku 5.5' },
  { id: 'claude-fable-5-2', name: 'Fable 5.2' }
]

export const modelName = (id) => MODELS.find((m) => m.id === (id || ''))?.name || id

/**
 * What needs the owner now, most urgent first. Each alert has a stable key, so
 * the page can tell a new one (worth a notification) from one already shown.
 */
export function attention(repo) {
  if (!repo) return []
  const alerts = []
  const lines = parseLog(repo.log)
  const last = (re) => [...lines].reverse().find((l) => re.test(l.text))
  const status = repo.status

  if (repo.runnerPid && status?.state === 'paused') {
    const why = last(/usage limit|hit your .* limit/i)
    alerts.push({
      key: `${repo.name} paused ${why?.key || ''}`,
      tone: 'coral',
      title: 'Agents are paused at a usage limit',
      text: `${why ? why.text.replace(/^#\d+ halted: /, '') : 'Claude refused for a usage limit.'} Choose another model to carry on now; the runner tries it within seconds.`,
      action: 'model'
    })
  }

  for (const item of status?.work || []) {
    const why = item.stage?.match(/^waiting for budget: (.*)$/)?.[1]
    if (!why || !repo.runnerPid) continue
    alerts.push({
      key: `${repo.name} budget ${item.key} ${item.stageStartedAt}`,
      tone: 'coral',
      title: `${item.key === 'batch' ? 'The shared work' : item.key} is waiting for a higher cap`,
      text: `${why.charAt(0).toUpperCase()}${why.slice(1)} Its work is kept: raise the cap and it carries on from where it stopped.`,
      action: 'budget',
      work: item
    })
  }

  const setup = repo.setupFailure
  if (!repo.runnerPid && setup) {
    alerts.push({
      key: `${repo.name} setup ${setup.at}`,
      tone: 'coral',
      title: setup.kind === 'service' ? 'A service the repo needs is down' : setup.kind === 'check' ? 'A check fails on the base branch' : 'Setup fails on the base branch',
      text:
        repo.baseFix?.status === 'working' && repo.baseFix.failureAt === setup.at
          ? `${setup.title}. A crew agent is fixing it: ${repo.baseFix.stage || 'working'}${repo.baseFix.chat ? ` in chat ${repo.baseFix.chat}` : ''}. The pipeline checks the fix before it opens a pull request.`
          : `${setup.title}. No story was blamed: they are back in the queue. Fix it (an agent can), then start the runner.`,
      output: setup.output,
      action: 'setup'
    })
  } else if (!repo.runnerPid) {
    const end = lines[lines.length - 1]
    if (end && /Stopping|^stopped|before any agent/.test(end.text)) {
      const reason = [...lines].reverse().find((l) => !/^Stopping the runner/.test(l.text))
      alerts.push({
        key: `${repo.name} stopped ${end.key}`,
        tone: 'coral',
        title: 'The runner stopped itself',
        text: reason?.text || end.text,
        action: 'start'
      })
    }
  }

  for (const change of (repo.approvals || []).filter((c) => c.level === 'held')) {
    alerts.push({
      key: `${repo.name} held #${change.number}`,
      tone: 'amber',
      title: `Pull request #${change.number} is held for your approval`,
      text: `${change.reasons.slice(0, 3).map((r) => `${r.file}: ${r.why.toLowerCase()}`).join('; ')}${change.reasons.length > 3 ? '…' : ''}. Approve it or send it back on the Approvals screen.`,
      action: 'approvals',
      pr: change
    })
  }

  const queued = repo.issues.filter((i) => i.state === 'ready')
  // Only the pipeline's own pull requests hold the queue.
  const holding = repo.prs.filter((p) => p.pipeline)
  if (holding.length && queued.length) {
    const pr = holding[0]
    alerts.push({
      key: `${repo.name} hold #${pr.number}`,
      tone: 'amber',
      title: `${queued.length} queued ${queued.length === 1 ? 'story waits' : 'stories wait'} for pull request #${pr.number}`,
      text: `New batches start only once it is merged or closed. ${pr.title}`,
      action: 'merge',
      pr
    })
  }

  const blocked = repo.issues.filter((i) => i.state === 'blocked')
  if (blocked.length) {
    alerts.push({
      key: `${repo.name} blocked ${blocked.map((i) => i.number).join(',')}`,
      tone: 'amber',
      title: `${blocked.length} ${blocked.length === 1 ? 'story is' : 'stories are'} blocked`,
      text: `${blocked.slice(0, 8).map((i) => `#${i.number}`).join(', ')}${blocked.length > 8 ? '…' : ''}. Each has a comment saying why; answer it, then press Try again in the queue.`,
      action: 'queue'
    })
  }
  return alerts
}

export const minutesSince =(iso) => (iso ? Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000)) : 0)

export const shortDay = (day) => new Date(`${day}T12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })

/** Sums a run's stages into plan, build and review cost. */
export function costByKind(stages = []) {
  const out = { plan: 0, build: 0, review: 0 }
  for (const stage of stages) {
    const kind = /review/.test(stage.stage) ? 'review' : /plan/.test(stage.stage) ? 'plan' : 'build'
    out[kind] += stage.costUsd || 0
  }
  return out
}
