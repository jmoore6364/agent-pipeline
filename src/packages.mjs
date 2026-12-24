// The package rules: what an agent in a box gets when it asks for a package
// it does not have (`box add npm:left-pad`).
//
//   1. It must exist. Agents sometimes invent package names, and attackers
//      register the names they invent.
//   2. The version must be at least a week old (box.packageAgeDays), so a
//      hijacked release has had time to be noticed and pulled.
//   3. It must have no known vulnerabilities in OSV (osv.dev).
//
// Then it is installed in the box with the registries open and install scripts
// off. A writing agent's install changes the manifest and lockfile, so the risk
// policy holds its pull request for you. A reading agent's is only for its run.
// The lookups run here, outside the box, and send only the package's name.

const DAY = 24 * 3600_000
const ECOSYSTEM = { npm: 'npm', pip: 'PyPI', go: 'Go' }
const NAME = {
  npm: /^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i,
  pip: /^[a-z0-9][\w.-]*$/i,
  go: /^[a-z0-9][\w.~-]*(\.[\w.~-]+)+(\/[\w.~-]+)+$/i
}

/** `npm:left-pad`, `pip:requests@2.32.3`, `go:github.com/google/uuid@v1.6.0`. Returns { kind, name, version }. */
export function parseRequest(text) {
  const match = String(text).trim().match(/^(npm|pip|go):(.+?)(?:@([^@/]+))?$/)
  if (!match || !NAME[match[1]].test(match[2]) || (match[3] && !/^v?\d[\w.+-]*$/.test(match[3]))) {
    throw new Error(`"${text}" is not a package request. Write it like npm:left-pad, pip:requests@2.32.3 or go:github.com/google/uuid.`)
  }
  return { kind: match[1], name: match[2], version: match[3] || '' }
}

async function getJson(url, fetcher) {
  const res = await fetcher(url, { signal: AbortSignal.timeout(20_000), headers: { accept: 'application/json' } })
  if (res.status === 404 || res.status === 410) return null
  if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}`)
  return res.json()
}

async function getText(url, fetcher) {
  const res = await fetcher(url, { signal: AbortSignal.timeout(20_000) })
  if (res.status === 404 || res.status === 410) return null
  if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}`)
  return res.text()
}

/** Every published version with when it was published: [{ version, at }], or null when the package does not exist. */
async function versionsOf({ kind, name, version: asked }, fetcher) {
  if (kind === 'npm') {
    const doc = await getJson(`https://registry.npmjs.org/${name.replace('/', '%2F')}`, fetcher)
    if (!doc?.versions) return null
    return Object.keys(doc.versions).map((version) => ({ version, at: Date.parse(doc.time?.[version]) || 0, deprecated: Boolean(doc.versions[version].deprecated) }))
  }
  if (kind === 'pip') {
    const doc = await getJson(`https://pypi.org/pypi/${encodeURIComponent(name)}/json`, fetcher)
    if (!doc?.releases) return null
    return Object.entries(doc.releases)
      .filter(([, files]) => files.length)
      .map(([version, files]) => ({ version, at: Math.min(...files.map((f) => Date.parse(f.upload_time_iso_8601 || f.upload_time) || Infinity)), deprecated: files.every((f) => f.yanked) }))
  }
  // Go: the module proxy lists versions (in no set order), and says when each was published.
  const escaped = name.replace(/[A-Z]/g, (c) => `!${c.toLowerCase()}`)
  const base = `https://proxy.golang.org/${escaped}/@v/`
  const list = await getText(`${base}list`, fetcher)
  if (list === null) return null
  const versions = list.split('\n').map((v) => v.trim()).filter(Boolean)
  const infoOf = async (version) => {
    const info = await getJson(`${base}${version}.info`, fetcher)
    return info && { version: info.Version || version, at: Date.parse(info.Time) || 0, deprecated: false }
  }
  if (asked) {
    // Asked for one: look it up, however long the list.
    const wanted = asked.startsWith('v') ? asked : `v${asked}`
    const found = versions.includes(wanted) ? await infoOf(wanted) : null
    return found ? [found] : versions.map((version) => ({ version, at: 0, deprecated: false }))
  }
  // The newest the proxy stands behind: @latest leaves out retracted versions.
  const latest = (await getJson(`https://proxy.golang.org/${escaped}/@latest`, fetcher))?.Version
  const plain = (v) => !v.endsWith('+incompatible')
  const usable = versions
    .filter((v) => !latest || newer(v, latest) <= 0) // above @latest: retracted
    .filter((v) => (latest && !plain(latest)) || plain(v) || !versions.some(plain)) // old +incompatible tags of a module that moved on
    .sort((a, b) => newer(b, a))
  const out = []
  for (const version of usable.slice(0, 30)) {
    const info = await infoOf(version)
    if (info) out.push(info)
  }
  return out
}

const isPre = (v) => /-|alpha|beta|rc|dev|a\d|b\d/i.test(v.replace(/^v/, '').replace(/\+.*$/, ''))

