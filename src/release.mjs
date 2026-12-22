// Releases: gate a deploy branch on demand, then deploy it by hand.
//
// Nothing here runs by itself. Pull requests pile up on a branch (dev, say); when
// it is time to ship, Run gate runs the repo's gate on this machine, in a clean
// worktree at the branch's exact head, and Deploy runs the deploy steps only for
// a commit the gate passed (or one with exactly the same files). Each gate or
// deploy is a job in a process of its own, unlinked from the UI server, so a
// restart does not stop it. Records: ~/.agent-pipeline/runs/<repo>/release.json,
// logs in release/<id>.log.

import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureServices, isWindows, killTree, loadRepoConfig, pidAlive, readJson, repoPaths, repos, run, runAsync, spawnUnlinked, writeJson } from './core.mjs'

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'agent-pipeline.mjs')
export const GATE_CONTEXT = 'agent-pipeline/gate'
const KEEP_JOBS = 60

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const dirOf = (name) => repoPaths(name).dir
const stateFile = (name) => path.join(dirOf(name), 'release.json')
export const jobLog = (name, id) => path.join(dirOf(name), 'release', `${String(id).replace(/[^A-Za-z0-9-]/g, '')}.log`)
const live = (status) => status === 'starting' || status === 'running'

/** The repo's `release` config with its defaults, or null when it has none. Throws on one that cannot work. */
export function releaseSettings(cfg) {
  const r = cfg?.release
  if (!r) return null
  const gate = typeof r.gate === 'string' ? { run: r.gate } : r.gate || {}
  if (!gate.run) throw new Error("release.gate needs the gate command, for example gate: 'npm test'.")
  const deploy = (r.deploy || []).map((step, i) => {
    if (!step.workflow && !step.run) throw new Error(`release.deploy step ${i + 1} needs a workflow or a run command.`)
    return { name: step.name || step.workflow || `Step ${i + 1}`, workflow: step.workflow || null, run: step.run || null, inputs: step.inputs || null, setup: step.run ? [].concat(step.setup || []) : [], timeoutMinutes: Number(step.timeoutMinutes) || 60 }
  })
  const branches = Array.isArray(r.branches) && r.branches.length ? r.branches : null
  const production = r.production || 'main'
  const promoteFrom = r.promoteFrom || null
  if (promoteFrom && promoteFrom === production) throw new Error('release.promoteFrom must be another branch than production.')
  if (promoteFrom && branches && !branches.includes(promoteFrom)) throw new Error(`release.promoteFrom (${promoteFrom}) must be one of release.branches.`)
  return {
    branches,
    production,
    // Production only ever ships what this branch has: it is promoted by merging
    // this branch into it, never gated on its own, and deployed only when its
    // files match a commit of this branch that passed the gate.
    promoteFrom,
    gate: { run: gate.run, env: gate.env || {}, setup: gate.setup || cfg.setup || [], envFile: Boolean(gate.envFile), timeoutMinutes: Number(gate.timeoutMinutes) || 90 },
    deploy,
    // Where the last deploy of a branch is read from: a workflow's last successful run on it.
    lastDeployedFrom: r.lastDeployedFrom || deploy.find((s) => s.workflow)?.workflow || null,
    status: r.status !== false
  }
}

// ---------------------------------------------------------------- records

/** Reads and rewrites release.json under a lock file: the server starts jobs, each job's process updates its own. */
function withState(name, change) {
  const file = stateFile(name)
  const lock = `${file}.lock`
  mkdirSync(path.dirname(file), { recursive: true })
  const giveUp = Date.now() + 5000
  for (;;) {
    try {
      writeFileSync(lock, String(process.pid), { flag: 'wx' })
      break
    } catch {
      let stale = true
      try {
        stale = Date.now() - statSync(lock).mtimeMs > 10_000
      } catch {
        // gone already
      }
      if (stale || Date.now() > giveUp) rmSync(lock, { force: true })
      else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25)
    }
  }
  try {
    const state = { jobs: [], deployed: {}, ...readJson(file, {}) }
    const result = change(state)
    state.jobs = state.jobs.slice(0, KEEP_JOBS)
    writeJson(file, state)
    return result
  } finally {
    rmSync(lock, { force: true })
  }
}

export const releaseRecords = (name) => ({ jobs: [], deployed: {}, ...readJson(stateFile(name), {}) })

function updateJob(name, id, patch) {
  return withState(name, (state) => {
    const job = state.jobs.find((j) => j.id === id)
    if (job) Object.assign(job, typeof patch === 'function' ? patch(job) : patch)
    return job
  })
}

