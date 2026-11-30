-- Pilot security (2026-11-29): an append-only record of admin "act as"
-- sessions, and a lock on the admin flag itself.
--
-- 1. act_as_audit. An admin can work in the app as another account (signed
--    `pt-act-as` cookie, src/lib/auth/impersonation.ts). Until now that left
--    no record at all. /api/ops/act-as now writes one row when a session
--    starts and one when it ends: who, as whom, when, from which IP and
--    browser. Rows are EVENTS, never edited, so the table can be append-only
--    for every role, the service role included: a trigger refuses UPDATE and
--    DELETE, TRUNCATE is revoked, and the API roles get no write grant.
--    There is no foreign key to auth.users on purpose: deleting an account
--    must not delete (or be blocked by) the record of who acted as it, and
--    the emails are snapshotted for the same reason.
--    Only admins can read it through the API (RLS policy); /ops reads it
--    with the service client.
--
-- 2. user_profiles.is_admin could be set by its own user. The table's RLS
--    lets a signed-in user update their own row, every column included, and
--    the API roles hold UPDATE and INSERT on it, so any account could make
--    itself admin with the public key and its own session (proved on
--    production 2026-11-29 in a rolled-back block: 1 row updated, is_admin
--    true) and then read /ops and act as any account. Nothing in the app
--    writes is_admin, so a trigger now refuses any change to it unless the
--    statement runs as a server role. Fails closed: every other role,
--    including roles that do not exist yet, is refused.
--
-- 3. The membership gate, at the database too. An account made by the
--    invited-signup flow (auth.users.invited_at set) has a real session from
--    the moment its emailed link is opened, before the app has checked that
--    the invite still stands. The app refuses it until /complete sets
--    app_metadata.pt_joined (src/lib/auth/app-access.ts), but the same
--    session could otherwise write its own rows straight through PostgREST
--    with the public key (owner policies). So every RLS table in public gets
--    one RESTRICTIVE policy, `pt_app_access`, that ANDs app_access() onto
--    whatever the table already allows for `authenticated`. app_access() is
--    true for every account without invited_at (all 3 that existed on
--    2026-11-29) and for joined ones, so nothing changes for them; the server
--    uses the service role, which bypasses RLS, so app routes are unaffected.
--    It reads auth.users (never the JWT, whose claims lag until a refresh).
--    A NEW table needs the same policy: the DO block below is safe to re-run.

set lock_timeout = '5s';

create table if not exists act_as_audit (
  id uuid primary key default gen_random_uuid(),
  action text not null check (action in ('start', 'end')),
  admin_user_id uuid not null,
  admin_email text,
  target_user_id uuid,
  target_email text,
  -- Why a session ended: 'stopped' (Return to my account), 'replaced' (a new
  -- act-as started over it). A session that simply lapsed (12 idle hours)
  -- has a start and no end.
  end_reason text check (end_reason is null or end_reason in ('stopped', 'replaced')),
  ip text,
  user_agent text,
  created_at timestamptz not null default now()
);

create index if not exists act_as_audit_created_at on act_as_audit (created_at desc);
create index if not exists act_as_audit_admin on act_as_audit (admin_user_id, created_at desc);

alter table act_as_audit enable row level security;
-- service_role is in the revoke too: its default grant is all eight rights,
-- and granting by name on top leaves all eight (platform-gotchas.md).
revoke all on table act_as_audit from public, anon, authenticated, service_role;
grant select, insert on table act_as_audit to service_role;
grant select on table act_as_audit to authenticated;

drop policy if exists "Admins read the act-as audit" on act_as_audit;
create policy "Admins read the act-as audit" on act_as_audit
  for select to authenticated
  using (
    exists (
      select 1 from user_profiles p
      where p.user_id = (select auth.uid()) and p.is_admin
    )
  );

create or replace function act_as_audit_append_only()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  raise exception 'act_as_audit is append-only (% refused)', tg_op
    using errcode = '42501';
end
$$;

-- A trigger function fires whether or not the caller may EXECUTE it, so the
-- grant is revoked from every API role (security-currency.md).
revoke all on function act_as_audit_append_only() from public, anon, authenticated;

drop trigger if exists act_as_audit_no_update_delete on act_as_audit;
create trigger act_as_audit_no_update_delete
  before update or delete on act_as_audit
  for each row execute function act_as_audit_append_only();

drop trigger if exists act_as_audit_no_truncate on act_as_audit;
create trigger act_as_audit_no_truncate
  before truncate on act_as_audit
  for each statement execute function act_as_audit_append_only();

create or replace function guard_user_profiles_is_admin()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if (tg_op = 'INSERT' and new.is_admin)
     or (tg_op = 'UPDATE' and new.is_admin is distinct from old.is_admin) then
    if current_user not in ('service_role', 'postgres', 'supabase_admin') then
      raise exception 'user_profiles.is_admin is server-managed'
        using errcode = '42501';
    end if;
  end if;
  return new;
end
$$;

revoke all on function guard_user_profiles_is_admin() from public, anon, authenticated;

drop trigger if exists user_profiles_guard_is_admin on user_profiles;
create trigger user_profiles_guard_is_admin
  before insert or update on user_profiles
  for each row execute function guard_user_profiles_is_admin();

create or replace function app_access()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(
    -- Every operand is non-null on purpose: `false or null` is null (the first
    -- draft let gated accounts through that way; caught in the rehearsal).
    -- The claim is the JSON boolean true, exactly as hasAppAccess() reads it.
    (select u.invited_at is null
            or coalesce((u.raw_app_meta_data -> 'pt_joined') = 'true'::jsonb, false)
       from auth.users u where u.id = auth.uid()),
    -- No auth row for an authenticated caller (a deleted account whose token
    -- has not expired): fail closed.
    false
  )
$$;

-- Public on purpose, with this reason: every RLS policy below calls it as the
-- querying role, so `authenticated` must be able to EXECUTE it, and it answers
-- only "may the CALLER use the app", from the caller's own auth row.
revoke all on function app_access() from public, anon;
grant execute on function app_access() to authenticated, service_role;

do $$
declare t record;
begin
  for t in
    select c.relname
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r', 'p') and c.relrowsecurity
    order by c.relname
  loop
    execute format('drop policy if exists pt_app_access on public.%I', t.relname);
    execute format(
      'create policy pt_app_access on public.%I as restrictive for all to authenticated '
      'using ((select public.app_access())) with check ((select public.app_access()))',
      t.relname
    );
  end loop;
end
$$;
