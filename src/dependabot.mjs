// Dependabot: its open pull requests, where each stands against the branch changes
// land on (release.promoteFrom, dev say), and the buttons that deal with them.
//
// Dependabot opens security updates against the default branch whatever its config
// says. With promotion set up, production only changes by promoting, so those are
// brought to the promoteFrom branch instead: Dependabot's own commit is cherry-picked
// onto it (or, when the lockfile has moved, the bump is made again with npm), pushed
// on a branch of its own, and opened as a pull request into it. Nothing runs by itself.

import { readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runAsync } from './core.mjs'
import { checkoutAt, checksLock, releaseRecords, worktreeOf } from './release.mjs'

const headRef = (number) => `refs/remotes/dependabot/${number}`

const git = async (cwd, args, opts = {}) => {
  const result = await runAsync('git', args, { cwd, timeoutMs: 5 * 60_000, ...opts })
  if (!result.ok) throw new Error(`git ${args.join(' ')} failed:\n${result.out.trim()}`)
  return result.stdout.trim()
}

const gh = async (cwd, args, input) => {
  const result = await runAsync('gh', args, { cwd, input, timeoutMs: 120_000 })
  if (!result.ok) throw new Error(`gh ${args.slice(0, 2).join(' ')} failed: ${result.out.trim().split('\n').pop()}`)
  return result.stdout.trim()
}

/** -1, 0 or 1. Plain x.y.z with an optional pre-release, which sorts lower. */
export function compareVersions(a, b) {
  const parts = (v) => String(v).replace(/^v/, '').split(/[-+]/)[0].split('.').map((n) => Number(n) || 0)
  const [pa, pb] = [parts(a), parts(b)]
  for (let i = 0; i < Math.max(pa.length, pb.length, 3); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0)
    if (d) return Math.sign(d)
  }
  const [preA, preB] = [/-/.test(String(a)), /-/.test(String(b))]
  return preA === preB ? 0 : preA ? -1 : 1
}

/** What a Dependabot pull request updates: [{ name, from, to }], from its body's table or lines, else its title. */
export function parseUpdates(title, body) {
  const text = String(body || '')
  const found = []
  for (const m of text.matchAll(/^\|\s*\[?([^\]|]+?)\]?(?:\([^)]*\))?\s*\|\s*`([^`]+)`\s*\|\s*`([^`]+)`\s*\|/gm)) found.push({ name: m[1].trim(), from: m[2], to: m[3] })
  if (!found.length) for (const m of text.matchAll(/^Updates `([^`]+)` from (\S+) to (\S+?)\.?\s*$/gm)) found.push({ name: m[1], from: m[2], to: m[3] })
  if (!found.length) {
    const m = String(title).match(/bump (\S+) from (\S+) to (\S+?)(?:\s+in\s+\S+)?\s*$/i)
    if (m) found.push({ name: m[1], from: m[2], to: m[3] })
  }
  const seen = new Set()
  return found.filter((u) => !seen.has(u.name) && seen.add(u.name))
}

const isPackageKey = (key, name) => key === `node_modules/${name}` || key.endsWith(`/node_modules/${name}`)

async function showJson(repo, ref, file) {
  const out = await runAsync('git', ['show', `${ref}:${file}`], { cwd: repo.path })
  if (!out.ok) return null
  try {
    return JSON.parse(out.stdout)
  } catch {
    return null
  }
}

/**
 * Whether a lockfile has an npm update: 'has' (at the version or newer wherever the
 * pull request changed it), 'gone' (the package is not in it at all), or 'older'.
 * `before` and `after` are the pull request's lockfile before and after its change.
 */
function lockHas(before, after, now, { name, to }) {
  const changed = Object.entries(after?.packages || {})
    .filter(([key, v]) => isPackageKey(key, name) && v.version === to && before?.packages?.[key]?.version !== to)
    .map(([key]) => key)
  const entries = Object.entries(now?.packages || {}).filter(([key]) => isPackageKey(key, name))
  if (!entries.length) return 'gone'
  const present = changed.filter((key) => now.packages[key])
  const versions = present.length ? present.map((key) => now.packages[key].version) : entries.map(([, v]) => v.version)
  return versions.every((v) => v && compareVersions(v, to) >= 0) ? 'has' : 'older'
}

/** Whether a patch applies to a commit's files (or, reversed, whether they already have it). No worktree needed. */
async function patchFits(repo, patch, onto, reverse) {
  const index = path.join(os.tmpdir(), `agent-pipeline-dependabot-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  const env = { GIT_INDEX_FILE: index }
  try {
    if (!(await runAsync('git', ['read-tree', onto], { cwd: repo.path, env })).ok) return false
    return (await runAsync('git', ['apply', '--cached', '--check', ...(reverse ? ['--reverse'] : [])], { cwd: repo.path, env, input: patch })).ok
  } finally {
    rmSync(index, { force: true })
  }
}

