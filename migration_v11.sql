-- Trip Ledger / Tribu v11 — run after v10
-- Implements: plans catalog, entitlements, scan_log, profiles, entitlement resolution

-- ── 1. Plans catalog ──────────────────────────────────────────────────────────
create table if not exists public.plans (
  id               text primary key,
  kind             text not null check (kind in ('free','pass','topup','annual')),
  price_cents      int  not null,   -- gross EUR cents incl. 19% VAT
  scan_cap         int  not null,
  duration_days    int,             -- 30 for pass, 365 for annual, null for topup/free
  stripe_price_id  text,
  active           boolean not null default true,
  display_order    int not null default 0
);

insert into public.plans (id, kind, price_cents, scan_cap, duration_days, active, display_order) values
  ('free_first_trip', 'free',   0,    50,  null, true, 0),
  ('trip_pass_s',     'pass',   300,  50,  30,   true, 1),   -- €3 / 50 scans
  ('trip_pass_m',     'pass',   600,  150, 30,   true, 2),   -- €6 / 150 scans  ← active default
  ('trip_pass_l',     'pass',   1000, 300, 30,   true, 3),   -- €10 / 300 scans ← best value
  ('topup_50',        'topup',  200,  50,  null, true, 4),   -- €2 / +50 scans
  ('annual',          'annual', 2500, 1000, 365, true, 5)    -- €25 / 1000 scans/year
on conflict (id) do nothing;

-- ── 2. Profiles (free_trip_used flag) ────────────────────────────────────────
create table if not exists public.profiles (
  id              uuid primary key references auth.users(id) on delete cascade,
  free_trip_used  boolean not null default false,
  created_at      timestamptz default now()
);

-- Auto-create profile row on new user
create or replace function public.handle_new_profile()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (id) values (new.id) on conflict do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created_profile on auth.users;
create trigger on_auth_user_created_profile
  after insert on auth.users
  for each row execute function public.handle_new_profile();

-- Backfill any existing users who don't have a profile row yet
insert into public.profiles (id)
  select id from auth.users
  on conflict (id) do nothing;

alter table public.profiles enable row level security;
create policy "profiles_own" on public.profiles for all to authenticated
  using  ((select auth.uid()) = id)
  with check ((select auth.uid()) = id);

-- ── 3. Entitlements ───────────────────────────────────────────────────────────
create table if not exists public.entitlements (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users(id) on delete cascade,
  trip_id     uuid references public.trips(id) on delete set null,  -- null = annual
  plan_id     text not null references public.plans(id),
  scans_cap   int  not null,
  scans_used  int  not null default 0,
  starts_at   timestamptz not null default now(),
  expires_at  timestamptz,
  status      text not null default 'active' check (status in ('active','expired','refunded','canceled')),
  stripe_ref  text,   -- checkout session id or subscription id
  created_at  timestamptz default now()
);

create index if not exists entitlements_user_trip on public.entitlements (user_id, trip_id, status);
create index if not exists entitlements_user_annual on public.entitlements (user_id, plan_id, status);

alter table public.entitlements enable row level security;
-- Users read their own; writes only via service role (Edge Functions)
create policy "entitlements_read_own" on public.entitlements for select to authenticated
  using ((select auth.uid()) = user_id);

-- ── 4. Scan log ───────────────────────────────────────────────────────────────
create table if not exists public.scan_log (
  id               uuid primary key default gen_random_uuid(),
  user_id          uuid references auth.users(id) on delete set null,
  trip_id          uuid references public.trips(id) on delete set null,
  entitlement_id   uuid references public.entitlements(id) on delete set null,
  model            text,
  input_tokens     int,
  output_tokens    int,
  success          boolean,
  fallback_used    boolean default false,
  created_at       timestamptz default now()
);

alter table public.scan_log enable row level security;
create policy "scan_log_read_own" on public.scan_log for select to authenticated
  using ((select auth.uid()) = user_id);

-- ── 5. Entitlement resolution + atomic use ────────────────────────────────────
-- Returns: entitlement row id if a scan is allowed, null otherwise.
-- Also handles auto-creating the free first trip entitlement.
-- p_organizer: the trip owner's user_id
-- p_trip: the trip being scanned
create or replace function public.resolve_and_use_scan(
  p_organizer uuid,
  p_trip      uuid
)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_ent_id uuid;
begin
  -- 1. Active annual with scans left
  update public.entitlements
     set scans_used = scans_used + 1
   where id = (
     select id from public.entitlements
      where user_id   = p_organizer
        and plan_id   = 'annual'
        and status    = 'active'
        and (expires_at is null or expires_at > now())
        and scans_used < scans_cap
      order by expires_at desc nulls last
      limit 1
   )
     and scans_used < scans_cap   -- re-check in UPDATE to close race
  returning id into v_ent_id;

  if v_ent_id is not null then return v_ent_id; end if;

  -- 2. Active trip pass with scans left
  update public.entitlements
     set scans_used = scans_used + 1
   where id = (
     select id from public.entitlements
      where user_id   = p_organizer
        and trip_id   = p_trip
        and status    = 'active'
        and (expires_at is null or expires_at > now())
        and scans_used < scans_cap
      order by expires_at desc nulls last
      limit 1
   )
     and scans_used < scans_cap
  returning id into v_ent_id;

  if v_ent_id is not null then return v_ent_id; end if;

  -- 3. Free first trip (auto-create once per user)
  if exists (
    select 1 from public.profiles where id = p_organizer and free_trip_used = false
  ) then
    -- Mark used + create entitlement atomically
    update public.profiles set free_trip_used = true where id = p_organizer;

    insert into public.entitlements (user_id, trip_id, plan_id, scans_cap, scans_used)
      values (p_organizer, p_trip, 'free_first_trip', 50, 1)
    returning id into v_ent_id;

    return v_ent_id;
  end if;

  -- 4. No entitlement → return null (caller returns 402)
  return null;
end;
$$;

revoke execute on function public.resolve_and_use_scan(uuid, uuid) from public, anon, authenticated;
-- Only service role (Edge Functions) may call this.

-- ── 6. Expire stale entitlements (safe to run any time) ───────────────────────
create or replace function public.expire_entitlements()
returns void language sql security definer set search_path = '' as $$
  update public.entitlements
     set status = 'expired'
   where status = 'active'
     and expires_at is not null
     and expires_at < now();
$$;

-- ── 7. Helper: get scan status for a trip (used by UI) ───────────────────────
-- Returns scans_used, scans_cap, expires_at for the active entitlement on a trip.
create or replace function public.trip_scan_status(p_trip uuid)
returns table(scans_used int, scans_cap int, expires_at timestamptz, plan_id text)
language sql stable security definer set search_path = '' as $$
  -- Prefer annual, then trip pass, then free
  select e.scans_used, e.scans_cap, e.expires_at, e.plan_id
  from public.entitlements e
  join public.trips t on t.id = p_trip
  where e.user_id = t.user_id
    and e.status = 'active'
    and (e.expires_at is null or e.expires_at > now())
    and (e.trip_id = p_trip or e.plan_id = 'annual')
  order by (e.plan_id = 'annual') desc, e.expires_at asc nulls last
  limit 1;
$$;

grant execute on function public.trip_scan_status(uuid) to authenticated;
