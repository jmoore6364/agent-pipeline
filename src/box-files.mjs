// Files going into a box and coming back (see src/box.mjs): what is copied in, what
// may be written here again, and the tar format both travel in.

import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { run } from './core.mjs'

const sha = (data) => createHash('sha256').update(data).digest('hex')
// latin1 keeps every byte as it is, whatever the file's encoding.
const toLf = (data) => Buffer.from(data.toString('latin1').replace(/\r\n/g, '\n'), 'latin1')
const toCrlf = (data) => Buffer.from(data.toString('latin1').replace(/\r?\n/g, '\r\n'), 'latin1')

// ---------------------------------------------------------------- tar

function tarEntry(name, type, data, mode, link = '') {
  const bytes = Buffer.from(name)
  // A name that does not fit goes ahead in an entry of its own, GNU tar's way.
  const before = bytes.length > 100 ? tarEntry('././@LongLink', 'L', Buffer.concat([bytes, Buffer.alloc(1)]), 0o644) : []
  const header = Buffer.alloc(512)
  const octal = (n, at, length) => header.write(`${n.toString(8).padStart(length - 1, '0')}\0`, at, 'latin1')
  bytes.copy(header, 0, 0, 100)
  octal(mode, 100, 8)
  octal(1000, 108, 8)
  octal(1000, 116, 8)
  octal(data.length, 124, 12)
  octal(Math.floor(Date.now() / 1000), 136, 12)
  header.write('        ', 148, 'latin1') // the checksum counts itself as spaces
  header.write(type, 156, 'latin1')
  Buffer.from(link).copy(header, 157, 0, 100)
  header.write('ustar  \0', 257, 'latin1')
  octal(header.reduce((sum, byte) => sum + byte, 0), 148, 7)
  return [...before, header, data, Buffer.alloc((512 - (data.length % 512)) % 512)]
}

/** A tar of files: { path, data, exec }, or { path, link } for a symbolic link. */
export function packTar(files) {
  const blocks = files.flatMap((file) =>
    file.link !== undefined ? tarEntry(file.path, '2', Buffer.alloc(0), 0o777, file.link) : tarEntry(file.path, '0', file.data, file.exec ? 0o755 : 0o644)
  )
  return Buffer.concat([...blocks, Buffer.alloc(1024)])
}

/** The regular files of a tar, as { path, data }. Links, devices and the rest are left out on purpose. */
export function unpackTar(buffer) {
  const files = []
  let longName = ''
  for (let at = 0; at + 512 <= buffer.length; ) {
    const header = buffer.subarray(at, at + 512)
    at += 512
    if (header.every((byte) => byte === 0)) continue // the end, or the join between two tars
    const text = (from, to) => header.subarray(from, to).toString('utf8').split('\0')[0]
    const size = parseInt(text(124, 136).trim() || '0', 8)
    if (!(size >= 0) || at + size > buffer.length) throw new Error('The box sent back a damaged archive.')
    const data = buffer.subarray(at, at + size)
    at += Math.ceil(size / 512) * 512
    const type = text(156, 157)
    if (type === 'L') {
      longName = data.toString('utf8').split('\0')[0]
      continue
    }
    if (type === '0' || type === '') files.push({ path: longName || text(0, 100), data })
    longName = ''
  }
  return files
}

// ---------------------------------------------------------------- in

function gitList(worktree, args) {
  const result = run('git', args, { cwd: worktree })
  if (!result.ok) throw new Error(`git ${args[0]} failed in ${worktree}: ${result.out.trim().split('\n')[0]}`)
  return result.stdout.split('\0').filter(Boolean)
}

/**
 * What goes into the box: every file git tracks or would track, as git stores it.
 * A Windows checkout has CRLF line ends and no executable bits, which break shell
 * scripts on Linux, so both come from git's index. Ignored files never go in, the
 * env file among them. Returns Map(path → { data, exec, crlf, hash } or { link }).
 */
