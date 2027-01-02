# Pixeltrunk Ops — alpha access, metering, and cost automation

Built 2026-08-10. Everything here shipped verified; history in `tasks/todo.md`
("Alpha access + ops.pixeltrunk.com" and the feedback rounds).

## Access model

- **Signup is invitation-only.** Public Supabase signups are DISABLED at the
  project level (sps-prism dashboard toggle); the ONLY door is
  `/api/auth/signup`, and its lock is the
  **`allowed_signups`** table (migration 037). Fail-closed: no row → 403.
- **Signup proves the email before it grants anything (since 2026-11-29).** It used
  to create the account confirmed with the password typed on the form, so an
  invited address belonged to whoever typed it first. Now:
  1. `/signup` asks for email + name only. `POST /api/auth/signup` checks the
     invite, then `admin.generateLink({type:"invite"})` creates (or re-issues) an
     UNCONFIRMED account with NO password and returns a one-time token; nothing is
     sent by Supabase. Rate-limited per address+IP AND per address alone (scope
     `signup`), because each request also voids the previous link.
  2. `sendSignupConfirmEmail` (`src/lib/emails/confirm-signup.ts`, same shell as the
     invite) mails `https://app.pixeltrunk.com/signup/confirm?token_hash=…&type=invite`.
     Outside local development a missing `RESEND_API_KEY` is a refusal, never a log line.
  3. `/signup/confirm` verifies the token ONLY on submit (mail scanners pre-fetch
     links), calls `POST /api/auth/signup/complete` (session must be confirmed and
     still on the allowlist; stamps `joined_at` conditionally, sends the admin
     notice), and only then sets the password. 403 there signs the session out.
  - Links last 1 hour (`mailer_otp_exp` 3600), work once, and a newer one voids an
    older one (all measured on production 2026-11-29 with a throwaway user).
  - **Access is a membership gate, not account deletion** (`src/lib/auth/app-access.ts`).
    Opening the link CONFIRMS the account and hands out a session before anyone
    checks the invite, so "confirmed" proves nothing. An account with
    `invited_at` (Supabase stamps it on every account `generateLink` invite makes;
    0 of the 3 older accounts have it) has NO access until `/complete` sets
    `app_metadata.pt_joined` (service-key only), which it does only after stamping
    `joined_at` on a standing invite. The proxy sends such a session's pages to
    `/signup/confirm` (which can finish while the invite stands) and 403s its API
    calls; `getAuthUser` refuses it too. So **revoking an unused invite only
    deletes the row**: nothing to chase, no account is ever deleted (an account
    that made a gallery cannot be deleted anyway: `events.user_id` has no ON
    DELETE). A confirmed-but-unjoined account that signs up again gets a
    magic link (`type=magiclink`) to finish. Forgot-password also skips
    unconfirmed accounts and invite-made accounts whose invite is gone.
    **The same gate holds at the database** (migration 104): every RLS table in
    `public` carries a RESTRICTIVE policy `pt_app_access` calling `app_access()`
    (reads `auth.users`, never the JWT), so a gated session cannot write or read
    through PostgREST with the public key either. **A new table needs that policy
    too** (re-run the migration's DO block). Rehearsed on production in a
    rolled-back block before applying: gated insert refused 42501, joined insert
    ok, older account still sees its 1,474 events, 48 policies on 48 tables. The
    five routes that read the session themselves (Stripe checkout/portal,
    account/subscription, retry-processing, admin/batch-thumbnails) check
    `hasAppAccess` too, because on the marketing host `/api/*` skips the proxy.
    Accounts created through Supabase's dashboard "Invite user" also carry
    `invited_at` and are gated until they finish here.
  - A self-service email change still needs confirmation on this project
    (measured 2026-11-29: `new_email` pending, address unchanged), despite
    `mailer_autoconfirm: true` at project level.
- **Waitlist**: pixeltrunk.com's "Request an invite" form → `POST /api/waitlist`
  (public; honeypot `company` field, per-IP rate limit scope `waitlist`,
  never reveals whether an email is known) → `waitlist` table (043) → admin
  notification email → reviewed on /ops (approve = whitelist + branded
  invite; dismiss keeps the row).
- **Invite email has ONE home**: `src/lib/emails/invite.ts` — used by the /ops
  panels and `scripts/send-invite.ts <email>` (CLI; signup link pinned to prod).
- **Admin** = `user_profiles.is_admin`, held ONLY by mason@twodudesphoto.com
  (personal). info@twodudesphoto.com is the shared TEAM login and must never
  be admin — the team is not supposed to see /ops.
- **`is_admin` is server-managed (migration 104, 2026-11-29).** RLS lets a user
  update their own `user_profiles` row, every column, and the API roles hold
  UPDATE/INSERT, so until then ANY account could make itself admin with the
  public key and its own session (proved in a rolled-back block on production).
  Trigger `user_profiles_guard_is_admin` now refuses any change to the column
  unless the statement runs as `service_role`/`postgres`/`supabase_admin`. To
  promote or demote: `scripts/db-sql.ts` (runs as postgres).
  The same RLS shape (owner may write own rows directly) holds on most tables;
  route guards are therefore not the only line, and the READ-side scoping
  (lesson 203) is what protects other tenants.
- **Act-as** (`src/lib/auth/impersonation.ts`): admins assume another account
  via signed httpOnly cookie ("work as" on /ops). `getAuthUser()` returns
  `{user: effective, realUser, actingAs}`; **anything admin-gated checks
  `realUser`** (requireAdmin), content scopes to `user`. Demotion kills the
  cookie instantly. Full-width emerald top bar while acting. Known wart:
  client-side RLS reads (Cmd-K palette) can't be impersonated.
- **Act-as is audited (migration 104, 2026-11-29).** `/api/ops/act-as` writes
  `act_as_audit` rows (`src/lib/auth/act-as-audit.ts`, the one writer): `start`
  (admin, target, IP, user agent) before the cookie is set, and `end`
  (`stopped` = Switch back, `replaced` = a new act-as over an active one). A start
  that cannot be recorded is REFUSED (503); an end is always honored. The table is
  append-only for every role (trigger refuses UPDATE/DELETE/TRUNCATE), has no FK
  to auth.users on purpose, and only admins can read it through the API. /ops shows
  the last 20 as "Work-as sessions". A session that lapsed (12 idle hours) or ended
  by sign-out has a start and no end.
- **Gallery password cookie** (`src/lib/gallery/password-cookie.ts`, 2026-11-29):
  `gallery_auth_<slug>` is a signed `v1.<iat>.<hmac>` over share id + CURRENT
  password hash + issue time (key derived from `GALLERY_SESSION_SECRET`, so it is
  domain-separated from the act-as cookie). It used to be the share id itself.
  Changing (or re-saving) a password locks out every earlier guest; cookies
  expire server-side after 7 days. Every reader calls `isGalleryUnlocked`; the
  favorites routes now require it too. Deploying it re-prompted every guest once.

## Ops dashboard — app.pixeltrunk.com/ops (= ops.pixeltrunk.com)

- Gate: `requireAdmin()` (`src/lib/auth/admin.ts`) is the ONE is_admin check;
  `assertAdminPage()` is awaited at the top of every /ops PAGE **before any
  fetch** — a layout gate is NOT a security boundary (streaming SSR renders
  page+layout in parallel; lesson 51b). Middleware auths the ops host before
  rewriting. Verify access control with raw curl, never a browser.
- Panels: stat row, 30-day cost sparkline, cost-by-account (with "work as"),
  alpha invites, waitlist review, fixed-overhead estimates, metered activity,
  error triage (user-attributed via system_errors.user_id).

## Metering (docs also in memory: usage-metering-architecture)

- **Flows** → `usage_events` (040): Modal wall-time (ai_index/embed_text/
  selfie/video), zip bytes, cover rasters, email sends. Guest-triggered work
  bills the EVENT OWNER. `recordUsage()` is ALWAYS awaited (a void insert at
  an Inngest step boundary loses the row) and never throws.
- **Stock** → `get_user_storage(uuid)` SQL (one home) wrapped by
  `src/lib/usage/storage.ts`; `images.thumb_bytes` written at all 7
  thumbnail sites; pre-metering rows estimated (videos excluded).
- **Prices live ONLY in `src/lib/usage/costs.ts`** (real Modal/R2/Resend
  rates; R2 egress is free; `PLATFORM_OVERHEAD_MONTHLY` are estimates).
  `getUsageOverview()` (`usage/summary.ts`) is the one compute home shared by
  /ops and the weekly email — they cannot disagree.

## Automation (src/lib/inngest/ops-functions.ts)

- `usage-anomaly-daily` (8:07am PT + `ops/anomaly.run`): flags yesterday >
  multiplier × max(user 7-day avg, baseline). All flags in ONE
  reportSystemError.
  **The knobs live in the `ops_config` row keyed "anomaly" (042), and that row
  OVERRIDES `DEFAULTS` in `anomaly.ts` — changing the constant alone ships a
  commit that changes nothing.** Change both and read the row back.
  Recalibrated 2026-08-30: baseline $1 → **$5** (threshold floor $10). The $1
  seed was below normal operating cost, so every real shoot day paged — a $2.34
  day flagged for being 9x a $0.26 average when it was 18,736 photos honestly
  indexed. Measured from the whole ledger, the busiest days ever are $2.34,
  $2.19, $1.74, $1.62, $1.42; $10/day is ~80,000 photos, reachable by a runaway
  loop and not by shooting. Once a trailing average passes $5 the floor stops
  binding and the threshold tracks the average, so this needs no further upkeep
  as volume grows.
- Checking a threshold change: `npx tsx scripts/triage/anomaly-dry-run.ts` runs
  the real function against production and prints what it would flag.
  `scripts/verify-ops-crons.ts` also works but SENDS the weekly pricing email as
  its proof, so it is the wrong tool for a threshold tweak.
- `pricing-summary-weekly` (Mon 8:11am PT + `ops/pricing-summary.run`):
  shadow invoice to ADMIN_ALERT_EMAIL; tier fit + margin from
  `PLANS.monthlyPriceUsd` (stripe/config.ts — must match m/pricing page).
- `capacity-check` (hourly at :23 + `ops/capacity.run`): is the database still
  big enough, and is the AI lane keeping up? See "Capacity" below.
- `r2-infrequent-access` (daily 3:41am PT + `ops/r2-ia.run`): moves originals
  untouched for 30 days to R2 Infrequent Access. Off unless
  `R2_IA_TIERING_ENABLED=true`. See "R2 bill and storage tiers" below.
- First-run harness: `scripts/verify-ops-crons.ts` (pass ADMIN_ALERT_EMAIL).
- Verifying Inngest registration: unsigned GET /api/inngest is 401 since SDK
  3.54 — introspection must be HMAC-signed (the 401 is itself healthy).

## Capacity (added 2026-10-04, lesson 175)

**Run this first when anything is slow, stuck or timing out:**
`npx tsx scripts/capacity-check.ts` (read-only; `--history` prints the trend).

The database runs on Supabase compute size **Medium** (4 GB memory, ~$60/month)
since 2026-10-04. It was Micro (1 GB) until the archive outgrew it: the vector
indexes stopped fitting in memory, face inserts went from ~0.1 s to 8.3 s, and
AI indexing collapsed while 93 "statement timeout" emails said nothing useful.

`src/lib/monitoring/capacity.ts` is the one home for the readings, thresholds,
sizes and prices. The hourly job emails ADMIN_ALERT_EMAIL **one message per
finding per day** (sooner if a warning turns critical), each with the action
and its cost. The alert ledger is `system_errors` rows with context
`capacity.<key>`; every reading is kept in `capacity_snapshots`.

| Finding | Reads | Warn / critical |
|---|---|---|
| `vector-memory` | HNSW index bytes ÷ `effective_cache_size` | 60% / 75% |
| `db-size` | database bytes ÷ recommended max for the compute size | 70% / 90% |
| `timeouts` | `statement timeout` rows in `system_errors`, last 6 h | 10 / 50 |
| `sweep-failing` | `inngest.ai-index-sweep` errors, last 2 h | 2 = critical |
| `connections` | client connections ÷ `max_connections` | 80% |
| `ai-stalled` | 500+ photos waiting now AND at the reading 3 h earlier, nothing indexed since | critical |
| `ai-backlog` | 20,000+ waiting and over 7 days to clear at the last 24 h's pace | warn |
| `unreadable` | the check itself could not read the database | critical |
| `history-unreadable` | the check could not read `capacity_snapshots` (so `ai-stalled` is off) | warn |
| `inngest-executions` | Inngest runs + step attempts against the plan quota (`INNGEST_PLAN`): 30-day total, 7-day pace x30, last 24 h | 70% / 90% of the quota; one day 10% / 30% |
| `inngest-unreadable` | the Insights API read failed, so nothing warns before the free quota pauses everything | warn |

- **Resizing** is a Management API call (or the dashboard's Compute and Disk
  page) and a restart of under two minutes; it can be stepped back down. Do it
  with no uploads or SPS pulls in flight. It costs money, so it is Mason's
  call: the alert names the smallest size that clears the numbers and its price.
- **Thresholds have one calibration point each** (the 2026-10-04 incident,
  replayed as a test in `capacity.test.ts`). Move them on evidence.
  `vector-memory` has two: on 2026-11-21, at 50% on Medium, a ~21,000-photo
  overnight burst (Docusign @ Ignite, HLTH, Stripe Headshots) cost 37 absorbed
  face-insert timeouts and nothing else, so warn moved 50% → 60% (Mason chose
  that over resizing to Large; resize when the pilot opens to outside hosts).
- **`ai-index.slow-insert` rows are part of the timeout count.** When a face
  insert times out and the smaller chunk saves the batch, nothing fails, so the
  indexer writes a `system_errors` row (no email) to keep the signal visible.
- **An unreadable alert ledger still emails critical findings** (hourly while
  it lasts); warnings wait. `ai-stalled` stays quiet for the first 3 hours
  after a deploy that empties `capacity_snapshots`, because it needs an older
  reading to compare with.
- **Disk is not covered.** Free space is not readable from SQL. Supabase grows
  the disk 50% at 90% full on the Pro plan (8 → 12 GB happened that way).
- The compute size is inferred from `shared_buffers` (a quarter of memory:
  Micro 256 MB, Medium 1,024 MB, both measured).

## People index (/people) — added 2026-08-10

Archive-wide index of everyone the photographer has shot, with the "wall of
fame" as its podium rather than a separate page (a repeat-only page would
have shipped with ONE member: 910 named people, 1 in two events, because the
archive is only part-migrated).