// ---------------------------------------------------------------- git and GitHub

const git = async (cwd, args, timeoutMs = 5 * 60_000) => {
  const result = await runAsync('git', args, { cwd, timeoutMs })
  if (!result.ok) throw new Error(`git ${args.join(' ')} failed:\n${result.out.trim()}`)
  return result.stdout.trim()
}

const fetchBranches = (repo, branches) => git(repo.path, ['fetch', '--quiet', 'origin', ...branches.map((b) => `+refs/heads/${b}:refs/remotes/origin/${b}`)])

const treeOf = (repo, sha) => git(repo.path, ['rev-parse', `${sha}^{tree}`])

/** Posts a commit status. Best effort: a failed post is logged, never fatal. */
async function setStatus(repo, rs, sha, state, description, say = () => {}) {
  if (!rs.status) return
  const body = JSON.stringify({ state, context: GATE_CONTEXT, description: description.slice(0, 140) })
  const result = await runAsync('gh', ['api', '-X', 'POST', `repos/${repo.name}/statuses/${sha}`, '--input', '-'], { cwd: repo.path, input: body })
  if (!result.ok) say(`Could not post the "${state}" status to GitHub: ${result.out.trim().split('\n').pop()}`)
}

/**
 * The commit a branch last shipped: the later of the last successful run of the
 * deploy workflow on it and the last deploy recorded here. Null when neither is known.
 */
export async function lastDeployed(repo, rs, branch) {
  const found = []
  const ours = releaseRecords(repo.name).deployed[branch]
  if (ours) found.push({ sha: ours.sha, at: ours.at, source: 'deployed from agent-pipeline' })
  if (rs.lastDeployedFrom) {
    const out = await runAsync('gh', ['run', 'list', '--workflow', rs.lastDeployedFrom, '--branch', branch, '--status', 'success', '--limit', '1', '--json', 'headSha,createdAt,url'], { cwd: repo.path })
    const last = out.ok ? JSON.parse(out.stdout || '[]')[0] : null
    if (last) found.push({ sha: last.headSha, at: last.createdAt, source: rs.lastDeployedFrom, url: last.url })
  }
  return found.sort((a, b) => String(b.at).localeCompare(String(a.at)))[0] || null
}

/** The gate that vouches for a commit: one on this commit, or a passed one on a commit with exactly the same files. */
function gateFor(jobs, sha, tree) {
  const gates = jobs.filter((j) => j.kind === 'gate')
  const exact = gates.find((j) => j.sha === sha)
  if (exact) return { ...exact, via: 'commit' }
  const same = tree && gates.find((j) => j.status === 'passed' && j.tree === tree)
  return same ? { ...same, via: 'tree' } : null
}

/**
 * The gate that vouches for shipping `sha` from `branch`. With promoteFrom set,
 * production is vouched for only by a passed gate on the promoteFrom branch with
 * exactly the same files: nothing reaches production that was not on that branch.
 */
function vouchFor(rs, jobs, branch, sha, tree) {
  if (branch !== rs.production || !rs.promoteFrom) return gateFor(jobs, sha, tree)
  const fromGates = jobs.filter((j) => j.kind === 'gate' && j.branch === rs.promoteFrom && j.status === 'passed')
  const same = fromGates.find((j) => j.sha === sha) || fromGates.find((j) => j.tree === tree)
  return same ? { ...same, via: same.sha === sha ? 'commit' : 'tree' } : null
}

/**
 * Where production stands against the branch it is promoted from: what is waiting
 * to go, and any change production has that the branch does not (merge commits
 * left by promotions do not count; any other commit does).
 */
async function promotion(repo, rs) {
  const from = rs.promoteFrom
  const prod = rs.production
  const fromSha = await git(repo.path, ['rev-parse', `origin/${from}`])
  const waiting = await git(repo.path, ['log', '--first-parent', '--format=%h%x09%s%x09%cs', '-60', `origin/${prod}..origin/${from}`])
  const extra = await git(repo.path, ['log', '--no-merges', '--format=%h%x09%s%x09%cs', '-20', `origin/${from}..origin/${prod}`])
  const split = (log) => (log ? log.split('\n').map((l) => {
    const [short, subject, date] = l.split('\t')
    return { sha: short, subject, date }
  }) : [])
  return {
    from,
    fromSha,
    count: Number(await git(repo.path, ['rev-list', '--count', `origin/${prod}..origin/${from}`])),
    commits: split(waiting),
    extra: split(extra),
    gate: vouchFor({ ...rs, production: null }, releaseRecords(repo.name).jobs, from, fromSha, await treeOf(repo, fromSha))
  }
}

