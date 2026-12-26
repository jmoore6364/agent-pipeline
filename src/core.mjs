// Shared pieces: where state lives, settings, the spend ledger, the list of
// repos, and helpers for running commands and talking to GitHub.

import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

/** All state lives here, outside the repos the pipeline works on. */
export const HOME = process.env.AGENT_PIPELINE_HOME || path.join(os.homedir(), '.agent-pipeline')
export const CONFIG_NAME = 'agent-pipeline.config.mjs'
export const isWindows = process.platform === 'win32'

/**
 * Crew agents comment on issues through the owner's own GitHub login, so their
 * comments carry a hidden marker saying which agent wrote them and what for: a
 * `note` is advice for the pipeline's agents, a `comment` is for people. Without
 * it the pipeline would read them as the owner's notes, which override the story.
 */
export const crewMark = (kind, agentId) => `<!-- agent-pipeline crew-${kind === 'note' ? 'note' : 'comment'}: ${String(agentId).replace(/[^\w-]/g, '')} -->`

/** Who in the crew wrote an issue comment, and whether it is a note for the agents; null for anyone else. */
export function crewComment(body = '') {
  const m = /<!-- agent-pipeline crew-(note|comment): ([\w-]+) -->/.exec(body)
  if (m) return { kind: m[1], agent: m[2] }
  // Comments from before the marker ended with this line.
  const legacy = /\n_From the (.+?) agent\._\s*$/.exec(body)
  return legacy ? { kind: 'comment', agent: legacy[1] } : null
}

/** A crew comment's text without the marker and the signature line. */
export const crewCommentText = (body = '') =>
  body
    .replace(/<!-- agent-pipeline crew-(note|comment): [\w-]+ -->/g, '')
    .replace(/\n_(From the .+? agent|A note for the pipeline's agents from .+?)\._?[^\n]*\s*$/, '')
    .trim()

export function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

export function writeJson(file, data) {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(data, null, 2))
}

// ---------------------------------------------------------------- processes

/**
 * Runs a command and returns { ok, code, out, stdout }.
 * With `shell: true` the command is one string, as written in a repo's config.
 */
export function run(cmd, cmdArgs = [], opts = {}) {
  const result = spawnSync(cmd, cmdArgs, {
    cwd: opts.cwd,
    env: { ...(opts.baseEnv || process.env), ...opts.env },
    input: opts.input,
    encoding: 'utf8',
    shell: Boolean(opts.shell),
    windowsHide: true,
    maxBuffer: 256 * 1024 * 1024,
    timeout: opts.timeoutMs
  })
  const out = `${result.stdout || ''}${result.stderr || ''}${result.error ? `\n${result.error.message}` : ''}`
  return { ok: result.status === 0, code: result.status, out, stdout: result.stdout || '' }
}

/**
 * On Windows `bash` from cmd.exe is WSL's, which has none of the tools a repo's
 * scripts expect. A command that starts with bash or sh gets Git's instead.
 */
let gitBashPath
export function forShell(command) {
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

const children = new Set()

/**
 * Like `run`, but does not block: agents, setup steps and checks for several
 * stories run at the same time. Resolves to the same { ok, code, out, stdout }.
 */
export function runAsync(cmd, cmdArgs = [], opts = {}) {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let failure = ''
    let timer
    let settled = false
    const finish = (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      children.delete(child)
      resolve({ ok: code === 0 && !failure, code, out: `${stdout}${stderr}${failure ? `\n${failure}` : ''}`, stdout })
    }
    const child = spawn(opts.shell ? forShell(cmd) : cmd, cmdArgs, {
      cwd: opts.cwd,
      env: { ...(opts.baseEnv || process.env), ...opts.env },
      shell: Boolean(opts.shell),
      windowsHide: true
    })
    children.add(child)
    child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk))
    child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk))
    child.on('error', (error) => {
      failure = error.message
      finish(null)
    })
    child.on('close', finish)
    child.stdin.on('error', () => {}) // the command may exit without reading its input
    child.stdin.end(opts.input || '')
    if (opts.timeoutMs) {
      timer = setTimeout(() => {
        failure = `Timed out after ${Math.round(opts.timeoutMs / 60000)} minutes.`
        killTree(child.pid)
      }, opts.timeoutMs)
    }
  })
}

/** Kills everything `runAsync` started that is still going. For when the runner exits. */
export function killChildren() {
  for (const child of children) if (child.pid) killTree(child.pid)
}

export const tail = (text, lines = 60) => String(text).trim().split('\n').slice(-lines).join('\n')

export function must(cmd, cmdArgs, opts) {
  const result = run(cmd, cmdArgs, opts)
  if (!result.ok) throw new Error(`${cmd} ${cmdArgs.join(' ')} failed:\n${tail(result.out)}`)
  return result.stdout.trim()
}

export function pidAlive(pid) {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Kills a process and everything it started (the agent CLI, a build, a test run). */
export function killTree(pid) {
  if (isWindows) run('taskkill', ['/PID', String(pid), '/T', '/F'])
  else run('pkill', ['-TERM', '-P', String(pid)]), run('kill', ['-TERM', String(pid)])
}

/**
 * Starts a long-running process that is no child of this one, and resolves to its pid.
 * Detaching is not enough: stopping the UI server's process tree (taskkill /T, or
 * Claude Code freeing memory) also kills detached children. A short-lived launcher
 * starts the process and exits, so nothing links it to the server any more.
 * With `errFile`, the process's stderr goes to that file, so a failure at launch can be read back.
 */
export function spawnUnlinked(command, commandArgs, { cwd, errFile } = {}) {
  const launcher = `
    const { spawn } = require('node:child_process')
    const { openSync } = require('node:fs')
    const [errFile, command, ...args] = JSON.parse(process.argv[1])
    const stdio = errFile ? ['ignore', 'ignore', openSync(errFile, 'w')] : 'ignore'
    const child = spawn(command, args, { cwd: process.cwd(), detached: true, stdio, windowsHide: true })
    child.unref()
    process.stdout.write(String(child.pid))`
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', launcher, JSON.stringify([errFile || '', command, ...commandArgs])], { cwd, windowsHide: true })
    let out = ''
    let err = ''
    child.stdout.setEncoding('utf8').on('data', (chunk) => (out += chunk))
    child.stderr.setEncoding('utf8').on('data', (chunk) => (err += chunk))
    child.on('error', reject)
    child.on('close', () => (Number(out) ? resolve(Number(out)) : reject(new Error(`Could not start ${command}: ${err.trim() || 'no pid'}`))))
  })
}

