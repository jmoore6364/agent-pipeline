// Auto-merge: a per-repo rule the UI server applies to the pipeline's own pull
// requests. A change merges itself only when its checks pass, every story
// passed review, its risk is within the rule, nobody held it, and the base and
// the plan are healthy; and only after a grace period announced with a Hold.
//
// Repo config:
//   autoMerge: { upTo: 'low' | 'ordinary', graceMinutes: 10, method: 'squash' }
// The older forms, autoMerge: 'low' and autoMerge: true (low and ordinary), are
// merged by the runner itself the moment checks pass, with no grace period; this
// rule leaves those to it.
import path from 'node:path'
import { HELD_LABEL, HOME, ghAsync, readJson, repoPaths, writeJson } from './core.mjs'
import { addEvidence } from './evidence.mjs'
import { planStop } from './plan-usage.mjs'

const STATE_FILE = path.join(HOME, 'automerge.json')
const LEVELS = { low: ['low'], ordinary: ['low', 'normal'] }
const METHODS = ['squash', 'merge', 'rebase']

/** A change's risk reasons as one line. */
export const reasonText = (reasons = []) => [...new Set(reasons.map((r) => r?.why || String(r)))].join('; ') || 'risky paths'

/** The repo's rule, filled in, or null when auto-merge is off. Throws on a rule that makes no sense. */
export function ruleOf(cfg = {}) {
  const r = cfg.autoMerge
  if (!r) return null
  if (r === true || r === 'low') return { upTo: r === true ? 'ordinary' : 'low', method: cfg.mergeMethod || 'squash', graceMinutes: 0, byRunner: true }
  if (typeof r !== 'object') throw new Error(`autoMerge is 'low', true, or { upTo, graceMinutes, method }.`)
  const upTo = r.upTo || 'low'
  if (!(upTo in LEVELS)) throw new Error(`autoMerge.upTo must be 'low' or 'ordinary', not "${upTo}".`)
  const method = r.method || cfg.mergeMethod || 'squash'
  if (!METHODS.includes(method)) throw new Error(`autoMerge.method must be one of ${METHODS.join(', ')}.`)
  const grace = Number(r.graceMinutes ?? 10)
  return { upTo, method, graceMinutes: Number.isFinite(grace) && grace >= 0 ? Math.min(grace, 24 * 60) : 10 }
}

/**
 * What can be decided without asking GitHub: is this change of a kind the rule
 * merges? `change` is an Approvals entry (risk level, labels, stories, fromRunner).
 * Returns { ok, why }.
 */
export function eligible(change, rule) {
  if (!rule) return { ok: false, why: 'Auto-merge is off for this repo.' }
  if (!change.pipeline || !change.fromRunner) return { ok: false, why: 'Only pull requests the runner opened merge themselves.' }
  if (change.held || (change.labels || []).includes(HELD_LABEL)) return { ok: false, why: 'You held it.' }
  if (change.level === 'held') return { ok: false, why: `Held by the risk check: ${reasonText(change.reasons)}.` }
  if (!LEVELS[rule.upTo].includes(change.level)) return { ok: false, why: `Its risk is ${change.level === 'normal' ? 'ordinary' : change.level}; the rule merges ${rule.upTo === 'low' ? 'low risk only' : 'low and ordinary'}.` }
  const unmet = (change.stories || []).filter((s) => !(s.criteria > 0 && s.met === s.criteria))
  if (!change.stories?.length || unmet.length) return { ok: false, why: `Review did not pass every criterion${unmet.length ? ` (${unmet.map((s) => `#${s.number}`).join(', ')})` : ''}.` }
  if ((change.left || []).length) return { ok: false, why: 'Some of its stories did not make it in.' }
  return { ok: true, why: '' }
}

/** Reads the pull request's checks and mergeability from GitHub: { ok, why }. */
export async function githubReady(repoDir, number) {
  const raw = await ghAsync(repoDir, ['pr', 'view', String(number), '--json', 'statusCheckRollup,mergeable,state'])
  const pr = JSON.parse(raw)
  if (pr.state !== 'OPEN') return { ok: false, why: 'It is no longer open.' }
  if (pr.mergeable === 'CONFLICTING') return { ok: false, why: 'It conflicts with its base branch.' }
  return checksVerdict(pr.statusCheckRollup || [])
}

/** Checks from GitHub's status rollup: all passed (or none), any failing, or still running. */
export function checksVerdict(rollup) {
  const GOOD = ['SUCCESS', 'NEUTRAL', 'SKIPPED']
  const failing = []
  const running = []
  for (const c of rollup) {
    const name = c.name || c.context || 'a check'
    const result = c.conclusion || c.state || ''
    if (c.status && c.status !== 'COMPLETED') running.push(name)
    else if (result === 'PENDING' || result === 'EXPECTED' || result === '') running.push(name)
    else if (!GOOD.includes(result)) failing.push(name)
  }
  if (failing.length) return { ok: false, why: `Checks failing: ${failing.join(', ')}.` }
  if (running.length) return { ok: false, why: `Checks still running: ${running.join(', ')}.`, waiting: true }
  return { ok: true, why: '' }
}

