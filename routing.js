import { once } from 'node:events'
import { setTimeout as pause } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import { providers, retries, attemptMs, money, fail } from './config.js'
import { circuit } from './state.js'
import { reserve, refund } from './database.js'

async function stream(response, res, signal, row, capture) {
  if (!response.headers.get('content-type')?.includes('text/event-stream'))
    throw Error('Invalid response type')
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-store',
    'x-accel-buffering': 'no',
  })
  let pending = '',
    saved = '',
    done = false
  const decoder = new TextDecoder()
  for await (const bytes of response.body) {
    const chunk = decoder.decode(bytes, { stream: true })
    if (capture && saved !== null)
      saved = saved.length + chunk.length < 524288 ? saved + chunk : null
    pending += chunk
    const lines = pending.split('\n')
    pending = lines.pop()
    if (pending.length > 1048576) throw Error('Oversized SSE event')
    for (const line of lines) {
      if (!line.startsWith('data:')) continue
      const value = line.slice(5).trim()
      if (value === '[DONE]') done = true
      else if (value) {
        const event = JSON.parse(value)
        if (event.error) throw Error('Upstream stream failed')
        if (event.usage) row.usage = event.usage
      }
    }
    if (!res.write(bytes)) await once(res, 'drain', { signal })
    if (done) break
  }
  if (!done) throw Error('Incomplete upstream stream')
  return capture && saved !== null ? { sse: saved } : null
}

export async function dispatch({
  body,
  c,
  id,
  res,
  signal,
  row,
  idempotent,
  fault,
}) {
  let last = fail(503, 'All provider circuits are open')
  for (const p of providers) {
    for (let attempt = 0; attempt <= retries; attempt++) {
      signal.throwIfAborted()
      const generation = await circuit(p, 'enter', randomUUID())
      if (generation === 'blocked') break
      const payload = { ...body, model: p.model || body.model }
      if (body.stream)
        payload.stream_options = { ...body.stream_options, include_usage: true }
      const output =
        body.max_completion_tokens ??
        body.max_tokens ??
        Math.min(1024, p.context)
      if (
        c.budget !== null &&
        body.max_completion_tokens == null &&
        body.max_tokens == null
      )
        payload.max_tokens = output
      const bound = money(p, p.context, output * (body.n || 1))
      let day
      try {
        day = await reserve(c, bound, signal)
      } catch (err) {
        await circuit(p, 'abandon', generation)
        throw err
      }
      const clock = performance.now()
      const timeout = AbortSignal.timeout(attemptMs)
      const scoped = AbortSignal.any([signal, timeout])
      let accounted = bound,
        definitive = false,
        contacted = false,
        healthy = false
      let canRetry = true
      try {
        scoped.throwIfAborted()
        const headers = {
          'content-type': 'application/json',
          'x-request-id': id,
        }
        if (p.key) headers.authorization = 'Bearer ' + p.key
        row.attempts++
        row.provider = p.name
        row.provider_model = payload.model
        if (fault === 'slow')
          await pause(attemptMs + 100, null, { signal: scoped })
        if (fault === 'fail') throw Error('Injected upstream failure')
        contacted = fault !== 'garbage'
        const upstream = contacted
          ? await fetch(p.url, {
              method: 'POST',
              headers,
              body: JSON.stringify(payload),
              signal: scoped,
              redirect: 'error',
            })
          : new Response('{')
        if (!upstream.ok) {
          await upstream.body?.cancel()
          definitive = [400, 401, 403, 404, 422, 429].includes(upstream.status)
          if (definitive) accounted = 0
          if ([400, 422].includes(upstream.status)) {
            healthy = true
            throw fail(400, 'Provider rejected completion parameters')
          }
          canRetry = [408, 429, 500, 502, 503, 504].includes(upstream.status)
          throw fail(
            upstream.status === 429 ? 429 : 502,
            'Provider rejected request',
          )
        }
        let result
        if (body.stream)
          result = await stream(upstream, res, scoped, row, idempotent)
        else {
          const data = await upstream.json()
          if (!Array.isArray(data?.choices) || !data.choices.length)
            throw Error('Invalid completion')
          row.usage = data.usage
          result = { data }
        }
        const u = row.usage
        if (
          Number.isSafeInteger(u?.prompt_tokens) &&
          u.prompt_tokens >= 0 &&
          Number.isSafeInteger(u.completion_tokens) &&
          u.completion_tokens >= 0
        ) {
          accounted = money(p, u.prompt_tokens, u.completion_tokens)
          row.prompt_tokens = u.prompt_tokens
          row.completion_tokens = u.completion_tokens
          row.total_tokens = u.prompt_tokens + u.completion_tokens
        } else row.usage_exact = false
        healthy = true
        return result
      } catch (err) {
        if (!contacted) {
          accounted = 0
          definitive = true
        } else if (!definitive) row.usage_exact = false
        last = timeout.aborted
          ? fail(504, 'Provider timed out')
          : err.status
            ? err
            : fail(502, 'Provider unavailable or invalid response')
        if (
          last.status === 400 ||
          signal.aborted ||
          res.headersSent ||
          (idempotent && !definitive)
        )
          throw last
      } finally {
        row.provider_ms += Math.round(performance.now() - clock)
        if (contacted && !p.priced) row.cost_nano_usd = null
        else if (row.cost_nano_usd !== null) row.cost_nano_usd += accounted
        delete row.usage
        await Promise.all([
          refund(c, day, bound - accounted),
          circuit(p, healthy ? 'success' : signal.aborted ? 'abandon' : 'failure', generation),
        ])
      }
      if (!canRetry) break
      if (attempt < retries)
        await pause(50 * 2 ** attempt + Math.random() * 25, null, { signal })
    }
  }
  throw last
}
