// Boxes: a repo's setup, checks and agent commands run in a container instead of
// on this computer (the repo config's `box`). Claude itself stays outside, signed
// in; only the commands it runs, and so the code it wrote, go in here.
//
// A box is two Docker volumes, the work folder and a home for caches. Every command
// gets a fresh container on them, so nothing a command started outlives it.
//
// No folder of this computer is shared with a container. Source is copied in before
// each command, and only an agent's own command gives changed files back, each one
// checked first (src/box-files.mjs). Sharing the worktree would let a test rewrite
// files this computer acts on: `.git`, Claude Code's settings, git hooks.
//
// A command has no network. While setup runs, a gate (src/box-gate.cjs) lets it
// reach package registries and nothing else.

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ignored, mayReturn, packTar, readSource, unpackTar, writeBack } from './box-files.mjs'
import { HOME, killTree, pidAlive, readJson, run, writeJson } from './core.mjs'

const DIR = path.join(HOME, 'boxes')
const USAGE = path.join(DIR, 'usage.jsonl')
const GATE_IMAGE = 'node:22-alpine'
const GATE_SCRIPT = fileURLToPath(new URL('./box-gate.cjs', import.meta.url))
const MODEL_GATE_SCRIPT = fileURLToPath(new URL('./box-model-gate.cjs', import.meta.url))
const LABEL = 'agent-pipeline.box'
const USER = '1000:1000'

/** Holds the `box` command agents run; it goes on their PATH. */
export const SHIM_DIR = fileURLToPath(new URL('../bin/box', import.meta.url))

/** Where package managers download from. `box.registries` adds more. */
const REGISTRIES = [
  'registry.npmjs.org',
  'proxy.golang.org', 'sum.golang.org',
  'pypi.org', 'files.pythonhosted.org',
  'index.crates.io', 'static.crates.io'
]

/** Go modules: the gate fetches them from GO_PROXY, and follows its redirects only into GO_FILES, the proxy's own bucket. */
export const GO_PROXY = 'https://proxy.golang.org'
export const GO_FILES = 'https://storage.googleapis.com/proxy-golang-org-prod/'

const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
const sha = (text) => createHash('sha256').update(text).digest('hex')

// ---------------------------------------------------------------- settings

/** A repo's `ollama` config: the models its boxes may use through the model gate, or null. */
export function ollamaSettings(cfg) {
  if (!cfg.ollama) return null
  const o = { models: [], upstream: 'host.docker.internal:11434', ...cfg.ollama }
  if (!Array.isArray(o.models) || !o.models.length) throw new Error("ollama.models lists the models the repo's boxes may use, like ['llama3.2:3b'].")
  for (const m of o.models) if (!/^[\w.\/-]+(:[\w.-]+)?$/.test(m)) throw new Error(`"${m}" is not an Ollama model name.`)
  if (!/^[\w.-]+:\d+$/.test(o.upstream)) throw new Error("ollama.upstream is host:port, like 'host.docker.internal:11434'.")
  return { models: o.models.map(String), upstream: o.upstream }
}

/** A repo's `box` config, checked and with defaults, or null when it has none. */
export function boxSettings(cfg) {
  if (!cfg.box) return null
  const b = { memoryGb: 2, cpus: 2, busy: 2, registries: [], installScripts: false, env: {}, packages: 'rules', packageAgeDays: 7, ...cfg.box }
  if (!['rules', 'report'].includes(b.packages)) throw new Error("box.packages must be 'rules' (agents may add packages that pass them) or 'report' (they only say what they need).")
  if (!(Number(b.packageAgeDays) >= 0)) throw new Error('box.packageAgeDays must be a number of days.')
  b.ollama = ollamaSettings(cfg)
  if (typeof b.image !== 'string' || !/^\w[\w./:@-]*$/.test(b.image)) throw new Error("box.image must name a Docker image, for example 'node:22-bookworm'.")
  for (const key of ['memoryGb', 'cpus', 'busy']) if (!(Number(b[key]) > 0)) throw new Error(`box.${key} must be a number above 0.`)
  for (const host of b.registries) if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) throw new Error(`box.registries takes host names such as 'npm.example.com', not "${host}".`)
  return b
}

