import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

export const dir = await mkdtemp(join(tmpdir(), 'aether-check-'))
const children = []
export const clean = async () => {
  for (const child of children.reverse()) await stop(child)
  const target = await realpath(dir)
  if (dirname(target) === await realpath(tmpdir()) && basename(target) === basename(dir)) {
    await rm(target, { recursive: true, force: true, maxRetries: 3 })
  }
}
export async function stop(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  const closed = once(child, 'close')
  child.kill()
  await closed
}
export function launch(bin, args, env = {}, cwd = process.cwd()) {
  const child = spawn(bin, args, {
    cwd,
    env: { ...process.env, ...env },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  children.push(child)
  child.output = ''
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (data) => {
      child.output = (child.output + data).slice(-3000)
    })
  child.on('error', (err) => {
    child.output = err.message
  })
  return child
}
export async function until(check, child) {
  for (let i = 0; i < 160; i++) {
    if (child && (child.exitCode !== null || child.signalCode !== null))
      throw Error('Fixture exited: ' + child.output)
    try {
      if (await check()) return
    } catch {}
    await sleep(75)
  }
  throw Error('Fixture readiness timed out ' + (child?.output || ''))
}
export async function port() {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const value = server.address().port
  await new Promise((resolve) => server.close(resolve))
  return value
}
export const base = (p) => 'http://127.0.0.1:' + p
export async function mock(settings = {}) {
  const p = await port()
  const child = launch(process.execPath, ['mock.js'], {
    MOCK_PORT: String(p),
    ...settings,
  })
  await until(() => child.output.includes('ready'), child)
  return base(p) + '/v1/chat/completions'
}
export async function gateway(settings) {
  const p = await port()
  const child = launch(process.execPath, ['server.js'], {
    SUPABASE_URL: '',
    SUPABASE_SECRET_KEY: '',
    EMBEDDING_KEY: '',
    EMBEDDING_URL: '',
    AETHER_CONSUMERS: '',
    AETHER_PROVIDERS: '',
    AETHER_KEY: 'test',
    PORT: String(p),
    ...settings,
  })
  await until(() => child.output.includes('listening'), child)
  return base(p)
}
export const body = (content = 'hello') => ({
  model: 'mock',
  messages: [{ role: 'user', content }],
})
export const send = (url, data = body(), headers = {}) =>
  fetch(url + '/v1/chat/completions', {
    method: 'POST',
    headers: {
      authorization: 'Bearer test',
      'content-type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(data),
  })
export const activity = async (url) =>
  (await fetch(url + '/api/activity')).json()
export async function traffic(count, fn) {
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(count, 20) }, async () => {
      while (next < count) await fn(next++)
    }),
  )
}
export async function startRedis() {
  const p = await port()
  const folder = join(dir, 'redis')
  await mkdir(folder)
  const child = launch(
    process.env.REDIS_BIN || 'redis-server',
    [
      '--port',
      String(p),
      '--bind',
      '127.0.0.1',
      '--appendonly',
      'no',
      '--save',
      '',
    ],
    {},
    folder,
  )
  await until(() => /ready to accept connections/i.test(child.output), child)
  return { child, url: 'redis://127.0.0.1:' + p }
}
