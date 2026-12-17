import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

process.env.AGENT_PIPELINE_HOME = mkdtempSync(path.join(os.tmpdir(), 'evidence-test-'))
const { repoPaths } = await import('../src/core.mjs')
const { addEvidence, checkEvidence, readEvidence } = await import('../src/evidence.mjs')

test('events chain, read back by key, and a changed line breaks the chain there', () => {
  const repo = 'me/app'
  addEvidence(repo, '#41', 'started', 'Box started from commit a91c')
  addEvidence(repo, '#42', 'checks', 'Checks passed', { round: 2 })
  addEvidence(repo, '#41', 'review', 'Review passed, 4 of 4 criteria met')
  assert.deepEqual(readEvidence(repo, ['#41']).map((e) => e.kind), ['started', 'review'])
  assert.equal(readEvidence(repo)[1].data.round, 2)
  assert.deepEqual(checkEvidence(repo), { ok: true, events: 3, broken: 0 })

  const file = path.join(repoPaths(repo).dir, 'evidence.jsonl')
  const lines = readFileSync(file, 'utf8').split('\n')
  lines[1] = lines[1].replace('Checks passed', 'Checks were fine')
  writeFileSync(file, lines.join('\n'))
  assert.deepEqual(checkEvidence(repo), { ok: false, events: 3, broken: 2 })
})

test('a line taken out breaks the chain too', () => {
  const repo = 'me/other'
  for (const n of [1, 2, 3]) addEvidence(repo, `#${n}`, 'started', 'x')
  const file = path.join(repoPaths(repo).dir, 'evidence.jsonl')
  const lines = readFileSync(file, 'utf8').split('\n')
  lines.splice(1, 1)
  writeFileSync(file, lines.join('\n'))
  assert.equal(checkEvidence(repo).broken, 2)
})
