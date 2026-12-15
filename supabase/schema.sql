-- ============================================================
-- TRUELEDGER — Hardened Supabase Database Schema & RLS Policies
-- Safe to re-run idempotently in Supabase SQL Editor.
-- ============================================================

-- 1. Required Extensions
create extension if not exists "pgcrypto";

-- 2. User Profiles Table (Synced with Supabase Auth)
create table if not exists public.user_profiles (
  id uuid references auth.users(id) on delete cascade primary key,
  email text,
  full_name text check (full_name is null or char_length(full_name) <= 80),
  avatar_url text check (avatar_url is null or char_length(avatar_url) <= 500),
  role text not null default 'user' check (role in ('user', 'admin')),
  currency text not null default 'USD' check (currency ~ '^[A-Z]{3}$'),
  monthly_budget numeric not null default 0 check (monthly_budget >= 0),
  pin_configured boolean not null default false,
  tl_onboarded boolean not null default false,
  auto_lock_minutes integer not null default 3 check (auto_lock_minutes between 0 and 120),
  created_at timestamptz default timezone('utc'::text, now()) not null,
  updated_at timestamptz default timezone('utc'::text, now()) not null
);

-- Force strict Row Level Security (even for table owners / postgrest)
alter table public.user_profiles enable row level security;
alter table public.user_profiles force row level security;

-- Revoke anonymous & public access; grant minimal privileges to authenticated users
revoke all on public.user_profiles from anon, public;
grant select, insert, update on public.user_profiles to authenticated;

drop policy if exists "Users can view their own profile" on public.user_profiles;
create policy "Users can view their own profile"
  on public.user_profiles for select
  to authenticated
  using ((select auth.uid()) = id);

drop policy if exists "Users can insert their own profile" on public.user_profiles;
create policy "Users can insert their own profile"
  on public.user_profiles for insert
  to authenticated
  with check ((select auth.uid()) = id and role = 'user');

drop policy if exists "Users can update their own profile" on public.user_profiles;
create policy "Users can update their own profile"
  on public.user_profiles for update
  to authenticated
  using ((select auth.uid()) = id)
  with check ((select auth.uid()) = id);

-- Server-side Trigger: Lock immutable columns (id, email, role) & stamp updated_at
-- Uses fixed search_path to prevent search_path hijacking in SECURITY DEFINER.
create or replace function public.protect_user_profile()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  jwt_email text;
  app_role text;
begin
  jwt_email := pg_catalog.lower(coalesce(auth.jwt() ->> 'email', ''));
  app_role := pg_catalog.lower(coalesce(auth.jwt() -> 'app_metadata' ->> 'role', ''));

  if tg_op = 'INSERT' then
    new.email := coalesce(nullif(jwt_email, ''), pg_catalog.lower(new.email));
    if app_role = 'admin' then
      new.role := 'admin';
    else
      new.role := 'user';
    end if;
    new.created_at := coalesce(new.created_at, pg_catalog.timezone('utc'::text, now()));
    new.updated_at := pg_catalog.timezone('utc'::text, now());
    return new;
  end if;

  -- UPDATE: prevent changing id, email, created_at, or escalating role
  new.id := old.id;
  new.email := old.email;
  new.created_at := old.created_at;
  if new.role is distinct from old.role and app_role <> 'admin' then
    new.role := old.role;
  end if;
  new.updated_at := pg_catalog.timezone('utc'::text, now());
  return new;
end;
$$;

drop trigger if exists on_user_profile_role_guard on public.user_profiles;
drop trigger if exists on_user_profile_protect on public.user_profiles;
create trigger on_user_profile_protect
  before insert or update on public.user_profiles
  for each row execute procedure public.protect_user_profile();

-- 3. Encrypted User Vaults (Zero-Knowledge AES-256-GCM Cloud Backup)
-- Only client-side encrypted AES-256-GCM ciphertext is permitted; plaintext is rejected.
create table if not exists public.user_vaults (
  id uuid default gen_random_uuid() primary key,
  user_id uuid references auth.users(id) on delete cascade not null unique,
  encrypted_data jsonb not null,
  vault_version integer not null default 2 check (vault_version between 1 and 10),
  client_updated_at timestamptz default timezone('utc'::text, now()) not null,
  created_at timestamptz default timezone('utc'::text, now()) not null,
  updated_at timestamptz default timezone('utc'::text, now()) not null,
  constraint chk_vault_ciphertext check (
    encrypted_data ? 'cipher'
    and encrypted_data ? 'iv'
    and encrypted_data ? 'salt'
    and encrypted_data ? 'data'
    and encrypted_data ->> 'cipher' = 'AES-256-GCM'
  ),
  constraint chk_vault_size check (pg_column_size(encrypted_data) <= 2097152)
);

alter table public.user_vaults enable row level security;
alter table public.user_vaults force row level security;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'chk_vault_ciphertext') then
    alter table public.user_vaults add constraint chk_vault_ciphertext check (
      encrypted_data ? 'cipher'
      and encrypted_data ? 'iv'
      and encrypted_data ? 'salt'
      and encrypted_data ? 'data'
      and encrypted_data ->> 'cipher' = 'AES-256-GCM'
    ) not valid;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'chk_vault_size') then
    alter table public.user_vaults add constraint chk_vault_size check (pg_column_size(encrypted_data) <= 2097152) not valid;
  end if;
