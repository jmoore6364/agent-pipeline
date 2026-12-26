import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

process.env.AGENT_PIPELINE_HOME = mkdtempSync(path.join(os.tmpdir(), 'task-list-test-'))
const { acceptanceCriteria, taskListRefs } = await import('../src/core.mjs')

const REPO = 'jmoore6364/activityplatform'

test('a bare reference is a sub-story', () => {
  assert.deepEqual(taskListRefs('- [ ] #9\n- [x] #10', REPO), [9, 10])
})

test('a reference followed by its title is a sub-story', () => {
  const body = [
    '## Stories, in order',
    '',
    '- [ ] #9 Brand foundation: theme tokens, fonts, name, logo',
    '- [ ] #10: Activity card',
    '- [x] #11. Landing page',
    '- [ ] https://github.com/jmoore6364/activityplatform/issues/12 Pricing page',
  ].join('\n')
  assert.deepEqual(taskListRefs(body, REPO), [9, 10, 11, 12])
})

test('ordinary criteria and other repos are not sub-stories', () => {
  const body = [
    '- [ ] The navbar shows the logo',
    '- [ ] #9abc is not a reference',
    '- [ ] Fixes the bug from #9',
    '- [ ] https://github.com/someone/else/issues/3 Their story',
  ].join('\n')
  assert.deepEqual(taskListRefs(body, REPO), [])
})

test('sub-story lines, with or without titles, are not acceptance criteria', () => {
  const body = ['- [ ] #9', '- [ ] #10 Activity card', '- [ ] The page loads in under a second', '- [ ] Fixes the bug from #9'].join('\n')
  assert.deepEqual(acceptanceCriteria(body), ['The page loads in under a second', 'Fixes the bug from #9'])
})
