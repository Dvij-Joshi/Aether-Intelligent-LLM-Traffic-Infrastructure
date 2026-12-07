import { createHash, timingSafeEqual } from 'node:crypto'

export const env = process.env
export function number(value, fallback, min, max) {
  const n = Number(value ?? fallback)
  if (!Number.isFinite(n) || n < min || n > max)
    throw Error('Numeric setting outside allowed range')
  return n
}
function integer(value, fallback, min, max) {
  const n = number(value, fallback, min, max)
  if (!Number.isSafeInteger(n)) throw Error('Expected integer setting')
  return n
}
export function hash(value) {
  return createHash('sha256').update(value).digest('hex')
}
export function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, canonical(value[k])]),
    )
  return value
}
export function fingerprint(value) {
  return hash(JSON.stringify(canonical(value)))
}
export function fail(status, message) {
  return Object.assign(new Error(message), { status })
}

const keys = JSON.parse(env.AETHER_CONSUMERS || 'null') ?? [
  { name: 'default', key: env.AETHER_KEY },
]
export const consumers = keys.map((c) => {
  if (!c.key || !c.name)
    throw Error('Each consumer needs a name and gateway key')
  return {
    name: c.name,
    digest: Buffer.from(hash(c.key)),
    rpm: number(c.rpm, 60, 0.01, 1e7),
    burst: integer(c.burst, 60, 1, 1e7),
    budget:
      c.dailyUsd == null
        ? null
        : Math.floor(number(c.dailyUsd, 0, 0, 1e6) * 1e9),
  }
})
if (
  new Set(consumers.map((c) => c.name)).size !== keys.length ||
  new Set(keys.map((c) => c.key)).size !== keys.length
)
  throw Error('Duplicate consumer')
export function authenticate(header = '') {
  if (!header.startsWith('Bearer ')) return
  const digest = Buffer.from(hash(header.slice(7)))
  return consumers.find((c) => timingSafeEqual(c.digest, digest))
}
export const providers = (
  JSON.parse(env.AETHER_PROVIDERS || 'null') ?? [
    {
      name: 'primary',
      url: env.PROVIDER_URL || 'http://127.0.0.1:4010/v1/chat/completions',
      keyEnv: 'PROVIDER_KEY',
    },
  ]
).map((p) => {
  const endpoint = new URL(p.url)
  if (!['http:', 'https:'].includes(endpoint.protocol) || !p.name)
    throw Error('Invalid provider')
  if (
    consumers.some((c) => c.budget !== null) &&
    (!p.model ||
      p.inputUsdPerMillion == null ||
      p.outputUsdPerMillion == null ||
      !p.contextTokens)
  )
    throw Error(
      'Budgeted routes require a fixed model, context limit and explicit pricing',
    )
  const priced =
    (p.inputUsdPerMillion != null && p.outputUsdPerMillion != null) ||
    p.url === 'http://127.0.0.1:4010/v1/chat/completions'
  return {
    ...p,
    priced,
    input: number(p.inputUsdPerMillion, 0, 0, 10000),
    output: number(p.outputUsdPerMillion, 0, 0, 10000),
    context: integer(p.contextTokens, 128000, 1, 1e7),
    key: p.keyEnv ? env[p.keyEnv] : undefined,
  }
})
if (
  !providers.length ||
  new Set(providers.map((p) => p.name)).size !== providers.length
)
  throw Error('Provide distinct provider names')
export const route = fingerprint(providers.map(({ key, ...p }) => p))
export const deadlineMs = integer(env.REQUEST_TIMEOUT_MS, 20000, 50, 120000)
export const attemptMs = integer(env.ATTEMPT_TIMEOUT_MS, 8000, 10, deadlineMs)
export const retries = integer(env.PROVIDER_RETRIES, 1, 0, 3)
export const threshold = number(env.SEMANTIC_THRESHOLD, 0.95, 0, 1)
export const cacheSeconds = integer(env.CACHE_SECONDS, 300, 1, 86400)
export const breakerFailures = integer(env.BREAKER_FAILURES, 3, 1, 1000)
export const cooldown = integer(env.BREAKER_COOLDOWN_MS, 15000, 50, 3600000)
export const idemSeconds = 86400
export const money = (p, input, output) =>
  Math.ceil((p.input * input + p.output * output) * 1000)
if (!!env.SUPABASE_URL !== !!env.SUPABASE_SECRET_KEY)
  throw Error('Configure both Supabase settings')
if (consumers.some((c) => c.budget !== null) && !env.SUPABASE_URL)
  throw Error('Daily budgets require Supabase')
