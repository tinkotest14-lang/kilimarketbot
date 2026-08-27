create table if not exists public.impersonation_sessions (
  admin_key text primary key,
  original_admin_id text not null,
  impersonated_user_id uuid not null references auth.users(id) on delete cascade,
  target_name text not null,
  session_id uuid not null unique,
  started_at timestamptz not null default now(),
  expires_at timestamptz not null
);

alter table public.impersonation_sessions enable row level security;