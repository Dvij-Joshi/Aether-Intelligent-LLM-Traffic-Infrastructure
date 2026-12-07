import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'

async function start(t, file, env) {
  const child = spawn(process.execPath, [file], {
    env: {
      ...process.env,
      REDIS_URL: 'redis://127.0.0.1:1',
      SUPABASE_URL: '',
      SUPABASE_SECRET_KEY: '',
      AETHER_CONSUMERS: '',
      AETHER_PROVIDERS: '',
      PROVIDER_KEY: '',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'close')
      child.kill()
      await closed
    }
  })
  const [line] = await once(child.stdout, 'data', {
    signal: AbortSignal.timeout(8000),
  })
  return Number(String(line).trim().match(/\d+$/)[0])
}

test('authorized completions, validation, activity and provider failure', async (t) => {
  const mock = await start(t, 'mock.js', {
    MOCK_PORT: '0',
    MOCK_FAIL: '0',
    MOCK_DELAY_MS: '0',
  })
  const port = await start(t, 'server.js', {
    PORT: '0',
    AETHER_KEY: 'test-client',
    PROVIDER_URL: 'http://127.0.0.1:' + mock + '/v1/chat/completions',
  })
  const base = 'http://127.0.0.1:' + port
  const body = {
    model: 'mock',
    messages: [{ role: 'user', content: 'private prompt' }],
  }
  const send = (payload, key = 'test-client') =>
    fetch(base + '/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + key },
      body: JSON.stringify(payload),
    })
  assert.equal((await send(body, 'wrong')).status, 401)
  assert.equal((await send({})).status, 400)
  const stream = await send({ ...body, stream: true })
  assert.equal(stream.headers.get('content-type'), 'text/event-stream')
  assert.match(await stream.text(), /data: \[DONE\]/)
  const response = await send(body)
  assert.equal(response.status, 200)
  assert.equal((await response.json()).usage.total_tokens, 12)
  const activity = await (await fetch(base + '/api/activity')).json()
  assert.equal(
    activity.recent[0].trace_id,
    response.headers.get('x-request-id'),
  )
  assert.ok(!JSON.stringify(activity).includes('private prompt'))

  const failed = createServer((req, res) => res.writeHead(503).end())
  failed.listen(0, '127.0.0.1')
  await once(failed, 'listening')
  t.after(() => failed.close())
  const failing = await start(t, 'server.js', {
    PORT: '0',
    AETHER_KEY: 'test-client',
    PROVIDER_URL: 'http://127.0.0.1:' + failed.address().port,
  })
  const bad = await fetch(
    'http://127.0.0.1:' + failing + '/v1/chat/completions',
    {
      method: 'POST',
      headers: { authorization: 'Bearer test-client' },
      body: JSON.stringify(body),
    },
  )
  assert.equal(bad.status, 502)
})
