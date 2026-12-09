-- Trip Ledger v9 — run after v8
-- Fixes: H5 (server-side subscription gate on writes), L2 (accept_invite race + anon)

-- ── 1. H5: has_access() — server-side subscription check ─────────────────────
create or replace function public.has_access()
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.subscriptions s
    where s.user_id = (select auth.uid())
      and (
        (s.status = 'trial'  and s.trial_ends_at > now())
        or
        (s.status = 'active' and coalesce(s.current_period_end, now() + interval '1 day') > now())
      )
  );
$$;

revoke execute on function public.has_access() from public, anon;
grant  execute on function public.has_access() to authenticated;

-- Gate write policies: owner writes require active subscription
-- Reads remain open so invitees can view shared trips
drop policy if exists "trips_own"      on trips;
drop policy if exists "members_own"    on members;
drop policy if exists "receipts_own"   on receipts;
drop policy if exists "line_items_own" on line_items;

create policy "trips_own" on trips for all to authenticated
  using  ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id and public.has_access());

create policy "members_own" on members for all to authenticated
  using  (exists (select 1 from public.trips t where t.id = trip_id and t.user_id = (select auth.uid())))
  with check (exists (select 1 from public.trips t where t.id = trip_id and t.user_id = (select auth.uid())) and public.has_access());

create policy "receipts_own" on receipts for all to authenticated
  using  (exists (select 1 from public.trips t where t.id = trip_id and t.user_id = (select auth.uid())))
  with check (exists (select 1 from public.trips t where t.id = trip_id and t.user_id = (select auth.uid())) and public.has_access());

create policy "line_items_own" on line_items for all to authenticated
  using (exists (select 1 from public.receipts r join public.trips t on t.id = r.trip_id where r.id = receipt_id and t.user_id = (select auth.uid())))
  with check (exists (select 1 from public.receipts r join public.trips t on t.id = r.trip_id where r.id = receipt_id and t.user_id = (select auth.uid())) and public.has_access());

-- ── 2. L2: Fix accept_trip_invite — race condition, anon burn, owner self-invite
create or replace function public.accept_trip_invite(p_token uuid)
returns text language plpgsql security definer set search_path = '' as $$
declare
  v_status        text;
  v_expires_at    timestamptz;
  v_invited_email text;
  v_trip_id       uuid;
  v_caller_email  text;
  v_rows_updated  int;
begin
  if auth.uid() is null then return 'unauthenticated'; end if;

  select status, expires_at, invited_email, trip_id
    into v_status, v_expires_at, v_invited_email, v_trip_id
    from public.trip_invites where invite_token = p_token;

  if not found then return 'not_found'; end if;

  if exists (select 1 from public.trips where id = v_trip_id and user_id = auth.uid()) then
    return 'owner';
  end if;

  if v_status = 'accepted' then return 'already_accepted'; end if;
  if v_expires_at is not null and v_expires_at < now() then return 'expired'; end if;

  if v_invited_email is not null then
    select email into v_caller_email from auth.users where id = auth.uid();
    if lower(v_caller_email) <> lower(v_invited_email) then return 'email_mismatch'; end if;
  end if;

  -- Atomic: only updates if status is still 'pending', closing the race window
  update public.trip_invites
     set status = 'accepted', invited_user_id = auth.uid()
   where invite_token = p_token and status = 'pending';

  get diagnostics v_rows_updated = row_count;
  if v_rows_updated = 0 then return 'already_accepted'; end if;

  return 'ok';
end;
$$;

revoke execute on function public.accept_trip_invite(uuid) from anon, public;
grant  execute on function public.accept_trip_invite(uuid) to authenticated;
