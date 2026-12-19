// Fixing a broken base branch: the fixing agent's prompt, when the crew may try, and the fix action's permissions.
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

const home = mkdtempSync(path.join(os.tmpdir(), 'ap-basefix-'))
process.env.AGENT_PIPELINE_HOME = home
const { fixPrompt, fixRefusal, fixTitle } = await import('../src/basefix.mjs')
const { TEMPLATES, cleanAgent, carryOut, describeAction, formatAgent, levelFor, parseAgent, saveAgent } = await import('../src/crew.mjs')

const check = { kind: 'check', base: 'main', check: 'Build', command: 'npm run build', title: '"Build" fails on main', output: "Module not found: Can't resolve '@radix-ui/react-icons'", runDir: '/runs/0/x', at: '2026-12-17T04:30:00.000Z' }
const cfg = { setup: ['npm ci'], checks: [{ name: 'Lint', run: 'npm run lint' }, { name: 'Build', run: 'npm run build' }] }

test('a failing check gets a prompt with its output, the setup, the other checks, and the rule to fix the code', () => {
  const p = fixPrompt(check, cfg)
  assert.match(p, /^"Build" fails on the base branch main, before any agent has changed anything: `npm run build`/)
  assert.match(p, /@radix-ui\/react-icons/)
  assert.match(p, /Run the setup first: `npm ci`/)
  assert.match(p, /the other checks too, as a fix must not break them: `npm run lint`\./)
  assert.match(p, /Fix the code, not the checks/)
  assert.match(p, /\/runs\/0\/x/)
})

test('setup and service failures keep their own prompts', () => {
  assert.match(fixPrompt({ kind: 'setup', base: 'main', command: 'npm ci', output: 'ERESOLVE' }, cfg), /^Setup fails on the base branch main: `npm ci`[\s\S]*- `npm ci`/)
  assert.match(fixPrompt({ kind: 'service', title: 'postgres is down', output: 'refused' }, cfg), /^A service this repo needs is down/)
  assert.equal(fixTitle(check), 'Make the base branch pass Build')
  assert.equal(fixTitle({ kind: 'setup' }), 'Make the base branch pass setup')
})

test('the crew tries one fix per failure, and none while another is open or running', () => {
  const alive = () => true
  const dead = () => false
  assert.equal(fixRefusal(check, null, [], alive), '')
  assert.match(fixRefusal(null, null), /Nothing is failing/)
  assert.match(fixRefusal({ ...check, kind: 'service' }, null), /service is down/)
  assert.match(fixRefusal(check, { failureAt: check.at, status: 'working', chat: 7, pid: 1 }, [], alive), /being fixed already \(chat 7\)/)
  assert.match(fixRefusal(check, { failureAt: check.at, status: 'failed', why: 'Still failing: Build.' }, [], alive), /One fix was tried .*Still failing: Build/)
  // A fix cut short by a server restart may start again.
  assert.equal(fixRefusal(check, { failureAt: check.at, status: 'working', pid: 1 }, [], dead), '')
  // A fix of an earlier failure does not count against this one.
  assert.equal(fixRefusal(check, { failureAt: '2026-12-01T00:00:00.000Z', status: 'failed' }, [], alive), '')
  assert.match(fixRefusal(check, null, [{ number: 6, title: 'Make the base branch build' }], alive), /#6 .* is open/)
  assert.equal(fixRefusal(check, null, [{ number: 9, title: 'Add a pricing page' }], alive), '')
})

test('fix is a permission like the others, lowered by trust, and the Base keeper has it', () => {
  const keeper = (trust) => cleanAgent({ ...TEMPLATES['base-keeper'], id: 'base-keeper', trust })
  assert.equal(keeper('act').perms.fix, 'allowed')
  assert.equal(levelFor(keeper('watch'), 'fix'), 'watch')
  assert.equal(levelFor(keeper('suggest'), 'fix'), 'ask')
  assert.equal(levelFor(keeper('act'), 'fix'), 'allowed')
  assert.equal(levelFor(keeper('own'), 'fix'), 'allowed')
  assert.equal(levelFor(cleanAgent({ ...TEMPLATES.steward, id: 'steward', trust: 'own' }), 'fix'), 'never')
  // It survives the agent file, and merge still never does.
  const back = parseAgent(formatAgent(keeper('own')), 'base-keeper')
  assert.equal(back.perms.fix, 'allowed')
  assert.equal(back.perms.merge, 'never')
  assert.equal(describeAction({ type: 'fix', repo: 'o/a', why: 'Build fails' }), 'Fix the base branch of o/a: Build fails')
})

test('an allowed fix goes to the server hook with the agent and its trust; at watch it is only noted', async () => {
  writeFileSync(path.join(home, 'repos.json'), JSON.stringify([{ name: 'o/a', path: home }]))
  const started = []
  const hooks = { fixBase: async (name, a) => started.push([name, a.trust]) }
  const own = cleanAgent({ ...TEMPLATES['base-keeper'], id: 'base-keeper', trust: 'own' })
  saveAgent(own)
  const done = await carryOut(own, [{ type: 'fix', repo: 'o/a', why: 'Build fails' }], [], hooks)
  assert.equal(done[0].outcome, 'done')
  assert.deepEqual(started, [['o/a', 'own']])
  const elsewhere = await carryOut(own, [{ type: 'fix', repo: 'nobody/nothing', why: 'x' }], [], hooks)
  assert.match(elsewhere[0].text, /not one of Base keeper's repos/)
  const watching = await carryOut({ ...own, trust: 'watch' }, [{ type: 'fix', repo: 'o/a', why: 'Build fails' }], [], hooks)
  assert.equal(watching[0].outcome, 'noted')
  assert.equal(started.length, 1)
})
