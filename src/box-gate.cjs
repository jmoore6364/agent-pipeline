// The package gate: a proxy that only opens connections to the hosts in ALLOW, and
// only on port 443. It runs in a container of its own while a box installs packages
// (see src/box.mjs). Plain HTTP is refused, so nothing is fetched unencrypted.
const http = require('node:http')
const net = require('node:net')

const allow = new Set((process.env.ALLOW || '').split(',').filter(Boolean))
const refuse = (host) => console.log(`refused ${String(host).replace(/[^\w.:-]/g, '').slice(0, 200)}`)

const server = http.createServer((req, res) => {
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

server.listen(3128, () => console.log('ready'))
process.on('SIGTERM', () => process.exit(0))
