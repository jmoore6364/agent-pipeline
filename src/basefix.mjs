// Fixing a broken base branch: what the Bridge's Fix with an agent button and the
// crew's fix action share.
//
// When the base branch fails setup or a check before any agent has changed
// anything, the runner records it in setup-failure.json and stops. A fix is a
// code chat on a worktree of the base branch, told what failed. From the crew it
// runs on to the end by itself:
//
//   1. the chat's agent fixes it, running the setup and the failing check
//   2. the pipeline commits the fix and checks it itself (verify-base: a fresh
//      worktree, the setup, every check the baseline holds the base to)
//   3. only then is a pull request opened
//   4. at trust "own" it merges once GitHub's checks pass, and the runner is started
//
// One try per failure: a fix that does not pass leaves a note and its chat, and the
// crew does not try the same failure again.
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { commitChat, openPullRequest } from './chat.mjs'
import { ghAsync, loadRepoConfig, pidAlive, readJson, repoPaths, runAsync, writeJson } from './core.mjs'
import { githubReady } from './automerge.mjs'
import { addEvidence } from './evidence.mjs'
import { planStop } from './plan-usage.mjs'

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'agent-pipeline.mjs')

export const baseFailure = (repoName) => readJson(path.join(repoPaths(repoName).dir, 'setup-failure.json'), null)

const fixFile = (repoName) => path.join(repoPaths(repoName).dir, 'base-fix.json')
/** The crew's fix of the current or last failure: { failureAt, agent, status, stage, chat, pr, url, why, at }. */
export const baseFix = (repoName) => readJson(fixFile(repoName), null)
const saveFix = (repoName, patch) => writeJson(fixFile(repoName), { ...(baseFix(repoName) || {}), ...patch, at: new Date().toISOString() })

const plain = (text) => String(text || '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
const fence = (text, n) => `\`\`\`\n${plain(text).slice(-n)}\n\`\`\``

/** What the fixing agent is told, by what failed. */
export function fixPrompt(failure, cfg = {}) {
  const setup = (cfg.setup || []).filter((c) => typeof c === 'string')
  const checks = (cfg.checks || []).filter((c) => typeof c.run === 'string')
  if (failure.kind === 'service') {
    return [
      `A service this repo needs is down, so the agent pipeline stopped: ${failure.title}`,
      '',
      fence(failure.output, 4000),
      '',
      `The config's services: ${JSON.stringify(cfg.services || [])}.`,
      'Find out why it is down and get it running (you may check and start Docker containers). If the fix is outside what you may do, say exactly what the owner should do.'
    ].join('\n')
  }
  if (failure.kind === 'check') {
    return [
      `"${failure.check}" fails on the base branch ${failure.base}, before any agent has changed anything${failure.command ? `: \`${failure.command}\`` : ''}`,
      '',
      'The agent pipeline runs every check on a fresh worktree of the base branch before a batch starts. This one failed, so no story could pass: every queued story went back in the queue and the runner stopped.',
      '',
      `The end of its output${failure.runDir ? ` (the whole of it is in ${failure.runDir})` : ''}:`,
      fence(failure.output, 6000),
      '',
      setup.length ? `Your worktree starts from the same base branch with nothing installed. Run the setup first: ${setup.map((c) => `\`${c}\``).join(', ')}.` : 'Your worktree starts from the same base branch.',
      `Run the failing check, find the cause and fix it in the code (a dependency missing from package.json, a type or lint error), and run it again until it passes.${checks.length > 1 ? ` Then run the other checks too, as a fix must not break them: ${checks.filter((c) => c.name !== failure.check).map((c) => `\`${c.run}\``).join(', ')}.` : ''}`,
      'Fix the code, not the checks: do not change agent-pipeline.config.mjs, the CI workflows, or lint and type settings to make a check pass. If the check itself is wrong for this repo (it needs a server that is not running, say), change nothing and say so.',
      'Then say what you changed: the owner opens a pull request with Open PR, merges it, and starts the runner.'
    ].join('\n')
  }
  return [
    `Setup fails on the base branch ${failure.base}: \`${failure.command}\``,
    '',
    'The agent pipeline runs these setup steps in a fresh worktree of the base branch before any story starts, and this one failed three times, so every queued story was put back and the runner stopped:',
    setup.map((c) => `- \`${c}\``).join('\n'),
    '',
    `Its output:\n${fence(failure.output, 6000)}`,
    '',
    'Your worktree starts from the same base branch. Run the setup steps there, find the cause and fix it in the repo (a lockfile out of step with package.json, a migration, a missing dependency), and run them again until they all pass. Then say what you changed: the owner opens a pull request with Open PR, merges it, and starts the runner.'
  ].join('\n')
}