- Identity: `personNameFromParts` — the SAME helper stacks/auto-sections use.
  Never re-derive names; that drift caused the "AaronCote Appfolio" bug.
- `src/lib/people/index-people.ts` is the one home. It excludes the four
  marketing galleries (TDP Website/Work/Sample Images/Samples — they
  duplicate each other's photos, and their filenames parse into venues:
  the first leaderboard's top entries were MOSCONE CENTER and Stripe BTS)
  and applies `looksLikePersonName`.
- `displayName` title-cases ONLY single-cased names; mixed case is left
  alone (McCartney, de Vries, O'Neil).
- Sorts: most events (default, = the ranking), most photos, A-Z, plus a
  "repeat only" filter. Podium shows only in rank order, unfiltered.
- Hero frame per person = highest `aesthetic_score`.
- **Clicking any face opens the SPOTLIGHT** (`PersonSpotlight.tsx`) — every
  photo of that person across the whole archive, grouped by shoot, with ← / →
  stepping to the next person in the current sort. Loaded on demand from
  `GET /api/people/detail?name=` (`buildPersonDetail`); pre-loading 910
  people's photo sets is not a thing.
- **Event appearances render as CHIPS** (thumb + event name + that person's
  count), on the podium and in the spotlight. A chip links to
  `/events/{id}?person=<name>`, which the event page resolves client-side over
  its loaded images and shows as the person filter — so it works in events
  that were never face-clustered, and the number on the chip is the number you
  land on. The chip caps at 2 on a podium card ("+N more" → the spotlight).
- **One identity helper, three surfaces**: `personKeyForImage()` decides
  membership for the index count, the spotlight payload, and the deep link.
  It is RAW identity, not a personhood test — a camera code yields a key too,
  so anything taking a name from a URL runs `looksLikePersonName` first.
  E2E: `npx tsx scripts/verify-person-spotlight.ts` asserts all three agree.
- INTERNAL ONLY. It aggregates named faces across clients, which reveals
  employment across companies — never expose publicly or client-facing.
- **A name that labels an EVENT is not a person there** (2026-09-02,
  `src/lib/people/event-labels.ts`): a name on ≥10% of an event with ≥100
  photos is dropped for that event before vouching. "Google Booth" was 287 of
  287 on a booth export and passed `looksLikePersonName`; measured, 79 such
  (event, name) pairs archive-wide, every one a label — including the two that
  read like people ("Haley Neil", "Mason, Tang": couples'/party names over
  hundreds of face clusters). Faces were tried and rejected as the test.
- **Single-word people are admitted with guardrails** (Mason, 2026-09-02):
  `looksLikeSingleName` — letters, ≥3, not all-caps, not a gallery word — plus
  ≤60 frames in any one event. 3,298 → 3,743 people; a brand word that slips
  through ("Twitch") is one "Not a person" click. Probe:
  `scripts/triage/people-labels-probe.ts`.
- Cross-event FACE matching is built (2026-08-16) — see
  `tasks/people-group-shots.md` and the identity-engine bullet in CLAUDE.md.
  (booths/festivals/weddings). 32k+ embedded faces exist. Must suggest, not
  merge — same rule as the rest of the AI suite.

## Marketing site (src/app/m)

Copy posture: **outcome-led, mechanism-silent** — no model names, no infra
nouns, no roadmap. Trial claims are gone; CTAs point at the waitlist form
(`#invite`). Pricing stays public; FAQ says the alpha is free.

## QA patterns that work here

- Throwaway admin: create via admin API + is_admin, drive the UI, demote live
  to prove fail-closed, delete after. `.env.local` is PRODUCTION — scratch
  events only, delete when done.
- Synthetic uploads: build Files in-page (canvas → DataTransfer) and set them
  on the file INPUT + dispatch `change` (synthetic drag/drop events don't
  trigger the dropzone). Noise images (~200KB) slow the pipeline enough to
  observe in-flight states.

## Gallery status on the archive (added 2026-08-10)

`src/lib/events/status.ts` — `resolveEventStatuses()` resolves a page of events
in a fixed number of queries. TWO axes, never merged:

- **Delivery ladder**: draft → published → sent → opened → downloaded, plus an
  `expired` badge (past `expires_at` while still `is_active` — silently dead).
  Evidence rule: a VIEW proves delivery, an email only proves an attempt.
  Measured 2026-08-10: 15 live shares, all opened, only 9 ever emailed from
  Pixeltrunk — six links travelled by text/Slack.
- **Readiness**: uploads landing + AI indexing. Orthogonal, because a gallery
  is routinely sent while processing is still queued.

Surfaces: `GalleryStatusBadge` on the archive card (pill + ring; the ring only
appears while there IS something to wait for), and `ProcessingBanner` at the
top of the event page — live count, ETA measured from this event's own
throughput, and an explicit "available now vs. switches on later" line.
`GET /api/events/[eventId]/processing` backs the banner and is deliberately
count-only so it can be polled.

## Upload ghosts (added 2026-08-10)

A `pending` row is presign-created before its bytes exist. Two consequences,
both bitten on HDC 2026:

1. `countPendingUploads()` now only counts rows younger than 30 minutes.
   Before that gate, 9 stale rows out of 5,787 made `ai-index` return
   `skipped: "uploads-in-flight"` on every run — permanently — which also
   meant `faces/cluster.requested` never fired. Semantic search, the Faces
   tab, selfie search and smart sections were all dark for that event.
2. **Dismiss resolves.** `DELETE /api/events/[eventId]/unfinished-uploads`
   HEADs each stale row in R2, deletes the genuinely empty ones, and leaves
   anything whose binary landed for the nightly reconciler to heal. It used to
   write a `localStorage` flag only — the rows survived, in one browser's
   opinion (lesson 67). Never blanket-delete pending rows: ~1% have their
   bytes and only missed the finalize call.

## Clean prints for a framed booth event (added 2026-10-24)

A framed booth event reaches SPS already framed: Capture One composites the
overlay before upload, so the SPS pull brings framed `…_v2.jpg` exports, and
even the rows it labels `sps_quality = 'archive'` carry the frame ("archive"
means "the uploaded file, unchanged"). SPS keeps no clean or print copy.

The clean versions live in Dropbox beside the framed set:
`Two Dudes Photo Team Folder/_ARCHIVE/<year>/Photo Booth/<shoot>/Output/Prints`
(`Output/Framed` is what SPS got, `Capture` holds the CR3 raws). Prints carry
the SAME filenames as Framed, are larger (F1 Cash App: 4800x3200 against
3000x2000), and the hot folder can hold strays from earlier shoots.

To add them as a section:
1. Match Prints to Framed by frame number (strip `_vN.jpg`) to build the list;
   anything unmatched is a setup frame or a stray.
2. Get real bytes. Dropbox files are online-only placeholders. On the laptop
   on 2026-10-24 Dropbox would not download them (a `cp` sat at 0 bytes); the
   Studio's Dropbox served each in about 3 s, so copy there and `rsync` back,
   then compare sha256 lists.
3. `npx tsx scripts/upload-folder-to-section.ts <eventId> <folder> --section "Prints" --list <file>`
   (dry run), then add `--apply`. It uses the upload route's dedupe
   (name + size; fresh / linked / duplicate per section), so the prints land as
   new photos rather than linking to their framed twins. Do NOT use
   `pixieset-ingest.ts`: it dedupes by filename alone and skips every print.
4. Pass `--event-key-file` with a `vercel env pull` file (`umask 077`) so the
   AI-index and focal-point sends reach Inngest, then delete the file. Without
   it the AI sweep still indexes within 30 minutes, but focal points never run.

First run: F1 Cash App // Oct 2026, 448 prints into "Prints" beside the
391-photo "Overlay" section.

## Duplicate uploads — open (measured 2026-08-10)

There is NO duplicate detection at ingest. Every presign mints a fresh UUID
key, so re-dragging a folder creates a complete second copy: rows, R2 objects,
thumbnails, and a second pass of GPU indexing. Live counts:

| Event | Rows | Distinct files | Extra copies |
|---|---|---|---|
| Hotel Data Conference 2026 | 5,787 | 3,842 | **1,945** (34%) |
| Jessica & Koji's Big Day | 1,020 | 552 | 468 |
| TDP Website | 1,264 | 1,176 | 88 |
| COLLEGEBOARD // NASAI | 2,542 | 2,458 | 84 |

On HDC, 1,847 of those are byte-identical (same name AND size); 98 filenames
carry genuinely different bytes and are real re-edits. Fix at the source:
compare name + size (ideally a content hash) at presign, skip what's already
there, and report "N skipped as duplicates". Cleanup is a separate, destructive
job — keep the newest of each identical set, leave the re-edits alone.

## Loading animation (added 2026-08-10)

`src/components/brand/ElephantWalk.tsx` + `scripts/cut-elephant.mjs`. The logo
is sliced into seven cut-out puppet parts straight from its alpha mask (four
legs, trunk, tail, body) — original artwork, nothing redrawn — and animated on
a lateral-sequence elephant gait with a stop-motion cadence. Acacias pass at
two depths on non-dividing periods (11s / 30s) so sightings never sync.
Playground: `/dev/loading`. Currently used by `/people`'s `loading.tsx`.
NOT used in the guest gallery — those are white-labelled with the
photographer's branding, so putting our mark in a client's search wait is
Mason's call, not a default.

## Ingest service — the two launchd agents (added 2026-08-18)

The Pixieset→Pixeltrunk drain runs as two user agents, not as a session job:

| Agent | Runs | Log |
|---|---|---|
| `com.twodudes.pixieset.watch` | `scripts/pixieset/watch.mjs watch` | `~/pixieset-staging/logs/watch.log` |
| `com.twodudes.pixieset.ingest` | `scripts/pixieset/ingest-loop.sh --forever` | `~/pixieset-staging/logs/ingest.log` |

Restart either with `launchctl kickstart -k gui/$(id -u)/<label>`. The pass
counter in the log resets to 1 on restart — that is how you tell a new process
from the old one.

**Health check, and it is one line.** A drained queue must produce an `idling`
line every 5 minutes:

```
grep -c "idling" ~/pixieset-staging/logs/ingest.log
```

**Zero is a red flag, not a quiet day.** On 2026-08-18 that count was 0 across
**3,013 passes** going back to 2026-08-16 21:40. The idle guard matched on the
ingest's wording:

```bash
grep -qiE "nothing to ingest|no verified|no collection"
```

and the ingest actually prints `nothing is verified and waiting to ingest.` —
which contains none of those (`nothing to ingest` needs the words adjacent).
So the guard never fired, the loop fell through with no sleep, and it respawned
`npx tsx` every ~4 seconds for 34 hours. Node startup plus TypeScript transpile
plus module resolution, roughly 24,000 times.

**What it looked like from the outside was not a loop at all.** It presented as
`fileproviderd` pinned at 100%+, Time Machine unable to finish an hourly backup
(3.1M-file scans stacking up), 8,000–10,000 disk IOPS, load average above 60,
and Claude Code sessions timing out. Two hours went into Time Machine and
Dropbox before anything pointed here. **When this machine is inexplicably slow,
check the ingest idle count before you touch the backup or sync layers** — it is
one command and it would have been the first correct answer.

The guard now matches the real wording *and* the unrecognized-output branch
fails closed (idle + shout) instead of open (spin), so the next wording drift
costs five minutes of latency rather than a day of CPU.

## R2 bill and storage tiers (added 2026-10-20)

The Cloudflare account (`aa3ce5fa…`) carries three buckets, measured 2026-10-20:
`sps-prism` (this app, 4.43 TB, 6.25M objects), `sps-storage` (SimplePhotoShare
v2, 456 GB) and `sps-public` (website lane, 5 GB), plus the $5/month Stream
subscription for the TDP site videos. The cycle ending Oct 22 came to ~$81:
$53 storage, $22.50 Class A writes from the Pixieset migration, reads free.
`sps-prism` is ~96% originals (`images.file_size` sums to 4.26 TB); thumbnails
are ~0.17 TB and duplicates only 31 GB, so neither is worth trimming. There is
no cheaper R2 plan.

**To read the bill:** storage dollars ÷ $0.015 ≈ average GB stored; compare with
R2 > Overview before suspecting a loop. The budget alert (email only, caps
nothing) is **$150** since 2026-10-20, about twice the normal bill, so it fires
on a runaway, not on growth. The dashboard's "Upgrade" is Workers Paid, which is
compute this app does not use; it does not change R2 prices. Class A should fall toward the free
1M/month once the migration is done.

**Infrequent Access (IA) for originals** (`src/lib/r2/tiering.ts`,
`tiering-run.ts`, job `r2-infrequent-access`). IA stores for $0.010/GB-month
instead of $0.015 but charges $0.01/GB per read, $9/M writes, no free tier,
and a 30-day minimum. Originals qualify once they are 30 days old, at least
1 MiB, not video, not website-published and not a cover upload. Saving ~$21/month
once the migration's originals have aged in (late November 2026).
- **How it works:** the job walks the bucket listing (which reports each
  object's age and class), jumps over each event's thumbnails, and copies each
  qualifying original onto itself with `StorageClass: STANDARD_IA`, guarded by
  the listed ETag. Bytes, length and Content-Type are unchanged (sha256 proof:
  `scripts/triage/r2-ia-probe.ts`). The cursor lives in `ops_config` key
  `r2-ia-tiering`; a lap of the archive (~4,500 listing pages at ~1.3 s each)
  spans one to two daily runs, and the cursor wraps at the end.
- **The exclusion list is reloaded every slice and reads a partial index**
  (`idx_images_ia_exclusions`, migration 098). Without it each page walked the
  whole images table (4.1 s on 1.63M rows) and on 2026-11-05 a heavy
  AI-indexing night made it time out four tries running, killing the run
  (`r2.ia-tiering-crashed`). Now ~2 ms in the database. A crash costs nothing
  but a day: the cursor is saved per page and the next 02:41 PT run resumes.
- **Dry run / backlog:** `npx tsx scripts/r2-ia-tiering.ts` counts what would
  move (moves nothing); `--apply` moves it; `--pages N` limits the walk. It does
  not touch the job's cursor and is safe beside it.
- **Undo:** copy the objects back with `StorageClass: STANDARD` (same cost as
  the move); nothing in the app reads the storage class.
- **Readers that pay the retrieval fee on old photos:** downloads and ZIPs, the
  guest lightbox and cover hero (they load the original), the OG image fallback,
  thumbnail self-heal and batch rebuilds. All are cents per gallery. **The trap
  is a whole-archive job that re-reads originals** (a thumbnail regeneration,
  `verify-pixieset-ingest --all`): about $43 for every 4.3 TB read.
- **Watch** the first invoice after the backfill for a new "Infrequent Access
  data retrieval" line. If it is more than a few dollars, something is
  bulk-reading old originals.

## Inngest plan: FREE since 2026-11-29

Inngest runs every background function in this app (AI index lane, faces, covers, zips, SPS pull + watchdog, the
repair lane, and the ops crons that alarm). **The account is on the FREE plan as of 2026-11-29** (Mason downgraded
from Pro that day; usage had fallen back to the cron baseline). **The downgrade is DONE and verified**: the Billing
overview read "Hobby" and "Next subscription payment: Free" at about 23:55Z on 2026-11-29. First reading on Hobby,
00:23Z 2026-11-30: 496 executions in 24 hours, no findings, and exactly one `capacity_snapshots` row per hour once the
three stale branch environments (`pf/inngest-free-plan`, `pf/inngest-usage-prod-only`, `pf/cron-prod-only`) were
archived in the dashboard. What the plan means:

- **50,000 executions a month.** An execution is one function run plus one per step inside it (a run with five
  `step.run` calls is six). **At the quota Inngest PAUSES everything** — crons, watchdogs, the capacity alarm, the
  AI lane, zips, SPS pulls — until the plan is upgraded. There is no metered overage on free.
- **5 concurrent steps for the whole account**, shared by every function. `process-uploaded-image` is capped at 3
  (it was 5, which alone filled the account) so a repair fan-out leaves 2 slots for the rest. Function limits add up
  to far more than 5 (see the table below), so under load most functions WAIT for a slot; nothing fails, it is slower.
- **24 hours of run history** in the dashboard and the API (Pro keeps 7 days).
- **Hobby limits that matter for sends** (inngest.com/docs/usage-limits): 256 KiB per event, batches of at most 5
  events, at most 2 ACTIVE branch environments (each preview deploy of this repo makes one). Every send in this app
  today carries a few ids and none is batched, so the first two do not bite; archive stale branch environments when a
  third preview is needed.
- Measured baseline, 2026-11-29 (Inngest Insights, the 24 hours before): 220 runs + 271 step attempts = 491 a
  day, about 15,000 a month, almost all of it the crons. The free plan fits that with room.

**The rule: upgrade to Pro BEFORE starting any bulk ingest** — the 42-collection Pixieset re-pull (122 GB), a big
SPS pull batch, a whole-archive AI re-index, or any backfill. The October migration ran ~1.25M photos through
`ai-index` at ~6 executions per batch run and blew through 50k in days; on free the lane would then have stopped
mid-ingest, and the alarms with it. Downgrade again once the month's executions are back near the baseline.

**How to upgrade** (Mason's account; it costs money, so it is his click): Inngest dashboard → Billing (or Settings →
Billing) → change plan to Pro (from $99/month for 1M executions, $50 per extra 1M, 100 concurrent steps). It takes
effect at once. Then raise `process-uploaded-image` back to 5 only if the repair lane is the bottleneck. The usage
alarm's quota lives in `INNGEST_PLAN` (`src/lib/inngest/usage.ts`): change it with the plan, or the alarm keeps
judging against 50k.

**The early warning (built 2026-11-29):** the hourly `capacity-check` reads the last 24 hours of runs + step
attempts from Inngest's Insights API (`POST https://api.inngest.com/v2/insights/query`, signing-key auth,
`src/lib/inngest/usage.ts`) and stores it in `capacity_snapshots.data.inngest`. From those hourly readings it judges
three things against the plan quota (`INNGEST_PLAN`): what the **last 30 days already spent** (one reading per hour,
summed, / 24, so a big week stays counted after it ends), the **7-day pace** (x30), and the **last 24 hours** alone.
(Those are the rules when the bill cannot be read; see "Since 2027-01-02" below for what replaced the first two.)
Finding `inngest-executions`: warn at 70% of the quota on the 30-day total or the pace, or when one day spends 10%;
critical at 90%, or when one day spends 30% (a runaway). Finding `inngest-unreadable`: the read failed, so nothing is
watching. The pace is claimed only after 3 days of hourly readings, and the 30-day total reads low until 30 days exist (the detail says how many hours it has); until then the 24-hour rules carry it. By
hand: `npx tsx scripts/capacity-check.ts` prints the `Inngest, 24h` line.
- It counts step ATTEMPTS, so retries count; Inngest's pricing page does not say whether retries are billed.
- **Calibration against the Billing meter (2026-11-30): the in-app reading is roughly HALF of what Inngest bills.**
  The Billing meter read 30,863 executions for the period ending 2026-11-30, while this reading was ~495 a day (a
  ~15k/month pace). That billing period also contained the preview-environment duplicate crons (fixed 2026-11-29,
  below), so the 2x is one measurement from a month that was not clean.
- **Since 2027-01-02 the month is judged from the bill itself.** The check also reads `GET
  https://api.inngest.com/v2/account/usage` (`readInngestBilledUsage`): executions billed so far in the current UTC
  calendar month, every environment, "the same monthly execution total as the dashboard cap indicator" (Inngest's API
  spec), plus the plan's allowance, which the check uses in place of `INNGEST_PLAN` when it is present. It is stored in
  `capacity_snapshots.data.inngestBilled`. Three rules now (warn 70%, critical 90% of the allowance unless said):
  1. **Billed so far.**
  2. **Where the month is heading**: billed so far + days left x the 7-day average of the in-app count x 2.
  3. **The last 24 hours** of the in-app count x 2 (a tenth of the month warns, three tenths is critical). The bill can
     lag by hours, so this in-app rule is still what sees a runaway the same day.
  - **Why a fixed x 2 and not a measured ratio.** The first version measured billed / counted over the month and
    scaled by it. Its review found that a burst reaches the bill hours before the rolling 24-hour count absorbs it, so
    the ratio jumps (3.4 in a worked example) and turns a harmless job into a false CRITICAL. The ratio is still
    measured each run (`judgeInngestBill`, from `inAppSince`) and printed in the alert detail, so a person can move
    `THRESHOLDS.inngestBilledPerCounted` on evidence. It never scales anything by itself.
  - **A bill that cannot be the bill is not believed.** Once the month has 3 days of hourly readings with under a
    tenth missing, a billed total under half of the app's own count for the same days (a zero, one environment's
    share) is treated as unreadable. The bill covers every environment, so it cannot honestly sit below the count.
  - Finding `inngest-billing-unreadable` (warn): the bill could not be read or was not believed. The month is then
    judged from the in-app count, doubled: its 30-day total, its 7-day pace x 30, and the last 24 hours. **At the top
    of the measured baseline that alone can warn** (a 7-day average of 584 or more is 70% once doubled; December ran
    487 to 724 a day), which is true if the 2x holds.
  - **Not yet proven against the live API** (2027-01-02): no machine that could run it held the signing key, and the
    spec does not say which key types `/v2/account/usage` accepts. After the first production run, read the newest
    `capacity_snapshots` row: `data.inngestBilled` present means it works; `inngest billed: ... HTTP 401` in
    `data.errors` (and a warning email) means the route needs a key of its own.
  - Measured the same day from `capacity_snapshots`: the in-app count for December 2026 summed to **16,633** (744 of
    744 hours read, 487 to 724 a day). Compare that with the Billing page's December total to learn the clean-month
    ratio. If it is still 2x, the crons alone spend about two thirds of the free plan.
- Production environment only (the signing key's). Whether Insights stays available on the free plan was not
  verifiable before the downgrade: if `inngest-unreadable` starts firing right after it, that is the likely cause.

Function concurrency limits (account cap 5 on free, steps executing code only; sleeping or waiting runs hold no slot):

| Function | Limit |
|---|---|
| process-uploaded-image | 3 |
| cover-raster | 3 |
| process-uploaded-video, zip-build, auto-focal, cover-focal, ai-index, highlights-auto-fill, face-cluster, identity-scan | 2 each |
| r2-infrequent-access, sps-pull-watchdog | 1 |
| sps-pull | 1 per job (unbounded across jobs) |
| people-index-refresh | 1 per user |
| favorites-digest, upload-reconciler, ai-index-sweep, zip-cleanup, usage-anomaly-daily, pricing-summary-weekly, capacity-check, scout-clip-cleanup | none (only the account cap) |

**Crons run in production only (since 2026-11-29).** Vercel preview deployments sync to Inngest branch environments,
and Inngest fires their crons too, with the PRODUCTION database and R2 (measured: `capacity_snapshots` should get 24
rows a day and got 94 on Nov 24, 144 on Nov 25 and 26, 74 on Nov 27; the October "48 a day" oddity was the same
thing). Inngest archives a branch environment 3 days after its last deploy (its docs), which fits the extra rows coming and going.
Every cron handler now calls `skipCronOutsideProduction("<id>")` first (`src/lib/inngest/runtime.ts`) and, unless
`VERCEL_ENV === "production"`, returns `{skipped: "non-production"}` with one log line before any step. An unset
`VERCEL_ENV` (a local `inngest dev`, whose `.env.local` is production) is NOT production. To run a cron outside
production on purpose, set `INNGEST_RUN_CRONS_OUTSIDE_PRODUCTION=true` (never on Vercel's Preview environment). A
test in `runtime.test.ts` runs every registered cron as a preview would and fails if any touches a step. The guard runs for the crons'
manual events too (`ops/capacity.run` etc.), so a manual run against a preview is skipped as well.
- **Not covered: event-triggered functions.** A preview still runs its own event functions against production when
  something in the preview sends an event: an upload or retry in the preview UI (`process-uploaded-image`/`-video`),
  a design edit (`cover-raster`, `cover-focal`, `auto-focal`), a download (`zip-build`), AI lanes (`ai-index`, which
  calls Modal and costs money, then `face-cluster`, `identity-scan`, `highlights-auto-fill`, `people-index-refresh`),
  an SPS pull (`sps-pull`), and `scout-clip-cleanup`. With the crons guarded, nothing starts these in a preview
  unless a person uses the preview. They were left alone on purpose.
- **The dashboard alternative** (not done; Mason's call): Inngest documents no setting that skips cron triggers in
  branch environments. Its documented way to turn branch environments off entirely is to delete the Preview-scoped
  Inngest env vars (`INNGEST_EVENT_KEY`, `INNGEST_SIGNING_KEY`) in Vercel. That would also stop the event functions
  above in previews, and previews could then no longer run any background job.
- **Check it** (one row per hour expected; a 2 means a second runner is back):
  `select date_trunc('hour', taken_at) h, count(*) from capacity_snapshots where taken_at > now() - interval '24 hours' group by 1 order by 1 desc;`
  A manual `ops/capacity.run` also adds a row, so read a 2 next to a known manual run as expected.
