#!/usr/bin/env node
import { existsSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { CONFIG_NAME, HOME, addRepo, dailyStop, repos, runnerPid, settings, spentToday } from '../src/core.mjs'

const HELP = `agent-pipeline: label a GitHub story and agents take it from issue to pull request.

  agent-pipeline ui [--port 4317] [--no-open]   open the local web UI
  agent-pipeline init [--repo <dir>]            write a starter ${CONFIG_NAME} and register the repo
  agent-pipeline run  [--repo <dir>]            watch the repo for stories labelled agent:ready
        --once                                  process what is labelled now, then exit
        --issue <n>                             run one story, labelled or not
        --dry-run                               show what would be picked up
  agent-pipeline status                         repos, runners and today's usage

--repo defaults to the current directory. State lives in ${HOME}.`

const args = process.argv.slice(2)
const command = args[0]
const flag = (name) => args.includes(name)
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)
const repoDir = path.resolve(option('--repo') || '.')

const STARTER = `// Tells the agent pipeline how to work on this repository.
// It is read from your main checkout, never from an agent's worktree, so agents
// cannot change the checks they are held to.

export default {
  // Where story worktrees go. Default: ../<repo>-agents
  // worktreeRoot: '../my-repo-agents',

  // An untracked env file to copy into each worktree, and values to change in
  // the copy so agents never touch your own data. \`env\` is the parsed file.
  // envFile: '.env',
  // worktreeEnv: ({ env }) => ({ DATABASE_URL: env.DATABASE_URL.replace(/\\/[^/]+$/, '/scratch_db') }),

  // Run once in a fresh worktree before any agent starts.
  setup: ['npm ci --no-audit --no-fund'],

  // The gates. A story only becomes a pull request when all of them pass.
  // Every check is first run on the base branch. If one fails there, the runner
  // stops before any agent starts, unless the check has skipIfFailingOnBase.
  // Checks run one at a time, so they can share a port or a test database.
  //   skipIfFailingOnBase  skip the check if it already fails before the change
  //   retries              run a failing check again this many times before an
  //                        agent is asked to fix it (for suites that can be flaky)
  //   needs                skip the check if the named one failed
  //   noNewFindings        the command prints JSON; any object with a "key" is a
  //                        finding, and the check fails if the change adds one
  //   env                  extra environment, an object or ({ env, repoDir, worktree }) => object
  //   run                  a string, or ({ env, repoDir, worktree }) => string
  checks: [
    { name: 'Lint', run: 'npm run lint', skipIfFailingOnBase: true },
    { name: 'Build', run: 'npm run build' },
    { name: 'Tests', run: 'npm test', needs: 'Build', retries: 1 }
  ],

  // Shell commands the implementing agent may run. Everything else is denied.
  agentCommands: ['npm run lint*'],

  // House rules added to every agent's instructions.
  rules: [],

  // How pull requests are merged, by the UI's Merge button or by autoMerge:
  // 'squash' (default), 'merge' or 'rebase'.
  // mergeMethod: 'squash',

  // true: when every story of a batch passes, the pipeline waits for GitHub's
  // checks and merges the pull request itself, then carries on with the queue.
  // Nothing but the checks above and the review agent then stands between an
  // agent and your base branch. Leave it off to merge every pull request yourself.
  autoMerge: false
}
`

try {
  if (command === 'ui') {
    const { startServer } = await import('../src/server.mjs')
    startServer({ port: Number(option('--port') || 4317), open: !flag('--no-open') })
  } else if (command === 'run') {
    const { runRepo } = await import('../src/pipeline.mjs')
    await runRepo(repoDir, { once: flag('--once'), issue: option('--issue'), dryRun: flag('--dry-run') })
    process.exit(0)
  } else if (command === 'init') {
    const repo = addRepo(repoDir)
    const file = path.join(repo.path, CONFIG_NAME)
    if (existsSync(file)) console.log(`${file} already exists; left as it is.`)
    else {
      writeFileSync(file, STARTER)
      console.log(`Wrote ${file}. Edit the setup and checks to match this repo.`)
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
