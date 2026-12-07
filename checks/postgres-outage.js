import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readFile, readdir } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import pg from 'pg'
import { createServer, request } from 'node:http'
import { once } from 'node:events'
import {
  activity,
  base,
  body,
  clean,
  dir,
  gateway,
  launch,
  mock,
  port,
  send,
  traffic,
  until,
} from './fixtures.js'

const binary = (name) =>
  process.env.PG_BIN
    ? join(
        process.env.PG_BIN,
        name + (process.platform === 'win32' ? '.exe' : ''),
      )
    : name
const dataDir = join(dir, 'pgdata')
let database
let proxy
try {
  execFileSync(
    binary('initdb'),
    [
      '-D',
      dataDir,
      '-U',
      'postgres',
      '-A',
      'trust',
      '--no-locale',
      '-E',
      'UTF8',
    ],
    { windowsHide: true },
  )
  const dbPort = await port(),
    restPort = await port()
  database = launch(binary('postgres'), [
    '-D',
    dataDir,
    '-h',
    '127.0.0.1',
    '-p',
    String(dbPort),
  ])
  const connectionString =
    'postgresql://postgres@127.0.0.1:' + dbPort + '/postgres'
  await until(
    () => database.output.includes('ready to accept connections'),
    database,
  )
  const conn = new pg.Client({ connectionString })
  await conn.connect()
  await conn.query(
    'create role anon; create role authenticated; create role service_role bypassrls;',
  )
  await conn.query(
    await readFile(
      'supabase/migrations/20261207192033_request_log.sql',
      'utf8',
    ),
  )
  // This outage check exercises telemetry only. Hosted checks cover the vector extension and RPCs.
  const file = (await readdir('supabase/migrations')).find((name) =>
    name.endsWith('_complete_gateway.sql'),
  )
  const sql = await readFile(join('supabase/migrations', file), 'utf8')
  await conn.query(
    sql.slice(
      sql.indexOf('alter table'),
      sql.indexOf('create table public.aether_budgets'),
    ),
  )
  await conn.end()
  const postgrest = launch(process.env.POSTGREST_BIN || 'postgrest', [], {
    PGRST_DB_URI: connectionString,
    PGRST_DB_ANON_ROLE: 'service_role',
    PGRST_SERVER_HOST: '127.0.0.1',
    PGRST_SERVER_PORT: String(restPort),
  })
  await until(async () => (await fetch(base(restPort))).ok, postgrest)
  // Supabase mounts PostgREST under /rest/v1; standalone PostgREST serves from /.
  proxy = createServer((req, res) => {
    const upstream = request(
      base(restPort) + req.url.replace(/^\/rest\/v1/, ''),
      { method: req.method, headers: req.headers },
      (reply) => {
        res.writeHead(reply.statusCode, reply.headers)
        reply.pipe(res)
      },
    )
    upstream.on('error', () => res.writeHead(503).end())
    req.pipe(upstream)
  })
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  const app = await gateway({
    PROVIDER_URL: await mock(),
    SUPABASE_URL: base(proxy.address().port),
    SUPABASE_SECRET_KEY: 'sb_secret_fixture',
    REDIS_URL: 'redis://127.0.0.1:1',
  })
  const initial = await send(app)
  assert.equal(initial.status, 200)
  const verify = new pg.Client({ connectionString })
  await verify.connect()
  try {
    await until(
      async () =>
        (
          await verify.query(
            'select id from aether_requests where trace_id=$1',
            [initial.headers.get('x-request-id')],
          )
        ).rowCount === 1,
    )
  } catch (err) {
    const recent = (await activity(app)).recent[0]
    const diagnostic = await fetch(base(restPort) + '/aether_requests', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(recent),
    })
    throw Error(
      err.message +
        ' ' +
        diagnostic.status +
        ' ' +
        (await diagnostic.text()) +
        ' ' +
        postgrest.output,
    )
  } finally {
    await verify.end()
  }
  let stopping
  await traffic(120, async (i) => {
    if (i === 30) {
      const ctl = launch(binary('pg_ctl'), [
        '-D',
        dataDir,
        '-m',
        'immediate',
        '-w',
        'stop',
      ])
      stopping = until(() => ctl.exitCode === 0)
    }
    const r = await send(app, body(String(i)))
    assert.equal(r.status, 200)
    await r.arrayBuffer()
  })
  await stopping
  await until(() => database.exitCode !== null || database.signalCode !== null)
  await traffic(30, async (i) => {
    assert.equal((await send(app, body('offline' + i))).status, 200)
  })
  await until(async () => (await activity(app)).dropped > 0)
  console.log(
    'PASS baseline SQL row verified, disposable PostgreSQL stopped during 120 requests, 30 further completions with database down; dropped writes visible',
  )
} finally {
  if (proxy) {
    proxy.closeAllConnections()
    proxy.close()
  }
  if (database && database.exitCode === null && database.signalCode === null) {
    try {
      execFileSync(
        binary('pg_ctl'),
        ['-D', dataDir, '-m', 'immediate', 'stop'],
        { windowsHide: true },
      )
    } catch {}
  }
  await clean()
}
