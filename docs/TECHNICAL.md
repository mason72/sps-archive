# Pixeltrunk — Technical Documentation

**Last updated:** 2026-05-30

> What actually runs today: Next.js app on Vercel, Supabase (Postgres + pgvector) for metadata, Cloudflare R2 for file binaries, Stripe for billing, Resend for email. The Modal AI pipeline and Inngest processing exist in the codebase but are **not configured / not active** (see §5).

---

## 1. Architecture in one paragraph

There is **one database and one object store**. Supabase (Postgres) holds all *metadata* — events, sections, image rows (filename, size, dimensions, EXIF, `r2_key`, `processing_status`), shares, favorites, users. Cloudflare R2 holds the *file binaries* (the actual JPEGs/PNGs). An `images` row points at its binary via `r2_key`. The browser displays photos using short-lived **presigned GET URLs** to R2. This is the standard "DB for metadata + object store for blobs" split — not two databases.

---

## 2. Tech Stack

| Layer | Technology |
|---|---|
| Framework | Next.js 16 (App Router; request gate is `src/proxy.ts`, production build is Turbopack) |
| UI | React 19, TypeScript |
| Styling | Tailwind CSS 4 (PostCSS) |
| Icons | lucide-react |
| Metadata DB | Supabase (PostgreSQL + pgvector), `@supabase/ssr` |
| Object storage | Cloudflare R2 (S3-compatible) via `@aws-sdk/client-s3` + `s3-request-presigner` |
| Billing | Stripe |
| Transactional email | Resend |
| Image processing | sharp (thumbnails) |
| EXIF extraction | exifr (client-side) |
| AI processing *(dormant)* | Modal serverless GPU — not configured |
| Async workflows *(dormant)* | Inngest — not configured |

---

## 3. Database Schema

PostgreSQL with the pgvector extension. Core tables below (vector columns are populated only when the dormant AI pipeline is active).

### events
One event = one photo shoot. Owned by a user.

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| user_id | uuid | Owner (RLS scoped) |
| name | text | "Sarah's Wedding" |
| slug | text unique | URL-safe |
| description | text? | |
| event_date | date? | |
| event_type | text? | wedding, headshot, corporate, portrait, sports, school |
| cover_image_id | uuid? FK→images | |
| settings | jsonb | Custom config; includes `{ spsEventId, source }` for SPS imports |
| created_at / updated_at | timestamptz | |

### images
One row per uploaded photo. Binary lives in R2 at `r2_key`.

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| event_id | uuid FK→events | |
| filename | text | Generated unique: `{uuid}.{ext}` |
| original_filename | text | Photographer's original |
| r2_key | text | `events/{eventId}/originals/{filename}` |
| file_size | bigint | Bytes |
| width / height | int? | Pixels |
| mime_type | text | image/jpeg, etc. |
| parsed_name | text? | Extracted from filename |
| taken_at | timestamptz? | From EXIF |
| camera_make / camera_model / lens | text? | EXIF |
| focal_length / aperture | real? | EXIF |
| shutter_speed | text? | EXIF |
| iso | int? | EXIF |
| gps_lat / gps_lng | double? | EXIF |
| thumbnail_generated | boolean | Set once sharp thumbnails exist |
| processing_status | text | pending -> complete (or failed); see §4 upload flow |
| clip_embedding | vector(768)? | *AI: populated only when Modal active* |
| aesthetic_score / sharpness_score | real? | *AI: dormant* |
| is_eyes_open | boolean? | *AI: dormant* |
| scene_tags | text[]? | *AI: dormant* |
| stack_id | uuid? FK→stacks | *AI: dormant* |
| stack_rank | int? | *AI: dormant* |
| created_at / updated_at | timestamptz | |

### sections
Gallery organization units. **Every event has at least one; the seed section is "Highlights".** See §6 for the section invariants.

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| event_id | uuid FK→events | |
| name | text | "Ceremony", "Highlights" |
| description | text? | |
| sort_order | int | Display sequence |
| is_auto | boolean | Provenance: made by "Sort into sections". NOT what a rebuild deletes by — that is `rebuildKeepReason` (`src/lib/sections/rebuild.ts`: Highlights, locked, smart, website-lane and AI Looks survive; all else is replaced) |
| filter_query | text? | Scene tag for auto sections (*AI: dormant*) |
| job_meta | jsonb? | TDP Work job sheet (`src/lib/site/jobs.ts`) on `job/<slug>` sections; `{ kind: "ai-looks" }` marks the AI Looks section (§6). NULL everywhere else |
| created_at | timestamptz | |

### section_images
Many-to-many link. **Every image has at least one row here** — no orphaned images.

| Column | Type | Notes |
|---|---|---|
| section_id | uuid FK→sections | Composite PK |
| image_id | uuid FK→images | Composite PK |
| sort_order | int | |
| relevance_score | real? | *AI: dormant* |

### shares
Public gallery links with access control.

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| event_id | uuid FK→events | |
| slug | text unique | Public URL identifier |
| password_hash / pin | text? | Optional access control |
| expires_at | timestamptz? | |
| is_active | boolean | Kill switch |
| share_type | text | full, section, selection, person |
| section_id / person_id | uuid? | If scoped share |
| allow_download / allow_favorites | boolean | |
| download_quality | text | original, high, web |
| custom_message | text? | |
| view_count | int | |
| last_viewed_at | timestamptz? | |
| created_at | timestamptz | |

### favorites
Client picks on a shared gallery. Unique on (share_id, image_id, client_email).

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| share_id | uuid FK→shares | |
| image_id | uuid FK→images | |
| client_name / client_email | text? | |
| created_at | timestamptz | |

### faces / persons / stacks — *AI: dormant*
Defined for face clustering and Smart Stacks. Populated only when the Modal pipeline is active. `faces` holds per-face bounding boxes + ArcFace `vector(512)` embeddings; `persons` are identity clusters; `stacks` group related images by type (face/burst/similar).

### Database Functions (RPC) — *used by semantic/face search, dormant*
```sql
search_images_by_embedding(query_embedding vector(1152), target_user_id uuid, target_event_id uuid?, match_threshold real = 0.02, match_count int = 50)
  -- with target_event_id: exact, every photo in that event. Without: fingerprint shortlist (migration 112)
search_faces_by_embedding(query_embedding vector(512), target_event_id uuid?, match_threshold real = 0.6, match_count int = 50)
```

---

## 4. Upload Flow (the most fundamental function)

Upload is **two steps**, with a **hybrid transport** for the binary.

**Step 1 — create rows + get presigned URLs.** `POST /api/upload` with `{ eventId, sectionId?, files: [{ name, type, size }] }`:
- Verifies the event exists.
- Resolves the target section: uses `sectionId` if given; otherwise the event's first (default) section; if the event somehow has none, it creates a "Highlights" section. (Uploads always land in a real section — never the "All Images" derived view.)
- Inserts `images` rows (`processing_status: pending`) and links each to the section via `section_images`. If the link insert fails, the image rows are rolled back so nothing is orphaned.
- Returns `{ uploads: [{ imageId, uploadUrl, r2Key, ... }], sectionId }` with presigned R2 PUT URLs.

