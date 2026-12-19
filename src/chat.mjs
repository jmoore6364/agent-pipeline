// Chat with an agent from the command center.
//
// Each message is one headless `claude` run that resumes the session's
// conversation, so a chat is billed the same way as the pipeline's agents: on
// the subscription login unless "use API key" is set.
//
//   plan  read-only, in the repo's main checkout
//   code  may edit files, but only in a worktree of its own (branch chat/<id>),
//         never in the main checkout. Nothing is committed or pushed.

import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { appsOf } from './apps.mjs'
import { HOME, agentEnv, gh, isWindows, killTree, loadRepoConfig, must, pidAlive, record, repos, run, settings, spawnUnlinked } from './core.mjs'
import { addMessage, createSession, getSession, listMessages, updateSession } from './db.mjs'

export const MODES = ['plan', 'code']

const READ_ONLY_TOOLS = 'Read,Glob,Grep,Bash'
const READ_ONLY_ALLOWED = ['Read', 'Glob', 'Grep', 'Bash(git diff *)', 'Bash(git log *)', 'Bash(git status *)', 'Bash(git show *)']
const WRITE_TOOLS = 'Read,Edit,Write,Glob,Grep,Bash'
const WRITE_ALLOWED = ['Edit', 'Write', 'Bash(git mv *)', 'Bash(git rm *)']

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'agent-pipeline.mjs')

// Installing and removing packages, in the chat's own worktree.
const INSTALLS = [
  'npm install', 'npm i', 'npm ci', 'npm uninstall', 'npm rebuild', 'pnpm install', 'pnpm add', 'pnpm remove', 'yarn install',
  'yarn add', 'yarn remove', 'bun install', 'bun add', 'go get', 'go mod tidy', 'go mod download', 'pip install',
  'python -m pip install', 'uv add', 'uv sync', 'poetry add', 'poetry install', 'cargo add', 'cargo fetch'
]

/** A command, alone or with arguments. */
const both = (command) => [`Bash(${command})`, `Bash(${command} *)`]

// Reading GitHub, in both modes: stories are issues, and a blocked one says why in its last comment.
const GITHUB_READ = [
  'gh issue list', 'gh issue view', 'gh pr list', 'gh pr view', 'gh pr diff', 'gh pr checks', 'gh run list', 'gh run view', 'gh label list'
].flatMap(both)

// Seeing and starting the containers a repo's database and services run in (code mode). Never creating or removing one.
const DOCKER = ['docker ps', 'docker start', 'docker logs'].flatMap(both).concat('Bash(docker exec * pg_isready*)')

const GITHUB_NOTE =
  'The repository\'s stories are its GitHub issues. You can read them, and pull requests and CI runs, with read-only gh ' +
  'commands (gh issue list/view, gh pr list/view/diff/checks, gh run list/view). The agent pipeline labels a story it ' +
  'could not finish `agent:blocked` and says why in the story\'s last comment: `gh issue list --label agent:blocked`, then ' +
  '`gh issue view N --comments`.'

/** The commands a code-mode chat may run: installs, the repo's setup and checks, and running its app. */
function codeCommands(cfg, appCommand) {
  const own = [...(cfg.setup || []), ...(cfg.checks || []).map((c) => c.run)].filter((c) => typeof c === 'string')
  return [...new Set([...INSTALLS.flatMap(both), ...DOCKER, ...own.flatMap(both), ...cfg.agentCommands.map((p) => `Bash(${p})`), ...(appCommand ? both(appCommand) : [])])]
}

const PLAN_PREAMBLE =
  'You are in plan mode in a chat with the owner of this repository. You can read the code but not change it. ' +
  'Answer questions, and when asked for a plan, give the files to change and the steps, briefly.\n\n' +
  GITHUB_NOTE