// ---------------------------------------------------------------- settings

export const DEFAULT_SETTINGS = {
  // Sized from real runs on the default model: a plan is about $5, an
  // implementation $8, a fix round $12, a story that passes first time $16.
  stageBudgetUsd: 15, // cap for one agent stage
  storyBudgetUsd: 50, // cap for one story, all stages together
  dailyBudgetUsd: 50, // cap per calendar day, all repos together; only with an API key
  maxStoriesPerDay: 3, // stories started per calendar day, all repos together; only with an API key
  maxAgents: 3, // agents running at once, all repos together
  pollSeconds: 60,
  scoutEveryHours: 24, // how often an idle runner looks over the repo for proposals; 0: only when asked
  scoutBudgetUsd: 5, // cap for one scout run
  skillDailyUsd: 20, // what skills started by a trigger (schedule, label, event, gate) may use in a day; 0: no cap
  model: '', // empty: the CLI's default
  planModel: '', // for the planning stages; empty: same as `model`
  reviewModel: '', // for the review stage; empty: same as `model`
  useApiKey: false, // false: agents run on the Claude subscription login
  planPauseAt: 85, // on a subscription: no new batch starts once either plan window is estimated this full; 0: off
  crewPauseAt: 70, // crew agents stop waking at this much, so story work gets what is left
  crewEnabled: false // the crew wakes by itself only when this is on; Run now works either way
}

const SETTINGS_FILE = path.join(HOME, 'settings.json')

/** Read fresh every time so a change made in the UI reaches a runner that is already going. */
export function settings() {
  return { ...DEFAULT_SETTINGS, ...readJson(SETTINGS_FILE, {}) }
}

export function saveSettings(patch) {
  const next = settings()
  for (const key of ['stageBudgetUsd', 'storyBudgetUsd', 'dailyBudgetUsd', 'maxStoriesPerDay', 'pollSeconds', 'scoutEveryHours', 'scoutBudgetUsd', 'skillDailyUsd', 'planPauseAt', 'crewPauseAt']) {
    if (patch[key] === undefined) continue
    const value = Number(patch[key])
    if (!Number.isFinite(value) || value < 0) throw new Error(`${key} must be a number, 0 or more.`)
    if (/PauseAt$/.test(key) && value > 100) throw new Error(`${key} is a percentage: 0 to 100.`)
    next[key] = value
  }
  if (patch.maxAgents !== undefined) {
    const value = Number(patch.maxAgents)
    if (!Number.isInteger(value) || value < 1) throw new Error('maxAgents must be a whole number, 1 or more.')
    next.maxAgents = value
  }
  for (const key of ['model', 'planModel', 'reviewModel']) {
    if (patch[key] !== undefined) next[key] = String(patch[key]).trim()
  }
  if (patch.useApiKey !== undefined) next.useApiKey = Boolean(patch.useApiKey)
  if (patch.crewEnabled !== undefined) next.crewEnabled = Boolean(patch.crewEnabled)
  // Checked by notify.mjs's cleanDiscord before it gets here.
  if (patch.discord && typeof patch.discord === 'object') next.discord = patch.discord
  // Checked by voice.mjs's cleanSpeech before it gets here.
  if (patch.speech && typeof patch.speech === 'object') next.speech = patch.speech
  writeJson(SETTINGS_FILE, next)
  return next
}

/**
 * The CLI prefers an API key over the claude.ai login, so the key has to be
 * taken out of the agents' environment for them to run on the subscription.
 */
export function agentEnv() {
  const env = { ...process.env }
  if (!settings().useApiKey) {
    delete env.ANTHROPIC_API_KEY
    delete env.ANTHROPIC_AUTH_TOKEN
  }
  return env
}

// ---------------------------------------------------------------- spend ledger

// Usage per calendar day, shared by every repo and kept on disk so the caps
// hold across restarts. Amounts are the CLI's API-price estimate of usage.
const LEDGER_FILE = path.join(HOME, 'ledger.json')
export const MIN_STAGE_BUDGET = 1 // not worth starting a stage with less than this left

export const today = () => new Date().toLocaleDateString('en-CA')
export const spentToday = () => readJson(LEDGER_FILE, {})[today()] || { costUsd: 0, stories: 0 }

export function record(costUsd, stories = 0) {
  const all = readJson(LEDGER_FILE, {})
  const day = all[today()] || { costUsd: 0, stories: 0 }
  all[today()] = { costUsd: Number((day.costUsd + costUsd).toFixed(4)), stories: day.stories + stories }
  writeJson(LEDGER_FILE, all)
  // With the time, for the plan-usage estimate (plan-usage.mjs).
  if (costUsd > 0) {
    try {
      appendFileSync(path.join(HOME, 'spend.jsonl'), JSON.stringify({ at: Date.now(), usd: Number(costUsd.toFixed(4)) }) + '\n')
    } catch {
      // never stops the work it measures
    }
  }
}

/**
 * Why no new story may start today, or '' if one may. The daily caps only apply
 * when an API key is billed: on a subscription nothing is charged and the plan's
 * own usage limit is the stop.
 */
export function dailyStop() {
  const day = spentToday()
  const s = settings()
  if (!s.useApiKey) return ''
  if (day.costUsd >= s.dailyBudgetUsd - MIN_STAGE_BUDGET) {
    return `Daily cap reached: $${day.costUsd.toFixed(2)} of $${s.dailyBudgetUsd} used today.`
  }
  if (day.stories >= s.maxStoriesPerDay) {
    return `Daily story limit reached: ${day.stories} of ${s.maxStoriesPerDay} stories started today.`
  }
  return ''
}

// ---------------------------------------------------------------- agent slots

// One file per agent that is running, so the `maxAgents` limit holds across the
// runners of every repo. A slot whose owner has died is taken over.
const SLOT_DIR = path.join(HOME, 'slots')
const held = new Set()
process.on('exit', () => held.forEach((file) => rmSync(file, { force: true })))

/** Takes a free agent slot and returns the function that gives it back, or null if all are in use. */
export function takeSlot() {
  mkdirSync(SLOT_DIR, { recursive: true })
  for (let i = 0; i < settings().maxAgents; i++) {
    const file = path.join(SLOT_DIR, `${i}.pid`)
    if (held.has(file)) continue
    if (existsSync(file) && !pidAlive(Number(readJson(file, 0)))) rmSync(file, { force: true })
    try {
      writeFileSync(file, String(process.pid), { flag: 'wx' })
    } catch {
      continue // another runner has it
    }
    held.add(file)
    return () => {
      held.delete(file)
      rmSync(file, { force: true })
    }
  }
  return null
}