/**
 * Promote: merges the promoteFrom branch into production through a pull request
 * (one already open is reused), with a merge commit so the two histories never
 * split. Only a head that passed the gate is promoted, and never when production
 * has something of its own.
 */
export async function promote(repo, rs) {
  if (!rs.promoteFrom) throw new Error('Promotion is not set up: add release.promoteFrom to the config.')
  const { promoteFrom: from, production: prod } = rs
  await fetchBranches(repo, [from, prod])
  const p = await promotion(repo, rs)
  if (p.extra.length) throw new Error(`${prod} has ${p.extra.length} change(s) that are not on ${from} (${p.extra.map((c) => c.sha).join(', ')}). Production only ships what is on ${from}.`)
  if (!p.count) throw new Error(`${prod} already has everything on ${from}.`)
  if (p.gate?.status !== 'passed') throw new Error(`The gate has not passed on ${from}'s head (${p.fromSha.slice(0, 7)}). Run the gate on ${from} first.`)
  const gh = async (args) => {
    const result = await runAsync('gh', args, { cwd: repo.path, timeoutMs: 120_000 })
    if (!result.ok) throw new Error(`gh ${args.slice(0, 2).join(' ')} failed: ${result.out.trim().split('\n').pop()}`)
    return result.stdout.trim()
  }
  const open = JSON.parse(await gh(['pr', 'list', '--base', prod, '--head', from, '--state', 'open', '--json', 'number,url']))[0]
  let number = open?.number
  let url = open?.url
  if (!number) {
    const lines = p.commits.map((c) => `- ${c.sha} ${c.subject}`)
    const body = [
      `Promotes \`${from}\` at ${p.fromSha} to \`${prod}\`. The gate passed on this commit${p.gate.via === 'tree' ? ' (on a commit with exactly the same files)' : ''}.`,
      '',
      `${p.count} commit(s), first-parent:`,
      '',
      ...lines,
      p.count > lines.length ? `- and ${p.count - lines.length} more` : '',
      '',
      'Opened and merged from the agent-pipeline Release panel.'
    ].join('\n')
    url = await gh(['pr', 'create', '--base', prod, '--head', from, '--title', `Release ${from} ${p.fromSha.slice(0, 7)}`, '--body', body])
    number = Number(url.match(/\/pull\/(\d+)/)?.[1])
  }
  // --match-head-commit: refuse if the branch moved since the gate's commit was checked.
  await gh(['pr', 'merge', String(number), '--merge', '--match-head-commit', p.fromSha])
  await fetchBranches(repo, [from, prod])
  return { pr: number, url }
}