const TOOL = {
  npm: { name: /^(@[\w.-]+\/)?\w[\w.-]*$/, install: (n, v) => ['npm', 'install', '-g', `${n}@${v}`] },
  pip: { name: /^\w[\w.-]*$/, install: (n, v) => ['pip', 'install', '--no-cache-dir', `${n}==${v}`] },
  go: { name: /^\w[\w.~-]*(\/[\w.~-]+)+$/, install: (n, v) => ['env', 'GOBIN=/usr/local/bin', 'go', 'install', `${n}@${v}`] }
}

/** Checks a skill's tool, such as `npm:eslint@9.17.0`. The version must be exact. Returns { kind, name, version }. */
export function parseTool(text) {
  const match = String(text).trim().match(/^(npm|pip|go):(.+)@([^@]+)$/)
  if (!match || !TOOL[match[1]].name.test(match[2]) || !/^v?\d+\.\d+[\w.+-]*$/.test(match[3])) {
    throw new Error(`"${text}" is not a tool with an exact version. Write it like npm:eslint@9.17.0, pip:ruff@0.8.4 or go:honnef.co/go/tools/cmd/staticcheck@v0.5.1.`)
  }
  return { kind: match[1], name: match[2], version: match[3] }
}

export function toolsDockerfile(image, tools) {
  const steps = tools.map((text) => {
    const { kind, name, version } = parseTool(text)
    return `RUN ${JSON.stringify(TOOL[kind].install(name, version))}`
  })
  return `${[`FROM ${image}`, 'USER 0', ...steps].join('\n')}\n`
}

/** What Docker calls a worktree's volumes and containers. The hash keeps two repos' `story-12` apart. */
export const boxName = (worktree) =>
  `ap-box-${path.basename(worktree).toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40)}-${sha(path.resolve(worktree).toLowerCase()).slice(0, 8)}`

/** The box of a worktree: plain data, so it can be handed to the `box` command in a file. */
export function makeBox(cfg, worktree, { env = {}, tools = [] } = {}) {
  const b = boxSettings(cfg)
  return {
    name: boxName(worktree),
    worktree,
    image: b.image,
    tools: tools.map(String),
    memoryGb: Number(b.memoryGb),
    cpus: Number(b.cpus),
    busy: Number(b.busy),
    registries: [...REGISTRIES, ...b.registries],
    installScripts: Boolean(b.installScripts),
    packages: b.packages,
    packageAgeDays: Number(b.packageAgeDays),
    ollama: b.ollama,
    env
  }
}

// ---------------------------------------------------------------- docker

const live = new Set() // containers of this process, to remove if it is stopped

/** Removes the containers of a process that is exiting. */
export function killBoxes() {
  if (live.size) run('docker', ['rm', '-f', ...live], { timeoutMs: 20_000 })
  live.clear()
}

/** Runs docker. `data` is stdout as bytes; `out` is everything as text. `stream` copies it through as it comes. */
function docker(args, { input, timeoutMs = 5 * 60_000, stream = false, onData } = {}) {
  return new Promise((done) => {
    const stdout = []
    const all = []
    let failure = ''
    const child = spawn('docker', args, { windowsHide: true })
    const timer = setTimeout(() => {
      failure = `Timed out after ${Math.round(timeoutMs / 60000)} minutes.`
      killTree(child.pid)
    }, timeoutMs)
    const finish = (code) => {
      clearTimeout(timer)
      const data = Buffer.concat(stdout)
      done({
        ok: code === 0 && !failure,
        code,
        data,
        stdout: data.toString('utf8'),
        out: Buffer.concat(all).toString('utf8') + (failure ? `\n${failure}` : ''),
        timedOut: Boolean(failure)
      })
    }
    child.stdout.on('data', (chunk) => {
      stdout.push(chunk)
      all.push(chunk)
      if (stream) process.stdout.write(chunk)
      onData?.(chunk)
    })
    child.stderr.on('data', (chunk) => {
      all.push(chunk)
      if (stream) process.stderr.write(chunk)
    })
    child.on('error', (error) => {
      failure = error.message
      finish(null)
    })
    child.on('close', finish)
    child.stdin.on('error', () => {}) // the command may exit without reading its input
    child.stdin.end(input || '')
  })
}

async function mustDocker(args, opts) {
  const result = await docker(args, opts)
  if (!result.ok) throw new Error(`docker ${args.slice(0, 2).join(' ')} failed: ${result.out.trim().split('\n').slice(-12).join('\n')}`)
  return result
}

