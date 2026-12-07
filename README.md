# Aether

A local LLM gateway with an OpenAI-compatible, non-streaming chat endpoint, a React traffic console and Supabase request logging. This is the first milestone of Aether. Breaker is a separate project.

## Run locally

Install Node.js 24 or later. In a fresh clone, run:

```powershell
npm ci
Copy-Item .env.example .env
npm run build
```

Set a unique `AETHER_KEY` in `.env`. Run `npm run mock` in one terminal and `npm start` in another. Open http://127.0.0.1:4000 for the console. An OpenAI-compatible client can use the base URL `http://127.0.0.1:4000/v1` and the gateway key. To send a first request from PowerShell:

```powershell
$gatewayKey = Read-Host 'Local gateway key'
Invoke-RestMethod http://127.0.0.1:4000/v1/chat/completions -Method Post `
  -Headers @{Authorization = "Bearer $gatewayKey"} -ContentType application/json `
  -Body '{"model":"aether-mock","messages":[{"role":"user","content":"Hello"}]}'
```

To use a real provider, set `PROVIDER_URL` to its complete chat completions endpoint, set `PROVIDER_KEY`, restart Aether and pass the provider's model ID. The mock reports a fixed token count. Set `MOCK_FAIL=1` or `MOCK_DELAY_MS=16000` in the mock process environment before starting it to exercise provider failure or timeout.

## Supabase

For a new Supabase database, apply [the schema](supabase/schema.sql) once in its SQL editor. Put the project URL and server secret in `SUPABASE_URL` and `SUPABASE_SECRET_KEY` in the gateway's local environment. The hosted Aether database already has this schema. Leaving both settings empty enables a session-only demo. Restart after configuration changes.

## First milestone design

One Node process validates the gateway bearer key, forwards a bounded JSON request to one configured provider and returns the completion. A gateway-generated request ID links the response, upstream call and usage row. Only the provider receives its own credential. Each process listens on loopback. The console shows the latest 100 forwarded requests seen by this process and refreshes every two seconds.

Persistence is best-effort. The response can finish before the database write. Up to 32 concurrent writes may run with a three-second timeout. Overflow or failure increments a visible dropped-write counter. A process exit can lose an in-flight write. The database stores request metadata and reported aggregate tokens. Prompt and completion text stay out of usage logs. Row-level security is enabled and client roles have no table grants.

## Verification and next milestone

Run `npm test` for an HTTP integration check covering authentication, malformed input, unsupported streaming, successful forwarding, telemetry and a failing upstream. Run `npm run build` for the dashboard build. During the hosted smoke test the mock reported 12 tokens and its request ID matched the Supabase row. A simulated upstream 503 returned a gateway 502.

Next comes Redis-backed per-consumer rate limiting with a concurrency test. Budget enforcement, retries, circuit breaking, fallback, caching, streaming, idempotency and cost reporting are later milestones. The 1,000-request and dependency-outage acceptance tests follow the resilience work.
