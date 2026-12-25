import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { forShell, isWindows, runAsync } from '../src/core.mjs'

test('only a command that starts with bash or sh is changed', () => {
  for (const command of ['npm test', 'node bash.js', 'bashful --x', 'npm run bash x']) assert.equal(forShell(command), command)
})

test("a check written as `bash script` runs in Git's bash, where node is found", { skip: !isWindows }, async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'git-bash-'))
  try {
    writeFileSync(path.join(dir, 'check.sh'), 'pwd\nnode --version\necho "arg=$1"\n')
    const result = await runAsync('bash check.sh --full', [], { cwd: dir, shell: true, timeoutMs: 60_000 })
    assert.ok(result.ok, result.out)
    assert.doesNotMatch(result.out, /\/mnt\/c/)
    assert.match(result.out, /^v\d+\./m)
    assert.match(result.out, /arg=--full/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
