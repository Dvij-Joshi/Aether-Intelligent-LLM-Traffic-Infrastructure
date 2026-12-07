import { createServer } from 'node:http'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join, extname } from 'node:path'

const env = process.env
const url = env.PROVIDER_URL || 'http://127.0.0.1:4010/v1/chat/completions'
const secret = Buffer.from(env.AETHER_KEY || '')
if (!secret.length) throw Error('Set AETHER_KEY in .env')
if (!!env.SUPABASE_URL !== !!env.SUPABASE_SECRET_KEY) throw Error('Configure both Supabase settings')
const recent = []
let pending = 0
let dropped = 0

async function record(row) {
  recent.unshift(row)
  if (recent.length > 100) recent.pop()
  if (!env.SUPABASE_URL) return
  if (pending >= 32) { dropped++; return }
  pending++
  try {
    const key = env.SUPABASE_SECRET_KEY
    const headers = { apikey: key, 'content-type': 'application/json' }
    if (!key.startsWith('sb_secret_')) headers.authorization = 'Bearer ' + key
    const result = await fetch(env.SUPABASE_URL + '/rest/v1/aether_requests', {
      method: 'POST', headers, body: JSON.stringify(row), signal: AbortSignal.timeout(3000), redirect: 'error'
    })
    if (!result.ok) throw Error()
  } catch { dropped++ } finally { pending-- }
}

const app = createServer(async (req, res) => {
  const json = (status, value) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(JSON.stringify(value))
  }
  const error = (status, message) => json(status, { error: { message, type: 'gateway_error' } })
  if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host || '')) return error(403, 'Local access only')
  if (req.method === 'GET' && req.url === '/api/activity') {
    return json(200, { recent, dropped, persistence: env.SUPABASE_URL ? 'Supabase configured' : 'Session only' })
  }
  if (req.method === 'GET' && (req.url === '/' || /^\/assets\/[\w.-]+\.(js|css)$/.test(req.url))) {
    const name = req.url === '/' ? 'index.html' : req.url.slice(1)
    try {
      const data = await readFile(join(import.meta.dirname, 'dist', name))
      res.writeHead(200, { 'content-type': { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }[extname(name)] })
      return res.end(data)
    } catch { return error(404, 'Build the dashboard with npm run build') }
  }
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return error(404, 'Unknown route')
  const credential = Buffer.from((req.headers.authorization || '').replace(/^Bearer /, ''))
  if (!req.headers.authorization?.startsWith('Bearer ') || credential.length !== secret.length || !timingSafeEqual(credential, secret)) return error(401, 'Invalid gateway key')
  const id = randomUUID()
  res.setHeader('x-request-id', id)
  let body
  try {
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > 262144) return error(413, 'Request exceeds 256 KiB')
      chunks.push(chunk)
    }
    body = JSON.parse(Buffer.concat(chunks))
  } catch { return error(400, 'Invalid JSON') }
  if (typeof body?.model !== 'string' || !body.model.trim() || body.model.length > 200 || !Array.isArray(body.messages) || !body.messages.length) return error(400, 'Supply a model and messages')
  if (body.stream) return error(400, 'Streaming is unavailable in this release')
  const start = performance.now()
  let status = 502
  let tokens = null
  try {
    const headers = { 'content-type': 'application/json', 'x-request-id': id }
    if (env.PROVIDER_KEY) headers.authorization = 'Bearer ' + env.PROVIDER_KEY
    const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(15000) })
    if (!response.ok) {
      status = response.status === 429 ? 429 : 502
      return error(status, 'Provider rejected the request')
    }
    const data = await response.json()
    if (!Array.isArray(data?.choices) || !data.choices.length) throw Error()
    tokens = Number.isSafeInteger(data.usage?.total_tokens) ? data.usage.total_tokens : null
    status = 200
    json(status, data)
  } catch (err) {
    status = err.name === 'TimeoutError' ? 504 : 502
    error(status, status === 504 ? 'Provider timed out' : 'Provider unavailable or invalid response')
  } finally {
    void record({ id, created_at: new Date().toISOString(), model: body.model, status, latency_ms: Math.round(performance.now() - start), total_tokens: tokens })
  }
})
app.listen(Number(env.PORT || 4000), '127.0.0.1', () => console.log('Aether listening on http://127.0.0.1:' + app.address().port))
