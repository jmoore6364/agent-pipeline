// The package gate: a proxy that only opens connections to the hosts in ALLOW, and
// only on port 443. It runs in a container of its own while a box installs packages
// (see src/box.mjs). Plain HTTP is refused, so nothing is fetched unencrypted.
//
// Go modules come through it as well, at http://gate:3128/go/: proxy.golang.org hands its
// files out from Google Cloud Storage, a host that serves anyone's files, so the box may not
// reach it. The gate fetches them itself and follows a redirect only into GO_FILES, the Go
// proxy's own bucket. go checks every module against sum.golang.org, so nothing is trusted
// on the gate's word.
const http = require('node:http')
const net = require('node:net')
const { Readable } = require('node:stream')

const allow = new Set((process.env.ALLOW || '').split(',').filter(Boolean))
const GO = process.env.GO_UPSTREAM || ''
const GO_FILES = (process.env.GO_FILES || '').split(',').filter(Boolean)
const refuse = (host) => console.log(`refused ${String(host).replace(/[^\w.:-]/g, '').slice(0, 200)}`)

/** The Go proxy path asked for, or null: module paths, @v and file names only. */
function goPath(req) {
  if (!GO || req.method !== 'GET') return null
  // The path as sent (a URL parser would tidy a .. away first), with any proxy-style http://gate:3128 and query dropped.
  const path = String(req.url).replace(/^http:\/\/[^/]*/i, '').split('?')[0]
  const rest = path.startsWith('/go/') ? path.slice(4) : null
  return rest && /^[\w.~!@+/-]+$/.test(rest) && !rest.split('/').some((part) => part === '..' || part === '.') ? rest : null
}

async function goFetch(rest, res) {
  let answer = await fetch(`${GO}/${rest}`, { redirect: 'manual', signal: AbortSignal.timeout(120_000) })
  if (answer.status >= 300 && answer.status < 400) {
    const where = new URL(answer.headers.get('location') || '', `${GO}/`)
    if (!GO_FILES.some((prefix) => where.href.startsWith(prefix))) {
      refuse(where.host)
      return res.writeHead(403).end('The Go proxy pointed somewhere the package gate does not go.\n')
    }
    answer = await fetch(where, { redirect: 'error', signal: AbortSignal.timeout(300_000) })
  }
  res.writeHead(answer.status, { 'content-type': answer.headers.get('content-type') || 'application/octet-stream' })
  if (!answer.body) return res.end()
  Readable.fromWeb(answer.body).on('error', () => res.destroy()).pipe(res)
}

const server = http.createServer((req, res) => {
  const rest = goPath(req)
  if (rest) {
    return goFetch(rest, res).catch(() => {
      if (!res.headersSent) res.writeHead(502)
      res.end()
    })
  }
  refuse(req.headers.host)
  res.writeHead(403).end('Refused by the package gate.\n')
})

server.on('connect', (req, client, head) => {
  client.on('error', () => {})
  const [host, port] = req.url.toLowerCase().split(':')
  if (!allow.has(host) || port !== '443') {
    refuse(req.url)
    return client.end('HTTP/1.1 403 Forbidden\r\n\r\n')
  }
  const upstream = net.connect(443, host, () => {
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    upstream.write(head)
    upstream.pipe(client).pipe(upstream)
  })
  upstream.on('error', () => client.destroy())
  client.on('close', () => upstream.destroy())
})

server.listen(Number(process.env.PORT) || 3128, () => console.log('ready'))
process.on('SIGTERM', () => process.exit(0))
