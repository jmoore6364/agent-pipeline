import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import http from 'node:http'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const GATE = fileURLToPath(new URL('../src/box-gate.cjs', import.meta.url))
let upstream, gate, base, port
const logs = []

// A stand-in Go proxy: files go out by a redirect to its bucket, as proxy.golang.org does.
before(async () => {
  upstream = http.createServer((req, res) => {
    if (req.url === '/example.com/m/@v/list') return res.end('v1.0.0\n')
    if (req.url === '/example.com/m/@v/v1.0.0.zip') return res.writeHead(302, { location: `${base}/proxy-golang-org-prod/abc` }).end()
    if (req.url === '/proxy-golang-org-prod/abc') return res.end('zip bytes')
    if (req.url === '/example.com/evil/@v/v1.0.0.zip') return res.writeHead(302, { location: `${base}/someone-elses-bucket/x` }).end()
    res.writeHead(404).end('not found')
  })
  await new Promise((done) => upstream.listen(0, '127.0.0.1', done))
  base = `http://127.0.0.1:${upstream.address().port}`
  port = 20000 + Math.floor(Math.random() * 20000)
  gate = spawn(process.execPath, [GATE], { env: { ...process.env, PORT: String(port), ALLOW: '', GO_UPSTREAM: base, GO_FILES: `${base}/proxy-golang-org-prod/` } })
  await new Promise((done) => gate.stdout.on('data', (chunk) => {
    logs.push(...String(chunk).split('\n').filter(Boolean))
    if (logs.includes('ready')) done()
  }))
})

after(() => {
  gate?.kill()
  upstream?.close()
})

const raw = (path) => new Promise((done, fail) => http.get({ host: '127.0.0.1', port, path }, (r) => { r.resume(); done(r.statusCode) }).on('error', fail))
const get = (path) => fetch(`http://127.0.0.1:${port}${path}`).then(async (r) => ({ status: r.status, text: await r.text() }))

test('the gate fetches Go modules itself, following the proxy into its own bucket', async () => {
  assert.deepEqual(await get('/go/example.com/m/@v/list'), { status: 200, text: 'v1.0.0\n' })
  assert.deepEqual(await get('/go/example.com/m/@v/v1.0.0.zip'), { status: 200, text: 'zip bytes' })
  assert.equal((await get('/go/example.com/none/@v/list')).status, 404) // go reads a 404 as "no such module"
})

test('a redirect anywhere else, a strange path or a plain request is refused', async () => {
  assert.equal((await get('/go/example.com/evil/@v/v1.0.0.zip')).status, 403)
  assert.equal(await raw('/go/example.com/m/../../etc/passwd'), 403) // sent as it is, not tidied first
  assert.equal((await get('/go/example.com/m/@v/v1.0.0.zip?x=<y>')).status, 200) // the query is dropped, not passed on
  assert.equal((await get('/elsewhere')).status, 403)
  await new Promise((done) => setTimeout(done, 100))
  assert.ok(logs.some((line) => line.startsWith('refused 127.0.0.1')))
})
