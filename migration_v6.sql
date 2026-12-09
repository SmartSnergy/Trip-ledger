-- Trip Ledger v6 migration — run in Supabase SQL Editor
-- Fixes: invite email enforcement, invite expiry, RLS indexes, private receipt photos

-- ── 1. Invite expiry ──────────────────────────────────────────────────────────
-- Existing pending invites get 7 days from now; new ones get 7 days by default.
alter table trip_invites add column if not exists
  expires_at timestamptz default now() + interval '7 days';

-- ── 2. Replace accept_trip_invite ─────────────────────────────────────────────
-- Now enforces: (a) invite not expired, (b) caller email matches invited_email.
create or replace function accept_trip_invite(p_token uuid)
returns text language plpgsql security definer set search_path = '' as $$
declare
  v_status       text;
  v_expires_at   timestamptz;
  v_invited_email text;
  v_caller_email  text;
begin
  select status, expires_at, invited_email
    into v_status, v_expires_at, v_invited_email
    from public.trip_invites where invite_token = p_token;
  if not found then return 'not_found'; end if;
  if v_status = 'accepted' then return 'already_accepted'; end if;
  if v_expires_at is not null and v_expires_at < now() then return 'expired'; end if;

  -- If targeted at a specific email, the caller must match it.
  if v_invited_email is not null then
    select email into v_caller_email from auth.users where id = auth.uid();
    if lower(coalesce(v_caller_email,'')) != lower(v_invited_email) then
      return 'wrong_user';
    end if;
  end if;

  update trip_invites
     set status = 'accepted', invited_user_id = auth.uid()
   where invite_token = p_token;
  return 'ok';
end;
$$;

-- ── 3. Performance indexes for RLS subqueries ─────────────────────────────────
create index if not exists idx_trips_user_id
  on trips(user_id);
create index if not exists idx_trip_invites_lookup
  on trip_invites(trip_id, invited_user_id, status);
create index if not exists idx_receipts_trip_id
  on receipts(trip_id);
create index if not exists idx_line_items_receipt_id
  on line_items(receipt_id);

-- ── 4. Make receipt-photos bucket private ─────────────────────────────────────
-- Photos are now served via signed URLs; existing public URLs stop working.
-- Frontend must call supabase.storage.from('receipt-photos').createSignedUrl(path, 3600).
update storage.buckets set public = false where id = 'receipt-photos';

-- ── 5. Fix storage policies: require auth ─────────────────────────────────────
-- Old photos_read had no auth check — anyone could read photos by guessing the path.
drop policy if exists "photos_read" on storage.objects;
create policy "photos_read" on storage.objects for select to authenticated
  using (bucket_id = 'receipt-photos' and auth.uid() is not null);

-- ── 6. Fix handle_new_user search_path (security definer hardening) ───────────
create or replace function handle_new_user()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.subscriptions (user_id, status, trial_ends_at)
  values (new.id, 'trial', now() + interval '3 days');
  return new;
end;
$$;

-- ── 7. Add TO authenticated to RLS policies ───────────────────────────────────
-- This makes access control explicit: anon role gets nothing.
drop policy if exists "trips_own"      on trips;
drop policy if exists "members_own"    on members;
drop policy if exists "receipts_own"   on receipts;
drop policy if exists "line_items_own" on line_items;
drop policy if exists "sub_read_own"   on subscriptions;

create policy "trips_own" on trips for all to authenticated
  using  ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

create policy "members_own" on members for all to authenticated
  using  (exists (select 1 from public.trips where trips.id = trip_id and trips.user_id = (select auth.uid())))
  with check (exists (select 1 from public.trips where trips.id = trip_id and trips.user_id = (select auth.uid())));

create policy "receipts_own" on receipts for all to authenticated
  using  (exists (select 1 from public.trips where trips.id = trip_id and trips.user_id = (select auth.uid())))
  with check (exists (select 1 from public.trips where trips.id = trip_id and trips.user_id = (select auth.uid())));

create policy "line_items_own" on line_items for all to authenticated
  using (exists (
    select 1 from public.receipts r
    join public.trips t on t.id = r.trip_id
    where r.id = receipt_id and t.user_id = (select auth.uid())
  ))
  with check (exists (
    select 1 from public.receipts r
    join public.trips t on t.id = r.trip_id
    where r.id = receipt_id and t.user_id = (select auth.uid())
  ));

create policy "sub_read_own" on subscriptions for select to authenticated
  using ((select auth.uid()) = user_id);
