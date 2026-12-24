#!/usr/bin/env node
import { existsSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { CONFIG_NAME, HOME, addRepo, dailyStop, isWindows, repos, run, runnerPid, settings, spentToday, starterConfig } from '../src/core.mjs'

const HELP = `agent-pipeline: label a GitHub story and agents take it from issue to pull request.

  agent-pipeline ui [--port 4317] [--no-open]   start the local web UI in the background and open it; it
                                                keeps running and restarts itself when the code changes
        --foreground                            run it in this terminal instead (Ctrl+C stops it)
        --no-background                         with --foreground: serve the UI only, no crew, auto-merge,
                                                Discord or releases (a second copy beside the real one)
  agent-pipeline ui-stop                        stop the background UI (chats, previews, runners go on)
  agent-pipeline autostart [on | off]           start the background UI when you log in (Windows)
  agent-pipeline init [--repo <dir>]            write a starter ${CONFIG_NAME} and register the repo
  agent-pipeline run  [--repo <dir>]            watch the repo for stories labelled agent:ready
        --once                                  process what is labelled now, then exit
        --issue <n>                             run one story, labelled or not
        --dry-run                               show what would be picked up
  agent-pipeline scout [--repo <dir>]           look over the repo for proposals now
  agent-pipeline verify-base --ref <commit> --out <dir> [--repo <dir>]
                                                run the repo's setup and checks on a commit, as a batch's
                                                baseline would; for a fix to a broken base branch
  agent-pipeline replay --issues 12,14 [--model <id>] [--instructions <text>] [--repo <dir>]
                                                build past stories again with another model or instructions, and score them
  agent-pipeline crew [list | run <agent> [--dry-run] | board]
                                                the crew agents that look after the repos
  agent-pipeline plan [connect [--replace] | disconnect]
                                                plan usage: the gauge, and Claude Code's status line that feeds it
  agent-pipeline discord [off]                  the Discord bot: whether it is set up; off deletes its token
  agent-pipeline skill --id <skill> [--repo <dir>] [--input <text>]
                                                run a skill now (ids: shared:<name> or owner/repo:<name>)
  agent-pipeline preview [--repo <dir>] [--pr <n> | --chat <n>]
                                                run the repo's apps from a pull request, a chat's
                                                worktree or the base branch, until stopped
  agent-pipeline app --chat <n> [--status | --stop] [--path /page ...]
                                                (re)start a chat's app, wait for it, load its pages
                                                and print the end of its logs (for chat agents)
  agent-pipeline expect --line <regex> [--timeout 120] -- <command>
                                                run a command that keeps running (an OS in QEMU, a
                                                server) and pass once its output shows the line,
                                                then stop it; for checks
  agent-pipeline box-try [--repo <dir>] [--image <image>]
                                                run the repo's setup and checks on this computer and
                                                in a box, and compare time, memory and results
  agent-pipeline shelf [list | add <folder or .html> --title <t> [--repo <owner/name>] [--about <t>]
                [--url <artifact url>] [--version <v>] | remove <id>]   (copies the whole folder)
                                                the Holodeck's shelf: copies of your design artifacts,
                                                for the room to put on the board by voice
  agent-pipeline status                         repos, runners and today's usage

--repo defaults to the current directory. State lives in ${HOME}.`

const args = process.argv.slice(2)
const command = args[0]
const flag = (name) => args.includes(name)
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)
const repoDir = path.resolve(option('--repo') || '.')