/** Everything the Release panel shows for each branch. Fetches the branches first. */
export async function releaseOverview(repo, rs, base) {
  const branches = rs.branches || [base]
  await fetchBranches(repo, branches)
  const { jobs } = releaseRecords(repo.name)
  const out = []
  for (const branch of branches) {
    const head = await git(repo.path, ['log', '-1', '--format=%H%x09%s%x09%cI', `origin/${branch}`]).catch(() => '')
    if (!head) {
      out.push({ branch, missing: true })
      continue
    }
    const [sha, subject, date] = head.split('\t')
    const tree = await treeOf(repo, sha)
    const last = await lastDeployed(repo, rs, branch)
    let commits = null
    let pending = null
    if (last?.sha) {
      const known = await runAsync('git', ['cat-file', '-e', `${last.sha}^{commit}`], { cwd: repo.path })
      if (known.ok) {
        pending = Number(await git(repo.path, ['rev-list', '--count', `${last.sha}..${sha}`]))
        const log = await git(repo.path, ['log', '--first-parent', '--format=%h%x09%s%x09%cs', '-60', `${last.sha}..${sha}`])
        commits = log ? log.split('\n').map((l) => {
          const [short, text, day] = l.split('\t')
          return { sha: short, subject: text, date: day, pr: Number(text.match(/\(#(\d+)\)\s*$/)?.[1] || text.match(/pull request #(\d+)/)?.[1]) || null }
        }) : []
      }
    }
    // How far the production branch is behind the branch that feeds it.
    let behind = null
    const feeder = branches.find((b) => b !== rs.production)
    if (branch === rs.production && feeder) behind = { of: feeder, count: Number(await git(repo.path, ['rev-list', '--count', `origin/${branch}..origin/${feeder}`]).catch(() => 0)) }
    const promoted = branch === rs.production && rs.promoteFrom
    out.push({
      branch,
      production: branch === rs.production,
      head: { sha, subject, date, tree },
      lastDeployed: last,
      pending,
      commits,
      behind,
      promote: promoted ? await promotion(repo, rs).catch((error) => ({ from: rs.promoteFrom, error: error.message })) : null,
      gate: vouchFor(rs, jobs, branch, sha, tree),
      busy: jobs.find((j) => j.branch === branch && live(j.status) && j.kind !== 'deps') || null
    })
  }
  return { branches: out, deploySteps: rs.deploy.map((s) => s.name), gate: rs.gate.run, promoteFrom: rs.promoteFrom, production: rs.production }
}

// ---------------------------------------------------------------- starting jobs

/** Starts a gate or a deploy of a branch in a process of its own. Returns the job. */
export async function startJob(repo, rs, kind, branch, { confirm, prs } = {}) {
  if (!(rs.branches || []).includes(branch) && rs.branches) throw new Error(`${branch} is not one of this repo's release branches.`)
  if (kind === 'deploy') {
    if (!rs.deploy.length) throw new Error('The config gives no deploy steps (release.deploy).')
    if (branch === rs.production && !confirm) throw new Error('Deploying production needs confirming.')
    await fetchBranches(repo, [branch])
    const sha = await git(repo.path, ['rev-parse', `origin/${branch}`])
    const gate = vouchFor(rs, releaseRecords(repo.name).jobs, branch, sha, await treeOf(repo, sha))
    if (gate?.status !== 'passed') {
      throw new Error(branch === rs.production && rs.promoteFrom
        ? `${branch} (${sha.slice(0, 7)}) does not have exactly the files of a ${rs.promoteFrom} commit that passed the gate. Promote ${rs.promoteFrom} first.`
        : `The gate has not passed on ${branch}'s head (${sha.slice(0, 7)}). Run the gate first.`)
    }
  } else if (kind === 'gate') {
    if (branch === rs.production && rs.promoteFrom) throw new Error(`${branch} is not gated on its own: gate ${rs.promoteFrom}, then promote it.`)
  } else if (kind === 'deps') {
    // Bring Dependabot pull requests to the promoteFrom branch (src/dependabot.mjs).
    if (!rs.promoteFrom) throw new Error('Bringing updates over needs release.promoteFrom: the branch they belong on.')
    if (branch !== rs.promoteFrom) throw new Error(`Updates are brought to ${rs.promoteFrom}.`)
    if (!Array.isArray(prs) || !prs.length || !prs.every(Number.isInteger)) throw new Error('Which pull requests?')
  } else throw new Error('Unknown job.')
  // A gate or deploy holds its branch; bringing updates over only excludes another of its kind.
  const job = withState(repo.name, (state) => {
    const busy = state.jobs.find((j) => j.branch === branch && live(j.status) && (j.kind === 'deps') === (kind === 'deps'))
    if (busy) throw new Error(busy.kind === 'deps' ? 'Updates are already being brought over.' : `A ${busy.kind} of ${branch} is already running.`)
    const entry = { id: `${Date.now().toString(36)}-${kind}`, kind, branch, status: 'starting', createdAt: new Date().toISOString(), ...(kind === 'deps' ? { prs } : {}) }
    state.jobs.unshift(entry)
    return entry
  })
  try {
    const pid = await spawnUnlinked(process.execPath, [BIN, 'release-run', '--repo', repo.path, '--job', job.id], { cwd: repo.path })
    updateJob(repo.name, job.id, { pid })
  } catch (error) {
    updateJob(repo.name, job.id, { status: 'error', finishedAt: new Date().toISOString(), summary: `Did not start: ${error.message}` })
    throw error
  }
  return job
}

/** Asks a running job to stop. */
export function cancelJob(repo, id) {
  const job = updateJob(repo.name, id, (j) => (live(j.status) ? { cancel: true } : {}))
  if (!job) throw new Error('No such job.')
}

/** Jobs whose process is gone without finishing (the computer slept, or it was killed). */
export async function reconcileJobs(repo, rs) {
  const lost = []
  withState(repo.name, (state) => {
    for (const job of state.jobs.filter((j) => live(j.status))) {
      const young = Date.now() - new Date(job.createdAt).getTime() < 20_000
      if (young || pidAlive(Number(job.pid))) continue
      Object.assign(job, { status: 'error', finishedAt: new Date().toISOString(), stage: '', summary: 'Its process stopped before it finished. Start it again.' })
      lost.push(job)
    }
  })
  for (const job of lost) if (job.kind === 'gate' && job.sha && rs) await setStatus(repo, rs, job.sha, 'error', 'The gate stopped before it finished.')
}

// ---------------------------------------------------------------- running a job

/** On Windows `bash` from cmd.exe is WSL's; a gate written for Git Bash wants Git's. */
let gitBashPath
function forShell(command) {
  if (!isWindows || !/^(bash|sh)\s/.test(command)) return command
  if (gitBashPath === undefined) {
    gitBashPath = null
    const where = run('where', ['git'])
    for (const exe of where.ok ? where.stdout.split(/\r?\n/).filter(Boolean) : []) {
      const bash = path.resolve(path.dirname(exe), '..', 'bin', 'bash.exe')
      if (existsSync(bash)) {
        gitBashPath = bash
        break
      }
    }
  }
  return gitBashPath ? command.replace(/^(bash|sh)/, `"${gitBashPath}"`) : command
}

/** The env file for the gate's worktree, only when the config asks for it: the repo's, with its worktreeEnv overrides. */
function writeEnvFile(repo, cfg, worktree) {
  if (!cfg.envFile) return {}
  const source = path.join(repo.path, cfg.envFile)
  if (!existsSync(source)) throw new Error(`release.gate.envFile is on, but ${cfg.envFile} does not exist in the main checkout.`)
  let text = readFileSync(source, 'utf8')
  const env = {}
  for (const m of text.matchAll(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/gm)) env[m[1]] = m[2].trim().replace(/^(['"])(.*)\1$/, '$2')
  const overrides = typeof cfg.worktreeEnv === 'function' ? cfg.worktreeEnv({ repoDir: repo.path, worktree, env }) : cfg.worktreeEnv
  for (const [key, value] of Object.entries(overrides || {})) {
    const line = `${key}="${value}"`
    const existing = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=.*$`, 'm')
    text = existing.test(text) ? text.replace(existing, () => line) : `${text.trimEnd()}\n${line}\n`
  }
  writeFileSync(path.join(worktree, cfg.envFile), text)
  return env
}

/** The lock the runner's checks take: a gate shares their ports and test databases, and its worktree is single. */
export async function checksLock(name, task, waiting) {
  const file = path.join(dirOf(name), 'checks.lock')
  let told = false
  for (;;) {
    try {
      writeFileSync(file, String(process.pid), { flag: 'wx' })
      break
    } catch {
      if (!pidAlive(Number(readJson(file, 0)))) rmSync(file, { force: true })
      else {
        if (!told) waiting()
        told = true
        await sleep(3000)
      }
    }
  }
  try {
    return await task()
  } finally {
    rmSync(file, { force: true })
  }
}

const took = (ms) => (ms < 90_000 ? `${Math.round(ms / 1000)}s` : `${Math.round(ms / 60_000)}m`)
export const stripAnsi = (text) => String(text).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')

export function logTail(file, lines = 400) {
  try {
    return stripAnsi(readFileSync(file, 'utf8').slice(-300_000)).trim().split('\n').slice(-lines).join('\n')
  } catch {
    return ''
  }
}

/**
 * The names of the failed steps, when the gate prints them as a list after "N failed"
 * (scripts/ci-local.sh does). Only output from `from` on is read.
 */
function failedSteps(file, from) {
  const text = stripAnsi(readFileSync(file, 'utf8').slice(from).slice(-20_000))
  const block = [...text.matchAll(/\d+ failed[^\n]*\n((?:[ \t]+- .+\r?\n?)+)/g)].pop()
  return block ? block[1].split('\n').map((l) => l.replace(/^\s*-\s*/, '').trim()).filter(Boolean) : ['the gate']
}

/** Runs one job; started by `agent-pipeline release-run`. */
export async function runJob(repoDir, id) {
  const repo = repos().find((r) => path.resolve(r.path) === path.resolve(repoDir))
  if (!repo) throw new Error(`${repoDir} is not a registered repo.`)
  const job = updateJob(repo.name, id, { status: 'running', pid: process.pid, startedAt: new Date().toISOString(), stage: 'starting', log: `${id}.log` })
  if (!job) throw new Error(`No job ${id}.`)
  const logFile = jobLog(repo.name, id)
  mkdirSync(path.dirname(logFile), { recursive: true })
  writeFileSync(logFile, '')
  const say = (line) => appendFileSync(logFile, `\n[agent-pipeline] ${line}\n`)
  const stage = (text) => updateJob(repo.name, id, { stage: text })
  const started = Date.now()

  let child = null
  let cancelled = false
  let onCancel = () => {}
  const watcher = setInterval(() => {
    const now = releaseRecords(repo.name).jobs.find((j) => j.id === id)
    if (now?.cancel && !cancelled) {
      cancelled = true
      say('Cancelled.')
      if (child) killTree(child.pid)
      onCancel()
    }
  }, 2000)

  // A command with its output appended to the log as it comes, so the UI can show it
  // live. The output is piped through here rather than the log handed to the child:
  // Git Bash writes to a shared file at its own offset, and other processes writing
  // the same file overwrote its lines (ci-local.sh's step names and summary vanished).
  const exec = (command, { cwd, env = {}, timeoutMinutes = 20 }) =>
    new Promise((resolve) => {
      if (cancelled) return resolve(false)
      say(`$ ${command}`)
      child = spawn(forShell(command), { cwd, shell: true, windowsHide: true, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
      const write = (chunk) => appendFileSync(logFile, chunk)
      child.stdout.on('data', write)
      child.stderr.on('data', write)
      const timer = setTimeout(() => {
        say(`Timed out after ${timeoutMinutes} minutes.`)
        killTree(child.pid)
      }, timeoutMinutes * 60_000)
      child.on('error', (error) => say(error.message))
      child.on('close', (code) => {
        clearTimeout(timer)
        child = null
        resolve(code === 0)
      })
    })

  let cfg
  let rs
  try {
    cfg = await loadRepoConfig(repo.path)
    rs = releaseSettings(cfg)
    if (!rs) throw new Error('Release is not set up in the config any more.')
    await fetchBranches(repo, [job.branch])
    const sha = await git(repo.path, ['rev-parse', `origin/${job.branch}`])
    const tree = await treeOf(repo, sha)
    updateJob(repo.name, id, { sha, tree })
    const last = await lastDeployed(repo, rs, job.branch)
    const facts = { branch: job.branch, sha, lastDeployed: last?.sha || null, repoDir: repo.path }

    const result = job.kind === 'gate'
      ? await gate({ repo, cfg, rs, id, sha, facts, say, stage, exec, logFile, cancelledNow: () => cancelled })
      : job.kind === 'deps'
        ? await (await import('./dependabot.mjs')).bringOver({ repo, cfg, rs, job, sha, say, stage, exec, cancelledNow: () => cancelled })
        : await deploy({ repo, cfg, rs, id, sha, tree, facts, say, stage, exec, cancelledNow: () => cancelled, setOnCancel: (fn) => (onCancel = fn) })

    const summary = cancelled ? 'Cancelled.' : `${result.ok ? 'Passed' : 'Failed'}${result.failed?.length ? `: ${result.failed.join(', ')}` : ''} in ${took(Date.now() - started)}`
    const status = cancelled ? 'cancelled' : result.ok ? 'passed' : 'failed'
    const said = job.kind === 'deploy' && result.ok ? `Deployed in ${took(Date.now() - started)}` : !cancelled && result.summary ? result.summary : summary
    updateJob(repo.name, id, { status, stage: '', finishedAt: new Date().toISOString(), summary: said, failed: result.failed || [], ...(result.record || {}) })
    if (job.kind === 'gate') await setStatus(repo, rs, sha, status === 'passed' ? 'success' : status === 'failed' ? 'failure' : 'error', status === 'cancelled' ? 'Gate cancelled.' : `Gate ${summary.toLowerCase()} on ${os.hostname()}`, say)
    if (job.kind === 'deploy' && status === 'passed') withState(repo.name, (state) => (state.deployed[job.branch] = { sha, at: new Date().toISOString() }))
  } catch (error) {
    say(error.message)
    const now = updateJob(repo.name, id, { status: 'error', stage: '', finishedAt: new Date().toISOString(), summary: error.message.split('\n')[0] })
    if (job.kind === 'gate' && now?.sha && rs) await setStatus(repo, rs, now.sha, 'error', `The gate could not run: ${error.message.split('\n')[0]}`, say)
  } finally {
    clearInterval(watcher)
  }
}

export const worktreeOf = (repo, cfg, name) => path.join(path.resolve(repo.path, cfg.worktreeRoot || `../${path.basename(repo.path)}-agents`), name)

/** A worktree of its own at exactly `sha`. Installed dependencies (ignored files) stay between uses; everything tracked is reset. */
export async function checkoutAt(repo, worktree, sha) {
  if (!existsSync(path.join(worktree, '.git'))) {
    rmSync(worktree, { recursive: true, force: true })
    run('git', ['worktree', 'prune'], { cwd: repo.path })
    mkdirSync(path.dirname(worktree), { recursive: true })
    await git(repo.path, ['worktree', 'add', '--detach', worktree, sha])
  } else {
    await git(worktree, ['checkout', '--detach', '--force', sha])
    await git(worktree, ['reset', '--hard', sha])
    await git(worktree, ['clean', '-fd'])
  }
}

/** The gate: the branch's head in a clean worktree, set up, then the gate command, holding the checks lock. */
async function gate({ repo, cfg, rs, sha, facts, say, stage, exec, logFile, cancelledNow }) {
  await setStatus(repo, rs, sha, 'pending', `Gate running on ${os.hostname()}`, say)
  return checksLock(
    repo.name,
    async () => {
      stage('preparing the worktree')
      const worktree = worktreeOf(repo, cfg, 'gate')
      say(`${facts.branch} at ${sha}, in ${worktree}${facts.lastDeployed ? `; last deployed ${facts.lastDeployed}` : ''}`)
      await checkoutAt(repo, worktree, sha)
      // Clean by default: no env file, so the main checkout's real credentials stay out.
      const sourceEnv = rs.gate.envFile ? writeEnvFile(repo, cfg, worktree) : {}
      if (!rs.gate.envFile && cfg.envFile) rmSync(path.join(worktree, cfg.envFile), { force: true })
      const all = { ...facts, worktree, env: sourceEnv }
      const env = {
        CI: 'true',
        AGENT_PIPELINE_BRANCH: facts.branch,
        AGENT_PIPELINE_SHA: sha,
        ...(facts.lastDeployed ? { AGENT_PIPELINE_LAST_DEPLOYED: facts.lastDeployed } : {}),
        ...(typeof rs.gate.env === 'function' ? rs.gate.env(all) : rs.gate.env)
      }

      stage('setup')
      await ensureServices(cfg, worktree, say)
      for (const step of rs.gate.setup) {
        const command = typeof step === 'function' ? step(all) : step
        if (!(await exec(command, { cwd: worktree, env, timeoutMinutes: 20 }))) {
          if (cancelledNow()) return { ok: false }
          throw new Error(`Setup step \`${command}\` failed.`)
        }
      }
      stage('gate')
      const from = statSync(logFile).size
      const command = typeof rs.gate.run === 'function' ? rs.gate.run(all) : rs.gate.run
      const ok = await exec(command, { cwd: worktree, env, timeoutMinutes: rs.gate.timeoutMinutes })
      return ok || cancelledNow() ? { ok } : { ok: false, failed: failedSteps(logFile, from) }
    },
    () => stage("waiting for the runner's checks or another gate")
  )
}

/** The deploy steps, one after another; a workflow step is dispatched and followed to its end. */
async function deploy({ repo, cfg, rs, id, sha, tree, facts, say, stage, exec, cancelledNow, setOnCancel }) {
  // The branch may have moved since the button was pressed: the gate must vouch for what ships.
  const vouch = vouchFor(rs, releaseRecords(repo.name).jobs, facts.branch, sha, tree)
  if (vouch?.status !== 'passed') {
    throw new Error(facts.branch === rs.production && rs.promoteFrom
      ? `${facts.branch} is now at ${sha.slice(0, 7)}, which does not match a ${rs.promoteFrom} commit that passed the gate.`
      : `${facts.branch} is now at ${sha.slice(0, 7)}, which the gate has not passed. Run the gate again.`)
  }
  say(`Deploying ${facts.branch} at ${sha}; the gate passed on ${vouch.via === 'commit' ? 'this commit' : `${vouch.sha?.slice(0, 7)} on ${vouch.branch}, which has exactly the same files`}.`)
  const steps = []
  let prepared = false
  const record = () => updateJob(repo.name, id, { steps })
  // A step that already shipped this very commit is not run again: after a failed
  // deploy, pressing Deploy again picks up where it stopped.
  const before = releaseRecords(repo.name).jobs.filter((j) => j.kind === 'deploy' && j.id !== id && j.sha === sha)
  const shipped = new Set(before.flatMap((j) => (j.steps || []).filter((s) => s.status === 'passed' || s.status === 'skipped').map((s) => s.name)))
  for (const step of rs.deploy) {
    if (cancelledNow()) return { ok: false }
    if (shipped.has(step.name)) {
      say(`${step.name}: already deployed ${sha.slice(0, 7)} in an earlier run; skipped.`)
      steps.push({ name: step.name, status: 'skipped' })
      record()
      continue
    }
    const entry = { name: step.name, status: 'running' }
    steps.push(entry)
    record()
    stage(step.name)
    let ok
    if (step.workflow) ok = await dispatch({ repo, step, entry, facts, sha, say, stage, record, cancelledNow, setOnCancel })
    else {
      // From the commit being shipped, never the main checkout: that can be any
      // branch, any age, with work of yours in it.
      const worktree = worktreeOf(repo, cfg, 'deploy')
      if (!prepared) {
        stage(`${step.name}: preparing the worktree`)
        say(`Steps run from ${sha} in ${worktree}.`)
        await checkoutAt(repo, worktree, sha)
        prepared = true
      }
      const env = { AGENT_PIPELINE_BRANCH: facts.branch, AGENT_PIPELINE_SHA: sha }
      const all = { ...facts, worktree }
      for (const before of step.setup) {
        const command = typeof before === 'function' ? before(all) : before
        stage(`${step.name}: setup`)
        if (!(ok = await exec(command, { cwd: worktree, env, timeoutMinutes: 20 }))) break
      }
      if (ok !== false) {
        stage(step.name)
        const command = typeof step.run === 'function' ? step.run(all) : step.run
        ok = await exec(command, { cwd: worktree, env, timeoutMinutes: step.timeoutMinutes })
      }
    }
    entry.status = cancelledNow() ? 'cancelled' : ok ? 'passed' : 'failed'
    record()
    if (!ok) return { ok: false, failed: [step.name] }
  }
  return { ok: true }
}

/** Starts a workflow on the branch and follows its run until it ends. */
async function dispatch({ repo, step, entry, facts, sha, say, stage, record, cancelledNow, setOnCancel }) {
  const list = async () => {
    const out = await runAsync('gh', ['run', 'list', '--workflow', step.workflow, '--branch', facts.branch, '--event', 'workflow_dispatch', '--limit', '10', '--json', 'databaseId,headSha,url,createdAt'], { cwd: repo.path })
    return out.ok ? JSON.parse(out.stdout || '[]') : []
  }
  const before = new Set((await list()).map((r) => r.databaseId))
  const inputs = typeof step.inputs === 'function' ? step.inputs(facts) : step.inputs || {}
  const args = ['workflow', 'run', step.workflow, '--ref', facts.branch, ...Object.entries(inputs).flatMap(([k, v]) => ['-f', `${k}=${v}`])]
  say(`$ gh ${args.join(' ')}`)
  const started = await runAsync('gh', args, { cwd: repo.path })
  if (!started.ok) {
    say(started.out.trim())
    return false
  }
  let runInfo = null
  for (let i = 0; i < 30 && !runInfo; i++) {
    await sleep(3000)
    runInfo = (await list()).find((r) => !before.has(r.databaseId)) || null
  }
  if (!runInfo) {
    say('The workflow was started, but its run did not show up within 90 seconds. Check it on GitHub.')
    return false
  }
  Object.assign(entry, { url: runInfo.url, runId: runInfo.databaseId })
  record()
  say(`Run ${runInfo.url}`)
  if (runInfo.headSha !== sha) say(`Note: the run is on ${runInfo.headSha.slice(0, 7)}, not ${sha.slice(0, 7)}: the branch moved while this started.`)
  setOnCancel(() => runAsync('gh', ['run', 'cancel', String(runInfo.databaseId)], { cwd: repo.path }))
  const until = Date.now() + step.timeoutMinutes * 60_000
  let lastLine = ''
  while (Date.now() < until) {
    await sleep(10_000)
    const out = await runAsync('gh', ['run', 'view', String(runInfo.databaseId), '--json', 'status,conclusion,jobs'], { cwd: repo.path })
    if (!out.ok) continue
    const view = JSON.parse(out.stdout)
    const doing = (view.jobs || []).flatMap((j) => (j.steps || []).filter((s) => s.status === 'in_progress').map((s) => `${j.name}: ${s.name}`))
    const line = doing[0] || view.status
    if (line !== lastLine) {
      say(line)
      stage(`${step.name}: ${line}`)
      lastLine = line
    }
    if (view.status === 'completed') {
      say(`${step.workflow} finished: ${view.conclusion}`)
      return view.conclusion === 'success'
    }
    // Cancelling asked GitHub to cancel the run; the loop ends when it reports completed.
  }
  say(`Still running after ${step.timeoutMinutes} minutes; stopped following it. Check it on GitHub.`)
  return false
}

/** For the UI: the repo's jobs, newest first. */
export function releaseState(name, entry) {
  return {
    enabled: Boolean(entry?.rs),
    // The development branch production is promoted from: where updates aimed at production are brought.
    promoteFrom: entry?.rs?.promoteFrom || null,
    error: entry?.error || null,
    jobs: releaseRecords(name).jobs.slice(0, 20)
  }
}
