-- Terms of Service consent timestamps and transactional full account/subscriber erasure.
--
-- Additive and idempotent:
--   1. Adds nullable terms_accepted_at timestamptz to account.users, realtor.agents, finance.members, and gov.members.
--   2. Defines SECURITY INVOKER / search_path-pinned PL/pgSQL erasure helpers:
--        * account.erase_user(p_user_id uuid, p_email text)
--        * realtor.erase_agent(p_agent_id uuid, p_email text)
--        * alerts.erase_subscriber(p_email text)
--      A single SELECT call executes atomically in one transaction even over Supavisor transaction pooling.

alter table if exists account.users add column if not exists terms_accepted_at timestamptz;
alter table if exists realtor.agents add column if not exists terms_accepted_at timestamptz;
alter table if exists finance.members add column if not exists terms_accepted_at timestamptz;
alter table if exists gov.members add column if not exists terms_accepted_at timestamptz;

create or replace function account.erase_user(p_user_id uuid, p_email text default null)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_email text := lower(nullif(btrim(coalesce(p_email, '')), ''));
  n_devices integer := 0;
  n_outbox integer := 0;
  n_subs integer := 0;
  n_rlogins integer := 0;
  n_ragents integer := 0;
  n_codes integer := 0;
  n_users integer := 0;
begin
  if v_email is null and p_user_id is not null then
    select lower(email) into v_email from account.users where id = p_user_id;
  end if;

  if p_user_id is not null then
    delete from push.devices where user_id = p_user_id;
    get diagnostics n_devices = row_count;
  end if;

  if v_email is not null then
    delete from alerts.outbox where lower(email) = v_email;
    get diagnostics n_outbox = row_count;

    delete from alerts.subscriptions where lower(email) = v_email;
    get diagnostics n_subs = row_count;

    delete from realtor.logins where lower(email) = v_email;
    get diagnostics n_rlogins = row_count;

    delete from realtor.agents where lower(email) = v_email;
    get diagnostics n_ragents = row_count;

    delete from account.codes where lower(email) = v_email;
    get diagnostics n_codes = row_count;
  end if;

  if p_user_id is not null then
    delete from account.users where id = p_user_id;
    get diagnostics n_users = row_count;
  end if;

  return jsonb_build_object(
    'devices', n_devices,
    'alerts_outbox', n_outbox,
    'alerts_subscriptions', n_subs,
    'realtor_logins', n_rlogins,
    'realtor_agents', n_ragents,
    'account_codes', n_codes,
    'account_users', n_users
  );
end $$;

create or replace function realtor.erase_agent(p_agent_id uuid, p_email text default null)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_email text := lower(nullif(btrim(coalesce(p_email, '')), ''));
  n_logins integer := 0;
  n_agents integer := 0;
begin
  if v_email is null and p_agent_id is not null then
    select lower(email) into v_email from realtor.agents where id = p_agent_id;
  end if;

  if v_email is not null then
    delete from realtor.logins where lower(email) = v_email;
    get diagnostics n_logins = row_count;
  end if;

  if p_agent_id is not null then
    delete from realtor.agents where id = p_agent_id;
    get diagnostics n_agents = row_count;
  elsif v_email is not null then
    delete from realtor.agents where lower(email) = v_email;
    get diagnostics n_agents = row_count;
  end if;

  return jsonb_build_object(
    'realtor_logins', n_logins,
    'realtor_agents', n_agents
  );
end $$;

create or replace function alerts.erase_subscriber(p_email text)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_email text := lower(nullif(btrim(coalesce(p_email, '')), ''));
  n_outbox integer := 0;
  n_subs integer := 0;
begin
  if v_email is not null then
    delete from alerts.outbox where lower(email) = v_email;
    get diagnostics n_outbox = row_count;

    delete from alerts.subscriptions where lower(email) = v_email;
    get diagnostics n_subs = row_count;
  end if;

  return jsonb_build_object(
    'alerts_outbox', n_outbox,
    'alerts_subscriptions', n_subs
  );
end $$;

revoke all on function account.erase_user(uuid, text) from public;
revoke all on function realtor.erase_agent(uuid, text) from public;
revoke all on function alerts.erase_subscriber(text) from public;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on function account.erase_user(uuid, text) from anon';
    execute 'revoke all on function realtor.erase_agent(uuid, text) from anon';
    execute 'revoke all on function alerts.erase_subscriber(text) from anon';
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'revoke all on function account.erase_user(uuid, text) from authenticated';
    execute 'revoke all on function realtor.erase_agent(uuid, text) from authenticated';
    execute 'revoke all on function alerts.erase_subscriber(text) from authenticated';
  end if;
end $$;
