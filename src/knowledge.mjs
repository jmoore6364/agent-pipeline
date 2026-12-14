// What the pipeline learns about a repo, and what it proposes doing next.
//
// Proposals: stories the agents suggest. Reviewers note things worth a story of
// their own that are outside the story they review, and a read-only scout looks
// over the repo now and then. Nothing reaches GitHub until the owner approves.
//
// Memory: lessons about a repo, learned when a story needed fixing ("the test
// server's output must be drained"), or written by the owner. Agents are given
// the ones relevant to their story, so a mistake is not made twice.
//
// Both are JSON files beside the runner's log. The runner and the UI server
// both write them, each with a quick read-modify-write.

import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { readJson, repoPaths, writeJson } from './core.mjs'

const fileFor = (repoName, kind) => path.join(repoPaths(repoName).dir, `${kind}.json`)
const newId = () => randomBytes(6).toString('hex')

const words = (text) =>
  new Set(
    String(text || '')
      .toLowerCase()
      .match(/[a-z0-9_]{4,}/g) || []
  )

/** Share of words two texts have in common, 0 to 1. */
function overlap(a, b) {
  const x = words(a)
  const y = words(b)
  if (!x.size || !y.size) return 0
  let common = 0
  for (const w of x) if (y.has(w)) common++
  return common / Math.min(x.size, y.size)
}

const same = (a, b) => overlap(a, b) >= 0.7

// ---------------------------------------------------------------- proposals

export const proposals = (repoName) => readJson(fileFor(repoName, 'proposals'), [])

/**
 * Adds proposals that are not already there. A dismissed proposal blocks any
 * that say the same again, and so does an open issue with the same title.
 * Returns the ones added.
 */
export function addProposals(repoName, items, source, openTitles = []) {
  const list = proposals(repoName)
  const added = []
  for (const item of items || []) {
    const title = String(item.title || '').trim()
    if (!title) continue
    const said = `${title} ${item.why || ''}`
    if (list.some((p) => same(`${p.title} ${p.why}`, said)) || openTitles.some((t) => same(t, title))) continue
    const proposal = {
      id: newId(),
      title,
      why: String(item.why || '').trim(),
      criteria: (item.criteria || []).map(String).filter(Boolean),
      files: (item.files || []).map(String).filter(Boolean),
      source,
      createdAt: new Date().toISOString(),
      status: 'open'
    }
    list.push(proposal)
    added.push(proposal)
  }
  if (added.length) writeJson(fileFor(repoName, 'proposals'), list)
  return added
}

export function updateProposal(repoName, id, patch) {
  const list = proposals(repoName)
  const proposal = list.find((p) => p.id === id)
  if (!proposal) throw new Error('That proposal is gone.')
  Object.assign(proposal, patch, { decidedAt: new Date().toISOString() })
  writeJson(fileFor(repoName, 'proposals'), list)
  return proposal
}

/** The issue text for an approved proposal: written so the pipeline can run it. */
export function proposalBody(p) {
  const from = p.source?.story ? ` while working on #${p.source.story}` : p.source?.kind === 'scout' ? ' by the scout' : ''
  return [
    p.why,
    '',
    '## Acceptance criteria',
    ...p.criteria.map((c) => `- [ ] ${c}`),
    ...(p.files.length ? ['', '## Notes', `Where to look: ${p.files.map((f) => `\`${f}\``).join(', ')}`] : []),
    '',
    `_Proposed by the agent pipeline${from}._`
  ].join('\n')
}

// ---------------------------------------------------------------- memory

export const memories = (repoName) => readJson(fileFor(repoName, 'memory'), [])

/** Adds lessons that are not already known. Returns the ones added. */
export function addMemories(repoName, items, source) {
  const list = memories(repoName)
  const added = []
  for (const item of items || []) {
    const text = String(item.text || '').trim()
    if (text.length < 20 || list.some((m) => same(m.text, text))) continue
    const memory = {
      id: newId(),
      text,
      files: (item.files || []).map(String).filter(Boolean),
      source,
      learnedAt: new Date().toISOString()
    }
    list.push(memory)
    added.push(memory)
  }
  if (added.length) writeJson(fileFor(repoName, 'memory'), list)
  return added
}

/** The owner adds or edits a lesson. */
export function saveMemory(repoName, { id, text, files }) {
  const list = memories(repoName)
  const clean = String(text || '').trim()
  if (!clean) throw new Error('Write the lesson first.')
  const fileList = Array.isArray(files) ? files.map(String).filter(Boolean) : undefined
  let memory = id && list.find((m) => m.id === id)
  if (memory) {
    memory.text = clean
    if (fileList) memory.files = fileList
    memory.editedAt = new Date().toISOString()
  } else {
    memory = { id: newId(), text: clean, files: fileList || [], source: { kind: 'owner' }, learnedAt: new Date().toISOString() }
    list.push(memory)
  }
  writeJson(fileFor(repoName, 'memory'), list)
  return memory
}

export function deleteMemory(repoName, id) {
  writeJson(
    fileFor(repoName, 'memory'),
    memories(repoName).filter((m) => m.id !== id)
  )
}

/**
 * The lessons that bear on a piece of work, best first: the owner's own always,
 * then those that share words or files with it.
 */
export function recall(repoName, text, files = [], limit = 8) {
  const scored = memories(repoName).map((m) => {
    const fileHit = m.files.some((f) => files.some((g) => g === f || g.startsWith(f) || f.startsWith(g)))
    const score = (m.source?.kind === 'owner' ? 10 : 0) + (fileHit ? 2 : 0) + overlap(m.text, text) * 3
    return { m, score }
  })
  return scored
    .filter((s) => s.score >= 0.6)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((s) => s.m)
}

/** A prompt section with the relevant lessons, or '' when there are none. */
export function recallBlock(repoName, text, files = []) {
  const found = recall(repoName, text, files)
  if (!found.length) return ''
  return `\n# What earlier runs learned about this repository
These were learned the hard way on earlier stories. Keep to them.
${found.map((m) => `- ${m.text}${m.files.length ? ` (${m.files.join(', ')})` : ''}`).join('\n')}\n`
}
