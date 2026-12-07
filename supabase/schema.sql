begin;
create table public.aether_requests (
  id uuid primary key,
  created_at timestamptz not null,
  model text not null,
  status integer not null,
  latency_ms integer not null check (latency_ms >= 0),
  total_tokens bigint check (total_tokens >= 0)
);
alter table public.aether_requests enable row level security;
revoke all on public.aether_requests from public, anon, authenticated, service_role;
grant insert on public.aether_requests to service_role;
commit;