// ---------------------------------------------------------------- repos

/**
 * Guesses setup, checks, agent commands and apps from what is in the repo: Go,
 * Node (npm, pnpm or yarn, using only the scripts package.json has), .NET
 * (a solution, with Aspire or ASP.NET apps), Rust or Python. A .NET repo, or one
 * with nothing recognised at its root, also gets the Node packages one or two
 * folders down (web/app, client). With nothing recognised the checks are left
 * empty, and the runner will not start until a person fills them in.
 * `notes` are comment lines the starter config puts above the apps.
 */
export function detectStack(dir) {
  return { notes: [], apps: [], ...rootStack(dir) }
}

function rootStack(dir) {
  const has = (f) => existsSync(path.join(dir, f))
  if (has('go.mod')) {
    return {
      kind: 'Go',
      setup: ['go mod download'],
      checks: [
        { name: 'Build', run: 'go build ./...' },
        { name: 'Vet', run: 'go vet ./...', needs: 'Build' },
        { name: 'Tests', run: 'go test ./... -count=1', needs: 'Build' }
      ],
      agentCommands: ['go build*', 'go vet*', 'go test*', 'gofmt*'],
      rules: ['Run `gofmt -w` on Go files you change.'],
      // A main package at the root is an app; it is told its port in PORT.
      apps: has('main.go') ? [{ name: 'App', run: 'go run .' }] : []
    }
  }
  if (has('package.json')) return nodeStack(dir, '')
  const dotnet = dotnetStack(dir)
  if (dotnet) return withNestedNode(dir, dotnet, { apps: !dotnet.aspire })
  if (has('Cargo.toml')) {
    return {
      kind: 'Rust',
      setup: ['cargo fetch'],
      checks: [
        { name: 'Build', run: 'cargo build --all-targets' },
        { name: 'Tests', run: 'cargo test', needs: 'Build' }
      ],
      agentCommands: ['cargo build*', 'cargo test*', 'cargo check*', 'cargo fmt*', 'cargo clippy*'],
      rules: []
    }
  }
  if (has('pyproject.toml') || has('requirements.txt')) {
    return {
      kind: 'Python',
      setup: [has('requirements.txt') ? 'python -m pip install -r requirements.txt' : 'python -m pip install -e .'],
      checks: [{ name: 'Tests', run: 'python -m pytest -q' }],
      agentCommands: ['python -m pytest*'],
      rules: []
    }
  }
  return withNestedNode(dir, { kind: null, setup: [], checks: [], agentCommands: [], rules: [], apps: [] }, { apps: true })
}

/**
 * The Node package in `sub` ('' for the repo's root). A package below the root
 * gets its commands pointed at its folder, and its checks and app named after it.
 */
function nodeStack(dir, sub) {
  const pkgDir = path.join(dir, sub)
  const has = (f) => existsSync(path.join(pkgDir, f))
  const pkg = readJson(path.join(pkgDir, 'package.json'), {})
  const scripts = pkg.scripts || {}
  const pm = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : 'npm'
  // How each package manager is pointed at another folder.
  const at = !sub ? pm : pm === 'pnpm' ? `pnpm -C ${sub}` : pm === 'yarn' ? `yarn --cwd ${sub}` : `npm --prefix ${sub}`
  const setup =
    pm === 'pnpm' ? `${at} install --frozen-lockfile`
      : pm === 'yarn' ? `${at} install --frozen-lockfile`
        : has('package-lock.json') || has('npm-shrinkwrap.json') ? `${at} ci --no-audit --no-fund`
          : `${at} install --no-audit --no-fund`
  const run = (s) => (pm === 'npm' ? (s === 'test' ? `${at} test` : `${at} run ${s}`) : `${at} ${s}`)
  // Apps run in their own folder (`cwd`), so they need no prefix.
  const runHere = (s) => (pm === 'npm' ? `npm run ${s}` : `${pm} ${s}`)
  const label = sub ? `${path.basename(sub)} ` : ''
  const checks = []
  if (scripts.lint) checks.push({ name: `${label}Lint`, run: run('lint'), skipIfFailingOnBase: true })
  if (scripts.typecheck) checks.push({ name: `${label}Types`, run: run('typecheck') })
  if (scripts.build) checks.push({ name: `${label}Build`, run: run('build') })
  if (scripts.test && !/no test specified/.test(scripts.test)) {
    checks.push({ name: `${label}Tests`, run: run('test'), ...(scripts.build ? { needs: `${label}Build` } : {}), retries: 1 })
  }
  const deps = { ...pkg.dependencies, ...pkg.devDependencies }
  // `--` passes the port on through npm; pnpm and yarn pass it as it is.
  const pass = pm === 'npm' ? ' --' : ''
  const app = deps.expo
    ? { name: 'App', kind: 'expo', run: 'npx expo start --port {port} --lan' }
    : scripts.dev && /\bnext\b/.test(scripts.dev)
      ? { name: 'Web', run: `${runHere('dev')}${pass} -p {port} -H {host}`, ready: 'Ready in' }
      : scripts.dev && /\bvite\b/.test(scripts.dev)
        ? { name: 'Web', run: `${runHere('dev')}${pass} --port {port} --strictPort --host {host}` }
        : scripts.dev
          ? { name: 'Web', run: runHere('dev') }
          : scripts.start
            ? { name: 'Web', run: runHere('start') }
            : null
  return {
    kind: `Node (${pm})`,
    setup: [setup],
    checks,
    agentCommands: ['lint', 'typecheck', 'test'].filter((s) => scripts[s]).map((s) => `${run(s)}*`),
    rules: [],
    apps: app ? [sub ? { ...app, name: path.basename(sub), cwd: sub } : app] : []
  }
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'bin', 'obj', 'dist', 'build', 'vendor', 'packages', '.next', 'coverage'])

