// The base branch a repo's stories start from: its config, then Limits → Branches, then GitHub's default.
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

const home = mkdtempSync(path.join(os.tmpdir(), 'ap-base-'))
process.env.AGENT_PIPELINE_HOME = home
const { baseBranch, baseSetting, repos, setRepoBase } = await import('../src/core.mjs')

writeFileSync(path.join(home, 'repos.json'), JSON.stringify([{ name: 'owner/app', path: '/repos/app' }, { name: 'owner/api', path: '/repos/api' }]))

test('with nothing set, the base is GitHub\'s default', () => {
  assert.deepEqual(baseSetting('owner/app', {}), { branch: '', from: '' })
})

test('a branch picked in Limits is the base, and clearing it goes back to the default', () => {
  setRepoBase('owner/app', 'dev')
  assert.deepEqual(baseSetting('owner/app', {}), { branch: 'dev', from: 'limits' })
  assert.equal(baseBranch({ name: 'owner/app', path: '/nowhere' }, {}), 'dev')
  assert.deepEqual(baseSetting('owner/api', {}), { branch: '', from: '' }, 'other repos keep theirs')
  setRepoBase('owner/app', '')
  assert.deepEqual(baseSetting('owner/app', {}), { branch: '', from: '' })
  assert.equal('baseBranch' in repos().find((r) => r.name === 'owner/app'), false)
})

test('the repo config wins over Limits', () => {
  setRepoBase('owner/app', 'dev')
  assert.deepEqual(baseSetting('owner/app', { baseBranch: 'release' }), { branch: 'release', from: 'config' })
  assert.equal(baseBranch({ name: 'owner/app', dir: '/nowhere' }, { baseBranch: 'release' }), 'release')
})

test('only branch names, and only registered repos', () => {
  assert.throws(() => setRepoBase('owner/app', '--force'), /not a branch name/)
  assert.throws(() => setRepoBase('owner/app', 'a..b'), /not a branch name/)
  assert.throws(() => setRepoBase('owner/app', 'dev; rm -rf'), /not a branch name/)
  assert.throws(() => setRepoBase('owner/other', 'dev'), /not one of your repos/)
  setRepoBase('owner/app', 'feature/next-1.2')
  assert.equal(baseSetting('owner/app', {}).branch, 'feature/next-1.2')
})
