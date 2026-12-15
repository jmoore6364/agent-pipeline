// Landing a story on the batch branch, in a real temporary git repo: the git side
// of `land` (mergeBatchInto, then a fast-forward of the batch branch). The checks
// that run between the two need a runner, so they are left out here.

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, beforeEach, test } from 'node:test'

const root = mkdtempSync(path.join(os.tmpdir(), 'land-test-'))
process.env.AGENT_PIPELINE_HOME = path.join(root, 'home') // before core.mjs reads it
const { mergeBatchInto } = await import('../src/pipeline.mjs')
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))

let dir
let count = 0
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const write = (cwd, file, text) => writeFileSync(path.join(cwd, file), text)
const commitAll = (cwd, message) => {
  git(cwd, 'add', '-A')
  git(cwd, 'commit', '-q', '-m', message)
  return git(cwd, 'rev-parse', 'HEAD')
}

// A repo with a batch branch in its own worktree, as runBatch sets it up.
let batch
beforeEach(() => {
  dir = path.join(root, `repo-${++count}`)
  mkdirSync(dir)
  git(dir, 'init', '-q', '-b', 'main')
  git(dir, 'config', 'user.email', 'test@example.com')
  git(dir, 'config', 'user.name', 'Test')
  git(dir, 'config', 'core.autocrlf', 'false')
  write(dir, 'app.txt', 'one\ntwo\nthree\n')
  commitAll(dir, 'base')
  batch = { branch: 'agents/batch-test', worktree: path.join(root, `batch-${count}`) }
  git(dir, 'worktree', 'add', '-q', '-b', batch.branch, batch.worktree, 'main')
})

/** A story's worktree and branch, cut from the batch branch as prepareWorktree does. */
function cutStory(number) {
  const ctx = { branch: `story/${number}`, worktree: path.join(root, `story-${count}-${number}`) }
  git(dir, 'worktree', 'add', '-q', '-b', ctx.branch, ctx.worktree, batch.branch)
  ctx.start = git(ctx.worktree, 'rev-parse', 'HEAD')
  return ctx
}

/** The git steps of `land`, in its order, around the extracted merge. */
async function land(ctx) {
  if (git(dir, 'rev-parse', batch.branch) !== ctx.start) {
    const problem = await mergeBatchInto(ctx.worktree, batch.branch, [])
    if (problem) return problem
  }
  git(batch.worktree, 'merge', '--ff-only', ctx.branch)
  return ''
}

test('with nothing else landed, the story fast-forwards the batch branch', async () => {
  const ctx = cutStory(1)
  write(ctx.worktree, 'one.txt', 'story 1\n')
  const head = commitAll(ctx.worktree, 'story 1')
  assert.equal(await land(ctx), '')
  assert.equal(git(dir, 'rev-parse', batch.branch), head) // no merge commit: the story's own commit
  assert.equal(readFileSync(path.join(batch.worktree, 'one.txt'), 'utf8'), 'story 1\n')
})

test('after another story landed, the batch is merged into the story first and then fast-forwards', async () => {
  const first = cutStory(1)
  const second = cutStory(2)
  write(first.worktree, 'one.txt', 'story 1\n')
  commitAll(first.worktree, 'story 1')
  write(second.worktree, 'two.txt', 'story 2\n')
  const secondCommit = commitAll(second.worktree, 'story 2')

  assert.equal(await land(first), '')
  assert.equal(await mergeBatchInto(second.worktree, batch.branch, []), '')
  // The story now holds both, as a merge on top of its own commit.
  assert.equal(git(second.worktree, 'rev-parse', 'HEAD^2'), git(dir, 'rev-parse', batch.branch))
  assert.equal(git(second.worktree, 'rev-parse', 'HEAD^1'), secondCommit)
  git(batch.worktree, 'merge', '--ff-only', second.branch)
  for (const file of ['one.txt', 'two.txt']) assert.ok(existsSync(path.join(batch.worktree, file)), file)
})

test('a conflict with work landed earlier is reported, and the merge is aborted', async () => {
  const first = cutStory(1)
  const second = cutStory(2)
  write(first.worktree, 'app.txt', 'one\nTWO from story 1\nthree\n')
  commitAll(first.worktree, 'story 1')
  write(second.worktree, 'app.txt', 'one\ntwo from story 2\nthree\n')
  const secondCommit = commitAll(second.worktree, 'story 2')
  assert.equal(await land(first), '')
  const batchHead = git(dir, 'rev-parse', batch.branch)

  const problem = await land(second)
  assert.match(problem, /^it conflicts with work merged earlier in the batch\.\n\n```\n[\s\S]*CONFLICT[\s\S]*app\.txt[\s\S]*\n```$/)
  // Aborted: the story is as it was, with no merge in progress; the batch branch did not move.
  assert.equal(git(second.worktree, 'rev-parse', 'HEAD'), secondCommit)
  assert.equal(git(second.worktree, 'status', '--porcelain'), '')
  assert.equal(existsSync(path.resolve(second.worktree, git(second.worktree, 'rev-parse', '--git-path', 'MERGE_HEAD'))), false)
  assert.equal(readFileSync(path.join(second.worktree, 'app.txt'), 'utf8'), 'one\ntwo from story 2\nthree\n')
  assert.equal(git(dir, 'rev-parse', batch.branch), batchHead)
})

test('a story cut after the others landed needs no merge', async () => {
  const first = cutStory(1)
  write(first.worktree, 'one.txt', 'story 1\n')
  commitAll(first.worktree, 'story 1')
  assert.equal(await land(first), '')
  const rebuilt = cutStory(2) // a rebuild is cut from the batch branch as it is now
  write(rebuilt.worktree, 'two.txt', 'story 2\n')
  const head = commitAll(rebuilt.worktree, 'story 2')
  assert.equal(await land(rebuilt), '')
  assert.equal(git(dir, 'rev-parse', batch.branch), head)
})
