import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkPackage, installCommand, parseRequest } from '../src/packages.mjs'

const NOW = Date.parse('2026-12-14T00:00:00Z')
const ago = (days) => new Date(NOW - days * 86400_000).toISOString()

/** A fake registry and OSV: `packages` maps a URL ending to its JSON, `vulns` a name@version to ids. */
function fake(packages, vulns = {}) {
  const calls = []
  const fetcher = async (url, opts = {}) => {
    calls.push(url)
    if (url === 'https://api.osv.dev/v1/query') {
      const q = JSON.parse(opts.body)
      const ids = vulns[`${q.package.name}@${q.version}`] || []
      return { ok: true, status: 200, json: async () => ({ vulns: ids.map((id) => ({ id })) }) }
    }
    const key = Object.keys(packages).find((k) => url.endsWith(k))
    if (!key) return { ok: false, status: 404 }
    const body = packages[key]
    return { ok: true, status: 200, json: async () => body, text: async () => body }
  }
  return { fetcher, calls }
}

const npmDoc = (versions) => ({
  versions: Object.fromEntries(Object.keys(versions).map((v) => [v, {}])),
  time: versions
})

test('parses requests and refuses anything else', () => {
  assert.deepEqual(parseRequest('npm:@scope/pkg@1.2.3'), { kind: 'npm', name: '@scope/pkg', version: '1.2.3' })
  assert.deepEqual(parseRequest('go:github.com/google/uuid'), { kind: 'go', name: 'github.com/google/uuid', version: '' })
  for (const bad of ['left-pad', 'npm:../x', 'pip:x; rm -rf /', 'cargo:serde', 'npm:x@latest']) assert.throws(() => parseRequest(bad))
})

test('an invented package is refused', async () => {
  const { fetcher } = fake({})
  const r = await checkPackage(parseRequest('npm:totally-made-up-pkg'), { now: NOW, fetcher })
  assert.equal(r.ok, false)
  assert.match(r.why, /no npm package called totally-made-up-pkg/)
})

test('picks the newest stable version at least a week old', async () => {
  const { fetcher } = fake({ '/left-pad': npmDoc({ '1.2.0': ago(400), '1.3.0': ago(30), '1.4.0': ago(2), '2.0.0-beta.1': ago(20) }) })
  const r = await checkPackage(parseRequest('npm:left-pad'), { now: NOW, fetcher })
  assert.deepEqual([r.ok, r.version], [true, '1.3.0'])
})

test('a version asked for by name must be old enough', async () => {
  const { fetcher } = fake({ '/left-pad': npmDoc({ '1.3.0': ago(30), '1.4.0': ago(2) }) })
  const r = await checkPackage(parseRequest('npm:left-pad@1.4.0'), { now: NOW, fetcher })
  assert.equal(r.ok, false)
  assert.match(r.why, /2 day\(s\) ago; the rules need 7/)
})

test('a version with known vulnerabilities is refused', async () => {
  const { fetcher } = fake({ '/left-pad': npmDoc({ '1.3.0': ago(30) }) }, { 'left-pad@1.3.0': ['GHSA-xxxx'] })
  const r = await checkPackage(parseRequest('npm:left-pad'), { now: NOW, fetcher })
  assert.equal(r.ok, false)
  assert.match(r.why, /GHSA-xxxx/)
})

test('PyPI and the Go proxy are read too', async () => {
  const py = fake({ '/pypi/requests/json': { releases: { '2.32.3': [{ upload_time_iso_8601: ago(100) }], '2.33.0': [{ upload_time_iso_8601: ago(1) }] } } })
  assert.equal((await checkPackage(parseRequest('pip:requests'), { now: NOW, fetcher: py.fetcher })).version, '2.32.3')
  const go = fake({ '/@v/list': 'v1.5.0\nv1.6.0\n', '/@v/v1.5.0.info': { Time: ago(300) }, '/@v/v1.6.0.info': { Time: ago(90) } })
  assert.equal((await checkPackage(parseRequest('go:github.com/google/uuid'), { now: NOW, fetcher: go.fetcher })).version, 'v1.6.0')
})

test('install commands never run install scripts, and a reading agent installs only for its run', () => {
  assert.deepEqual(installCommand({ kind: 'npm', name: 'x' }, '1.0.0'), ['npm', 'install', '--ignore-scripts', '--save-exact', 'x@1.0.0'])
  assert.deepEqual(installCommand({ kind: 'npm', name: 'x' }, '1.0.0', { forRun: true }), ['npm', 'install', '--no-save', '--ignore-scripts', 'x@1.0.0'])
  assert.deepEqual(installCommand({ kind: 'go', name: 'a.b/c' }, 'v1.0.0'), ['go', 'get', 'a.b/c@v1.0.0'])
})

test('a package whose every version is deprecated says so', async () => {
  const { fetcher } = fake({ '/old-pkg': { versions: { '1.0.0': { deprecated: 'use x' } }, time: { '1.0.0': ago(900) } } })
  const r = await checkPackage(parseRequest('npm:old-pkg'), { now: NOW, fetcher })
  assert.match(r.why, /Every version of old-pkg is deprecated/)
})
