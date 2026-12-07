import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { createServer } from 'node:http'
import { once } from 'node:events'
import {
  activity,
  base,
  body,
  clean,
  gateway,
  mock,
  send,
  startRedis,
  stop,
  traffic,
  until,
} from './fixtures.js'

try {
  const redis = await startRedis()
  const good = await mock(),
    bad = await mock({ MOCK_FAIL: '1' })
  const options = {
    REDIS_URL: redis.url,
    PROVIDER_RETRIES: '0',
    BREAKER_FAILURES: '1',
    AETHER_CONSUMERS: JSON.stringify([
      { name: 'worker', key: 'test', rpm: 100000, burst: 100000 },
      { name: 'limited', key: 'limited', rpm: 0.01, burst: 2 },
    ]),
    AETHER_PROVIDERS: JSON.stringify([
      { name: 'primary', url: bad },
      { name: 'backup', url: good },
    ]),
  }
  const a = await gateway(options),
    b = await gateway(options)
  for (const url of [a, b])
    await until(async () => (await activity(url)).redis === 'ready')
  const first = await send(a)
  assert.equal(first.status, 200)
  const original = await first.json()
  const cached = await send(b)
  assert.equal(cached.headers.get('x-aether-cache'), 'exact')
  assert.equal((await cached.json()).id, original.id)
  assert.equal((await activity(b)).providers[0].state, 'open')
  console.log('PASS cross-instance cache, fallback and shared circuit')

  const limited = await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      send(i % 2 ? a : b, body(), { authorization: 'Bearer limited' }),
    ),
  )
  assert.equal(limited.filter((r) => r.status === 200).length, 2)
  assert.equal(limited.filter((r) => r.status === 429).length, 8)
  console.log('PASS atomic two-instance token bucket')

  const idHeaders = { 'idempotency-key': 'repeat', 'cache-control': 'no-store' }
  const duplicates = await Promise.all([
    send(a, body(), idHeaders),
    send(b, body(), idHeaders),
  ])
  const accepted = duplicates.find((r) => r.status === 200)
  assert.ok(accepted)
  const acceptedId = (await accepted.json()).id
  for (const r of duplicates.filter((r) => r !== accepted)) {
    if (r.status === 200) assert.equal((await r.json()).id, acceptedId)
    else assert.equal(r.status, 409)
  }
  const replay = await send(b, body(), idHeaders)
  assert.equal(replay.headers.get('x-aether-cache'), 'replay')
  assert.equal((await replay.json()).id, acceptedId)
  assert.equal((await send(a, body('changed'), idHeaders)).status, 409)
  const streamed = await send(
    a,
    { ...body(), stream: true },
    { 'idempotency-key': 'stream' },
  )
  const wire = await streamed.text()
  assert.match(wire, /\[DONE\]/)
  assert.equal(
    await (
      await send(
        b,
        { ...body(), stream: true },
        { 'idempotency-key': 'stream' },
      )
    ).text(),
    wire,
  )
  console.log('PASS concurrent idempotency, conflict and streamed replay')

  let upstreamClosed = false
  const hanging = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: {"choices":[]}\n\n')
    res.on('close', () => {
      upstreamClosed = true
    })
  })
  hanging.listen(0, '127.0.0.1')
  await once(hanging, 'listening')
  try {
    const streaming = await gateway({
      REDIS_URL: redis.url,
      REDIS_NAMESPACE: 'disconnect',
      PROVIDER_URL: base(hanging.address().port),
    })
    const controller = new AbortController()
    const r = await fetch(streaming + '/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer test' },
      body: JSON.stringify({ ...body(), stream: true }),
      signal: controller.signal,
    })
    await r.body.getReader().read()
    controller.abort()
    await until(() => upstreamClosed)
  } finally {
    hanging.closeAllConnections()
    hanging.close()
  }
  console.log('PASS downstream disconnect cancels upstream stream')

  let available = false,
    probes = 0
  let allowProbe
  const gate = new Promise((resolve) => {
    allowProbe = resolve
  })
  const recovering = createServer(async (req, res) => {
    if (!available) return res.writeHead(503).end()
    probes++
    await gate
    res.end(
      JSON.stringify({ choices: [{ message: { content: 'back online' } }] }),
    )
  })
  recovering.listen(0, '127.0.0.1')
  await once(recovering, 'listening')
  try {
    const config = {
      ...options,
      REDIS_NAMESPACE: 'recovery',
      BREAKER_COOLDOWN_MS: '150',
      AETHER_PROVIDERS: JSON.stringify([
        { name: 'recovering', url: base(recovering.address().port) },
        { name: 'backup', url: good },
      ]),
    }
    const left = await gateway(config),
      right = await gateway(config)
    for (const url of [left, right])
      await until(async () => (await activity(url)).redis === 'ready')
    const uncached = { 'cache-control': 'no-store' }
    assert.equal((await send(left, body(), uncached)).status, 200)
    assert.equal((await activity(right)).providers[0].state, 'open')
    available = true
    await sleep(180)
    const pending = send(right, body(), uncached)
    await until(() => probes === 1)
    assert.equal((await activity(left)).providers[0].state, 'half-open')
    assert.equal((await send(left, body(), uncached)).status, 200)
    assert.equal(probes, 1)
    allowProbe()
    assert.equal((await pending).status, 200)
    assert.equal((await activity(left)).providers[0].state, 'closed')
  } finally {
    allowProbe()
    recovering.closeAllConnections()
    recovering.close()
  }
  console.log('PASS one half-open probe across processes and circuit recovery')

  const headers = { 'cache-control': 'no-store' }
  await traffic(1000, async (i) => {
    const r = await send(i % 2 ? a : b, body(String(i)), headers)
    assert.equal(r.status, 200)
    assert.match((await r.json()).choices[0].message.content, /mock provider/)
  })
  console.log(
    'PASS 1000/1000 completions with primary down across two instances',
  )
  await traffic(100, async (i) => {
    if (i === 30) await stop(redis.child)
    const r = await send(i % 2 ? a : b, body(String(i)), headers)
    assert.equal(r.status, 200)
    await r.arrayBuffer()
  })
  assert.equal(
    (await send(a, body(), { 'idempotency-key': 'during-outage' })).status,
    503,
  )
  console.log(
    'PASS 100/100 completions while killing Redis; keyed retries protected',
  )

  // Retry and test-mode controls also work in degraded mode.
  let calls = 0,
    recover = false
  const flaky = createServer(async (req, res) => {
    calls++
    if (!recover) return res.writeHead(503).end()
    await sleep(120)
    res.end(
      JSON.stringify({
        choices: [{ message: { content: 'recovered' } }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }),
    )
  })
  flaky.listen(0, '127.0.0.1')
  await once(flaky, 'listening')
  try {
    const control = await gateway({
      PROVIDER_URL: base(flaky.address().port),
      REDIS_URL: redis.url,
      PROVIDER_RETRIES: '1',
    })
    assert.equal((await send(control)).status, 502)
    assert.equal(calls, 2)
    recover = true
    assert.equal(
      (await send(control, body(), { 'x-aether-fault': 'fail' })).status,
      200,
    )
    const testing = await gateway({
      PROVIDER_URL: good,
      REDIS_URL: redis.url,
      PROVIDER_RETRIES: '0',
      NODE_ENV: 'test',
      ENABLE_TEST_FAULTS: '1',
      ATTEMPT_TIMEOUT_MS: '100',
    })
    for (const [fault, status] of [
      ['slow', 504],
      ['fail', 502],
      ['garbage', 502],
    ])
      assert.equal(
        (await send(testing, body(), { 'x-aether-fault': fault })).status,
        status,
      )
  } finally {
    flaky.closeAllConnections()
    flaky.close()
  }
  console.log('PASS retry, timeout and test-only fault hooks')
} finally {
  await clean()
}
