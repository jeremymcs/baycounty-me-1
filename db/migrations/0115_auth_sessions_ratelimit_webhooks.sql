-- DB-backed admin sessions, atomic login nonces, webhook idempotency, distributed rate limiting,
-- token_epoch invalidation columns, and atomic public.ingest_email_log(jsonb).

-- Private tables in apiadmin (RLS enabled; revoked from public/anon/authenticated).
create table if not exists apiadmin.sessions (
  token_hash text primary key,
  email text not null,
  user_agent text,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz
);
create index if not exists sessions_email_idx on apiadmin.sessions (email);
create index if not exists sessions_expires_at_idx on apiadmin.sessions (expires_at);

create table if not exists apiadmin.login_nonces (
  nonce text primary key,
  email text not null,
  used_at timestamptz not null default now()
);

create table if not exists apiadmin.webhook_events (
  provider text not null,
  event_id text not null,
  email_id text,
  received_at timestamptz not null default now(),
  primary key (provider, event_id)
);

alter table apiadmin.sessions enable row level security;
alter table apiadmin.login_nonces enable row level security;
alter table apiadmin.webhook_events enable row level security;

revoke all on table apiadmin.sessions from public;
revoke all on table apiadmin.login_nonces from public;
revoke all on table apiadmin.webhook_events from public;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on table apiadmin.sessions from anon';
    execute 'revoke all on table apiadmin.login_nonces from anon';
    execute 'revoke all on table apiadmin.webhook_events from anon';
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'revoke all on table apiadmin.sessions from authenticated';
    execute 'revoke all on table apiadmin.login_nonces from authenticated';
    execute 'revoke all on table apiadmin.webhook_events from authenticated';
  end if;
end $$;

-- Per-user / per-subscription token epoch for revoking long-lived signed manage links.
alter table if exists account.users add column if not exists token_epoch integer not null default 1;
alter table if exists alerts.subscriptions add column if not exists token_epoch integer not null default 1;

-- Distributed fixed-window atomic rate limiter backed by apiadmin.counters.
-- Stores kind = 'r' and subject = 'rl:<bucket>:<window_s>:<subject>' so counters never collide with check_request().
create or replace function apiadmin.rate_limit(
  p_bucket text,
  p_subject text,
  p_window_s integer,
  p_limit integer
)
returns table (allowed boolean, remaining integer, retry_after_s integer)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_now timestamptz := now();
  v_win integer := greatest(coalesce(p_window_s, 60), 1);
  v_lim integer := greatest(coalesce(p_limit, 1), 1);
  v_start timestamptz := to_timestamp(floor(extract(epoch from v_now) / v_win) * v_win);
  v_subject text := 'rl:' || left(coalesce(nullif(p_bucket, ''), 'default'), 60) || ':' || v_win::text || ':' || left(coalesce(nullif(p_subject, ''), 'unknown'), 128);
  v_count integer;
  v_retry integer;
begin
  insert into apiadmin.counters as c (subject, kind, window_start, count)
  values (v_subject, 'r', v_start, 1)
  on conflict (subject, kind, window_start)
  do update set count = c.count + 1
  returning c.count into v_count;

  if random() < 0.01 then
    delete from apiadmin.counters where window_start < v_now - interval '3 days';
  end if;

  v_retry := greatest(1, ceil(extract(epoch from (v_start + make_interval(secs => v_win) - v_now)))::integer);
  return query select (v_count <= v_lim), greatest(0, v_lim - v_count), case when v_count <= v_lim then 0 else v_retry end;
end $$;

revoke all on function apiadmin.rate_limit(text, text, integer, integer) from public;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on function apiadmin.rate_limit(text, text, integer, integer) from anon';
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'revoke all on function apiadmin.rate_limit(text, text, integer, integer) from authenticated';
  end if;
end $$;

-- Atomic email intake idempotency: replace SELECT-then-INSERT race with ON CONFLICT (email_id) DO NOTHING.
create or replace function public.ingest_email_log(p jsonb)
returns table (id bigint, existing boolean)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v bigint;
begin
  insert into gov.intake_emails (email_id, message_id, sent_at, received_at, webhook_at, sender, recipients, payload_sha256)
  values (
    p->>'email_id',
    p->>'message_id',
    (p->>'sent_at')::timestamptz,
    (p->>'received_at')::timestamptz,
    (p->>'webhook_at')::timestamptz,
    lower(coalesce(p->>'sender', '')),
    coalesce(array(select lower(x) from jsonb_array_elements_text(p->'recipients') x), '{}'),
    p->>'payload_sha256'
  )
  on conflict (email_id) do nothing
  returning gov.intake_emails.id into v;

  if v is not null then
    return query select v, false;
    return;
  end if;

  select e.id into v from gov.intake_emails e where e.email_id = p->>'email_id';
  return query select v, true;
end $$;

revoke all on function public.ingest_email_log(jsonb) from public;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on function public.ingest_email_log(jsonb) from anon';
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'revoke all on function public.ingest_email_log(jsonb) from authenticated';
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'grant execute on function public.ingest_email_log(jsonb) to service_role';
  end if;
end $$;
