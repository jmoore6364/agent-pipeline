// Boxes against a real Docker. Without one, only the settings are tested.

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'

const root = mkdtempSync(path.join(os.tmpdir(), 'box-test-'))
process.env.AGENT_PIPELINE_HOME = path.join(root, 'home') // before box.mjs reads it
const { agentBoxEnv, boxName, boxSettings, boxed, makeBox, parseTool, removeBox, runInBox, toolsDockerfile } = await import('../src/box.mjs')

const IMAGE = 'node:22-alpine'
const docker = spawnSync('docker', ['version', '--format', '{{.Server.Os}}'], { encoding: 'utf8' }).stdout?.trim() === 'linux'
const needs = { skip: docker ? false : 'Docker is not running' }
const worktree = path.join(root, 'story-1')
const file = (name) => path.join(worktree, name)
const cfg = { box: { image: IMAGE, memoryGb: 0.5 } }
const box = makeBox(cfg, worktree, { env: { FROM_CONFIG: 'yes' } })
const node = (script) => ['node', '-e', script]

before(() => {
  mkdirSync(worktree)
  const git = (...args) => execFileSync('git', args, { cwd: worktree })
  git('init', '-q')
  writeFileSync(file('.gitignore'), 'cache/\n.env\n')
  writeFileSync(file('.env'), 'SECRET=real')
  writeFileSync(file('a.txt'), 'a\n')
  git('add', '-A')
})
after(() => {
  if (docker) removeBox(worktree)
  rmSync(root, { recursive: true, force: true, maxRetries: 5 })
})

// ---------------------------------------------------------------- settings

test('box settings have defaults and say what is wrong', () => {
  assert.equal(boxSettings({}), null)
  assert.equal(boxSettings(cfg).cpus, 2)
  assert.throws(() => boxSettings({ box: {} }), /box.image/)
  assert.throws(() => boxSettings({ box: { image: '--privileged' } }), /box.image/)
  assert.throws(() => boxSettings({ box: { image: IMAGE, memoryGb: 0 } }), /memoryGb/)
  assert.throws(() => boxSettings({ box: { image: IMAGE, registries: ['*'] } }), /host names/)
})

test('a tool needs an exact version', () => {
  assert.deepEqual(parseTool('npm:@scope/x@1.2.3'), { kind: 'npm', name: '@scope/x', version: '1.2.3' })
  for (const bad of ['npm:eslint', 'npm:eslint@latest', 'npm:eslint@^9.0.0', 'apt:curl@8.0', 'npm:x; rm -rf /@1.0.0', 'npm:--global@1.0.0']) {
    assert.throws(() => parseTool(bad), /exact version/, bad)
  }
  assert.match(toolsDockerfile(IMAGE, ['npm:eslint@9.17.0']), /RUN \["npm","install","-g","eslint@9.17.0"\]/)
})

test('the same folder name in two repos gives two boxes', () => {
  assert.notEqual(boxName(path.join(root, 'one', 'story-1')), boxName(path.join(root, 'two', 'story-1')))
  assert.deepEqual(boxed(['go test*']), ['box go test*'])
})

// ---------------------------------------------------------------- in Docker

test('runs a command and passes on its output, exit code and environment', needs, async () => {
  const result = await runInBox(box, 'echo "$FROM_CONFIG $EXTRA"; cat a.txt; exit 3', { env: { EXTRA: 'too' } })
  assert.equal(result.code, 3)
  assert.equal(result.ok, false)
  assert.equal(result.stdout, 'yes too\na\n')
})

test('has nothing of this computer in it', needs, async () => {
  const result = await runInBox(box, 'ls -A; id -u; env; mount | grep -iE "host|drvfs|9p" || true')
  assert.doesNotMatch(result.out, /^\.(env|git)$/m)
  assert.match(result.out, /^1000$/m)
  assert.doesNotMatch(result.out, /Users|SECRET|TOKEN/i)
  assert.doesNotMatch(result.out, /9p|drvfs/)
})

test('has no network', needs, async () => {
  const result = await runInBox(box, node("fetch('https://registry.npmjs.org/').then(() => console.log('open'), (e) => console.log('closed', e.cause?.code))"))
  assert.match(result.stdout, /^closed/)
})

test('setup reaches the registries, and only those', needs, async () => {
  const result = await runInBox(box, 'npm view is-number@7.0.0 version; npm view is-number --registry https://example.com/ --fetch-retries 0', { install: true })
  assert.match(result.stdout, /^7\.0\.0$/m)
  assert.deepEqual(result.refusedHosts, ['example.com:443'])
  assert.match(result.out, /package gate refused: example\.com/)
})