**Step 2 — send the bytes (hybrid).** The browser chooses transport by file size (`PROXY_MAX_BYTES = 4 MB` in `src/components/upload/UploadZone.tsx`):
- **Files ≤ 4 MB → server proxy:** `PUT /api/upload/[imageId]` streams the binary through the Next.js server, which writes it to R2. No CORS configuration needed. (Stays under Vercel's ~4.5 MB request-body limit.)
- **Files > 4 MB → direct browser→R2:** the browser PUTs straight to the presigned URL, bypassing the server body limit. **This path requires R2 bucket CORS to be configured once, manually, in the Cloudflare dashboard** — the R2 API token used by the app cannot set bucket CORS. A direct-upload `TypeError("Failed to fetch")` almost always means CORS is missing.

**Step 3 — finalize.** `POST /api/upload/complete` with `{ imageId, width?, height?, exif? }`:
- Saves dimensions + client-extracted EXIF, sets `processing_status: complete`.
- Fires sharp thumbnail generation (fire-and-forget; grid falls back to the original URL if it fails).
- **Only if `INNGEST_EVENT_KEY` is set**, sends an `image/uploaded` Inngest event to kick off AI processing. In production this is unset, so the AI step is skipped silently.

```
Browser                     Next.js API                R2                 (Inngest/Modal)
  | POST /api/upload --------> create rows + links
  |                           presigned URLs
  | <-- {uploads, sectionId} --
  |
  | -- <=4MB: PUT /api/upload/[id] --> proxy --> R2
  | -- >4MB:  PUT presignedUrl ---------------> R2  (needs bucket CORS)
  |
  | extractExif (client-side)
  | POST /api/upload/complete -> save EXIF, status=complete, thumbnails
  |                              if INNGEST_EVENT_KEY: emit image/uploaded ----> (dormant)
```

---

## 5. AI Pipeline (Modal) — NOT ACTIVE

**File:** `modal/ai_pipeline.py`. This is a complete design that is **not deployed or configured** in production. Kept for future activation. When stood up, it would run on Modal GPU and provide:

1. **CLIP ViT-L/14** — image -> 768-dim embedding + scene tags (25 pre-tokenized scene prompts); text -> 768-dim embedding for semantic search.
2. **ArcFace (insightface buffalo_l)** — face boxes + 512-dim embeddings, eyes-open detection, face quality.
3. **Aesthetic scorer (heuristic)** — sharpness (Laplacian variance) + exposure + composite.

Endpoints (when deployed): `POST /process-image`, `POST /embed-text`, `process_batch()`.

Scene labels (25): ceremony, reception, first dance, speeches, getting ready, bridal party, cake cutting, bouquet toss, first look, group photo, candid moment, portrait, detail shot, landscape, food, venue, decoration, headshot, presentation, networking, panel discussion, outdoor, indoor, night, golden hour.

---

## 6. Section Invariants

Enforced across `/api/upload`, `/api/sections`, and `/api/sections/[sectionId]`:

- **≥1 section per event, always.** Deleting the last section is rejected (`Cannot delete the last section`).
- **≥1 real section per image, always.** Deleting a section first rescues any photo that lived only in it by reassigning it to the next section — no orphans.
- **A cover upload is an `images` row that is NOT a photo, marked `images.is_cover_upload`** (migration 096, 2026-10-15, lesson 184). The Design tab posts its cover with `skipSection`; the upload route sets the mark from that flag, the only place a cover row is made (every other insert path keeps the default `false`). The row has a thumbnail and is AI-indexed like a photo, so every reader of "an event's photos" filters `.eq("is_cover_upload", false)`, or uses `eventCoverUploadIds` / `coverUploadIdsAmong` in `src/lib/sections/gallery-members.ts` when it holds ids instead of a query. Wired into: Highlights, the guest gallery and owner preview (filtered AFTER the cover row is captured, since a logo can be the photo cover), Download All and single-photo download, the editor payload (the current cover stays, flagged `isCover`) and its Total images, Sort into sections (name and scene) and the Rebuild preview, editor search and Smart section, /people (it had carded "FM Logo", "What IF logo", "FartherFaster RGB", "Pacific", "Thumbnail"), the recap counts, `/api/stats`, share-readiness, `event_readiness` and the event page's own `processing` route (it feeds the "Processing N of M" banner and gates the AI controls), and the Sort preview's total. The upload route's duplicate check skips cover uploads entirely and never matches a photo against a cover row (matching would link the marked row into a section and hide that photo from guests). Still unwired, low stakes: the archive card's "N images" (`all_rows`) and the earliest-row fallbacks (`first_image_per_event`, the OG image's last resort, `resolve-share-cover`'s), which can only pick a logo when nothing else is set. AI indexing deliberately still indexes covers: `events_needing_ai_index` counts unindexed rows, so skipping covers there would nudge the event forever. **Why a mark and not "a row in no section":** a real photo can lose its last link to a bug (section delete reads only 1,000 links; a failed move between sections), and inferring "logo" from that would hide it everywhere for good. One such photo existed (Kara Pierce, Fivetran SKO, re-filed 2026-10-15). **Section delete rescues every sole member** (2026-10-15): it read only the first 1,000 links with errors ignored, so a bigger section lost the rest of its photos' only links; it now pages, chunks and throws. Audit: `select count(*) from images i where not is_cover_upload and not exists (select 1 from section_images si where si.image_id = i.id)` should be 0; a non-zero answer is a photo that lost its section.
- **Section links are read whole with `loadSectionLinks`** (same module): pages in a total order (manual `sort_order` first) and THROWS on a failed page. The guest gallery, owner preview and Download All use it; the old inline loops stopped at the first error, the preview's had no ORDER BY, and Download All's folder lookup sent every image id in one URL and silently produced a folderless ZIP on big galleries (Community Summit: 4,749 loose files). Old vs new: `npx tsx scripts/triage/zip-scope-compare.ts <eventId> [oldModule]`.
- **"All Images" is a derived view** (union of all sections). Never stored, never writable, never deletable.
- **Seed section is "Highlights"** — fully renamable, deletable once others exist, not otherwise special.
- New manual sections are created at the top (`sort_order = 0`; existing sections shift down).
- **"AI Looks" is a one-click LINK section, never a move** (2026-10-09, `src/lib/sections/ai-looks.ts`, `POST /api/events/[eventId]/sections/ai-looks`). It gathers every AI render in the event — the ONE marker is `images.sps_source_image_id` (not null = a render the SPS pull brought across) — into a section marked `job_meta: { kind: "ai-looks" }` (name "AI Looks" is the fallback for a hand-made one, which the route adopts and stamps). Each render gains a membership and keeps every other one; the route is idempotent (a second click links only renders that landed since; members a person dragged in are left alone); 400 when the event has no renders, 409 when the section is locked. "Rebuild all sections" keeps it (`rebuildKeepReason` → `"ai-looks"`). The sidebar shows the action only when the images payload counts `isAiRender` > 0, labelled "AI Looks · N".

---

## 7. Auto-Section & Smart Stack Algorithms — *AI: dormant*

These run only when the Modal pipeline is active.

**Auto-Sections (scene-based):** group processed images by `scene_tags`, only tags with 3+ images become sections, ordered by first appearance time. **Headshot variant:** alphabetical sections by person name via faces -> persons.

**Smart Stacks — Face:** group faces by `person_id` (2+ unique images), rank `aesthetic*0.4 + sharpness*0.3 + eyes_open*0.3`. **Burst:** sequential images within 2000ms (3+), rank `aesthetic*0.6 + sharpness*0.4`.

---

## 8. API Routes (live)

Auth, account, and billing:
- `POST /api/auth/signup`, `POST /api/auth/forgot-password`
- `GET/PATCH /api/account`, `POST /api/account/logo`, `/api/account/subscription`
- `/api/stripe/checkout`, `/api/stripe/portal`, `/api/stripe/webhook`

Events & images:
- `GET/POST /api/events`, `GET/PATCH/DELETE /api/events/[eventId]`
  - **Archive search (`GET /api/events?q=`, words since 2026-12-17):** every significant word of the query must match a word of the name or event type, in any order ("AP Conference" finds "AP Annual Conference 2026"; the old whole-phrase match found nothing). One rule with TDP Books' event search, in `src/lib/events/name-search.ts`: `eventNameMatches` in JavaScript, `eventNameSearchFilters` as Postgres regex filters (one `.or()` per word, so the search still pages in the database). Words under three letters and numbers match whole words only ("AP" never hits "Japan"); longer words match by prefix either way from three letters; a typed year also matches the event date; plain letters match accented ones (generated from the tokenizer's own fold, Latin U+00C0 to U+024F). At most 8 words go to the database, each one regex per column (the longest request is 9.4 KB, and the probe sends it live). Deliberate: a fragment from the MIDDLE of a word no longer matches ("sko" does not find "PostmanSKO_2026", "one" does not find "WebexOne"); that is the price of "AP" not finding "Japan". It also changes the job form's gallery picker, which calls the same route. A query that is a date ("2022-06") or only filler ("photos") keeps the old phrase-and-date rule. Prove a change with `npx tsx scripts/triage/archive-search-parity.ts` (both rules over every real gallery name; 0 disagreements over 386 queries on 2026-12-17). Postgres's `\m`/`\M` treat `_` as a letter, which is why the patterns spell out their word edges.
- `/api/events/[eventId]/duplicate`, `/processing-status`, `/retry-processing`, `/share-readiness`, `/favorites`, `/emails`
- `GET/PATCH/DELETE /api/images/[imageId]`, `POST /api/images/batch`

Upload (see §4):
- `POST /api/upload`, `PUT /api/upload/[imageId]`, `POST /api/upload/complete`

Sections (see §6):
- `GET/POST /api/sections`, `PATCH/DELETE /api/sections/[sectionId]`, `POST /api/sections/[sectionId]/images`, `POST /api/sections/reorder`

TDP Work crew pick link (2026-11-24, `src/lib/site/fill.ts`, page `/fill/[sectionId]`, UI `src/components/fill/FillJob.tsx`):
- **What it is.** Mason sends a photographer one link per job. The page opens the job's source client galleries (`job_meta.sources`). It shows:
  - a ranked "Best picks" shortlist of 36, from `proposeHighlights` (headshot galleries rank by likeness to the website headshots, otherwise the learned taste; one frame per person);
  - a paged "All photos" in shooting order;
  - a sticky "Add N photos".
- **What Add does.** It is the ordinary `POST /api/images/transfer` copy (a zero-copy link), so joining the job publishes exactly as Copy to... does. Mason's call: crew picks on a live job go live at once.
- **Routes** (signed-in, owner-checked in `loadFillJob`):
  - `GET /api/fill/[sectionId]`: the job, its sources and the ids already in it.
  - `POST /api/fill/[sectionId]/shortlist?source=`: the ranked shortlist. POST because it is expensive.
  - `GET /api/fill/[sectionId]/photos?source=&offset=`: all photos, paged at 60 and ordered on `id` last.
- **Owner checks.** A section is reachable only if it is a `job/` section in a gallery the caller owns. A source is reachable only if the job lists it AND the caller owns it.
- **Where the link comes from.** "Copy pick link" on a job row in the editor sidebar, shown only when the job has at least one source.
- **Fixture.** `/dev/fill` renders the same screen with no sign-in (every call goes through a `FillApi` object), so phone layout can be checked anywhere.
- `POST /api/events/[eventId]/auto-sections` *(depends on dormant AI)*

