import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, utimesSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { LOCK_STALE_MS, lockHolder, looksLikeRunner } from '../src/core.mjs'

const dir = mkdtempSync(path.join(os.tmpdir(), 'lock-'))
const lockFor = (pid, ageMs = 0) => {
  const file = path.join(dir, `runner-${pid}-${ageMs}.lock`)
  writeFileSync(file, String(pid))
  const t = new Date(Date.now() - ageMs)
  utimesSync(file, t, t)
  return file
}

test('a lock counts only while its runner is there', () => {
  const yes = () => true
  const no = () => false
  // Fresh, and the process lives: held.
  assert.equal(lockHolder(lockFor(process.pid), { isRunner: no }), process.pid)
  // The process is gone: not held, however fresh.
  assert.equal(lockHolder(lockFor(999_999_999), { isRunner: yes }), null)
  // Stale, and the number now belongs to another program (after a reboot): not held.
  assert.equal(lockHolder(lockFor(process.pid, LOCK_STALE_MS + 60_000), { isRunner: no }), null)
  // Stale, but the process is a runner (one from before the beat, or in a long step): held.
  assert.equal(lockHolder(lockFor(process.pid, LOCK_STALE_MS + 60_000), { isRunner: yes }), process.pid)
  // No lock at all.
  assert.equal(lockHolder(path.join(dir, 'none.lock')), null)
})

test('a runner is told from another program by its command line', async () => {
  const idle = 'setTimeout(() => {}, 20000)'
  const runner = spawn(process.execPath, ['-e', idle, 'C:/x/agent-pipeline/bin/agent-pipeline.mjs', 'run', '--repo', 'C:/x/shop'], { stdio: 'ignore' })
  const other = spawn(process.execPath, ['-e', idle, 'C:/x/agent-pipeline/bin/agent-pipeline.mjs', 'ui', '--port', '4317'], { stdio: 'ignore' })
  try {
    await new Promise((r) => setTimeout(r, 300))
    assert.equal(looksLikeRunner(runner.pid), true)
    assert.equal(looksLikeRunner(other.pid), false, 'the UI is not a runner')
  } finally {
    runner.kill()
    other.kill()
  }
})