const CREW_NOTE =
  '\n\nYou were started by a crew agent, not the owner, and nobody is watching. Do not stop to ask: do the whole fix. ' +
  'When you are done the pipeline commits your changes, runs the setup and every check on them itself, and opens the pull request only if they pass.'

/** The title of the pull request a fix opens. */
export const fixTitle = (failure) => `Make the base branch pass ${failure.kind === 'check' ? failure.check : 'setup'}`

/**
 * Why the crew may not start a fix for this repo now, or '' when it may.
 * `prs` are the repo's open pull requests ({ number, title }).
 */
export function fixRefusal(failure, fix, prs = [], alive = pidAlive) {
  if (!failure) return 'Nothing is failing on its base branch.'
  if (failure.kind === 'service') return 'A service is down: that is not fixed in code. Start it, then the runner.'
  // A fix whose server stopped mid-way (a restart) was cut short, not tried: it may start again.
  const cutShort = fix?.status === 'working' && !alive(Number(fix.pid))
  if (fix && fix.failureAt === failure.at && !cutShort) {
    return fix.status === 'working' ? `It is being fixed already (chat ${fix.chat || 'starting'}).` : `One fix was tried for this failure already: ${fix.why || fix.status}.`
  }
  const open = prs.find((p) => /\bbase branch\b/i.test(p.title))
  if (open) return `Pull request #${open.number} ("${open.title}") is open and may fix it: merge or close it first.`
  return ''
}

/**
 * Starts the crew's fix of a repo's broken base branch, and returns once it has
 * started; the rest runs on. Throws, saying why, when it may not start.
 *
 * hooks (from the server):
 *   chat(message)                 sends a code chat message; resolves to its session id once the agent has finished
 *   merge(repoName, number, by)   merges a pull request: 'merged' | 'waiting'
 *   startRunner(repoName)
 *   note({ to, kind, says, evidence })   posts on the crew board in the agent's name
 */
export async function startBaseFix(repo, agent, hooks) {
  const failure = baseFailure(repo.name)
  let prs = []
  if (failure) prs = JSON.parse(await ghAsync(repo.path, ['pr', 'list', '--state', 'open', '--base', failure.base || '', '--json', 'number,title']).catch(() => '[]'))
  const refusal = fixRefusal(failure, baseFix(repo.name), prs)
  if (refusal) throw new Error(refusal)
  writeJson(fixFile(repo.name), { failureAt: failure.at, pid: process.pid, agent: agent.id, trust: agent.trust, status: 'working', stage: 'fixing', startedAt: new Date().toISOString(), at: new Date().toISOString() })
  addEvidence(repo.name, `crew ${agent.id}`, 'base fix started', failure.title)
  runFix(repo, agent, failure, hooks).catch((error) => {
    saveFix(repo.name, { status: 'failed', stage: '', why: String(error.message).split('\n')[0] })
    hooks.note?.({ kind: 'blocker', says: `The fix of ${repo.name}'s base branch stopped: ${String(error.message).split('\n')[0]}` })
  })
}

