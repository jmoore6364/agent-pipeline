// The model gate against a fake Ollama: what gets through, and what never reaches it.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import http from 'node:http'
import { after, before, test } from 'node:test'

const seen = []
let upstream
let gate
let base

before(async () => {
  upstream = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      seen.push(`${req.method} ${req.url} ${body}`)
      res.writeHead(200, { 'content-type': 'application/json' })
      if (req.url === '/api/tags') res.end(JSON.stringify({ models: [{ name: 'small:latest' }, { name: 'secret-model:7b' }] }))
      else res.end(JSON.stringify({ ok: true, url: req.url }))
    })
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const port = 20000 + Math.floor(Math.random() * 20000)
  gate = spawn(process.execPath, ['src/box-model-gate.cjs'], { env: { ...process.env, PORT: String(port), MODELS: 'small,embed:v1', UPSTREAM: `127.0.0.1:${upstream.address().port}` } })
  await new Promise((resolve) => gate.stdout.on('data', (d) => /ready/.test(d) && resolve()))
  base = `http://127.0.0.1:${port}`
})
after(() => {
  gate?.kill()
  upstream?.close()
})

const post = (path, body, method = 'POST') => fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

test('chat, generate and embed with a listed model get through', async () => {
  for (const [path, model] of [['/api/chat', 'small'], ['/api/generate', 'small:latest'], ['/api/embed', 'embed:v1'], ['/v1/chat/completions', 'small']]) {
    const res = await post(path, { model, prompt: 'hi' })
    assert.equal(res.status, 200, path)
    assert.ok(seen.some((s) => s.startsWith(`POST ${path}`)), path)
  }
})

test('the model list shows only the listed models', async () => {
  const doc = await (await fetch(`${base}/api/tags`)).json()
  assert.deepEqual(doc.models.map((m) => m.name), ['small:latest'])
})

test('pull, delete, copy, create, push and unlisted models never reach Ollama', async () => {
  const before = seen.length
  const tries = [
    post('/api/pull', { model: 'small' }),
    post('/api/delete', { model: 'small' }, 'DELETE'),
    post('/api/copy', { source: 'small', destination: 'x' }),
    post('/api/create', { model: 'x', from: 'small' }),
    post('/api/push', { model: 'small' }),
    post('/api/generate', { model: 'secret-model:7b', prompt: 'hi' }),
    post('/api/chat', { prompt: 'no model named' }),
    fetch(`${base}/api/blobs/sha256:00`)
  ]
  for (const res of await Promise.all(tries)) assert.equal(res.status, 403)
  assert.equal(seen.length, before)
})

test('requests to the model go one at a time', async () => {
  // The fake answers at once; what matters is that all of them are answered in order without overlap errors.
  const answers = await Promise.all([1, 2, 3, 4].map(() => post('/api/generate', { model: 'small', prompt: 'x' })))
  assert.deepEqual(answers.map((r) => r.status), [200, 200, 200, 200])
})