async function openPulls(repo) {
  const list = JSON.parse(await gh(repo.path, ['pr', 'list', '--author', 'app/dependabot', '--state', 'open', '--limit', '100', '--json', 'number,title,url,headRefName,baseRefName,body,createdAt']))
  return list.map((pr) => ({
    number: pr.number,
    title: pr.title,
    url: pr.url,
    base: pr.baseRefName,
    branch: pr.headRefName,
    createdAt: pr.createdAt,
    ecosystem: pr.headRefName.match(/^dependabot\/([^/]+)\//)?.[1] || '',
    dir: pr.title.match(/\sin\s+\/(\S*)\s*$/)?.[1] ?? null,
    updates: parseUpdates(pr.title, pr.body)
  }))
}

async function fetchPulls(repo, pulls, branches) {
  const refs = [...new Set(branches)].map((b) => `+refs/heads/${b}:refs/remotes/origin/${b}`)
  for (const pr of pulls) refs.push(`+refs/pull/${pr.number}/head:${headRef(pr.number)}`)
  await git(repo.path, ['fetch', '--quiet', 'origin', ...refs])
}

/** The pull request's own change: from where it left its base to its head. */
async function changeOf(repo, pr) {
  const head = headRef(pr.number)
  const from = await git(repo.path, ['merge-base', `origin/${pr.base}`, head])
  const files = (await git(repo.path, ['diff', '--name-only', from, head])).split('\n').filter(Boolean)
  return { from, head, files }
}

/** Where one pull request stands against `onto`: already there, applies cleanly, or not. */
async function standing(repo, pr, change, onto) {
  const patch = (await runAsync('git', ['diff', '--binary', change.from, change.head], { cwd: repo.path })).stdout
  if (patch && (await patchFits(repo, patch, `origin/${onto}`, true))) return { has: 'has', fits: false }
  let has = null
  const locks = change.files.filter((f) => /(^|\/)package-lock\.json$/.test(f))
  if (pr.ecosystem === 'npm_and_yarn' && locks.length && pr.updates.length) {
    const verdicts = []
    for (const lock of locks) {
      const [before, after, now] = await Promise.all([showJson(repo, change.from, lock), showJson(repo, change.head, lock), showJson(repo, `origin/${onto}`, lock)])
      if (!after || !now) continue
      for (const u of pr.updates) verdicts.push(lockHas(before, after, now, u))
    }
    if (verdicts.length) has = verdicts.every((v) => v === 'gone') ? 'gone' : verdicts.every((v) => v !== 'older') ? 'has' : null
  }
  return { has, fits: !has && Boolean(patch) && (await patchFits(repo, patch, `origin/${onto}`, false)) }
}

/** Open security alerts by package, for marking security updates. Empty when they cannot be read. */
async function alertsByPackage(repo) {
  const out = await runAsync('gh', ['api', `repos/${repo.name}/dependabot/alerts?state=open&per_page=100`], { cwd: repo.path, timeoutMs: 60_000 })
  const map = new Map()
  if (!out.ok) return map
  try {
    for (const a of JSON.parse(out.stdout)) {
      const name = a.dependency?.package?.name
      if (!name) continue
      const list = map.get(name) || []
      list.push({ severity: a.security_advisory?.severity || '', patched: a.security_vulnerability?.first_patched_version?.identifier || '', summary: a.security_advisory?.summary || '', url: a.html_url })
      map.set(name, list)
    }
  } catch {
    // no alerts then
  }
  return map
}

const RANK = { low: 1, medium: 2, high: 3, critical: 4 }

/** Everything the Dependabot panel shows. `rs` is the release settings, or null. */
export async function dependabotOverview(repo, rs, pipelineBase) {
  const into = rs?.promoteFrom || null
  const production = rs?.production || null
  const pulls = await openPulls(repo)
  if (!pulls.length) return { into, production, pulls: [] }
  await fetchPulls(repo, pulls, [...pulls.map((p) => p.base), ...(into ? [into] : [])])
  const alerts = await alertsByPackage(repo)
  const { jobs } = releaseRecords(repo.name)
  const deps = jobs.filter((j) => j.kind === 'deps')
  const out = []
  for (const pr of pulls) {
    const row = { ...pr, security: null, has: null, fits: null, files: [], error: '' }
    // A security update fixes an open alert: the alert's patched version is at most the new one.
    for (const u of pr.updates) {
      for (const a of alerts.get(u.name) || []) {
        if (a.patched && compareVersions(a.patched, u.to) > 0) continue
        if (!row.security || (RANK[a.severity] || 0) > (RANK[row.security.severity] || 0)) row.security = { severity: a.severity, summary: a.summary, url: a.url }
      }
    }
    try {
      const change = await changeOf(repo, pr)
      row.files = change.files
      if (into) Object.assign(row, await standing(repo, pr, change, into))
    } catch (error) {
      row.error = error.message.split('\n')[0]
    }
    // What happened the last time it was brought over, when that did not work.
    const last = deps.find((j) => (j.prs || []).includes(pr.number) && !['starting', 'running'].includes(j.status))
    const missed = last?.skipped?.find((s) => s.number === pr.number)
    if (missed) row.lastAttempt = { job: last.id, why: missed.why, at: last.finishedAt }
    row.busy = deps.some((j) => ['starting', 'running'].includes(j.status) && (j.prs || []).includes(pr.number))
    out.push(row)
  }
  // A story is only any use when the pipeline's agents work on the branch the bump belongs on.
  return { into, production, storyOk: !into || pipelineBase === into, pipelineBase, pulls: out }
}

/** Closes one with a comment saying why. */
export async function closePull(repo, number, why) {
  const pulls = await openPulls(repo)
  if (!pulls.some((p) => p.number === number)) throw new Error(`#${number} is not an open Dependabot pull request.`)
  await gh(repo.path, ['pr', 'close', String(number), '--delete-branch', '--comment', `${why} Closed from agent-pipeline.`])
}

/** A story for an update that could not be brought over by itself, for an agent to do with the checks running. */
export async function storyFor(repo, number, into) {
  const pr = (await openPulls(repo)).find((p) => p.number === number)
  if (!pr) throw new Error(`#${number} is not an open Dependabot pull request.`)
  const where = pr.dir != null ? ` in /${pr.dir}` : ''
  const names = pr.updates.map((u) => u.name).join(', ') || 'the dependencies'
  const body = [
    `Dependabot's #${number} (${pr.title}) could not be applied to \`${into}\` as it is, so make the same update there by hand.`,
    '',
    '## Acceptance criteria',
    ...(pr.updates.length ? pr.updates.map((u) => `- [ ] \`${u.name}\` is at \`${u.to}\` or newer${where}, in the manifest and the lockfile`) : [`- [ ] The update from #${number} is made${where}`]),
    '- [ ] Every check passes with the new versions',
    '',
    '## Notes',
    `Dependabot's pull request: ${pr.url}. Close it once this is merged.`,
    '',
    '_Made from the agent-pipeline Dependabot panel._'
  ].join('\n')
  const create = (labels) => gh(repo.path, ['issue', 'create', '--title', `Update ${names}${where}`, '--body-file', '-', ...labels.flatMap((l) => ['--label', l])], body)
  try {
    return { url: await create(['story']) }
  } catch {
    return { url: await create([]) }
  }
}

/**
 * The job behind Bring to dev: each pull request's change onto `into`'s head in a
 * worktree of its own, then one push (the repo's pre-push hook runs, holding the
 * checks lock) and one pull request into `into`. The originals are closed with a
 * link to it. A pull request that cannot be brought is left open and reported.
 */
export async function bringOver({ repo, cfg, rs, job, sha, say, stage, exec, cancelledNow }) {
  const into = rs.promoteFrom
  stage('reading the pull requests')
  const all = await openPulls(repo)
  const pulls = job.prs.map((n) => all.find((p) => p.number === n)).filter(Boolean)
  const skipped = job.prs.filter((n) => !pulls.some((p) => p.number === n)).map((n) => ({ number: n, why: 'It is no longer open.' }))
  await fetchPulls(repo, pulls, [...pulls.map((p) => p.base), into])
  const worktree = worktreeOf(repo, cfg, 'dependabot')
  stage(`checking out ${into} at ${sha.slice(0, 7)}`)
  await checkoutAt(repo, worktree, sha)

  const brought = []
  for (const pr of pulls) {
    if (cancelledNow()) break
    stage(`applying #${pr.number}`)
    say(`#${pr.number}: ${pr.title}`)
    try {
      const change = await changeOf(repo, pr)
      const where = await standing(repo, pr, change, into)
      if (where.has) {
        skipped.push({ number: pr.number, why: where.has === 'gone' ? `${into} no longer uses it.` : `${into} already has it.` })
        say(`#${pr.number}: ${into} already has it; nothing to bring.`)
        continue
      }
      const picked = await runAsync('git', ['cherry-pick', '-x', `${change.from}..${change.head}`], { cwd: worktree })
      if (picked.ok) {
        brought.push({ ...pr, how: 'its own commit' })
        say(`#${pr.number}: cherry-picked.`)
        continue
      }
      say(`#${pr.number}: its commit does not apply to ${into}:\n${picked.out.trim()}`)
      await runAsync('git', ['cherry-pick', '--abort'], { cwd: worktree })
      if (pr.ecosystem !== 'npm_and_yarn' || !pr.updates.length) throw new Error(`Its commit does not apply to ${into}, and only npm updates can be made again here.`)
      const done = await remake({ worktree, pr, change, exec, say })
      if (!done.ok) throw new Error(done.why)
      brought.push({ ...pr, how: 'made again with npm' })
    } catch (error) {
      await runAsync('git', ['reset', '--hard', 'HEAD'], { cwd: worktree })
      await runAsync('git', ['clean', '-fd'], { cwd: worktree })
      skipped.push({ number: pr.number, why: error.message.split('\n')[0] })
      say(`#${pr.number}: not brought: ${error.message}`)
    }
  }
  const failedList = () => skipped.filter((s) => !/already has it|no longer uses it|no longer open/.test(s.why)).map((s) => `#${s.number}`)
  const closeHad = async () => {
    // Ones the branch already has are closed too: there is nothing left for them to do.
    for (const s of skipped.filter((x) => /already has it|no longer uses it/.test(x.why))) {
      await gh(repo.path, ['pr', 'close', String(s.number), '--delete-branch', '--comment', `${into} ${/no longer/.test(s.why) ? 'no longer uses this dependency' : 'already has this version or a newer one'}. Closed from agent-pipeline.`]).catch((e) => say(e.message))
    }
  }
  if (cancelledNow()) return { ok: false, failed: [], record: { skipped } }
  if (!brought.length) {
    await closeHad()
    return { ok: failedList().length === 0, failed: failedList(), summary: skipped.map((s) => `#${s.number}: ${s.why}`).join(' '), record: { skipped } }
  }

  // The pre-push hook runs the repo's checks, so the worktree needs its dependencies.
  for (const command of rs.gate.setup) {
    stage(`setting up: ${command}`)
    if (!(await exec(command, { cwd: worktree, timeoutMinutes: 30 }))) return { ok: false, failed: [`setup: ${command}`], record: { skipped } }
  }
  const branch = `dependabot-to-${into}/${new Date().toISOString().slice(0, 10)}-${sha.slice(0, 7)}-${Date.now().toString(36).slice(-4)}`
  stage('pushing (the repo’s pre-push hook runs its checks)')
  const pushed = await checksLock(repo.name, () => exec(`git push origin HEAD:refs/heads/${branch}`, { cwd: worktree, timeoutMinutes: 45 }), () => stage('pushing: waiting for the checks lock'))
  if (!pushed) return { ok: false, failed: ['the push (see the pre-push hook above)'], record: { skipped } }

  stage('opening the pull request')
  const names = brought.flatMap((p) => p.updates.map((u) => u.name))
  const title = brought.length === 1 ? brought[0].title : `chore(deps): Bump ${names.length > 4 ? `${names.slice(0, 4).join(', ')} and ${names.length - 4} more` : names.join(', ').replace(/, ([^,]*)$/, ' and $1')}`
  const body = [
    `Dependabot's updates, brought to \`${into}\`: Dependabot opened them against \`${rs.production}\`, which only changes by promoting \`${into}\`.`,
    '',
    ...brought.map((p) => `- #${p.number} ${p.updates.map((u) => `\`${u.name}\` ${u.from} → ${u.to}`).join(', ') || p.title} (${p.how})`),
    ...(failedList().length ? ['', 'Not included:', ...skipped.filter((s) => failedList().includes(`#${s.number}`)).map((s) => `- #${s.number}: ${s.why}`)] : []),
    '',
    'Opened from the agent-pipeline Dependabot panel. The pre-push checks passed on this branch.'
  ].join('\n')
  const url = await gh(repo.path, ['pr', 'create', '--base', into, '--head', branch, '--title', title, '--body-file', '-'], body)
  const number = Number(url.match(/\/pull\/(\d+)/)?.[1]) || null

  stage('closing the originals')
  for (const p of brought) {
    await gh(repo.path, ['pr', 'close', String(p.number), '--delete-branch', '--comment', `Brought to \`${into}\` in #${number}: \`${rs.production}\` only changes by promoting \`${into}\`. Closed from agent-pipeline.`]).catch((e) => say(e.message))
  }
  await closeHad()
  const missed = failedList()
  return {
    ok: true,
    summary: `Opened #${number} into ${into} with ${brought.map((p) => `#${p.number}`).join(', ')}${missed.length ? `; not brought: ${missed.join(', ')}` : ''}`,
    record: { pr: number, url, brought: brought.map((p) => p.number), skipped }
  }
}

