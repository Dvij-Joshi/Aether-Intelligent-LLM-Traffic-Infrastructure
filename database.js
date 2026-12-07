import {
  env,
  fail,
  fingerprint,
  route,
  threshold,
  cacheSeconds,
} from './config.js'

export async function db(path, body, signal) {
  const key = env.SUPABASE_SECRET_KEY
  const headers = { apikey: key, 'content-type': 'application/json' }
  if (!key.startsWith('sb_secret_')) headers.authorization = 'Bearer ' + key
  const timeout = AbortSignal.timeout(3000)
  const res = await fetch(env.SUPABASE_URL + '/rest/v1/' + path, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
  if (!res.ok) throw Error('Database request failed')
  const text = await res.text()
  return text ? JSON.parse(text) : null
}
export const recent = []
const queue = []
let flushing = false,
  dropped = 0
export const droppedWrites = () => dropped
async function flush() {
  while (queue.length) {
    const batch = queue.splice(0, 64)
    try {
      await db('aether_requests', batch)
    } catch {
      dropped += batch.length
    }
  }
  flushing = false
}
export function record(row) {
  recent.unshift(row)
  if (recent.length > 100) recent.pop()
  if (!env.SUPABASE_URL) return
  if (queue.length >= 4096) {
    dropped++
    return
  }
  queue.push(row)
  if (!flushing) {
    flushing = true
    setTimeout(() => void flush(), 20)
  }
}
export async function reserve(c, amount, signal) {
  if (c.budget === null) return
  let day
  try {
    day = await db(
      'rpc/aether_reserve',
      { agent: c.name, amount, cap: c.budget },
      signal,
    )
  } catch {
    throw fail(503, 'Budget ledger unavailable')
  }
  if (!day) throw fail(402, 'Daily budget exhausted')
  return day
}
export async function refund(c, day, amount) {
  if (day && amount > 0)
    await db('rpc/aether_refund', {
      agent: c.name,
      spend_date: day,
      amount,
    }).catch(() => {})
}
export async function semanticProbe(c, body, signal) {
  const last = body.messages.at(-1)
  if (
    !env.EMBEDDING_URL ||
    !env.SUPABASE_URL ||
    last?.role !== 'user' ||
    typeof last.content !== 'string'
  )
    return
  // Keep all earlier messages, sampling settings, model route and consumer identical.
  const scope = fingerprint([
    c.name,
    route,
    env.EMBEDDING_URL,
    env.EMBEDDING_MODEL,
    {
      ...body,
      messages: [...body.messages.slice(0, -1), { ...last, content: null }],
    },
  ])
  try {
    const headers = { 'content-type': 'application/json' }
    if (env.EMBEDDING_KEY) headers.authorization = 'Bearer ' + env.EMBEDDING_KEY
    const response = await fetch(env.EMBEDDING_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: env.EMBEDDING_MODEL, input: last.content }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(1500)]),
      redirect: 'error',
    })
    if (!response.ok) return
    const vector = (await response.json()).data?.[0]?.embedding
    if (
      !Array.isArray(vector) ||
      !vector.length ||
      vector.length > 16000 ||
      !vector.every(Number.isFinite)
    )
      return
    const args = { cache_scope: scope, query_vector: JSON.stringify(vector) }
    return {
      args,
      hit: await db(
        'rpc/aether_match',
        { ...args, min_similarity: threshold },
        signal,
      ),
    }
  } catch {
    return
  }
}
export function cacheSemantic(args, key, result) {
  return db('rpc/aether_cache_put', {
    ...args,
    entry_key: fingerprint([args.cache_scope, key]),
    result,
    ttl: cacheSeconds,
  }).catch(() => {})
}
