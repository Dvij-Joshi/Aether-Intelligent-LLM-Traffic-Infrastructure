import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join, extname } from 'node:path'
import {
  authenticate,
  cacheSeconds,
  deadlineMs,
  env,
  fail,
  fingerprint,
  providers,
  route,
} from './config.js'
import {
  circuit,
  claim,
  finish,
  optional,
  prefix,
  rateWait,
  redis,
} from './state.js'
import {
  recent,
  droppedWrites,
  record,
  semanticProbe,
  cacheSemantic,
} from './database.js'
import { dispatch } from './routing.js'

function json(res, status, value) {
  res
    .writeHead(status, {
      'content-type': 'application/json',
      'cache-control': 'no-store',
    })
    .end(JSON.stringify(value))
}
function send(res, result) {
  if (res.headersSent) return res.end()
  if (result.sse)
    return res
      .writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-store',
      })
      .end(result.sse)
  json(res, 200, result.data)
}
async function parse(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 262144) throw fail(413, 'Request exceeds 256 KiB')
    chunks.push(chunk)
  }
  let body
  try {
    body = JSON.parse(Buffer.concat(chunks))
  } catch {
    throw fail(400, 'Invalid JSON')
  }
  if (
    typeof body?.model !== 'string' ||
    !body.model.trim() ||
    body.model.length > 200 ||
    !Array.isArray(body.messages) ||
    !body.messages.length ||
    body.messages.some((m) => !m || typeof m.role !== 'string')
  )
    throw fail(400, 'Supply a model and messages')
  if (body.stream != null && typeof body.stream !== 'boolean')
    throw fail(400, 'Invalid stream option')
  for (const key of ['max_tokens', 'max_completion_tokens', 'n']) {
    if (
      body[key] != null &&
      (!Number.isSafeInteger(body[key]) ||
        body[key] < 1 ||
        body[key] > (key === 'n' ? 128 : 1000000))
    )
      throw fail(400, 'Invalid ' + key)
  }
  if (body.max_tokens != null && body.max_completion_tokens != null)
    throw fail(400, 'Supply one output limit')
  return body
}