async function runFix(repo, agent, failure, hooks) {
  const cfg = await loadRepoConfig(repo.path)
  const title = fixTitle(failure)
  const session = await hooks.chat({ repoName: repo.name, mode: 'code', text: fixPrompt(failure, cfg) + CREW_NOTE })
  saveFix(repo.name, { chat: session, stage: 'checking the fix' })

  let commit
  try {
    commit = await commitChat(session, title)
  } catch (error) {
    saveFix(repo.name, { status: 'failed', stage: '', why: 'the agent changed nothing' })
    hooks.note({ kind: 'blocker', says: `I tried to fix ${repo.name}'s base branch (${failure.title}) in chat ${session}, but the agent changed nothing. Its last answer in that chat says why.`, evidence: [`chat ${session}`] })
    return
  }

  // The pipeline's own check of the fix, as a batch's baseline would run it.
  const out = path.join(repoPaths(repo.name).dir, 'base-fix', new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19))
  await runAsync(process.execPath, [BIN, 'verify-base', '--repo', repo.path, '--ref', commit.sha, '--out', out], { cwd: repo.path, timeoutMs: 90 * 60 * 1000 })
  const result = readJson(path.join(out, 'result.json'), { ok: false, why: 'The check of the fix did not finish.' })
  addEvidence(repo.name, `crew ${agent.id}`, result.ok ? 'base fix passes' : 'base fix fails', `${result.why} (${commit.sha.slice(0, 8)})`)
  if (!result.ok) {
    saveFix(repo.name, { status: 'failed', stage: '', why: result.why })
    hooks.note({
      kind: 'blocker',
      says: `I tried to fix ${repo.name}'s base branch (${failure.title}) in chat ${session}, but the pipeline's own check of the fix says: ${result.why} No pull request was opened. Carry on in that chat, or fix it by hand.`,
      evidence: [`chat ${session}`, out]
    })
    return
  }

  saveFix(repo.name, { stage: 'opening the pull request' })
  const pr = await openPullRequest(session, title, {
    intro: `${agent.name}, a crew agent of the agent pipeline, made this in chat ${session} because ${failure.title}, so the runner stopped. The pipeline ran the setup and every check on it before opening this.`
  })
  saveFix(repo.name, { pr: pr.number, url: pr.url })

  if (agent.trust !== 'own') {
    saveFix(repo.name, { status: 'done', stage: '', why: `opened #${pr.number}` })
    hooks.note({ kind: 'hand-off', says: `Opened #${pr.number} "${title}" for ${repo.name}: setup and every check pass on it. Merge it, then start the runner.`, evidence: [pr.url, `chat ${session}`] })
    return
  }

  // Own: merged once GitHub's checks pass, then the runner starts again.
  saveFix(repo.name, { stage: 'waiting for GitHub checks' })
  let verdict = { ok: false, why: 'GitHub did not report its checks within two hours.' }
  for (let waited = 0; waited < 120; waited++) {
    await new Promise((resolve) => setTimeout(resolve, 60_000))
    try {
      verdict = await githubReady(repo.path, pr.number)
    } catch (error) {
      verdict = { ok: false, why: `Could not read its checks: ${String(error.message).split('\n')[0]}`, waiting: true }
    }
    if (verdict.ok || !verdict.waiting) break
  }
  const stop = planStop(Date.now())
  if (verdict.ok && stop) verdict = { ok: false, why: `plan usage is past the pause line (${stop.why})` }
  if (!verdict.ok) {
    saveFix(repo.name, { status: 'done', stage: '', why: `opened #${pr.number}; not merged: ${verdict.why}` })
    hooks.note({ kind: 'hand-off', says: `Opened #${pr.number} "${title}" for ${repo.name}, but did not merge it: ${verdict.why} Merge it when it is ready, then start the runner.`, evidence: [pr.url] })
    return
  }
  const how = await hooks.merge(repo.name, pr.number, agent.name)
  if (how !== 'merged') {
    saveFix(repo.name, { status: 'done', stage: '', why: `#${pr.number} merges once GitHub's requirements are met` })
    hooks.note({ kind: 'hand-off', says: `Asked GitHub to merge #${pr.number} "${title}" for ${repo.name} once its requirements are met. Start the runner after it merges.`, evidence: [pr.url] })
    return
  }
  let started = 'started the runner again'
  try {
    await hooks.startRunner(repo.name)
  } catch (error) {
    started = `could not start the runner: ${String(error.message).split('\n')[0]}`
  }
  saveFix(repo.name, { status: 'done', stage: '', why: `merged #${pr.number}; ${started}` })
  hooks.note({ kind: 'finding', says: `Fixed ${repo.name}'s base branch: merged #${pr.number} "${title}" once its checks passed, and ${started}.`, evidence: [pr.url] })
}
