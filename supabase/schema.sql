-- RoadEye cloud schema.
-- Run this once in Supabase → SQL Editor → New query → Run.
-- Safe to run again: everything is guarded with IF NOT EXISTS / OR REPLACE.

/* ---------------------------------------------------------------- profiles */
create table if not exists public.profiles (
  id uuid primary key references auth.users on delete cascade,
  is_admin boolean not null default false,
  created_at timestamptz not null default now()
);

alter table public.profiles enable row level security;

drop policy if exists "read own profile" on public.profiles;
create policy "read own profile" on public.profiles
  for select to authenticated using (auth.uid() = id);

-- Helper used by the threat policies. SECURITY DEFINER so it can read
-- profiles without hitting RLS recursion.
create or replace function public.is_admin(uid uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce((select is_admin from public.profiles where id = uid), false);
$$;

/* ---------------------------------------------------------------- threats */
-- Shared driver map. Only the owner (is_admin) can write to it.
create table if not exists public.threats (
  id text primary key check (char_length(id) between 1 and 64),
  type text not null check (type in ('radar', 'laser', 'police', 'checkpoint', 'hazard', 'accident')),
  label text not null default 'Threat' check (char_length(label) <= 60),
  lat double precision not null check (lat between -90 and 90),
  lng double precision not null check (lng between -180 and 180),
  radius integer not null default 150 check (radius between 30 and 1000),
  created timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  created_by uuid references auth.users on delete set null
);

create index if not exists threats_created_idx on public.threats (created desc);

alter table public.threats enable row level security;

drop policy if exists "signed-in drivers read the shared map" on public.threats;
create policy "signed-in drivers read the shared map" on public.threats
  for select to authenticated using (true);

drop policy if exists "admins add threats" on public.threats;
create policy "admins add threats" on public.threats
  for insert to authenticated with check (public.is_admin(auth.uid()));

drop policy if exists "admins edit threats" on public.threats;
create policy "admins edit threats" on public.threats
  for update to authenticated
  using (public.is_admin(auth.uid()))
  with check (public.is_admin(auth.uid()));

drop policy if exists "admins remove threats" on public.threats;
create policy "admins remove threats" on public.threats
  for delete to authenticated using (public.is_admin(auth.uid()));

/* --------------------------------------------------------- user settings */
create table if not exists public.user_settings (
  user_id uuid primary key references auth.users on delete cascade,
  sound boolean not null default true,
  vibrate boolean not null default true,
  ahead_only boolean not null default true,
  wake boolean not null default true,
  updated_at timestamptz not null default now()
);

alter table public.user_settings enable row level security;

drop policy if exists "own settings" on public.user_settings;
create policy "own settings" on public.user_settings
  for all to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

/* ------------------------------------------------------------ new account */
-- Every signup gets a profile. The first account becomes the map owner.
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (id, is_admin)
  values (new.id, not exists (select 1 from public.profiles where is_admin))
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

/* -------------------------------------------------------------------------
   Owner checklist after running this:

   1. Already signed up before running the script? Claim ownership with:
        insert into public.profiles (id, is_admin)
        select id, true from auth.users order by created_at limit 1
        on conflict (id) do update set is_admin = true;

   2. Supabase → Authentication → URL Configuration:
        Site URL      = https://alexk09-dev.github.io/roadeye/
        Redirect URLs = https://alexk09-dev.github.io/roadeye/
                        http://localhost:5180/
      (needed for magic links, password resets and email confirmation)

   3. Supabase → Authentication → Sign In / Providers → Email:
        "Confirm email" can stay ON. Turn it OFF if you want signup to log
        straight in without clicking a link.

   4. Copy the Project URL + anon public key into driver-radar/config.js.
   ------------------------------------------------------------------------- */