Sharing & public galleries:
- `GET/POST /api/shares`, `PATCH/DELETE /api/shares/[shareId]`, `GET/POST /api/events/[eventId]/shares`
- Public: `GET /api/gallery/[slug]`, `/verify`, `/verify-pin`, `/favorites`, `/download`, `/track`, `GET /api/gallery/preview/[eventId]`
- `/download` streams one ZIP; scope params (all optional, bulk-PIN-gated as a group):
  `?favorites=true` (this share's favorites), `?section=<id>` (one section, validated
  against the share's event), `?images=<id,id,...>&name=<label>` (explicit set — used by
  gallery Smart Stacks "download all N"; foreign ids simply don't match). Scoped ZIPs are
  flat; the full-gallery ZIP folders by section. When `require_pin_bulk` is on, the
  verified PIN must be re-sent as `?pin=` on EVERY bulk request (server re-checks each).
  **Two-tier delivery** (both platform failure modes hit live on a 1553-photo gallery:
  300s timeout kill, then an OOM kill — Vercel's response transport buffers
  producer-vs-client speed differences in lambda memory without backpressure):
  - Clients call `POST /download/prepare` (same scope params in the body, `dt` token
    for PIN shares). ≤300 images AND ≤750MB → `{mode:"direct"}` and the client streams
    from `/download` synchronously (under the cap, even a fully buffered ZIP fits in
    function memory). Larger → `{mode:"job", jobId}`: an Inngest `zip-build` function
    streams archiver → R2 multipart (`uploadStreamToR2`, ~100MB bounded memory), the
    client polls `GET /download/status?job=` and receives a signed
    `files.pixeltrunk.com` link (`getDownloadLink`, see "Download links" below) —
    resumable, no lambda in the download path. Jobs dedupe by `scope_key` (content
    hash of the exact image set — gallery/favorites changes rebuild naturally), live
    24h, and `zip-cleanup` (daily cron) reclaims expired objects + rows.
  - **A KILLED build is marked dead, not left "building"** (2026-11-30, `lib/zip/job-failure.ts`).
    `buildShareZip` marks only failures it lives to see; a build killed by the route's
    800 s limit or memory never reaches its catch. Two nets: `zip-build`'s `onFailure`
    (Inngest gave up after its retry) calls `failZipJob`, and `zip-cleanup` runs
    `markStalledZipJobs` after its delete pass, failing any job still pending/building
    6 h after it was requested (`ZIP_JOB_STALLED_AFTER_MS`; the longest real build on
    record is 4.8 min, but the clock starts at the click and builds queue two at a time).
    Both touch only live rows, delete the job's `zips/` key, and alert, awaited
    (`gallery.zip-job-died`, `gallery.zip-job-stalled`). The builder's "ready" write only
    lands on a row still pending/building; a job declared dead discards its ZIP instead. Found from two Okta Engineering
    Leadership Summit "Download All" builds that sat "building" for five weeks with no
    error anywhere; the guest saw a frozen toast for 20 minutes.
  - Shared core: `lib/gallery/download-core.ts` (share auth incl. PIN token, image
    selection) and `lib/zip/append-images.ts` (8-wide prefetch producer, 64MB
    high-water gate on the bytes archiver HOLDS: appended-but-unwritten plus
    unread output, `bytesHeldByArchive`; gating on the output buffer alone let
    a slow upload queue every photo in memory and OOM-killed Okta's 9.9 GB build
    at ~850 of 1,209, 2026-11-30) — sync route, prepare, and the builder use the same code.
  - Sync route internals: `maxDuration = 800`, `store: true` (JPEGs don't deflate),
    `Readable.toWeb(archive)`, 413 `{useJob:true}` above the caps (defense — prepare
    routes clients before they hit it), client-abort detection.
  - **Owner's selection ZIP (2026-10-11): `GET /api/events/[eventId]/download?images=<id,…>&name=<label>`.**
    The editor's "Download" on two or more selected photos (one photo still saves as a
    file). `getAuthUser` + `selectOwnerImages()` in download-core (the `events.user_id`
    filter lives there; foreign event = 404, foreign ids simply don't match, no display
    gate since the owner may take an original before its thumbnail). Same archiver stream
    and caps as the guest route; over them it answers 413 with the limit, because the
    background builder is keyed to a share (`zip_jobs.share_id`) and the whole gallery
    already has a ZIP on the share page. `&check=1` returns the decision as JSON so the
    editor shows the limit as a toast instead of navigating into an error body. The ZIP
    is named after the search when there is one (`WebexOne-2026-Pramod.zip`). Before
    this the editor fired one anchor click per photo, 200 ms apart (Justin, 2026-10-11).
    Test: `download-core.owner.test.ts` asserts the ownership filter was asked for.
  - PIN shares: verify-pin returns an HMAC download token (4h, share-scoped); bulk
    URLs carry `?dt=<token>` so the PIN never lands in access logs.
- **The payload comes in two parts on a big gallery** (lesson 200,
  `lib/gallery/first-screen.ts`). The page asks `GET /api/gallery/[slug]?part=first`: the
  same payload holding only the photos the first screen reads (the landing section whole,
  and every candidate the mosaic/crossfade pool rule examines), marked
  `partial: { imageCount }`, or the whole payload unmarked when the gallery is under 600
  photos, has no sections, is a selection share, or its first screen is over 60% of it.
  Then `?part=rest`, whose photos and sections replace the first part's; settings and
  branding stay from the first part. Only `part=first` (or a plain request) counts a view.
  `GET /api/gallery/preview/[eventId]` takes the same `part` parameter. Both routes read
  photos through `readGalleryImageRows` (`lib/gallery/image-rows.ts`). Parity on real
  galleries: `npx tsx scripts/triage/first-screen-parity.ts --largest 40`.
- `POST /api/gallery/[slug]/image-download` — one original, at the click, for every share
  since lesson 199 (built for the **per-image** PIN, `require_pin_individual`, whose
  shares alone carry its 300 per 10 min rate budget). Body `{imageId, dt?, pin?}`; it runs the same
  `authorizeShareDownload` as the ZIP with `kind:"individual"`, resolves the image
  through the same share-membership predicate, and returns a 10-minute download link
  (`getDownloadLink`).
- **Download links come from our own domain, `files.pixeltrunk.com` (2026-11-30).**
  Presigned R2 links live on `*.r2.cloudflarestorage.com`, which corporate web filters
  (Zscaler) file under "FileHost" and block: a client could download Highlights (small,
  streamed by the app) but never "All" (built into R2, handed over as a presigned
  link). Every SAVE link (zip `status`, zip `prepare`, `image-download`, and the owner's
  `GET /api/images/[imageId]` downloadUrl) now goes through
  `getDownloadLink` in `lib/r2/client.ts`: an HMAC-signed link to the Cloudflare Worker
  in `workers/files/`, which holds an R2 binding to `sps-prism` and serves the object
  with Range support and `Content-Disposition: attachment`. One definition of the link
  format, `lib/r2/file-link.ts`, is used by both sides (wrangler bundles it into the
  Worker); the handler is `lib/r2/file-server.ts`, tested with a fake bucket. Only keys
  under `zips/` and `events/` can be signed or served. Expired = 410 with a "click
  Download again" message; bad signature = 403; the bucket is never read for either.
  Config: `FILES_BASE_URL` + `FILES_SIGNING_SECRET` in Vercel (Production), the same
  secret as a Worker secret. Unset = presigned R2 as before (local dev, previews); half
  set = presigned plus a console error. Deploy, rotate and test: `workers/files/README.md`.
  **Display URLs (thumbnails, lightbox, cover) are still presigned R2**, so a guest
  behind such a filter may also see a gallery of broken images; moving them means a
  Worker request per tile (free plan: 100k/day), so it is a separate decision.

**Originals in the guest payload — two separate questions.** `GET /api/gallery/[slug]`
answers them separately, and they are deliberately NOT one flag:
- Saving: the payload carries NO `downloadUrl` for any share (lesson 199). Download asks
  `POST /image-download` at the click, which applies `allow_download`, the password
  cookie and the per-image PIN through `authorizeShareDownload`.
- `displayWithheld = require_pin_individual` → `originalUrl` and `settings.coverImageUrl`
  drop to the 800px rendition via `getWithheldDisplayKey()`.

Only the PIN forces the display step-down. A plain no-download share keeps its full-res
lightbox: dropping every proofing gallery to 800px is a visible quality regression, and
the presign is the real gate either way. But when a PIN *is* set, `originalUrl` must be
gated too — for a JPEG the display key **is** the original key, so a full-res lightbox
serves the identical bytes through a field that isn't named "download".

`getWithheldDisplayKey()` returns **null for video**, and the caller omits the asset:
an `.mp4` original passes through `getVideoDisplayKey` untouched and a `.mov`'s
rendition is a lossless `-c copy` remux, so neither is a safe stand-in. A PIN-gated
video therefore shows its poster frame in the lightbox (which is what the guest
`<img>` rendered anyway — there is no `<video>` element on that page) and the file
itself comes through the PIN endpoint.

The per-image PIN used to be enforced only in the browser while every original sat
presigned in the JSON, so a guest past the password gate could read them out of the
Network tab (pre-alpha audit 2026-08-10, lesson #56).

**Both PIN gates fail CLOSED.** `authorizeShareDownload` refuses with 403 when a
`require_pin_*` flag is set but `download_pin` is null — a reachable state, since the
sidebar's auto-generated PIN can be cleared afterwards. The previous
`pinRequired && download_pin` read silently handed the asset to everyone.

**Gallery Smart Stacks (live, filename-based — distinct from the dormant AI stacks):**
`grid.smartStacks` in event settings (Design → Grid) groups same-person photos in the
*shared gallery* into rotating stack cards, keyed on `parsedName`/`extractPersonName`
(`src/lib/gallery/stacks.ts`). Guest-side: a per-visitor "Stacks" toggle in the section
toolbar (persisted in `localStorage` as `stacks_<shareId>`, never global), stack cards
hover-offer "⬇ N" (single ZIP via `?images=`), clicking a stack opens a full-screen mini
gallery (`StackModal`), and the lightbox shows a member filmstrip with navigation
constrained to the stack. Preview mirrors all of it with downloads stubbed.

**Grouping vs. display (2026-09-27).** `buildStacks()` answers "who is in these files"
and is what `detectStackable()`, the mosaic cover and the single-person share title read.
Every grid that RENDERS stacks (guest `GalleryGrid`, the lightbox order in
`GalleryExperience`, the editor grid) goes through `buildDisplayStacks()` instead, which
adds one rule: **a view that would fold into ONE tile is laid out flat.** That is what lets
a photo booth section (every file named for the job, so one 98-photo tile) sit beside a
stacked headshot section with no per-section switch: Mason, when asked, said "one but
not all" is rare and he did not want to toggle sections. It also flattens a per-person
section. **A search does NOT flatten** (`{ view: "search" }`, reversed 2026-10-11): the
first cut flattened a one-name search too, and Justin searched Pramod in WebexOne and got
8 loose tiles with no stack to grab, the stack switch changing nothing (off = flat, on =
one stack = flattened). In a section, one group means the filenames tell no one apart; in a
search or a person chip, one group is the person the user asked for. Both grids and the
lightbox order pass the view. Known gap: a booth section with two or three camera
prefixes still stacks into a few tiles; add a per-section override only if that bites.

Email templates, analytics, stats, search, SPS, stacks, Inngest:
- `/api/emails/send`, `/api/emails/templates`, `/api/templates` (sending and delivery status: section 9e)
- `/api/analytics/overview`, `/api/analytics/engagement`, `/api/stats`
- **`/api/stats` is served from a per-account cache** (2026-11-24, migration 103, `src/lib/dashboard/stats.ts`). Counting live was 31 requests and ~2.5 s for the 1,473-gallery account, and the first thing to 500 when the database was busy; a cached read is ~0.07 s. Fresh (<5 min) rows are served; stale rows are served and recounted in `after()`; a gallery create, duplicate, delete, SPS import, Scout-road or website-gallery creation calls `invalidateDashboardStats`, which stores an EMPTY row so the next read recounts. Photos added by upload or import catch up within the 5-minute window. Two invariants, both found by review: **every `computed_at` comes from the database clock** (`dashboard_stats_clock()`, and `invalidate_dashboard_stats` stamps itself), because `store_dashboard_stats` orders writes by start time and two servers' clocks can differ enough to let a pre-delete recount beat the delete; and **an empty archive stores the empty marker, never skips the write**, since a skipped write leaves an older non-zero row standing forever. A new place that creates or deletes a user's gallery calls `invalidateDashboardStats` after its write succeeds.
- `GET|POST /api/picks`, `GET|PATCH /api/picks/[id]` — picks links (section 9f)
- `POST /api/search/warm` — the search page opened: wakes the text model and reads the search index into memory (one read per 10 minutes, migration 113)
- `GET /api/search` — `q`, `eventId?`, `type?` (auto|semantic|filename|faces). Filename search is the `search_images_by_filename` RPC (migration 106, owner-scoped in the database, literal match; served by the `pg_trgm` GIN indexes of migration 107, so a substring that matches nothing returns in ~0.15 s instead of scanning 1.68 M rows); semantic is `search_images_by_embedding`, plus, without an `eventId`, the galleries whose written note holds every word (section 9g). Never pass the caller's event list in `.in()` (lesson 219).
- `/api/sps/import`, `/api/sps/enhancements/[eventId]` *(enhancements depend on dormant AI)*
- `POST /api/stacks/[stackId]/cover` *(dormant AI)*, `/api/inngest` *(dormant)*, `/api/admin/batch-thumbnails`

---

## 9. SPS Integration

> **Corrected 2026-08-10 — the shared-bucket premise below is false.** SPS v2 serves from its own public lane (`pub-7363d57d….r2.dev`); the archive stores in `sps-prism`. A `ListObjectsV2` against `sps-prism` with an SPS key prefix returns 0 objects. `/api/sps/import` as written would therefore create rows pointing at keys the archive cannot read — ghost tiles. A real import must copy bytes; SPS additionally re-compresses on ingest (~⅓ the bytes at identical pixel dimensions), so it is a lossy source. See `scripts/backfill-sps-fou26.ts` for a working byte-moving import and `tasks/sps-fou26-backfill.md` for the measurements.

Binaries are stored at `events/{eventId}/originals/{filename}`. Importing from SPS (`/api/sps/import`) creates metadata rows pointing at existing R2 keys — which was intended to be zero-copy, no re-upload. The enhancements export (`/api/sps/enhancements/[eventId]`) returns AI-derived sections/stacks/scene tags and therefore only produces meaningful output once the Modal pipeline is active.

---

### Pulled galleries arrive with the client logo in the cover (2026-10-24)

A pulled gallery starts with the new-gallery cover (mosaic, Insert, title
below-left) like any other, and the one thing that still took a hand was the
logo: Insert with no `logoKey` draws a plain mosaic, so Mason uploaded the
client logo in Design > Cover after every import. SPS holds it per event, and
since 2026-10-24 its archive API sends it as `logoUrl` on `GET /events` and on
every manifest page's `event` (the manifest matters: the archive event is
created from the first manifest page, not from the list).

**Which image, and on what color (2026-11-05).** `logoUrl` is the SPS gallery
Background Image (`gallery_overlay_url`, a public URL on its photo CDN) when the
host set one, else the header logo (`header_image_url`). It was the header logo
alone until then, and hosts usually upload the header version WHITE for a dark
header bar, so Confluent's arrived as an invisible white wordmark on the white
Insert hole while its Background Image was the black one. The header fallback
is Mason's call (64 of 128 SPS events with a header logo had no Background
Image): a possibly-white logo beats none, and it is one click to change. With
it comes `logoBackground`, the colors the logo was designed to sit on (gallery
background for a Background Image, header background for a header logo, never
crossed), and the pull paints `cover.mosaic.insert.fill` with it. That pairing
is what actually keeps a logo readable: MSFT Accelerate's Background Image is a
white wordmark on a #027bcc gallery. `insert.fill` also colors the gutters
between tiles, so a colored logo background gives the whole mosaic colored
gutters, which reads as the client's brand. A gradient (9 of 135 on
2026-11-05) gives its FIRST stop (`logoInsertFill`), because the Insert fill is
one color and the first stop is usually the main brand color (Mason), the same
stand-in SPS uses (`split(',')[0]`). It averaged the stops for an hour on
2026-11-05, which made muddy colors nobody chose on multi-hue gradients; the stops arrive in full for a gradient Insert later.