const readState = () => readJson(STATE_FILE, {})
const saveState = (s) => writeJson(STATE_FILE, s)
const keyOf = (repoName, number) => `${repoName}#${number}`

/** The merge planned for a pull request, if any: { at, head }. */
export const plannedMerge = (repoName, number) => readState()[keyOf(repoName, number)] || null

/**
 * One look at every repo. `repos` are [{ repo, cfg, changes }]; hooks:
 *   merge(repo, number, by) -> 'merged' | 'waiting'
 *   notify(kind, message)
 * Returns what it did, for tests and the log.
 */
export async function autoMergeTick(repos, hooks, now = Date.now(), { ready = githubReady } = {}) {
  const state = readState()
  const live = new Set()
  const did = []
  const stop = planStop(now)
  for (const { repo, cfg, changes } of repos) {
    let rule
    try {
      rule = ruleOf(cfg)
    } catch {
      continue
    }
    // The runner merges the older forms itself, the moment it can.
    if (!rule || rule.byRunner) continue
    const baseBroken = Boolean(readJson(path.join(repoPaths(repo.name).dir, 'setup-failure.json'), null))
    for (const change of changes) {
      const key = keyOf(repo.name, change.number)
      const plan = state[key]
      const first = eligible(change, rule)
      let verdict = first
      if (first.ok && baseBroken) verdict = { ok: false, why: 'The base branch fails setup or a check; nothing merges into it until it is fixed.' }
      // A merge starts new work, so none past the plan's pause line.
      if (verdict.ok && stop) verdict = { ok: false, why: `Plan usage is past the pause line (${stop.why}).`, waiting: true }
      if (verdict.ok) {
        try {
          verdict = await ready(repo.path, change.number)
        } catch (error) {
          verdict = { ok: false, why: `Could not read its checks: ${String(error.message).split('\n')[0]}`, waiting: true }
        }
      }
      if (!verdict.ok) {
        if (plan) {
          addEvidence(repo.name, `pr ${change.number}`, 'auto-merge called off', verdict.why)
          did.push({ key, did: 'called off', why: verdict.why })
        }
        continue
      }
      live.add(key)
      if (!plan || plan.head !== change.head) {
        const at = now + rule.graceMinutes * 60_000
        state[key] = { head: change.head, at, method: rule.method }
        const when = new Date(at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
        addEvidence(repo.name, `pr ${change.number}`, 'auto-merge planned', rule.graceMinutes ? `Merges itself at ${when} unless held` : 'Merges itself now')
        if (rule.graceMinutes) {
          hooks.notify?.('merge-warn', {
            repo: repo.name,
            title: `Merging #${change.number} in ${rule.graceMinutes} minutes`,
            text: `${change.title}\n${change.level === 'low' ? 'Low' : 'Ordinary'} risk, checks passed, review approved.`,
            url: change.url,
            buttons: [
              { id: `merge:hold:${repo.name}:${change.number}`, label: 'Hold' },
              { id: `merge:now:${repo.name}:${change.number}`, label: 'Merge now' }
            ]
          })
        }
        did.push({ key, did: 'planned', at })
        if (rule.graceMinutes) continue
      }
      if (state[key].at > now) continue
      try {
        const how = await hooks.merge(repo, change.number, 'the auto-merge rule', state[key].method)
        delete state[key]
        live.delete(key)
        hooks.notify?.('merged', { repo: repo.name, title: `Merged #${change.number}`, text: change.title, url: change.url })
        did.push({ key, did: how })
      } catch (error) {
        addEvidence(repo.name, `pr ${change.number}`, 'auto-merge failed', String(error.message).split('\n')[0])
        delete state[key]
        did.push({ key, did: 'failed', why: error.message })
      }
    }
  }
  for (const key of Object.keys(state)) if (!live.has(key)) delete state[key]
  saveState(state)
  return did
}

/** Hold: labels the pull request so the rule leaves it for you. */
export async function holdMerge(repo, number, by = 'you') {
  await ghAsync(repo.path, ['label', 'create', HELD_LABEL, '--color', 'B60205', '--description', 'Held for a person', '--force']).catch(() => {})
  await ghAsync(repo.path, ['pr', 'edit', String(number), '--add-label', HELD_LABEL])
  const state = readState()
  delete state[keyOf(repo.name, number)]
  saveState(state)
  addEvidence(repo.name, `pr ${number}`, 'held', `Held by ${by}; it will not merge itself`)
}

/** Merge now: brings a planned merge's time forward to the next look. */
export function mergeSoon(repoName, number) {
  const state = readState()
  const key = keyOf(repoName, number)
  if (!state[key]) throw new Error(`#${number} has no merge planned; it may already be merged or called off.`)
  state[key].at = 0
  saveState(state)
}
