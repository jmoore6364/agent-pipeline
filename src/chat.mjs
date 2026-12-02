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
import { existsSync } from 'node:fs'
import path from 'node:path'
import { agentEnv, gh, killTree, loadRepoConfig, must, record, repos, run, settings } from './core.mjs'
import { addMessage, createSession, getSession, updateSession } from './db.mjs'

export const MODES = ['plan', 'code']

const READ_ONLY_TOOLS = 'Read,Glob,Grep,Bash'
const READ_ONLY_ALLOWED = ['Read', 'Glob', 'Grep', 'Bash(git diff *)', 'Bash(git log *)', 'Bash(git status *)', 'Bash(git show *)']
const WRITE_TOOLS = 'Read,Edit,Write,Glob,Grep,Bash'
const WRITE_ALLOWED = ['Edit', 'Write', 'Bash(git mv *)', 'Bash(git rm *)']

const PREAMBLE = {
  plan:
    'You are in plan mode in a chat with the owner of this repository. You can read the code but not change it. ' +
    'Answer questions, and when asked for a plan, give the files to change and the steps, briefly.',
  code:
    'You are in code mode in a chat with the owner of this repository. You are working in a git worktree of your own, ' +
    'on a branch cut from the base branch, so your edits do not touch their checkout. You cannot commit, push or ' +
    'install packages; say what you changed and they will take it from there.'
}

// session id -> { child, stopped }
const running = new Map()

export const isRunning = (sessionId) => running.has(sessionId)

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

/** One line saying what a tool call did, for the chat window. */
function toolNote(block) {
  const input = block.input || {}
  const target = input.file_path || input.path || input.pattern || input.command || ''
  return { name: block.name, target: String(target).slice(0, 160) }
}

/**
 * Sends one message and streams the answer to `emit`:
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
  if (running.has(session.id)) throw new Error('The agent is still answering. Stop it or wait.')

  const cfg = await loadRepoConfig(repo.path)
  const cwd = mode === 'code' ? await worktreeFor(session, repo, cfg) : repo.path
  const allowed =
    mode === 'code'
      ? [...READ_ONLY_ALLOWED, ...WRITE_ALLOWED, ...cfg.agentCommands.map((pattern) => `Bash(${pattern})`)]
      : READ_ONLY_ALLOWED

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
    '--append-system-prompt', PREAMBLE[mode]
  ]
  const model = cfg.models?.[mode === 'code' ? 'implement' : 'plan'] || s[mode === 'code' ? 'model' : 'planModel'] || cfg.model || s.model
  if (model) cliArgs.push('--model', model)
  if (session.claude_session) cliArgs.push('--resume', session.claude_session)

  await addMessage({ sessionId: session.id, role: 'user', mode, text })
  await updateSession(session.id, { mode })
  emit({ type: 'start', session: session.id, mode })

  const child = spawn('claude', cliArgs, { cwd, env: agentEnv(), windowsHide: true })
  const entry = { child, stopped: false }
  running.set(session.id, entry)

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
        emit({ type: 'delta', session: session.id, text: delta.text })
      } else if (event.event?.type === 'content_block_start' && event.event.content_block?.type === 'text' && answer) {
        // A new block of prose after a tool call: keep the blocks apart.
        answer += '\n\n'
        emit({ type: 'delta', session: session.id, text: '\n\n' })
      }
    } else if (event.type === 'assistant') {
      for (const block of event.message?.content || []) {
        if (block.type !== 'tool_use') continue
        const note = toolNote(block)
        tools.push(note)
        emit({ type: 'tool', session: session.id, tool: note })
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
  running.delete(session.id)

  const costUsd = result?.total_cost_usd || 0
  if (costUsd) record(costUsd)
  if (result?.session_id) await updateSession(session.id, { claude_session: result.session_id })
  await updateSession(session.id, { cost_usd: (session.cost_usd || 0) + costUsd })

  let problem = ''
  if (entry.stopped) problem = 'Stopped.'
  else if (!result) problem = `The agent returned nothing. ${stderr.trim().split('\n').slice(-3).join(' ')}`.trim()
  else if (result.subtype === 'error_max_budget_usd') problem = `Stopped at the per-stage cap of $${s.stageBudgetUsd}.`
  else if (result.is_error) problem = String(result.result || 'The agent failed.').slice(0, 400)

  const finalText = answer.trim() || (result && !result.is_error ? String(result.result || '') : '')
  if (finalText || tools.length) await addMessage({ sessionId: session.id, role: 'agent', mode, text: finalText, tools, costUsd })
  if (problem) await addMessage({ sessionId: session.id, role: 'note', mode, text: problem })
  emit({ type: problem ? 'error' : 'done', session: session.id, costUsd, problem })
  return session.id
}

export function stopMessage(sessionId) {
  const entry = running.get(sessionId)
  if (!entry) return
  entry.stopped = true
  killTree(entry.child.pid)
}

/** Removes a chat's worktree and branch, if it made one. */
export function removeWorktree(session) {
  const repo = repos().find((r) => r.name === session.repo)
  if (!repo || !session.worktree) return
  run('git', ['worktree', 'remove', '--force', session.worktree], { cwd: repo.path })
  run('git', ['branch', '-D', `chat/${session.id}`], { cwd: repo.path })
}