`src/lib/sps-integration/pull-logo.ts` does the copy, called by `startSpsPull`
once the event row and its intake section exist and BEFORE the pull job is
queued, so nothing else is writing `settings` yet:

- **Type from the bytes.** `classifyLogoBytes` uses `sniffImageMime` for
  PNG/JPEG/WebP; SVG is text, so it is accepted only when the document opens
  with an `<svg` root (after any XML prolog, comment or DOCTYPE) and the
  content-type header does not say something else entirely. A GIF or TIFF is a
  real image and still refused: the key's extension drives how the raster job
  and the editor load it, and `COVER_LOGO_EXTENSIONS` is the accepted set.
- **Bytes before the pointer.** `uploadToR2(coverLogoKey(eventId, ext))` runs
  first; only then is `settings.cover.mosaic.logoKey` written, with the same
  `settings` object that was inserted (no re-read, no race).
- **Fail-soft by contract.** A logo that cannot be fetched, is over 5 MB, or
  is not an accepted type is a `sps.pull-logo` system error and leaves
  `logoKey` unset, and the Insert fill untouched (the color rides with the
  logo): the gallery has the plain mosaic it had before. The pull is
  never failed for its branding. The fetch waits at most 10 s, because the
  import click waits on it.
- **One home for the key.** `COVER_LOGO_EXTENSIONS` and `coverLogoKey()` in
  `src/types/event-settings.ts` are shared with the Design > Cover upload route
  (`/api/events/[eventId]/cover-logo`); `pinnedCoverLogoKey` is their read-side
  twin, so the IDOR pin and the writer agree on the shape.

With the key set, the editor's live mosaic inserts the logo on first open and
the email raster (`cover-raster`, requested by `coverRasterStatus` when it is
missing or stale) composes with it. Probe:
`npx tsx scripts/triage/sps-cover-logo-probe.ts --list` (does SPS send the
field, read-only via the stored token) and `… <eventId> [--raster]` (does the
row name a logo, is the object in R2, is the key pinned).

### Delivery recap (2026-10-09)

What SPS knows about how an event's photos reached its guests, shown to the
client. Built because a happy client left for a cheaper vendor after a year:
the buyer had seen a line item, never the delivery.

- **Source.** SPS `GET /api/integrations/archive/events/[eventId]/recap`
  (token + ownership, `archive_event_recap()` SQL function, service-role only).
  Aggregates only: guests (people with any record: merged sign-ins plus gallery
  recipients who never signed in; the number every surface leads with), check-in
  entries, camera frames and AI renders, galleries
  sent (every guest share, QR included), distinct recipients, opened and total
  opens, seconds from a guest's LAST frame to their gallery leaving (median,
  p90, under 60 s / 300 s, measured), and per-hour sent/opened buckets in the
  SPS owner's timezone. No name, email, phone, image id or token.
- **Snapshot.** SPS deletes events ~3 months after completion, so the archive
  keeps the only durable copy: `events.recap` + `recap_fetched_at` (migration
  095), written by `snapshotRecap()` at the pull's `finish` step and by
  "Refresh numbers" on the share page (`POST /api/events/[eventId]/recap`). A
  failed refresh keeps what is stored. Contract: `src/lib/recap/types.ts`;
  `normalizeRecap()` is the ONE parse point.
- **Floor (a default, not a ban, since 2026-12-07).** `RECAP_FLOOR` (20
  guests, 20 galleries) decides where the composer's "Include the delivery
  recap" switch STARTS: on at or above it, off below with a one-line reason.
  Any event with numbers gets the switch. `shouldMailRecap(recap, requested)`
  is the one rule, used by the composer (switch and preview) and the send
  route: explicit true mails any recap, explicit false none, anything else
  defers to the floor. It used to be a ban with no switch, and two 15- and
  18-guest holiday galleries went out without the card Mason expected.
- **Email.** `recapCard()` in `src/lib/email/shell.ts`, after the gallery
  block, before the guest-list card. Table cells for the bars (Gmail strips
  SVG), tiles two to a row (2 × 2) at every width from ~342px up, one per row below. `includeRecap` on `/api/emails/send`
  is a request; the server reads the recap from the owner's event row.
- **Page.** `/recap/[slug]` → `RecapExperience`, data from
  `GET /api/recap/[slug]` (`resolveRecap()`), share-gated like the gallery
  (same slug, `gallery_auth_<slug>` cookie, expiry). Lead frames come through
  the share's scope and the cover's stack-deduped pool. Writes nothing; not a
  gallery view. Its "finished photos" and "carrying a name" counts are
  DISTINCT PHOTOS, keyed by `original_filename` (`photo-count.ts`), not rows:
  F1 Cash App keeps each frame twice (framed "Overlay" beside clean "Prints")
  and the page said 896 for 448 frames (2026-10-26). Measured that day, every
  same-name group in an event is one picture in two versions (same capture
  time), so the name is a safe key; a nameless row counts on its own.
- **Hand-editing a snapshot.** When SPS's numbers are wrong for a reason the
  archive cannot see (F1: Joey deleted and re-uploaded the photos a day later,
  so capture times moved to the re-upload, every original gallery became
  untimeable, and test re-sends landed on Saturday), recount from SPS's
  `share_links` filtered to the shooting day (aggregates only), set
  `lastFrameToSend` to nulls and 0 (the speed tile hides), null the capture
  window (the date falls back to `event_date`), and write `events.recap`. Back
  up the old value first. A Refresh on the share page's recap panel then
  OVERWRITES the edit with SPS's numbers again.
- **Paste-ready cards.** `GET /api/recap/[slug]/card/{wide|square}` renders a
  PNG with `next/og` (satori) on demand: no raster job, nothing stored, same
  gate. Fonts fetched once per instance from Google (`card-fonts.ts`);
  satori needs TTF, so a woff2-only answer degrades to its default faces.
- **Client logo.** `events.settings.recap.clientLogoKey` (`recap/<eventId>/…`
  in the private bucket, presigned on read), `PUT/DELETE
  /api/events/[eventId]/recap/logo`. The page shows the photographer's lockup
  alone until a logo exists.
- **From the editor.** The event header shows "Recap" (opens `/recap/<full share
  slug>`) when the snapshot and a full share exist, else "Build recap": refresh
  from SPS, then the full share, else the newest active share (a curated
  selection stays curated), else mint a full share. Hidden when the event is
  not SPS-linked. The share page's panel and the email card are the other two
  ways in.
- **AI looks.** `aiLeads` (eight renders spread across the event, by
  `sps_source_image_id`) and `archive.aiRenders` feed an "AI looks" section on
  the page when the event had renders.
- **Shooting days.** `shootingDays()` in `chart.ts` keeps the chart and the
  email bars to the capture window: a gallery re-sent a week later counts in
  `linksSent` but is not a day the booth was open.

## 9b. Scout integration (built 2026-11-23, not yet deployed)

Scout is the TDP crew app (its own Supabase project, `ezubznenjcogwocccznj`,
repo `~/Projects/TDP/scout`). Its "Postcards" are crew behind-the-scenes photos
filed under a gig. Pixeltrunk archives them, runs the normal AI lane on them,
tells Scout which crew are in each one, publishes chosen shots to the website's
BTS scenes, and tells Scout who worked which gig from the EXPOSURE calendar.
Code: `src/lib/scout-integration/`, routes `src/app/api/integrations/scout/`,
schema: migration `102_scout_integration.sql`.

**Auth.** Header `X-Scout-Key`, compared in constant time (`timingSafeEqualStr`)
with `SCOUT_INTEGRATION_KEY`. Unset on the server = 503 with a message; missing
or wrong = 401. The proxy lists exactly `/api/integrations/scout/` as public
(no session), so `requireScoutKey()` is the only gate and every handler calls it
first. All database work uses the service client with a 30 s deadline per call.

**Owner.** Every row belongs to the `user_id` of the `tdp-website` gallery
(looked up per request, never hard-coded): the studio account that also owns the
crew roster and `crew_faces`. No `tdp-website` gallery = 503.

**Routes.**

| Route | What it does |
| --- | --- |
| `POST /postcards` | Archive one postcard. Body `{postcard_id, gig_id, gig_title, gig_start?, taken_at?, author_email?, image_url, width?, height?}`, plus for a clip `media_type: "video", video_url, duration_s` (`image_url` is then the poster). 201 `{image_id, status, created: true, ai_index_requested}`; a repeat answers 200 with the existing link. |
| `GET /postcards/:id` | `{status, media_type, image_id, aesthetic_score, crew: [{email, display_name, confidence}], published_target, published_at}`. |
| `DELETE /postcards/:id` | Unpublish, then delete (see below). |
| `POST /postcards/:id/publish` `{target}` / `DELETE` | Put the photo in / take it off a website BTS scene. |
| `GET /publish-targets` | `bts/headshot-booth`, `bts/photo-booth`, `bts/anti-booth` with labels. |
| `GET /gig-crew?from&to` | Array of `{calendar_event_id, start, end, title, kind, city, venue, crew: [{email, display_name, source, on_roster}]}`, window at most 120 days. |

