// What the pipeline's own code looks like on disk, so a long-running runner can tell
// when the code it started with is gone (a removed worktree) or has changed (a pull or a
// merge) before it starts on more work. A runner keeps the code it loaded in memory, so
// without this it would go on running old code, or fail half way when it reads a file of
// its own that is no longer there.

import { existsSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** The folder the pipeline's code was loaded from: the one holding src/ and bin/. */
export const CODE_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)))

const CODE = /\.(mjs|cjs|js)$/

/**
 * A short fingerprint of the code under root: every code file in src/ and the command in
 * bin/, by name, size and time last changed. Null when the folder is gone.
 */
export function codeStamp(root = CODE_ROOT) {
  const src = path.join(root, 'src')
  if (!existsSync(src)) return null
  const parts = []
  const walk = (dir) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(dir, e.name)
      if (e.isDirectory()) walk(file)
      else if (CODE.test(e.name)) {
        try {
          const s = statSync(file)
          parts.push(`${path.relative(root, file)}:${s.size}:${Math.round(s.mtimeMs)}`)
        } catch {}
      }
    }
  }
  walk(src)
  const bin = path.join(root, 'bin', 'agent-pipeline.mjs')
  if (existsSync(bin)) {
    const s = statSync(bin)
    parts.push(`bin:${s.size}:${Math.round(s.mtimeMs)}`)
  }
  return parts.join('|')
}

/** Whether the code under root is still the code stamped: 'same', 'changed' or 'gone'. */
export function codeState(stamp, root = CODE_ROOT) {
  const now = codeStamp(root)
  if (now === null) return 'gone'
  return now === stamp ? 'same' : 'changed'
}
