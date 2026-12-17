// `agent-pipeline box-try`: a repo's setup and checks, once on this computer and
// twice in a box (empty, then with its caches), from the same commit. No agents run.
// Says whether the repo works in a box, and what the box costs, before turning it on.

import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { killBoxes, makeBox, needDocker, removeBox, runInBox } from './box.mjs'
import { killChildren, loadRepoConfig, must, run, runAsync, tail } from './core.mjs'

const seconds = (ms) => `${(ms / 1000).toFixed(1)}s`

export async function tryBox(dir, { image } = {}) {
  const cfg = await loadRepoConfig(dir)
  if (!cfg.checks.length) throw new Error('This repo has no checks in its config, so there is nothing to compare.')
  if (image) cfg.box = { ...cfg.box, image }
  if (!cfg.box) throw new Error("This repo has no `box` in its config. Name an image to try one: --image node:22-bookworm")
  await needDocker()

  const parent = mkdtempSync(path.join(os.tmpdir(), 'box-try-'))
  const worktree = path.join(parent, path.basename(dir))
  const ctx = { repoDir: dir, worktree, env: {} }
  const value = (v) => (typeof v === 'function' ? v(ctx) : v)
  const clean = () => {
    killChildren()
    killBoxes()
    removeBox(worktree)
    run('git', ['worktree', 'remove', '--force', worktree], { cwd: dir })
    rmSync(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 })
  }
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => (clean(), process.exit(130)))

  try {
    must('git', ['worktree', 'add', '--detach', worktree, 'HEAD'], { cwd: dir })
    const box = makeBox(cfg, worktree, { env: value(cfg.box.env) || {} })
    const steps = [
      ...cfg.setup.map((step) => ({ name: `setup: ${value(step)}`.slice(0, 40), run: value(step), install: true })),
      ...cfg.checks.map((check) => ({ name: check.name, run: value(check.run), env: value(check.env) || {}, timeoutMs: (check.timeoutMinutes || 20) * 60_000 }))
    ]
    const rows = steps.map((step) => ({ step }))

    console.log(`Comparing ${steps.length} steps from ${must('git', ['rev-parse', '--short', 'HEAD'], { cwd: dir })} on this computer and in ${box.image} (${box.memoryGb} GB, ${box.cpus} processors).`)
    for (const row of rows) {
      const began = Date.now()
      const result = await runAsync(row.step.run, [], { cwd: worktree, shell: true, env: row.step.env, timeoutMs: row.step.timeoutMs || 20 * 60_000 })
      row.host = { ok: result.ok, ms: Date.now() - began, out: result.out }
      console.log(`  this computer  ${row.step.name}: ${result.ok ? 'passed' : 'failed'} in ${seconds(row.host.ms)}`)
    }
    for (const round of ['first', 'again']) {
      for (const row of rows) {
        const result = await runInBox(box, row.step.run, row.step)
        row[round] = { ok: result.ok, ms: result.usage.totalMs, own: result.usage.totalMs - result.usage.runMs, mb: result.usage.peakMb, out: result.out }
        console.log(`  box, ${round}     ${row.step.name}: ${result.ok ? 'passed' : 'failed'} in ${seconds(row[round].ms)} (${seconds(row[round].own)} of it the box itself), ${result.usage.peakMb} MB`)
      }
    }

    const total = (key) => rows.reduce((sum, row) => sum + row[key].ms, 0)
    const different = rows.filter((row) => row.host.ok !== row.again.ok)
    console.log(`\nTotal: ${seconds(total('host'))} on this computer, ${seconds(total('first'))} in an empty box, ${seconds(total('again'))} with its caches. Most memory: ${Math.max(...rows.flatMap((r) => [r.first.mb, r.again.mb]))} MB.`)
    for (const row of different) console.log(`\n${row.step.name} ${row.host.ok ? 'passes here and fails in the box' : 'fails here and passes in the box'}:\n${tail(row.host.ok ? row.again.out : row.host.out, 30)}`)
    // A step that fails everywhere says nothing about the box, so it is no reason to turn one on.
    const broken = rows.filter((row) => !row.host.ok && !row.again.ok)
    for (const row of broken) console.log(`\n${row.step.name} fails on this computer too:\n${tail(row.host.out, 15)}`)
    if (different.length) console.log('\nThe results differ, so sort that out before turning the box on.')
    else if (broken.length) console.log('\nThe steps above fail with or without a box. Fix them first: until then this comparison proves nothing.')
    else console.log('\nEvery step passed in both.')
    return !different.length && !broken.length
  } finally {
    clean()
  }
}