try {
  if (command === 'ui' && flag('--foreground')) {
    const { startServer } = await import('../src/server.mjs')
    startServer({ port: Number(option('--port') || 4317), open: !flag('--no-open'), background: !flag('--no-background') })
  } else if (command === 'ui') {
    // In the background, kept running and restarted when the pipeline's code changes.
    const { UI_LOG, startBackground } = await import('../src/supervise.mjs')
    const ui = await startBackground({ port: Number(option('--port') || 4317) })
    if (ui.taken) console.log(`A UI started in a terminal already answers at ${ui.url}. Keep using it; when it is closed, the background one takes over.`)
    else console.log(`${ui.already ? 'The UI is already running' : 'The UI is running'} at ${ui.url}, in the background.\nIt restarts by itself when the pipeline's code changes. Stop it with: agent-pipeline ui-stop  (log: ${UI_LOG})`)
    if (!flag('--no-open')) {
      if (isWindows) run('cmd', ['/c', 'start', '', ui.url])
      else run(process.platform === 'darwin' ? 'open' : 'xdg-open', [ui.url])
    }
    process.exit(0)
  } else if (command === 'ui-stop') {
    const { stopBackground } = await import('../src/supervise.mjs')
    console.log(stopBackground() ? 'Stopped the UI. Chats, previews and runners go on.' : 'The UI was not running in the background.')
    process.exit(0)
  } else if (command === 'supervise') {
    // Started by `ui`: keeps the server running. Not for typing by hand.
    const { supervise } = await import('../src/supervise.mjs')
    await supervise({ port: Number(option('--port') || 4317), after: Number(option('--after')) || null })
  } else if (command === 'autostart') {
    const { autostart, autostartOn } = await import('../src/supervise.mjs')
    const which = args[1]
    if (which === 'on' || which === 'off') {
      const file = autostart(which === 'on', { port: Number(option('--port') || 4317) })
      console.log(which === 'on' ? `The UI now starts in the background when you log in (${file}).` : 'The UI no longer starts when you log in.')
    } else console.log(autostartOn() ? 'The UI starts when you log in. Turn it off with: agent-pipeline autostart off' : 'The UI does not start when you log in. Turn it on with: agent-pipeline autostart on')
    process.exit(0)
  } else if (command === 'run') {
    const { runRepo } = await import('../src/pipeline.mjs')
    await runRepo(repoDir, { once: flag('--once'), issue: option('--issue'), dryRun: flag('--dry-run'), after: Number(option('--after')) || null })
    process.exit(0)
  } else if (command === 'verify-base') {
    const { verifyBase } = await import('../src/pipeline.mjs')
    const result = await verifyBase(repoDir, { ref: option('--ref'), out: path.resolve(option('--out') || '.') })
    console.log(result.why)
    process.exit(result.ok ? 0 : 1)
  } else if (command === 'replay') {
    const { replayRepo } = await import('../src/pipeline.mjs')
    const issues = String(option('--issues') || '').split(',').map(Number).filter((n) => n > 0)
    if (!issues.length) throw new Error('Name the stories to replay: --issues 12,14')
    await replayRepo(repoDir, { id: option('--id') || new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19), issues, model: option('--model') || '', instructions: option('--instructions') || '' })
    process.exit(0)
  } else if (command === 'crew') {
    const crew = await import('../src/crew.mjs')
    crew.seedCrew()
    const sub = process.argv[3] || 'list'
    if (sub === 'run') {
      const id = process.argv[4]
      if (!id) throw new Error('Name the agent: agent-pipeline crew run steward')
      const last = await crew.runAgent(id, { dryRun: flag('--dry-run'), reason: flag('--dry-run') ? 'a dry run from the command line' : 'run from the command line' })
      console.log(`${last.summary}\n`)
      for (const r of last.results) console.log(`  ${r.outcome}: ${r.text}`)
      console.log(`\n$${last.costUsd.toFixed(2)} at API prices`)
    } else if (sub === 'board') {
      for (const n of crew.board().filter((x) => x.status === 'open')) console.log(`${n.at.slice(0, 16)} ${n.from} -> ${n.to} [${n.kind}] ${n.repo} ${n.says}`)
    } else {
      const s = crew.crewSummary()
      console.log(`The crew wakes by itself: ${s.enabled ? 'on' : 'off'}`)
      for (const a of s.agents) console.log(`  ${a.id.padEnd(14)} ${a.broken ? `broken: ${a.broken}` : `${a.enabled ? 'on ' : 'off'} ${a.trust.padEnd(8)} ${a.model}  wakes on ${a.wakesOn.join(', ')}`}`)
    }
    process.exit(0)
  } else if (command === 'plan') {
    const plan = await import('../src/plan-usage.mjs')
    const sub = process.argv[3]
    if (sub === 'connect') console.log(`Claude Code's status line now saves plan usage (${plan.installTap({ replace: flag('--replace') })}). It is read whenever you use Claude Code yourself.`)
    else if (sub === 'disconnect') console.log(`Status line: ${plan.removeTap()}`)
    else {
      const u = plan.planUsage()
      console.log(`Status line tap: ${plan.tapState()}`)
      if (!u.measuredAt) console.log('No reading yet. Use Claude Code once after connecting.')
      for (const [w, name] of [['five', '5-hour window'], ['week', 'week']]) {
        const x = u[w]
        if (x) console.log(`${name}: ${x.measured ?? '-'}% measured, about ${x.estimate}% now${x.resetsAt ? `, resets ${new Date(x.resetsAt).toLocaleString()}` : ''}${x.pauseBy ? `, reaches ${u.pauseAt}% around ${new Date(x.pauseBy).toLocaleTimeString()}` : ''}`)
      }
    }
    process.exit(0)
  } else if (command === 'discord') {
    const { discordToken, forgetToken } = await import('../src/discord.mjs')
    const { discordSettings } = await import('../src/notify.mjs')
    const { saveSettings } = await import('../src/core.mjs')
    if (process.argv[3] === 'off') {
      forgetToken()
      saveSettings({ discord: { ...discordSettings(), enabled: false, userId: '', channelId: '', guildId: '' } })
      console.log('Discord is off and its token is deleted. A running UI drops the connection when it restarts.')
    } else {
      const d = discordSettings()
      console.log(`Token: ${discordToken() ? 'saved' : 'none'} · channel: ${d.channelId ? 'paired' : 'not paired'} · messages: ${d.enabled ? 'on' : 'off'}`)
      console.log('Set it up in the UI: Limits, Discord.')
    }
    process.exit(0)
  } else if (command === 'shelf-copy') {
    // What a builder runs in its worktree: copies a shelf file or folder into the project, as it is.
    const { shelfCopy } = await import('../src/shelf.mjs')
    try {
      const copied = shelfCopy(process.cwd(), args[1], args[2])
      console.log(`Copied ${copied.length} file${copied.length === 1 ? '' : 's'}: ${copied.slice(0, 20).join(', ')}${copied.length > 20 ? ', …' : ''}`)
      process.exit(0)
    } catch (error) {
      console.error(`shelf-copy: ${error.message}`)
      process.exit(1)
    }
  } else if (command === 'shelf') {
    const { buildDesignSystem, buildPage, putOnShelf, removeFromShelf, shelf } = await import('../src/shelf.mjs')
    const which = args[1] || 'list'
    if (which === 'list') {
      const items = shelf()
      if (!items.length) console.log('The shelf is empty.')
      for (const x of items) console.log(`${x.id}  ${x.title}${x.repo ? `  (${x.repo})` : ''}  synced ${x.syncedAt.slice(0, 16).replace('T', ' ')}`)
    } else if (which === 'add') {
      const from = path.resolve(args[2] || '')
      const title = option('--title')
      if (!args[2] || !existsSync(from) || !title) throw new Error('Give a folder (or an .html file) and --title.')
      const page = /\.html?$/i.test(from)
      const built = page ? buildPage(from) : buildDesignSystem(from, { title, about: option('--about') || '' })
      const item = putOnShelf({ title, repo: option('--repo') || '', about: option('--about') || '', kind: page ? 'page' : 'design-system', url: option('--url') || '', version: option('--version') || '', from, ...built })
      console.log(`On the shelf: ${item.title} (${item.id}), ${item.files.length} files, ${Math.round(built.html.length / 1024)} KB board, ${Math.round(built.text.length / 1024)} KB in words.`)
    } else if (which === 'remove') {
      removeFromShelf(args[2])
      console.log(`Taken off the shelf: ${args[2]}`)
    } else throw new Error('shelf list, shelf add or shelf remove.')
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
    const chat = option('--chat') ? Number(option('--chat')) : null
    try {
      await runPreview(repoDir, { pr, chat })
    } catch (error) {
      // It failed before it could keep its own record (an unregistered repo, say).
      const { previewId, updatePreview } = await import('../src/apps.mjs')
      const { addRepo: register } = await import('../src/core.mjs')
      updatePreview(previewId(register(repoDir).name, pr, chat), { status: 'failed', stage: '', pid: null, error: error.message.slice(0, 4000) })
      throw error
    }
    process.exit(0)
  } else if (command === 'app') {
    // For a chat's agent: run the chat's app from its worktree and report how it went.
    const { chatApp } = await import('../src/apps.mjs')
    const chat = Number(option('--chat'))
    if (!chat) throw new Error('Name the chat: agent-pipeline app --chat <n>')
    // Git Bash on Windows turns `/activities` into `C:/Program Files/Git/activities`: undo that.
    const paths = args
      .flatMap((a, i) => (a === '--path' && args[i + 1] ? [args[i + 1]] : []))
      .map((p) => p.replace(/^[A-Za-z]:[\\/](?:.*?[\\/])?Git(?=[\\/])/i, '').replace(/\\/g, '/'))
    const ok = await chatApp(fileURLToPath(import.meta.url), chat, { stop: flag('--stop'), status: flag('--status'), paths })
    process.exit(ok ? 0 : 1)
  } else if (command === 'expect') {
    // For checks: run a command that does not end by itself (an OS in QEMU, a server),
    // pass once its output shows a line, then stop it.
    const at = args.indexOf('--')
    const line = option('--line')
    if (!line || at < 0 || at === args.length - 1) throw new Error('Usage: agent-pipeline expect --line <text or regex> [--timeout <seconds>] -- <command>')
    const { expectLine } = await import('../src/expect.mjs')
    const ok = await expectLine(args.slice(at + 1).join(' '), new RegExp(line), Number(option('--timeout')) || 120)
    process.exit(ok ? 0 : 1)
  } else if (command === 'box') {
    // What bin/box/box runs, for a boxed repo's agents. Not for typing by hand.
    const at = args.indexOf('--')
    if (at < 0 || at === args.length - 1) throw new Error('Usage: box <command>')
    const { boxCommand } = await import('../src/box.mjs')
    process.exit(await boxCommand(args.slice(at + 1)))
  } else if (command === 'box-try') {
    const { tryBox } = await import('../src/box-try.mjs')
    process.exit((await tryBox(repoDir, { image: option('--image') })) ? 0 : 1)
  } else if (command === 'chat-run') {
    // Started by the UI: answers a chat's latest message in a process of its own.
    const { runChat } = await import('../src/chat.mjs')
    await runChat(Number(option('--session')), option('--mode') || 'plan')
    process.exit(0)
  } else if (command === 'release-run') {
    // Started by the UI: one gate or deploy job, in a process of its own.
    const { runJob } = await import('../src/release.mjs')
    await runJob(repoDir, option('--job'))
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
    const { uiStatus } = await import('../src/supervise.mjs')
    const ui = uiStatus()
    console.log(ui ? `UI: running in the background at ${ui.url} (since ${ui.since})` : 'UI: not running in the background (start it with: agent-pipeline ui)')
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