/** Throws, saying what to do, when Docker does not answer. */
export async function needDocker() {
  const result = await docker(['version', '--format', '{{.Server.Os}}'], { timeoutMs: 30_000 })
  if (!result.ok) throw new Error('Docker is not running, and this repo runs its commands in a box. Start Docker, then start the runner again.')
  if (result.stdout.trim() !== 'linux') throw new Error('Docker is set to Windows containers. Boxes need Linux containers.')
}

const hasImage = async (tag) => (await docker(['image', 'inspect', '-f', '{{.Id}}', tag])).ok

async function needImage(tag) {
  if (!(await hasImage(tag))) await mustDocker(['pull', '-q', tag], { timeoutMs: 20 * 60_000 })
}

/** The image a box runs: the repo's, or one built from it, once, with the skill's tools. */
async function imageOf(box) {
  await needImage(box.image)
  if (!box.tools.length) return box.image
  const file = toolsDockerfile(box.image, box.tools)
  const tag = `agent-pipeline-box:${sha(file).slice(0, 16)}`
  if (!(await hasImage(tag))) await mustDocker(['build', '-q', '-t', tag, '--label', `${LABEL}=1`, '-'], { input: file, timeoutMs: 20 * 60_000 })
  return tag
}

// ---------------------------------------------------------------- taking turns

/** Takes the first free of `count` places, waiting as long as it takes. A dead process's place is free. Returns a release. */
async function take(name, count = 1) {
  mkdirSync(DIR, { recursive: true })
  for (;;) {
    for (let i = 0; i < count; i++) {
      const file = path.join(DIR, `${name}.${i}.pid`)
      const holder = Number(readJson(file, 0))
      if (holder && !pidAlive(holder)) rmSync(file, { force: true })
      try {
        writeFileSync(file, String(process.pid), { flag: 'wx' })
        return () => rmSync(file, { force: true })
      } catch {
        // taken
      }
    }
    await sleep(300)
  }
}

// ---------------------------------------------------------------- source in, changes out

const LIST = 'cd /work && find . -name node_modules -prune -o \\( -type f -o -type l \\) -print0'
const inBox = (container, script, opts) => docker(['exec', '-i', container, 'sh', '-c', script], opts)
const listed = (result) => result.stdout.split('\0').filter((p) => p.startsWith('./')).map((p) => p.slice(2))
const nul = (paths) => paths.map((p) => `./${p}\0`).join('')

/** Makes the work folder match the worktree. Build output and caches (what git ignores) stay, so the next command is quick. */
async function copyIn(box, container, source) {
  const extra = listed(await inBox(container, LIST)).filter((p) => !source.has(p))
  const keep = ignored(box.worktree, extra)
  const stale = extra.filter((p) => !keep.has(p))
  if (stale.length) await inBox(container, 'cd /work && xargs -0 rm -rf --', { input: nul(stale) })
  const tar = packTar([...source].map(([name, file]) => ({ ...file, path: name })))
  const result = await inBox(container, 'cd /work && tar -xf -', { input: tar })
  if (!result.ok) throw new Error(`The source could not be copied into the box: ${result.out.trim().split('\n').slice(-3).join('\n')}`)
}

/** Brings what the command changed back to the worktree. Returns { changed, refused }. */
async function copyOut(box, container, source) {
  const there = listed(await inBox(container, LIST))
  const added = there.filter((p) => !source.has(p))
  const skip = ignored(box.worktree, added)
  const refused = added.filter((p) => !skip.has(p) && !mayReturn(p))
  const ask = there.filter((p) => (source.has(p) ? source.get(p).data : !skip.has(p)) && mayReturn(p))
  if (!ask.length) return { changed: [], refused }
  const sums = (await inBox(container, 'cd /work && xargs -0 sha256sum --', { input: nul(ask) })).stdout
  const changed = []
  for (const line of sums.split('\n')) {
    const match = line.match(/^([0-9a-f]{64}) [ *]\.\/(.+)$/)
    if (match && source.get(match[2])?.hash !== match[1]) changed.push(match[2])
  }
  if (!changed.length) return { changed, refused }
  if (changed.length > 500) throw new Error(`The command changed ${changed.length} files. At most 500 are copied back.`)
  const tar = await inBox(container, 'cd /work && xargs -0 tar -cf - --', { input: nul(changed) })
  if (tar.data.length > 100 * 1024 * 1024) throw new Error('The command changed more than 100 MB of files, so they were not copied back.')
  const back = writeBack(box.worktree, source, new Set(changed), unpackTar(tar.data))
  return { changed: back.changed, refused: [...refused, ...back.refused] }
}