end $$;

revoke all on public.user_vaults from anon, public;
grant select, insert, update, delete on public.user_vaults to authenticated;

drop policy if exists "Users can view only their own encrypted vault" on public.user_vaults;
create policy "Users can view only their own encrypted vault"
  on public.user_vaults for select
  to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists "Users can insert their own encrypted vault" on public.user_vaults;
create policy "Users can insert their own encrypted vault"
  on public.user_vaults for insert
  to authenticated
  with check ((select auth.uid()) = user_id);

drop policy if exists "Users can update their own encrypted vault" on public.user_vaults;
create policy "Users can update their own encrypted vault"
  on public.user_vaults for update
  to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

drop policy if exists "Users can delete their own encrypted vault" on public.user_vaults;
create policy "Users can delete their own encrypted vault"
  on public.user_vaults for delete
  to authenticated
  using ((select auth.uid()) = user_id);

-- 4. Cloud Transactions Table (Optional Granular Sync)
create table if not exists public.cloud_transactions (
  id text not null check (char_length(id) between 1 and 64),
  user_id uuid references auth.users(id) on delete cascade not null,
  type text not null check (type in ('expense', 'income', 'transfer')),
  amount numeric not null check (amount >= 0),
  description text not null check (char_length(description) <= 240),
  category text default 'Other' check (char_length(category) <= 64),
  account_name text default 'Bank' check (char_length(account_name) <= 64),
  to_account_name text check (to_account_name is null or char_length(to_account_name) <= 64),
  date date not null default current_date,
  upi_ref text check (upi_ref is null or char_length(upi_ref) <= 64),
  payment_app text check (payment_app is null or char_length(payment_app) <= 32),
  note text check (note is null or char_length(note) <= 500),
  created_at timestamptz default timezone('utc'::text, now()) not null,
  updated_at timestamptz default timezone('utc'::text, now()) not null,
  primary key (user_id, id)
);

alter table public.cloud_transactions enable row level security;
alter table public.cloud_transactions force row level security;

revoke all on public.cloud_transactions from anon, public;
grant select, insert, update, delete on public.cloud_transactions to authenticated;

drop policy if exists "Users can view only their own cloud transactions" on public.cloud_transactions;
create policy "Users can view only their own cloud transactions"
  on public.cloud_transactions for select
  to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists "Users can insert their own cloud transactions" on public.cloud_transactions;
create policy "Users can insert their own cloud transactions"
  on public.cloud_transactions for insert
  to authenticated
  with check ((select auth.uid()) = user_id);

drop policy if exists "Users can update their own cloud transactions" on public.cloud_transactions;
create policy "Users can update their own cloud transactions"
  on public.cloud_transactions for update
  to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

drop policy if exists "Users can delete their own cloud transactions" on public.cloud_transactions;
create policy "Users can delete their own cloud transactions"
  on public.cloud_transactions for delete
  to authenticated
  using ((select auth.uid()) = user_id);

-- Shared trigger: protect user_id ownership & maintain updated_at on vaults & transactions
create or replace function public.protect_owned_row()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    new.user_id := auth.uid();
    new.created_at := coalesce(new.created_at, pg_catalog.timezone('utc'::text, now()));
    new.updated_at := pg_catalog.timezone('utc'::text, now());
    return new;
  end if;

  new.id := old.id;
  new.user_id := old.user_id;
  new.created_at := old.created_at;
  new.updated_at := pg_catalog.timezone('utc'::text, now());
  return new;
end;
$$;

drop trigger if exists on_user_vaults_protect on public.user_vaults;
create trigger on_user_vaults_protect
  before insert or update on public.user_vaults
  for each row execute procedure public.protect_owned_row();

drop trigger if exists on_cloud_transactions_protect on public.cloud_transactions;
create trigger on_cloud_transactions_protect
  before insert or update on public.cloud_transactions
  for each row execute procedure public.protect_owned_row();

-- 5. Provision user_profile upon Auth signup (preserves NULL full_name for Email signups so UI asks user's name)
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.user_profiles (id, email, full_name, avatar_url, role)
  values (
    new.id,
    pg_catalog.lower(new.email),
    coalesce(nullif(new.raw_user_meta_data ->> 'full_name', ''), nullif(new.raw_user_meta_data ->> 'name', '')),
    coalesce(new.raw_user_meta_data ->> 'avatar_url', new.raw_user_meta_data ->> 'picture', ''),
    case when pg_catalog.lower(coalesce(new.raw_app_meta_data ->> 'role', '')) = 'admin' then 'admin' else 'user' end
  )
  on conflict (id) do update set
    role = case when pg_catalog.lower(coalesce(excluded.raw_app_meta_data ->> 'role', '')) = 'admin' then 'admin' else public.user_profiles.role end;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute procedure public.handle_new_user();

-- 6. High-speed Indexes
create index if not exists idx_user_vaults_user_id on public.user_vaults(user_id);
create index if not exists idx_cloud_tx_user_date on public.cloud_transactions(user_id, date desc);
create index if not exists idx_cloud_tx_user_category on public.cloud_transactions(user_id, category);
create index if not exists idx_cloud_tx_user_upiref on public.cloud_transactions(user_id, upi_ref);
