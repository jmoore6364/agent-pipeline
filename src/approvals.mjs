// What the Approvals screen shows: the pipeline's open pull requests, held ones
// first, each with its risk, its stories and their evidence.
//
// The runner writes runs/<repo>/changes/<number>.json when it opens a pull
// request. A pull request opened before that existed, or by an older runner,
// is sorted here from its diff on GitHub instead.

import { existsSync } from 'node:fs'
import path from 'node:path'
import { ghAsync, readJson, repoPaths } from './core.mjs'
import { addEvidence, checkEvidence, readEvidence } from './evidence.mjs'
import { sortChange } from './risk.mjs'

const recordOf = (repoName, number) => readJson(path.join(repoPaths(repoName).dir, 'changes', `${number}.json`), null)

/** Diffs sorted here, by repo and pull request, kept until the branch moves on. */
const sorted = new Map()

/** Sorts a pull request from its diff on GitHub, once per head commit, in the background. */
function sortLater(repo, pr, policy) {
  const key = `${repo.name}#${pr.number}`
  const known = sorted.get(key)
  if (known && (known.head === pr.head || known.loading)) return known.risk
  sorted.set(key, { head: pr.head, loading: true, risk: known?.risk || null })
  ghAsync(repo.path, ['pr', 'diff', String(pr.number)])
    .then((diff) => sorted.set(key, { head: pr.head, loading: false, risk: sortChange(diff, policy) }))
    .catch(() => sorted.set(key, { head: pr.head, loading: false, risk: known?.risk || null }))
  return known?.risk || null
}

/**
 * The repo's pipeline pull requests for the screen, held first.
 * `prs` is the cached open list (with `closes` and `head`); `cfg` the repo config, for its risk policy.
 */
export function approvalsFor(repo, prs, cfg = {}, issues = []) {
  const titles = new Map(issues.map((i) => [i.number, i.title]))
  const policy = { protect: cfg.risk?.protect || [], defaults: cfg.risk?.defaults !== false }
  const order = { held: 0, normal: 1, low: 2 }
  return prs
    .filter((pr) => pr.pipeline)
    .map((pr) => {
      const record = recordOf(repo.name, pr.number)
      const risk = record || sortLater(repo, pr, policy)
      const stories = record?.stories || (pr.closes || []).map((number) => ({ number, title: titles.get(number) || '' }))
      const keys = [`pr ${pr.number}`, ...stories.map((s) => `#${s.number}`), ...(record && stories.length > 1 ? ['batch'] : [])]
      // A story's events from earlier tries are part of its story; only this pull request's batch is relevant.
      const since = record?.at ? Date.parse(record.at) - 6 * 3600_000 : 0
      const events = readEvidence(repo.name, keys).filter((e) => e.key.startsWith('pr ') || Date.parse(e.at) >= since)
      return {
        ...pr,
        level: risk?.level || 'unknown',
        reasons: risk?.reasons || [],
        kinds: risk?.kinds || null,
        stories,
        left: record?.left || [],
        costUsd: record?.costUsd ?? null,
        fromRunner: Boolean(record),
        evidence: events.slice(-60)
      }
    })
    .sort((a, b) => (order[a.level] ?? 3) - (order[b.level] ?? 3) || a.number - b.number)
}

/** The evidence log's latest events across the repo, and whether its chain is whole. */
export function evidenceState(repoName, limit = 300) {
  const file = path.join(repoPaths(repoName).dir, 'evidence.jsonl')
  if (!existsSync(file)) return { events: [], check: { ok: true, events: 0, broken: 0 } }
  return { events: readEvidence(repoName).slice(-limit).reverse(), check: checkEvidence(repoName) }
}

export const noteEvidence = addEvidence