// ---------------------------------------------------------------- the registry gate

/**
 * Opens the box's gates on a network of its own: the package gate while installing,
 * the model gate when the repo lists Ollama models. Returns { network, env, close };
 * close gives what each refused: { hosts, models }.
 */
async function openGates(box, { install }) {
  const gates = []
  if (install) gates.push(await openGate(box))
  try {
    if (box.ollama) gates.push(await openModelGate(box, gates[0]?.network))
  } catch (error) {
    for (const g of gates) await g.close()
    throw error
  }
  return {
    network: gates[0].network,
    env: Object.assign({}, ...gates.map((g) => g.env)),
    close: async () => {
      const refused = { hosts: [], models: [] }
      for (const g of [...gates].reverse()) Object.assign(refused, { [g.kind]: await g.close() })
      return refused
    }
  }
}

/** The network a box's gates share: internal, and the Docker host has no address on it. */
async function makeNetwork(box) {
  const network = `${box.name}-net`
  await docker(['network', 'rm', network])
  await mustDocker(['network', 'create', '--internal', '-o', 'com.docker.network.bridge.gateway_mode_ipv4=isolated', '--label', `${LABEL}=1`, network])
  return network
}

/** Starts a gate container on the network, with a way out through Docker's bridge. */
async function startGate(name, network, alias, env, script) {
  live.add(name)
  await mustDocker([
    'run', '-d', '--name', name, '--label', `${LABEL}=1`, '--network', network, '--network-alias', alias, '--add-host', 'host.docker.internal:host-gateway',
    '--user', USER, '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--memory', '128m',
    ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]), GATE_IMAGE, 'node', '-e', readFileSync(script, 'utf8')
  ])
  await mustDocker(['network', 'connect', 'bridge', name])
  for (let i = 0; !/^ready$/m.test((await docker(['logs', name])).out); i++) {
    if (i > 50) throw new Error(`The ${alias} gate did not start.`)
    await sleep(100)
  }
}

/** The model gate (box-model-gate.cjs): Ollama for the listed models, at http://ollama:11434. */
async function openModelGate(box, shared) {
  const gate = `${box.name}-models`
  await docker(['rm', '-f', gate])
  await needImage(GATE_IMAGE)
  const network = shared || (await makeNetwork(box))
  const close = async () => {
    const logs = (await docker(['logs', gate])).out
    await docker(['rm', '-f', gate])
    live.delete(gate)
    if (!shared) await docker(['network', 'rm', network])
    return [...new Set([...logs.matchAll(/^refused (.+)$/gm)].map((m) => m[1]))]
  }
  try {
    await startGate(gate, network, 'ollama', { MODELS: box.ollama.models.join(','), UPSTREAM: box.ollama.upstream }, MODEL_GATE_SCRIPT)
  } catch (error) {
    await close()
    throw error
  }
  return { kind: 'models', network, close, env: { OLLAMA_HOST: 'http://ollama:11434', NO_PROXY: 'gate,ollama', no_proxy: 'gate,ollama' } }
}

