-- Trip Ledger v7 migration — run in Supabase SQL Editor after v6
-- Fixes: trial auto-expiry cron, scoped storage paths, invite role enforcement

-- ── 1. Auto-expire trials (pg_cron if available, else skipped) ────────────────
-- Free-tier Supabase has no pg_cron; parse-receipt already checks trial_ends_at
-- at request time so this is an optional belt-and-suspenders sweep.
do $$
begin
  if exists (select 1 from information_schema.schemata where schema_name = 'cron') then
    perform cron.schedule(
      'expire-trials',
      '0 * * * *',
      $cron$
        update public.subscriptions
           set status = 'expired'
         where status = 'trial'
           and trial_ends_at < now();
      $cron$
    );
  end if;
end $$;

-- ── 2. Scope storage write/delete to the caller's user_id prefix ─────────────
-- Frontend must upload to '{user_id}/receipt-{timestamp}-{rand}.ext' paths.
-- (The uploadReceiptPhoto helper in index.html must prepend `${user.id}/`.)
drop policy if exists "photos_write"  on storage.objects;
drop policy if exists "photos_delete" on storage.objects;
drop policy if exists "photos_read"   on storage.objects;

create policy "photos_write" on storage.objects for insert to authenticated
  with check (
    bucket_id = 'receipt-photos'
    and (storage.foldername(name))[1] = (select auth.uid()::text)
  );

create policy "photos_delete" on storage.objects for delete to authenticated
  using (
    bucket_id = 'receipt-photos'
    and (storage.foldername(name))[1] = (select auth.uid()::text)
  );

create policy "photos_read" on storage.objects for select to authenticated
  using (
    bucket_id = 'receipt-photos'
    and (storage.foldername(name))[1] = (select auth.uid()::text)
  );

-- ── 3. Invite role enforcement: viewer=read-only, editor=read+write ───────────
drop policy if exists "members_access"    on members;
drop policy if exists "receipts_access"   on receipts;
drop policy if exists "line_items_access" on line_items;

create policy "members_shared_read" on members for select to authenticated
  using (exists (
    select 1 from public.trips t
    join public.trip_invites ti on ti.trip_id = t.id
    where t.id = trip_id
      and ti.invited_user_id = (select auth.uid())
      and ti.status = 'accepted'
  ));

create policy "members_shared_write" on members for all to authenticated
  using (exists (
    select 1 from public.trips t
    join public.trip_invites ti on ti.trip_id = t.id
    where t.id = trip_id
      and ti.invited_user_id = (select auth.uid())
      and ti.status = 'accepted'
      and ti.role = 'editor'
  ))
  with check (exists (
    select 1 from public.trips t
    join public.trip_invites ti on ti.trip_id = t.id
    where t.id = trip_id
      and ti.invited_user_id = (select auth.uid())
      and ti.status = 'accepted'
      and ti.role = 'editor'
  ));

create policy "receipts_shared_read" on receipts for select to authenticated
  using (exists (
    select 1 from public.trips t
    join public.trip_invites ti on ti.trip_id = t.id
    where t.id = trip_id
      and ti.invited_user_id = (select auth.uid())
      and ti.status = 'accepted'
  ));

create policy "receipts_shared_write" on receipts for all to authenticated
  using (exists (
    select 1 from public.trips t
    join public.trip_invites ti on ti.trip_id = t.id
    where t.id = trip_id
      and ti.invited_user_id = (select auth.uid())
      and ti.status = 'accepted'
      and ti.role = 'editor'
  ))
  with check (exists (
    select 1 from public.trips t
    join public.trip_invites ti on ti.trip_id = t.id
    where t.id = trip_id
      and ti.invited_user_id = (select auth.uid())
      and ti.status = 'accepted'
      and ti.role = 'editor'
  ));

create policy "line_items_shared_read" on line_items for select to authenticated
  using (exists (
    select 1 from public.receipts r
    join public.trips t on t.id = r.trip_id
    join public.trip_invites ti on ti.trip_id = t.id
    where r.id = receipt_id
      and ti.invited_user_id = (select auth.uid())
      and ti.status = 'accepted'
  ));

create policy "line_items_shared_write" on line_items for all to authenticated
  using (exists (
    select 1 from public.receipts r
    join public.trips t on t.id = r.trip_id
    join public.trip_invites ti on ti.trip_id = t.id
    where r.id = receipt_id
      and ti.invited_user_id = (select auth.uid())
      and ti.status = 'accepted'
      and ti.role = 'editor'
  ))
  with check (exists (
    select 1 from public.receipts r
    join public.trips t on t.id = r.trip_id
    join public.trip_invites ti on ti.trip_id = t.id
    where r.id = receipt_id
      and ti.invited_user_id = (select auth.uid())
      and ti.status = 'accepted'
      and ti.role = 'editor'
  ));
