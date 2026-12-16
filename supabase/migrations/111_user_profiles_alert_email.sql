-- Where "Didn't arrive" bounce alerts go (2026-12-16).
--
-- The alert used to go to the account's sign-in email only. The studio
-- account signs in as a shared inbox nobody watches, so a client's mistyped
-- address could bounce with no one finding out. NULL keeps the old behavior
-- (the sign-in email), so existing rows need no backfill.
--
-- Read only by the owner (GET /api/account, RLS "Users can view own profile")
-- and by the webhook through the service role. No public reader selects it:
-- every public user_profiles read names its columns.

set lock_timeout = '5s';

alter table public.user_profiles
  add column if not exists alert_email text;

alter table public.user_profiles
  drop constraint if exists user_profiles_alert_email_shape;

alter table public.user_profiles
  add constraint user_profiles_alert_email_shape
  check (alert_email is null or (char_length(alert_email) <= 254 and alert_email ~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'));
