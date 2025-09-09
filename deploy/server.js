// Minimal Node HTTP wrapper for Render/Node runtimes
// Uses global WHATWG fetch/request/response available in Node 18+
import http from 'node:http'
import { Readable } from 'node:stream'
import proxy from '../src/edge-proxy.ts'

const server = http.createServer(async (req, res) => {
  try {
    const url = `http://${req.headers.host}${req.url}`
    const headers = new Headers()
    for (const [k, v] of Object.entries(req.headers)) {
      if (Array.isArray(v)) headers.set(k, v.join(', '))
      else if (v != null) headers.set(k, String(v))
    }
    let body
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      body = await new Promise((resolve, reject) => {
        const chunks = []
        req.on('data', (c) => chunks.push(c))
        req.on('end', () => resolve(Buffer.concat(chunks)))
        req.on('error', reject)
      })
    }
    const request = new Request(url, { method: req.method, headers, body })
    const resp = await (proxy).fetch(request)

    res.statusCode = resp.status
    resp.headers.forEach((value, key) => {
      res.setHeader(key, value)
    })
    if (!resp.body) return res.end()
    const reader = resp.body.getReader()
    const pump = async () => {
      const { done, value } = await reader.read()
      if (done) return res.end()
      res.write(Buffer.from(value))
      pump()
    }
    pump()
  } catch (e) {
    res.statusCode = 500
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ error: 'server_error', message: e?.message || String(e) }))
  }
})

const port = process.env.PORT || 3000
server.listen(port, () => console.log(`Server listening on ${port}`))