export function readSource(worktree) {
  const name = (line) => line.slice(line.indexOf('\t') + 1)
  const modes = new Map(gitList(worktree, ['ls-files', '-s', '-z']).map((line) => [name(line), line.slice(0, 6)]))
  const autocrlf = /^(true|input)$/.test(run('git', ['config', 'core.autocrlf'], { cwd: worktree }).stdout.trim())
  const files = new Map()
  for (const line of gitList(worktree, ['ls-files', '--eol', '-z', '-c', '-o', '--exclude-standard'])) {
    const file = name(line)
    const full = path.join(worktree, file)
    if (!lstatSync(full, { throwIfNoEntry: false })?.isFile()) continue // deleted, a submodule, or a link made here
    const data = readFileSync(full)
    if (modes.get(file) === '120000') {
      files.set(file, { link: data.toString('utf8') }) // how git on Windows checks out a link
      continue
    }
    const [index, work] = line.split(/\s+/)
    const crlf = work === 'w/crlf' && (index === 'i/lf' || (index === 'i/' && autocrlf))
    const stored = crlf ? toLf(data) : data
    files.set(file, { data: stored, exec: modes.get(file) === '100755', crlf, hash: sha(stored) })
  }
  return files
}

/** Which of these paths git ignores. */
export function ignored(worktree, files) {
  if (!files.length) return new Set()
  const result = run('git', ['check-ignore', '-z', '--stdin'], { cwd: worktree, input: `${files.join('\0')}\0` })
  return new Set(result.stdout.split('\0').filter(Boolean))
}

// ---------------------------------------------------------------- out

const GUARDED_DIRS = new Set(['.git', '.claude', '.husky', '.githooks', '.vscode', '.idea'])
const GUARDED_FILES = new Set(['.mcp.json', '.gitmodules', '.gitattributes', 'agent-pipeline.config.mjs'])

/**
 * Whether a file from a box may be written here. Refuses anything outside the
 * worktree, files this computer acts on, and the other spellings Windows accepts
 * for them: any case, a dot or space at the end, `GIT~1`, `name:stream`.
 */
export function mayReturn(file) {
  if (!file || file.length > 400 || file.startsWith('/') || /[\\:*?"<>|\u0000-\u001f]/.test(file)) return false
  const parts = file.toLowerCase().split('/')
  return parts.every((part, i) => {
    if (!part || /[. ]$/.test(part) || /~\d/.test(part)) return false
    if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/.test(part)) return false
    return !GUARDED_DIRS.has(part) && !(i === parts.length - 1 && GUARDED_FILES.has(part))
  })
}

/** Whether this path, or a folder on the way to it, is a link: the file would land somewhere else. */
function leads(root, file) {
  let parent = path.dirname(path.join(root, file))
  while (!existsSync(parent)) parent = path.dirname(parent)
  const real = realpathSync(parent)
  const inside = real === root || real.startsWith(root + path.sep)
  return !inside || Boolean(lstatSync(path.join(root, file), { throwIfNoEntry: false })?.isSymbolicLink())
}

/**
 * Writes files from a box into the worktree. `wanted` are the paths that were asked
 * for; what came back is checked again, since the box could answer anything.
 * `source` is what went in: a file edited here since then keeps the newer edit.
 */
export function writeBack(worktree, source, wanted, files) {
  const root = realpathSync(worktree)
  const changed = []
  const refused = []
  for (const { path: raw, data } of files) {
    const file = raw.replace(/^\.\//, '')
    if (!wanted.has(file) || !mayReturn(file) || leads(root, file)) {
      refused.push(file)
      continue
    }
    const target = path.join(root, file)
    const before = source.get(file)
    const now = existsSync(target) ? readFileSync(target) : null
    if ((now ? sha(before?.crlf ? toLf(now) : now) : undefined) !== before?.hash) {
      refused.push(file)
      continue
    }
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, before?.crlf ? toCrlf(data) : data)
    changed.push(file)
  }
  return { changed, refused }
}
