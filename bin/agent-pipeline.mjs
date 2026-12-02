#!/usr/bin/env node
import { existsSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { CONFIG_NAME, HOME, addRepo, dailyStop, repos, runnerPid, settings, spentToday, starterConfig } from '../src/core.mjs'

const HELP = `agent-pipeline: label a GitHub story and agents take it from issue to pull request.

  agent-pipeline ui [--port 4317] [--no-open]   open the local web UI
  agent-pipeline init [--repo <dir>]            write a starter ${CONFIG_NAME} and register the repo
  agent-pipeline run  [--repo <dir>]            watch the repo for stories labelled agent:ready
        --once                                  process what is labelled now, then exit
        --issue <n>                             run one story, labelled or not
        --dry-run                               show what would be picked up
  agent-pipeline scout [--repo <dir>]           look over the repo for proposals now
  agent-pipeline skill --id <skill> [--repo <dir>] [--input <text>]
                                                run a skill now (ids: shared:<name> or owner/repo:<name>)
  agent-pipeline preview [--repo <dir>] [--pr <n>]
                                                run the repo's apps from a pull request
                                                (or from the checkout) until stopped
  agent-pipeline status                         repos, runners and today's usage

--repo defaults to the current directory. State lives in ${HOME}.`

const args = process.argv.slice(2)
const command = args[0]
const flag = (name) => args.includes(name)
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)
const repoDir = path.resolve(option('--repo') || '.')


try {
  if (command === 'ui') {
    const { startServer } = await import('../src/server.mjs')
    startServer({ port: Number(option('--port') || 4317), open: !flag('--no-open') })
  } else if (command === 'run') {
    const { runRepo } = await import('../src/pipeline.mjs')
    await runRepo(repoDir, { once: flag('--once'), issue: option('--issue'), dryRun: flag('--dry-run') })
    process.exit(0)
  } else if (command === 'scout') {
    const { scoutRepo } = await import('../src/pipeline.mjs')
    await scoutRepo(repoDir)
    process.exit(0)
  } else if (command === 'skill') {
    const { runSkill } = await import('../src/pipeline.mjs')
    const raw = option('--input')
    let input = {}
    if (raw) {
      // The UI and the runner pass JSON in base64; a person types plain words.
      try {
        input = JSON.parse(Buffer.from(raw, 'base64').toString('utf8'))
      } catch {
        input = { text: raw }
      }
      if (typeof input !== 'object' || !input) input = { text: raw }
    }
    await runSkill(repoDir, { id: option('--id'), trigger: option('--trigger') || 'manual', input })
    process.exit(0)
  } else if (command === 'preview') {
    const { runPreview } = await import('../src/pipeline.mjs')
    const pr = option('--pr') ? Number(option('--pr')) : null
    try {
      await runPreview(repoDir, { pr })
    } catch (error) {
      // It failed before it could keep its own record (an unregistered repo, say).
      const { previewId, updatePreview } = await import('../src/apps.mjs')
      const { addRepo: register } = await import('../src/core.mjs')
      updatePreview(previewId(register(repoDir).name, pr), { status: 'failed', stage: '', pid: null, error: error.message.slice(0, 4000) })
      throw error
    }
    process.exit(0)
  } else if (command === 'skill-draft') {
    const core = await import('../src/core.mjs')
    const { buildDraft } = await import('../src/skills.mjs')
    await buildDraft(option('--id'), { ...core, repoList: core.repos() })
    process.exit(0)
  } else if (command === 'init') {
    const repo = addRepo(repoDir)
    const file = path.join(repo.path, CONFIG_NAME)
    if (existsSync(file)) console.log(`${file} already exists; left as it is.`)
    else {
      const starter = starterConfig(repo.path)
      writeFileSync(file, starter.text)
      console.log(
        starter.kind
          ? `Wrote ${file} for a ${starter.kind} repo. Check that its setup and checks pass on your base branch.`
          : `Wrote ${file}. No language was recognised, so add the checks yourself.`
      )
    }
    console.log(`Registered ${repo.name}.`)
  } else if (command === 'status') {
    const day = spentToday()
    const s = settings()
    console.log(
      s.useApiKey
        ? `Today: $${day.costUsd.toFixed(2)} of $${s.dailyBudgetUsd}, ${day.stories} of ${s.maxStoriesPerDay} stories. ${dailyStop()}`
        : `Today: $${day.costUsd.toFixed(2)} estimated usage on the subscription, ${day.stories} stories started. No daily caps.`
    )
    for (const repo of repos()) {
      const pid = runnerPid(repo.name)
      console.log(`${repo.name}  ${pid ? `runner running (pid ${pid})` : 'runner stopped'}  ${repo.path}`)
    }
  } else {
    console.log(HELP)
    process.exit(command && command !== 'help' && command !== '--help' ? 1 : 0)
  }
} catch (error) {
  console.error(error.message)
  process.exit(1)
}
