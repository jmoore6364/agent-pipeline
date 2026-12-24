import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { CODE_ROOT, codeStamp, codeState } from '../src/code-stamp.mjs'

test("a runner can tell when its own code changed or is gone", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'stamp-'))
  mkdirSync(path.join(root, 'src', 'sub'), { recursive: true })
  mkdirSync(path.join(root, 'bin'))
  writeFileSync(path.join(root, 'src', 'pipeline.mjs'), 'export const a = 1\n')
  writeFileSync(path.join(root, 'src', 'box-gate.cjs'), 'module.exports = 1\n')
  writeFileSync(path.join(root, 'src', 'sub', 'x.js'), 'x\n')
  writeFileSync(path.join(root, 'bin', 'agent-pipeline.mjs'), 'run()\n')
  const stamp = codeStamp(root)
  assert.equal(codeState(stamp, root), 'same')

  // Not code: no difference.
  writeFileSync(path.join(root, 'src', 'notes.md'), 'hello')
  assert.equal(codeState(stamp, root), 'same')

  // A pull rewrites a file.
  writeFileSync(path.join(root, 'src', 'pipeline.mjs'), 'export const a = 2\n')
  const later = new Date(Date.now() + 5000)
  utimesSync(path.join(root, 'src', 'pipeline.mjs'), later, later)
  assert.equal(codeState(stamp, root), 'changed')

  // A file of its own taken away is a change too.
  const now = codeStamp(root)
  rmSync(path.join(root, 'src', 'box-gate.cjs'))
  assert.equal(codeState(now, root), 'changed')

  // The worktree is removed.
  rmSync(root, { recursive: true, force: true })
  assert.equal(codeStamp(root), null)
  assert.equal(codeState(now, root), 'gone')
})

test('the code root is the folder holding src and bin', () => {
  assert.ok(codeStamp(CODE_ROOT).includes(`${path.join('src', 'pipeline.mjs')}:`))
  assert.ok(codeStamp(CODE_ROOT).includes('bin:'))
})
