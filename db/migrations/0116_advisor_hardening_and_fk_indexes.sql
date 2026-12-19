-- LaunchGate PR-2C: harden Postgres view/function security, RLS initplan, FK/duplicate indexes, and app_api role template.
--
-- Note: db/scripts/load.py --migrate executes pending migrations inside a single transaction, so CREATE INDEX here
-- runs without CONCURRENTLY (safe on current table sizes; see db/README.md for the two-step CONCURRENTLY procedure
-- on large production tables).

-- 1. public.minutes_progress: run as invoker and expose read access exclusively through a locked-down RPC.
alter view public.minutes_progress set (security_invoker = true);
revoke all on public.minutes_progress from public;

create or replace function public.get_minutes_progress()
returns setof public.minutes_progress
language sql stable security definer set search_path = '' as $$
  select * from public.minutes_progress;
$$;

revoke all on function public.get_minutes_progress() from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on public.minutes_progress from anon';
    execute 'revoke all on schema gov from anon';
    execute 'grant execute on function public.get_minutes_progress() to anon';
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'revoke all on public.minutes_progress from authenticated';
    execute 'revoke all on schema gov from authenticated';
    execute 'grant execute on function public.get_minutes_progress() to authenticated';
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'grant execute on function public.get_minutes_progress() to service_role';
  end if;
end $$;

-- 2. finance.is_member search_path hardening + finance.members "own membership" RLS initplan optimization.
-- Guarded on schema auth so plain Postgres CI (with STUB) and Supabase both succeed.
do $$
begin
  if exists (select 1 from pg_namespace where nspname = 'auth') then
    execute $f$
      create or replace function finance.is_member(ws text) returns boolean
      language sql stable security definer set search_path = '' as
      'select exists (select 1 from finance.members m where m.workspace_id = ws and m.user_id = auth.uid())'
    $f$;
    revoke all on function finance.is_member(text) from public;
    drop policy if exists "own membership" on finance.members;
    create policy "own membership" on finance.members for select to authenticated using (user_id = (select auth.uid()));
  end if;
end $$;

-- 3. Pin search_path = '' on all 28 mutable functions (all bodies reference only pg_catalog or schema-qualified objects).
alter function careers.publish(text) set search_path = '';
alter function corr.rr_log_breaks() set search_path = '';
alter function corr.rr_log_chain() set search_path = '';
alter function corr.rr_log_locked() set search_path = '';
alter function corr.rr_log_payload(corr.records_request_log) set search_path = '';
alter function gov.activity_to_audit() set search_path = '';
alter function gov.audit(text, text, text, text, text, text, jsonb) set search_path = '';
alter function gov.audit_chain() set search_path = '';
alter function gov.audit_chain_breaks() set search_path = '';
alter function gov.audit_payload(gov.audit_log) set search_path = '';
alter function gov.intake_email_audit() set search_path = '';
alter function gov.intake_email_lock() set search_path = '';
alter function gov.intake_report(timestamp with time zone, timestamp with time zone, text) set search_path = '';
alter function gov.no_change() set search_path = '';
alter function gov.submission_audit() set search_path = '';
alter function gov.submission_lock() set search_path = '';
alter function gov.upload_audit() set search_path = '';
alter function gov.upload_lock() set search_path = '';
alter function gov.verification_audit() set search_path = '';
alter function gov.verification_lock() set search_path = '';
alter function ingest.exact_senders(text[]) set search_path = '';
alter function registry.publish_all(text) set search_path = '';
alter function registry.publish_board_officials(text) set search_path = '';
alter function registry.publish_group(text, text, text) set search_path = '';
alter function registry.publish_limit_all(text) set search_path = '';
alter function registry.publish_limit_case(text, text) set search_path = '';
alter function registry.sunbiz_url(text, text) set search_path = '';
alter function registry.urlencode(text) set search_path = '';

