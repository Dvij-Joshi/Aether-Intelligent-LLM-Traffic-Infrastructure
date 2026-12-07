import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { activity, body, clean, gateway, mock, send } from './fixtures.js'
const { SUPABASE_URL, SUPABASE_SECRET_KEY } = process.env
if (!SUPABASE_URL || !SUPABASE_SECRET_KEY)
  throw Error('Set the Aether Supabase credentials')
try {
  const url = await mock()
  const agent = 'acceptance-' + randomUUID().slice(0, 8)
  const options = {
    SUPABASE_URL,
    SUPABASE_SECRET_KEY,
    REDIS_URL: 'redis://127.0.0.1:1',
    AETHER_CONSUMERS: JSON.stringify([
      { name: agent, key: 'test', dailyUsd: 0.000022 },
    ]),
    AETHER_PROVIDERS: JSON.stringify([
      {
        name: 'fixture',
        url,
        model: 'mock',
        inputUsdPerMillion: 1,
        outputUsdPerMillion: 1,
        contextTokens: 16,
      },
    ]),
    EMBEDDING_URL: url.replace('chat/completions', 'embeddings'),
    EMBEDDING_MODEL: 'fixture-v1',
  }
  const a = await gateway(options),
    b = await gateway(options)
  const payload = { ...body('blue sky'), max_tokens: 6 }
  const results = await Promise.all([
    send(a, payload, { 'cache-control': 'no-store' }),
    send(b, payload, { 'cache-control': 'no-store' }),
  ])
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 402])
  assert.equal(
    (await send(a, payload, { 'cache-control': 'no-store' })).status,
    402,
  )
  const accepted = results.find((r) => r.status === 200)
  const logged = (await activity(results[0] === accepted ? a : b)).recent.find(
    (r) => r.trace_id === accepted.headers.get('x-request-id'),
  )
  assert.equal(logged.cost_nano_usd, 12000)
  assert.equal(logged.total_tokens, 12)
  console.log(
    'PASS atomic hosted daily budget across two gateways; USD 0.000012 measured for 12 mock tokens',
  )
  const cache = await gateway({
    ...options,
    AETHER_CONSUMERS: JSON.stringify([{ name: agent + '-cache', key: 'test' }]),
  })
  const first = await send(cache, body('blue sky'))
  assert.equal(first.status, 200)
  const value = await first.json()
  const second = await send(cache, body('sky blue'))
  assert.equal(second.headers.get('x-aether-cache'), 'semantic')
  assert.equal((await second.json()).id, value.id)
  const miss = await send(cache, body('burnt orange'))
  assert.equal(miss.headers.get('x-aether-cache'), 'miss')
  console.log(
    'PASS hosted pgvector hit above threshold and miss below threshold',
  )
} finally {
  await clean()
}