test('setup cannot go around the gate, to the internet or to this computer', needs, async () => {
  const tries = ['1.1.1.1:443', 'host.docker.internal:5432', '172.17.0.1:5432', '192.168.65.254:5432']
  const result = await runInBox(
    box,
    node(`const net = require('net'); for (const t of ${JSON.stringify(tries)}) { const [h, p] = t.split(':'); const s = net.connect({ host: h, port: +p, timeout: 3000 }, () => { console.log('open', t); s.destroy() }); s.on('error', () => {}).on('timeout', () => s.destroy()) }`),
    { install: true }
  )
  assert.equal(result.stdout, '')
})

test("a check cannot change the worktree; an agent's command can", needs, async () => {
  const change = 'echo changed > a.txt; mkdir -p new && echo b > new/b.txt; mkdir -p cache && echo c > cache/c'
  assert.deepEqual((await runInBox(box, change)).changed, [])
  assert.equal(readFileSync(file('a.txt'), 'utf8').trim(), 'a')
  // The next command starts from the worktree again, but keeps what git ignores.
  assert.equal((await runInBox(box, 'cat a.txt cache/c; ls new 2>/dev/null | wc -l')).stdout.replace(/\s+/g, ' ').trim(), 'a c 0')

  const result = await runInBox(box, change, { giveBack: true })
  assert.deepEqual(result.changed.sort(), ['a.txt', 'new/b.txt'])
  assert.equal(readFileSync(file('new/b.txt'), 'utf8').trim(), 'b')
  assert.equal(existsSync(file('cache')), false)
})

test('files this computer acts on do not come back', needs, async () => {
  const result = await runInBox(box, 'mkdir -p .git .claude .GIT && echo x > .git/config && echo x > .GIT/config && echo x > .claude/settings.json && echo x > .mcp.json && ln -s /etc/passwd link', { giveBack: true })
  assert.deepEqual(result.changed, [])
  assert.equal(existsSync(file('.claude')), false)
  assert.equal(existsSync(file('.mcp.json')), false)
  assert.equal(existsSync(file('link')), false)
  assert.match(readFileSync(file('.git/config'), 'utf8'), /\[core\]/)
})

test('nothing a command starts outlives it', needs, async () => {
  await runInBox(box, '(sleep 300 &) ; echo started')
  assert.doesNotMatch((await runInBox(box, 'ps -o args')).stdout, /sleep 300$/m)
})

test('says when a command runs out of memory', needs, async () => {
  const result = await runInBox(box, node("const a = []; for (;;) a.push(Buffer.alloc(5e7, 1))"))
  assert.equal(result.ok, false)
  assert.match(result.out, /ran out of its 0\.5 GB/)
})

test('stops a command that takes too long', needs, async () => {
  const result = await runInBox(box, 'sleep 60', { timeoutMs: 1500 })
  assert.equal(result.ok, false)
  assert.match(result.out, /Timed out/)
})

test('a skill gets its tools', needs, async () => {
  const result = await runInBox({ ...box, tools: ['npm:cowsay@1.6.0'] }, ['cowsay', 'moo'])
  assert.match(result.stdout, /< moo >/)
})

test('the `box` command works as an agent types it', needs, () => {
  const env = { ...process.env, ...agentBoxEnv(box, { giveBack: true }) }
  const bash = process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'bash'
  const result = spawnSync(bash, ['-c', `box node -e 'require("fs").writeFileSync("from-agent.txt", process.argv[1])' "/a path/*"`], { cwd: worktree, env, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(readFileSync(file('from-agent.txt'), 'utf8'), '/a path/*')
  assert.match(result.stderr, /Changed by the command.*from-agent\.txt/)
})

test('two commands for one box take turns', needs, async () => {
  const results = await Promise.all([1, 2].map((n) => runInBox(box, `echo ${n}`)))
  assert.deepEqual(results.map((r) => r.stdout.trim()), ['1', '2'])
})

test('a removed box leaves nothing behind', needs, () => {
  removeBox(worktree)
  const left = execFileSync('docker', ['ps', '-aq', '--filter', `name=${box.name}`], { encoding: 'utf8' }) + execFileSync('docker', ['volume', 'ls', '-q', '--filter', `name=${box.name}`], { encoding: 'utf8' })
  assert.equal(left.trim(), '')
})