/** Opens the way to the package registries. Returns { kind, network, env, close }; close gives the hosts it refused. */
async function openGate(box) {
  const network = `${box.name}-net`
  const gate = `${box.name}-gate`
  await docker(['rm', '-f', gate])
  await docker(['network', 'rm', network])
  await needImage(GATE_IMAGE)
  // `isolated`: the Docker host has no address on this network, so ports published there (databases) are out of reach.
  await mustDocker(['network', 'create', '--internal', '-o', 'com.docker.network.bridge.gateway_mode_ipv4=isolated', '--label', `${LABEL}=1`, network])
  live.add(gate)
  const close = async () => {
    const logs = (await docker(['logs', gate])).out
    await docker(['rm', '-f', gate])
    live.delete(gate)
    await docker(['network', 'rm', network])
    return [...new Set([...logs.matchAll(/^refused (\S+)$/gm)].map((m) => m[1]))]
  }
  try {
    await mustDocker([
      'run', '-d', '--name', gate, '--label', `${LABEL}=1`, '--network', network, '--network-alias', 'gate',
      '--user', USER, '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--memory', '128m',
      '-e', `ALLOW=${box.registries.join(',')}`, '-e', `GO_UPSTREAM=${GO_PROXY}`, '-e', `GO_FILES=${GO_FILES}`,
      GATE_IMAGE, 'node', '-e', readFileSync(GATE_SCRIPT, 'utf8')
    ])
    await mustDocker(['network', 'connect', 'bridge', gate])
    for (let i = 0; !/^ready$/m.test((await docker(['logs', gate])).out); i++) {
      if (i > 50) throw new Error('The package gate did not start.')
      await sleep(100)
    }
  } catch (error) {
    await close()
    throw error
  }
  const url = 'http://gate:3128'
  // Go fetches modules from the gate itself (see box-gate.cjs), and checks them against sum.golang.org.
  return { kind: 'hosts', network, close, env: { HTTPS_PROXY: url, HTTP_PROXY: url, https_proxy: url, http_proxy: url, GOPROXY: `${url}/go`, NO_PROXY: 'gate,ollama', no_proxy: 'gate,ollama' } }
}

// ---------------------------------------------------------------- running a command

/** Caches go in the box's home volume: the container's own disk is read-only. */
const HOME_ENV = {
  HOME: '/home/box',
  TMPDIR: '/home/box/tmp',
  CI: 'true',
  GOPATH: '/home/box/go',
  GOCACHE: '/home/box/.cache/go-build',
  GOFLAGS: '-buildvcs=false', // there is no .git in a box
  GOTOOLCHAIN: 'local',
  npm_config_cache: '/home/box/.npm',
  PIP_CACHE_DIR: '/home/box/.cache/pip',
  CARGO_HOME: '/home/box/.cargo'
}

async function ensureVolumes(box, image) {
  const names = [`${box.name}-work`, `${box.name}-home`]
  const missing = []
  for (const name of names) if (!(await docker(['volume', 'inspect', name])).ok) missing.push(name)
  if (!missing.length) return
  for (const name of missing) await mustDocker(['volume', 'create', '--label', `${LABEL}=1`, name])
  // A new volume belongs to root; commands do not run as root.
  await mustDocker([
    'run', '--rm', '--network', 'none', '--user', '0', '-v', `${names[0]}:/work:nocopy`, '-v', `${names[1]}:/home/box:nocopy`,
    '--entrypoint', 'sh', image, '-c', `mkdir -p /home/box/tmp && chown -R ${USER} /work /home/box`
  ])
}

async function startContainer(box, container, image, network, env, seconds) {
  live.add(container)
  await mustDocker([
    'run', '-d', '--rm', '--init', '--name', container, '--label', `${LABEL}=1`, '--network', network,
    '--user', USER, '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '1024',
    '--memory', `${box.memoryGb}g`, '--memory-swap', `${box.memoryGb}g`, '--cpus', String(box.cpus), '--tmpfs', '/tmp:exec,size=256m',
    '-v', `${box.name}-work:/work:nocopy`, '-v', `${box.name}-home:/home/box:nocopy`, '-w', '/work',
    ...Object.entries(env).flatMap(([key, value]) => ['-e', `${key}=${value}`]),
    // If this process is killed, the container still ends by itself.
    '--entrypoint', 'sleep', image, String(seconds)
  ])
}

/** Notes the most memory the programs in a container use, file caches left out. */
function watchMemory(container, timeoutMs) {
  let peak = 0
  const done = docker(['exec', container, 'sh', '-c', 'while :; do grep "^anon " /sys/fs/cgroup/memory.stat; sleep 0.5; done'], {
    timeoutMs,
    onData: (chunk) => {
      for (const match of String(chunk).matchAll(/anon (\d+)/g)) peak = Math.max(peak, Number(match[1]))
    }
  })
  return { done, peakMb: () => Math.round(peak / 1048576) }
}

