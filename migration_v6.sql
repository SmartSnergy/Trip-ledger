-- Trip Ledger v6 migration — run in Supabase SQL Editor
-- Fixes: invite email enforcement, invite expiry, RLS indexes, private receipt photos

-- ── 1. Invite expiry ──────────────────────────────────────────────────────────
-- Existing pending invites get 7 days from now; new ones get 7 days by default.
alter table trip_invites add column if not exists
  expires_at timestamptz default now() + interval '7 days';

-- ── 2. Replace accept_trip_invite ─────────────────────────────────────────────
-- Now enforces: (a) invite not expired, (b) caller email matches invited_email.
create or replace function accept_trip_invite(p_token uuid)
returns text language plpgsql security definer as $$
declare
  v_invite      trip_invites%rowtype;
  v_caller_email text;
begin
  select * into v_invite from trip_invites where invite_token = p_token;
  if not found then return 'not_found'; end if;
  if v_invite.status = 'accepted' then return 'already_accepted'; end if;
  if v_invite.expires_at is not null and v_invite.expires_at < now() then return 'expired'; end if;

  -- If targeted at a specific email, the caller must match it.
  if v_invite.invited_email is not null then
    select email into v_caller_email from auth.users where id = auth.uid();
    if lower(coalesce(v_caller_email,'')) != lower(v_invite.invited_email) then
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
