import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

const root = mkdtempSync(path.join(os.tmpdir(), 'skills-test-'))
process.env.AGENT_PIPELINE_HOME = root // before skills.mjs reads it
const { DEFAULT_SKILL_SETTINGS, DRAFT_DIR, listDrafts, readDraft } = await import('../src/skills.mjs')
after(() => rmSync(root, { recursive: true, force: true }))

const save = (draft) => {
  mkdirSync(DRAFT_DIR, { recursive: true })
  writeFileSync(path.join(DRAFT_DIR, `${draft.id}.json`), JSON.stringify(draft))
}

test('a draft saved before a setting existed gets its default, and keeps its own values', () => {
  const { tools, ...older } = { ...DEFAULT_SKILL_SETTINGS, commands: ['git diff*'] }
  save({ id: 'aaaaaaaaaaaa', status: 'ready', settings: older })
  for (const draft of [readDraft('aaaaaaaaaaaa'), listDrafts()[0]]) {
    assert.deepEqual(draft.settings, { ...older, tools })
  }
})

test('a draft with no settings yet stays without them', () => {
  save({ id: 'bbbbbbbbbbbb', status: 'failed' })
  assert.equal(readDraft('bbbbbbbbbbbb').settings, undefined)
})
