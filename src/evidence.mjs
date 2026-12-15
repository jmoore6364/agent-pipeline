// The evidence log: what happened to each story, in order, kept for good.
//
// One JSON line per event in runs/<repo>/evidence.jsonl. Each line carries the
// hash of the line before it, so a line changed or taken out later breaks the
// chain, and `checkEvidence` says where. Lines are only ever added. It is a
// record you can trust because changes show, not because they are impossible:
// anyone who can write the file can also rewrite the whole chain.
//
// `key` is what an event is about: '#42' for a story, 'pr 17' for a pull request.

import { createHash } from 'node:crypto'
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync } from 'node:fs'
import path from 'node:path'
import { repoPaths } from './core.mjs'

const fileOf = (repoName) => path.join(repoPaths(repoName).dir, 'evidence.jsonl')
const hashOf = (line) => createHash('sha256').update(line).digest('hex')
const GENESIS = '0'.repeat(64)

/** The last line of a file, read from its end so a long log costs nothing. */
function lastLine(file) {
  if (!existsSync(file)) return ''
  const size = statSync(file).size
  const fd = openSync(file, 'r')
  try {
    const len = Math.min(size, 64 * 1024)
    const buf = Buffer.alloc(len)
    readSync(fd, buf, 0, len, size - len)
    const lines = buf.toString('utf8').split('\n').filter(Boolean)
    return lines[lines.length - 1] || ''
  } finally {
    closeSync(fd)
  }
}

/** Runner and UI both write: a lock file keeps their lines from sharing a parent. */
function withLock(file, fn) {
  const lock = `${file}.lock`
  for (let tries = 0; ; tries++) {
    try {
      closeSync(openSync(lock, 'wx'))
      break
    } catch {
      // A lock older than ten seconds was left by a process that died.
      try {
        if (Date.now() - statSync(lock).mtimeMs > 10_000) rmSync(lock, { force: true })
      } catch {}
      if (tries > 200) break // write anyway; the check will show it if it mattered
      const until = Date.now() + 10
      while (Date.now() < until);
    }
  }
  try {
    return fn()
  } finally {
    rmSync(lock, { force: true })
  }
}

/**
 * Adds one event. `kind` is a short word (started, checks, review, policy, ...);
 * `text` says what happened; `data` is anything worth keeping with it.
 * Never throws: a record that cannot be written must not stop the work.
 */
export function addEvidence(repoName, key, kind, text, data = {}) {
  try {
    const file = fileOf(repoName)
    mkdirSync(path.dirname(file), { recursive: true })
    return withLock(file, () => {
      const prev = lastLine(file)
      let parent = GENESIS
      if (prev) {
        try {
          parent = JSON.parse(prev).hash || hashOf(prev)
        } catch {
          parent = hashOf(prev)
        }
      }
      const entry = { at: new Date().toISOString(), key: String(key), kind, text: String(text).slice(0, 2000), ...(Object.keys(data).length ? { data } : {}), prev: parent }
      entry.hash = hashOf(JSON.stringify(entry))
      appendFileSync(file, `${JSON.stringify(entry)}\n`)
      return entry
    })
  } catch {
    return null
  }
}

/** Every event, oldest first; with `keys`, only those about one of them. */
export function readEvidence(repoName, keys = null) {
  const file = fileOf(repoName)
  if (!existsSync(file)) return []
  const want = keys && new Set(keys.map(String))
  const out = []
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line) continue
    try {
      const entry = JSON.parse(line)
      if (!want || want.has(entry.key)) out.push(entry)
    } catch {}
  }
  return out
}

/** Walks the chain. Returns { ok, events, broken: line number of the first bad line, or 0 }. */
export function checkEvidence(repoName) {
  const file = fileOf(repoName)
  if (!existsSync(file)) return { ok: true, events: 0, broken: 0 }
  const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean)
  let parent = GENESIS
  for (let i = 0; i < lines.length; i++) {
    let entry
    try {
      entry = JSON.parse(lines[i])
    } catch {
      return { ok: false, events: lines.length, broken: i + 1 }
    }
    const { hash, ...rest } = entry
    if (entry.prev !== parent || hashOf(JSON.stringify(rest)) !== hash) return { ok: false, events: lines.length, broken: i + 1 }
    parent = hash
  }
  return { ok: true, events: lines.length, broken: 0 }
}