/**
 * Runs a command in the box: a string for its shell, or an array as it is.
 *   install     with the package registries in reach (setup steps)
 *   giveBack    write the files it changed back to the worktree (an agent's own command)
 *   stream      copy its output through as it comes
 *   env         more environment
 * Resolves to { ok, code, out, stdout } like runAsync, with { changed, refused, refusedHosts, usage }.
 * A command that fails resolves; only a box that cannot run at all throws.
 */
export async function runInBox(box, command, { install = false, giveBack = false, stream = false, env = {}, timeoutMs = 20 * 60_000 } = {}) {
  const began = Date.now()
  const releaseBox = await take(box.name)
  const container = `${box.name}-run`
  let releasePlace
  let gate
  try {
    releasePlace = await take('busy', box.busy)
    const started = Date.now()
    const image = await imageOf(box)
    await docker(['rm', '-f', container]) // left by a process that was killed
    await ensureVolumes(box, image)
    if (install || box.ollama) gate = await openGates(box, { install })
    const vars = { ...HOME_ENV, ...(box.installScripts ? {} : { npm_config_ignore_scripts: 'true' }), ...box.env, ...env, ...gate?.env }
    await startContainer(box, container, image, gate ? gate.network : 'none', vars, Math.ceil(timeoutMs / 1000) + 300)
    const source = readSource(box.worktree)
    await copyIn(box, container, source)

    const ready = Date.now()
    const memory = watchMemory(container, timeoutMs + 60_000)
    const result = await docker(['exec', container, ...(Array.isArray(command) ? command : ['sh', '-c', command])], { timeoutMs, stream })
    const ended = Date.now()

    const oom = /oom_kill [1-9]/.test((await docker(['exec', container, 'cat', '/sys/fs/cgroup/memory.events'])).stdout)
    const back = giveBack && !result.timedOut ? await copyOut(box, container, source) : { changed: [], refused: [] }
    await docker(['rm', '-f', container])
    live.delete(container)
    await memory.done
    const refused = gate ? await gate.close() : { hosts: [], models: [] }
    const refusedHosts = refused.hosts
    const refusedModels = refused.models
    gate = null

    const notes = []
    if (oom) notes.push(`The command ran out of its ${box.memoryGb} GB of memory. Raise box.memoryGb in the repo's config if it needs more.`)
    if (refusedHosts.length) notes.push(`The package gate refused: ${refusedHosts.join(', ')}. Add a registry the repo needs to box.registries in its config.`)
    if (refusedModels.length) notes.push(`The model gate refused: ${refusedModels.join('; ')}. Only chat, generate and embed with the models in the repo's ollama.models get through.`)
    const said = notes.map((note) => `\n[box] ${note}`).join('')
    if (stream && said) process.stderr.write(`${said}\n`)
    const usage = {
      at: new Date(began).toISOString(),
      box: box.name,
      command: Array.isArray(command) ? command.join(' ') : command,
      code: result.code,
      install,
      waitMs: started - began,
      startMs: ready - started,
      runMs: ended - ready,
      totalMs: Date.now() - began,
      peakMb: memory.peakMb(),
      oom
    }
    appendFileSync(USAGE, `${JSON.stringify(usage)}\n`)
    return { ok: result.ok, code: result.code, out: result.out + said, stdout: result.stdout, ...back, refusedHosts, refusedModels, usage }
  } finally {
    if (live.has(container)) {
      await docker(['rm', '-f', container])
      live.delete(container)
    }
    if (gate) await gate.close()
    releasePlace?.()
    releaseBox()
  }
}

/** Deletes a worktree's box: its volumes, and any container still on them. */
export function removeBox(worktree) {
  const name = boxName(worktree)
  run('docker', ['rm', '-f', `${name}-run`, `${name}-gate`, `${name}-models`], { timeoutMs: 30_000 })
  run('docker', ['network', 'rm', `${name}-net`], { timeoutMs: 30_000 })
  run('docker', ['volume', 'rm', '-f', `${name}-work`, `${name}-home`], { timeoutMs: 60_000 })
  for (const file of [`${name}.json`, `${name}-read.json`]) rmSync(path.join(DIR, file), { force: true })
}

// ---------------------------------------------------------------- agents

/** `go test*` in the config becomes `box go test*`: the agent's only way to run it. */
export const boxed = (patterns) => patterns.map((pattern) => `box ${pattern}`)