function codePreamble(cfg, appCommand) {
  const setup = (cfg.setup || []).filter((c) => typeof c === 'string')
  const lines = [
    'You are in code mode in a chat with the owner of this repository. You work in a git worktree of your own, on a branch ' +
      'cut from the base branch, so your edits do not touch their checkout. Finish the job yourself: do not hand the owner ' +
      'commands to run. You may install and remove packages (npm install, pnpm add, go get, pip install and the like) ' +
      'and run the repo\'s setup and check commands. When you add a dependency, install it so the lockfile is updated too.',
    setup.length ? `A new worktree has nothing installed yet. Run its setup first if you need to run anything: ${setup.map((c) => `\`${c}\``).join(', ')}.` : '',
    appCommand
      ? `To run the app from your worktree, run \`${appCommand}\` with the Bash timeout set to 600000. It installs what changed, ` +
        '(re)starts the app, waits until it is up, loads its pages and prints the result with the end of each app\'s log. ' +
        `Add --status to check on it without restarting, --stop to stop it (do that before installing if an install fails because files are in use). ` +
        'It loads the home page; add --path some/page (as many as you like, API routes too, no leading slash) to load the pages ' +
        'your change touches, e.g. --status --path activities --path api/activities. You cannot fetch pages any other way. ' +
        'Whenever you change something the app uses, or the owner reports the app failing, run it, read the log, fix what it shows ' +
        'and run it again until every page loads. Then tell the owner it is running; they open it from this chat.'
      : '',
    GITHUB_NOTE,
    'If the app needs a database or another service that runs in Docker, you may check on it (docker ps, docker logs, ' +
      'docker exec NAME pg_isready) and start a stopped container (docker start NAME). You cannot create or remove containers: ' +
      'if one is missing, say so.',
    'You cannot commit or push. When you are done, say what you changed: the owner turns it into a pull request with the Open PR button.'
  ]
  return lines.filter(Boolean).join('\n\n')
}

/** Makes the session's worktree the first time it is used in code mode. */
async function worktreeFor(session, repo, cfg) {
  if (session.worktree && existsSync(session.worktree)) return session.worktree
  const root = path.resolve(repo.path, cfg.worktreeRoot || `../${path.basename(repo.path)}-agents`)
  const dir = path.join(root, `chat-${session.id}`)
  const base = cfg.baseBranch || gh(repo.path, ['repo', 'view', '--json', 'defaultBranchRef', '-q', '.defaultBranchRef.name'])
  run('git', ['fetch', 'origin', base], { cwd: repo.path })
  must('git', ['worktree', 'add', '-B', `chat/${session.id}`, dir, `origin/${base}`], { cwd: repo.path })
  await updateSession(session.id, { worktree: dir })
  return dir
}

/** The command a chat's agent runs its app with. Forward slashes work in every shell the agent may have. */
export function appCommandFor(chatId) {
  const bin = BIN.replace(/\\/g, '/')
  return `node ${/\s/.test(bin) ? `"${bin}"` : bin} app --chat ${Number(chatId)}`
}

/** One line saying what a tool call did, for the chat window. */
function toolNote(block) {
  const input = block.input || {}
  const target = input.file_path || input.path || input.pattern || input.command || ''
  return { name: block.name, target: String(target).slice(0, 160) }
}

// ---------------------------------------------------------------- running a message
//
// Each message runs in a detached worker process (`agent-pipeline chat-run`), like a
// preview, so the reply survives the UI server stopping or restarting. The worker
// writes what happens to ~/.agent-pipeline/chats/<id>.jsonl, one event per line, and
// saves the reply to the database itself. The server follows that file.
//
//   <id>.json   { pid, claudePid, mode, startedAt } while the worker runs
//   <id>.jsonl  the events of the current message: delta, tool, then done or error
//   <id>.stop   asks the worker to stop (Stop button)

const CHAT_DIR = path.join(HOME, 'chats')
const jobFile = (id) => path.join(CHAT_DIR, `${Number(id)}.json`)
const eventsFile = (id) => path.join(CHAT_DIR, `${Number(id)}.jsonl`)
const stopFile = (id) => path.join(CHAT_DIR, `${Number(id)}.stop`)

const readJob = (id) => {
  try {
    return JSON.parse(readFileSync(jobFile(id), 'utf8'))
  } catch {
    return null
  }
}

// ---------------------------------------------------------------- in a terminal
//
// The chat's agent runs headless (claude -p), where Claude Code offers no Artifact
// tool. "Continue in Claude Code" opens the same conversation interactively in a
// terminal window of its own, where it has artifacts and everything else an
// interactive session has. Claude Code keeps the session id on resume, so what is
// said there is remembered when the chat carries on here. While the window is open
// the chat here does not send, so two agents never write one conversation.
//
//   <id>.terminal  { pid } of that window's shell

