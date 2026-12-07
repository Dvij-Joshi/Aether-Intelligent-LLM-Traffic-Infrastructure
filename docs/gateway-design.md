# Gateway design and acceptance

## Request path

The local HTTP server authenticates the consumer and charges one token against a Redis bucket. An idempotency claim precedes the response-cache lookup. A miss enters provider routing. A budgeted consumer first reserves the attempt's maximum cost in Postgres. A successful response settles reported token use, populates eligible caches and completes its replay record. Usage events enter a bounded in-memory queue for batched PostgREST writes. The console reads a separate 100-event ring and inspects the shared provider circuits.

## Milestones and decisions

| Milestone | Decision and tradeoff |
| --- | --- |
| Single-provider gateway | A Node HTTP process and local mock established the OpenAI chat contract. The loopback dashboard requires no separate authentication service. This deployment model assumes a trusted local operator. |
| Shared controls | Lua scripts use the Redis server clock for token refill. Provider circuits use a generation token to fence stale completions. A cooldown permits one half-open probe. Redis loss allows uncapped ordinary traffic to continue. |
| Spend and replay | A conditional Postgres upsert serializes daily reservations. A failed settlement keeps the unused balance reserved, which protects the cap at the expense of availability. Redis SET NX claims protect retries; a provider response with unknown billing outcome does not trigger an idempotent retry. Durable Redis is part of that guarantee. |
| Response reuse | Exact keys hash canonical JSON. Vector search compares only the final user text inside a matching conversation and option scope. TTL limits reuse. The trained embedding endpoint is replaceable, and a model outage is a cache miss. The default SQL uses an exact cosine scan inside each scope; larger datasets may need a vector index. |
| Streaming and telemetry | SSE is forwarded incrementally with backpressure and an abort signal tied to the downstream connection. Usage trailers settle streaming spend. Unknown usage is flagged and priced conservatively. A process exit can lose queued telemetry. Logs support grouping by consumer, model and UTC date. |

## Acceptance evidence

| Exercise | Observed result |
| --- | --- |
| Primary unavailable, two gateway instances, 20 concurrent workers | 1,000 of 1,000 non-cached completions succeeded through fallback. |
| Shared rate limit and retry race | A burst of ten requests admitted exactly two across the two instances. Duplicate keyed requests replayed one completion or returned conflict. Stream replay matched the original bytes. |
| Circuit recovery | Both instances observed the open circuit. One half-open probe entered; the other instance routed to backup. A successful probe closed the circuit. |
| Client disconnect | Aborting the downstream SSE reader closed the provider connection. |
| Redis killed mid-load | 100 of 100 ordinary completions succeeded. A new keyed retry received 503 while Redis was unavailable. |
| PostgreSQL killed mid-load | Verified an initial SQL row, stopped a disposable database during 120 requests, then completed 30 additional requests with it down. The dashboard reported failed writes. |
| Hosted Supabase | Concurrent instances with a USD 0.000022 cap admitted one mock request and denied the other. The successful attempt logged 12 tokens at USD 0.000012. Vector lookup accepted a matching prompt and rejected a dissimilar one. |
| Live semantic cache | Two password-reset paraphrases shared a completion ID through the deployed 384-dimensional model. Repeating the original prompt produced an exact hit. |

The PostgreSQL outage fixture initially missed the baseline row. Standalone PostgREST serves tables at its root, while Supabase mounts them at `/rest/v1`. A test proxy now reproduces that mount, and the test requires a successful SQL read before stopping the database. The hosted project stayed online throughout the outage test.
