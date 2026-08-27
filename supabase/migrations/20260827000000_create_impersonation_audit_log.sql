create table if not exists public.impersonation_audit_log (
  id uuid primary key default gen_random_uuid(),
  admin_id uuid not null,
  target_user_id uuid not null,
  action text not null,
  session_id text,
  created_at timestamptz not null default now()
);

alter table public.impersonation_audit_log enable row level security;

create policy "Admins can read impersonation audit log"
  on public.impersonation_audit_log for select
  to authenticated
  using ((auth.jwt() ->> 'email') = 'admin@market.com');

create policy "Admins can insert impersonation audit log"
  on public.impersonation_audit_log for insert
  to authenticated
  with check ((auth.jwt() ->> 'email') = 'admin@market.com');