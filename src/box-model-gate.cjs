// The model gate: the one way from a box to the Ollama on this computer.
//
// It answers on port 11434 like Ollama does, and passes on only what an app
// needs to use a model: chat, generate, embed, and listing models, for the
// models in MODELS. Downloading, deleting, copying or creating models, and any
// model not listed, is refused and logged. Requests go one at a time, so tests
// in two boxes do not fight over the graphics card. Runs in a container of its
// own (see src/box.mjs); UPSTREAM is Ollama as the container sees it.
const http = require('node:http')

const models = new Set((process.env.MODELS || '').split(',').filter(Boolean))
const [upHost, upPort] = (process.env.UPSTREAM || 'host.docker.internal:11434').split(':')
const LIMIT = 20 * 1024 * 1024

const USE = new Set(['/api/chat', '/api/generate', '/api/embed', '/api/embeddings', '/v1/chat/completions', '/v1/completions', '/v1/embeddings'])
const LOOK = new Set(['/api/tags', '/api/version', '/api/ps', '/v1/models', '/api/show'])

const clean = (text) => String(text).replace(/[^\w.:/@ -]/g, '').slice(0, 200)
const refuse = (res, what, why) => {
  console.log(`refused ${clean(what)}: ${why}`)
  res.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({ error: `Refused by the model gate: ${why}` }))
}
/** A listed name matches with or without the default :latest tag. */
const listed = (name) => {
  const n = String(name || '')
  return models.has(n) || models.has(`${n}:latest`) || (n.endsWith(':latest') && models.has(n.slice(0, -7)))
}

let line = Promise.resolve()
const oneAtATime = (job) => {
  const next = line.then(job, job)
  line = next.catch(() => {})
  return next
}

function forward(req, res, body) {
  return new Promise((done) => {
    const up = http.request({ host: upHost, port: Number(upPort), method: req.method, path: req.url, headers: { 'content-type': 'application/json', ...(body ? { 'content-length': body.length } : {}) } }, (answer) => {
      // Model lists show only what the repo may use.
      if (/^\/(api\/tags|v1\/models)$/.test(new URL(req.url, 'http://x').pathname)) {
        const parts = []
        answer.on('data', (c) => parts.push(c))
        answer.on('end', () => {
          try {
            const doc = JSON.parse(Buffer.concat(parts).toString('utf8'))
            if (doc.models) doc.models = doc.models.filter((m) => listed(m.name || m.model))
            if (doc.data) doc.data = doc.data.filter((m) => listed(m.id))
            res.writeHead(answer.statusCode, { 'content-type': 'application/json' }).end(JSON.stringify(doc))
          } catch {
            res.writeHead(502).end()
          }
          done()
        })
        return
      }
      res.writeHead(answer.statusCode, answer.headers)
      answer.pipe(res)
      answer.on('end', done)
      answer.on('error', done)
    })
    up.on('error', (error) => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' }).end(JSON.stringify({ error: `Ollama is not answering: ${error.message}` }))
      done()
    })
    up.end(body)
  })
}

http
  .createServer((req, res) => {
    const where = new URL(req.url, 'http://x').pathname
    const use = USE.has(where)
    if (!use && !LOOK.has(where)) return refuse(res, `${req.method} ${where}`, 'only chat, generate, embed and listing models are allowed')
    if (req.method === 'GET') return forward(req, res, null)
    if (req.method !== 'POST') return refuse(res, `${req.method} ${where}`, 'method not allowed')
    const parts = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > LIMIT) req.destroy()
      else parts.push(c)
    })
    req.on('end', () => {
      const body = Buffer.concat(parts)
      let model
      try {
        const doc = JSON.parse(body.toString('utf8') || '{}')
        model = doc.model || doc.name
      } catch {
        return refuse(res, where, 'the body is not JSON')
      }
      if (!listed(model)) return refuse(res, `${where} ${model}`, `model "${clean(model)}" is not in the repo's ollama.models`)
      // Asking for a model to be loaded is fine; asking to pull one is a different endpoint and refused above.
      return use ? oneAtATime(() => forward(req, res, body)) : forward(req, res, body)
    })
  })
  .listen(Number(process.env.PORT) || 11434, () => console.log('ready'))

process.on('SIGTERM', () => process.exit(0))
