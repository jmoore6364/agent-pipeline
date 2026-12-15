// Sorts a finished change by risk, from its diff alone.
//
//   low     only docs, comments, or new tests: may merge by itself (autoMerge: 'low')
//   normal  an ordinary code change: waits for your review, as before
//   held    touches something protected: needs your yes in Approvals, with the reason
//
// One protected file is enough to hold the whole change. The rules only look at
// paths and changed lines; they are a sieve for what deserves a closer look, not
// a judgement of the code.

import { globRegex } from './skills.mjs'

/** Paths that hold a change wherever they are. A repo's `risk.protect` adds to them. */
export const PROTECTED = [
  '**/*auth*/**', '**/*auth*.*', '**/*login*', '**/*password*', '**/*session*', '**/*permission*',
  '**/*payment*', '**/*billing*', '**/*checkout*', '**/*stripe*', '**/*invoice*',
  '**/migrations/**', '**/migrate/**', '**/*.sql', '**/.env*', '**/*secret*', '**/*crypto*'
]

/** Build scripts, CI, dependencies and the pipeline's own files. */
const BUILD = [
  [/^\.github\//i, 'GitHub workflows or settings changed'],
  [/(^|\/)(\.gitlab-ci\.yml|jenkinsfile|azure-pipelines\.yml|\.circleci\/)/i, 'CI changed'],
  [/(^|\/)(dockerfile[^/]*|docker-compose[^/]*\.ya?ml|compose\.ya?ml|makefile|[^/]+\.mk)$/i, 'A build file changed'],
  [/(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|go\.sum|cargo\.lock|poetry\.lock|pipfile\.lock|uv\.lock|composer\.lock|gemfile\.lock)$/i, 'The lockfile changed'],
  [/(^|\/)(package\.json|go\.mod|cargo\.toml|pyproject\.toml|setup\.py|setup\.cfg|pipfile|requirements[^/]*\.txt|gemfile|composer\.json)$/i, 'Dependencies or scripts changed'],
  [/(^|\/)(\.npmrc|\.yarnrc[^/]*|\.pypirc|pip\.conf)$/i, 'Package manager settings changed'],
  [/(^|\/)(agent-pipeline\.config\.mjs|claude\.md|\.claude\/|\.mcp\.json|\.gitattributes|\.gitmodules|\.husky\/|\.githooks\/)/i, "The pipeline's or the agents' own settings changed"]
]

const DOC = /(^|\/)(docs?\/.*|[^/]+\.(md|mdx|markdown|txt|rst|adoc)|license[^/]*|changelog[^/]*|authors[^/]*)$/i
const TEST = /(^|\/)(__tests__|tests?|spec|specs|e2e|testdata)\/|[._-](test|spec)s?\.[a-z0-9]+$|_test\.go$|(^|\/)test_[^/]+\.py$|[^/]+_test\.py$/i

/** A line that starts or holds a test, in the usual frameworks. */
const TEST_DEF = /^\s*(?:(?:it|test|describe)(?:\.each\s*\(.*?\))?\s*\(|func\s+Test\w*\s*\(|def\s+test_\w*\s*\(|async\s+def\s+test_|#\[(?:tokio::)?test\]|@Test\b|@pytest\.mark\.parametrize)/
/** A line that switches a test off, or makes the rest not run. */
const TEST_OFF = /\b(?:it|test|describe)\.(?:skip|todo|only)\s*\(|\bx(?:it|test|describe)\s*\(|\bf(?:it|describe)\s*\(|\bt\.Skip(?:Now|f)?\s*\(|@pytest\.mark\.(?:skip|xfail)|@unittest\.skip|#\[ignore\]|@Disabled\b|@Ignore\b|\bpending\s*\(/
const HASH_COMMENTS = /\.(py|sh|bash|zsh|rb|ya?ml|toml|r|pl|ps1|conf|ini|cfg)$/i

const isComment = (line, file) => {
  const t = line.trim()
  if (!t) return true
  if (/^(\/\/|\/\*|\*|\*\/|<!--|-->|--\s)/.test(t)) return true
  return HASH_COMMENTS.test(file) && t.startsWith('#') && !t.startsWith('#!')
}

/**
 * The files of a unified diff (`git diff` output), with their added and removed lines.
 * Returns [{ path, from, status: 'added'|'deleted'|'renamed'|'modified', binary, added: [], removed: [] }].
 */
export function parseDiff(text) {
  const files = []
  let file = null
  for (const line of String(text).split('\n')) {
    const head = line.match(/^diff --git a\/(.+?) b\/(.+)$/)
    if (head) {
      file = { path: head[2], from: head[1], status: head[1] === head[2] ? 'modified' : 'renamed', binary: false, added: [], removed: [] }
      files.push(file)
      continue
    }
    if (!file) continue
    if (/^new file mode/.test(line)) file.status = 'added'
    else if (/^deleted file mode/.test(line)) file.status = 'deleted'
    else if (/^Binary files /.test(line)) file.binary = true
    else if (/^(\+\+\+|---) /.test(line)) continue
    else if (line.startsWith('+')) file.added.push(line.slice(1))
    else if (line.startsWith('-')) file.removed.push(line.slice(1))
  }
  return files
}

const count = (lines, re) => lines.filter((l) => re.test(l)).length

/**
 * Sorts a change. `diff` is `git diff base...branch` output; `protect` adds globs to PROTECTED.
 * Returns { level, reasons: [{ file, why }], files: n, kinds: { docs, tests, code, build } }.
 */
export function sortChange(diff, { protect = [], defaults = true } = {}) {
  const files = parseDiff(diff)
  const guarded = [...(defaults ? PROTECTED : []), ...protect].map(globRegex)
  const reasons = []
  const hold = (file, why) => reasons.push({ file, why })
  const kinds = { docs: 0, tests: 0, comments: 0, code: 0, build: 0 }

  for (const f of files) {
    const paths = [...new Set([f.path, f.from])]
    const build = BUILD.find(([re]) => paths.some((p) => re.test(p)))
    const test = TEST.test(f.path)
    if (build) {
      kinds.build++
      hold(f.path, build[1])
      continue
    }
    if (test) {
      kinds.tests++
      const gone = count(f.removed, TEST_DEF) - count(f.added, TEST_DEF)
      if (f.status === 'deleted') hold(f.path, 'A test file was deleted')
      else if (gone > 0) hold(f.path, `${gone === 1 ? 'One existing test was' : `${gone} existing tests were`} removed`)
      else if (f.added.some((l) => TEST_OFF.test(l))) hold(f.path, 'A test was switched off, or limited with .only')
      continue
    }
    if (DOC.test(f.path) && f.status !== 'deleted') {
      kinds.docs++
      continue
    }
    if (paths.some((p) => guarded.some((re) => re.test(p)))) {
      kinds.code++
      hold(f.path, 'It changes a protected file')
      continue
    }
    if (!f.binary && f.status !== 'deleted' && [...f.added, ...f.removed].every((l) => isComment(l, f.path))) kinds.comments++
    else kinds.code++
  }
  const level = reasons.length ? 'held' : kinds.code || kinds.build ? 'normal' : files.length ? 'low' : 'normal'
  return { level, reasons, files: files.length, kinds }
}

/** The change's risk, in a few words for a pull request or a log line. */
export function riskLine(risk) {
  if (risk.level === 'held') return `Held for approval: ${[...new Set(risk.reasons.map((r) => r.why.toLowerCase()))].join('; ')}.`
  if (risk.level === 'low') return 'Low risk: only docs, comments or new tests.'
  return 'An ordinary code change: it waits for your review.'
}

/** Whether `autoMerge` lets this change merge without a person. */
export function mayAutoMerge(autoMerge, level) {
  if (level === 'held') return false
  if (autoMerge === 'low') return level === 'low'
  return autoMerge === true
}