/** Folders one or two levels down that hold a package.json, nearest first. */
function nestedNodePackages(dir) {
  const found = []
  const look = (rel, depth) => {
    let entries
    try {
      entries = readdirSync(path.join(dir, rel), { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue
      const sub = rel ? `${rel}/${e.name}` : e.name
      if (existsSync(path.join(dir, sub, 'package.json'))) found.push(sub)
      else if (depth < 2) look(sub, depth + 1)
    }
  }
  look('', 1)
  return found.slice(0, 4)
}

/** Adds the Node packages below the root to a stack, and their apps when `apps` is true. */
function withNestedNode(dir, base, { apps }) {
  const subs = nestedNodePackages(dir)
  if (!subs.length) return base
  const parts = subs.map((sub) => nodeStack(dir, sub))
  const where = subs.join(', ')
  return {
    ...base,
    kind: base.kind ? `${base.kind} + ${parts[0].kind} in ${where}` : `${parts[0].kind} in ${where}`,
    setup: [...base.setup, ...parts.flatMap((p) => p.setup)],
    checks: [...base.checks, ...parts.flatMap((p) => p.checks)],
    agentCommands: [...base.agentCommands, ...parts.flatMap((p) => p.agentCommands)],
    apps: [...(base.apps || []), ...(apps ? parts.flatMap((p) => p.apps) : [])]
  }
}

/** The .csproj files up to three folders down, as paths from the repo's root. */
function csprojFiles(dir) {
  const found = []
  const look = (rel, depth) => {
    let entries
    try {
      entries = readdirSync(path.join(dir, rel), { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const sub = rel ? path.join(rel, e.name) : e.name
      if (e.isFile() && e.name.endsWith('.csproj')) found.push(sub)
      else if (e.isDirectory() && depth < 3 && !e.name.startsWith('.') && !SKIP_DIRS.has(e.name)) look(sub, depth + 1)
    }
  }
  look('', 0)
  return found.sort()
}

/**
 * A .NET repo: a solution (or a project) at the root. An Aspire AppHost becomes the
 * one app, opening its dashboard; without one, each ASP.NET project is an app.
 */
function dotnetStack(dir) {
  let root
  try {
    root = readdirSync(dir)
  } catch {
    return null
  }
  const sln = root.find((f) => /\.slnx$/i.test(f)) || root.find((f) => /\.sln$/i.test(f))
  if (!sln && !root.some((f) => f.endsWith('.csproj'))) return null
  const projects = csprojFiles(dir).map((rel) => ({ rel, text: readText(path.join(dir, rel)) }))
  const isTest = (p) => /Microsoft\.NET\.Test\.Sdk|<IsTestProject>\s*true|xunit|NUnit|MSTest|TUnit/i.test(p.text)
  const isAppHost = (p) => /Aspire\.AppHost\.Sdk|<IsAspireHost>\s*true|Aspire\.Hosting\.AppHost/i.test(p.text)
  const isWeb = (p) => /Sdk="Microsoft\.NET\.Sdk\.Web"/i.test(p.text) && !isTest(p)
  // On .NET 10 and later, global.json can switch `dotnet test` to Microsoft.Testing.Platform, which takes --solution.
  const mtp = /Microsoft\.Testing\.Platform/.test(readText(path.join(dir, 'global.json')))
  const target = sln || ''
  const checks = [{ name: 'Build', run: `dotnet build${target ? ` ${target}` : ''} --nologo` }]
  if (projects.some(isTest)) {
    checks.push({ name: 'Tests', run: `dotnet test${target ? (mtp ? ` --solution ${target}` : ` ${target}`) : ''} --no-build`, needs: 'Build', retries: 1 })
  }
  const slash = (rel) => rel.split(path.sep).join('/')
  const appHost = projects.find(isAppHost)
  const notes = []
  let apps
  if (appHost) {
    const exe = builtExe(dir, appHost)
    notes.push(
      'An Aspire AppHost starts everything; the preview opens its dashboard, which links to each',
      'service. Its containers are the AppHost\'s own: if they keep data volumes or a persistent',
      'lifetime, a preview shares your local data. Give previews their own (an env var the AppHost',
      'reads) before you try pull requests here.',
      ...(exe ? ['The built AppHost is run: on .NET 11, `dotnet run` goes through `aspire run`, which', 'uses the launch profile\'s fixed ports.'] : [])
    )
    apps = [
      {
        name: path.basename(appHost.rel, '.csproj'),
        run: exe ? `dotnet build ${slash(appHost.rel)} --nologo -v q && ${exe}` : `dotnet run --project ${slash(appHost.rel)} --no-launch-profile`,
        ready: 'Distributed application started',
        env: {
          ASPNETCORE_URLS: '{url}',
          DOTNET_ENVIRONMENT: 'Development',
          ASPNETCORE_ENVIRONMENT: 'Development',
          ASPIRE_ALLOW_UNSECURED_TRANSPORT: 'true',
          ASPIRE_DASHBOARD_UNSECURED_ALLOW_ANONYMOUS: 'true',
          ASPIRE_DASHBOARD_OTLP_ENDPOINT_URL: 'http://127.0.0.1:0',
          ASPIRE_RESOURCE_SERVICE_ENDPOINT_URL: 'http://127.0.0.1:0'
        }
      }
    ]
  } else {
    apps = projects.filter(isWeb).slice(0, 3).map((p) => ({
      name: path.basename(p.rel, '.csproj'),
      run: `dotnet run --project ${slash(p.rel)} --no-launch-profile --urls {url}`,
      env: { ASPNETCORE_ENVIRONMENT: 'Development' }
    }))
  }
  return {
    kind: appHost ? '.NET (Aspire)' : '.NET',
    aspire: Boolean(appHost),
    setup: [`dotnet restore${target ? ` ${target}` : ''}`],
    checks,
    agentCommands: ['dotnet build*', 'dotnet test*', 'dotnet format*'],
    rules: [],
    apps,
    notes
  }
}

/** Where `dotnet build` puts a project's program, or null when its target framework is not plain to see. */
function builtExe(dir, project) {
  const props = readText(path.join(dir, 'Directory.Build.props'))
  const tfm = (project.text.match(/<TargetFramework>([^<;]+)<\/TargetFramework>/) || props.match(/<TargetFramework>([^<;]+)<\/TargetFramework>/) || [])[1]
  if (!tfm) return null
  const name = (project.text.match(/<AssemblyName>([^<]+)<\/AssemblyName>/) || [])[1] || path.basename(project.rel, '.csproj')
  const out = path.join(path.dirname(project.rel), 'bin', 'Debug', tfm.trim(), isWindows ? `${name}.exe` : name)
  return isWindows ? out : `./${out}`
}

function readText(file) {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

const str = (v) => `'${String(v).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
const list = (a) => (a.length ? `[${a.map(str).join(', ')}]` : '[]')
const key = (k) => (/^[A-Za-z_$][\w$]*$/.test(k) ? k : str(k))

/** A value as JavaScript source, objects on one line. */
function js(v) {
  if (typeof v === 'string') return str(v)
  if (Array.isArray(v)) return list(v)
  if (v && typeof v === 'object') return `{ ${Object.entries(v).map(([k, x]) => `${key(k)}: ${js(x)}`).join(', ')} }`
  return String(v)
}

/** One check or app, on one line; an app's env gets a line for each value. */
function entry(c) {
  const flat = Object.entries(c).filter(([k, v]) => !(k === 'env' && v && typeof v === 'object'))
  const env = c.env && typeof c.env === 'object' ? Object.entries(c.env) : []
  if (!env.length) return `    { ${flat.map(([k, v]) => `${k}: ${js(v)}`).join(', ')} }`
  return [
    '    {',
    ...flat.map(([k, v]) => `      ${k}: ${js(v)},`),
    '      env: {',
    env.map(([k, v]) => `        ${key(k)}: ${js(v)}`).join(',\n'),
    '      }',
    '    }'
  ].join('\n')
}

/** The `apps: [...]` entry of a config, with the stack's notes as comments above it. */
function appsBlock(s) {
  const notes = (s.notes || []).map((line) => `  // ${line}\n`).join('')
  return `${notes}  apps: ${s.apps.length ? `[\n${s.apps.map(entry).join(',\n')}\n  ]` : '[]'}`
}

/**
 * The apps detected in a repo, and the text that would go into its config, for
 * the Apps panel's Suggest apps. `canWrite` says whether its config still has the
 * starter's empty `apps: []` for it to fill.
 */
export function appsSuggestion(dir) {
  const s = detectStack(dir)
  const file = path.join(dir, CONFIG_NAME)
  const config = readText(file)
  return { kind: s.kind, apps: s.apps, text: appsBlock(s).replace(/^ {2}/gm, ''), canWrite: Boolean(s.apps.length) && EMPTY_APPS.test(config) }
}

const EMPTY_APPS = /^[ \t]*apps:[ \t]*\[[ \t]*\][ \t]*,?[ \t]*$/m

/** Puts the detected apps into a config whose apps list is still empty. */
export function addAppsToConfig(dir) {
  const s = detectStack(dir)
  if (!s.apps.length) throw new Error('No apps were recognised in this repo. Add them to its config by hand.')
  const file = path.join(dir, CONFIG_NAME)
  const config = readText(file)
  if (!EMPTY_APPS.test(config)) throw new Error(`${CONFIG_NAME} has no empty apps list to fill. Add the apps by hand.`)
  const eol = config.includes('\r\n') ? '\r\n' : '\n'
  const comma = /apps:[ \t]*\[[ \t]*\][ \t]*,/.test(config) ? ',' : ''
  writeFileSync(file, config.replace(EMPTY_APPS, () => (appsBlock(s) + comma).replace(/\r?\n/g, eol)))
  return { apps: s.apps.map((a) => a.name) }
}

/** What `agent-pipeline init` (and the UI's Add repository) writes into a repo. */
export function starterConfig(dir) {
  const s = detectStack(dir)
  const check = entry
  const checks = s.checks.length
    ? `[\n${s.checks.map(check).join(',\n')}\n  ]`
    : `[\n    // Nothing recognised in this repo. Add the commands that prove a change\n    // works; the runner will not start while this list is empty.\n    // { name: 'Tests', run: 'make test' }\n  ]`
  const text = `// Tells the agent pipeline how to work on this repository.
// It is read from your main checkout, never from an agent's worktree, so agents
// cannot change the checks they are held to.
//
// ${s.kind ? `Written for a ${s.kind} repo from what was found in it. Check that each command
// passes on your base branch before you start the runner.` : 'No language was recognised in this repo, so the checks are empty.'}

export default {
  // Where story worktrees go. Default: ../<repo>-agents
  // worktreeRoot: '../my-repo-agents',

  // An untracked env file to copy into each worktree, and values to change in
  // the copy so agents never touch your own data. \`env\` is the parsed file.
  // envFile: '.env',
  // worktreeEnv: ({ env }) => ({ DATABASE_URL: env.DATABASE_URL.replace(/\\/[^/]+$/, '/scratch_db') }),

  // Services the repo needs running, such as a database in Docker. Before any
  // setup (stories, previews, chat apps) each \`check\` is run; if it fails, \`start\`
  // is run and the check retried for up to a minute. Still down: the runner stops.
  // services: [
  //   { name: 'Postgres', check: 'docker exec my-postgres pg_isready', start: 'docker start my-postgres' }
  // ],

  // Releases, on demand from the Bridge's Release panel; nothing runs by itself.
  // Run gate runs \`gate\` on this machine, in a clean worktree at the branch's
  // head (<worktreeRoot>/gate, no env file unless gate.envFile), and posts the
  // result to the commit as the status "agent-pipeline/gate". Deploy runs the
  // steps only for a commit the gate passed (or one with the same files).
  //   gate        the command, or { run, env, setup, envFile, timeoutMinutes }
  //   deploy      steps: { name, workflow: 'deploy.yml', inputs } is dispatched
  //               with gh and followed; { name, run: 'command' } runs here
  //   production  the branch whose deploy asks for confirmation (default main)
  // release: {
  //   branches: ['dev', 'main'],
  //   gate: 'npm test',
  //   deploy: [{ name: 'Backend', workflow: 'deploy.yml' }],
  // },

  // Run once in a fresh worktree before any agent starts.
  setup: ${list(s.setup)},

  // The gates. A story only becomes a pull request when all of them pass.
  // Every check is first run on the base branch. If one fails there, the runner
  // stops before any agent starts, unless the check has skipIfFailingOnBase.
  // Checks run one at a time, so they can share a port or a test database.${isWindows ? `
  // Checks run through cmd.exe here, so quote arguments with double quotes.` : ''}
  //   skipIfFailingOnBase  skip the check if it already fails before the change
  //   retries              run a failing check again this many times before an
  //                        agent is asked to fix it (for suites that can be flaky)
  //   needs                skip the check if the named one failed
  //   noNewFindings        the command prints JSON; any object with a "key" is a
  //                        finding, and the check fails if the change adds one
  //   env                  extra environment, an object or ({ env, repoDir, worktree }) => object
  //   run                  a string, or ({ env, repoDir, worktree }) => string
  checks: ${checks},

  // Shell commands the implementing agent may run. Everything else is denied.
  agentCommands: ${list(s.agentCommands)},

  // Run setup, checks and the agents' commands in a Docker container instead of
  // on this machine, with no network except package registries during setup. Try
  // it first: agent-pipeline box-try --image <image>
  //   image           what the commands need: 'node:22-bookworm', 'golang:1.24-bookworm'
  //   memoryGb, cpus  the most one command may use (2 and 2)
  //   busy            boxes that may work at the same time (2)
  //   env             values the commands need, an object or a function like a
  //                   check's env. The env file does not go in: give test values
  //   registries      more hosts setup may download from
  //   installScripts  true: let npm packages run their install scripts
  //   packages        'rules' (default): agents may run "box add npm:<name>" for a package that exists,
  //                   is a week old and has no known vulnerabilities; 'report': they only say what they need
  //   packageAgeDays  how old a version must be (7)
  //
  // Apps that call a local model: list the models, and every box gets OLLAMA_HOST, a gate
  // to the Ollama on this computer that lets through chat, generate and embed for these
  // models only. Downloads, deletes and other models are refused. Requests go one at a time.
  // ollama: { models: ['llama3.2:3b'] },
  // box: { image: 'node:22-bookworm' },

  // House rules added to every agent's instructions.
  rules: ${list(s.rules)},

  // How pull requests are merged, by the UI's Merge button or by autoMerge:
  // 'squash' (default), 'merge' or 'rebase'.
  // mergeMethod: 'squash',

  // Every pull request is sorted by risk from its diff: low (only docs, comments
  // or new tests), normal (ordinary code), or held (it removes or switches off a
  // test, changes build files, CI, dependencies or lockfiles, the pipeline's own
  // settings, or a protected path: logins, sessions, payments, migrations,
  // secrets). Held ones wait for your yes on the Approvals screen.
  //   protect    more paths to hold, as globs: ['game/economy.go', 'src/billing/**']
  //   defaults   false: only your own protect list, not the built-in paths
  // risk: { protect: [] },

  // false: you merge every pull request yourself.
  // 'low': low-risk ones merge by themselves once GitHub's checks pass.
  // true: low and normal ones do. Held ones never merge without you, and a batch
  // with a story left out never merges by itself.
  autoMerge: false,

  // The repo's apps, for the UI's previews: "Try it" on a pull request runs them
  // from its branch in a worktree of its own, with the env file and setup above.
  // Each app is told its port in PORT and HOST, and these are filled in:
  // {port}, {host}, {url}, and where the repo's other apps listen: {port:Name}, {url:Name}.
  //   run            the command that starts it and keeps running
  //   url            where to open it (default http://localhost:{port})
  //   ready          text its log prints once it is up (else: when the port answers)
  //   prepare        commands run once per fresh preview, e.g. seeding the database
  //   env            extra environment, e.g. { NEXTAUTH_URL: '{url}' }
  //   phone: true    also listen on your Wi-Fi and show a QR code for a phone
  //   kind: 'expo'   an Expo app: shows the exp:// QR code for Expo Go
  //   kind: 'window' a desktop window (an OS in QEMU, say); with monitor: true, {port}
  //                  is QEMU's monitor and the UI can show its screen and type into it
  // To have previews and Clean up drop scratch databases, add scratchDatabases:
  // { of(env) => name, list({ env, repoDir }) => names, drop({ env, repoDir }, name) }.
${appsBlock(s)}
}
`
  return { kind: s.kind, text }
}

const REPOS_FILE = path.join(HOME, 'repos.json')

/** Registered repos: [{ name: 'owner/repo', path }] */
export const repos = () => readJson(REPOS_FILE, [])

export function addRepo(dir) {
  const top = run('git', ['rev-parse', '--show-toplevel'], { cwd: dir })
  if (!top.ok) throw new Error(`${dir} is not a git repository.`)
  const repoDir = path.resolve(top.stdout.trim())
  const name = must('gh', ['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner'], { cwd: repoDir })
  const old = repos().find((r) => r.name === name)
  const list = repos().filter((r) => r.name !== name)
  // Adding a repo again keeps what was chosen for it, such as its base branch.
  list.push({ ...old, name, path: repoDir })
  writeJson(REPOS_FILE, list)
  return { name, path: repoDir }
}

export function removeRepo(name) {
  writeJson(REPOS_FILE, repos().filter((r) => r.name !== name))
}

/** Where one repo's lock, status, log and run records live. */
export function repoPaths(name) {
  const dir = path.join(HOME, 'runs', name.replace(/[^A-Za-z0-9._-]+/g, '__'))
  return {
    dir,
    lock: path.join(dir, 'runner.lock'),
    status: path.join(dir, 'status.json'),
    log: path.join(dir, 'runner.log')
  }
}

// A runner touches its lock this often. A lock not touched for LOCK_STALE_MS may name a
// process number that belongs to another program by now: after a reboot, Windows hands the
// numbers out again, so "is process 37112 alive?" can be Chrome answering for a runner long gone.
export const LOCK_BEAT_MS = 30_000
export const LOCK_STALE_MS = 2 * 60_000

/** Keeps a runner's lock fresh while the process lives. */
export function beatLock(file) {
  const beat = setInterval(() => {
    try {
      const t = new Date()
      utimesSync(file, t, t)
    } catch {}
  }, LOCK_BEAT_MS)
  beat.unref()
  return beat
}

const looked = new Map() // pid -> { at, runner }

/**
 * Whether a process is an agent-pipeline runner, from its command line; asked of the
 * system only for a lock gone stale, and remembered for a minute. When the system cannot
 * say, it is taken to be one: two runners on a repo are worse than a Start that waits.
 */
export function looksLikeRunner(pid) {
  const hit = looked.get(pid)
  if (hit && Date.now() - hit.at < 60_000) return hit.runner
  const r = isWindows
    ? spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter 'ProcessId=${Number(pid)}').CommandLine`], { encoding: 'utf8', windowsHide: true, timeout: 15_000 })
    : spawnSync('ps', ['-o', 'args=', '-p', String(Number(pid))], { encoding: 'utf8', timeout: 5_000 })
  const line = String(r.stdout || '')
  const runner = r.error || (r.status !== 0 && !line.trim() && isWindows) ? true : /agent-pipeline/i.test(line) && /\srun(\s|$)/.test(line)
  looked.set(pid, { at: Date.now(), runner })
  return runner
}

/**
 * The pid holding a runner lock, or null: the process is alive, and the lock is fresh, or
 * (from a runner older than the beat, or one stuck in a long step) the process is a runner.
 */
export function lockHolder(file, { now = Date.now(), isRunner = looksLikeRunner } = {}) {
  const pid = Number(readJson(file, 0))
  if (!pidAlive(pid)) return null
  let age
  try {
    age = now - statSync(file).mtimeMs
  } catch {
    return null
  }
  if (age <= LOCK_STALE_MS) return pid
  return isRunner(pid) ? pid : null
}

/** The pid of the runner working on this repo, or null. */
export function runnerPid(name) {
  return lockHolder(repoPaths(name).lock)
}

/**
 * Loads a repo's config from its main checkout. Agents work in a separate
 * worktree, so they cannot change the checks they are held to.
 */
export async function loadRepoConfig(repoDir) {
  const file = path.join(repoDir, CONFIG_NAME)
  if (!existsSync(file)) return { found: false, services: [], setup: [], checks: [], agentCommands: [], rules: [] }
  const mod = await import(`${pathToFileURL(file).href}?t=${Date.now()}`)
  return { found: true, services: [], setup: [], checks: [], agentCommands: [], rules: [], ...mod.default }
}

/**
 * Makes sure the repo's services (a database in Docker, say) are up: runs each
 * check, and when it fails runs the start command and checks again for up to a
 * minute. Throws when one stays down. `say` gets a line for each start.
 */
export async function ensureServices(cfg, cwd, say = () => {}) {
  for (const service of cfg.services || []) {
    const name = service.name || service.check
    const check = () => runAsync(service.check, [], { cwd, shell: true, timeoutMs: 30_000 })
    if ((await check()).ok) continue
    if (!service.start) throw new Error(`${name} is not running, and the config gives no start command for it.`)
    say(`${name} is not running; starting it: ${service.start}`)
    const started = await runAsync(service.start, [], { cwd, shell: true, timeoutMs: 5 * 60_000 })
    if (!started.ok) throw new Error(`${name} is not running, and \`${service.start}\` failed:\n${String(started.out || '').trim().split('\n').slice(-15).join('\n')}`)
    let last
    for (const until = Date.now() + 60_000; Date.now() < until; await new Promise((r) => setTimeout(r, 2000))) {
      last = await check()
      if (last.ok) break
    }
    if (!last.ok) throw new Error(`${name} did not come up within a minute of \`${service.start}\`. \`${service.check}\` says:\n${String(last.out || '').trim().split('\n').slice(-15).join('\n')}`)
    say(`${name} is up`)
  }
}

// ---------------------------------------------------------------- GitHub

export const LABEL = {
  ready: 'agent:ready',
  running: 'agent:running',
  review: 'agent:review',
  blocked: 'agent:blocked',
  done: 'agent:done'
}
/** On a pipeline pull request the risk policy held: it needs the owner's yes in Approvals. */
export const HELD_LABEL = 'agent:held'
const LABEL_INFO = {
  [HELD_LABEL]: ['D93F0B', 'Held by the risk policy: it needs your approval'],
  [LABEL.done]: ['5319E7', 'The agent found this story already done; close it or queue it again'],
  [LABEL.ready]: ['0E8A16', 'Queue this story for the agent pipeline'],
  [LABEL.running]: ['FBCA04', 'The agent pipeline is working on this story'],
  [LABEL.review]: ['1D76DB', 'The agent pipeline opened a pull request'],
  [LABEL.blocked]: ['B60205', 'The agent pipeline stopped and needs a person']
}

export const gh = (repoDir, ghArgs, opts) => must('gh', ghArgs, { cwd: repoDir, ...opts })

export function ensureLabels(repoDir) {
  for (const [name, [color, description]] of Object.entries(LABEL_INFO)) {
    gh(repoDir, ['label', 'create', name, '--color', color, '--description', description, '--force'])
  }
}

/** `ensureLabels` without blocking, for the UI server. */
export async function ensureLabelsAsync(repoDir) {
  await Promise.all(
    Object.entries(LABEL_INFO).map(([name, [color, description]]) =>
      ghAsync(repoDir, ['label', 'create', name, '--color', color, '--description', description, '--force'])
    )
  )
}

/** Moves an issue to one pipeline label (or none), dropping the others. */
export function setLabel(repoDir, number, next) {
  const remove = Object.values(LABEL).filter((l) => l !== next)
  // Removing a label the issue does not have is an error, so do them one by one.
  for (const label of remove) run('gh', ['issue', 'edit', String(number), '--remove-label', label], { cwd: repoDir })
  if (next) gh(repoDir, ['issue', 'edit', String(number), '--add-label', next])
}

export async function ghAsync(repoDir, ghArgs, opts) {
  const result = await runAsync('gh', ghArgs, { cwd: repoDir, ...opts })
  if (!result.ok) throw new Error(`gh ${ghArgs.join(' ')} failed:\n${tail(result.out)}`)
  return result.stdout.trim()
}

const BRANCH_NAME = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]+$/

/** Picks the base branch for a repo, as Limits → Branches does. An empty branch means GitHub's default. */
export function setRepoBase(name, branch) {
  const list = repos()
  const entry = list.find((r) => r.name === name)
  if (!entry) throw new Error(`${name} is not one of your repos.`)
  const value = String(branch || '').trim()
  if (value && !BRANCH_NAME.test(value)) throw new Error(`"${value}" is not a branch name.`)
  if (value) entry.baseBranch = value
  else delete entry.baseBranch
  writeJson(REPOS_FILE, list)
  return entry
}

/**
 * Where a repo's base branch is set, without asking GitHub: the repo config's
 * `baseBranch` first, then the one picked in Limits. { branch: '', from: '' }
 * means GitHub's default branch.
 */
export function baseSetting(name, cfg) {
  if (cfg?.baseBranch) return { branch: String(cfg.baseBranch), from: 'config' }
  const picked = repos().find((r) => r.name === name)?.baseBranch
  return picked ? { branch: picked, from: 'limits' } : { branch: '', from: '' }
}

const DEFAULT_BRANCH = ['repo', 'view', '--json', 'defaultBranchRef', '-q', '.defaultBranchRef.name']

/**
 * The branch a repo's stories, chats and fixes start from and their pull
 * requests target. `repo` is { name, path } (or { name, dir }).
 */
export function baseBranch(repo, cfg) {
  return baseSetting(repo.name, cfg).branch || gh(repo.path || repo.dir, DEFAULT_BRANCH)
}

/** `baseBranch` without blocking, for the UI server. */
export async function baseBranchAsync(repo, cfg) {
  return baseSetting(repo.name, cfg).branch || (await ghAsync(repo.path || repo.dir, DEFAULT_BRANCH))
}

/** A repo's branches on GitHub, and which one is its default, for the Branches picker. */
export async function remoteBranches(repo) {
  const [heads, fallback] = await Promise.all([
    runAsync('git', ['ls-remote', '--heads', 'origin'], { cwd: repo.path }),
    ghAsync(repo.path, DEFAULT_BRANCH).catch(() => '')
  ])
  if (!heads.ok) throw new Error(`Could not list the branches of ${repo.name}:\n${tail(heads.out, 5)}`)
  const branches = heads.stdout
    .split('\n')
    .map((line) => line.split('refs/heads/')[1]?.trim())
    .filter(Boolean)
    .sort((a, b) => (a === fallback ? -1 : b === fallback ? 1 : a.localeCompare(b)))
  return { branches, default: fallback }
}

/**
 * Moves an issue from one known pipeline label to another in a single call,
 * for the UI, where the four calls of `setLabel` are a wait the user can feel.
 * `current` and `next` are label names or falsy.
 */
export async function swapLabel(repoDir, number, current, next) {
  if ((current || null) === (next || null)) return
  const ghArgs = ['issue', 'edit', String(number)]
  if (current) ghArgs.push('--remove-label', current)
  if (next) ghArgs.push('--add-label', next)
  await ghAsync(repoDir, ghArgs)
}

// ---------------------------------------------------------------- pull requests

/** Head branches of the pull requests the pipeline opens. */
export const PIPELINE_BRANCH = /^(agents\/batch-|story\/\d)/
export const MERGE_METHODS = ['squash', 'merge', 'rebase']

/**
 * Merges a pull request and deletes its branch. Returns 'merged', or 'waiting'
 * when the base branch has requirements that are not met yet (required checks,
 * say) and GitHub has been told to merge it by itself once they are.
 */
export async function mergePr(repoDir, pr, method = 'squash') {
  if (!MERGE_METHODS.includes(method)) throw new Error(`mergeMethod must be one of ${MERGE_METHODS.join(', ')}, not "${method}".`)
  const ghArgs = ['pr', 'merge', String(pr), `--${method}`, '--delete-branch']
  const direct = await runAsync('gh', ghArgs, { cwd: repoDir })
  if (direct.ok) return 'merged'
  if (/--auto|policy prohibits/i.test(direct.out)) {
    const later = await runAsync('gh', [...ghArgs, '--auto'], { cwd: repoDir })
    if (later.ok) return 'waiting'
  }
  // The merge can succeed and the command still fail afterwards, on tidying up the local branch.
  const now = await runAsync('gh', ['pr', 'view', String(pr), '--json', 'state', '-q', '.state'], { cwd: repoDir })
  if (now.stdout.trim() === 'MERGED') return 'merged'
  throw new Error(`GitHub did not merge it: ${tail(direct.out, 6)}`)
}

// ---------------------------------------------------------------- features

// A feature is an issue with sub-stories: GitHub sub-issues, or a task list of
// issue references in its body. Queueing it builds its sub-stories as one batch.

const graphql = (query, repoName, extra = []) => {
  const [owner, name] = repoName.split('/')
  return ['api', 'graphql', '-H', 'GraphQL-Features: sub_issues', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`, ...extra]
}

/** gh arguments that ask how many sub-issues each open issue has. Read the answer with `subIssueCounts`. */
export const subIssueCountsArgs = (repoName) =>
  graphql(
    'query($owner:String!,$name:String!){repository(owner:$owner,name:$name){issues(first:100,states:OPEN,orderBy:{field:CREATED_AT,direction:DESC}){nodes{number subIssuesSummary{total completed}}}}}',
    repoName
  )

/** Map of issue number -> sub-issues that are still open. */
export function subIssueCounts(json) {
  const counts = new Map()
  for (const node of JSON.parse(json).data.repository.issues.nodes) {
    const open = node.subIssuesSummary.total - node.subIssuesSummary.completed
    if (open > 0) counts.set(node.number, open)
  }
  return counts
}

// A task-list item that starts with an issue reference, optionally followed by the
// story's title: `#12`, `#12 Brand foundation`, `#12: Brand foundation`, or the issue's URL.
const ISSUE_REF = String.raw`(?:#(\d+)|https:\/\/github\.com\/([^\s/]+\/[^\s/]+)\/issues\/(\d+))(?:[:.)]?(?:[ \t].*)?)$`
const SUB_STORY_LINE = new RegExp(String.raw`^\s*- \[[ xX]\] ` + ISSUE_REF, 'gm')
const STARTS_WITH_REF = new RegExp('^' + ISSUE_REF)

/** Issue numbers a body lists as a task list: `- [ ] #12`, `- [ ] #12 Its title`, or the issue's URL. Other repos are ignored. */
export function taskListRefs(body, repoName) {
  const refs = []
  for (const match of (body || '').matchAll(SUB_STORY_LINE)) {
    if (match[1]) refs.push(Number(match[1]))
    else if (match[2].toLowerCase() === repoName.toLowerCase()) refs.push(Number(match[3]))
  }
  return refs
}

/** The numbers of an issue's sub-stories, from GitHub's sub-issue links and from its task list. */
export function subStoryNumbers(repoDir, repoName, issue) {
  const numbers = new Set(taskListRefs(issue.body, repoName))
  try {
    const answer = gh(
      repoDir,
      graphql(
        'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){subIssues(first:100){nodes{number}}}}}',
        repoName,
        ['-F', `number=${issue.number}`]
      )
    )
    for (const node of JSON.parse(answer).data.repository.issue.subIssues.nodes) numbers.add(node.number)
  } catch {
    // no sub-issue links to read on this GitHub; the task list still counts
  }
  numbers.delete(issue.number)
  return [...numbers].sort((a, b) => a - b)
}

/** Pulls the checklist out of a story body. */
export function acceptanceCriteria(body) {
  return [...(body || '').matchAll(/^\s*- \[[ xX]\] (.+)$/gm)]
    .map((m) => m[1].trim())
    .filter((line) => !STARTS_WITH_REF.test(line)) // a reference to a sub-story, with or without its title, is not a criterion
}

/** Whether an issue is a bug report, from its labels (names, or gh's { name } objects). */
export const isBug = (labels) => (labels || []).some((l) => /^(type:\s*)?bug$/i.test(typeof l === 'string' ? l : l?.name))

/**
 * What a bug report is held to when it has no checklist of its own: the report
 * already says what is wrong, so fixing that, provably, is the criterion.
 */
export const BUG_CRITERIA = [
  'The problem this issue describes no longer happens, by fixing its cause rather than hiding the symptom.',
  'A test reproduces the problem: it would fail without the fix and passes with it.'
]

/** A story's acceptance criteria: its checklist, or for a bug without one, BUG_CRITERIA. */
export function storyCriteria(issue) {
  const own = acceptanceCriteria(issue.body)
  return own.length || !isBug(issue.labels) ? own : BUG_CRITERIA
}