-- 4. Covering indexes for all 19 unindexed foreign keys.
create index if not exists agendas_motions_document_id_idx on agendas.motions (document_id);
create index if not exists agendas_documents_notice_id_idx on agendas.documents (notice_id);
create index if not exists agendas_errors_document_id_idx on agendas.errors (document_id);
create index if not exists agendas_errors_notice_id_idx on agendas.errors (notice_id);
create index if not exists agendas_items_extraction_id_idx on agendas.items (extraction_id);
create index if not exists finance_budget_lines_upload_id_idx on finance.budget_lines (upload_id);
create index if not exists finance_disbursements_upload_id_idx on finance.disbursements (upload_id);
create index if not exists finance_bank_transactions_upload_id_idx on finance.bank_transactions (upload_id);
create index if not exists finance_bank_recs_upload_id_idx on finance.bank_recs (upload_id);
create index if not exists finance_flag_notes_flag_id_idx on finance.flag_notes (flag_id);
create index if not exists finance_activity_workspace_id_idx on finance.activity (workspace_id);
create index if not exists alerts_deliveries_outbox_id_idx on alerts.deliveries (outbox_id);
create index if not exists corr_threads_batch_id_idx on corr.threads (batch_id);
create index if not exists corr_threads_contact_id_idx on corr.threads (contact_id);
create index if not exists corr_records_requests_thread_id_idx on corr.records_requests (thread_id);
create index if not exists gov_flags_workspace_id_idx on gov.flags (workspace_id);
create index if not exists realtor_report_emails_report_id_idx on realtor.report_emails (report_id);
create index if not exists ledger_transactions_source_id_idx on public.ledger_transactions (source_id);
create index if not exists vendor_aliases_vendor_id_idx on public.vendor_aliases (vendor_id);

-- 5. Drop duplicate constraint/index staging_source_rowhash_uq on ingest.staging while preserving staging_source_id_row_hash_key.
do $$
declare
  v_idx_schema text;
begin
  if exists (
    select 1 from pg_constraint
    where conrelid = 'ingest.staging'::regclass and conname = 'staging_source_rowhash_uq'
  ) then
    execute 'alter table ingest.staging drop constraint staging_source_rowhash_uq';
  else
    select n.nspname into v_idx_schema
    from pg_index ix
    join pg_class i on i.oid = ix.indexrelid
    join pg_namespace n on n.oid = i.relnamespace
    where ix.indrelid = 'ingest.staging'::regclass
      and i.relname = 'staging_source_rowhash_uq';
    if v_idx_schema is not null then
      execute format('drop index %I.%I', v_idx_schema, 'staging_source_rowhash_uq');
    end if;
  end if;
end $$;

-- 6. Least-privilege NOLOGIN role template for Wave 3 DATABASE_URL rotation (provision login/password out of band).
do $$
declare
  s text;
begin
  if not exists (select 1 from pg_roles where rolname = 'app_api') then
    create role app_api nologin nosuperuser nocreatedb nocreaterole noinherit nobypassrls;
  end if;

  foreach s in array array[
    'public',
    'account', 'agendas', 'alerts', 'apiadmin', 'appusage', 'careers',
    'corr', 'finance', 'gov', 'ingest', 'push', 'realtor', 'registry'
  ] loop
    if to_regnamespace(format('%I', s)) is not null then
      execute format('grant usage on schema %I to app_api', s);
      execute format('grant select, insert, update, delete on all tables in schema %I to app_api', s);
      execute format('grant usage, select on all sequences in schema %I to app_api', s);
      execute format('grant execute on all functions in schema %I to app_api', s);
      execute format('alter default privileges in schema %I grant select, insert, update, delete on tables to app_api', s);
      execute format('alter default privileges in schema %I grant usage, select on sequences to app_api', s);
      execute format('alter default privileges in schema %I grant execute on functions to app_api', s);
    end if;
  end loop;

  if to_regclass('public.schema_migrations') is not null then
    execute 'revoke insert, update, delete on public.schema_migrations from app_api';
  end if;
end $$;
