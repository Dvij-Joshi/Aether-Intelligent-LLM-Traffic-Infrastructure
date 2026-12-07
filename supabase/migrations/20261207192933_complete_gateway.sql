begin;
create extension if not exists vector with schema extensions;
alter table public.aether_requests
  add column trace_id uuid,
  add column consumer text, add column provider text, add column provider_model text,
  add column prompt_tokens bigint, add column completion_tokens bigint,
  add column cost_nano_usd bigint, add column cache text,
  add column provider_ms integer, add column gateway_ms integer,
  add column attempts integer, add column usage_exact boolean;
create index aether_requests_usage on public.aether_requests (consumer, model, created_at);

create table public.aether_budgets (
  consumer text not null, spend_day date not null, nano_usd bigint not null check (nano_usd>=0),
  primary key (consumer,spend_day)
);
alter table public.aether_budgets enable row level security;
revoke all on public.aether_budgets from public, anon, authenticated, service_role;
grant select, insert, update on public.aether_budgets to service_role;

create function public.aether_reserve(agent text, amount bigint, cap bigint)
returns date language plpgsql security invoker set search_path='' as $$
declare today date := (now() at time zone 'UTC')::date;
begin
  if amount < 0 or amount > cap then return null; end if;
  insert into public.aether_budgets as b values (agent,today,amount)
    on conflict (consumer,spend_day) do update set nano_usd=b.nano_usd+excluded.nano_usd
    where b.nano_usd+excluded.nano_usd<=cap;
  if found then return today; end if;
  return null;
end $$;
create function public.aether_refund(agent text, spend_date date, amount bigint)
returns void language sql security invoker set search_path='' as $$
  update public.aether_budgets set nano_usd=nano_usd-amount
    where consumer=agent and spend_day=spend_date and amount between 0 and nano_usd;
$$;

create table public.aether_semantic_cache (
  cache_key text primary key, scope text not null, embedding extensions.vector not null,
  response jsonb not null, expires_at timestamptz not null
);
alter table public.aether_semantic_cache enable row level security;
create index aether_semantic_scope on public.aether_semantic_cache (scope,expires_at);
create index aether_semantic_expiry on public.aether_semantic_cache (expires_at);
revoke all on public.aether_semantic_cache from public, anon, authenticated, service_role;
grant select, insert, update, delete on public.aether_semantic_cache to service_role;
create function public.aether_match(cache_scope text, query_vector extensions.vector, min_similarity double precision)
returns jsonb language sql stable security invoker set search_path='' as $$
  select response from public.aether_semantic_cache
  where scope=cache_scope and expires_at>now()
    and (embedding operator(extensions.<=>) query_vector)<=1-min_similarity
  order by embedding operator(extensions.<=>) query_vector limit 1;
$$;
create function public.aether_cache_put(entry_key text, cache_scope text, query_vector extensions.vector, result jsonb, ttl integer)
returns void language sql security invoker set search_path='' as $$
  delete from public.aether_semantic_cache where expires_at<=now();
  insert into public.aether_semantic_cache values(entry_key,cache_scope,query_vector,result,now()+make_interval(secs=>ttl))
    on conflict (cache_key) do update set response=excluded.response,embedding=excluded.embedding,expires_at=excluded.expires_at;
$$;
revoke all on function public.aether_reserve(text,bigint,bigint), public.aether_refund(text,date,bigint),
 public.aether_match(text,extensions.vector,double precision), public.aether_cache_put(text,text,extensions.vector,jsonb,integer)
 from public, anon, authenticated;
grant execute on function public.aether_reserve(text,bigint,bigint), public.aether_refund(text,date,bigint),
 public.aether_match(text,extensions.vector,double precision), public.aether_cache_put(text,text,extensions.vector,jsonb,integer)
 to service_role;
commit;