const terminalFile = (id) => path.join(CHAT_DIR, `${Number(id)}.terminal`)

/** True while the chat is open in a terminal window. */
export function inTerminal(sessionId) {
  try {
    return pidAlive(Number(JSON.parse(readFileSync(terminalFile(sessionId), 'utf8')).pid))
  } catch {
    return false
  }
}

/** Opens the chat's conversation in an interactive Claude Code, in a terminal window. */
export async function openInTerminal(sessionId) {
  if (!isWindows) throw new Error('Opening a chat in a terminal works on Windows only for now.')
  const session = await getSession(sessionId)
  if (!session) throw new Error('That chat no longer exists.')
  if (!session.claude_session) throw new Error('Send a message first: there is no conversation to continue yet.')
  if (isRunning(session.id)) throw new Error('The agent is still answering. Stop it or wait.')
  if (inTerminal(session.id)) throw new Error('This chat is already open in a terminal window.')
  const repo = repos().find((r) => r.name === session.repo)
  if (!repo) throw new Error('The chat\'s repo is no longer registered.')
  // Where the chat's agent ran last, since Claude Code keeps conversations per folder.
  const cwd = session.mode === 'code' && session.worktree && existsSync(session.worktree) ? session.worktree : repo.path
  if (!/^[A-Za-z0-9-]+$/.test(session.claude_session)) throw new Error('The chat\'s conversation id looks wrong.')
  const title = `Chat ${session.id}: ${session.title}`.replace(/[&|<>^"%]/g, ' ').slice(0, 80)
  // detached: a console window of its own. Its pid is the shell's; it lives until the window closes.
  const child = spawn('cmd.exe', ['/k', `title ${title} & claude --resume ${session.claude_session}`], {
    cwd,
    env: agentEnv(),
    detached: true,
    stdio: 'ignore',
    windowsHide: false
  })
  child.unref()
  mkdirSync(CHAT_DIR, { recursive: true })
  writeFileSync(terminalFile(session.id), JSON.stringify({ pid: child.pid, cwd, openedAt: new Date().toISOString() }))
  return { cwd }
}

/** True while a worker is answering in this chat. */
export function isRunning(sessionId) {
  const job = readJob(sessionId)
  return Boolean(job && pidAlive(Number(job.pid)))
}

/** What the running worker has answered so far, for a page that opens the chat mid-reply. */
export function liveReply(sessionId) {
  const reply = { text: '', tools: [] }
  if (!isRunning(sessionId) || !existsSync(eventsFile(sessionId))) return reply
  for (const line of readFileSync(eventsFile(sessionId), 'utf8').split('\n')) {
    try {
      const event = JSON.parse(line)
      if (event.type === 'delta') reply.text += event.text
      else if (event.type === 'tool') reply.tools.push(event.tool)
    } catch {}
  }
  return reply
}

const INTERRUPTED = 'Interrupted: the agent stopped before it finished (the computer or the pipeline stopped it). Press Resend to send your message again.'

/**
 * Sends one message: checks it, saves it, starts the worker and follows it,
 * streaming the answer to `emit`:
 *   { type: 'start' | 'delta' | 'tool' | 'done' | 'error', session, ... }
 * Resolves when the agent has finished.
 */
export async function sendMessage({ sessionId, repoName, mode, text }, emit) {
  if (!MODES.includes(mode)) throw new Error('Unknown mode.')
  text = String(text || '').trim()
  if (!text) throw new Error('Write a message first.')
  if (text.length > 20_000) throw new Error('That message is too long.')

  let session = sessionId ? await getSession(sessionId) : null
  if (sessionId && !session) throw new Error('That chat no longer exists.')
  const repo = repos().find((r) => r.name === (session?.repo || repoName))
  if (!repo) throw new Error('Choose a repo first.')
  session ??= await createSession({ repo: repo.name, title: text.split('\n')[0].slice(0, 80), mode })
  if (isRunning(session.id)) throw new Error('The agent is still answering. Stop it or wait.')
  if (inTerminal(session.id)) throw new Error('This chat is open in a terminal window. Close that window first, then carry on here.')

  // Made here, not in the worker, so a failure shows at once.
  if (mode === 'code') await worktreeFor(session, repo, await loadRepoConfig(repo.path))

  await addMessage({ sessionId: session.id, role: 'user', mode, text })
  await updateSession(session.id, { mode })

  mkdirSync(CHAT_DIR, { recursive: true })
  writeFileSync(eventsFile(session.id), '')
  rmSync(stopFile(session.id), { force: true })
  // Not a child of the server, so stopping the server (or its whole process tree) leaves it answering.
  const pid = await spawnUnlinked(process.execPath, [BIN, 'chat-run', '--session', String(session.id), '--mode', mode], { cwd: repo.path })
  // The worker may already have written its own record (with the agent's pid); keep that.
  if (!existsSync(jobFile(session.id))) writeFileSync(jobFile(session.id), JSON.stringify({ pid, mode, startedAt: new Date().toISOString() }))
  emit({ type: 'start', session: session.id, mode })
  await followChat(session.id, emit)
  return session.id
}

/**
 * Follows a chat's worker, passing its events to `emit`, until it is done. Used for a
 * new message and, when the server starts, for workers still running from before.
 * A worker that died without finishing leaves an "Interrupted" note.
 */
export async function followChat(sessionId, emit) {
  let offset = 0
  let rest = ''
  for (;;) {
    let chunk = ''
    try {
      const all = readFileSync(eventsFile(sessionId), 'utf8')
      chunk = all.slice(offset)
      offset = all.length
    } catch {}
    const lines = (rest + chunk).split('\n')
    rest = lines.pop()
    for (const line of lines.filter(Boolean)) {
      let event
      try {
        event = JSON.parse(line)
      } catch {
        continue
      }
      emit({ ...event, session: sessionId })
      if (event.type === 'done' || event.type === 'error') return
    }
    if (!isRunning(sessionId)) {
      // Read once more: the worker may have written its last lines as it exited.
      const all = existsSync(eventsFile(sessionId)) ? readFileSync(eventsFile(sessionId), 'utf8') : ''
      if (all.length > offset) continue
      await interrupted(sessionId)
      emit({ type: 'error', session: sessionId, problem: INTERRUPTED, costUsd: 0 })
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
}

async function interrupted(sessionId) {
  rmSync(jobFile(sessionId), { force: true })
  const messages = await listMessages(sessionId)
  const last = messages[messages.length - 1]
  if (last?.role === 'user') await addMessage({ sessionId, role: 'note', mode: last.mode, text: INTERRUPTED })
}

/** For the server when it starts: follows every worker still running, and notes the ones that died with it. */
export async function resumeChats(emit) {
  if (!existsSync(CHAT_DIR)) return
  for (const name of readdirSync(CHAT_DIR)) {
    const id = Number(name.match(/^(\d+)\.json$/)?.[1])
    if (!id) continue
    followChat(id, emit).catch(() => {})
  }
}

export function stopMessage(sessionId) {
  const job = readJob(sessionId)
  if (!job || !pidAlive(Number(job.pid))) return
  writeFileSync(stopFile(sessionId), '')
  // The worker notices the agent ending and saves what it had, with "Stopped."
  if (job.claudePid) killTree(Number(job.claudePid))
  else killTree(Number(job.pid))
}

/**
 * The worker (`agent-pipeline chat-run`): runs the chat's latest message through
 * claude, writing events as they come and the reply to the database at the end.
 */
export async function runChat(sessionId, mode) {
  const write = (event) => appendFileSync(eventsFile(sessionId), `${JSON.stringify(event)}\n`)
  try {
    const session = await getSession(sessionId)
    if (!session) throw new Error('That chat no longer exists.')
    const repo = repos().find((r) => r.name === session.repo)
    if (!repo) throw new Error('The chat\'s repo is no longer registered.')
    const messages = await listMessages(sessionId)
    const text = [...messages].reverse().find((m) => m.role === 'user')?.text
    if (!text) throw new Error('There is no message to answer.')

    const cfg = await loadRepoConfig(repo.path)
    const cwd = mode === 'code' ? await worktreeFor(session, repo, cfg) : repo.path
    const appCommand = mode === 'code' && appsOf(cfg).length ? appCommandFor(session.id) : null
    const allowed = [...READ_ONLY_ALLOWED, ...GITHUB_READ, ...(mode === 'code' ? [...WRITE_ALLOWED, ...codeCommands(cfg, appCommand)] : [])]

    const s = settings()
    const cliArgs = [
      '-p',
      '--output-format', 'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--permission-mode', 'dontAsk',
      '--tools', mode === 'code' ? WRITE_TOOLS : READ_ONLY_TOOLS,
      '--allowedTools', allowed.join(','),
      '--max-budget-usd', Number(s.stageBudgetUsd).toFixed(2),
      '--append-system-prompt', mode === 'code' ? codePreamble(cfg, appCommand) : PLAN_PREAMBLE
    ]
    const model = cfg.models?.[mode === 'code' ? 'implement' : 'plan'] || s[mode === 'code' ? 'model' : 'planModel'] || cfg.model || s.model
    if (model) cliArgs.push('--model', model)
    if (session.claude_session) cliArgs.push('--resume', session.claude_session)

    const child = spawn('claude', cliArgs, { cwd, env: agentEnv(), windowsHide: true })
    writeFileSync(jobFile(sessionId), JSON.stringify({ ...(readJob(sessionId) || {}), pid: process.pid, claudePid: child.pid, mode }))

    let answer = ''
    let buffer = ''
    let stderr = ''
    let result = null
    const tools = []

    const onLine = (line) => {
      let event
      try {
        event = JSON.parse(line)
      } catch {
        return
      }
      if (event.type === 'stream_event') {
        const delta = event.event?.delta
        if (event.event?.type === 'content_block_delta' && delta?.type === 'text_delta') {
          answer += delta.text
          write({ type: 'delta', text: delta.text })
        } else if (event.event?.type === 'content_block_start' && event.event.content_block?.type === 'text' && answer) {
          // A new block of prose after a tool call: keep the blocks apart.
          answer += '\n\n'
          write({ type: 'delta', text: '\n\n' })
        }
      } else if (event.type === 'assistant') {
        for (const block of event.message?.content || []) {
          if (block.type !== 'tool_use') continue
          const note = toolNote(block)
          tools.push(note)
          write({ type: 'tool', tool: note })
        }
      } else if (event.type === 'result') {
        result = event
      }
    }

    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      buffer += chunk
      const lines = buffer.split('\n')
      buffer = lines.pop()
      lines.filter(Boolean).forEach(onLine)
    })
    child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk))
    child.stdin.on('error', () => {})
    child.stdin.end(text)

    await new Promise((resolve) => {
      child.on('error', (error) => {
        stderr += error.message
        resolve()
      })
      child.on('close', resolve)
    })
    if (buffer.trim()) onLine(buffer)

    const costUsd = result?.total_cost_usd || 0
    if (costUsd) record(costUsd)
    if (result?.session_id) await updateSession(session.id, { claude_session: result.session_id })
    await updateSession(session.id, { cost_usd: ((await getSession(session.id))?.cost_usd || 0) + costUsd })

    let problem = ''
    if (existsSync(stopFile(sessionId))) problem = 'Stopped.'
    else if (!result) problem = `The agent returned nothing. ${stderr.trim().split('\n').slice(-3).join(' ')}`.trim()
    else if (result.subtype === 'error_max_budget_usd') problem = `Stopped at the per-stage cap of $${s.stageBudgetUsd}.`
    else if (result.is_error) problem = String(result.result || 'The agent failed.').slice(0, 400)

    const finalText = answer.trim() || (result && !result.is_error ? String(result.result || '') : '')
    if (finalText || tools.length) await addMessage({ sessionId: session.id, role: 'agent', mode, text: finalText, tools, costUsd })
    if (problem) await addMessage({ sessionId: session.id, role: 'note', mode, text: problem })
    write({ type: problem ? 'error' : 'done', costUsd, problem })
  } catch (error) {
    await addMessage({ sessionId, role: 'note', mode, text: error.message.split('\n')[0] }).catch(() => {})
    write({ type: 'error', costUsd: 0, problem: error.message.split('\n')[0] })
  } finally {
    rmSync(jobFile(sessionId), { force: true })
    rmSync(stopFile(sessionId), { force: true })
  }
}