/**
 * What an agent of a boxed repo is started with, since it runs on this computer.
 * Restricted mode keeps its file tools inside the worktree, ignores settings and
 * hooks it finds there, and refuses changes to git's and Claude Code's own files.
 * MCP servers would run outside the box. git diff can read and write any file when
 * given these options. Best effort for what git can reach: the box is the real wall.
 */
export const AGENT_ARGS = [
  '--restricted',
  '--strict-mcp-config',
  '--disallowedTools',
  ['diff', 'log', 'show'].flatMap((c) => [`Bash(git ${c} *--no-i*)`, `Bash(git ${c} *--ou*)`]).join(',')
]

/** What an agent's environment needs for the `box` command. `giveBack: false` for an agent that may only read. */
export function agentBoxEnv(box, { giveBack, repo = '', key = '' }) {
  const file = path.join(DIR, `${box.name}${giveBack ? '' : '-read'}.json`)
  writeJson(file, { ...box, giveBack, repo, key })
  const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === 'path') || 'PATH'
  // Claude Code gives a command two minutes by default. One may wait its turn first, so five; a hung test should not cost more.
  return { AGENT_PIPELINE_BOX: file, BASH_DEFAULT_TIMEOUT_MS: '300000', [pathKey]: `${SHIM_DIR}${path.delimiter}${process.env[pathKey] || ''}` }
}

/**
 * `box add npm:left-pad`: the package rules decide (see packages.mjs), then it is
 * installed in the box with the registries open. Every answer goes in the evidence log.
 */
async function addPackage(box, specs) {
  const { checkPackage, installCommand, parseRequest } = await import('./packages.mjs')
  const { addEvidence } = await import('./evidence.mjs')
  const note = (text) => box.repo && addEvidence(box.repo, box.key || 'box', 'package', text)
  if (box.packages === 'report') {
    console.error('[box] This repo does not let agents add packages. Do the rest, and say in your report: "Needs package: <name>, because <why>".')
    return 1
  }
  if (specs.length !== 1) {
    console.error('[box] Ask for one package at a time: box add npm:<name>, box add pip:<name> or box add go:<module>, with @<version> if you need one.')
    return 2
  }
  let request
  try {
    request = parseRequest(specs[0])
  } catch (error) {
    console.error(`[box] ${error.message}`)
    return 2
  }
  const verdict = await checkPackage(request, { minDays: box.packageAgeDays ?? 7, goVersion: box.image.match(/^golang:(\d+\.\d+)/)?.[1] || '' })
  if (!verdict.ok) {
    console.error(`[box] Refused: ${verdict.why}`)
    note(`Refused ${request.kind}:${request.name}${request.version ? `@${request.version}` : ''}: ${verdict.why}`)
    return 1
  }
  console.error(`[box] ${verdict.why} Installing it${box.giveBack ? '' : ' for this run only'}, with install scripts off.`)
  const result = await runInBox(box, installCommand(request, verdict.version, { forRun: !box.giveBack }), { install: true, giveBack: box.giveBack, stream: true })
  if (!result.ok) {
    note(`Install of ${request.kind}:${request.name}@${verdict.version} failed`)
    return result.code ?? 1
  }
  note(`Added ${request.kind}:${request.name}@${verdict.version}${box.giveBack ? '' : ' for this run only'}: ${verdict.why}`)
  if (result.changed.length) console.error(`[box] Changed, and copied to your worktree: ${result.changed.join(', ')}. A change to the manifest or lockfile holds the pull request for the owner's approval.`)
  return 0
}

/** The `box` command itself (`agent-pipeline box -- <command>`), as an agent runs it. Resolves to its exit code. */
export async function boxCommand(command) {
  const file = process.env.AGENT_PIPELINE_BOX
  const box = file && existsSync(file) ? readJson(file, null) : null
  if (!box) throw new Error('There is no box here. The pipeline sets one up for the agents of a repo with `box` in its config.')
  process.on('exit', killBoxes)
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(130))
  if (command[0] === 'add') return addPackage(box, command.slice(1))
  const result = await runInBox(box, command, { giveBack: box.giveBack, stream: true })
  if (result.changed.length) console.error(`[box] Changed by the command, and copied to your worktree: ${result.changed.join(', ')}`)
  if (result.refused.length) console.error(`[box] Not copied back: ${result.refused.slice(0, 10).join(', ')}`)
  return result.code ?? 1
}
