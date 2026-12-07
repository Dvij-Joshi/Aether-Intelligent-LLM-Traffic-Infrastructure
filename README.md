# Aether

A loopback LLM gateway with an OpenAI-compatible chat completions API and a React traffic console. Multiple gateway processes share rate limits, circuit state, exact responses and idempotency records in Redis. Supabase Postgres owns daily budgets, semantic cache entries and usage history. Breaker is a separate project.

## Run the gateway

Use Node.js 24+, Redis and a Supabase project. On a fresh clone:

```powershell
npm ci
Copy-Item .env.example .env
docker compose up -d redis
npm run build
```

Set a unique gateway key in `.env`. For a new Supabase project, apply both files in [supabase/migrations](supabase/migrations) in filename order. Set `SUPABASE_URL` and `SUPABASE_SECRET_KEY` on the server. The existing Aether project already has these migrations. A session-only demo also runs with both settings empty.

In three terminals run `npm run mock`, `npm run mock:backup` and `npm start`. Open **http://127.0.0.1:4000**. The console shows the latest 100 requests for this gateway process, consumer costs, cache hits, provider circuits and persistence failures.

```powershell
$gatewayKey = Read-Host 'Gateway key'
Invoke-RestMethod http://127.0.0.1:4000/v1/chat/completions -Method Post `
  -Headers @{Authorization = "Bearer $gatewayKey"} -ContentType application/json `
  -Body '{"model":"aether-mock","messages":[{"role":"user","content":"Hello"}]}'
```

An OpenAI-compatible client uses base URL `http://127.0.0.1:4000/v1` and its own virtual key. Set `stream: true` for SSE. A UUID in `X-Request-ID` propagates to the provider, response and telemetry. Each log event also has a unique database ID.

## Configure consumers and providers

[.env.example](.env.example) includes runnable mock routes and a multi-consumer example. Restart gateway processes after changing configuration. Give every instance the same consumer names, provider configuration, Redis namespace and database.

| Setting | Behavior |
| --- | --- |
| `AETHER_CONSUMERS` | JSON list. Each entry has a stable consumer name, unique bearer key, refill rate in requests per minute, burst capacity and optional daily USD cap. With this list unset, `AETHER_KEY` authenticates one default consumer. |
| `AETHER_PROVIDERS` | Ordered routes. Set a full chat completions URL, provider name and `keyEnv` naming the environment variable holding its provider secret. A fixed `model` maps the requested gateway model to the provider model. |
| Pricing | Set `inputUsdPerMillion` and `outputUsdPerMillion` for the actual upstream model. A capped route also requires the model's `contextTokens` upper bound. The console labels unpriced routes. Mock routes cost zero. |
| Deadlines | `REQUEST_TIMEOUT_MS` bounds upstream routing. `ATTEMPT_TIMEOUT_MS` bounds one provider attempt. Retries use exponential backoff with jitter. A new attempt must fit within the remaining routing deadline. |
| Redis | Use durable AOF and a no-eviction policy for idempotency. The supplied Compose service binds only to loopback. Separate environments should use distinct namespaces. |
| Cache | Exact responses expire after `CACHE_SECONDS`. `Cache-Control: no-store` bypasses response caches. Streaming goes directly to the provider except when replaying a completed idempotent stream. |
| Embeddings | Set an OpenAI-shaped embedding URL, model and optional bearer key. Supabase retrieves the nearest eligible result using cosine similarity and `SEMANTIC_THRESHOLD`. Consumer, routing configuration, earlier messages and completion options must match. |

The included mock embedding endpoint is an offline fixture. The configured Aether preview uses the trained English `gte-small` model through [a Supabase function](supabase/functions/aether-embeddings/index.ts). To deploy it to another project, set a random `AETHER_EMBEDDING_KEY` function secret, deploy `aether-embeddings` with platform JWT verification disabled, then set the same secret as the gateway's `EMBEDDING_KEY`. The function authenticates the bearer secret before inference. Use `EMBEDDING_MODEL=gte-small` and the project's function URL. It accepts short English inputs up to 500 bytes. For other inputs the gateway can still use the exact cache or call the provider.

## Billing, retries and outages

- Budgets use integer nano-USD and reset at UTC midnight. Before each billable attempt, Postgres atomically reserves the route's maximum input and allowed output cost. Reported usage releases the unused amount. Concurrent gateways therefore share the same cap. An uncertain upstream outcome retains the reservation. Conservative reservations can reject a request near the cap even when its eventual cost would have fit.
- Caps cover single-choice text completions at the configured token prices. Use an unmetered embedding endpoint for capped consumers. Keep the route's prices and context limit aligned with the provider. An unavailable budget ledger returns 503 for a capped request requiring inference.
- Supply an `Idempotency-Key` for client retries. The Redis lock and completed response persist for 24 hours. Concurrent requests or a changed payload receive 409. A known completed response replays at zero additional cost. An ambiguous upstream failure retains the lock. Large streamed responses beyond the replay buffer retain duplicate protection through the same window.
- One half-open request probes a recovering provider. Other requests can use the next configured route. Once streaming starts, a broken connection ends the stream. Client disconnects cancel the upstream HTTP request.
- During Redis loss ordinary requests continue with rate limiting, exact cache and circuit state degraded. Idempotent requests requiring Redis return 503. Usage writes are asynchronous, batched and bounded. A full buffer or failed write increments the dashboard counter. The live feed is process-local and resets on restart.
- Usage logs contain metadata. The response caches store completion bodies. Use `no-store` to bypass both response caches. An explicit idempotency key still retains a replay record. Use TTLs appropriate to your data.

## Verification

| Command | What it exercises |
| --- | --- |
| `npm test` | Local HTTP authentication, validation, forwarding, streaming, telemetry and upstream failure |
| `npm run test:acceptance` | Two gateway processes, disposable Redis, concurrent rate limiting and idempotency, half-open recovery, 1,000 fallback requests, Redis shutdown, upstream cancellation and test faults |
| `npm run test:postgres` | Disposable native PostgreSQL behind PostgREST. Verifies a stored row, stops the database during traffic and checks continued completions and dropped-write reporting |
| `npm run test:supabase` | Live budget race and pgvector threshold tests against the Supabase project configured in `.env`. Creates uniquely named test consumers' usage and temporary cache entries. |
| `npm run build` | Production dashboard bundle |

The Redis acceptance suite starts its own loopback server using `redis-server` or `REDIS_BIN`. For the PostgreSQL suite, put `initdb`, `postgres`, `pg_ctl` and `postgrest` on PATH, or set `PG_BIN` to the PostgreSQL bin directory and `POSTGREST_BIN` to the executable. On Windows include the PostgreSQL bin directory on PATH for PostgREST's runtime DLLs. Run as a regular OS user. Test processes use temporary directories and isolated ports.

The mock supports `MOCK_FAIL=1`, `MOCK_HANG=1`, `MOCK_GARBAGE=1`, `MOCK_DELAY_MS` and `MOCK_CHUNK_MS`. Tests can also inject provider behavior using `X-Aether-Fault: slow|fail|garbage` when both `NODE_ENV=test` and `ENABLE_TEST_FAULTS=1` are set.

[Gateway design and acceptance results](docs/gateway-design.md)