const baseOf = (repo, cfg) => cfg.baseBranch || gh(repo.path, ['repo', 'view', '--json', 'defaultBranchRef', '-q', '.defaultBranchRef.name'])

/** The open pull request of a chat's branch, or null. */
export function chatPullRequest(session) {
  const repo = repos().find((r) => r.name === session.repo)
  if (!repo || !session.worktree) return null
  const out = run('gh', ['pr', 'list', '--head', `chat/${session.id}`, '--state', 'open', '--json', 'number,url,title'], { cwd: repo.path })
  if (!out.ok) return null
  return JSON.parse(out.stdout || '[]')[0] || null
}

/**
 * Commits what the chat's agent changed, pushes branch chat/<id> and opens a
 * pull request into the base branch. A chat that has one already gets the new
 * changes pushed to it. Resolves to { number, url, updated }.
 */
export async function openPullRequest(sessionId, title, { intro = '' } = {}) {
  const { session, repo, base, dir, branch, subject } = await commitChat(sessionId, title)
  must('git', ['push', '-u', 'origin', `HEAD:refs/heads/${branch}`], { cwd: dir })

  const existing = chatPullRequest(session)
  if (existing) return { number: existing.number, url: existing.url, updated: true }
  const body = [
    intro || `Changes made by an agent in chat ${session.id} ("${session.title}") of the agent pipeline.`,
    '',
    'Files changed:',
    ...run('git', ['diff', '--name-only', `origin/${base}...HEAD`], { cwd: dir }).stdout.trim().split('\n').filter(Boolean).map((f) => `- \`${f}\``)
  ].join('\n')
  const url = gh(repo.path, ['pr', 'create', '--base', base, '--head', branch, '--title', subject, '--body', body]).trim().split('\n').pop()
  return { number: Number(url.match(/\/pull\/(\d+)/)?.[1]) || null, url, updated: false }
}

