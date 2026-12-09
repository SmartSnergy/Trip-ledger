-- Trip Ledger v8 — URGENT: run immediately after v7
-- Fixes C1 (cross-tenant data exposure), H3 (invite forge), rate-limit table for H4

-- ── 1. trip_access() helper — breaks the RLS recursion loop and fixes C1 ──────
-- Uses security definer so it bypasses RLS internally (no infinite recursion).
-- Explicit schema prevents search_path injection.
create or replace function public.trip_access(p_trip uuid, p_write boolean default false)
returns boolean language sql stable security definer set search_path = '' as $$
  select
    -- caller is the trip owner
    exists (select 1 from public.trips t where t.id = p_trip and t.user_id = (select auth.uid()))
    or
    -- caller has an accepted invite; editors get write, viewers get read
    exists (
      select 1 from public.trip_invites ti
      where ti.trip_id = p_trip
        and ti.invited_user_id = (select auth.uid())
        and ti.status = 'accepted'
        and (not p_write or ti.role = 'editor')
    );
$$;

-- Only authenticated users may call this; anon gets nothing
revoke execute on function public.trip_access(uuid, boolean) from public, anon;
grant  execute on function public.trip_access(uuid, boolean) to authenticated;

-- ── 2. Fix trips_read (was broken by recursive policy loop) ──────────────────
drop policy if exists "trips_read" on trips;
create policy "trips_read" on trips for select to authenticated
  using (public.trip_access(id));

-- ── 3. Replace broken v7 shared policies with correct ones ───────────────────
-- v7 policies used unqualified `trip_id` which resolved to ti.trip_id (always true).
drop policy if exists "members_shared_read"       on members;
drop policy if exists "members_shared_write"      on members;
drop policy if exists "receipts_shared_read"      on receipts;
drop policy if exists "receipts_shared_write"     on receipts;
drop policy if exists "line_items_shared_read"    on line_items;
drop policy if exists "line_items_shared_write"   on line_items;

create policy "members_shared_read" on members for select to authenticated
  using (public.trip_access(trip_id));

create policy "members_shared_write" on members for all to authenticated
  using  (public.trip_access(trip_id, true))
  with check (public.trip_access(trip_id, true));

create policy "receipts_shared_read" on receipts for select to authenticated
  using (public.trip_access(trip_id));

create policy "receipts_shared_write" on receipts for all to authenticated
  using  (public.trip_access(trip_id, true))
  with check (public.trip_access(trip_id, true));

create policy "line_items_shared_read" on line_items for select to authenticated
  using (public.trip_access(
    (select r.trip_id from public.receipts r where r.id = receipt_id)
  ));

create policy "line_items_shared_write" on line_items for all to authenticated
  using (public.trip_access(
    (select r.trip_id from public.receipts r where r.id = receipt_id), true
  ))
  with check (public.trip_access(
    (select r.trip_id from public.receipts r where r.id = receipt_id), true
  ));

-- ── 4. H3: prevent owners forging accepted invites for victims ────────────────
-- Strip INSERT/UPDATE from the broad authenticated grant; re-grant only safe cols.
-- The accept_trip_invite function (security definer) still writes the rest.
revoke insert, update on public.trip_invites from authenticated, anon;
grant insert (trip_id, invited_email, role, expires_at) on public.trip_invites to authenticated;
grant update (invited_email, role, expires_at)          on public.trip_invites to authenticated;

-- ── 5. H4: per-user daily scan quota table ────────────────────────────────────
create table if not exists public.scan_usage (
  user_id uuid    not null references auth.users(id) on delete cascade,
  day     date    not null default current_date,
  n       integer not null default 0,
  primary key (user_id, day)
);
-- No RLS policies: service role only (parse-receipt uses service role key)
alter table public.scan_usage enable row level security;

create or replace function public.bump_scan(p_user uuid, p_limit int)
returns boolean language sql security definer set search_path = '' as $$
  insert into public.scan_usage (user_id, day, n)
  values (p_user, current_date, 1)
  on conflict (user_id, day) do update set n = public.scan_usage.n + 1
  returning public.scan_usage.n <= p_limit;
$$;

revoke execute on function public.bump_scan(uuid, int) from public, anon, authenticated;

-- ── 6. trip_invites constraints (H3 / M6) ────────────────────────────────────
alter table public.trip_invites
  drop constraint if exists trip_invites_status_chk,
  drop constraint if exists trip_invites_role_chk;

alter table public.trip_invites
  add constraint trip_invites_status_chk check (status in ('pending','accepted','expired')),
  add constraint trip_invites_role_chk   check (role   in ('viewer','editor'));

-- Default new invites to viewer (safer than editor)
alter table public.trip_invites alter column role set default 'viewer';

-- ── 7. members email constraint (H1 partial) ─────────────────────────────────
alter table public.members
  drop constraint if exists members_email_chk;
alter table public.members
  add constraint members_email_chk
    check (email is null or email ~ '^[^\s@"''<>&]+@[^\s@"''<>&]+\.[^\s@"''<>&]+$');