async function handle(req, res) {
  if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host || ''))
    throw fail(403, 'Local access only')
  if (req.method === 'GET' && req.url === '/api/activity') {
    const health = await Promise.all(
      providers.map(async (p) => ({
        name: p.name,
        state: await circuit(p, 'inspect'),
      })),
    )
    return json(res, 200, {
      recent,
      providers: health,
      redis: redis.status,
      dropped: droppedWrites(),
      persistence: env.SUPABASE_URL ? 'Supabase configured' : 'Session only',
    })
  }
  if (
    req.method === 'GET' &&
    (req.url === '/' || /^\/assets\/[\w.-]+\.(js|css)$/.test(req.url))
  ) {
    const name = req.url === '/' ? 'index.html' : req.url.slice(1)
    const data = await readFile(join(import.meta.dirname, 'dist', name)).catch(
      () => {
        throw fail(404, 'Build the dashboard with npm run build')
      },
    )
    return res
      .writeHead(200, {
        'content-type': {
          '.html': 'text/html',
          '.js': 'text/javascript',
          '.css': 'text/css',
        }[extname(name)],
      })
      .end(data)
  }
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions')
    throw fail(404, 'Unknown route')
  const c = authenticate(req.headers.authorization)
  if (!c) throw fail(401, 'Invalid gateway key')
  const incoming = req.headers['x-request-id']
  const id =
    typeof incoming === 'string' &&
    /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(incoming)
      ? incoming
      : randomUUID()
  res.setHeader('x-request-id', id)
  const start = performance.now()
  const body = await parse(req)
  if (c.budget !== null) {
    const allowed = new Set([
      'model',
      'messages',
      'stream',
      'stream_options',
      'max_tokens',
      'max_completion_tokens',
      'n',
      'temperature',
      'top_p',
      'stop',
      'seed',
      'presence_penalty',
      'frequency_penalty',
      'user',
    ])
    if (
      Object.keys(body).some((k) => !allowed.has(k)) ||
      (body.n ?? 1) !== 1 ||
      body.messages.some(
        (m) =>
          typeof m.content !== 'string' ||
          !['user', 'system', 'developer', 'assistant'].includes(m.role),
      )
    )
      throw fail(400, 'Budgeted routes accept single-choice text completions')
  }
  const cancel = new AbortController()
  res.on('close', () => {
    if (!res.writableEnded) cancel.abort()
  })
  const timeout = AbortSignal.timeout(deadlineMs)
  const signal = AbortSignal.any([cancel.signal, timeout])
  const row = {
    id: randomUUID(),
    trace_id: id,
    created_at: new Date().toISOString(),
    model: body.model,
    consumer: c.name,
    provider: null,
    provider_model: null,
    status: 500,
    total_tokens: null,
    prompt_tokens: null,
    completion_tokens: null,
    cost_nano_usd: 0,
    usage_exact: true,
    cache: 'miss',
    attempts: 0,
    provider_ms: 0,
  }
  let idemKey,
    lock,
    completed = false
  try {
    const wait = await rateWait(c)
    if (wait) {
      res.setHeader('retry-after', Math.ceil(wait / 1000))
      throw fail(429, 'Rate limit exceeded')
    }
    const digest = fingerprint([c.name, route, body])
    const idem = req.headers['idempotency-key']
    let result
    if (idem !== undefined) {
      if (!/^[\x21-\x7e]{1,200}$/.test(idem))
        throw fail(400, 'Invalid idempotency key')
      idemKey = prefix + 'idem:' + fingerprint([c.name, idem])
      const ticket = await claim(idemKey, digest, randomUUID())
      lock = ticket.lock
      result = ticket.result
      if (result) row.cache = 'replay'
    }
    const fault =
      env.NODE_ENV === 'test' &&
      env.ENABLE_TEST_FAULTS === '1' &&
      req.headers['x-aether-fault']
    const cacheable =
      !body.stream &&
      !fault &&
      !/no-store|no-cache/i.test(req.headers['cache-control'] || '')
    const exactKey = prefix + 'cache:' + digest
    let semantic
    if (!result && cacheable) {
      result = await optional(async () => JSON.parse(await redis.get(exactKey)))
      if (result) row.cache = 'exact'
      else {
        semantic = await semanticProbe(c, body, signal)
        result = semantic?.hit
        if (result) row.cache = 'semantic'
      }
    }
    signal.throwIfAborted()
    if (!result) {
      result = await dispatch({
        body,
        c,
        id,
        res,
        signal,
        row,
        idempotent: !!idem,
        fault,
      })
      if (result)
        Object.assign(result, {
          provider: row.provider,
          provider_model: row.provider_model,
        })
      if (cacheable && result) {
        await optional(() =>
          redis.set(exactKey, JSON.stringify(result), 'EX', cacheSeconds),
        )
        if (semantic) await cacheSemantic(semantic.args, digest, result)
      }
    } else {
      row.provider = result.provider
      row.provider_model = result.provider_model
    }
    if (lock && result) await finish(idemKey, lock, { digest, result })
    completed = true
    row.status = 200
    if (!res.headersSent) res.setHeader('x-aether-cache', row.cache)
    send(res, result)
  } catch (err) {
    row.status = cancel.signal.aborted
      ? 499
      : timeout.aborted
        ? 504
        : err.status || 502
    if (lock && !completed && !row.attempts) await finish(idemKey, lock, null)
    throw fail(row.status, err.status ? err.message : 'Completion interrupted')
  } finally {
    row.latency_ms = Math.round(performance.now() - start)
    row.gateway_ms = Math.max(0, row.latency_ms - row.provider_ms)
    record(row)
  }
}
createServer((req, res) => {
  handle(req, res).catch((err) => {
    if (res.headersSent || res.destroyed) return res.destroy()
    json(res, err.status || 500, {
      error: {
        message: err.status ? err.message : 'Gateway error',
        type: 'gateway_error',
      },
    })
  })
}).listen(Number(env.PORT || 4000), '127.0.0.1', function () {
  console.log('Aether listening on http://127.0.0.1:' + this.address().port)
})