/**
 * Commits what the chat's agent changed, on its own branch, without pushing.
 * Resolves to what opening a pull request needs, with the commit as `sha`.
 * Throws when the chat changed nothing.
 */
export async function commitChat(sessionId, title) {
  const session = await getSession(Number(sessionId))
  if (!session) throw new Error('That chat no longer exists.')
  if (isRunning(session.id)) throw new Error('The agent is still working. Wait for it, or stop it.')
  const repo = repos().find((r) => r.name === session.repo)
  if (!repo) throw new Error(`${session.repo} is no longer in the pipeline.`)
  if (!session.worktree || !existsSync(session.worktree)) throw new Error('This chat has not changed anything: it has no worktree.')
  const cfg = await loadRepoConfig(repo.path)
  const base = baseOf(repo, cfg)
  const dir = session.worktree
  const branch = `chat/${session.id}`
  const subject = String(title || session.title || `Changes from chat ${session.id}`).split('\n')[0].trim().slice(0, 72)

  must('git', ['add', '-A'], { cwd: dir })
  // The env file is copied in with this machine's settings: never commit it.
  if (cfg.envFile) run('git', ['reset', '-q', '--', cfg.envFile], { cwd: dir })
  const staged = run('git', ['diff', '--cached', '--name-only'], { cwd: dir }).stdout.trim()
  if (staged) must('git', ['commit', '-q', '-m', subject, '-m', `Made in chat ${session.id} of the agent pipeline.`], { cwd: dir })

  run('git', ['fetch', 'origin', base], { cwd: dir })
  const ahead = Number(run('git', ['rev-list', '--count', `origin/${base}..HEAD`], { cwd: dir }).stdout.trim() || 0)
  if (!ahead) throw new Error('Nothing has changed in this chat yet, so there is nothing to open a pull request for.')
  const sha = run('git', ['rev-parse', 'HEAD'], { cwd: dir }).stdout.trim()
  return { session, repo, cfg, base, dir, branch, subject, sha }
}

/** Removes a chat's worktree and branch, if it made one. */
export function removeWorktree(session) {
  const repo = repos().find((r) => r.name === session.repo)
  if (!repo || !session.worktree) return
  run('git', ['worktree', 'remove', '--force', session.worktree], { cwd: repo.path })
  run('git', ['branch', '-D', `chat/${session.id}`], { cwd: repo.path })
}
