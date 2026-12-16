-- Sharing history with delivery status, 2026-12-11.
--
-- Mason: "Is there a way to see with whom you shared a gallery and when? ...
-- It's nice to be able to confirm that I sent it to the right people."
--
-- email_sends already records every gallery email (recipients, subject, time,
-- the rendered body), but its `status` is only "Resend accepted the call". A
-- mistyped address looks exactly like a delivered one. Measured the same day:
-- 2 of the last 100 emails on the shared Resend account bounced and 1 was
-- suppressed, all three typos of a real address.
--
-- So a gallery email now goes out as ONE EMAIL PER RECIPIENT (which also stops
-- clients seeing each other's addresses), and each gets a row here. The Resend
-- webhook (/api/webhooks/resend) moves `status` forward from delivery events,
-- matched by the `pt_delivery` tag carrying this row's id (resend_id is the
-- fallback). Sends before this migration have no rows; the history shows their
-- recipients from email_sends.recipients as plain "Sent".
--
-- Server-only, like sps_connections: RLS on, no policies, no grants to the API
-- roles. Every reader is a route that filters by user_id itself.
--
-- Additive: one new table, nothing existing changes. Apply before the code
-- that writes it deploys.
set lock_timeout = '5s';

create table if not exists email_send_recipients (
  id uuid primary key default gen_random_uuid(),
  send_id uuid not null references email_sends(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  email text not null,
  -- Resend's id for this one email. Null until Resend accepts it, and forever
  -- when the send failed before Resend answered.
  resend_id text,
  status text not null default 'sending',
  status_at timestamptz not null default now(),
  -- Resend's own words for a bounce or failure ("Mailbox does not exist").
  -- Shown to the owner; never a credential.
  detail text,
  -- Set once, by whichever webhook call moved the row into a failed state and
  -- then emailed the owner about it. Makes the alert at-most-once.
  alerted_at timestamptz,
  created_at timestamptz not null default now(),
  constraint email_send_recipients_status_chk check (
    status in ('sending', 'sent', 'delayed', 'delivered', 'bounced', 'complained', 'suppressed', 'failed')
  )
);

create index if not exists email_send_recipients_send_idx on email_send_recipients (send_id);
create unique index if not exists email_send_recipients_resend_idx
  on email_send_recipients (resend_id) where resend_id is not null;

alter table email_send_recipients enable row level security;
revoke all on email_send_recipients from anon, authenticated;

comment on table email_send_recipients is
  'One row per recipient of a gallery email (since 2026-12-11), with Resend delivery status. Written by /api/emails/send and /api/webhooks/resend only.';