**Ingest (POST).** Idempotent on `postcard_id`, the primary key of
`scout_postcard_links`. Order: link exists? return it. Otherwise ensure the
private `scout-road` gallery ("Scout Road (crew BTS)", no share is ever made)
and one section per `gig_id` (`job_meta = {kind: "scout-gig", scout_gig_id,
scout_gig_start}`, a partial unique index stops a duplicate; a taken section
NAME moves to "title · date", then "title · gig id"). Then fetch the image
(`fetch-image.ts`: https only, Scout's storage host and `/storage/v1/object/`
only, no redirects, 30 s deadline, 40 MB counted while streaming, JPEG magic
bytes) and write in the order of `scripts/upload-folder-to-section.ts`: R2 bytes
→ `images` row → CLAIM (insert the link; a 23505 means a concurrent POST won,
so this one deletes its photo and returns the winner's) → `section_images` →
`generateThumbnailsFromBuffer` → `processing_status = complete` → EXIF
(Scout's zoned `taken_at` only when the file has no capture time). A failure
before `complete` rolls back the row (cascading the claim) and the R2 objects,
so a retry starts clean; if the row itself cannot be deleted, its bytes stay
and it is marked `failed`. The image is fetched before the gallery or gig
section is ensured, so a bad URL leaves nothing behind. Then the same Inngest events `/api/upload/complete`
sends, `ai/index.requested` and `focal/auto.suggest`, AWAITED (a failed send is
a `system_errors` row; the 30-minute ai-index sweep picks the gallery up).
`maxDuration = 120`, as for `/api/upload/complete`.

**Clips are filed SILENT (Mason, 2026-11-24).** Crew phone clips record
conversations and client names, and only clips an admin stamps Site-worthy in
Scout are sent at all. The path, in order:

1. **Refusals with no writes.** `VIDEO_MUTE_URL` unset → retryable **503**.
   `video_url` is read once in memory (same host and path rules, no redirects,
   60 s, 50 MB counted while streaming) and must be an MP4 with a video track,
   H.264 (`avc1`/`avc3`) and at most 61 s by its own `mvhd`: HEVC (some
   Android phones, uploaded as-is from Scout's web app; iOS re-encodes to
   H.264) is a **415**, an overlong clip a **400**. Too little of the time
   budget left → **503**. None of these creates the gallery, a section, a row
   or an object, and Modal is not called.
2. **Gallery and gig section are ensured**, then the budget is checked AGAIN.
   From here on, a refusal can leave the (empty, reused) gallery and gig
   section behind, but never a row or a clip object.
3. **The cleanup job is scheduled BEFORE Modal is told anything**, for every
   attempt (Inngest `scout/clip.cleanup`, the send bounded to 5 s). If it
   cannot be scheduled: **503**, Modal is not called. The job
   (`scout-clip-cleanup`) sleeps past the upload URLs' life
   (`mutePutTtlSeconds` + 60 s), then ALWAYS deletes the staged copy, and
   deletes the original and posters only when no row uses the original. Keys
   are derived from the two ids (`clipKeys`), never handed in. A run that
   exhausts its retries is reported (`scout.clip-cleanup-failed`). This one
   job removes a late PUT from Modal, the leftovers of a request killed
   mid-rollback, and the staged leftover of a success.
4. **Modal `mute_video`** (its own endpoint, `processMutedVideoViaModal`) gets
   Scout's signed URL, reads it once, and writes the silent copy to a STAGING
   key, `scout-staging/<event>/<image>.mp4` (top-level, so one R2 lifecycle
   rule covers it), plus three posters. Never to `originals/`. An old
   deployment has no such endpoint: 404 → **503** (no row, no clip object).
   Modal's 303 for a long call is followed only to its own host, by GET, with
   a short pause between polls; a 404 on that result URL means the result
   expired (an ordinary failure, not "not deployed"). Any other redirect is an
   error.
5. **The staged bytes are judged** by this server's own parser
   (`assertStoredClipIsSilent`, `src/lib/video/mp4-tracks.ts`) against an
   ALLOW-LIST (`mp4SilentH264Problems`): exactly one `moov`, no `moof`/`mvex`,
   exactly ONE track, of handler `vide`, with an `stsd` whose every sample
   entry is `avc1`/`avc3`. A second track of any kind, an audio track
   relabelled `vide`, any other entry (`mp4a`, `apac`, `enca`, ...), or a
   parse error is refused, as is a length over
   `SILENT_R2_MAX_DURATION_SECONDS` (61 s, no slack). Exactly one box is
   allowed at each step of the checked chain (`mdia` > `hdlr`, `minf` >
   `stbl` > `stsd`): a second one is refused. A 415 is returned only when the
   one video track's entries are all a non-H.264 video codec (re-export);
   anything else, e.g. `[avc1, mp4a]`, is the pipeline's fault: 502. A
   read-back over the cap is a 502.

   **Accepted risk: unreferenced bytes are not inspected.** The check reads the
   box structure and the sample descriptions, not every byte: media data that
   no sample table points to (bytes in `mdat` outside any sample), and the
   payloads of `uuid`, `udta`, `free` and `meta` boxes, are not decoded. A
   player plays only what a track's sample table describes, and that is
   verified to be one H.264 video track. Such bytes could only come from a
   misbehaving `mute_video`: `-map 0:v:0 -an` writes a fresh file containing
   only the video samples (and `-map_metadata -1` drops the metadata).
6. **Exactly the checked bytes are filed**: the server copies the staged
   object to `originals/` with `CopySourceIfMatch` = the ETag of the read it
   judged (a staged object replaced since is refused by R2), then HEADs the
   original and requires the same ETag and size. Any mismatch rolls back. Then
   the row, claim, section link and `complete` are written (right after the row
   insert, the staged copy is deleted best-effort with a 3 s limit, so a filed
   clip does not depend on the cleanup job being registered), with
   `duration_seconds` and `file_size` from those bytes. On any failure the
   request also rolls back at once (row, original, posters, staged copy).

Because the stored original is the silent file, every downstream copy is
silent, and because the cap equals the R2 video lane's limit for a known-silent
clip, every accepted clip publishes there (`kind: "video"`, `posterUrl`,
`videoUrl`). The row is `media_type video`, `has_audio false`, complete with
posters, so the request answers `ready`; no AI event is sent (the AI lane reads
images only) and GET reports no crew for a clip.

**Time budget.** `VIDEO_REQUEST_BUDGET_MS` (285 s, inside the route's 300 s)
counts from the moment the POST arrived (the route passes its own start time).
Under 90 s left before Modal → 503 with nothing written; otherwise Modal gets
what is left minus 60 s. The writes after the pipeline run on a client whose
every call stops at the budget's end minus `ROLLBACK_RESERVE_MS` (12 s;
`deadlineFetch`, `src/lib/net/deadline-fetch.ts`), and the rollback gets its own
10 s window, so a burst of slow gateway answers fails the request cleanly
instead of the platform killing it mid-write.

**Contract with Scout: the clip URL is signed for 900 s (15 min).** Scout's
bridge signs the MP4 URL for 15 minutes, comfortably above this route's 285 s
budget, so Modal's read never meets an expired URL inside a request that can
still succeed. If Scout ever shortens it below the budget, clips fail with a
pipeline error (refused and rolled back, never filed with audio).

**Time budget.** The budget (`VIDEO_REQUEST_BUDGET_MS`, 285 s, inside the
route's 300 s) counts from the moment the POST arrived (the route passes its own
start time). If less than 90 s is left before Modal would be called, the request
is refused with a retryable **503** before anything is written; otherwise Modal
gets what is left minus 60 s kept for the read-back and the row writes. There is
no floor, because a floor is what let the old version overrun.

**One source of truth: the stored bytes.** This server downloads the file Modal
stored and reads it with its own parser (`src/lib/video/mp4-tracks.ts`): any
`soun` track, no `vide` track, a video sample entry that is not H.264
(`avc1`/`avc3`), an unreadable length, or a length over
`SILENT_R2_MAX_DURATION_SECONDS` (61 s, NO slack) rolls everything back. The
row's `duration_seconds` and `file_size` come from those bytes, never from the
pipeline's report or our first read of Scout's URL. The row is
`media_type video`, `has_audio false`, complete with posters, so the request
answers `ready`; no AI event is sent (the AI lane reads images only) and GET
reports no crew for a clip. Because the stored original is the silent file,
every downstream copy is silent, and because the ingest cap equals the R2
video lane's limit for a known-silent clip (61 s; the 60 s line is for clips not
known silent), every accepted clip publishes on the R2 video lane, whose
playable file is that original (the site gets `kind: "video"`, `posterUrl`,
`videoUrl`). POST `maxDuration` is 300 s.

**No signed URL in an error.** Every message on the clip path (ffmpeg and Modal
error text, fetch failures, rollback reasons, `system_errors`, the route's log
and response) goes through `scrubSignedUrls` (`src/lib/net/scrub-urls.ts`),
which replaces each URL's query string with `?<redacted>`; Modal scrubs its own
errors the same way (`scrub_urls`) and does not chain the original exception.

**Client BTS bonus (Mason, 2026-11-24).** Crew-loved postcards (2+ Banger
stamps in Scout) go into the CLIENT's own gallery, 24 h after qualifying unless
an admin pulls them; a pull removes them. Scout decides when; Pixeltrunk only
places and removes on request (`src/lib/scout-integration/client-bts.ts`). NDA
gigs are allowed here (the client's own private gallery).

- `GET /client-galleries?date=YYYY-MM-DD&days=N[&calendar_event_id=…]` (days
  1–31; `date` may be left out when `calendar_event_id` is given, and then only
  calendar and series matches come back) → `{ "candidates": [{ "event_id",
  "name", "date", "client_name", "match": "calendar" | "series" | "date" }] }`.
  In that order: `"calendar"` = a stored `event_intel.calendar_event_ids`
  entry IS the asked id; `"series"` = only the recurring series matches (same
  base id before `_`, e.g. last month's instance: Scout must never auto-link
  on it); then `"date"` = galleries dated in `date - 1 .. date + days`; never Scout Road,
  the website or Work galleries; at most 30, newest first in each group;
  `client_name` is the payer organisation, else the end brand.
- `PUT /postcards/:id/client {event_id}` → `{ "ok": true, "event_id",
  "section_id" }`. 404 unknown postcard or not one of the studio's client
  galleries, 409 not archived yet or a locked "Behind the scenes" section.
  Idempotent; a different `event_id` moves it, and a MOVE makes, verifies
  and records the new copy FIRST and only then deletes the old one, so a
  failed move (409 locked or not ready, 502 copy check) leaves the shot in
  its old gallery.
- `DELETE /postcards/:id/client` → `{ "removed": true|false }` (idempotent;
  an unknown postcard is `{ "removed": false }`). `DELETE /postcards/:id` now
  removes the client placement first (`deletePostcardEverywhere`).

**Data model: a COPY, not a link.** `images.event_id` is single-owner and every
client path reads an event's photos by it (the guest gallery's
`readGalleryImageRows`, the ZIP and downloads in `download-core`, share scope,
favorites); a section link to the Scout Road row would show in none. So the
copy is a new `images` row owned by the client event, with its own R2 objects
(original by ETag-matched server-side copy, plus the three posters), marked
`is_crew_bts` and inserted with `ai_indexed_at` set. `scout_postcard_links`
records it (`client_event_id`, `client_image_id`, `client_section_id`,
`client_placed_at`; migration 102), so a pull deletes exactly that row and its
objects, and only if it is a crew BTS copy in the recorded gallery. It sits in
a "Behind the scenes" section (found by name, else created last with
`job_meta.kind = "scout-bts"`), which Rebuild keeps. A clip copy is the silent
stored original, re-judged with the clip checks before copying. It plays in the
client gallery from that mp4 (signed R2 URL), never Stream. A pull removes the
copy even from a locked section: the copy is Scout's.

**Kept out of the client's photos.** Explicit `.eq("is_crew_bts", false)` in:
the AI batch select and its count (`index-event.ts`), /people (3 reads,
`index-people.ts`), face-cluster naming (`cluster-event.ts`), Highlights pool
and count (`highlights/propose.ts`), the mosaic cover pool (`cover/pool.ts`),
the recap photo count (`recap/payload.ts`), Sort into sections / Rebuild and
its preview (`auto-sections`, `section-plan`), the scene planner
(`scene-plan`). A guard test (`crew-bts-exclusions.test.ts`) counts them. By
construction: no faces and no embedding ever exist for the copy, so face
clustering, selfie search, identity scan, smart sections and Highlights picks
cannot see it; its filename is never a person and every copy is its own
singleton stack (a plain card). There is no client "new photos" email in this
app. Not excluded (by design): the gallery, share scope, favorites, ZIP and
downloads. Not excluded (noted): the recap's section count includes the
Behind-the-scenes section.

**Release steps for clips, in order** (none of them done by the branch):
1. `modal deploy modal/video_pipeline.py`. It prints two endpoint URLs now:
   `process_video` (unchanged, keeps `VIDEO_PIPELINE_URL`) and `mute_video`.
2. Prove the mute endpoint before the app uses it: POST it a short test clip
   with sound and check that the answer says `muted: true` and that the staged
   object has no audio stream (`ffprobe`). Also check one portrait phone clip
   keeps its rotation on Modal's ffmpeg.
3. Set `VIDEO_MUTE_URL` (the `mute_video` URL) on Vercel, Production. Until it
   is set, clip POSTs answer 503 and nothing is written.
4. Add an R2 lifecycle rule on the archive bucket: delete objects with prefix
   `scout-staging/` 1 day after creation. It is the backstop if the delayed
   cleanup never runs. (Staging is top-level precisely because lifecycle
   rules match by prefix only.)
5. Deploy the app (migration 102 first, then the code). The deploy workflow
   re-syncs Inngest; confirm `scout-clip-cleanup` is listed in the Inngest
   dashboard, since a new function has failed to register before.
6. Client BTS: with migration 102 applied (it adds `images.is_crew_bts` and
   the `client_*` columns), PUT one postcard into a test client gallery, open
   its share link and the ZIP, then DELETE it and confirm both are gone.
7. Send one real Site-worthy clip from Scout and confirm: row `has_audio false`,
   nothing left under `scout-staging/` for it (after the cleanup job's
   wait, about 6 minutes), and the website plays it silent.

**Status.** `ready` = complete and `ai_indexed_at` set (a clip: complete with posters); `failed` = upload failed
or the AI lane gave up (`AI_INDEX_MAX_ATTEMPTS`); else `processing` (including
while `AI_INDEXING_ENABLED` is off).

**Crew in a photo (GET).** Only when `ready`. `scout_image_crew_candidates()`
returns, per face, the top crews by their best reference face (cosine, the
same scoring as `match_person_cluster_to_crew`, per face because one new photo
has no cluster yet). `pickCrewMatches()` names a face only through
`decideAutoConfirm` (0.70 and a 0.10 lead, the engine's own rule) and keeps one
entry per person. Crew only: nothing reads `persons` or a guest name, and
nothing is written. Scout shows these as tags a person can remove.

**Publish.** Same mechanics as `/api/site/gallery`: membership of the
`tdp-website` gallery's scene section IS publication (`getWebsiteSection` +
`syncSitePublication`, which also schedules the `TDP_SITE_REVALIDATE_URL` ping).
One scene at a time (a new target takes it off the old one, after the new
scene's lock is checked). A lane copy that
fails is a 502, never a quiet success; a locked section is 423; a photo not yet
`complete` with thumbnails is 409.

**Delete.** Refused (423) when the photo sits in a locked section. Otherwise off
every website section first, and synced whenever the row is published
(`site_published_at`), even with no membership left, so a retry after a failed
sync cannot orphan the public copy. Then: if a person also filed it in another
non-website, non-`is_auto` section, only the Scout Road copy and the link go;
otherwise the row is hard-deleted (cascades the link, faces, section links) and
`deleteImageAssets` removes the original and the three thumbnails, with failed
keys reported.

**Gig crew.** `listEvents("exposure")` with a day of slack each side, then
filtered on the day the calendar wrote; only `gig` and `setup` entries.
Attendee emails pass through lower-cased (calendar/resource addresses dropped),
named from the roster by primary email or alias; `on_roster: false` marks an
invitee who is not crew (a client contact can be on the invite). Title names resolve through
`crewNameKey` on the whole name, then the first name, only when exactly one
crew member answers; otherwise they come back with `email: null`. One entry per
person; the attendee wins. A calendar that cannot be read is 502, never `[]`.

**Kept out of the way of the rest of the app.** "Scout Road (crew BTS)" is in
`NON_PERSON_GALLERIES` (like Staff Photos, lesson 146), and "Rebuild all
sections" keeps `scout-gig` sections (`rebuildKeepReason`).

---

## 9c. Books integration (built 2026-12-07, not yet deployed)

TDP Books (the studio's proposal and inbox app, repo `~/Projects/TDP/tdp-books`)
hears from guests who want the photos taken of them at an event. Books works
out which SimplePhotoShare event the guest was at and which SPS photos are
theirs, then asks Pixeltrunk for a link to exactly those photos and emails it.
Code: `src/lib/books-integration/`, routes
`src/app/api/integrations/books/guest-share/`, `.../event-search/` and
`.../guest-find/`. No migration.

**Auth.** Header `X-Books-Key`, compared in constant time with
`BOOKS_INTEGRATION_KEY` (`requireBooksKey()`, the Scout gate's shape with its
own header and key). Unset = 503; missing or wrong = 401. The proxy lists
exactly `/api/integrations/books/` as public. Not rate-limited (neither are the
Scout or site routes). Every answer is `Cache-Control: private, no-store`.

**Two secrets, two jobs.** `BOOKS_INTEGRATION_KEY` is the door (Books holds the
same value; rotate it whenever needed). `BOOKS_GUEST_SLUG_SECRET` is what guest
slugs are derived under (Pixeltrunk only, at least 16 characters). When it is
unset or too short the route answers 503 `{error, code: "not_configured"}`,
after the key check. It must not be rotated: links already mailed keep
working, but a guest who asks again would get a second link beside the first.

**Owner.** The same rule as Scout: the `user_id` of the `tdp-website` gallery,
looked up per request. An event of any other account is "not on Pixeltrunk".

**`POST /api/integrations/books/guest-share`**

Body: `{spsEventId: uuid, spsImageIds: uuid[] (0 to 200), guestKey, label?}`.
`guestKey` is an opaque hash Books derives from the guest's email (16 to 128
characters of `A-Z a-z 0-9 _ - + / = . :`, so never an address); `label` is at
most 80 characters. Anything else is a 400 `{error, code}`: `code` is
`too_many_photos` above 200 ids (the gallery readers put a selection's whole id
list into one request URL), else `invalid_body`.

200 answers:

| `status` | Meaning | Other fields |
| --- | --- | --- |
| `event_not_on_pixeltrunk` | No event of the studio account has `settings.spsEventId` equal to `spsEventId`. | none |
| `ok` | The guest's link. | `event`, `share`, `gallery`, `unmatchedCount` |
| `no_photos_matched` | Event found, none of the SPS ids are in it. | `event`, `share: null`, `gallery`, `unmatchedCount` |
| `sharing_expired` | Event found, but the event's own share expiry (`settings.sharing.expiresAt`) has passed. No link is made, and an existing one is not handed out again (it is left as it is, not rewritten). | `event`, `share: null`, `gallery: null`, `unmatchedCount` |

The answers are decided in this order: `event_not_on_pixeltrunk`, then
`link_disabled` (below), then `sharing_expired`, then `no_photos_matched`, then
`ok`. So a guest whose link was switched off, and an event the owner has
closed, never get `no_photos_matched` with its main-gallery link, even when
none of the ids map.

409 answer: `{status: "link_disabled"}` and nothing else. This guest's share
exists and the owner switched it off, or it is past its own `expires_at`.
Nothing is minted in its place and the row is not touched; the answer stays 409
until a person switches the share back on (or clears its expiry) in Pixeltrunk.
The same answer is given when the switch-off lands in the middle of a request.

`event` is `{id, name, eventDate}`; `share` is `{url, imageCount,
passwordProtected, expiresAt}`; `gallery` is `{url, passwordProtected,
selfieSearch}` or null; `unmatchedCount` is how many of the SPS ids have no
photo in this event. `imageCount` is the number of the share's photos the
gallery shows today (thumbnail made, not a cover upload), so it can be lower
than the number shared while photos are still processing. A failed database
read is a 500 (reported to `system_errors`), never `no_photos_matched`.

**How it works.**

- SPS ids map to Pixeltrunk photos through `images.sps_image_id`, inside the one
  event only, read 100 ids at a time. A photo still being processed is included
  in the share; the gallery shows it once its thumbnail exists.
- The share is an ordinary `selection` share with the event's posture:
  password (hashed here), allow-download, allow-favorites and expiry from
  `settings.sharing`. `custom_message` is left empty.
- **No download PIN, ever** (Mason, 2026-12-07: "download all for custom
  galleries like that should not require a pin, even if the whole gallery
  does"). The mint writes `download_pin` null and both `require_pin_*` false
  whatever the event's settings say, and every later request clears a PIN that
  got onto the share. The event's download-PIN write-through
  (`src/lib/shares/pin-write-through.ts`, called by
  `PUT /api/events/[eventId]/download-pin`) skips Books guest shares by the slug
  mark and skips links minted from them, so a PIN change on the event cannot
  put one back. A link a guest mints from a Books share copies its parent's PIN
  fields through `derivedSharePins`, so it has none either.
- **Every later request for the same guest re-applies that posture**, not only
  the photo set: the password (checked against the stored hash with
  `verifyPassword`, re-hashed only when it changed, cleared when the event has
  none), expiry, allow-download and allow-favorites, and the PIN fields are
  cleared. Only what differs is written, and the write is conditional on the
  share still being active.
- **One share per (event, guest), with no column for it.** The slug is derived:
  `bk-` plus the first 16 base64url characters of
  `HMAC-SHA256(BOOKS_GUEST_SLUG_SECRET, "books-guest-share:v1|<eventId>|<guestKey>|0")`.
  The same guest asking again computes the same slug, so the lookup is one read
  and the unique index on `shares.slug` settles two requests at once. The guest
  key is never stored. There is one slug per guest per event, for good.
- **The `bk-` slug is how the app knows a Books share** (`marker.ts`:
  `isBooksGuestSlug`, and `isBooksGuestShare`, which also follows
  `parent_share_id` so a link a guest mints from a Books share counts). Chosen
  over a column because the mint already owns the slug: it is unique, written
  by the server, never rewritten by any route, and every other writer makes
  `nanoid(10)`, so a share can neither lose the mark nor gain it. A failed
  parent read throws; "could not tell" is never "not a Books share".
- **Photos removed from a guest's set leave the links minted from it.** After
  the share is brought up to date, every share whose `parent_share_id` is this
  one is cut down to the photos the parent still holds; a child left with none
  is switched off. Checked on every request, so a narrowing that failed half
  way is finished by the next call.
- `gallery` is the event's newest active, unexpired `full` share (the pick the
  share and recap screens make). It is never created here. `selfieSearch` is
  `selfieSearchAvailable()`: the owner's toggle and "this event has faces".
- **Links come from the production host or not at all.** In a production build
  `booksPublicBaseUrl` returns `https://app.pixeltrunk.com` when
  `NEXT_PUBLIC_APP_URL` is unset or equal to it, and refuses (a reported 503)
  for any other value: a preview host, http, localhost. Outside a production
  build the configured address is used.
- The log line holds ids and counts only (no slug, guest key or label). A new
  share writes a `share_created` activity row with `metadata = {via: "books",
  imageCount, label}`, through `after()` so the function is not frozen before
  the write lands.
- **A failed write to `shares` reports its code and message only**
  (`BooksShareWriteError`). PostgREST's `details` for a rejected row is the row,
  which holds the password hash and the download PIN, and the error alarm
  stores and emails what it is given.

**What the guest can reach with the link.** Their photos only: every guest
route narrows a selection share to its `image_ids` (`share-scope.ts`), and a
link they mint from it can only hold a subset. Shut for a Books share and for
links minted from it: `/recap/<slug>` and its cards (the event-wide delivery
report) answer "not found", and selfie search and its warm-up answer 403
(`isBooksGuestShare`); the gallery payload says `selfieSearch: false` for them,
so the button does not show. Semantic search stays, narrowed to the share. On every
share of hand-picked photos, selfie search reports `matchedPerson` only when
the match is inside the share. The response's `gallery` link is the whole
event; Books decides whether to send it.

**`POST /api/integrations/books/guest-find`** (2026-12-11)

For when SimplePhotoShare has deleted the event, and its guest list with it,
after retention: Books knows the guest's NAME and roughly which event, not
their SPS photo ids. Pixeltrunk keeps every photo's `images.original_filename`,
and booth photos are named `First Last_YY-MM-DD_Client_NNN.jpg`. Headshot
events are 95%+ named this way; party and event-coverage galleries are not, and
simply answer `none`. Same gate as guest-share (key, then slug secret).

Body: `{name (2 to 120), spsEventId?: uuid, query? (2 to 200), date?:
"YYYY-MM-DD", guestKey, label?}`. Exactly one of `spsEventId` and `query`;
`date` only narrows a query. A bad body is a 400 `{error, code:
"bad_request"}`. A query with no significant word left (event-search's filler
list), or more than 12 candidate events, is a 400 `{error, code: "too_broad"}`.

Candidate events: `spsEventId` means the studio's events whose
`settings.spsEventId` is that id; `query` means exactly the events event-search
matches (`matchStudioEvents`: every significant word, the 7-day date window).

200: `{status, events, share}`. `events` lists EVERY candidate, newest first,
as `{id, name, eventDate, spsEventId, photoCount, gallery}` (gallery as in
guest-share: the newest open `full` share, null when none or when the event's
sharing has expired), so Books can fall back to an event gallery. `share` is
`{url, imageCount, passwordProtected, expiresAt}` or null.

| `status` | Meaning |
| --- | --- |
| `ok` | Exactly one candidate holds the name (at most 200 photos): that guest's share. |
| `none` | No candidate holds the name. Also `events: []` when there is no candidate at all. |
| `ambiguous` | Two or more candidates hold the name. Nothing is minted. |
| `too_many_photos` | The one event holds more than 200 photos with the name. Nothing is minted. |
| `sharing_expired` | As guest-share, for that event. |

409 `{status: "link_disabled"}` exactly as guest-share.

**How the name matches.** The filename's name part is the text before its first
`_`. Both it and the requested name are cut into words on whitespace and
hyphens (any dash), and each word is folded: NFKD, then `foldName` (accents off,
and ø ł ß æ œ þ to plain letters, the People index's fold), lower case, every
character that is not a letter or digit dropped. The word lists must be equal,
in order: "Mandi Goyn" matches neither "Mandi" nor "Mandi Goynes". Cover uploads
never count. Photos are shared in booth order (`_322` before `_1000`).

**The database only narrows.** Each event is read in pages with a Postgres
regex (`~`, PostgREST `match`) on the name's first word, `firstWordPattern`,
which is a superset of the exact rule in every encoding: an ASCII letter may be
any one non-ASCII character in the file (the file carries an accent the request
lacks), anything but ASCII letters, digits, `_`, space and hyphen may sit
between letters (a decomposed accent, an apostrophe), and right after a
non-ASCII character a letter may be absent, because one character can fold
into several (ß ss, æ ae, ﬁ fi, Ĳ ij, a Hangul syllable into its jamo; a
review found Korean names silently answered `none` without this, 2026-12-11).
That last branch is a lookbehind, `(?<=[^ -~])`, which Postgres AREs support.
A property test checks regex ⊇ exact over many scripts and every Unicode
normal form. Only the name's letters and digits reach the pattern, each
as a fixed class, so the request cannot change its shape. A plain `ilike` on the
first word could not do this: `jose%` never matches a composed "José".
Measured 2026-12-11 (read-only) on event `b1156bf2`: the regex returned exactly
the 19 "Mandi Goyn" photos of 755 (re-measured with the lookbehind form), the same 19 an `ilike 'Mandi Goyn\_%'`
finds, and an invalid regex comes back as error 2201B, not as zero rows.

**One share minting.** `upsertGuestSelectionShare` (in `guest-share.ts`) owns
every rule about the guest's share: the derived slug, posture, no PIN,
`link_disabled` / `sharing_expired`, the 200 cap, narrowing child links. Its
`beforeWrite` hook runs the caller's gallery reads after the refusal checks and
before any write (guest-share's original order), so a failed read never leaves
a new share whose `share_created` activity is lost.
guest-share calls it after mapping SPS ids to image ids; guest-find calls it
with the matched image ids. The same `guestKey` at the same event is therefore
ONE link whichever route Books used, and a later call from either brings it to
that call's photo set. Logged: status, counts and ids only (never the name, the
query, a slug, the guest key or the label); a new share writes the same
`share_created` activity row as guest-share.

---

## 9d. Photo overlay (built 2026-12-15, migrations 109 + 110)

A gallery can put a PNG over every photo guests get: a holiday frame, a band along one edge, or a logo. Built for Davis Wright Tremaine's holiday party (a "Happy Holidays" band along the bottom). Settings live in `events.settings.overlay`; the owner sets them in **Design > Overlay**.

**Modes** (`src/lib/overlay/geometry.ts`; `overlayLayers` is what the live preview and the renderer both draw from, one layer per mode except split):
- `frame`: the PNG covers the whole photo.
- `band`: full width at the PNG's own aspect, pinned to the top or bottom edge. SPS has no such mode, and its frame modes stretch a bottom band on vertical photos, which is why this one exists.
- `logo`: a size (% of the shorter side) in one of nine positions, with a margin.
- `split` (2026-12-16): the design's separate pieces, each pinned to the corner or edge it hugs, ALL at one scale, the photo's WIDTH ratio `photoW/designW` (since PIECES_VERSION 2, 2026-12-16; it was `min(photoW/designW, photoH/designH)`). Built for DWT's second design (a branch top-right, a branch + logo + title + swoosh along the bottom): the two corner branches stay the same size on every photo (Mason's requirement), and the design always spans the photo edge to edge (Mason, on a 16:9 render where the bottom stopped short of both sides: "We should never have the overlay end in the middle of the photo"). On a photo taller than the design that is the same as fitting the whole design. On a wider one the pieces grow (DWT's bottom group: 41% of a 16:9 photo's height at the old scale, 49% now) and if top and bottom pieces would collide or leave the photo the scale backs off to the largest that keeps each pair its fitted gap (capped at 3% of the photo height, so they never end up touching), never below fitting the whole design. Past about 2:1 that back-off means the design no longer reaches both edges: the price of not covering a panorama. That cap is what still honors his first objection, that two full-width strips could cover half a wide photo. The pieces come from `src/lib/overlay/pieces.ts` (`findOverlayPieces`: islands of the alpha channel read at 1/4 size, joined within ~1% of the design's size, overlapping boxes merged so no pixel is drawn twice, a piece touching both sides is centered, one touching neither goes to the nearer of its edge and the centerline, more than 12 islands = one whole piece; a design with nothing visible is refused like an unreadable one, so split can never mark a photo framed while drawing nothing). Only split caps the design at 100 MP before decoding; the other modes keep sharp's own limit, so a camera-size frame still works. They are never stored: a PNG's key never changes, so they are a function of its bytes plus `PIECES_VERSION`, which is in the hash. The renderer finds them when it loads the PNG (`overlayPieces` in `render.ts`); the panel asks `GET overlay-png?key=…&pieces=1`, which runs the same loader. A design drawn for a white page (dark text with no backing) disappears on dark photos; split cannot fix that, the design has to (DWT's second design, 2026-12-16).
- All modes: opacity, and an optional second PNG for vertical photos.

**Originals are never touched.** While the overlay is live, guests get branded COPIES that the Inngest `overlay-render` job writes to `events/<event>/branded/<hash>/{full,lg,md}/<image>.jpg` (full is JPEG q90 4:4:4, the guest's download; lg 800 and md 400 are the grid sizes). The owner's own editor downloads stay originals.

**The hash** (`overlayHash`, `state.ts`) names one look: render version, event, mode, the anchor where it matters (a band reads only its edge), size and margin for a logo, opacity, PNG keys. It leaves out `enabled`, so switching off and on re-uses copies. Bump `OVERLAY_RENDER_VERSION` when the renderer's output changes.

**Two columns on `images`:**
- `overlay_hash` (109): the look whose copy exists. NULL means no copy, and the photo is HELD BACK from guests while the overlay is live. Any valid hash is served, so after a settings change a guest keeps the previous look until the new copy lands.
- `overlay_failed_hash` (110): the look the job gave up on (failed twice, or the overlay image is unusable). It stops the photo counting as work, so a busy gallery cannot keep re-firing a doomed job. It never touches `overlay_hash`, so the photo keeps its previous copy. A new look retries automatically; the panel's **Retry** clears it.

**Fail closed, one rule** (`serve.ts`, `overlayServeFor`): live and a copy exists, serve the copy; live and no copy, serve nothing; off, serve as is; videos are never framed. Every guest surface goes through it: the gallery payload and owner preview, single downloads and the ZIP (`download-core.ts`, whose ZIP cache key includes the keys while live), the favorites-digest thumbnail (`fav-thumb`), and the recap page (`guest-thumbs.ts`). A failed read of the event THROWS; it never reads as "no overlay". A PNG key that fails the folder pin (`pinnedOverlayKey`) makes the overlay `broken`: still live, so guests get only copies already made and nothing renders. It never reads as "off", which would hand out clean originals.

**Jobs** (`src/lib/inngest/functions.ts`):
- `overlay-render`: debounced 10 s per event, 8-minute budget, re-fires itself while photos remain and it made progress. Triggered by an overlay settings change (events PATCH), a photo finishing processing in a live gallery, a photo move, and the gallery payload or Design panel when a photo is owed its copy. `onFailure` reports killed runs (`overlay.render-run`).
- `overlay-cleanup`: debounced 1 h (12 h ceiling) per event, after a look completes or photos leave a gallery. It deletes copies no row in that event names, never the look in force for a photo still in the gallery, and never anything under an hour old.
- Both share ONE concurrency lane per Inngest environment (`OVERLAY_LANE`), so cleanup never reads rows half-way through a render. That also keeps the overlay to one of the free plan's 5 concurrent steps.

**Duplicate and move.** Duplicating a gallery copies the overlay PNG into the new gallery's branding folder (`overlayForDuplicate`); if the copy fails, the overlay is switched off. Moving photos (`images/transfer`) clears both columns, renders in the target and queues cleanup in the source.

**Design panel** (`src/components/settings/OverlayTab.tsx`): switch, PNG picker (warns when a frame or band PNG is less than 5% transparent), live preview on three of the gallery's own photos (one per shape), placement controls, and a status line polled from `GET /api/events/<id>/overlay-status`: progress, "N could not be framed" with Retry, and a red line when the image is gone or belongs to another gallery.

**Covers stay clean, by decision (Mason, 2026-12-15):** the cover hero, mosaic cover, email cover and link-preview (OG) image use the clean photo while an overlay is live. The band is drawn for a whole photo, and in a hero cropped to a strip it is cut in half or lands mid-frame. The accepted cost: the one cover photo can be saved clean, full size, from the hero.

**Cost:** branded copies roughly double a gallery's R2 storage while live (estimate: full copies at q90 measured 4.6-4.7 MB against 5.0-5.6 MB originals on two DWT-sized frames). Render time measured 1.6-4.0 s per photo on a Mac including download; on Vercel, unmeasured.

**Verify:** unit tests in `src/lib/overlay/*.test.ts` (real sharp for the renderer). End-to-end on a preview, 2026-12-15, with a throwaway gallery: guest grid, lightbox, single download and ZIP all branded; originals byte-identical (sha256) before and after; a photo given up on held back from guests and not re-triggering; a broken or missing PNG keeping the previous look with nothing clean.

## 9e. Sharing history and delivery status (built 2026-12-11)

Mason asked to see who a gallery went to and when, "to confirm that I sent it to the right
people". `email_sends` had recorded every gallery email since March (83 on 2026-12-11), but its
`status` only meant "Resend accepted the call", and nothing showed it. Measured the same day on
the shared Resend account: 2 of the last 100 emails bounced and 1 was suppressed, all three
typos of a real address. A history that says "sent" would have said those were fine, so the
feature is delivery status, not just a list.

**Sending** (`POST /api/emails/send`): one email PER RECIPIENT through Resend's batch endpoint
(one call, all-or-nothing). Clients no longer see each other's addresses. Order matters:
1. insert `email_sends` with status `sending` (gallery status counts only `sent`);
2. insert one `email_send_recipients` row per address (migration 108), status `sending`;
3. send, each email tagged `pt_delivery=<row id>`; the photographer's BCC rides on the first only;
4. record Resend's ids and move rows to `sent`, conditionally, so a webhook that already moved a
   row is never undone. A refused batch marks rows `failed` with Resend's message. A timeout leaves
   them `sending` (unknown), and the tagged webhook events settle them.
Addresses are deduped case-insensitively, keeping the first spelling.

**Webhook** (`POST /api/webhooks/resend`, public in `proxy.ts`, Svix-signed with
`RESEND_WEBHOOK_SECRET`; unset = 503 so Resend retries). The Resend account is shared with the
other TDP apps, so an event counts only with our tag or a stored `resend_id`; anything else is a
200 with no write (a non-2xx makes Resend retry for a day). Rules in `src/lib/email/deliveries.ts`:
statuses only move forward (`nextStatus`), the first end state stands, and a bounced, suppressed or
failed row CLAIMS `alerted_at` before emailing the owner once (`bounce-alert.ts`, link to
`/events/<id>/share#sent`). The signature check is in `resend-signature.ts`, kept apart because
`deliveries.ts` is bundled for the browser (a client import of `node:crypto` broke the bundle).

**Where the alert goes** (2026-12-16, migration 111): `user_profiles.alert_email`, set in Account
Settings > Profile > "Delivery Alerts"; blank (NULL) means the sign-in email. `alertRecipient()`
decides, and a failed profile read falls back to the sign-in email (reported, never dropped). If
Resend refuses or times out on the chosen address, the alert is re-sent to the sign-in email
(`emails.bounce-alert.chosen-address` is reported), so a bad address costs a duplicate, never the
alert. A typo that Resend accepts still goes to the typo; nothing tracks the alert's own delivery. Why:
the studio account signs in as info@, an inbox nobody watches, so its alerts went unread.
`normalizeAlertEmail()` is the one shape rule, shared by the screen, `PATCH /api/account` (400 on a
bad address) and the column's CHECK constraint. Owner-only: RLS lets a user read only their own
profile, and every public `user_profiles` read names its columns.

**Reading**: `GET /api/events/[eventId]/emails` adds `deliveries` per send (sends before 108 get
`status: "legacy"`, shown as plain "Sent"); `GET .../emails/[sendId]` returns the archived HTML,
shown in a `sandbox=""` iframe. UI in `src/components/email/SentHistory.tsx`: the Share page's
"Sent" list (`#sent`), the composer's "Already sent to … / … bounced" note (all accounts; Event
Intel's suggestion chips are separate), and "Sent · N" in the editor nav (red when someone did not
get it; "Sharing history" in the phone menu). Fixture: `/dev/sent-history`.

**Known limits**: a link copied and pasted elsewhere is not in the history (its view count is);
opens are not tracked; a "did you mean" fix for a bounced address is not built. The old
`ActivitiesPanel` is unused (never mounted) and still reads the unchanged `recipients` field.

---

## 9f. Picks: one link to photos from any gallery (built 2026-12-22, migration 113)

An owner picks photos on `/search` (tray: `src/components/picks/`) and shares them as `/picks/<slug>`.

- **Its own table, `picks`, not a share type.** A share belongs to one event and every guest route reads the
  event through it. Nothing in the gallery or share code changed.
- **`src/lib/picks/resolve.ts` is the only answer to "may this photo be shown".** Theirs, has a thumbnail, not
  a cover upload, and not from a gallery with a password in EITHER place (event settings, or a live full
  share). Asked when a link is saved and again on every view, so locking a gallery pulls its photos from links
  already sent. A failed read throws; it never means "not locked".
- **The page says nothing about where a photo came from.** `PublicPicks` (`public.ts`) is the whole of what
  a visitor gets. Photos are named by `photoRef` (a hash salted with the link's id) and their bytes come
  through `/picks/<slug>/photo/<ref>?s=md|lg|xl`: a signed storage URL would carry the filename, which names
  guests and clients. Full screen is a 2,000 px redraw with metadata dropped. The original is never served.
- **The guest rules apply.** A gallery with a live overlay gives its branded copies (`overlayServeFor`) and holds
  back photos without one; a gallery with a per-photo download PIN stops at 800 px. Crew BTS photos may be
  picked: a person chose them one by one.
- `/picks/` is public in `src/proxy.ts`; `/api/picks` needs the session. Turning a link off reaches a new
  visitor's page at once; photo addresses follow within a minute at the CDN and five in a browser that already
  has them (`response.ts`). Photo addresses answer only `?s=md|lg|xl`, and full screen is rate limited
  (`picks-photo`), because each uncached one is redrawn from the original.
- Deploy order: migration 113 first. Without it `/search` still searches, but every open records two errors.

## 10. Design System

- **Fonts:** `font-brand` (Libre Baskerville — wordmark only), `font-editorial` (Playfair Display — headlines), `font-sans` (Inter — body).
- **Palette:** Tailwind stone scale — stone-900 primary, white/stone-50 surfaces, stone-200/300 borders, **emerald accent**. Success green-600, warning amber-500, error red-500/600.
- **Buttons:** `src/components/ui/button.tsx` — variants primary/secondary/ghost/danger; sizes sm/md/lg; plus animated BrandButton.
- **Layout:** CSS-columns masonry; `cn()` utility (clsx + tailwind-merge); lucide-react icons.

---

## 11. Environment Variables

```env
# Supabase (metadata DB)
NEXT_PUBLIC_SUPABASE_URL=
NEXT_PUBLIC_SUPABASE_ANON_KEY=
SUPABASE_SERVICE_ROLE_KEY=

# Cloudflare R2 (file binaries)
R2_ACCOUNT_ID=
R2_ACCESS_KEY_ID=
R2_SECRET_ACCESS_KEY=
R2_BUCKET_NAME=
R2_PUBLIC_URL=          # fallback only; app uses presigned URLs
R2_IA_TIERING_ENABLED=  # "true" lets the daily job move 30-day-old originals to Infrequent Access (docs/OPS.md)

# Stripe (billing)
STRIPE_SECRET_KEY=
STRIPE_WEBHOOK_SECRET=
# (plus publishable key + price IDs as used by the app)

# Resend (email)
RESEND_API_KEY=
# Signing secret of the Resend webhook -> /api/webhooks/resend (section 9e). Unset = 503.
RESEND_WEBHOOK_SECRET=

# Modal AI — leave unset to keep AI dormant
MODAL_API_URL=
MODAL_TOKEN_ID=
MODAL_TOKEN_SECRET=

# Inngest — leave unset to keep AI/processing dormant
INNGEST_EVENT_KEY=
INNGEST_SIGNING_KEY=

# Scout integration (section 9b). Unset = every /api/integrations/scout route answers 503.
SCOUT_INTEGRATION_KEY=

# Books integration (section 9c). Unset = every /api/integrations/books route answers 503.
BOOKS_INTEGRATION_KEY=
# The secret guest-share slugs are derived under (16+ characters). Unset = 503. Never rotate.
BOOKS_GUEST_SLUG_SECRET=
```

> Verify the exact Stripe/Resend variable names against `.env.example` and the code in `src/lib/stripe` and `src/lib/email` before relying on this list — the AI/Supabase/R2 vars are confirmed in code.

---

## 12. Filename Parsing

`src/lib/upload/parse-filename.ts` handles common photographer naming conventions:

| Input | Parsed Name | Sequence |
|---|---|---|
| SmithJohn_001.jpg | Smith, John | 1 |
| Smith_John_001.jpg | Smith John | 1 |
| John Smith-001.jpg | John Smith | 1 |
| IMG_4532.jpg | null | 4532 |
| DSC_0012.RAW | null | 12 |

Camera prefixes (IMG, DSC, DSCF, DSCN, etc.) are treated as unnamed. CamelCase names are split. Keywords like "headshot", "portrait", "final" are stripped from name parts.

## 9g. Gallery notes in archive search (built 2026-12-22, migrations 114 and 115)

The picture model answers a described scene and mishandles keywords: "overhead snow" missed a gallery that is exactly
that. `gallery_notes` holds one row per gallery: `words` (every word of a looked-at note and the gallery name, folded
like a query) and `star` (0 to 3). `/api/search` without an `eventId` turns the query into word patterns
(`src/lib/search/gallery-notes.ts`), and `search_images_by_gallery_notes` returns the closest photos from galleries
whose note has EVERY word. They lead the results, marked `fromNotes`; the picture matches follow.

- Words match from their start ("snow" finds "snowballs", "chairlift" does not find "chair"); words of up to three letters
  must match whole ("car" is not "Caroline"), and plurals match singulars. More than 40 matching
  galleries returns nothing: the word is too common to choose by, and the picture search handles it.
- At most 8 galleries and 6,000 photos are compared per search, split evenly; a gallery bigger than its share is
  sampled. The notes' photos are added to the picture matches and never replace one.
- A finished picture search waits 1.5 s at most for the notes. A failure or timeout is reported after the response as
  `search.notes`, not `search`: alerts are one an hour per name, and this must not use up the one for a real outage.
- When FILENAMES match, `type=auto` answers with them at once plus `galleriesMatch` (a check of the notes, no model),
  and the page then asks for `type=notes` to fill "Galleries that match" above them. The two are separate requests
  because the text model can be asleep for 15 s. Words must match whole here ("Chris" is not "Christmas"): the query
  may be a guest's name. If that request fails, the page says so and offers a retry.
- The notes are written in TDP Books (`docs/work-map/catalog.jsonl`, skill `pull-samples`) and sent here by its
  `update_map.py publish`. A gallery with no note is found by its pictures only, so publish after adding galleries.
- **Which photos inside a gallery** (migration 115): not the ones nearest the typed words, which put stage shots ahead
  of PCMA's overhead pool set, but the ones nearest the note phrases holding the MOST typed words ("overhead pool
  floor set"), averaged; when several words were typed, they count as one more. With no such phrase it goes by the
  typed words. Phrases are embedded ahead of time in `note_phrases` (Books'
  `update_map.py phrases`, then `publish`), because nine at search time took 4 to 6 s against 1.2 s for one.
  Measured on 36 searches whose right section is known by name: 73% of the first four photos right before, 89% after;
  "overhead booth" 31% to 100%. On 34 searches with the client's name typed too, 63% to 86%. Comparing with the WHOLE note scored
  44%. If the text model changes, run the same two steps: each vector carries its model, and others are replaced.