/** Compares versions like 1.10.0 and 1.9.2, well enough to find the newest. */
function newer(a, b) {
  const parts = (v) => v.replace(/^v/, '').split(/[.+-]/).map((p) => (/^\d+$/.test(p) ? Number(p) : p))
  const [x, y] = [parts(a), parts(b)]
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if (x[i] === y[i]) continue
    if (x[i] === undefined) return -1
    if (y[i] === undefined) return 1
    if (typeof x[i] === 'number' && typeof y[i] === 'number') return x[i] - y[i]
    return String(x[i]).localeCompare(String(y[i]))
  }
  return 0
}

/** For a Go module with a `go` line newer than the box's Go: that version, else ''. */
async function goNeeded({ kind, name }, version, goVersion, fetcher) {
  if (kind !== 'go' || !goVersion) return ''
  const escaped = name.replace(/[A-Z]/g, (c) => `!${c.toLowerCase()}`)
  const mod = await getText(`https://proxy.golang.org/${escaped}/@v/${version}.mod`, fetcher).catch(() => null)
  const needs = mod?.match(/^go\s+(\d+\.\d+(?:\.\d+)?)/m)?.[1]
  return needs && newer(needs, goVersion) > 0 && !needs.startsWith(`${goVersion}.`) ? needs : ''
}

async function knownFlaws({ kind, name }, version, fetcher) {
  const res = await fetcher('https://api.osv.dev/v1/query', {
    method: 'POST',
    signal: AbortSignal.timeout(20_000),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ version: kind === 'go' && !version.startsWith('v') ? `v${version}` : version, package: { name, ecosystem: ECOSYSTEM[kind] } })
  })
  if (!res.ok) throw new Error(`osv.dev answered ${res.status}`)
  const doc = await res.json()
  return (doc.vulns || []).map((v) => v.id)
}

/**
 * Applies the rules. Returns { ok: true, version, why } with the version to install,
 * or { ok: false, why } saying what stopped it. `now` and `fetcher` are for tests.
 */
export async function checkPackage(request, { minDays = 7, now = Date.now(), fetcher = fetch, goVersion = '' } = {}) {
  const { kind, name, version: wanted } = request
  let versions
  try {
    versions = await versionsOf(request, fetcher)
  } catch (error) {
    return { ok: false, why: `Could not look ${name} up: ${error.message}. Nothing was installed.` }
  }
  if (!versions || !versions.length) {
    return { ok: false, why: `There is no ${kind} package called ${name}. Check the name: agents sometimes invent package names, and attackers register them.` }
  }
  const old = (v) => now - v.at >= minDays * DAY
  let pick
  if (wanted) {
    pick = versions.find((v) => v.version === wanted || v.version === `v${wanted}` || `v${v.version}` === wanted)
    if (!pick) return { ok: false, why: `${name} has no version ${wanted}.` }
    if (!old(pick)) return { ok: false, why: `${name}@${pick.version} was published ${Math.max(0, Math.floor((now - pick.at) / DAY))} day(s) ago; the rules need ${minDays}. Ask for an older version.` }
    const needs = await goNeeded(request, pick.version, goVersion, fetcher)
    if (needs) return { ok: false, why: `${name}@${pick.version} needs Go ${needs}; the box has Go ${goVersion}. Ask for an older version.` }
  } else {
    const candidates = versions.filter((v) => old(v) && !v.deprecated && !isPre(v.version)).sort((a, b) => newer(b.version, a.version))
    pick = candidates[0]
    // Go: the newest that builds with the box's Go, not one `go get` would refuse.
    let tooNew = 0
    while (pick && tooNew < 10 && (await goNeeded(request, pick.version, goVersion, fetcher))) pick = candidates[++tooNew]
    if (!pick && tooNew) return { ok: false, why: `The newest versions of ${name} need a newer Go than the box's Go ${goVersion}. Ask for an older version, or raise the Go in box.image.` }
    if (!pick) {
      const stable = versions.filter((v) => old(v) && !isPre(v.version))
      return { ok: false, why: stable.length && stable.every((v) => v.deprecated) ? `Every version of ${name} is deprecated or yanked. Find what replaced it.` : `${name} has no stable version older than ${minDays} days.` }
    }
  }
  let flaws
  try {
    flaws = await knownFlaws(request, pick.version, fetcher)
  } catch (error) {
    return { ok: false, why: `Could not check ${name}@${pick.version} for known vulnerabilities: ${error.message}. Nothing was installed.` }
  }
  if (flaws.length) return { ok: false, why: `${name}@${pick.version} has known vulnerabilities: ${flaws.slice(0, 5).join(', ')}${flaws.length > 5 ? '…' : ''}. Ask for a fixed version.` }
  const days = Math.floor((now - pick.at) / DAY)
  return { ok: true, version: pick.version, why: `${name}@${pick.version} exists, is ${days} days old and has no known vulnerabilities.` }
}

/** The command that installs it in the box. `forRun`: only for this run, outside the project. */
export function installCommand({ kind, name }, version, { forRun = false } = {}) {
  if (kind === 'npm') return forRun ? ['npm', 'install', '--no-save', '--ignore-scripts', `${name}@${version}`] : ['npm', 'install', '--ignore-scripts', '--save-exact', `${name}@${version}`]
  if (kind === 'pip') return ['pip', 'install', '--user', '--no-cache-dir', `${name}==${version}`]
  return forRun ? ['go', 'mod', 'download', `${name}@${version}`] : ['go', 'get', `${name}@${version}`]
}
