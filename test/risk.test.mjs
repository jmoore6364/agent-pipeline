import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

process.env.AGENT_PIPELINE_HOME = mkdtempSync(path.join(os.tmpdir(), 'risk-test-'))
const { mayAutoMerge, parseDiff, sortChange } = await import('../src/risk.mjs')

/** A small unified diff: { 'path': { add: [...], remove: [...], status } }. */
function diff(files) {
  return Object.entries(files)
    .map(([file, f]) =>
      [
        `diff --git a/${f.from || file} b/${file}`,
        f.status === 'added' ? 'new file mode 100644' : f.status === 'deleted' ? 'deleted file mode 100644' : 'index 1..2 100644',
        `--- a/${f.from || file}`,
        `+++ b/${file}`,
        '@@ -1,3 +1,3 @@',
        ...(f.remove || []).map((l) => `-${l}`),
        ...(f.add || []).map((l) => `+${l}`)
      ].join('\n')
    )
    .join('\n')
}

test('parses files, status and lines', () => {
  const files = parseDiff(diff({ 'a.js': { add: ['x'], remove: ['y'] }, 'b.md': { status: 'added', add: ['# hi'] } }))
  assert.deepEqual(files.map((f) => [f.path, f.status, f.added, f.removed]), [
    ['a.js', 'modified', ['x'], ['y']],
    ['b.md', 'added', ['# hi'], []]
  ])
})

test('docs, comments and new tests are low risk', () => {
  const r = sortChange(diff({
    'README.md': { add: ['More words'] },
    'src/app.js': { add: ['  // explain why'], remove: ['  // old note'] },
    'src/app.test.js': { add: ["test('new case', () => {", '  expect(1).toBe(1)', '})'] }
  }))
  assert.equal(r.level, 'low')
  assert.deepEqual(r.reasons, [])
})

test('an ordinary code change is normal', () => {
  assert.equal(sortChange(diff({ 'game/combat.go': { add: ['x := 1'], remove: ['x := 2'] } })).level, 'normal')
})

test('removing or skipping a test holds the change, and says which file', () => {
  const removed = sortChange(diff({ 'login.test.js': { remove: ["test('locks after 5 tries', () => {"] } }))
  assert.equal(removed.level, 'held')
  assert.deepEqual(removed.reasons, [{ file: 'login.test.js', why: 'One existing test was removed' }])
  assert.equal(sortChange(diff({ 'game/combat_test.go': { add: ['\tt.Skip("flaky")'] } })).level, 'held')
  assert.equal(sortChange(diff({ 'tests/test_api.py': { status: 'deleted', remove: ['def test_x():'] } })).reasons[0].why, 'A test file was deleted')
  // Renaming a test, or rewriting it in place, removes nothing.
  assert.equal(sortChange(diff({ 'a.test.js': { remove: ["test('old name', () => {"], add: ["test('new name', () => {"] } })).level, 'low')
})

test('build scripts, CI, dependencies and protected files are held', () => {
  const r = sortChange(diff({
    'package.json': { add: ['"test": "true"'], remove: ['"test": "vitest"'] },
    '.github/workflows/ci.yml': { add: ['x'] },
    'src/auth/session.ts': { add: ['x'] },
    'db/migrations/002.sql': { status: 'added', add: ['drop table users;'] },
    'src/ui.js': { add: ['x'] }
  }))
  assert.equal(r.level, 'held')
  assert.deepEqual(r.reasons.map((x) => x.file), ['package.json', '.github/workflows/ci.yml', 'src/auth/session.ts', 'db/migrations/002.sql'])
})

test('a repo can protect its own paths, and turn the defaults off', () => {
  const change = diff({ 'game/economy.go': { add: ['gold += 1'] }, 'src/login.js': { add: ['x'] } })
  assert.equal(sortChange(change, { defaults: false }).level, 'normal')
  assert.deepEqual(sortChange(change, { protect: ['game/economy.go'], defaults: false }).reasons, [{ file: 'game/economy.go', why: 'It changes a protected file' }])
})

test('a renamed file is judged by both names', () => {
  assert.equal(sortChange(diff({ 'src/util.js': { from: 'src/auth.js', add: ['x'] } })).level, 'held')
})

test('autoMerge: true merges low and normal, "low" only low, held never', () => {
  assert.deepEqual(['low', 'normal', 'held'].map((l) => mayAutoMerge(true, l)), [true, true, false])
  assert.deepEqual(['low', 'normal', 'held'].map((l) => mayAutoMerge('low', l)), [true, false, false])
  assert.deepEqual(['low', 'normal', 'held'].map((l) => mayAutoMerge(false, l)), [false, false, false])
})

test('docs about a protected subject are still docs', () => {
  assert.equal(sortChange(diff({ 'docs/auth.md': { add: ['How login works'] }, 'AUTHORS.md': { add: ['me'] } })).level, 'low')
})
