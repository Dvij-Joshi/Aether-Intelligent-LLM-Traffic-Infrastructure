import Redis from 'ioredis'
import { randomUUID } from 'node:crypto'
import {
  env,
  breakerFailures,
  cooldown,
  deadlineMs,
  fail,
  idemSeconds,
} from './config.js'

export const redis = new Redis(env.REDIS_URL || 'redis://127.0.0.1:6379', {
  enableOfflineQueue: false,
  maxRetriesPerRequest: 0,
  connectTimeout: 500,
  commandTimeout: 600,
  autoResendUnfulfilledCommands: false,
  retryStrategy: (n) => Math.min(n * 100, 1000),
})
redis.on('error', () => {})
export const prefix = (env.REDIS_NAMESPACE || 'aether') + ':'
export async function optional(command, fallback) {
  try {
    return await command()
  } catch {
    return fallback
  }
}

// Redis TIME gives all gateway processes the same refill clock.
const bucket = `
local now=redis.call('TIME')
local ms=now[1]*1000+math.floor(now[2]/1000)
local v=redis.call('HMGET',KEYS[1],'tokens','ms')
local cap=tonumber(ARGV[1])
local rate=tonumber(ARGV[2])/60000
local balance=math.min(cap,(tonumber(v[1]) or cap)+math.max(0,ms-(tonumber(v[2]) or ms))*rate)
local wait=0
if balance>=1 then balance=balance-1 else wait=math.ceil((1-balance)/rate) end
redis.call('HSET',KEYS[1],'tokens',balance,'ms',ms)
redis.call('PEXPIRE',KEYS[1],math.ceil(cap/rate)+1000)
return wait`
export const rateWait = (c) =>
  optional(
    () => redis.eval(bucket, 1, prefix + 'rate:' + c.name, c.burst, c.rpm),
    0,
  )

// A generation token fences late completions from an earlier breaker state.
const breaker = `
local state=redis.call('HMGET',KEYS[1],'mode','until','generation','errors')
local mode=state[1] or 'closed'
local generation=state[3] or ''
local time=redis.call('TIME')
local now=time[1]*1000+math.floor(time[2]/1000)
if ARGV[1]=='inspect' then return mode end
if ARGV[1]=='enter' then
  if mode=='closed' then return generation end
  if tonumber(state[2])>now then return 'blocked' end
  redis.call('HSET',KEYS[1],'mode','half-open','generation',ARGV[2],'until',now+tonumber(ARGV[5]))
  return ARGV[2]
end
if generation~=ARGV[2] then return '' end
if ARGV[1]=='abandon' then
  if mode=='half-open' then redis.call('HSET',KEYS[1],'mode','open','until',now) end
  return ''
end
if ARGV[1]=='success' then
  redis.call('HSET',KEYS[1],'mode','closed','errors',0)
elseif mode=='half-open' or redis.call('HINCRBY',KEYS[1],'errors',1)>=tonumber(ARGV[3]) then
  redis.call('HSET',KEYS[1],'mode','open','until',now+tonumber(ARGV[4]),'generation',ARGV[6])
end
return ''`
export const circuit = (p, action, token = '') =>
  optional(
    () =>
      redis.eval(
        breaker,
        1,
        prefix + 'breaker:' + p.name,
        action,
        token,
        breakerFailures,
        cooldown,
        deadlineMs + 1000,
        randomUUID(),
      ),
    action === 'inspect' ? 'unknown' : '',
  )
export async function claim(key, digest, owner) {
  const lock = JSON.stringify({ digest, owner })
  try {
    if (await redis.set(key, lock, 'EX', idemSeconds, 'NX')) return { lock }
    const entry = JSON.parse(await redis.get(key))
    if (entry?.digest !== digest)
      throw fail(409, 'Idempotency key was used for a different request')
    if (!entry.result)
      throw fail(409, 'Request already in progress or outcome uncertain')
    return { result: entry.result }
  } catch (err) {
    if (err.status) throw err
    throw fail(503, 'Idempotency store unavailable')
  }
}
export async function finish(key, lock, value) {
  await optional(() =>
    redis.eval(
      `if redis.call('GET',KEYS[1])==ARGV[1] then
    if ARGV[2]=='' then return redis.call('DEL',KEYS[1]) end
    return redis.call('SET',KEYS[1],ARGV[2],'EX',ARGV[3]) end`,
      1,
      key,
      lock,
      value ? JSON.stringify(value) : '',
      idemSeconds,
    ),
  )
}
