-- The original audit table used UUID for admin_id, but the sandbox local
-- admin identity is the text value "local-admin". Remove the UUID FK before
-- changing the column type so existing audit rows are preserved.
alter table if exists public.impersonation_audit_log
  drop constraint if exists impersonation_audit_log_admin_id_fkey;

alter table if exists public.impersonation_audit_log
  alter column admin_id type text using admin_id::text;

-- target_user_id remains a UUID because Supabase test users have real UUIDs.