/** An npm update made again on the branch: each package to the version, through npm, then checked in the lockfile. */
async function remake({ worktree, pr, change, exec, say }) {
  const locks = change.files.filter((f) => /(^|\/)package-lock\.json$/.test(f))
  if (!locks.length) return { ok: false, why: 'It changes no package-lock.json, so it cannot be made again with npm.' }
  for (const lock of locks) {
    const dir = path.dirname(lock) === '.' ? '' : path.dirname(lock)
    const cwd = path.join(worktree, dir)
    let manifest
    try {
      manifest = JSON.parse(readFileSync(path.join(cwd, 'package.json'), 'utf8'))
    } catch {
      return { ok: false, why: `No package.json next to ${lock} on this branch.` }
    }
    for (const u of pr.updates) {
      const spec = ['dependencies', 'devDependencies', 'optionalDependencies'].map((k) => manifest[k]?.[u.name]).find(Boolean)
      // A direct dependency gets the version in package.json, as Dependabot does; one
      // further down is updated in the lockfile within the ranges that ask for it.
      const command = spec
        ? `npm install ${u.name}@${u.to} --package-lock-only --ignore-scripts --no-audit --no-fund${/^\d/.test(spec) ? ' --save-exact' : ''}`
        : `npm update ${u.name} --package-lock-only --ignore-scripts --no-audit --no-fund`
      if (!(await exec(command, { cwd, timeoutMinutes: 15 }))) return { ok: false, why: `npm could not update ${u.name} in /${dir}.` }
    }
    const now = JSON.parse(readFileSync(path.join(worktree, lock), 'utf8'))
    const before = JSON.parse((await runAsync('git', ['show', `${change.from}:${lock}`], { cwd: worktree })).stdout || '{}')
    const after = JSON.parse((await runAsync('git', ['show', `${change.head}:${lock}`], { cwd: worktree })).stdout || '{}')
    for (const u of pr.updates) {
      if (lockHas(before, after, now, u) === 'older') return { ok: false, why: `npm left ${u.name} below ${u.to} in /${dir}: something there pins it lower.` }
    }
  }
  await git(worktree, ['add', '-A', '--', ...new Set(locks.flatMap((l) => [l, path.posix.join(path.posix.dirname(l), 'package.json')]))])
  const staged = await runAsync('git', ['diff', '--cached', '--quiet'], { cwd: worktree })
  if (staged.ok) return { ok: false, why: 'npm changed nothing.' }
  const where = pr.dir != null ? ` in /${pr.dir}` : ''
  await git(worktree, ['commit', '-m', `${pr.title}\n\nDependabot's #${pr.number}, made again on this branch with npm${where}: its own commit did not apply here.`])
  say(`#${pr.number}: made again with npm.`)
  return { ok: true }
}
