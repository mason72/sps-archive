# Pixeltrunk — Lessons Learned

## 1. Always check DB constraints before using custom status values
**Mistake**: Set `processing_status: "uploaded"` in the upload/complete route, but the DB only allows `('pending', 'processing', 'complete', 'failed')`. Every EXIF update silently failed.
**Rule**: Before using a string value in a DB column, verify the CHECK constraint allows it. Use existing allowed values (`complete`) rather than inventing new ones.

## 2. Service client bypasses RLS — always add explicit filters
**Mistake**: The events API used the service client (bypasses RLS) without filtering by `user_id`, so it returned ALL events from ALL users.
**Rule**: When using `createServiceClient()`, always add `.eq("user_id", user.id)` to every query. RLS is your safety net — don't operate without it.

## 3. Fire-and-forget operations need error monitoring
**Mistake**: EXIF extraction was fire-and-forget (`.then()` instead of `await`), so when it failed due to the check constraint, there was no visible error — uploads appeared to work but data was silently lost.
**Rule**: Fire-and-forget operations MUST log errors. Add `console.error` in catch blocks. Consider a health check endpoint that surfaces silent failures.

## 4. Image serving: thumbnail + original URL pattern
**Pattern**: API endpoints return both `thumbnailUrl` (400px thumb-md) and `originalUrl` (full-res). Grid uses `thumbnailUrl` with `onError` fallback to `originalUrl`. Lightbox uses `originalUrl`.
**Why**: Serving full-res originals for grid thumbnails wastes massive bandwidth. The fallback pattern allows graceful degradation for images uploaded before thumbnail generation was deployed.

## 5. Masonry layout with left-to-right reading order requires JS
**Learning**: CSS `columns` renders top-to-bottom per column. CSS `grid` gives left-to-right but uniform heights. For masonry + left-to-right, you need JS round-robin column distribution.
**Pattern**: `gridItems.forEach((item, i) => columns[i % colCount].push(item))` then render each column as a vertical flex container.

## 6. Next.js force-dynamic for auth-aware server components
**Issue**: Homepage was cached between authenticated and unauthenticated states.
**Rule**: Any server component that checks `auth.getUser()` MUST export `const dynamic = "force-dynamic"`.

## 7. Disambiguate Supabase FK relationships with `!column_name`
**Mistake**: Query `select("*, images(count)")` failed with "Could not embed because more than one relationship was found for 'events' and 'images'" — because `events.cover_image_id → images.id` AND `images.event_id → events.id` both exist.
**Rule**: When two tables have multiple FK relationships, always use the explicit hint syntax: `images!event_id(count)`. This tells PostgREST which FK to traverse.

## 8. Modal deprecations (2025+)
**Deprecations fixed**:
- `container_idle_timeout` → `scaledown_window`
- `allow_concurrent_inputs` → `@modal.concurrent(max_inputs=N)` decorator (on the CLASS, not the method — method-level raises `InvalidError`)
- `@modal.web_endpoint()` → `@modal.fastapi_endpoint()` (requires `"fastapi[standard]"` in `pip_install`)
**Rule**: Modal web endpoints now require explicit FastAPI installation. Always decorate the class with `@modal.concurrent`, never the method.

## 9. Middleware must exempt API routes from subdomain rewrites
**Mistake**: Marketing domain rewrite (`pixeltrunk.com → /m/...`) was rewriting ALL paths including `/api/inngest` and `/api/stripe/webhook`, causing 404s for webhooks.
**Rule**: When using middleware for subdomain routing, always add an early return for `/api/` paths before the rewrite logic. Webhooks and API routes must pass through unchanged.

## 10. Vercel Deployment Protection blocks Inngest/webhook syncs
**Mistake**: Vercel SSO protection (`ssoProtection: "all_except_custom_domains"`) blocked deployment-specific URLs with 401. Inngest's Vercel integration hits the deployment URL (not the custom domain), so syncs failed.
**Rule**: Disable Vercel Deployment Protection (`ssoProtection: null`) when using Inngest or similar services that need to reach deployment URLs. Inngest has its own signing key security. The env var `INNGEST_SERVE_HOST` does NOT fix this — the integration still uses the deployment URL directly.
**Fix**: `PATCH /v9/projects/{id}` with `{"ssoProtection": null}`.

## 2026-05-31 — Recurring mistakes (Opus working session)

These cost real time and broke production twice. Do not repeat.

1. **Verify every Edit landed.** In this large, iCloud-synced repo, `Edit`
   `old_string` matches FAIL SILENTLY on whitespace/escape mismatches. After any
   Edit, grep/read to confirm it applied. For multi-spot deletions in a big file,
   use a Node script (read → regex replace → write) instead of many fragile Edits.

2. **`next build` before every commit — not just `tsc`.** main auto-deploys to
   Vercel; a build failure errors the deploy. tsc passes things the Next build
   fails (lint, unused vars). A green tsc is NOT enough. Also: a passing build
   does NOT prove the logic is what you intended — read the diff.

3. **Don't trust a green build for behavior.** Twice an Edit silently didn't
   apply, the build still passed (valid JSX, wrong behavior), and I nearly
   shipped a no-op. Read the actual changed region after building.

4. **Use the right event_id.** Queried the wrong Supabase event_id and got
   "0 images," nearly misdiagnosed. Confirm IDs from a fresh query, not memory.

5. **Architecture notes for this app (root causes of the upload/gallery saga):**
   - Masonry was hand-rolled JS column-packing using DB width/height. Those are
     null for most images → square estimates → wildly uneven columns. Fixed by
     switching to CSS multicol (browser balances by real height; no dim needed).
   - The event grid fetches ALL event images then filters by section client-side
     in an imperative effect → races to "No images yet". Fix: derive displayed
     images (useMemo) from allImages + section IDs; never imperatively set empty.

## 2026-06-11 — Don't run `next build` while the dev server is running
**Mistake**: Ran verification builds (`npm run build`) while the preview dev
server was serving from the same `.next` directory — the build clobbered the
dev server's incremental chunks ("Cannot find module './vendor-chunks/next.js'")
and the user hit a broken page.
**Rule**: Before `npm run build`, stop the dev server (preview_stop), or skip
the local build when a dev server is up (CI/the pre-push build covers it).
Recovery: stop server, remove `.next`, restart.

## 13. Verify upsert ON CONFLICT targets against the LIVE schema
**Mistake**: Guest favorites upserted with `onConflict: "share_id,image_id"` but the table's unique key was `(share_id, image_id, client_email)` — Postgres 42P10, so EVERY guest favorite since launch returned 500. Nobody noticed for months because the optimistic UI + localStorage made favorites look saved.
**Rule**: An upsert's `onConflict` columns must exactly match an existing unique constraint/index — check `pg_constraint` on the live DB, not just the migration file. And any write that's masked by optimistic UI needs at least one E2E check that the ROW actually exists afterward.

## 14. Lesson 2 (service client + explicit filters) applies to EVERY route — audit new ones
**Mistake**: The shares routes (POST/GET/PUT/DELETE) shipped without ownership filters over the service client — any logged-in user could create or revoke shares on any event (IDOR). Same class of bug as lesson 2, different route.
**Rule**: `getAuthUser()` hands back the SERVICE client. Every query in every route it feeds must carry `.eq("user_id", ...)` or an `events!inner(user_id)` join filter. When touching an API file, scan its siblings for the same omission.

## 15. DATE columns need timeZone:"UTC" at display time
**Mistake**: `new Date("2026-06-23").toLocaleDateString("en-US", ...)` shows June 22 for US viewers (DATE parses as UTC midnight, formats in local TZ).
**Rule**: For date-only columns (event_date), always pass `timeZone: "UTC"` to toLocaleDateString. Timestamps (created_at) format local, dates format UTC.

## 16. Don't run `next build` while the dev server is up
**Mistake**: `npm run build` during a live `next dev` clobbered `.next` — the dev server started 500ing (ENOENT route.js) mid-verification, which briefly looked like a data bug.
**Rule**: Stop the dev server before production builds, or build first and start dev after. If dev suddenly 500s with ENOENT under .next, restart it before debugging anything else.

## 17. New settings fields must be wired into the LIVE settings panel (there are two)
**Mistake**: The Smart Stacks toggle was added to `GridTab` and wired in `EventSettingsPanel` — but that component is dead code. The live panel is `EventSidebar`'s `DesignPanel`, which never passed `smartStacks` down, so the switch always rendered off and every click saved `true` (impossible to turn off, looked "broken" while the DB value was fine).
**Rule**: After adding a prop to a shared tab component, grep for EVERY render site (`grep -rn "<GridTab"`) and wire them all — or better, delete the dead duplicate. A toggle that "won't turn off" usually means display state and saved state have different sources.
**Resolved 2026-07-02**: `EventSettingsPanel.tsx` deleted (zero imports confirmed; tsc + build clean). `EventSidebar`'s DesignPanel is now the only render site for the settings tabs.

## 18. Client PIN state must mirror what the server re-checks
**Mistake**: The gallery kept a boolean `pinVerified` after bulk-PIN entry, then issued later bulk downloads WITHOUT the `pin` param — but the server re-validates the PIN on every `/download` request, so the second download 403'd. A related bug dropped the `favorites=true` param when re-issuing the URL after PIN verify.
**Rule**: When a server endpoint re-checks a credential per request, the client must store the credential (the PIN string), not a boolean, and re-send it every time. When an action is deferred behind a verification modal, carry the action's FULL query through the modal, not a hardcoded reconstruction.

## 19. Streaming routes on Vercel need maxDuration + parallel fetches — or they ship corrupt files
**Mistake**: The gallery ZIP route fetched 1500+ R2 originals *sequentially* (~0.4s latency each) with no `maxDuration`. Vercel killed the function at the 300s default MID-STREAM — the client received a 1.6GB ZIP with no central directory ("Error 94 – Bad message" in Archive Utility). Worse, a kill can't run any error handling, so nothing was reported; the only trace was the runtime log's "Task timed out after 300 seconds".
**Rule**: Any route that streams for minutes needs (1) `export const maxDuration = 800`, (2) parallel prefetch — per-file latency × file count is the real wall-clock, not bandwidth, and (3) real backpressure (`Readable.toWeb(nodeStream)`, never `stream.on("data", chunk => writer.write(chunk))` with unawaited writes). ZIPs of JPEGs should use `store: true` — deflate burns CPU for ~0%. Residual risk: a slow client pulling a multi-GB ZIP can still exceed 800s → the durable fix is a background job that parks the ZIP in R2 and emails a link (backlog).

## 20. iCloud-synced project dirs drop conflict copies into .next
**Mistake**: `npx tsc --noEmit` kept failing with duplicate-identifier errors from files like `.next/types/cache-life.d 2.ts`. The repo lives in iCloud-synced ~/Documents; sync races with build churn and drops macOS "file 2" conflict copies inside .next, which tsconfig's `.next/types/**/*.ts` include picks up.
**Rule**: tsconfig now excludes `**/* 2.ts`..`* 5.ts` (TS globs have no character classes). If weird "already declared" errors appear from a ` N.ts` file, it's iCloud, not the code. Longer-term: consider moving active repos out of iCloud-synced paths.

## 21. The client must never claim an upload succeeded without server confirmation
**Mistake** (the eBay HEADSHOTS incident, 2026-07-06): `UploadZone` retried `/api/upload/complete` 3× and then fell through to marking the file "complete" ANYWAY. Under burst load (1,477 files at ~300/min), 458 uploads the UI counted as done were never finalized — and 413 of those never even landed in R2. The client showed success; the gallery showed broken tiles; nothing was logged anywhere queryable.
**Rule**: A client-side "done" is a claim about SERVER state, so it must come from the server: mark complete only on a confirmed 2xx, keep failures visible and retryable, and reconcile the whole batch against the server when the queue drains (`/api/upload/reconcile`). The nightly Inngest `upload-reconciler` is the backstop for anything both layers miss.

## 22. Rows created before their binary need an abandonment story on EVERY exit path
**Mistake**: `/api/upload` pre-creates `images` rows at presign time (50 at a time), but Cancel just emptied the task queue, navigation killed the workers, and the abort path returned early — every one of those left permanent ghost rows (DB row, no R2 object) that render as broken tiles forever. That's where most of the 413 ghosts came from ("I was stepping ahead and uploading future folders").
**Rule**: If a DB row is created ahead of its backing resource, enumerate every way the session can end (cancel, unload, abort, worker crash) and clean up on each: Cancel deletes queued rows, `pagehide` fires a keepalive batch-delete, the abort path in `uploadOne` deletes its own row, and the reconciler cron deletes >24h-old rows whose original provably isn't in R2 (HEAD-verified, and only after re-checking the row hasn't progressed).

## 23. Self-heal endpoints need brakes, or they amplify the outage that triggered them
**Mistake**: A grid tile whose thumbnail 404'd fired `POST /regenerate-thumbnail` (original download + 3× sharp). During the upload burst, tiles for not-yet-uploaded rows 404'd en masse and the "self-heal" added a second wave of sharp jobs to already-saturated functions — 811 pointless 500s in 10 minutes, all `NoSuchKey` on rows whose original didn't exist yet (or ever).
**Rule**: Self-heal must be (1) impossible for states that can't heal — pending rows never trigger regen, they render a placeholder until the row completes; (2) rate-limited — page-wide cap on concurrent regens; (3) terminal on proof of impossibility — the server answers 410 for missing originals so the client stops. General form: any automatic retry-on-error path needs an argument for why it can't feedback-loop under load.

## 24. The service-client IDOR is systemic — audit ALL routes at once, not one at a time
**Mistake**: Lessons #2 and #14 fixed this class (getAuthUser's service client bypasses RLS → every query needs an ownership filter) one route at a time. A full-branch audit (2026-07-09) then found SEVEN MORE live holes, including a CRITICAL one: GET /api/search returned presigned ORIGINAL image URLs for every tenant to any logged-in user (`?q=.jpg&limit=100000` = whole-archive exfil, no id-guessing). Others: events/[eventId] GET, images/[imageId] GET (leaked EXIF/GPS + original), upload/[imageId] PUT (overwrite any tenant's binary), upload POST (inject into any event), events/[eventId]/favorites GET (client emails), gallery/[slug]/favorites GET/POST/DELETE (guest PII + cross-share tamper), images/batch PATCH (publish attacker images onto a victim's marketing site via a site_scene_key section), stacks/[stackId]/cover PUT.
**Rule**: When you find one instance of a systemic auth bug, audit the WHOLE surface immediately — grep every route for `getAuthUser`/`createServiceClient` and confirm each data query carries `.eq("user_id", …)` or an `events!event_id!inner(user_id)` + `.eq("events.user_id", …)` join. The tell for a hole: a handler that destructures `{ supabase, error }` WITHOUT `user`, then queries by a resource id/slug alone. Public guest routes (gallery/[slug]/*) authorize by binding the id to the path slug + is_active, never by a bare shareId (which is handed to everyone with the link). Verify a fix means: cross-tenant read/write → 404/403, own resource → 200, live.
**Also**: the .single()/.maybeSingle() after an !inner-join ownership filter returns no row (→ your 404 branch) for a non-owned id — it does NOT throw or leak. That's why the pattern is safe.

## 25. Deleting an image/event must delete its FULL R2 footprint, not just the original
**Mistake**: Image delete removed only the original (leaving 3 thumbnails per image), and event delete cascaded the DB but did NO R2 cleanup at all — so every deleted event stranded every file. Result: 47,724 orphaned R2 objects (~19 GB) with no DB row, half the bucket. Also: a naive orphan-sweep first matched the FIRST UUID in each key (the event id in the path) instead of the filename stem (image id), which flagged EVERY object — including all live galleries — for deletion. The dry-run caught it.
**Rule**: When a resource owns derived files, deleting it must delete ALL of them — added `deleteImageAssets(r2Key, mediaType)` (original + thumb-sm/md/lg + video rendition), used by both delete paths; event delete collects image keys BEFORE the cascade wipes the rows. For any bulk R2/storage sweep: (1) match by the naming-agnostic identity `{eventId}|{filename-stem}` (works for uuid AND legacy human-readable names, originals AND thumbnails), never "first UUID in the key"; (2) ALWAYS dry-run to a manifest first; (3) independently assert zero live keys appear in the delete set before running; (4) back up the manifest. Deletes are irreversible.

## 26. HEIC is rejected at upload — sharp can't decode HEVC-HEIC anywhere we run
**Decision (2026-07-09)**: HEIC/HEIF removed from UPLOAD_ACCEPT / IMAGE_ACCEPT. sharp has no HEVC decoder on Vercel OR local macOS prebuilds, so a HEIC upload could never get a thumbnail AND browsers can't render the original — the photo was invisible everywhere (one sat stuck for weeks). iPhone consumers hit this; pros shoot JPEG/RAW. validateUploadFile returns a specific convert-to-JPEG message (matched on extension too — browsers often report an empty MIME for .heic). Chose rejection over a ~1.5MB client-side WASM transcoder for an edge case (base-product-simple roadmap). Revisit transcoding only if photographers actually hit it often.

## 27. Filename-derived features (name sections/stacks) beat AI when the data has names in it
**Insight (auto-sections, 2026-07-10):** the "Smart Stacks" toggle and "group by person" were assumed to need the (disabled) Modal face-clustering AI. But headshot filenames ARE "FirstName LastName_YY-MM-DD_TAG####.jpg", so first-name letter bucketing AND per-person stacking come straight from the filename — deterministic, instant, no GPU, and the guest gallery already had the name-cleaning (`stackPersonName`/`nameBeforeDate` in lib/gallery/stacks.ts, which strips the trailing frame code after the date anchor). Refactored to `personNameFromParts(parsedName, originalFilename)` so server code reuses the exact gallery logic — sections and stacks must agree on who a photo belongs to. Real data check first (SQL over 6 events) proved names are clean for headshot events and junk for camera-code events (TDP website) → the feature is opt-in + auto-detects person-named vs not.
**Rules that paid off:** (1) a PURE planner (`planAutoSections`) shared by the client preview (live slider) and the server apply → byte-identical results, no drift. (2) DRY-RUN the destructive apply mentally + guard: wipe only `is_auto` sections (never Highlights/manual), cap at 60 sections. (3) When a shared validator changes (HEIC reject), RUN THE TESTS not just the build — a stale media.test.ts `.heic` case only surfaced when the full `vitest run` ran two commits later. Build-green ≠ tests-green.

## 28. Never mount an <img> per dropped file — object-URL thumbnails decode the ORIGINAL
**Mistake** (Appfolio // Jul 2026, 2026-07-15): a 2000-file drop crashed the tab before a single byte reached the server (0 rows, 0 system_errors — pure client death). `UploadZone` rendered one row per file, each with an `<img src={objectURL}>`: the browser decodes the ORIGINAL full-res image for every mounted `<img>` (a 24 MP JPEG ≈ 100 MB of bitmap), even inside a 340px scroll container. Same crash via drag-drop and file picker — both funnel into the same render. The eBay fixes hardened server bookkeeping but nobody load-tested the RENDER path.
**Rule**: any list that grows with user input gets a render window (`MAX_RENDERED_ROWS = 30`, errors first, footer counts the rest) — the DOM must stay O(1) as the batch grows to O(n). Corollaries fixed in the same pass: EXIF reads `file.slice(0, 4MB)` not the whole file (12 workers × 100 MB held in memory); progress events only touch React state when the integer pct actually changes. When a client-side crash report says "both input paths crash", suspect what they SHARE — the render — not the input mechanism.

## 29. Name-comparison guards must compare NORMALIZED forms; frequency heuristics need a shape guard
**Mistake** (Appfolio stacks, 2026-07-15): stackPersonName's event-tag guard compared `nameBeforeDate` (which camel-splits: "AaronCote" → "Aaron Cote") against parsedName ("AaronCote Appfolio") with a raw `startsWith` — the injected space meant the prefix never matched, so the guard silently never fired for CamelCase names and every Appfolio stack was labeled "AaronCote Appfolio". A guard that exists but can't fire is worse than none: it reads as handled.
**Rule**: whenever two DERIVED forms of the same string are compared (parsed vs extracted, split vs fused), normalize both first (lowercase, strip punctuation/spaces) — never raw string-compare across transformations. Test the guard with an input each transformation disagrees on.
**Second catch, same session**: the corpus frequency rule ("token in 60%+ of names = event tag") classified a shared surname ("Doe" ×28 in the planner's test corpus) as a tag. Frequency alone can't distinguish tag from surname — the fix is a SHAPE guard (stripping must leave a person-looking remainder in 80%+ of carriers). General form: any statistical heuristic over user data needs a semantic sanity check on what it's about to do, and the FULL test suite (not just the new tests) is what catches the interaction — lesson 27's "run vitest, not just build" paid off within a week.

## 30. The service-client IDOR class includes JSONB-stored keys, not just query params
**Near-miss** (Covers v2 review, 2026-07-16): mosaic/solid cover settings store an R2 `logoKey` in owner-writable `events.settings` JSONB. The gallery payload presigned it and the raster job downloaded it with NO prefix check — any signed-in user could PATCH their own event's settings with a foreign key (`events/<victim>/...`) and get a 4-hour presigned URL to any bucket object via their own gallery. Caught by the zero-context diff review, not by the author, and not by the earlier IDOR audit (which only covered ids arriving via params/body).
**Rule**: any storage key that lives in user-writable data (settings JSONB, DB rows the owner can update) must be prefix-pinned at EVERY sink that dereferences it (presign, read, delete) — and the sanitization must be identical wherever the value feeds a content hash, or the mismatch loops regeneration. `pinnedCoverLogoKey`/`sanitizeCoverForEvent` in event-settings.ts is the pattern. When auditing IDOR, enumerate the SINKS (what dereferences untrusted identifiers), not the entry points.

## 31. Satori (@vercel/og) silently ignores objectPosition — hand-compute OG crops
**Mistake** (Covers v2, 2026-07-16): the OG route "applied" the focal point via `objectPosition` on an `objectFit: cover` img. Satori doesn't implement objectPosition (its cover is a hardcoded centered slice) — the style is accepted and silently dropped, so the feature's headline fix no-oped exactly where faces get cropped most (social cards). Nothing errors; you only catch it by rendering and looking.
**Rule**: for focal-aware crops in ImageResponse, render the image OVERSIZED inside an overflow-hidden container and offset it with absolute px (`scale = max(vw/w, vh/h)`, clamp the focal offset) — needs the original pixel dims, which the images table has. Generally: satori supports a narrow CSS subset and drops the rest silently; after adding any nontrivial style to an OG route, fetch the actual PNG and look at it.

## 32. Two renderers sharing a seeded arrangement must share the exact POOL, not just the math
**Near-miss** (Covers v2 review, 2026-07-16): the live CSS mosaic tiles from the gallery payload (gated `thumbnail_generated`, videos included) while the raster job's pool gated `processing_status='complete'` (reintroducing the exact bug lesson-documented in the gallery route's own comment) and skipped videos. The layout math was shared and tested — but a single pool difference reorders the ENTIRE seeded shuffle, so email/OG would show a different wall than the live cover. Filters are part of the contract.
**Rule**: when a deterministic arrangement (seed/hash) is computed in two places, the INPUT SET construction is part of the shared contract — same gate, same exclusions, same order — and belongs in one function or in tests that diff the two pools. A comment in one route warning about a gate is a smell that the gate should be a shared helper.

## 33. A slider must visibly move pixels at both ends — quantized geometry can eat the whole range
**Mistake** (Covers v2 insert mode, 2026-07-16, caught by Mason in first use): the "space around logo" slider fed a hole width that was then snapped to whole grid columns AND parity-adjusted to stay centered — two roundings that swallowed the entire 0–45 range, so the slider did literally nothing. It shipped with a monotonicity unit test (`loose ≥ tight`) that PASSED, because ≥ admits equality — the test encoded the bug as acceptable.
**Rule**: any user-facing continuous control gets a test asserting STRICT inequality between distinct positions (min < mid < max on the actual rendered geometry), and a hand-check on the real surface at both extremes. Corollary: when a design requires snapping/quantization, don't let a continuous control feed through it — either the control moves something continuous (the justified-mosaic hole is free-width in px) or the control itself becomes stepped.

## 34. Dead UI is worse than missing UI — it makes the gap invisible to everyone, including us
**Discovery** (gallery password, 2026-08-05, raised by Mason as "I don't think we currently have a way to add a password"): the password *plumbing* was complete and correct — `shares.password_hash` (PBKDF2), `/api/gallery/[slug]/verify`, the 7-day cookie, a working `PasswordGate` — and `SharingTab.tsx` had a password field. It was imported nowhere. Feature shipped, unreachable, for months. Grep for the *field* found it and made the feature look present; grep for the *component's mount* was the question that mattered.
**Rule**: a component with no import site is not a feature, it's a decoy. When asked "do we have X?", check that the UI is MOUNTED (`grep -rn ComponentName src | grep -v ComponentName.tsx:`), not merely that the code exists — and delete orphaned UI rather than leaving it beside its replacement, or the next session re-derives the same confusion. Corollary: the same audit found the email composer auto-creating a share WITHOUT `useEventDefaults`, so a password set on the event would have been silently dropped by the very flow that emails the link.

## 35. A security posture is not a "default" — it must apply unless explicitly overridden
**Near-miss** (same build): `POST /api/shares` resolved the event password only under `useEventDefaults: true`, treating it as one preference among many (alongside expiry, custom message). But the email composer creates its share without that flag — so the flow that announces "your gallery is protected" would have minted an unprotected link. Fixed to `password || eventPassword`: an explicit body password overrides, absence inherits.
**Rule**: distinguish *preferences* (inherit only when asked) from *postures* (apply unless explicitly overridden) — passwords, expiry, visibility, PII redaction. When a setting's failure mode is "silently less protected than the owner believes", it's a posture. Verify it by creating the object through EVERY path that creates it, not just the one with the flag.

## 36. Password gates must not hand the browser the thing they're guarding
**Design call** (same build): the ask was "blur the images behind the password prompt". Shipping the real thumbnail URLs with a CSS `filter: blur()` would have been theatre — one devtools toggle removes the filter, and the `src` is a presigned URL anyway. What the gate CAN safely show: the cover image (already public by design — the email hero route deliberately skips the gate) blurred as atmosphere, and `images.dominant_color`, which is a single averaged hex per photo, not image data.
**Rule**: on any gated surface, ask what an unauthenticated visitor RECEIVES, not what they SEE — client-side obscuring of delivered data is never a control. Two tuning notes that made it look like a gallery instead of a blank page: blur past ~40px stops reading as a photograph and becomes a flat wash (32px is the sweet spot at 1.15 scale), and dominant colors skew neutral, so a color-field backdrop must prefer the chromatic end of the palette (`chroma > 0.12`) and fall back to brand hues — a gallery of headshots on white seamless otherwise renders as nothing at all.

## 37. An alert that reports its batch instead of its backlog will describe a disaster as a hiccup
**Incident** (HDC // 2026, found 2026-08-08 from Mason's "~90 images stuck" emails): the nightly reconciler emailed `finalized 93, watching 307` while **2,270 rows were stuck** — it examined `RECONCILE_BATCH = 400` and reported only what it looked at, so a 6×-larger incident produced a normal-looking email. Three nights of alerts read as routine noise. Worse, the ghost-delete email capped its filename list at 30 per event, so the *only* record of what to re-upload was being destroyed faster than it was reported, 400 rows a night. A pure-"watching" night (backlog present, nothing yet actionable) sent no email at all — the quietest possible response to an upload session that just dropped thousands of files.
**Rule**: any capped/batched job must report **two** numbers — how much exists and how much it processed — and say explicitly when the cap bound it. Never let the batch size set the story; a `count: "exact", head: true` query is one round-trip. Alert on backlog *existing*, not only on work *performed*. And when a job's output is the only recovery instrument (the list of what to re-send), it must not be truncated before it's durable.
**Root cause it was hiding** (upload client, not yet fixed): `uploadEntries` awaits only the *presign* call, then calls a non-blocking `drainQueue()` — so presign runs unbounded ahead of upload. All 3,839 rows for one session were minted in 3 minutes for a job that drains at ~40/min over ~90 minutes, leaving thousands of presigned rows sitting in an in-memory queue for the entire session. When the tab died at 09:38 UTC the whole queue died with it: 404 unique photos never uploaded, 12 people left with nothing in the gallery. Failed PUTs are NOT the cause — `uploadOne` deletes the row on failure, so a pending row means *never attempted*.
**Rule**: a producer that hands work to a bounded consumer must be bounded by the consumer's progress, not by its own loop. Presign (or any reservation with a side effect) should run at most ~2× concurrency ahead of the drain. And an interrupted long-running client job must persist its work list — a queue that lives only in browser memory guarantees silent, unrecoverable loss on the one event you can't control.
**Counting trap**: the first pass measured 2,241 lost *rows* and read it as 2,241 lost photos. The shoot had been uploaded twice, so 3,844 distinct files backed 7,740 rows — the true loss was 404 files. Count incidents at the level the user cares about (the photo), not the level the schema stores (the row), and de-duplicate before quoting a number to anyone.

## 38. A "duplicate" must be proven by evidence of success, not by the existence of a row
**Near-miss** (HDC recovery, 2026-08-08, caught while planning the re-upload, not by the code): `check-duplicates` matched any `images` row in the section sharing a filename, with no `processing_status` filter. The section held 2,258 presign-created rows whose binaries never landed — so re-uploading the 404 genuinely-missing photos would have flagged each one as a duplicate **of its own ghost row**, and the natural "Skip all duplicates" click would have skipped precisely the files being re-uploaded to recover them. The recovery would have reported success and archived nothing.
**Rule**: when a check asks "do we already have this?", the answer must come from evidence the thing SUCCEEDED (`processing_status='complete'`, a verified binary), never from the presence of a record — records are created optimistically at the start of a workflow, so "a row exists" and "the work finished" are different claims. Any table that pre-creates rows before the real artifact exists (presign, reservation, job queue) will produce this class of bug in every consumer that forgets the status filter — grep the siblings when you fix one.
**Second-order**: this only surfaced because the recovery plan was walked through end to end ("what happens when they re-drop the folder?") before telling anyone to do it. Dry-run the remediation against the current data, not the healthy data — the whole point is that the data is not healthy.

## 39. PostgREST silently caps every response at 1,000 rows — `.limit(n > 1000)` is a lie
**Mistake** (dashboard unfinished-uploads summary, 2026-08-08): the per-gallery breakdown fetched rows with `.limit(10_000)` and got exactly 1,000 back, with no error and no truncation signal. It rendered "1000+" against a real 2,258 — reintroducing the exact under-reporting bug this whole incident was about (lesson 37), one layer up, in the code written to fix it. Caught only because the verification script printed `rowsFetched` next to the independent count instead of trusting the query.
**Rule**: any Supabase/PostgREST read that can exceed 1,000 rows must page with `.range()` until short, or be a `{ count: "exact", head: true }` count — never a bare `.limit()`. When paging, `.order()` on a non-unique column is unstable across pages; add a unique tiebreaker (`.order("id")`) or rows duplicate and vanish between pages. And always compute the headline number from an exact count that is INDEPENDENT of the row fetch, so a capped fetch degrades the detail and never the scale.
**Meta**: the fix for an under-reporting bug is the highest-risk place to write another one. When the whole point of a change is "report the true number", verify the number against an independent source before shipping — the same discipline as lesson 37, applied to your own patch.
**IT RECURRED THE NEXT DAY, in the code this lesson was written for.** The 2026-08-09 reconciler run reported `examined: 1000` against `totalStuckPending: 2258`. `RECONCILE_BATCH` had been raised 400 → 3000 the day before, but the query was still a bare `.limit(RECONCILE_BATCH)` — so the raise bought 600 rows, not 2,600, and the "one night to drain" claim was wrong by 3×. I wrote this lesson about the dashboard route and never checked its sibling, even though the batch raise and the lesson shipped hours apart.
**Hardened rule**: raising a row limit is not a config change, it's a query change — the moment a limit crosses 1,000 the query must be paged. When you write a lesson about a footgun, `grep` the codebase for every other instance of it *in the same commit* (lesson 38 says this too; that is now twice). Concretely: `grep -rn "\.limit(" src | awk` anything whose bound is a constant ≥ 1000 or a variable.

## 40. A React `key` on a stateful component is a destroy button — never key it on something the user changes casually
**Incident** ("Jessica & Koji's Big Day", 2026-08-08, reported by Mason): the event page mounted `<UploadZone key={uploadTargetId}>`. `uploadTargetId` is the active section, so *clicking a section in the sidebar* — or creating one — changed the key, and React destroyed the component along with the entire in-memory upload queue. 110 files stopped mid-session. Nothing warned, because `beforeunload`/`pagehide` are PAGE events and a React unmount is not one; the same gap meant the queued rows were never cleaned up and became ghosts.
**Rule**: `key` on a component that owns in-flight work (uploads, timers, sockets, unsaved edits) is a remount-on-change contract. Before keying, ask what the key is derived from and how casually a user changes it — a selection is the worst possible choice. If a component holds work that must outlive the view, the work does not belong in the component: lift it above the router, where remounting is free. Corollary: `beforeunload` protects you from the browser, not from your own router — client-side navigation and React unmounts are silent, so anything relying on unload handlers for cleanup has an uncovered path.
**Related trap it exposed**: backpressure (lesson 37) spread presigning across the whole session, so `sectionIdRef.current` — read once per chunk — would scatter the tail of one folder into whatever section was selected an hour later. It was masked only because the remount killed the upload first. Whenever work becomes long-running, re-audit every `ref.current` read inside its loop: a live read that was harmless over 3 seconds is a bug over 90 minutes.

## 41. A "does this feature apply?" heuristic must be validated against the data that LOOKS like a yes
**Near-miss** (Smart Stacks auto-detection, 2026-08-09): the obvious test for "should we group photos by person?" is *what share of images land in a multi-image group*. Every headshot job scores ~100%. So does a WEDDING — "Jessica & Koji's Big Day" has 1,020 images across 2 filename prefixes, so 100% of its images sit in a "group", and stacking would have collapsed the whole gallery into two tiles. The stated failure mode (photo booth dumps, camera-coded names) scores near zero and is caught by any metric; the dangerous case is the one that scores *better* than the true positives.
**Rule**: when writing a detector, don't only test it on the cases you were told about. Enumerate the real corpus and look specifically for rows that score HIGH but should be negative — that is where a one-clause heuristic dies. Here it took a third clause (enough distinct people, plausible shots each) that exists solely to reject the shape nobody mentioned. Run the real function over the real data before shipping and read every row, not just the ones you expected to flip.
**Corollary**: derive the detector from the SAME function that performs the action (`detectStackable` groups with `buildStacks` and asks the exported `isPersonLike` that auto-sections uses). A detector with its own private notion of "person" can green-light a set the renderer then groups differently.

## 42. A raw control character in source makes the file invisible to grep
**Time sink** (2026-08-09): `auto-plan.ts` contained a literal NUL byte inside a template literal — a sort-key separator written as the character itself rather than as an escape sequence. TypeScript compiled it happily and the code worked, but `file` reported the source as `data`, and **plain `grep` silently found nothing in it** — no error, no "binary file matches", just empty results. I searched that file repeatedly for a function I could plainly see via Read, and started doubting the codebase before checking the file's encoding.
**Rule**: when `grep` returns nothing from a file you can clearly Read, run `file <path>` before doubting the search or the code. Fix it at the source: control characters in string literals belong as escape sequences, never as raw bytes — the runtime value is identical and the file stays greppable by every tool in the chain.

## 43. HuggingFace AutoProcessor can hardcode a tokenizer the checkpoint doesn't use — split image and text loading
**Time sink** (AI pipeline rebuild, 2026-08-09): SigLIP-2's fixed-resolution checkpoints ship `model_type: "siglip"` with `tokenizer_class: GemmaTokenizer`, but `AutoProcessor` routes to `SiglipProcessor`, whose class attribute hardcodes the v1 sentencepiece `SiglipTokenizer` — it crashed looking for a `spiece.model` the repo doesn't have. Two failed Modal image builds before reading the checkpoint's `config.json`/`tokenizer_config.json` directly.
**Rule**: for any vision-language checkpoint, `curl` its `config.json` + `tokenizer_config.json` FIRST and load parts by role: `AutoImageProcessor` for pixels, `AutoTokenizer` for text (it respects `tokenizer_class`; processor classes may not). A "successor" model family often reuses the predecessor's architecture classes — the class name in the docs (`Siglip2TextModel`) may not exist for the checkpoint you're actually loading.
**Bonus caught in the same build**: the text tower of siglip2-so400m carries Gemma's 256k vocab — ~1.2GB of embeddings alone. A "small CPU text encoder" function needs 6GB of memory, not 2.

## 44. `supabase gen types` writes its auth ERROR into the output file — the redirect truncates first
**Near-miss** (2026-08-09): `npx supabase gen types ... > database.types.ts` without `SUPABASE_ACCESS_TOKEN` exits 0 at the npm layer and the shell redirect replaces 5,000 lines of types with a one-line JSON error. Nothing failed loudly; the file was just gone. Caught because a sanity `grep -c` on the output came back 0 for a column that had to exist.
**Rule**: never bare-redirect a generator over a tracked file — generate to a temp path, sanity-grep it (a known symbol + a minimum line count), then move into place. After any generator run, `wc -l` the result before building on it. When the CLI can't auth, the Supabase MCP's generate_typescript_types works but floods context — for a small schema delta, hand-edit the three Row/Insert/Update blocks and the RPC signature instead.

## 43. Event names are not unique — a `.single()` lookup turns a duplicate into a silent skip
**Mistake** (focal backfill, 2026-08-09): a backfill script resolved its target with `.eq("name", …).single()`. The archive contains TWO events named `COLLEGEBOARD // NASAI` — byte-identical, one empty and one holding 2,542 photos. `.single()` errors on multiple rows, the script reported "No event named …", the stream logged COMPLETE, and 2,542 images were quietly skipped in a run I had already reported as finished. I only caught it by counting the per-event "Done:" lines against the list I set out to process.
**Rule**: resolve records by ID in any script that writes; accept a name only as a convenience, and when a name matches more than one row, PRINT the candidates and exit rather than pick. `.single()` is a three-way outcome (none / one / many) and its error path collapses "ambiguous" into the same branch as "missing" — never let those two mean the same thing. Corollary for batch runs: reconcile the completion report against the input list, because "COMPLETE" only means the loop ended.

## 45. A callback prop used as an effect dependency is an API contract — and "clear" must be a transition, not a state
**Found in QA** (2026-08-10, /search page): SearchBar's search effect listed `onClear` in its deps and called it whenever the query was empty; the page passed a fresh closure every render. Empty query → onClear → parent setState → new prop identity → effect re-runs → onClear… 999 "Maximum update depth exceeded" errors on an otherwise working page (React caps the loop, so nobody saw it without opening the console — the dev overlay badge was the only tell).
**Rule**: a component that puts a callback prop in effect deps has made prop stability part of its API — either document it (parents wrap in useCallback) or don't re-run on identity change. And fire "cleared" callbacks on the non-empty→empty TRANSITION (tracked in a ref), never on every empty-state effect pass: mount with an empty input is not a clear event.
**Meta**: the console check after a visual QA pass costs ten seconds and caught what three green screenshots missed. "The page renders and works" and "the page is healthy" are different claims.

## 46. Calibrate on the biggest corpus you have — and prefer adaptive cuts to constants
**Mistake** (semantic search thresholds, 2026-08-10): 0.06 was calibrated against a 6-image sandbox where noise topped 0.052 and matches sat 0.09+. On the full archive, a wedding's real "first dance" matches topped 0.058 (invisible) while archive-wide nonsense reached 0.052 — the ranges overlap, so ANY constant either hides real results or admits junk. Same shape a second time the same day: zero-shot scene labels on raw argmax let a generic "Portraits" label swallow 96% of a wedding — fixed by per-label event-mean debiasing, not a tuned constant.
**Rule**: similarity thresholds calibrated on toy samples do not generalize — the max of N noise samples grows with N, and per-query score ranges vary wildly. Ship RELATIVE decision rules (fraction-of-top cuts, mean-centered scores) with only a low absolute floor for pure noise, and validate against the largest real corpus available plus at least one deliberately absurd probe. When two live cases need different constants, the constant is the wrong abstraction.

## 47. Ship the human override in the same release as the automation
**Pattern** (People suite, 2026-08-10 — five separate field reports in one day): every automated derivation eventually met a case where its source data lied, and each time the fix was an override surface, not better automation. Consensus naming met the truncated-export ("Sami Hadouaj Mundra") → refine card + inline rename; met the two-people-one-filename case (a woman exported under "Daniel Nelson") → per-side rename in the merge review; clustering met look-alike over-merges → split view; representative faces met a contaminated cluster (friend's face fronting Bianca's card) → solo-portrait preference PLUS the modals that let a human see the contamination. Every card also needed dismiss-forever, because sometimes the anomaly is the truth (two real John Smiths).
**Rule**: when shipping a system that derives facts (names, groupings, cover choices) from noisy data, budget the correction surface into the SAME milestone: view the evidence (photos + filenames), override the fact inline, dismiss the suggestion permanently. If the only paths are "accept" and "ignore", the first wrong derivation becomes trusted data — and the user finds it after they've stopped checking. Corollary: show the EVIDENCE (filenames, both photo sets), not just the conclusion — the human is the classifier of last resort and needs the features, not the label.

## 48. Users type the UI's own labels back as data — reserve them, and make "empty" reachable
**Pattern** (People view, 2026-08-10): Mason didn't know some people's names, saw the "Unnamed" group label, and typed "Unnamed" into the rename field expecting the person to move there. The system stored it as a literal name — two clusters proudly named "Unnamed" sitting in the A-Z section. Root cause was really two gaps: the rename input had no way to CLEAR a name (empty was rejected client-side even though the PATCH route accepted null), so typing the label was the only move that looked like it might work.
**Rule**: wherever a value can be set, "unset" must be a first-class reachable state — not just a server capability the UI never exposes. And any vocabulary the UI itself displays for the empty state ("Unnamed", "Untitled", "No section") is a reserved word: treat a user typing it as the clear command, because that's what they meant. Same family as lesson 47: the correction surface has to cover the whole state space, including "I don't know."

## 49. A Supabase `.eq()` on a column that doesn't exist typechecks, then reads as "no rows"
**Bug** (`/api/stats`, found 2026-08-10): the dashboard's shares query filtered `shares` on `user_id`. That column has never existed — shares are owned transitively through `event_id → events.user_id`. PostgREST answered `42703 column shares.user_id does not exist`, the result's `.error` was never checked, `data` was `null`, and `(sharesResult.data || [])` turned a hard schema error into an empty array. Every photographer's dashboard read **Total Views 0 / Favorites 0**; the account I probed should have shown 443 and 22. Zero is a plausible number for a new user, so nothing ever looked broken.
**Why nothing caught it**: the client IS typed (`createClient<Database>`), but supabase-js types the *column argument* of `.eq()` loosely — `next build` passes on a filter column that isn't in the schema. tsc will not save you here. The type system covers the `select` shape, not the filter.
**Rule**: on any Supabase query, `error` is not optional to read. `data || []` is a lie the moment `error` is non-null: it converts "the query was invalid" into "the answer is nothing". Destructure `error` and throw it into the route's catch so `reportSystemError` fires — a 500 is honest, a confident 0 is not. And for ownership on a table with no `user_id`, use `select("…, events!inner(user_id)").eq("events.user_id", id)`; only `events`, `user_profiles`, `event_templates`, `email_templates`, `email_sends`, `activity_log` and `subscriptions` actually carry `user_id` (verified against the generated types 2026-08-10 — `subscriptions` was invisible when this was first written because it wasn't in the types yet; see #50).
**Verification that generalizes**: prove a stat by computing it two independent ways before believing either. The join and a plain `.in("event_id", eventIds)` both returned 443 views over 22 shares — matching numbers from two different bases is what makes the fix trustworthy, not the fact that it stopped erroring.

## 50. A "types drift" cleanup is a schema audit — budget for what the regeneration exposes
**Pattern** (2026-08-10, removing the Stripe `subscriptions` casts). `database.types.ts` was hand-written ("Manually maintained to match migrations 001–008") while the DB had reached 037, so `npm run db:gen-types` had never actually produced it — four Stripe call sites reached the table through `as unknown as "profiles"`, i.e. zero schema checking on billing code. Replacing 830 hand-written lines with 1,285 generated ones surfaced **15 compile errors in 12 files that had nothing to do with the change**, every one a real latent bug where the hand file claimed a column was non-null and the live schema disagreed. The biggest: `events.user_id` is **nullable** (added in migration 002 as a bare FK with no `NOT NULL`), and guest semantic + selfie search were passing it straight through as the owner scope of their RPC — an ownerless event would have searched unscoped.
**Closed 2026-08-10**: migration 038 sets `events.user_id NOT NULL` (0 null rows across 18 events; all five insert paths already set it), so the type is now `string` and the fail-closed guards are belt-and-braces rather than live paths. Kept them anyway — a constraint can be dropped, a guard in the request path cannot be dropped by accident.
**Rule**: treat replacing a hand-maintained schema type as an audit, not a mechanical swap. The errors it throws are findings, and each deserves a decision — fail closed, fall back to the column's own default, or skip the work — never a blanket `!` or `as`. Fail **closed** wherever the null feeds a security scope: a null owner means "search nothing", not "search everything". Two process notes: the generator's output is the source of truth, so any hand-edit is drift-in-waiting; and two runs 15 minutes apart differed by 27 lines because another session landed migration 037 mid-work — when a regeneration isn't byte-reproducible, diff before assuming truncation. Lesson #44's generate-to-temp discipline is what made that visible instead of alarming.

## 51. Which parts of a Supabase query the types actually check — and why a hidden zero outlives a wrong one
**Probe** (2026-08-10), pinning down the boundary #49 describes, run against the real typed client:
- `.from("subscriptionz")` → **compile error** ✅ table names are checked
- `data.made_up_field` → **compile error** ✅ the Row shape is real — this is what caught all 15 errors in #50
- `.eq("user_idd", x)` → **compiles clean** ❌ the filter column is typed loosely so embedded paths like `"events.user_id"` keep working
- `.select("nonexistent_column")` → no error at the call site; it only bites when you read the missing property

So regenerating types does **not** close the `/api/stats` class of bug. Worth stating plainly because "we now have real types" reads like the hole is covered, and it isn't — `result.error` is still the only guard.
**Correction to #49's framing**: the dashboard never displayed "0 views". `DashboardStats.tsx` builds its row as `stats.totalViews > 0 ? [tile] : []`, so the gallery-views and favorites segments *vanished* rather than showing zero — the row just read "19,642 photos · 18 events". Meanwhile the true 443 was on the analytics page the whole time (different endpoint, RPC-based), so the two were never side by side.
**Rule**: **a UI that hides empty values cannot show you a broken query.** If a metric is expected to exist, render `0` or `—` rather than omitting it — an absent tile is indistinguishable from a tile that has nothing to say, and that ambiguity is what let this sit for months. Same family as #48: the empty state has to be visible to be questioned.

## 52. `create or replace function` reverts every ALTER that was applied to it — diff the LIVE definition, not the original migration
**Near-miss** (`increment_share_views`, 2026-08-10): the function needed one extra assignment, so the obvious move was to copy its body out of migration 011 and re-issue it with the new line. Migration 011's version has no `search_path` — but the LIVE function did, because 033_infra_hygiene later ran `alter function … set search_path = public` on it (and thirteen siblings) to close a search_path-injection hole flagged by the Supabase advisor. `create or replace` rewrites the whole function object including its settings, so shipping the 011-derived body would have silently un-hardened it. Nothing would have failed, no test would have gone red, and the advisor warning would simply have reappeared with no commit obviously to blame.
**Rule**: before replacing any database function, read what is actually deployed — `select pg_get_functiondef(oid) from pg_proc where proname = …` — and treat that text as the base to edit. The migration file is where the function *started*, not where it is; every `alter function` since then lives only in the live definition. Same shape as the `onConflict`/`pg_constraint` rule already in this file: **the live catalog is the source of truth, the migration folder is a changelog.** Capture the current definition before you replace it and you get a rollback for free.
**Also worth keeping**: verify a mutating function inside `begin; … rollback;` — the check ran the real RPC against production, proved view_count 180→181 *and* the new timestamp, then left the row untouched. A read-back afterwards (`max(view_count)` back at 180, zero stamped rows) is what makes "I didn't change anything" a fact rather than an intention.

## 53. A redirect target masked by middleware is untested code — grep route literals against the app dir
**Latent bug** (2026-08-10): `src/app/analytics/page.tsx` redirected unauthenticated users to `/sign-in`, a route that has never existed in this repo (the page is `src/app/login/page.tsx`). It was invisible because `src/middleware.ts` catches `!user && !isPublic` first and redirects to `/login` before the page component ever runs.
**Where the symptom would actually have surfaced** — worth tracing, because my first reading was wrong. Had `/analytics` been added to `isPublic`, the page would redirect to `/sign-in`, middleware would bounce *that* to `/login?redirect=/sign-in` (verified against production: `/sign-in` returns 307, not 404, for a signed-out visitor — it is simply another non-public route), and the visitor would still see a login form. The 404 arrives one step later: after a successful sign-in, `/login` honours `?redirect=` and sends the now-authenticated user to `/sign-in`, which no longer matches the `!user` branch, falls through to the router, and 404s. So the failure lands on a *successfully authenticated* user, at the moment they'd least suspect the login page.
**Second-order lesson**: "it 404s" was a plausible guess I stated as fact, and one `curl` disproved it. Trace a redirect through every interceptor in the chain before describing its symptom — each hop can re-handle the request, and the visible failure often surfaces a hop later and to a different user than the obvious reading suggests.
**Rule**: a hardcoded route string in a code path an interceptor shadows gets no runtime coverage, so it must be checked statically — grep every route literal against `src/app/**/page.tsx` before trusting it. And when a page duplicates protection the middleware already provides, make the fallback IDENTICAL to the primary, params included: middleware sends `/login?redirect=<pathname>`, so the page does too. A defense-in-depth branch that behaves differently from the branch it backs up is a second behavior nobody has ever seen.

## 54. A code comment asserting an architectural fact is not evidence — probe the storage, not the docstring
**Discovery** (2026-08-10, backfilling 35 frames from SPS into the FoU26 archive gallery). `src/lib/sps-integration/import.ts` opens with "Key insight: Since SPS and Archive share the same R2 bucket, images DON'T need to be re-uploaded or copied", and `CLAUDE.md`, `docs/PRD.md` and `docs/TECHNICAL.md` all repeat it. So the obvious plan was a zero-copy import: mint metadata rows pointing at the SPS keys. One `ListObjectsV2` against `sps-prism` with the SPS key prefix returned **0 objects** — SPS v2 serves from its own public lane (`pub-7363d57d….r2.dev`), and the archive stores under `events/{eventId}/originals/` in `sps-prism`. Two different buckets. A zero-copy import would have created 35 rows pointing at keys that do not exist in the bucket the archive reads: 35 ghost tiles, and the docstring would have been the reason.
**Rule**: an architectural claim repeated across four files is still one claim, copied. Before building on "these two systems share X", issue the cheapest read that would fail if it were false — a list, a HEAD, a count. Four files agreeing is not four confirmations; the docs were probably true once and drifted when SPS v2 moved its storage. Same family as the `pg_constraint` and `pg_get_functiondef` rules already here: **the live system is the source of truth, the prose is a changelog.**
**Corollary — a re-encoding pipeline makes "we have a copy" a quality question, not a boolean.** SPS's stored "original" is a re-compressed derivative: at identical pixel dimensions its bytes were 32–36% of the archive's for the same frame. Backfilling from it closes the gap in *count* while quietly degrading those files relative to their neighbours. When copying assets between systems, compare bytes at matching dimensions before treating one side as a faithful source, and record the deficit somewhere durable (here: `tasks/sps-fou26-backfill.md` plus a receipt JSON of image IDs) — otherwise "all 353 photos are present" becomes true and misleading in the same sentence.
**Process note**: the drift ran in *both* directions (35 frames only on SPS, 51 only in the archive), which is what proved these were two independent uploads rather than a lossy import. A one-directional check — "is everything from A in B?" — would have answered the user's question and still missed what was actually going on. Diff both ways before diagnosing a sync.

## 51b. A Next.js layout is not a security boundary — and a browser cannot show you the leak
**Bug** (/ops, caught 2026-08-10 minutes after ship): the admin gate lived in the /ops layout (redirect for unauth, notFound for non-admin). With streaming SSR, Next renders the page component IN PARALLEL with its layout — so the page's server-fetched data (user emails, storage, invites) was already in the raw 200 response stream when the layout's redirect threw; the redirect became a NEXT_REDIRECT payload the client obeys. Every browser test passed because browsers follow that redirect; only `curl` against the prod URL showed the streamed body with real data in it.
**Rule**: the auth/authz gate goes at the TOP of every page/route that fetches protected data, awaited BEFORE the first fetch (here: assertAdminPage()). Layouts and middleware are conveniences layered on top, never the boundary. And verification of any access control must include the RAW response (`curl`, grep the body for data that shouldn't be there) — "the browser showed the login page" proves nothing about what was on the wire.

## 55. A special-case for the safe value is a fail-open for every other value
**Latent bug** (pre-alpha audit 2026-08-10, fixed same day): seven guest-facing resolvers each narrowed a share's visible images with the same inline shape — `if (share.share_type === "selection" && share.image_ids?.length) query.in("id", share.image_ids)`. Read as written, that is "selection shares get narrowed." Read as *executed*, it is "**everything that is not a selection gets the entire event**" — and `shares.share_type`'s check constraint has permitted `section` and `person` since 001_initial_schema, with `section_id`/`person_id` columns sitting there waiting for the feature. A section share would have served the whole archive from the first request. Nothing was exploitable because `POST /api/shares` only ever writes `full` or `selection`; the hole was one future writer away, and that writer would have been a feature commit with no reason to think about the seven readers.
**Rule**: when a conditional exists to RESTRICT, enumerate what it permits — never branch on the one case you know how to handle and let `else` mean "unrestricted." Write the deny as the default arm (`switch` with `default: return none`) so the next value added to the domain is refused until someone teaches the resolver about it. The tell to grep for: a security-relevant `===` against a single literal, with no `else`.
**What made the fix hold**: `shareScopeIdFilter()` returns an **empty Set** for a denied scope rather than `null`/undefined, so a caller who forgets the explicit 404 branch still filters everything out. The safety lives in the data the helper hands back, not in each caller remembering to check — which is the only version that survives the eighth call site. (Four of the eleven sites fixed were NOT in the audit's list of seven: the OG card, both favorites endpoints, and the dashboard's gallery-link picker. When an audit names N instances of a pattern, grep the pattern yourself — the list is a sample, and mine was too: a fresh-eyes reviewer on the diff found the last two after I'd already called it complete.)
**The subtler half — a derived row is not authorization once it has two writers.** `/fav-thumb/[imageId]` served any image with a `favorites` row for the share; the row *was* the access check. I fixed the guest writer to respect scope and thought that closed it, but `POST /api/images/batch` action `favorite` (the photographer's "Pick") is a second writer, and it had no scope check — so a pick outside a selection share's curation would still have handed that thumbnail to anyone holding the slug. **Guard the reader**, always: writers multiply quietly (a new admin tool, a backfill, a migration), and each one is a fresh chance to forget. Fixing the writers too is belt-and-braces, worth doing, but it is never the load-bearing half.
**Verification worth repeating**: reverting the resolver's `default` to the old fail-open turned 8 of 18 tests red, including a route test asserting the images table is never queried. A fail-closed test that has never been seen failing is indistinguishable from a test that asserts nothing. And before shipping, tally the live column (`22 active shares: 14 full, 8 selection, 0 section/person`) plus a prod-vs-local response diff on the same real slugs — that turns "should be inert" into "is inert."
## 56. A client-side permission check is a UI affordance — if the payload already contains the thing, the gate is decoration
**Bug** (pre-alpha audit, 2026-08-10). `require_pin_individual` ("ask for a 4-digit PIN before downloading a single photo") was enforced **only** in the browser: `GET /api/gallery/[slug]` presigned a `downloadUrl` for every image whenever `allow_download` was set, and the guest page decided whether to show the PIN modal. A guest past the password gate opened the Network tab, read the gallery JSON, and had a presigned original for all 273 photos without ever seeing the prompt. Same-scope exposure (the guest was entitled to *view* the gallery), not cross-tenant — but the photographer's stated control did nothing.
**The part that nearly shipped half-fixed**: removing `downloadUrl` alone would have been a false fix. `originalUrl` is built from `getDisplayKey(r2_key)`, and for a web-viewable format that function returns **the original key unchanged** — so the lightbox field was serving the identical bytes. Measured: PIN on, the payload's `originalUrl` fetched 670,573 bytes of original JPEG; after gating both, 41,728 bytes of 800px thumbnail. Two fields, one asset, and only one of them was named like a download.
**Rule**: when a flag says "don't hand this over", find **every** field the asset can reach the client through, then gate on one derived predicate rather than per-field. Here that's `originalsWithheld = !allow_download || require_pin_individual`, consumed by `downloadUrl`, `originalUrl`, and `coverImageUrl` alike — one expression, so a future field can't be forgotten in a different `if`. And the server, not the component, decides: the payload ships no URL at all, and `POST /api/gallery/[slug]/image-download` mints one only for a request carrying a verified PIN token. The bulk ZIP had this right the whole time (`authorizeShareDownload`), which is exactly why the individual path was worth suspecting — **when two sibling paths guard the same resource and only one calls the server, the other is the bug.**
**Verification that generalizes**: assert on the *serialized payload*, not on the fields you remembered to check — `JSON.stringify(gallery).includes("/originals/")` catches the field you forgot, which a per-field assertion cannot. 24 checks across PIN-off, PIN-on, forged token, foreign `imageId`, bulk regression, and `allow_download=false`, each proving the negative (no URL) *and* the positive (the PIN flow still delivers 670KB with the right `Content-Disposition`).
**Blast radius at the time of the fix**: zero active shares had `require_pin_individual`, `require_pin_bulk`, a `download_pin`, or `allow_download=false` — so no live gallery changed behavior. Worth measuring before shipping a gate: it turned a "does this degrade customer galleries?" question into a fact.

**What the adversarial review then caught — the fix was still wrong in three ways.** A fresh reviewer got the diff and the original bug report and nothing else. Every finding below survived verification against live data, and all three are the *same* mistake as the original bug, made again:
1. **Video still shipped verbatim.** `getDisplayKey` short-circuits on `isVideoKey` *before* consulting the withhold flag, and `getVideoDisplayKey` returns the key unchanged for `.mp4`. I had written the comment "video is unaffected — its display key is already a transcode" without reading the function: the `.mov` branch is a lossless `-c copy` remux, i.e. bit-identical essence in a different container. So the gate covered stills and let 13 real videos through untouched. **A comment asserting why something is safe is worth nothing until you have read the function it describes** — I wrote the reassurance and the hole in the same commit.
2. **The gate failed OPEN on a blank PIN.** `if (pinRequired && share.download_pin)` means "flag set, no PIN configured" skips the check entirely — and the endpoint I *added* then handed the original to anyone. Reachable: the sidebar auto-generates a PIN but the field can be cleared. Now 403. **A guard conditioned on the existence of the secret it checks is not a guard.**
3. **An unauthenticated 500 factory.** A malformed `imageId` is a Postgres 22P02 *error*, not an empty result, so `throw error` → 500 → a `system_errors` row **per request**, claiming the hourly notify slot and burying real failures. Fixed with a uuid-shape check that returns "not found".

Two client dead-ends came with it: an expired token (4h TTL) left the download button permanently inert because the modal is gated on `!downloadToken` and nothing ever cleared it; and widening the tile-button condition to `image.downloadUrl || onDownloadClick` made the owner *preview* render a button wired to a no-op handler.

**The rule worth keeping**: when you generalize a fix into a predicate, enumerate every branch the predicate flows through — `getDisplayKey` had a video path I never traced, and that path was the whole bug for 13 files. And check the *failure* direction of each new condition: I verified extensively that the gate blocks when it should, and wrote zero checks for whether it blocks when the config is half-set. My 24 checks all pointed the same way; the reviewer's first question pointed the other way and found three holes. **Testing that a lock refuses the wrong key is not testing that it locks.**

## 57. Thumbnails were generated without EXIF auto-orient — every rotated phone shot came out sideways
(Grafted from the orphaned EXIF branch, original date 2026-07-10.) `generateThumbnailsFromBuffer` read `meta.orientation` to report width/height but never called `.rotate()` before resizing. sharp strips EXIF on output, so any original with orientation≠1 lost its rotation tag while keeping unrotated pixels → sideways thumbnails, including one LIVE on the TDP site. Fixed with a bare `.rotate()` in the variant pipeline + a regression test asserting a portrait-tagged source produces portrait pixels. **Rule: any sharp pipeline that re-encodes must `.rotate()` first — reading `meta.orientation` elsewhere in the same file is not evidence the pixels are handled.**

## 58. File extensions lie — sniff bytes before deciding a file is unprocessable
(Grafted with #57.) Of two ".HEIC" images stuck in TDP Website, one was a genuine HEVC HEIC; the other was a plain JPEG mislabeled `.heic`, decodable all along. `sharp().metadata()` on the actual bytes settled it in seconds; `sips -s format jpeg` is the zero-dependency local HEIC escape hatch. **Rule: before declaring a format unsupported, check what the bytes actually are.**

## 61. Verify layout in a viewport that exists — a 0×0 browser pane invents bugs and hides them
**Two wrong conclusions in one session** (2026-08-10, the gallery section switcher). I reported that a public gallery hid its "Full Set" section behind an unlabeled "More" dropdown on desktop. It doesn't. The Browser pane was running at a **0×0 viewport** — `read_page` even printed "Viewport: 0x0" and I read past it — so `<html>` and `<body>` measured 0px wide, the tab row's `clientWidth` was 0, and the overflow algorithm correctly collapsed to one tab. I was diagnosing the harness. At a real 1440px viewport both tabs render inline.
Then, fixing the *actual* bug, I nearly filed a second phantom: the new edge-fade never appeared to turn on. Computed `opacity` was `0` while the inline style said `1` — which only an animation or `!important` can do. It was neither: `getAnimations()[0].currentTime === 0` with `playState: "running"`. The hidden pane doesn't advance the **animation clock**, so every CSS transition freezes at its start value, `scroll-smooth` scrolls never move, and programmatic scrolls emit no `scroll` event.
**Rules**:
- **Assert the viewport before trusting any layout measurement.** `document.documentElement.getBoundingClientRect().width` — if it's 0, stop and resize; `window.innerWidth` can report 1280 while the document is still 0 wide, so it is NOT a sufficient check.
- **For any transitioned property, read the inline/attribute style, not `getComputedStyle`.** The computed value is the animated value, and an animation that never advances pins it to the start. `el.getAttribute("style")` is what your code actually decided.
- **Layout bugs are width-dependent, so name the width in the claim.** "Full Set is behind More" was unfalsifiable; "at 375px the row is 208px and tab 2 needs 226px" is checkable — and turned out to be the real, mobile-only bug.
**Substantive lesson underneath it** (worth keeping on its own): **a ResizeObserver on a scroll container cannot detect content-driven overflow.** Overflow is `scrollWidth > clientWidth`, but RO fires on the *observed element's* box. When the webfont swapped in, the tabs grew while the scroll box kept its exact size — no callback, fade stuck off on a genuinely overflowing row. Observe the **content** box as well as the container (and re-measure on `document.fonts.ready`).

## 59. A caller that predicts what a route will return has forked the decision — make it call the route's own resolver
**Discovery** (2026-08-10). `POST /api/emails/send` decided whether to embed the email hero `<img>` by testing `events.settings.cover.imageId`; `GET /api/gallery/[slug]/cover` decided what to *serve* from the share's scope. Two rules for one question. For a **selection** share whose curated `image_ids` exclude the event cover, the composer said "attach" and the route said 404 — deliberately, since serving it would leak an excluded frame. Measured against production: 4 of 8 active selection shares were in exactly that state, so every gallery email they sent carried a dead hero. The same fork ran the other way too: a mosaic cover has no `imageId` at all, so the composer attached nothing while the route would happily have served the composed raster — a plainer email for no reason.
**Why nobody saw it**: `EmailPreview` hides the hero on `onError`. The photographer's preview looked clean and heroless; only the recipient's inbox showed the break. **A preview that is more forgiving than the medium it previews is not a preview** — it is a second renderer with its own bugs. Make the preview fail the way the real thing fails, or make both ask the same source.
**Rule**: when a caller must know what an endpoint will do, it calls the endpoint's resolver, not a local re-derivation of it. Here both now go through `resolveShareCoverUrl()` (`src/lib/cover/resolve-share-cover.ts`) — the composer attaches iff it resolves, the route serves what it resolves. Note this is the *opposite* of the "a guard must not share the assumption it's guarding" rule and does not contradict it: a guard must derive its check independently, but two producers of the same artifact must share one definition. The failure mode for a guard is agreeing with the bug; for two producers it is disagreeing with each other.
**Corollary — a durable URL needs a fallback or it isn't durable.** The route's pool fallback was gated on `cover.type !== "image"`, so an image-type cover that fell out of scope, or was simply deleted, dead-ended at 404 forever. A stable address handed to email clients that open it days later must self-heal to the next frame it is allowed to show.
**Two traps inside the fallback itself**, both caught only by running it against all 22 live shares:
- **Scope the pool before picking leads, never after.** `poolLeads()` collapses filename stacks to one frame each, and a stack's lead is not necessarily the frame a selection picked — filtering the leads discards a stack whose selected member was never a lead.
- **`fetchMosaicPool()` returns the FIRST section with members, not the union.** A selection whose picks all live in a later section filters that pool to empty. Three shares still 404'd after the "fix"; they needed the direct `images` query as a last resort. **A fallback added without exercising every live case is a guess** — the E2E is now `scripts/verify-share-cover.ts`, and it asserts the served frame is *inside* `image_ids`, resolved from the DB rather than trusted from the route.

## 60. A `.gte()` on a nonexistent column silently disabled the email rate limiter for five months
**Discovery** (2026-08-10, found while reading `POST /api/emails/send` for an unrelated bug). The abuse brake — "30 sends per hour" — filtered on `email_sends.created_at`. That column does not exist; the table's timestamp is `sent_at`. PostgREST 400s, supabase-js returns it as `error`, and the code destructured only `{ count }`, so `count` was `null` and `(null ?? 0) >= 30` evaluated false on every request. The brake never engaged once between the first send on 2026-03-06 and the fix.
**What made it invisible**: three things stacked. Generated types validate the table name and the Row shape but **never the column a filter names** (lesson 51), so it typechecked. The error object was returned, not thrown, and was discarded by the destructure (lesson 49). And the failure direction was *permissive* — a broken limiter looks exactly like a user who hasn't hit the limit. **The PostgREST error message was the empty string**, so even logging `error.message` would have printed nothing useful.
**Rule**: security controls fail closed. Any query whose result gates an abuse check, a quota, or an authorization decision must read `error` and refuse the request when it can't be evaluated — the fix now returns 503 and files a `reportSystemError`. And when a limiter has never been observed firing, that is not evidence it works: exercise it, or query the column list. `select("*").limit(1)` and reading the keys costs one round trip.

## 56. "Missing from B" is only a defect if B was supposed to be a copy of A
**Correction from Mason** (2026-08-10, the FoU26 backfill). I diffed the SPS gallery against the Pixeltrunk archive, found 35 frames on SPS and not in the archive, and imported them. He deleted four within the hour: they were **setup photos**. The two systems are not two copies of one set — SPS is the *live event feed* (uploaded during the shoot, setup and test frames included) and the archive is the *curated* version. A frame present on one and absent from the other is the system working, not drift.
The tell was in my own data and I walked past it: the diff ran in **both** directions — 35 only on SPS, **51 only in the archive**. I used the two-way asymmetry to correctly conclude "these were independent uploads, not a lossy import", then failed to draw the obvious next inference — that if each side legitimately holds frames the other doesn't, neither side's absences are automatically defects.
**Rule**: before reconciling two stores, establish whether one is *supposed* to be a superset of the other. If it isn't, a diff is a **report for a human**, not a work list — surface "present on A, absent on B" and let the owner judge. Never auto-import across a curation boundary. And when the user's framing ("not everything came across") presumes a defect, the two-way diff is exactly the evidence that can falsify the presumption — say so, rather than treating their framing as the specification.
**Cheap check I should have run**: the four deletions were frames 31–35, the *lowest numbered* in the set — the very start of the shoot, which is where setup frames live. A glance at the actual images, or at where the missing frames sat in the sequence, would have raised the question before I moved 43MB.

## 62. `npm run build | grep "✓ Compiled"` is not a green build — the exit code is
**Mistake** (waitlist launch, 2026-08-10): `next build` prints "✓ Compiled successfully" BEFORE lint runs, and my verification pipeline was `npm run build | grep -E "✓ Compiled|Error"` — grep matched the compile line, exited 0, and I shipped a commit whose build fails on three `@next/next/no-html-link-for-pages` lint ERRORS. Local check "passed"; Vercel's identical build errored in 30s; prod kept serving the stale deploy (old copy, 404 API) and only the outside-in prod probe caught it.
**Rule**: a build verification reads the EXIT CODE, never a grep of happy words — `npm run build; echo $?` or capture to a file and check `$?` before grepping for details. A pipeline's exit status is the last command's (grep's), so `build | grep` structurally cannot fail. Same family as "never git push -q": don't let the receipt be swallowed by the tool that's supposed to read it.

## 63. An effect that depends on the array it debounces will debounce forever
**Bug** (upload batch retire, found via Justin's 523 report 2026-08-10): the retire effect scheduled a 600ms timer, cleaned it up on re-run, and depended on `[batches]` — but `batches` gets a new identity on EVERY XHR progress tick (12 workers × per-percent updates). The effect reset its own timer many times a second, so a fully-drained batch could not retire while ANY other upload moved: a finished 42-file batch stayed in the event totals for the entire following 481-file session, inflating "headed for Unsorted" to 523.
**Rule**: when an effect exists to react to a DERIVED CONDITION (batch became drained), depend on a stable key of that condition (sorted drained-ids string), never on the raw state that changes for unrelated reasons. If the cleanup cancels a timer, ask what else invalidates the dep — anything that does will starve the timer.

## 64. Measure the population before you design the page for it
**Pattern** (Wall of Fame, 2026-08-10). Mason asked for a cross-event "wall of fame" — people appearing in 2+ events, ranked. Before building I counted: the archive holds 910 named people and exactly **one** appears in two different client events. A first query had said 123, which looked healthy until I read the names — `MOSCONE CENTER`, `Stripe BTS`, `GitHub Universe5`: filename fragments from four marketing galleries that duplicate each other's photos. The real repeat population was 1.
**What the number changed**: not whether to build, but WHAT to build. A repeat-only page ships empty and stays empty until the archive finishes migrating; the same query with the threshold removed is an index of everyone — useful the day it ships, with the wall of fame as its podium, filling in on its own. The feature got better because the data was consulted first, and it cost two SQL queries.
**Rule**: before designing a view over a population, COUNT the population, and read a sample of the rows rather than the aggregate. An aggregate can't tell you its members aren't people. Same family as lesson 29 (a frequency heuristic needs a shape guard) — and the guard that shipped here (`looksLikePersonName` + excluding the marketing galleries) exists precisely because the sample exposed what the count hid.

## 65. Clicking the subject of a page must show the subject, not guess a destination
**Bug** (people index, Mason 2026-08-10). A `/people` tile linked one of two ways: one event → straight into that event; two or more → a semantic search for the name. He clicked "Jeff Roark, 77 photos", waited through a 5,787-image event load, and arrived at Hotel Data Conference with no filter, no Jeff, nothing. Both branches were guesses at what he wanted, and the single-event branch is the worse one precisely because it *looks* purposeful — it navigates somewhere real and then fails silently, so the bug reads as slowness rather than as a wrong link.
**Rule**: a card that says "77 photos of X" has already promised what the click does. Show those 77. If a destination can't render the promise (an event page has no concept of "this person"), the answer is to build the view, not to route to the nearest page that exists. A link whose target can't honor the card's own label is a broken link with a 200 status.
**The structural fix that matters more than the modal**: membership now has ONE predicate, `personKeyForImage()`, shared by the count on the tile, the spotlight payload, and the `?person=` deep link — and `scripts/verify-person-spotlight.ts` asserts all three return the same number on live data (Jeff: 77 / 77 / 77). Counts shown on one surface and computed on another is the same shape as the email-hero and archive-cover drifts: whoever re-derives, drifts.

## 66. A default lives where the value is READ, not where the constant is written
**Pattern** (selfie search flipped on, 2026-08-10). Turning a `SharingSettings` default from off to on looks like editing one line of `DEFAULT_SHARING_SETTINGS`. It isn't: events persist `settings: {}` at creation and every default resolves at read time, so the constant governs *nothing that already exists*. All three read sites tested `selfieSearch === true`, which pins every one of the 14 existing events to the old default permanently — the flip would have shipped as a no-op for all of them and been "verified" on a newly created test event.
**Rule**: when flipping a stored-optional default, the change is at the READ sites, and absence must mean the new default (`!== false`). Give the flag one exported predicate (`selfieSearchEnabled`) so the guard on the endpoint and the condition rendering the button cannot disagree — a button that appears where the API 403s, or an API that answers where no button shows, are both one-line-apart from this. Before flipping, count the rows: `select settings->'sharing'->>'key', count(*) group by 1` tells you the true blast radius (here: 14 absent → on, 3 explicit true, 2 explicit false preserved).

## 67. A "dismiss" that only hides is the same bug as a fallback that fabricates success
**Bug** (HDC, Mason 2026-08-10): "I saw a notification that 9 images were stalled and I dismissed it. I assumed that would dismiss the error and stop waiting for them." It didn't. Dismiss wrote a timestamp to `localStorage` and removed the local manifest — the nine `images` rows survived, in ONE browser's opinion only. Hours later those rows were still rendering as blank tiles in the grid, still inflating the event's photo count (Jeff Roark's tile promised 77 photos for 68 real ones), and still counted as "uploads in flight" — which made `ai-index` return `skipped: "uploads-in-flight"` on every run and blocked AI processing for all 5,778 finished photos in the event.
**Rule**: a control whose label claims a state change must produce that state change on the SERVER, or be labelled honestly ("Hide"). The UI reporting a state the system isn't in is the identical failure to `if (!apiKey) return {ok:true}` — both answer a question with the answer the user wants rather than the one that's true. Dismiss now `DELETE`s: it HEADs each stale row in R2, deletes the genuinely empty ones, and leaves anything whose bytes landed for the reconciler to heal. Never blanket-delete "pending" rows — ~1% of them have their binary and only missed the finalize call, and deleting those destroys a photo the photographer actually has.
**The amplifier worth remembering**: nine rows out of 5,787 — 0.16% of the event — silently disabled semantic search, the Faces tab, selfie search and smart sections for the whole gallery. When a guard means "wait", ask what the maximum blast radius of one stuck row is.

## 68. A status word without a duration just relocates the anxiety
**Correction** (Mason 2026-08-10, twice). First: "Processing being stuck at 0% gives me anxiety" — a percentage that never moves is indistinguishable from broken, so work that hasn't STARTED now reads "Queued" and only work in flight shows a number. Then, given a tooltip explaining Queued: "I don't see any additional info here… perhaps show a live activity indicator showing the live status, when it will process, approximately how long it might take, and what is or isn't available until it's completed."
**Rule**: for any wait longer than a few seconds, the UI owes three answers, not one — *is it moving* (a count that changes), *how long* (an ETA measured from real throughput, never a typed-in constant), and *am I blocked* (what works now vs. what switches on later). The third is the one that decides whether the user can get on with their day, and it's the one that always gets left out. `ProcessingBanner` computes its ETA from rows-indexed-since-first-row on that event, so it reflects actual GPU speed and self-corrects.
**Corollary**: a native `title` tooltip is not a status surface. It has a delay, truncates, doesn't exist on touch, and an empty `title=""` on a child element silently suppresses the parent's — which is exactly why the cursor turned to `?` and nothing appeared.

## 69. Detail budget has to match display size
**Pattern** (loading elephant, 2026-08-10). The same two-rounded-rect chevron read as a convincing bird at 3% of the frame and as "two black tic tacs" / "two poops flapping" at 9%. Nothing changed but the scale: at distance the eye completes a silhouette, up close it counts the rectangles.
**Rule**: decide the display size FIRST, then spend detail to match. When an element can't carry the craft of what it sits beside, cut it rather than enlarging it — the close bird was deleted, the distant flock kept. Same lesson from the other direction: the first trees were five rounded rects next to a hundred-tile mosaic, and the craft mismatch ("the elephant is an art deco piece of art, those trees are child drawing garbage") was fixed not by drawing better trees but by using the mark's own CONSTRUCTION — a tile grid clipped to a silhouette, hairline grout, colour drifting in zones. Borrow the technique, not the shapes.
**Also**: flicker is a safety constraint, not a style one. Birds flapping on two held frames at 0.42s = ~2.4Hz, with wings swinging through `scaleY(-0.55)` so they vanished and inverted each frame, six of them in near-unison — squarely in photosensitive-seizure territory (guidance: stay well under 3Hz). Slowed to ~0.8Hz, no inversion, phases spread across a full cycle so the flock never pulses together.

## 70. Two galleries that must look identical have to BE the same component
**Pattern** (2026-08-10). `/gallery/preview/[eventId]` was a 609-line reimplementation of the 1,550-line guest gallery. It had drifted to filename-only search with no selfie search at all, so a photographer checking "is this what my client sees?" got a confident wrong yes. Mason: "previewing a gallery should have 100% of the fidelity of viewing a real gallery."
**Rule**: when two surfaces are *specified* as identical, sharing an implementation isn't a refactor for tidiness — it's the only way the specification can hold. The two now render one `GalleryExperience`, differing by a four-flag `capabilities` object (favorites, tracking, passwordGate, downloads) and a single `apiBase`. Every future feature lands on both by construction. The unification deleted 2,230 lines and was possible only because the page was coupled to a share through exactly ONE thing — the API path; check for that single seam before assuming a fork is permanent.

## 71. Print the exit code AND gate on it — reading it is not the same as obeying it
**Mistake** (2026-08-11, dedupe script). Ran `npm run build > log; echo "BUILD EXIT: $?"; git add … && git commit && git push`. The build failed on a TypeScript error, `BUILD EXIT: 1` was printed in my own output — and the push went out anyway, because `;` runs the next command unconditionally. Vercel errored on the deploy; prod kept serving the previous build, so nothing broke, but only because the platform refuses broken builds.
This is lesson 62 wearing a different hat. There the exit code was swallowed by a pipe (`build | grep`); here it was displayed and then ignored. Seeing the number is worthless if the next command doesn't depend on it.
**Rule**: the push must be a CONSEQUENCE of the build passing, never a sibling of it — `npm run build && npx vitest run && git push`, one `&&` chain, no `;` between a verification and the action it gates. If a chain is long enough that `&&` is awkward, that's the signal to run the verification as its own command and read the result before deciding, not to loosen the operator.

## 72. In a repo with concurrent sessions, `git add` and `git commit` must be one motion
**Mistake** (2026-08-11, Pixieset triage tool). I staged seven files by name, then ran a handful of verification commands before committing. In that gap another session in the same checkout ran its own `git commit` — which commits *the whole index*, not the files that session staged — and swept all seven of my files into a commit titled "Guest list: accept XLSX, which is what SPS actually exports". It was pushed to origin before I noticed. Nothing was lost; the history is simply wrong, and it can't be fixed because rewriting shared history under a live session is worse than the mislabel.
This is lesson-file guidance from `ship-discipline.md` seen from the other side. The documented hazard is *inheriting* another session's staged work; the symmetric hazard is *donating* yours. A clean index when you start protects you from them, and nothing protects them from you except not leaving files staged.
**Rule**: in any repo that another session may be touching, `git add <paths> && git commit` in a single chained command. Never stage and then go do something else — not a build, not a curl, not a screenshot. If verification is needed, do it BEFORE staging. And check `git log --oneline -1` after committing: "nothing to commit, working tree clean" when you expected a commit means someone else already took your files.

## 72. A token-authenticated route must be exempt from session auth, or it is broken for exactly the person it exists for
**Bug** (guest-list link, 2026-08-11). Built `/api/guest-list/[token]` — 32 bytes of entropy, hashed at rest, rate-limited, live-share required. Then curled it: **307 to /login**. The middleware protects `/api/*` by session, and the recipient is a CLIENT with no Pixeltrunk account. Every security property was right and the link was useless.
**Rule**: when the token IS the authorisation, the path must be on the public list — and adding it there is not a weakening, it's the completion of the design. Say so in the comment, or the next person "tightens" it back. The tell: any route whose audience is definitionally logged-out (email links, webhooks, public galleries, unsubscribe) but which lives under a prefix the middleware guards wholesale.

## 73. Verify the file format before writing the validator
**Mistake** (same feature). I wrote the upload route to accept `.csv`/`.tsv` because "Create Spreadsheet" sounded like CSV. SPS exports **XLSX**. The first real file Mason handed over would have been rejected by my own validator. One `file(1)` call on the actual artefact — which he'd already produced and I could have asked for — would have settled it before a line was written.
**Rule**: when integrating with an existing export, get one real output FIRST and inspect it. Format, encoding and content type are facts to observe, not infer from a button's label. Corollary: carry the observed content type through to the download, or the client's browser gets bytes it can't identify.

## 74. Two settings that travel together in the UI are still two settings
**Bug** (publish email, 2026-08-11). The download PIN was emitted as `downloadPin: includePassword ? pin : null` — it rode on the PASSWORD toggle. A gallery with a PIN and no password never rendered the toggle, so the flag stayed false and the PIN was silently dropped, leaving the client a link that asks for a PIN nobody sent them. It worked in every test because tests had both or neither.
**Rule**: one flag per user-facing decision. Coupling two because they usually appear together produces a bug that only exists in the combination nobody tried, and it fails SILENTLY — no error, just an omission the sender can't see. Same shape as lesson 66 (a default that lives at the read site): the condition and the thing it governs must be about the same fact.

## 75. "Something is stripping it" is a guess; capture the artefact at every hand-off
**Mistake avoided** (publish email blank lines, 2026-08-11). The standing theory was that empty `<p></p>` was being eaten "between the editor's HTML and the email shell's sanitiser". Both halves were wrong: there is no sanitiser anywhere in that path, and nothing was stripped. Captured at all three points with the real editor (`/dev/email-html`), the HTML was byte-identical from `getHTML()` to what the recipient received. The blank line was deleted by **CSS**: an empty `<p>` has no content, so it measures 0px and its margins collapse through it into its siblings. Measured: 15px gap with the blank line, 15px without — worth exactly nothing.
Chasing the sanitiser theory would have meant reading a sanitiser that does not exist, then "fixing" the editor's serializer, which was innocent.
**Rule**: for anything that passes through N transformations, print the value at all N boundaries before forming a theory — a `<pre>` per stage costs minutes and converts a guess into a fact. And when every stage matches, the bug is not in the data, it is in the RENDERING: measure `getBoundingClientRect()` and computed styles rather than reading more code. The tell for this specific class: an element that is visually absent but present in the DOM is almost always zero-height, and zero-height blocks collapse their own margins away.
**Corollary**: the editor was right all along — ProseMirror puts a `<br>` in empty paragraphs, so it rendered the blank line at 21px. A discrepancy between a WYSIWYG editor and its own preview is evidence about the *downstream* surfaces, not the editor.

## 76. A value you deliberately refuse to store cannot be re-read — design every surface around that, including the ones you forget
**Pattern** (guest-list link, 2026-08-11). The download token is returned once by `POST` and kept only as a SHA-256, on purpose: a database leak must not yield a working link to client PII. Three consequences that were each one step from being missed:
1. **The send route cannot mint the link.** It can still *verify* one — hash what the composer presents, constant-time compare to the stored hash. Not being able to produce a secret does not mean you cannot authenticate it; that asymmetry is the whole point of storing a hash.
2. **The rendered email was about to be written to `email_sends.body_html` verbatim** — putting a live link to the PII straight back into the database that was carefully holding only a hash. The token is redacted from the archived copy. Any log, audit row, or analytics event that stores a *rendered artefact* silently re-imports every secret the artefact contains.
3. **The UI must survive its own unmount.** The composer's step toggle unmounts the control, so the token needed hoisting to the parent — and a sheet attached in an earlier session can only be recovered by re-minting, which is why `PATCH` exists at all. A one-shot secret needs a rotate endpoint on day one, not when someone complains.
**Rule**: after choosing to store only a hash, walk every surface that touches the plaintext and ask "where does this end up?" — response body, log line, archived HTML, React state, someone's clipboard. The hash-at-rest guarantee is only as good as the leakiest of them.

## 77. Two documents describing one fact will describe it differently — reconcile the KEY before either side builds
**Near-miss** (SPS↔PT event link, 2026-08-11). `src/lib/sps-integration/import.ts` had written the flat `settings.spsEventId` since SPS import shipped, and `/api/sps/enhancements/[eventId]` read it inline. The guest-list design note in `tasks/todo.md`, written later and independently, specified the nested `settings.sps.eventId`. Two sessions were about to build in parallel — one pulling SPS events, one auto-resolving guest lists — each correctly following the document in front of it. The result would have been events linked under one key and read under the other, and the failure is **silent**: no error, no type complaint (JSONB is `Json`), just a guest list that never auto-resolves for exactly the events that were imported *correctly*, which is the hardest possible case to notice.
Nothing caught it because a JSONB bag accepts any shape and the fact had no home — it was written in one file and read inline in another, so there was no single definition for a second one to contradict.
**Rule**: when a fact is stored in a JSONB settings bag, give it an exported reader and an exported patch-builder the day the second consumer appears — not the day a bug appears. Then a divergent spec fails to compile instead of failing silently. And when work is split across parallel sessions, the shared KEY NAMES are the interface: agree them in a committed contract file first, because a naming disagreement between two correct implementations is invisible to both.
**Corollary — the incumbent wins.** Resolve the conflict toward whatever code already writes to production, not toward the newer or prettier document, then correct the document and say in it that it was corrected. A tolerant reader (accept both shapes) plus a single writer (emit one) is the safe migration; a tolerant writer is how you get both shapes forever.

## 78. When a wrong match ships PII, no heuristic is good enough
**Design call** (same feature). Mason asked how to match event names between SPS and PT given they routinely differ. The instinct is fuzzy matching on name + date. The answer is that name matching is disqualified outright here, and not because it's inaccurate — because of what the payload is. A wrong match doesn't mislabel a gallery; it emails one client the names, addresses and sign-in answers of a different client's guests. A heuristic with a non-zero false-positive rate is not an acceptable authorisation mechanism for PII, however good the rate is.
**Rule**: let the blast radius of a false positive pick the mechanism. Cosmetic consequence → heuristics are fine. Data-disclosure consequence → an explicit id, chosen once by a human, stored as an id. Fuzzy signals then get demoted to what they're actually good for: RANKING the human's picker so the right answer is usually first, never selecting for them. Corollary: the best fix is to delete the matching step entirely — a pulled event arrives already carrying the foreign id, which is why the import path should always persist it even when nothing needs it yet.

## 79. A guard that shares the ghost-row window cannot close it — invert the order instead
**Design call** (SPS pull import, 2026-08-11). The spec said to move bytes "through Pixeltrunk's own presign + `/api/upload/reconcile` path", and the obvious reading is: reuse the upload lane end to end. But presign exists for one reason — a *browser* cannot reach R2 without it — and the row-before-binary window it forces is precisely what produces ghost tiles (lessons #21–23, the eBay incident) and the reason the nightly reconciler exists at all. Reusing that path server-side would have inherited a failure mode *and* the machinery built to clean up after it, for a caller that already holds the buffer in memory.
The import writes bytes to R2 **before** the row exists. There is then no instant at which a row references an object that isn't there, so nothing needs reconciling. The remaining failure — an object with no row — is invisible and cheap, and every path after the upload deletes what it created.
**Rule**: when reusing a pipeline, separate its *invariants* (key layout, no orphan sections, thumbnails, settlement events — keep all of them) from its *compromises* (the presign window, which exists to serve a constraint the new caller doesn't have). "Follow the existing path" is right about the first and can be wrong about the second. And when a spec prescribes a mechanism rather than a property, implement the property and write down why the mechanism didn't come with it.

## 80. Verify the sibling repo's HEAD, not the handoff's description of it
**Near-miss** (same feature). The brief said SPS was "built, deployed and verified as of 2026-08-11" at spsv2 `7b2f005`, and that Mason mints a token at Settings → Pixeltrunk. Both true when written; neither current. `7b2f005` had two commits on top of it: `ab7f839` **hid the minting UI behind `NEXT_PUBLIC_ENABLE_PIXELTRUNK`, default off**, because it had shipped ungated and handed out a credential with nowhere to paste it. So the very first instruction in the brief — go mint a token — pointed at a card that no longer renders. This repo's own HEAD had also moved (`cb3fceb` → `cccc0c2`) mid-session, and one of those commits *reversed the token-storage decision* the brief stated (env var → per-user DB row).
**Rule**: a handoff prompt is a dated claim, like any sibling session's note. Before building against a described API: `git log --oneline -5` the other repo, read anything on top of the named commit, and open the route you're calling. Cheap, and it is the difference between building against the contract and building against a screenshot of it. Corollary: re-read the spec file from disk at the moment you start, not from the summary you were handed — `git log` on the doc itself will tell you if someone changed the decision an hour ago.

## 81. A DDL migration needs `lock_timeout`, or a millisecond change becomes an outage
**Practice** (migration 046, applied to production 23 minutes after a 679-photo client upload finished). The migration was additive and metadata-only — three nullable columns and two partial indexes over zero matching rows, genuinely sub-second. The risk is not the work, it is the *wait*: `ALTER TABLE` needs an ACCESS EXCLUSIVE lock, and a queued ACCESS EXCLUSIVE blocks every read that arrives behind it. One long-running query on `images` turns a millisecond migration into a stalled gallery for as long as that query runs.
`scripts/db-sql.ts` now prepends `set lock_timeout = '5s'; set statement_timeout = '120s';` to every migration it applies, so the failure mode is "the migration fails, retry later" rather than "the app hangs". It also prints the statement plan and requires `--apply`.
**Rule**: never apply DDL to a live database without a lock timeout. And when the pre-flight activity check comes back non-zero, distinguish *upload in progress* (0 pending rows, burst ended, safe) from *event being shot right now* — the gate is there to protect a live shoot, and reading it as "never touch prod after anyone uploads" is as wrong as ignoring it.

## 82. A preview must BE the thing it previews — reusing the grid, not imitating it
**Correction from Mason** (Highlights review, 2026-08-11). I built the review as a bespoke contact sheet: fixed 2:3 tiles, `object-cover`, its own caption row. Mason: *"Why do we need to re-crop tiles at all? If we just show the top 20/40 in the regular mosaic as proof that seems like magic."* He was right on three counts at once.
- **Aesthetically**: the section's own masonry already looks like the finished deliverable, so the proposal reads as the result rather than as a tool.
- **Correctness**: `ImageGrid` sizes every tile to `aspectRatio: width / height`, so in masonry mode it does not crop at all, and where it does (uniform mode, unknown dimensions) it honours `focal_x/y`. My review grid *introduced* a crop the app never imposes AND ignored the focal point — cutting faces in the one surface whose whole job is judging photographs.
- **Architecturally**: it was lesson 70 again. A second grid beside the real one starts drifting the day it is written.
The fix was ~10 lines on the shared component — an optional `tileOverlay?: (image) => ReactNode` render prop — instead of 250 lines of fork.
**Rule**: when building a preview, review, or "what the client will see" surface, render it through the **same component the real surface uses**, and add an extension point if it needs one. If you find yourself choosing a tile aspect ratio, stop: the real grid already made that decision, and yours will disagree with it. Corollary: the overlay must be a *sibling* of the tile button, never a child — a nested `<button>` is invalid HTML and hydration-errors; wrap in a `group relative` div, make the overlay layer `pointer-events-none`, and let each control opt back in.

## 83. "Nothing renders" in dev is `.next`, not your code — check before you diagnose
**Wasted cycle** (same session). Review tiles rendered at `opacity: 0` forever. I diagnosed a real-sounding React bug (image completes before `onLoad` attaches, so the fade-in never fires) and *fixed* it in the shared `ImageGrid`. The fix was unnecessary: the actual cause was a corrupted `.next` — chunk requests 404'ing and being served as `text/plain`, so React never hydrated at all. No hydration → no `onLoad` handler → permanent `opacity-0`. `find .next -name "* [0-9]*"` showed the tell: `BUILD_ID 2`, `routes-manifest 2.json`, `chunks 2` — iCloud conflict copies, the documented trap in CLAUDE.md.
The giveaway I should have used first: **dispatching a synthetic `load` event changed nothing.** If a React handler doesn't respond to a synthetic event, the component isn't hydrated, and no amount of component-level reasoning applies.
**Rule**: before diagnosing any "the UI doesn't react" bug in dev, prove hydration is alive (click something and watch state change, or dispatch an event a handler should catch). If it isn't, the answer is the build, not the code — move `.next` aside and restart. And when a diagnosis turns out wrong, *remove the speculative fix* rather than leaving it in a shared component because it seems harmless; unearned code in a shared component is how the next person inherits a mystery.

## 84. When a repro contradicts the diagnosis, suspect the repro first
**Near-miss** (date-picker click-through, 2026-08-11). Justin could not click a date on `/events/new`; the calendar looked transparent and clicks hit the "Import" link behind it. I diagnosed it correctly on the first read — `.reveal` uses `animation-fill-mode: both`, the retained transform creates a permanent stacking context, two `.reveal` siblings paint in DOM order, the popover's `z-50` is trapped. Then I built a minimal repro, it did **not** reproduce, and I concluded my diagnosis was wrong, said so, and **reverted a correct fix**.
The repro was broken three ways and each one silently produced a passing result: `.next` was corrupted by iCloud (`static/css 2`), so the page loaded with **zero stylesheets** and no animation at all; animations are throttled in the headless pane, so they sat at the FROM frame; and my first hit-test probed the popup's centre, which was **outside** the overlap region, so it "passed" regardless. Co-driving the real page settled it in two probes: hit-test at the true overlap returned `A.text-accent` before and `BUTTON.h-9` after.
**Rule**: a repro that does not reproduce proves **nothing** — it is an untested instrument, not evidence. Before trusting a negative result, prove the repro can produce the FAILURE (assert the bad state first, then fix it and watch the assertion flip). Specifically: confirm the styles/scripts you depend on actually loaded (`document.styleSheets.length`), confirm animations reached their end state (`getAnimations()` playState, or `.finish()`), and confirm the two elements you are testing **geometrically overlap** — then probe inside the intersection, never the centre of one of them. Corollary: when a hypothesis explains every reported symptom precisely and a local test disagrees, the cheapest next move is the real environment, not a bigger local test.

## 85. A denominator that moves is worse than no denominator
**Reported by Justin** (Island HQ upload, 2026-08-11): *"These numbers are not accurate and keep changing."* He watched an upload total go 1,106 → 1,090 while it ran. Both subtractions were individually correct — the server discovered duplicates chunk by chunk, and a failure was excluded too — but the total was defined as "files we still intend to upload" rather than "files you handed over", so it retreated as reality arrived. It had been written that way on purpose: excluding duplicates and failures let the progress ring close cleanly at 100%.
That trade is backwards. A ring that closes is cosmetic; a total you can reconcile against the folder you dragged in is the entire function of the display. **The denominator is what the user handed over, and it never moves.** Every file reaches exactly one terminal state, the ring closes because the work finished, and every subtraction is NAMED on screen ("16 already in this section", "1 failed") rather than silently deducted. Three separate components had each drifted into the same shortcut.
**Rule**: when a count is displayed, write down what it is a count OF, in the user's terms, before writing the filter. If the answer contains "we", "still", or "intend", it is machinery, not a fact about their work.

## 86. The whole day's bugs were one habit: surfaces reporting machinery as fact
**Pattern** (2026-08-11, eleven reports from Justin plus four found while fixing them). Not one was a crash. Every single one was a working system that looked broken, because a surface showed a number produced by internal plumbing and let it read as a statement about the user's photos:
- "85 photos still uploading" was the PRESIGN-AHEAD WINDOW — it counts *down* while hundreds of files have not started.
- "Confirmed 0" on a flawless 105-photo import conflated *reported to SPS* with *SPS had a held copy to release* (0 is correct for passthrough).
- The section sidebar rendered a mid-write transaction as final: `M–T 0 images`, `V–Z` missing, `Unsorted` still showing 1,142 after it had been consumed. The server had it exactly right.
- The stacks toggle disagreed between two people in one gallery because its default came from `detectStackable(images)` — the FILTERED view — so it changed with whichever section you had open.
- The import screen said "Import 500 photos" for a 9,107-photo event, because it counted manifest pages loaded rather than the import's scope.
**Rule**: before displaying a number, ask *what question does the user think this answers?* Then check the expression answers that question and not an adjacent one about implementation. A count of in-flight rows, loaded pages, or filtered views is a fact about the program, and the user is never asking about the program. Corollary: derive from the most authoritative cheap source — the client knows what was dropped, the rows know what landed, and neither is the queue depth.

## 87. Skipping is not the safe default when the user is pointing somewhere new
**Data loss, caught by a test upload** (2026-08-11). The duplicate guard matched `(event, filename, size)` and skipped — added after HDC came back 34% duplicates, and correct for that. But Justin put 78 photos in Highlights and the same files inside 1,143 bound for Unsorted, and the second batch vanished with no message: the guard was EVENT-scoped while the thing he was aiming at was a SECTION. Verified after the fact: 1,142 rows, no Highlights copies.
`section_images` is a link table — one image can live in many sections — so "already in this event but not in the section you are pointing at" is a request to LINK, not a duplicate. Skipping silently discarded a deliberate act.
**Rule**: a de-duplication guard must be scoped to the same unit the user is acting on. When they differ, the guard answers a question nobody asked. And check the inverse operation for symmetry while you are there: section-scoped DELETE already had this right (`partitionSectionDelete` — unlink when a copy exists elsewhere, hard-delete the last one), which is what made the upload side's event-scoping visible as a bug rather than a policy.
**Corollary that nearly bit**: the fix marked linked files with the existing `duplicate` status, which feeds the replace-or-skip panel — where "Replace" DELETES the original to re-upload an identical copy. A new terminal state was needed, not a reused one. When adding an outcome, check every consumer of the status you are tempted to borrow.

## 88. Throttles have downstream consumers that nobody told
**Design gap** (same day). Presign is deliberately throttled to a 60-task high-water mark — the fix for HDC, where 3,839 rows were minted in three minutes for a queue draining at 40/min and a dead tab took 404 photos with it. Correct, tested, documented. But the "Sort into sections" preview plans from DATABASE ROWS, and rows now appear at upload pace: Justin's 1,142 files took FIFTY MINUTES to fully register. So the modal's promise — "every file is already counted below" — was false for the entire useful window, and its author had no reason to suspect it.
The fix needed neither waiting nor loosening the throttle: `planAutoSections` is pure over filenames, and the browser has held every name since the drop.
**Rule**: when you add backpressure, list what reads the thing you are slowing down. A throttle changes the *timing contract* of everything downstream, and the downstream code usually states its assumption in a comment that was true when written.

## 89. A filter that reassigns one list orphans every snapshot taken of it

`UploadManager` held two views of the same 50-file chunk: `chunkEntries` (the
rows) and `const chunk = chunkEntries.map(e => e.file)` (the bytes). When
presign dedupe started REASSIGNING `chunkEntries` to a filtered copy, the
snapshot kept the unfiltered order. The zip at the bottom then paired row N with
file N-1. **805 of 1,142 photos in a live client gallery were filed under the
wrong person's name**, with no error, a correct count, and a ring that closed at
100%.

- **Never take a snapshot of a list you are going to filter.** Read the field off
  the element you are already holding (`entry.file`), not off a parallel array
  indexed the same way. Two arrays that must stay in lockstep are one bug away
  from not being.
- **`let` on a list is a warning sign.** The reassignments were four lines below
  the snapshot and looked completely local. Grep for other readers of the name
  before making a `const` list mutable.
- **Cross the boundary with an identity, not a position.** The presign response
  already carried `originalFilename` for every slot and nothing checked it. The
  fix asserts name-matches-entry and fails the file loudly. A protocol that
  ships an identifier and then indexes by position is not using its own protocol.

**The detector generalises: find a field written on one side of the boundary and
re-read it from the other.** `images.file_size` is written at presign from the
correct File, before any bytes move; the R2 object has its own true
Content-Length. Comparing them shares no assumption with the buggy code, so it
could not agree with the bug — 805 mismatches, each holding the size of the
photo immediately before it. Inspecting thumbnails would have shown plausible
headshots forever.

**A human confirming an AI suggestion can launder corruption into the one field
that was still correct.** The People view asked "Is this William Pashby?" about
a file named `Zaid Haq_458`. The picture genuinely was William Pashby, so
confirming was right on the evidence — but the picture was the corruption and
the name was the only sound part. 64 `fix-label` overrides renamed correctly
named rows to match wrong pictures, and they SURVIVED the byte repair because
they live in `parsed_name`, which the repair had no reason to touch. **After
repairing data, list every human decision that was made while the data was
wrong, and check whether it is still true.** Derived data (thumbs, embeddings,
faces) is obvious; a human's confirmation looks like intent, not derivation.

**Repair order matters, and the guard fights you.** The 71 files at the tails of
each chunk were never uploaded at all — the loop ran only as far as the shorter
slot list. Their rows record the CORRECT filename and CORRECT `file_size`, so
re-dropping those files hits the (name, size) duplicate guard and is silently
skipped. The rows must be deleted before the re-upload, or nothing happens and
it looks like it worked.

### Addendum — repairing from a sister product

Island's 72 unrecoverable frames were pulled from the SPS gallery rather than
re-exported by the photographer. Two things that matter for the next time:

- **Isolate the question you are actually asking.** Comparing SPS's bytes to the
  archive's "proved" SPS was lossy — but the photographer had adjusted crops and
  re-exported between the two uploads, so that diff measured HIM, not SPS. The
  test that isolates SPS is entirely internal to SPS: `images.file_size`
  (recorded at upload) vs the Content-Length of `original_url` (what it serves).
  8 of 8 served ~73% of recorded. Same shape as the guard rule — a comparison
  whose two sides share a confounder is one measurement, not two.
- **"Lossy" is a product decision, not an engineering one.** SPS's copies are a
  lighter rendition than the photographer's export. Mason's call: at 4800px on a
  headshot nobody can see it, and it beats bothering Justin. Provenance is
  stamped on the rows (`sps_image_id` / `sps_quality` / `sps_pulled_at`) so the
  difference is recorded rather than argued about later.

## 90. A count is not content, and must not be able to take the page down with it

**Symptom.** "Something went wrong. We couldn't load your events" on the archive
dashboard, constantly, cured by two or three hard refreshes. Reported
2026-08-12. Production logs named it in one line:

    GET /api/events 500 — canceling statement due to statement timeout

**Cause.** The list query was `events.select("*, images!images_event_id_fkey(count)")`.
PostgREST turns an embedded `(count)` into a correlated subquery per parent row.
`images` is written to constantly (uploads, AI indexing, SPS pulls), so its
visibility map is never current and the index-only scan degrades to a heap fetch
per row: **23,136 heap fetches for 26 events over 30,111 photos**. Warm it ran
in 16ms — which is exactly why it looked innocent. Re-measured on a busy morning
it took **2,641ms**, and under real write load it crossed the **8s
statement_timeout**, which PostgREST inherits from the `authenticator` role.
(`service_role` has no `rolconfig`, so using the service key buys no exemption —
worth knowing before assuming a server-side query is unbounded.)

**Three separate faults, only one of them the slow query:**

1. **The count and the content were the same query.** One aggregate nobody would
   miss took down 26 galleries, their covers, their statuses and their links.
   A count is an ENHANCEMENT of a row you already hold. It now runs under
   `Promise.allSettled` with the other enrichment legs, so a failure costs its
   own feature and nothing else.
2. **The failure was invisible.** The route had no try/catch and never called
   `reportSystemError` — no `system_errors` row, no admin email. It had been
   failing repeatedly and the only detector in the system was Mason noticing.
   The rule ("API catch blocks call reportSystemError") was already in
   CLAUDE.md; the file that most needed it was the one that skipped it.
3. **The same rows were being counted twice per request.** `event_readiness`
   already aggregated them in ONE grouped pass, in 166ms, for the status badges.
   The expensive path existed alongside a cheap one that was already running.

**The rules worth keeping.**

- **A count over a hot table belongs in a grouped aggregate you already run,
  never in a per-row embed.** 166ms vs 2,641ms for the identical numbers.
- **Two counts with different definitions get two names.** `total` is settled
  photos (the readiness denominator); `all_rows` is every row, which is what the
  card's "N images" has always meant. Swapping one for the other would have
  shrunk every number on the dashboard silently — the same "basis mismatch with
  matching units" that made the FosterWealth email wrong for months. Proved
  equivalence across all 26 galleries before shipping, 0 mismatches.
- **A number you could not compute renders as NOTHING, not as 0.** "0 images"
  under a full gallery is a number the app invented, and it is indistinguishable
  from an empty event. Same family as lesson 86.
- **`EXPLAIN (ANALYZE, BUFFERS)` earns its keep on intermittent failures.** Heap
  Fetches was the whole diagnosis and is invisible in timing alone — a query
  that is fast when you test it and slow in production is usually one whose cost
  depends on table churn, not on row count.

**Also found, and worth its own note:** `event_readiness` had been running in
production since the readiness work shipped but existed in NO migration file
anywhere in the repo — applied by hand and never checked in. The repo could not
have rebuilt the database. Migration 047 is both the fix and that function's
first definition under version control. Worth an audit of what else was applied
by hand: `list_migrations` against the live project vs `supabase/migrations/`.

## 73 — Re-read the user's actual words before building the general version (2026-08-13)

Mason said: *"add the year for annual **events** (eBay intern day, NASAI) and
for **company shots** like PG&E I usually include the month and year (eg
`// Jul 2026`) since we may do multiple shoots throughout the year."*

I read the trailing clause as the rule and built recurrence detection — a helper
that walked three calendars, 4,975 entries, and counted 3,239 client mentions to
decide whether a client was "recurring". It was wrong in both directions on real
data: Appfolio (two shoots a month apart) read as a one-off because recurrence
was keyed on the gallery name rather than the client, and Clario got the wrong
form because being shot once has nothing to do with being a shoot.

The actual axis was in the sentence's nouns — **events** vs **shots** — and the
gallery name answers it directly. `isCompanyShoot()` is nine lines and needs no
corpus at all.

**The rule:** when a stated preference has a *because* clause, the clause
explains the rule, it is not the rule. Build against the nouns the user chose,
and if the implementation needs a corpus walk to answer a question the user
answered in one sentence, that is a signal the question was misread.

**Corollary, and the reason this was caught:** run every heuristic over the real
corpus before shipping it. The unit tests were green on the recurrence version —
they encoded my misreading faithfully. The live run over 27 galleries surfaced
four further defects nothing else would have found: sittings dated (the calendar
keys on "Chris Barnet", the gallery is "Chris Barnet's Headshots"), internal
buckets dated, `Lombardo` "corrected" to `Lombardo's` producing `Lombardo's's`,
and `eBay HEADSHOTS` not registering as shouted — 10 uppercase of 13 letters is
77%, under the 80% threshold, entirely because of eBay's mandated lowercase e.
A brand's own casing is not evidence about the author's intent; exclude those
tokens from the measurement, not just from the fix.

## 74 — An enhancement must never share a write with the thing it enhances (2026-08-13)

Ingesting Perkin Elmer Accelerate 2018: **947 imported, 69 failed**, and every
failure line read `[object Object]`.

**Cause:** exifr returns GPS as a degrees/minutes/seconds TUPLE —
`[33, 38.1798, 0]` — and `gps_lat` is `double precision`. Postgres rejected the
update: `22P02 invalid input syntax for type double precision`.

**Why it cost so much more than a missing coordinate:** the GPS fields rode in
the SAME update as `processing_status` and `thumbnail_generated`. So one
unconvertible decoration failed the whole write and left the row at `pending`
with no thumbnail — bytes safely in R2, nothing pointing at them. A ghost tile,
the same shape as lessons #21–23, arriving by a completely new route. And while
those rows were fresh they also blocked the event's entire AI pipeline.

**The rules:**

1. **Split display-critical fields from enrichment, into separate writes.** The
   photo is the product; camera metadata is a decoration on it. Same rule the
   dashboard already follows with `Promise.allSettled` on its enrichment legs —
   "an enhancement must never be able to fail the page it decorates" — and it
   applies to writes, not just reads. Fixed in all three lanes that had the
   pattern (Pixieset ingest, `/api/upload/complete`, SPS pull).

2. **Never let an error reach a log through `String()`.** A Supabase/PostgREST
   error is a plain object, not an `Error`, so `err instanceof Error ? … :
   String(err)` renders it `[object Object]`. Sixty-nine identical lines carrying
   no information, in front of a one-line cause. Write a formatter that reads
   `code`/`message`/`details`/`hint`, and fall back to `JSON.stringify`.

3. **A unit conversion needs its SIGN source in the same breath.** The fix
   required `GPSLatitudeRef`/`GPSLongitudeRef`, which were not even in the exifr
   pick list. Without the ref, 112° W becomes +112 — an Arizona shoot in China.
   A confidently wrong value is worse than a null; out-of-range returns null.

4. **Measure the blast radius before fixing.** 0 of 31,120 images archive-wide
   had `gps_lat` set, so this write had never once succeeded — invisible for
   months because professional bodies do not geotag without an accessory. That
   measurement is also what proved only 69 rows were stranded and no other event
   was touched.

**Two smaller traps in the same session, both worth remembering:**

- **`select()` silently truncates at 1,000 rows.** My first reconciliation
  reported "1000 / 1000 linked — all visible" against an event of 1,016, and the
  status breakdown summed to 1,000 rather than 1,016. Use
  `select("*", { count: "exact", head: true })` for counts; a row fetch is not a
  census.
- **A script that calls `main()` at module load cannot be imported.** Exporting
  `publishGallery` so the repair path could reuse it ran the whole ingest CLI on
  import, which printed usage and exited the caller. Guard with
  `import.meta.url === pathToFileURL(process.argv[1]).href`.

## 75 — The driver's fidelity flag records what it ASKED for, not what it GOT (2026-08-14)

`BoxWorks 2014 Headshots Day 3` was reported by the download driver as
`fidelity: "fresh-high-res"`. The archive it produced was a **Web Size
rendition** — every sampled frame uniformly 1920px wide.

The collection's setting was correct (`high_res_download_size: 1`, Original,
verified live and identical to its two sibling collections that both passed).
The driver did POST `Download[download_size]=1`. Pixieset served a cached
archive anyway — one a CLIENT had generated at Web Size before the setting was
fixed.

**So the flag is a record of intent, and intent is not evidence.** The only
thing that knows what actually arrived is `sampleDimensions()` measuring pixels
in the delivered ZIP. That guard rejected it and quarantined it; without the
guard, an at-risk 2014 collection where Pixieset is the ONLY copy would have
been archived permanently as half-resolution derivatives.

**The general rule: when a remote system can serve you something cached, a
request parameter is a hope, not a contract. Measure the artefact.**

Corollary on how to read a MIXED sample: a rendition is UNIFORM. Two sibling
collections shot the same week sampled at median 1844px and 2880px and both
PASSED, because their widths varied (1844 / 2880 / 3840) — cropped headshot
deliverables are legitimately small. Day 3 failed not because it was small but
because it was *uniform*. Never judge fidelity on the median alone; judge it on
the spread.

## 76 — I ran the build and the push in one command, so the push won (2026-08-14)

`npm run build > log; git push` — the build failed, and the push had already
happened by the time the failure printed. `main` auto-deploys, so a broken build
went out. Vercel kept the last good deployment serving, which is the only reason
production was fine; that was luck, not diligence.

This is written in ship-discipline.md in almost these words — *"a guard chained
to the thing it guards is not a guard"* — recorded after the same mistake with
`git log … && git push`. Knowing the rule did not help. **Read the result, then
decide, then act, in separate invocations.** For a build gate specifically: run
it, read the exit code in the tool result, and only then issue the push as its
own call.

## 77 — "Not found" from a case-sensitive probe is not "not rendering" (2026-08-15)

Three checks in a row said the new confirm strip was absent from the page, and I
was about to go debug JSX placement and deployment. It had been rendering the
whole time. The label is `uppercase` in CSS, so `innerText` returns
"FROM THE CALENDAR" and my `includes("From the calendar")` never matched.

**A DOM probe searching for user-visible text must be case-insensitive**, because
CSS decides the case that `innerText` reports. More generally: before concluding
a feature is broken, prove the PROBE works — search for a string you are certain
is on the page. The earlier version of this lesson is "an empty poll result is a
BROKEN probe, not a pending answer" (workflow.md); this is the same failure with
a different disguise.

## 78 — Ask what a control MEANS before deciding what a click does (2026-08-15)

A guessed role rendered dashed and was stored as "on". So clicking it removed
it — while the row flipping to confirmed turned a sibling chip solid in the same
frame. Mason read that as "clicking lead selected photographer", which is exactly
what it looked like.

The bug was not the handler; it was that one visual state was carrying two
meanings. Dashed said *provisional* to the reader and *selected* to the code.

**When a control has a third state, it needs a third behaviour.** Enumerate what
each state MEANS to the person looking at it, then write the transition for each:

    outline  not chosen        → choose it
    dashed   proposed, not yet → ACCEPT it
    solid    chosen            → remove it

And a corollary about provenance: `roles_source` marked a whole ROW as inferred,
so confirming one thing confirmed everything on it. **Provenance has to live at
the same grain as the decision.** Per-row provenance on a per-item decision
silently launders guesses into facts — here, rehire-grade claims about named
people that nobody made.

## 79 — A comment describing a bug is not a guard against it (2026-08-15)

`normaliseClient` carried an excellent comment: a set-up entry names its gig
("Set Up for Axos Bank Headshots"), so leaving that prefix in makes it normalise
to a different client and the two refuse to group — "the exact failure this
grouping exists to prevent". The regex under it was anchored `^`.

Mason writes it both ways. "Appfolio Set Up" is trailing, so the Appfolio job
came back as two gigs a day apart. Nothing failed: the backfill counted them
separately, the create screen offered both, and the copy the payer domain lived
on was the one you would not pick. **15 spurious gigs in a 9-month window,
invisible for a year**, in a function whose comment described the problem
precisely.

The tell is that the comment generalised ("a set-up entry names its gig") while
the code special-cased (one word order). **When a comment states a rule, check
the code implements the RULE and not one instance of it** — and grep for the
other orderings before believing it does.

Found by running the live calendar, not by reading. The 72 unit tests all passed
both before and after, because they encoded the same one word order.

## 80 — Grouping decides the range; it must not also decide the label (2026-08-15)

`groupIntoGigs` merges a set-up day with its shoot day — correct, that is its
job. It also returns the group's `client` and `start` from whichever entry
opened the group, which is the set-up. Every consumer that had only wanted a
DATE RANGE was fine. The first consumer that wanted a NAME got "Appfolio Set Up"
into a gallery title and the load-in date into the gallery's date, in
production, on the first real click.

**A grouping function's identity fields are about the group's extent, not about
what to show a human.** When something copies a value out of a group and into a
user-facing record, derive it from the member that IS the thing — here the first
entry classified `kind === "gig"` — and keep the aggregate for the aggregate
question. `start`/`end` still show "Jul 13 – Jul 14"; only `client` and the new
`shootDate` changed.

Same shape as lesson 78's provenance point: the grain of the answer has to match
the grain of the question.

## 81 — A typeahead and a matcher are different questions (2026-08-15)

Sharing the backfill's `nameScore` with the create screen's autocomplete was the
obvious move and the wrong one. Token overlap cannot match "perk" to "Perkin
Elmer" — a half-typed word is not a token — so the autocomplete returned nothing
until a whole word was typed.

The fix is not to loosen the shared function. **Loosening it would have changed
1,371 unattended matches to catch one interactive one.** A prefix rule is safe
where a human reads the list and picks (an extra candidate costs a glance) and
unsafe where nothing is watching ("Pure Storage" vs "Purely Social" attaches the
wrong crew to a gallery nobody re-checks).

So: one module, two entry points, sharing the signal set —
`scoreNameAgainstClient` for the backfill, `scoreTypeahead` for the box. **"Share
the code" and "share the thresholds" are separate decisions**, and conflating
them is how a strict path gets quietly relaxed by a lenient caller.

## 82 — If a metric is EVIDENCE, it has to know who is looking (2026-08-15)

Mason asked for a "View" link to the real public gallery, because the app could
show you a mirror of your gallery and never the thing itself. One line of href.

Except `share_views` is not a vanity counter — `src/lib/events/status.ts` reads
a view as **delivery evidence**: a gallery counts as *opened* because somebody
looked at it, not because an email was sent (6 of 15 live galleries were opened
with no email ever leaving Pixeltrunk). So the photographer clicking their own
link would have marked an unopened gallery as seen by the client, and nothing
afterwards could tell the two apart.

**Before adding a path to something instrumented, ask what the instrument is
used to DECIDE.** A counter that only feeds a dashboard tolerates a stray hit; a
counter that answers "did the client get this?" does not.

The fix is that the public route now recognises its owner (`getOptionalUserId`)
and skips both the counter and the log. Note it needed a NEW helper:
`getAuthUser()` returns a 401 for an anonymous caller, which is correct for an
owner-only route and fatal for a guest gallery. **"Who is asking?" and "is the
caller allowed?" are different questions and need different functions.**

Verified by fetching the live gallery as the owner and re-reading the count: 0
before, 0 after, `last_viewed_at` still null.

## 83 — Verify the premise before HIDING a control (2026-08-15)

Mason: "all regulars can lead and travel, so we only need that chip for
non-regulars", and "all regulars are photographers so they really don't need to
have the role pill either."

Both are excellent simplifications and both are assertions about data. Hiding a
control on a false premise does not fail loudly — it silently mislabels every
person the premise is wrong about, and the UI no longer offers the means to
notice. So it was checked first (`scripts/triage/regular-kinds.ts`): 15
regulars, ALL `kind: photographer`; 46 non-regulars, all stylists. True, so the
controls went.

**Adding a control on a wrong assumption is visible clutter; removing one is an
invisible cap on what can ever be recorded.** The asymmetry is the whole point:
verify before you subtract, and put the resulting implication in ONE function
(`canLead()` / `willTravel()`) so the day the premise changes has a single site.

Corollary that bit in the same feature: **absence is not a value.** 35 of 61
active crew have `travels` unset. A radius search reading that as "will not
travel" would silently drop half the roster — so the resolver treats regular as
implying travel, and everything else unset stays *unknown*, shown rather than
filtered.

## 84 — `position: sticky` does nothing when its container is its own height (2026-08-15)

The Intel crew list was `max-h-[70vh] overflow-y-auto` in normal flow, so a tall
detail panel scrolled it off the top and left dead space. Adding `sticky top-6`
looked correct, computed as `position: sticky`, and still did not stick.

A sticky element only travels **within its containing block**. The grid parent
sized itself to its tallest child, and when the selected person had a short
panel the list WAS the tallest child — so the container was exactly 693px, the
element was 693px, and there was zero distance to travel. Picking a person with
12 gigs made the grid 1212px and it pinned at exactly `top: 24px`.

**A sticky element that does not stick is almost never the sticky rule; it is the
container** — a parent with `overflow: hidden`, or one with no spare height.
Diagnose by measuring the PARENT's height against the child's, not by re-reading
the class list. And test the case with a tall sibling, because the short case
looks broken and is actually correct.

## 85 — an ownership check missing on a NON-database resource does not trip the database habit (2026-08-15)

Mason: "make sure that none of the crew/location stuff we did will affect other
accounts." The check found a real leak, live for half a day and widened that
morning: `/api/events/suggest-gig` verified that a caller was signed in and
never WHICH caller. The Google Calendar behind it is one service account
reading a hardcoded set of Two Dudes Photo calendars, so any Pixeltrunk account
typing 2+ characters into the event-name box received Two Dudes' gig titles,
venue addresses, client domains and — via `unresolvedCrew` — attendee email
addresses. A third alpha account existed and belonged to a person ON the
roster.

This repo has shipped exactly this hole twice before (lessons #2, #14) and grew
a reflex for it: every table read behind `getAuthUser()` gets an `.eq("user_id",
…)`. The reflex did not fire here because **the calendar is not a table**. The
habit was keyed to the query builder, not to the question "whose data is this?"
— so a studio-owned credential read through `fetch` sailed past a review that
would have caught the same omission in a Supabase call instantly.

**When a route serves data from ANY shared resource — an env-var credential, a
third-party API, a file — ask the ownership question explicitly, because no
query-shaped habit will ask it for you.** The tell: a credential in an env var
is inherently ONE account's data unless something maps callers to credentials.
`sps_connections` (per-user rows) is the safe shape; `GOOGLE_CALENDAR_KEY`
(one env var) is the shape that leaks.

Three more from the same fix:

- **Measure who owns the data BEFORE choosing the gate.** The obvious gate was
  `is_admin`; measuring showed every crew/venue/org/event row belongs to info@
  (the shared team login) while `is_admin` belongs only to mason@. Admin-gating
  would have shown Intel to the account with no data and denied the account
  with all of it — a fail-closed bug that looks exactly like the fix working.
- **Ship the gate as a DROP-IN for the function every handler already calls**
  (`getIntelUser()` returns `getAuthUser()`'s exact shape). Fourteen handlers
  became a one-word edit each, and a future handler that copies its neighbour
  inherits the gate instead of a fourteen-place checklist.
- **A feature gate and an ownership filter are different protections; keep
  both.** The gate hides the feature from accounts it does not belong to; the
  `.eq("user_id")` filters are what make the data safe if the gate is ever
  mis-set. Removing either because the other exists recreates the bug.

Also from the same session's probes: **a result of exactly 1,000 rows is
PostgREST's default cap wearing the costume of a real number.** The crew-face
probe printed "1000 person clusters"; the true count was 5,299. A suspiciously
round total is a truncated query until proven otherwise — page with `.range()`
before believing any count that lands on the limit.

## 86 — a best-effort catch with no report is a lie with good intentions (2026-08-15)

The first LIVE confirmation of a crew face — tagging the "Mason Foster" cluster
to the roster — wrote the `crew_persons` link, toasted "Tagged as Mason Foster
— their face joins the references", and snapshotted nothing. The Intel panel
said "No photos of Mason yet" thirty seconds after the toast said otherwise.

Two causes, stacked:

1. **PostgREST refuses an AMBIGUOUS embed outright, and only where the schema
   makes it ambiguous.** `faces → images → events` failed with "more than one
   relationship was found for 'images' and 'events'" because those tables are
   related twice — `images.event_id` up, `events.cover_image_id` back. The
   identical unhinted embed works on any pair with a single relationship, which
   is why every other nested embed in the codebase was fine and nothing in
   typecheck, build or unit tests could catch this one. The fix is a hint:
   `events!images_event_id_fkey!inner(...)`. **Any embed through `images` ↔
   `events` needs the hint, in either direction.**

2. **The failure was invisible by my own design.** The enrichment was wrapped
   in `.catch(() => {})` — "best-effort, must not undo the link". Non-fatal was
   the right call; SILENT was not. The failure now reports to `system_errors`
   like every other caught error in this app. The rule: **best-effort means the
   OUTCOME is optional, never the EVIDENCE.** If a step is allowed to fail,
   its failure must still land somewhere a human can find, or the first real
   failure costs a live debugging session — which is exactly what it cost.

The meta-lesson is older than both: this surfaced only because the feature was
exercised against production with real data before being called done. The
probe that found it (`scripts/triage/crew-face-probe.ts`) reproduced the exact
query from the code, per the standing rule: when a guard or write misbehaves,
reproduce its exact expression before believing or dismissing it.

## 87 — I read the convenient surface instead of the durable record, four times in one hour (2026-08-15)

Restarting the Pixieset migration produced four confident wrong readings in
about sixty minutes. No data was lost, but three of the four pointed at a
disaster that was not happening, and one of them nearly caused a real delete.
They are one lesson, not four, because the shape is identical every time: **I
checked the thing that was easy to look at instead of the thing that actually
records the truth.**

1. **A stale doc line about staging.** `SESSION-HANDOFF.md` said staging was on
   the external SSD. `.env.local` said the internal disk. I repeated the doc,
   reported it to Mason as fact, then "fixed" the config to match my own wrong
   statement — undoing a deliberate reversal made the day before with
   measurements attached (77 photos/min → **2** on the drive that shares a
   spindle with Time Machine). Reverting cost two 17 GB round trips.
   **The config is the record; the doc is a claim about the config.**

2. **A probe watching a directory that gets emptied every 20 seconds.** I waited
   10 minutes for a ZIP to appear in `~/Downloads` and reported the pipeline
   stalled. The watcher had already swept the file to staging — its whole job.
   Chrome's own download history and `queue.json` both held the answer the
   entire time. **Never poll a buffer; poll the ledger.**

3. **An exit code reporting the wrong command.** `rsync … | tail` followed by
   `df` returned **0** because `df` succeeded, while the rsync had failed on an
   unsupported `--info=stats2` and moved nothing. The tool result said "exit
   code 0" and I nearly believed the move happened. Same shape as the older
   `check && echo ok` rule: **a status chained behind another command reports
   that other command.** Put the operation in its own invocation and read its
   own result — and for a move, assert byte totals on both sides.

4. **The nearly-expensive one: comparing against the wrong column.** Before
   deleting the only staged copy of a 2014 collection, I compared ZIP entries
   against `images.filename` and got **1,185 of 1,185 missing** — which reads
   exactly like "the ingest silently failed, do not delete." `filename` is the
   R2 storage key (a UUID); the camera name lives in `original_filename`. The
   corrected check returned 1,185 of 1,185 *present*. **A false alarm and a real
   one are indistinguishable until you look at a row.** I only caught it by
   printing eight actual records, which took one command.

The rule, and it is cheap: **before believing any alarming or reassuring
reading, name the durable record for that fact and check it there.** For this
repo that is almost always `queue.json`, the process's own log line, or the
database rows — not a doc, not a directory listing, not an exit code, and not a
column I assumed the meaning of.

Two corollaries worth keeping separate:

- **A count-based guard is not a presence guard.** `verifyLanded()` gates on
  `total >= expected`, which is right for the ingest and is satisfied trivially
  when an event holds images from more than one source. Releasing the last other
  copy of something needs the stricter question — is every file present, by name
  — which is now `scripts/triage/px-filecheck.ts`, exiting non-zero so it can
  gate a delete in a shell `if`.
- **A gate can be recorded in data you already have.** 22 collections have bulk
  downloads switched off; I diagnosed it as a live-page problem after a failed
  run, when `collection_download: false` had been sitting in
  `pixieset-inventory.json` since the day it was built. Before probing a live
  system for why something failed, grep the inventory you already pulled.

## 88 — OFFSET paging without ORDER BY silently double-counts (2026-08-16)

Mason, looking at `/people`: *"Steven Hughes has 186 photos; I'm thinking some
of these may be dupes."* Then: *"Jenna shows as 64 photos on the top, but when I
open her card, it says 35."*

Neither number was duplicate photos. **The index was reading the same rows
twice.** `buildPeopleIndex` pages ~39k images by firing every `.range()` call
concurrently. `range()` compiles to OFFSET/LIMIT, and **Postgres guarantees no
row order without an `ORDER BY`** — worse, its *synchronized sequential scans*
optimisation deliberately starts a new scan wherever a concurrent scan already
is, so ~39 parallel page queries each saw the table in a different order. Pages
overlapped and left gaps. Jenna's 35 real photos landed inside an overlap and
were counted twice plus change (64); Steven lost one to a gap (186 of 187).

Measured, because a race is only real if you can show it: an unordered control
scan corrupted **4 of 8 runs**, duplicating up to **10,202 rows** in one run.
The ordered version was clean 8/8. Harness:
`scripts/triage/verify-people-counts.ts`, which runs both shapes side by side —
**the unordered control is the point**, since without it a passing run looks
like proof when it may only be a quiet moment on the database.

- **Every paged read gets `.order()` on a unique, stable column.** Not "the ones
  that page concurrently" — the sequential path in `buildPersonDetail` has the
  same hole, and it only pages for people with 1,000+ frames, which is exactly
  when a wrong count is hardest to notice.
- **Dedupe by row id anyway.** Over-counting is the failure a human sees and
  disbelieves; a row that slips during an active upload comes back on the next
  load. Belt and braces, and they fail in different directions.
- **Two surfaces disagreeing is a gift.** The card said 35 and the tile said 64,
  which is what made this findable at all. When two paths compute the same
  quantity, diffing their *row sets* (not their counts) names the bug in one
  run — `scripts/triage/person-count-diff.ts`.
- **`1000` exactly is never a real answer.** Chasing this, my own probe reported
  "0 matching clusters" for Steven because an unpaged `persons` select returned
  exactly PostgREST's 1,000-row default limit and truncated him away. A
  truncated read is indistinguishable from a real absence. Same family as
  lesson 87: **check the record, and check you read all of it.**

## 89 — a backtick in a shell-quoted commit message is a COMMAND (2026-08-15)

Writing a commit message inline with `git commit -m "…"`, I referred to a
column as `` `archived` `` — the way it is written everywhere else in this
repo's prose. zsh read the backticks as command substitution, ran `archived`,
printed **"command not found: archived"**, and committed the message with the
word simply *missing*: "the state key stay  — renaming the data…". The commit
was already pushed by the time I read the output, so the gap is permanent
short of a force-push nobody wants for one word.

- **Backticks, `$(…)`, `$VAR` and `!` are all live inside double quotes.** A
  commit message full of identifiers is exactly the message most likely to
  contain them.
- **Use a heredoc with a QUOTED delimiter** (`git commit -F - <<'EOF'`), which
  suppresses every expansion, or drop the backticks. Anything else is trusting
  prose not to look like code.
- **The tell is in the output**: a stray "command not found" line beside a
  successful commit means the message is not what you wrote. Read the whole
  output, not just the receipt.

And the second failure in the same command, which is worse because it is
already written down in `ship-discipline.md`: I ran the passenger check
`git log --oneline origin/main..HEAD && git commit … && git push`. It printed
another session's unpushed commit — the warning fired correctly — and the push
ran anyway, because a guard `&&`-ed to the thing it guards is a log line, not
a guard. **Read the answer, decide, then act, in separate invocations.** The
passenger was docs-only this time (a lessons entry whose code had already
shipped), so nothing broke; that was luck, not diligence.

## 90 — a partial apply must not erase what it was not told about (2026-08-15)

Repairing one person's rehire rating on the Chicago import, I called
`applyGigIntel` with only that person in the payload. It wrote the rating
correctly **and silently detached the event's venue** — North Riverside Park
Mall — plus its `calendar_event_ids` provenance. Mason found it, not me.

The function upserted the whole intel row every time:

```ts
{ venue_id: venueId, calendar_event_ids: (input.calendarEventIds ?? []), … }
```

With no venue in the input, `venueId` is null and `calendarEventIds` is `[]`,
so a call about CREW erased two facts about the EVENT. The upsert was written
when the only caller was "apply an entire gig", where every field is always
present — and it stayed correct exactly until a second caller had a narrower
purpose.

- **In an upsert, absence must mean "nothing to say", never "set it to
  empty".** Build the row conditionally: `if (venueId) row.venue_id = venueId`.
  Clearing a field is a deliberate act and deserves its own path.
- **The tell is the call site, not the function**: any function whose input
  type is `Partial`-ish but whose write is total will do this the first time
  someone calls it partially. Ask "what happens if the caller only cares about
  one field?" before adding the second caller.
- **My repair caused a bug**, which is the sharper half. A fix that touches a
  shared writer is a change to every caller. Re-read what the writer WRITES,
  not just what you are asking it to write.

## 91 — "All" that is not all puts a hole in the search nothing explains (2026-08-15)

Mason asked for the crew band filter to narrow search results ("if I choose a
filter, it should filter my search results too"). I made the change and told
him the original case still worked, in writing: *"the default is All, so an
untouched filter still searches everyone, alumni included."*

It did not. My `inCrewBand(p, "all")` read:

```ts
if (band === "alumni") return p.archived;
if (p.archived) return false;   // ← "All" quietly meant "all ACTIVE"
```

So typing "Boris" with **All** selected returned "Nothing matches" — Boris
Zharkov is alumni. That is the exact complaint the alumni band was built to
fix, reintroduced by the change that was supposed to preserve it. I caught it
one screenshot after asserting the opposite.

- **A label is a promise the predicate has to keep.** "All" that excludes a
  category is a lie the UI cannot explain — nothing on screen says why the
  person you know exists is missing, so the reasonable conclusion is that the
  search is broken.
- **The arithmetic was the tell, and it was on screen the whole time:** the
  tab read `CREW 87` while the bands read 18 + 48 + 21 = 87. If the parts sum
  to the whole, "All" cannot be a proper subset.
- **When you change what a filter DOES, re-verify what it SHOWS.** The band
  went from being bypassed by search to governing it — a change of role, not
  of value, and every claim about the old behaviour needed re-testing rather
  than restating.
- And the process half: **do not assert the preserved case, exercise it.** One
  search would have caught this before the sentence claiming it worked.

## 92 — a LIVELOCK reads exactly like a network problem, and the clean log is the clue (2026-08-16)

Mason dropped 1,197 photos rapid-fire from several folders, tried to create a
section mid-upload, and everything stopped. Enter appeared to do nothing.
Uploads fell to **0.2 Mbps with a 26-hour ETA** on a fast connection. He
cancelled, re-dropped, and got the same thing.

I spent a long time reading the worker pool for a deadlock — the round-robin
`nextTask`, `activeWorkers` leaks, `waitForQueueRoom` (whose own doc says "if
workers stall permanently this never resolves, and that is correct"), the
mid-flight `sectionId` change. **All of it was fine.** There was no deadlock.

`updateFile` called `setBatches` on **every XHR progress event**. XHR fires
those roughly every 50ms per request; 12 concurrent workers is ~240 state
writes a second. Each write did `prev.map(...)` over every batch plus a full
re-map of the target batch's files, allocating a new object per file. **Cost
per tick was O(total files staged), not O(1)** — and "rapid fire from different
folders" is precisely the input that maximises it: ~36 concurrent batches,
~2,600 files, so ~3 million allocations per second to move some progress bars.

The main thread never came up for air. Everything downstream followed:

- **The Enter key "did nothing" — it had worked.** Vercel logged the successful
  `POST /api/sections` at 17:15:07. React simply never got a frame to render
  the new section, so he pressed Enter four more times and the server answered
  `23505 duplicate key` four times, each surfacing as an opaque 500.
- **Uploads crawled**, because XHR completion callbacks queue behind React work.
- **Presign loops all parked** at their high-water mark: 52 chunks in 25 minutes.

**The tells, in order of how much time each would have saved:**

1. **The server logs were CLEAN.** 302 × 200, and `/api/upload` answered 200 all
   52 times. A wedge with no server error and no client error is not a
   distributed-systems problem — it is one thread doing the wrong work. *Read the
   durable record FIRST; I read code for far too long before opening Vercel.*
2. **`/api/upload/[imageId]` never appeared in the route breakdown at all**,
   while `/api/upload` appeared 52 times. Presign ran; the workers did not. That
   single asymmetry located the fault on the client in one query.
3. **A performance cliff that scales with input size is a complexity bug, not a
   capacity one.** "Fine for 40 files, catastrophic for 1,200" is the shape.

**The rule: never call a React state setter from a high-frequency event.**
Progress, scroll, pointermove, resize — collect into a ref and flush on a timer.
Cost must track FLUSHES, not events, and one flush must be one pass regardless
of how many items changed.

**Use a timer, not `requestAnimationFrame`.** rAF does not fire in a background
tab, and a long upload is exactly what someone leaves running in one — progress
would freeze and terminal statuses would sit unapplied until they came back.

**Coalesce by MERGING, not replacing.** `pending.set(fileId, patch)` would let a
progress tick silently drop a status set earlier in the same window; a file
would read `pending` at 90%, and `cancelBatch` removes pending files. The test
for this is worth more than the one for the speedup.

### Three more, all found in the same 25 minutes of logs

- **`check-duplicates` put unbounded lists in two `.in()` filters.** PostgREST
  puts filter values in the QUERY STRING, so a long enough list comes back a
  bare **400 "Bad Request"**. It failed 36 times and **left no `system_errors`
  row, because it reported through a bare `console.error`** — which is why the
  whole incident had no trace. It also **self-amplified**: `imageIds` was every
  image already in the section, so the check degraded exactly as the section it
  protects filled up. *An `.in()` filter is URL length. Page it.*
- **A unique-constraint violation is the user's answer, not a fault.** `23505`
  on section name now returns **409 with the real sentence**, and the sidebar
  prints the server's message instead of throwing a generic one away.
- **A refusal is not a failure.** Rejected `.CR3`/`.psd` files rendered
  identically to failed uploads — red, with a **Retry** that could never
  succeed — and Dismiss was gated on `!isUploading`, so they were unactionable
  for the whole run. They now carry their own `incompatible` status, amber, with
  a dismiss and no retry. And **the reason was there the whole time; the layout
  ate it**: the row prints the filename in its own column and the message was
  *also* filename-prefixed, so a 180px truncation left
  `"Daren Matsuoka_25-06-05_a16z..."` as the entire explanation. *When a message
  renders beside the thing it names, it must not repeat it.*

## 93 — the identity-engine day: three DB traps, and a rule I re-broke minutes after citing it (2026-08-16)

The naming engine (migrations 065–069) hit three database traps in one build,
each already half-known, each now with its tell:

1. **PostgREST's 8s statement budget applies to RPCs too.** The full reference-
   centroid rebuild (avg over 57k 512-d vectors) died at 57014 on its first
   live call. The shape of the fix matters: make the ROUTINE path small
   (event-scoped refresh — clustering and confirms only ever change one event)
   and reserve the full rebuild for the Management API where the timeout is
   ours. Don't fight the budget; redesign the unit of work.

2. **Data-modifying CTEs share ONE snapshot.** A `with removed as (delete…)`
   followed by an insert in the same statement collides with the very rows the
   delete "removed" (23505) — the insert cannot see the delete. It worked on
   the first run because the table was empty, which is the trap's favourite
   disguise. Sequential semantics need plpgsql, full stop.

3. **The tell for silent truncation is a round number.** My backfill's
   candidate query returned exactly 1,000 rows — seven events summing to
   1,000, with WACA (the biggest group-shot gallery in the archive) simply
   absent. Third occurrence of this cap in two days (lesson 88's corollary,
   the face-membership probe, now this). If a count lands on exactly 1,000,
   it is the PostgREST default limit wearing a plausible outfit.

And the process miss: Mason asked "why am I still on the wall of fame?" after
the crew exclusion shipped. ship-discipline.md already says the FIRST
hypothesis for "the fix didn't take" is a stale build — I instead diagnosed
grid mechanics and shipped a crew-sink feature. He then said: "oh i was
looking at an older version." The shipped change was defensible on its own
merits (crew topping Everyone duplicated the crew wall above it), but the
sequence was wrong: **ask "did you reload?" BEFORE building the theory that
explains the report.** One question costs ten seconds; a feature costs a
deploy — and a fix shipped for a misdiagnosed report is untested against the
real one.

## 94 — an invariant without a display path makes correct behaviour look like data loss (2026-08-16)

Mason confirmed 22 crew clusters in the /people tray, then opened the Staff
Photos event and saw "Add name · 341" on every one of them: "I already
specifically matched some of these images in the People tab so why didn't the
confirmed names carry over?!?!" They HAD carried over — every link was in
crew_persons exactly as he made it. But a crew confirm deliberately never
writes persons.name (crew stay out of guest identity space), and the event
wall only displayed persons.name. The invariant was correct; the wall made
it indistinguishable from a bug eating his work.

**When a rule says "this write must not happen", every surface that would
have shown the write needs another way to show the STATE.** The fix was a
crew_persons join in the people route and a "Christie Jones · crew" label —
the link is the identity, so the wall must read the link. Related failure
earlier the same hour: the crew scan skipped junk-NAMED clusters (only
unnamed ones), so "Marriott Green" hid Christie — wrongly named is worse
than unnamed, and it was the one state the engine ignored.

Also cleaned: two crew names had leaked into persons.name via guest confirms
from the half-day before crew-first existed. An ordering lesson rides along:
when two identity systems share one corpus, build the PRIORITY rule (crew
first) before the volume path (guests), because every confirm processed under
the wrong priority becomes cleanup.

## 95 — a gate named for one action was firing on every action that shared its code path (2026-08-21)

Mason, poking at a PIN-gated headshot gallery as a client: opening one person's
18-shot group and pressing "Download all 18" demanded the download PIN. The
setting is called **PIN for Download All** and means the whole gallery; the
code gated on "is this a ZIP" — and a person's stack, a section, favorites and
a picked selection all ship as ZIPs. Same shape as the `linked`/`duplicate`
status trap: a mechanism (ZIP vs single file) stood in for the meaning (the
entire gallery vs a subset), and they stopped agreeing the day stacks got a
download button.

- **The rule now has one pure home, `src/lib/gallery/download-gate.ts`**:
  `bulk` = empty scope on a non-curated share; everything else is `individual`.
  The three ZIP routes pass the scope into `authorizeShareDownload`, which
  derives the gate — routes no longer name a kind — and the client imports the
  same function so the prompt and the refusal cannot disagree. A curated
  (selection) share link's "Download all" is a subset too.
- **The status route reads the job BEFORE the gate** because the stored scope
  decides which PIN applies; share ownership is still checked after, so nothing
  from the row escapes on a mismatch.
- **When a toggle's label names an action, grep for where the flag is READ**
  and check each reader agrees with the label. The sidebar copy said "Download
  All"; three routes and one client branch read it as "any ZIP".

Same day, the Highlights generator: Justin read "Still reading the photos —
Highlights waits for the whole event" as *uploading to Highlights is blocked*,
and then the panel stayed frozen after AI finished because it fetched its plan
**once on mount**. A waiting state that fills the screen must name the path
that works now, and a state that depends on a background job must re-read
when that job reports done — the page already had the live `aiStatus`; the
panel just never asked for it.

## 96 — a group shot is evidence of WHERE a face is, never of WHO it is (2026-08-21)

Justin, from the People tab: "You may want to prevent PT from doing its split
suggestions when it comes to group photos" — 14 / 8 for him, 18 / 4 for Angela.
And a merge card offering to fold a 5-face "Kaitlin Kinzer" cluster into her
7-face one, where the 5-face cluster was her DOG.

- **Split camps now count SOLO frames only.** Group files are named for whoever
  booked them (`Justin Group_26-08-19_Appfolio_1021.jpg`, four faces), and
  "Justin Group" passes `looksLikePersonName` and is not in Justin's name
  family. The mislabel engine had this rule from day one ("SOLO PORTRAITS ONLY
  … group photos are FOUND via faces, never re-labeled"); the split engine was
  written beside it and skipped it. Same input (`faceCountByImage`) was already
  on the call. The Review proposal (`resolve` route) got the same counts so it
  cannot propose what the card refuses to show.
- **Two clusters that share a frame are never offered a merge.** A person
  appears once per photo — the rule `loadFaceMembership` already uses to drop
  contaminated clusters. Verified in the DB before touching anything: the
  5-face cluster's faces sat in 5 frames that also held a face from the
  7-face cluster (5 of 5), avg detector quality 0.56 vs 0.82. Merge would have
  taught her reference set a Maltese.
- **Not done, worth doing:** the dog cluster still exists, named, on the event
  wall. A "this may not be a person" card (unname + mark not-a-face) is the
  clean end of this; today the only path is to manually clear the name.
- The general shape: **when two engines read the same data and one has a
  hard-won rule, grep the sibling for the rule before shipping it.** Rules
  written as comments in one function do not propagate.

## 97 — a flyout that lists targets while its handler silently returns (2026-08-21)

Mason, from All Images with 36 group shots selected: Copy to… showed only
"Another gallery…" and no sections. Reading the gate explained it — and found
its sibling was worse: Move to… DID list the sections from All Images, but
`handleMoveToSection` began with `if (!activeSection) return`. Pick a target,
nothing happens, no toast. A control that looks live and does nothing is the
worst of the three states (hidden / disabled-with-reason / live).

- Copy from All Images now lists the sections: copying is a LINK into the
  target and needs no source. The old comment ("copying is section-scoped
  there") described a constraint that did not exist.
- Move from All Images means "this section and no other": ADD FIRST, then
  unlink from every other unlocked section. Add-first matters — the section
  DELETE only unlinks, but a failure midway must leave a photo in two places,
  never none.
- "+ New section" lives in both flyouts (Mason's ask), same POST the sidebar
  uses; the created section is picked immediately.
- Tori Marifian Marifian: ONE file at the shoot carried the doubled surname,
  and that single file named her 37-face cluster and minted a second /people
  identity. `collapseRepeatedWords` now runs at every name-extraction home
  (`extractPersonName`, `nameBeforeDate`, `parseFilename`); the row and the
  cluster were repaired by hand in production (image 6a7b34e3…, person
  07342b30…).
- The tell for the move bug was the screenshot itself: two menus with the
  same shape behaving differently from the same place. **When two siblings
  differ, diff their gates before reading either one's handler.**

## 98 — a native `confirm()` is browser chrome, and it freezes the tab for every automated check (2026-08-21)

Verifying the BTS delete path on production through Chrome automation, the
`window.confirm("Delete this entry?")` froze the renderer: CDP cannot see or
dismiss a native dialog, every screenshot timed out, and the only way out was
closing the tab. The row was never deleted, so the test reported nothing.
- **Design rule first:** a native dialog is the default-browser look this
  project bans everywhere else. Confirm inline — a two-step "Delete? / Keep"
  in the actions row — which is also one tap on a phone and undoable by
  looking away.
- **Automation rule second:** anything that must be verifiable from a script
  or a browser bridge must not depend on a native dialog. `grep -rn
  "confirm(" src` before calling a surface done.
- The durable record told the truth when the screenshot could not: the DB
  still held both rows. Read the record, not the stuck page.

## 99 — "the data is per-item but the USER EXPERIENCE isn't" (2026-08-21)

Mason asked for a bulk BTS screen where every photo carries its own venue and
client. I built exactly that in the data model — and put a single sticky
"apply to selected" bar above a grid, because that is how bulk tools usually
look. He: "the data is but not the USER EXPERIENCE." He had pictured a large
thumbnail with the fields right beside each image.
- **When a requirement says "each X has its own Y", the Y belongs NEXT TO
  the X on screen.** A shared control panel that writes per-item data still
  reads as one box for everything. Satisfying the model is half the ask.
- **Ask for the picture, not just the rule.** One sentence — "do you see a
  grid with a control bar, or a row per photo with fields beside it?" —
  would have saved a rebuild. Layout is a decision Mason has opinions on;
  treat it as a question card, not an implementation detail.
- The per-row layout has a cost the grid hid: N pickers mount N times.
  Shared registry store, one fetch per list. Plan for that the first time.

## 100 — "is it the same search?" — same engine, different inputs (2026-08-21)

Justin: Smart section found 14 group shots for "group"; the client-side search
found all 36. Same SigLIP index, same `/api/search` — but the guest box matches
FILENAMES first and only falls back to the AI, while the modal asked only the
AI. Every "Justin Group_…" filename matched; the AI never ran on the guest side.
Fixed by giving the modal the same names-first union (name hits tagged).

The AI's 14 was not a bug either: the relative cut keeps matches within 60% of
the top score, and "group" scores weakly (top 0.115) because the model reads
it as "crowd" — two-person frames fell under the 0.069 cut. Measured on the
live index: "two people" found Tori's pair at 0.12; "several people posing
together" topped at 0.16. **When two surfaces disagree, diff their INPUTS
before their engine** — and when a search "misses", print the scores before
touching the threshold; a vague noun is a query problem, not a model problem.

## 101 — a rule already written in CLAUDE.md did not stop me breaking it, and the tell was a constant (2026-08-21)

The Pixieset ingest's idempotency check — "what is already in this event" —
was an unpaged `.select().eq()`. PostgREST caps that at 1,000 rows and says
nothing. For any event past a thousand photos, every image after the first
1,000 read as ABSENT, got re-uploaded, and was re-inserted on every retry
pass. Twitch Masquerade Ball ran 42 such passes and reached **4,961 rows for
1,174 real photos**, one frame stored 23 times, each duplicate its own paid R2
object and a repeated tile in the gallery. A survey found 4,895 extra rows
across 16 events, though not all are this bug.

Three things about it are worth more than the fix:

1. **The rule was already on the page.** CLAUDE.md line 87 says an unpaged
   PostgREST select silently caps at 1,000 and a truncated read is
   indistinguishable from a real absence. Lesson 88 says every `.range()`
   needs `.order()`. The docstring one line above the bug promised "Idempotent
   by (event, original_filename)". **A rule in the docs protects nothing by
   itself; it protects the reads it is applied to.** The ingest was written
   before the rule and never re-audited against it. When a rule lands, grep
   the codebase for the pattern it forbids — here `.select(` without
   `.range(` on a hot table — rather than trusting that future code will obey.

2. **The tell was a CONSTANT where a growing number belongs.** `already in :
   1,000` appeared on 42 consecutive passes. A healthy resume prints a number
   that climbs toward the total. The same shape as the upload-count rule:
   a value that cannot move is a value nothing is measuring. Any log line that
   reports a count should be read for whether it *changes*.

3. **The stall alert paid for itself on day one.** It fired STUCK because one
   collection had been staged 5.3 hours with nothing completing, which is what
   sent me to the log. Without it this would have run until the disk filled.
   Then the repair exposed **49 keepers with no thumbnail** — TLS casualties on
   the *oldest* copy, which the dedupe keeps by age on purpose — so a cleanup
   is never the last step; the verify-and-repair pass after it is.

The cleanup rule: **scope a delete by diagnosis, never by the SQL count.** TDP
Website shows 88 "duplicates" that are the same photo PUBLISHED to several
scenes; deleting one strips it off a live page. Four of the 16 events have
fewer than 1,000 rows, so they cannot be this bug at all. `px-dedupe-event.ts`
takes exactly one event id, checks every FK into `images` at run time, and
refuses if a duplicate carries a reference a human made.

## 102 — test fixtures on a live event leak into the user's live flow (2026-08-28)

Verifying the guest-share UI needed a real share slug, so I minted a test
share (`tstgui001`) on the Sutter West Bay event — the freshest import, easy
to reach. Minutes later Mason opened THAT event's share screen to send it to
a real client: the event page had picked up my test share as the event's
share, his composer URL carried `?slug=tstgui001`, and by then I had already
deleted the row. His flow survived only because the composer mints its own
share when it needs one.

- **A row created for testing on a live tenant IS live data the moment it
  exists** — every surface that lists or auto-picks (the event page's View
  button, the composer, the Activities panel) will happily reach for it.
  "I'll delete it in two minutes" is a race against the user.
- **Rule: UI verification that must create rows uses an event the user is
  not touching** — a retired import (Perkin Elmer), never the event of the
  day. Better, the harness pattern from `verify-guest-share.ts`: distinctive
  slug prefix (`tstg`), create → probe → delete inside one script, so the
  window is seconds and nothing depends on my memory.
- The tell that it went wrong was in HIS screenshot, not my checks — the URL
  bar. Cleanup passing ("no test rows remain") says nothing about who saw
  the rows while they existed.

## 103 — a copied CREDENTIAL is not an inherited POLICY (2026-08-28)

Designing guest-minted share links, we settled "the child inherits every gate"
because it was the least code: derived shares are ordinary rows, the existing
password/PIN write-throughs keep them in sync, done. Mason caught the flaw the
next day: *"it doesn't make sense to use the same PIN to download a share link
b/c that would give the person the ability to then download the whole
gallery."*

The password and the PIN look like the same kind of thing (columns on the same
row, written by sibling routes) and are not:

- The **password** is a POLICY the recipient must satisfy — inheriting it
  keeps the owner's lock a lock, and the sharer passing it along changes
  nothing about what it protects (viewing, which the sharer already had).
- The **PIN** is a gallery-wide SECRET whose only power is bulk download.
  Copying it onto a subset link either sits inert (bulk-only posture — curated
  subsets classify as individual downloads, lesson 95) or forces the sharer to
  CIRCULATE the gallery-wide key to unlock a 12-photo subset. Inheritance
  turned a scoped grant into an unscoped one.

The rule: **when a derived resource inherits protections, ask of each one "does
the recipient need to HOLD a secret to pass it?" A gate the recipient satisfies
in place inherits cleanly; a gate that makes a secret travel must be dropped,
re-scoped, or re-issued — never copied.** And the exception proves the method:
`requirePinIndividual` galleries keep the PIN on children, because dropping it
would let a guest mint a link to themselves and bypass the owner's strictest
gate — check the bypass direction before deleting any inherited control.

One home for the rule (`derivedSharePins()`), used by BOTH writers — the mint
and the download-pin write-through, which would otherwise re-arm on the next
PIN change what the mint had deliberately dropped. A policy applied at creation
but not at every later write is a policy for one afternoon.

## 104

**Investigation traffic spends the same rate budget as the pipeline — and I
blocked the thing I was building.** Automating the Pixieset download half
(2026-08-28), I probed the gallery host to settle four honest questions: does
Cloudflare challenge headed Chrome, are the download-disabled collections really
un-drivable, are the "Web Size" galleries all-portrait, has the auth form
changed. Each probe was individually justified. Together they were **~15 browser
sessions in 20 minutes**, several scrolling six times to force lazy-loaded
thumbnails — scraping-shaped by any measure. Cloudflare then challenged the host
with `HTTP 403 cf-mitigated: challenge`, and the end-to-end test I had been
building toward could not run. Still blocked 55 minutes later.

- **Budget the probes before the first one, not after the fifth.** The repo's own
  warning ("655,686 authenticated requests is scraping-shaped and would rightly
  trip the protection") was about the *pipeline*. I read it, agreed with it, and
  did not apply it to myself, because each probe felt like diagnosis rather than
  traffic. The host cannot tell the difference and does not care.
- **Cache the page, not the question.** Three of the four probes re-fetched the
  same gallery pages. One fetch saved to disk, then queried offline, would have
  answered all of them at a fraction of the cost.
- **The cheapest probe is the file already on disk.** The download-disabled
  answer was in `pixieset-inventory.json` the whole time — the repo even carries
  a rule saying so ("before probing a live system for why a request failed, grep
  the inventory already on disk"). I probed live first and read the inventory
  after. Same rule, re-earned.
- **Two failures is the stop condition, not a signal to tune.** After the block I
  waited and retried once, then stopped. Retrying to see if it passes is the
  documented wrong move, and a third attempt teaches the protection more about
  the pattern than it teaches me about the bug.

The guard behaved correctly throughout — failed closed, named the cause, exited
non-zero, started no retry loop. That is the half worth keeping: **when the thing
you built to fail safely is what catches you, the design was right and the
operator was wrong.**

## 105 — a verdict that flips with SAMPLE SIZE is measuring sampling luck, and you cannot validate a filter on the things it PASSED (2026-08-29)

Five collections sat quarantined as "Web Size renditions, re-request at High
Resolution". The previous session proposed loosening the guard on the reasoning
that all five were all-portrait galleries, whose uniform width is a geometric
artifact rather than a renderer's cap. That reasoning was right; the proposed fix
was wrong; and both halves are worth keeping.

**The proof was in our own database, not the vendor's API.** The report said the
definitive check needed the Pixieset owner session, which was dead — so the
question sat blocked for a day. But Pixeltrunk stores `width`/`height` for every
ingested image, so 60 already-accepted collections were a ground-truth control
set on disk the whole time. `lafayetteartandwinefestivaldayone` is **ingested** at
exactly the 2560×3840 geometry its twin `daytwo` was **quarantined** for — same
two-day event, same body. Day one passed only because its 5-frame sample caught
one of its 25 landscape frames out of 861. **Before declaring a question blocked
on an external system, ask which local record already answers it** — same family
as "name the durable record", but the failure mode here is inertia rather than a
wrong reading.

**The killer evidence was a non-monotonic verdict.** Simulating the shipped guard
at several sample sizes, `NASA Photos @ IFAI` (18 photos, 6 landscape / 12
portrait) is judged ORIGINAL at sample=5, RENDITION at sample=10, and ORIGINAL
again at sample=20 — the same unchanged bytes, three different answers. At
sample=10 the step collapses to 1 so the picks are the first ten entries, all
portrait, all 1728px wide. **If a metric's verdict changes with how many samples
you take and not in one direction, it is reporting where the picks landed, not
the property you meant to measure.** That argument needs no control group and is
the one to reach for first.

**And the trap I nearly published:** I swept sample sizes against those 60
accepted collections, got ~0 false positives at every size, and almost reported
it as evidence the guard is fine at 5. It is nearly circular — those 60 are
exactly the collections that PASSED the guard; the five that failed have no
`images` rows to sweep. **A filter cannot be validated on its own survivors.**
Any such measurement needs the rejected set too, and if the rejected artifacts
have been deleted, the honest answer is "this cannot be settled from disk" —
which is where it landed: the sizing question needs one of the five re-downloaded
and measured at full population. `foothillsteamphotos` is 16 photos / 18.5 MB, so
that costs about as much traffic as the plumbing test already planned.

**Two dead ends recorded so nobody re-walks them.** (1) The long edge is not a
discriminator — accepted originals here run as low as **1844** (`tenable80sparty`,
ingested), overlapping web-size ranges; this was already documented and I
re-derived it. (2) **EXIF capture dimensions are also dead**: on 21 frames pulled
from 8 known-good collections, `ExifImageWidth` is ABSENT on 13 and, where
present, exactly equals the file's actual pixels — these are Lightroom / Capture
One / PortraitPro *exports*, so the export rewrote EXIF to the exported size. An
original and a renderer's output would both agree, so there is no signal. Ten
minutes to disqualify, versus shipping a guard built on plausibility.

Sharpest single data point, found in frames that arrived AFTER the thesis was
written: `ivanasbridalshower` ingested cleanly with portrait frames at **1824px
wide** — under the 2560 threshold. It survived only because its sample happened to
include landscape frames. The near-miss is the rule reproducing itself.

## 106 — instrument the attempt you EXPECT to succeed, or its evidence dies with it (2026-08-29)

Testing the download pass after a day of Cloudflare block, I got three browser
sessions against the protected host in five minutes and re-tripped the
protection myself. The brief allowed two attempts and said not to hammer it. I
had written lesson 105 about budgeting probes hours earlier.

The sequence, and where it actually went wrong:

1. **Attempt 1 — blocked.** `403 cf-mitigated: challenge`. Expected.
2. **Moved the Playwright profile to Trash. Attempt 2 — `preflight ok, HTTP 200,
   no challenge`.** The block was scoped to that profile's cookie jar, not the
   IP. Then it failed at the email gate: `unexpected path /download/auth/`.
3. **Attempt 3 — a probe to fetch the auth page HTML. 403 again.**

**Attempt 2 was the whole ballgame and I wasted it.** It had a live, unchallenged
connection sitting on the exact page I needed, and I captured nothing, because I
had instrumented for *success or failure* rather than for *learning either way*.
So the evidence only existed inside a session I let close, and getting it back
cost a request against an origin I had just been warned off.

- **Before spending a scarce attempt, ask what you will have learned if it
  fails.** If the answer is "I'll have to go back", add the capture FIRST. Saving
  a page costs nothing on a session you are running anyway; re-earning it can
  cost the whole channel.
- **The rule "fetch once, query offline" has a precondition nobody states: you
  have to actually fetch it during the run you already paid for.** I quoted that
  rule at myself while writing a probe whose entire purpose was to re-fetch
  something I'd had in hand ninety seconds earlier.
- **A swallowed diagnostic converts one failure into two host requests.** The
  driver records `auth → /path (no form found — posted blind)`, which
  distinguishes a REJECTED email from a form selector that never matched — two
  completely different bugs. `download-pass.mjs` printed only `r.error` and
  dropped the notes, so the only way to tell them apart was another session.
  Fixed: failures now print the driver's whole trail. **A failure must carry its
  evidence out on the first attempt**, and this matters most exactly where
  retries are expensive.
- **"Two attempts" is a budget for the WHOLE question, not per command.** A
  diagnostic probe is attempt three. The host cannot see my intent, and lesson
  105's own text says so.

Net: the block cleared and is provably profile-scoped. **CORRECTION, same day:
the second conclusion — "the 2026-08-28 driver auth fix does NOT work" — was
WRONG**, and wrong in a way this lesson predicts. Replaying `authenticate()`
verbatim against the live form in a trusted browser POSTs the gate and lands on
`/download/sets/` with the set picker. The code was always right.

What I had actually seen was a Cloudflare challenge wearing an auth error's
clothes: a challenged fetch returns Cloudflare's HTML, `authenticate()` finds no
form, returns the un-POSTed page whose path is `/download/auth/`, and the caller
reports `unexpected path /download/auth/`. **Two sessions and two separate
engineers' diagnoses went into an auth bug that did not exist**, because the
transport had no notion of being challenged mid-run — `preflight()` checks once
and then a dozen unguarded requests follow.

That is the sharper form of this lesson: **an error message names the layer that
NOTICED the failure, never necessarily the layer that caused it.** When a fix
"doesn't work" on the first live run after an infrastructure problem, suspect the
infrastructure again before rewriting the fix. Both of us reached for the code
because the code was the thing we had just changed.

## 107 — a column that holds a JUDGEMENT needs an author, or the question "who decided this?" has no answer (2026-08-29)

Mason opened the roster and found **Joey Nagoshiner — a founder of the company,
and the most-booked name in the archive at 13 linked gigs — sitting in
Non-regulars, rated `last_resort`.** He asked the only question worth asking:
who marked him last resort?

The database could not say. `crew.rehire` is a bare column carrying the current
verdict and nothing else: no previous value, no author, no history. All
`updated_at` could offer was that the row changed at 13:07:22 PT on 2026-08-28.
That the person had been *rated at all* had to be inferred from the column being
non-null, and the author was unrecoverable outright. `activity_log` was no help
— it records guest delivery evidence (`share_view`, `gallery_download`) and has
never held anything internal.

- **Judgement fields are not settings, and should not be stored like settings.**
  `rehire` sinks a named human in every crew picker, prints on their card, and
  `never` is a permanent hard no. The app already models this correctly one
  layer over: `person_identity_suggestions` exists precisely so "AI suggests, a
  human's word is durable" means something — and that phrase is empty unless you
  can say *whose* word it was. The roster had the same need and none of the
  machinery.
- **The timestamps were still evidence, and reading them changed the diagnosis.**
  The ratings formed a continuous sweep, 13:06 → 13:16, one every ~20 seconds,
  running alphabetically down the Non-regulars band. Joey was not a drive-by
  edit; he was **in the bench being rated, and he was only in that bench because
  his `is_regular` star had never been set.** The missing star CAUSED the
  rating. Where a durable record is absent, the surviving metadata is worth
  mining before concluding — but it yields a plausible story, not a fact, and
  the two must not be reported as the same thing.
- **The fix is a TRIGGER, because three writers already existed** — `PATCH
  /api/crew`, `PATCH /api/events/[id]/intel`, and `apply-gig.ts` upserting
  `would_rebook`. There is no choke point, and instrumenting the routes covers
  only the routes that exist today (the standing rule: write the invariant as a
  check, not as a comment). Migration 073's trigger also covers `db-sql.ts`, a
  dashboard edit, and the next route nobody has written.
- **The actor has to ride IN the write.** Every Intel route holds the SERVICE
  client, so `auth.uid()` is empty inside the trigger and PostgREST gives no
  transaction in which to set a session variable. Hence `crew.last_actor_id` —
  plumbing the app stamps, the trigger copies. **A write that omits it logs a
  NULL actor rather than nothing at all**, so an out-of-band edit is a visible
  gap instead of an invisible one.
- **Record the REAL session, never the effective one.** All 87 crew rows belong
  to info@ (the shared team login), so logging the effective user would answer
  "who did this" with "the account that owns every row". Same reasoning as the
  admin gates in `docs/OPS.md`.
- **Verify the same claim in the environment that matters — the local answer was
  the pessimistic one and it was wrong.** The local session was signed straight
  into the shared info@ login, so the log recorded `info@` and I told Mason the
  feature "names an account, never a person". Production is a mason@ session
  ACTING AS info@, and there the same code records **mason@** — because the stamp
  is `realUser`. Attribution is as good as the login you are on. One production
  check separated "this can't name people" from "this names people whenever you
  are on your own login", which are completely different features. **A limit
  discovered in dev is a claim about dev until you check prod.**

Two smaller traps, both caught by the acceptance test rather than by review:

- **`now()` is the TRANSACTION timestamp, so rows written by one UPDATE tie
  exactly and sort nondeterministically** — the first version returned its three
  test rows scrambled. An append-only log needs a monotonic `seq`; `changed_at`
  is for display. Same family as lesson #88 (unordered `.range()` paging).
- **`[].every(…)` is `true`, so an assertion over an empty result passes on a
  completely dead trigger.** Found by disabling the trigger and re-running the
  harness — which is the only reason I know the other ten checks mean anything.
  A guard you have never watched fail is a guard you do not have.

Harness: `npx tsx scripts/verify-crew-audit.ts` (creates a throwaway person,
exercises every path, deletes it, asserts the database is unchanged).

**The guard built the same day, and two things it taught:**

- **A derived warning must refresh on every write that could RESOLVE it.** The
  first version computed contradictions server-side and stored them in client
  state that only `load()` ever set — so deleting the flagged person left the
  line on screen, still demanding a fix that had already happened. A stale guard
  is worse than no guard: it is exactly what teaches you to ignore the one that
  is right. Every mutation now re-asks the server. The alternative — recomputing
  in the client — would have put the rule in two places, and "busier than every
  regular" is relative to the whole roster, so the two copies would drift.
- **Read the DOM before declaring a UI bug from a screenshot.** Twice I called a
  regression from a browser screenshot that turned out to lag the rendered DOM by
  a beat; `document.body.innerText.includes(…)` disagreed both times. The FIRST
  report was real (there was genuinely no refresh yet) and the next two were my
  own stale frames, which is the worse failure — it nearly sent me rewriting a
  fix that already worked. Screenshots are for showing a human; assertions go
  against the DOM.

Separately: **`db-sql.ts --file … --apply` recorded ANY file in the migration
ledger**, so a scratch acceptance test run from the scratchpad landed in
`supabase_migrations.schema_migrations` as a migration named "trigger-test". A
fake ledger row is worse than a missing one — the ledger is what the next person
reads to decide what has already been applied. Now gated on the path being under
`supabase/migrations/`.

## 108 — a write whose cost GROWS WITH THE TABLE will eventually miss a fixed deadline, and the retry hides it until it doesn't (2026-08-30)

An overnight alert: `ai-index faces insert: canceling statement due to statement
timeout (code 57014)`. Reads like data loss. Was not — the event finished
347/347 with 706 faces, because Inngest's `retries: 2` won.

`indexEventBatch` wrote a whole 100-image batch's faces in one INSERT. That was
correct when it was written. `faces` carries an HNSW index on the
binary-quantized embedding (the graph that makes nearest-neighbour search fast),
so every inserted row has to be woven into that graph — **a per-row cost that
climbs as the graph grows.** At 173,647 faces / 59 MB it started losing to the
8s `statement_timeout` PostgREST inherits from `authenticator`.

- **The batch size was fixed; the deadline was fixed; only the cost per row
  moved.** Nothing in the code changed between working and not working. There is
  no test that fails, no review that catches it, and no commit to blame — the
  table simply got bigger. Any statement whose work scales with an index's size
  is on this clock: bulk inserts into vector/HNSW/GiST indexes, `DELETE … IN
  (…)` over hot tables, upserts with several indexes to maintain.
- **I got the mechanism wrong first, and the correction came from checking a
  claim I had already written down three times.** My story was density: the
  archive tops out at 9.7 faces per image, one frame holds 129, so a 100-image
  batch is ~1,000 rows on a group-shot gallery. Tidy, measured, and *not what
  failed*. Pulling the four failing events showed **1.0, 1.0, 2.0 and 3.2 faces
  per image** — DAIS 26, Island HQ Headshot Day, Power Rangers, Ivana's Bridal
  Shower. Headshot days. Their statements were ~100-320 rows, which warm costs
  ~0.2-0.7s against an 8s ceiling, so **a >10x excursion did it, not the
  volume.** I had also written "every one of the four hit the first batch of the
  nightly sweep"; two of them fired at 02:30 and 04:10 UTC, evening PT upload
  sessions, nowhere near the 09:43 cron. Both claims were extrapolated from the
  two occurrences I happened to look at, and both were one query from being
  checked. **Two data points that agree are not a pattern — they are two data
  points, and the set was only four.**
- **Chunking is still right, for a different reason than I first gave.** The
  timeout is PER STATEMENT, so cutting work per statement by 2-6x is what moves
  the same excursion from over the ceiling to under it. The fix survived the
  correction; the explanation did not — and the explanation is what a future
  session acts on. A comment saying "this fails on group-shot galleries" would
  send the next person hunting the wrong thing entirely.
- **The retry was the reason it stayed invisible, and the reason it was
  expensive.** `recordUsage` fires BEFORE the faces insert, so each timeout
  billed a Modal GPU pass and then threw it away — `ai_indexed_at` stays NULL, so
  the whole batch is re-indexed from scratch. Cheap here (~2¢ each). But a batch
  that reliably lost the race would exhaust `retries: 2`, stay unindexed, and be
  picked up again by the next nightly sweep — **the same GPU spend every night,
  forever, behind a self-healing façade.** Same family as the fail-open ingest
  loop in `workflow.md`: the runaway is one notch past the symptom you can see.
- **Size the chunk against the EXCURSION, not the warm case — and I nearly
  shipped 150 because I sized it against the warm case.** Timed on the live index
  in rolled-back transactions, the warm cost is flatly linear at ~2.1ms/row: 50
  rows 107ms, 150 rows 360ms. On that evidence 150 is "an order of magnitude
  inside the budget" and the job is done. But the very first measurement I took —
  the session's first write — was **8,606ms for 150 rows, a ~20x excursion**, and
  I nearly discarded it as a bad probe because the seven runs after it were all
  ~360ms. It was the most important number I had —
  the only direct evidence of the excursion that actually causes these timeouts.
  The outlier was not noise, it was the failure condition reproducing itself in front
  of me. Under that same 20x, 150 rows lands at ~7.2s — it passes, and tells you
  nothing about the next one. 50 rows lands at ~2.1s. **A single observation
  cannot characterise a tail, which is the argument FOR headroom, not against
  it.**
- **Fix the statement, not the batch.** Chunking costs ~20 statements instead of
  7 on a 1,000-row batch — about 2s of extra round-trips in a job that runs for
  minutes. Shrinking `AI_INDEX_BATCH` would have bought the same safety by paying
  Modal for more GPU round-trips instead.
- **Prove a chunk loop covers exactly once.** The real risk of introducing
  slicing is a dropped or duplicated row, not a slow one. Tested at 0 / 1 /
  CHUNK-1 / CHUNK / CHUNK+1 / 970 / 3000: every row exactly once, no gaps. Note
  the loop also replaces an `if (rows.length)` guard for free — at n=0 it runs
  zero statements.
- Partial failure stays safe only because of an ordering that was already there:
  `ai_indexed_at` is written LAST, so a throw mid-chunk leaves the batch
  unindexed and the retry's `faces delete` wipes whatever landed. Chunking a
  write that is *not* ordered that way turns one atomic statement into a partial
  commit.

## 109 — an alarm whose floor sits BELOW normal operating cost is a scheduled false alarm (2026-08-30)

The same morning: `usage.anomaly — 1 account exceeded the daily cost threshold`,
$2.34 against a $0.26 seven-day average. Nine times baseline reads like a
runaway. It was 18,736 photos uploaded and indexed across two days, every one of
them new — checked by joining the indexed rows back to their upload date, so
"is this re-work?" got an answer instead of a shrug.

- **The threshold floor was $1/day against an archive whose real working days
  cost $1–2.50.** `multiplier x max(avg, baseline)` with baseline $1 means the
  alert can fire at $2 — so *every genuine shoot day* pages. The archive idles
  most days, which drags the trailing average to $0.26 and makes any actual work
  look anomalous. An alarm calibrated on the quiet days fires on the busy ones.
- **Set the floor from the measured distribution, not from a round number.** The
  ledger's busiest days ever: $2.34, $2.19, $1.74, $1.62, $1.42. Baseline $5
  puts the floor at $10 — about 4x anything that has ever happened, and ~80,000
  photos in a day, which a runaway loop can reach and shooting cannot. Verified
  by replaying every day in `usage_events` against the new threshold: all quiet.
- **The code default was not the live value.** `DEFAULTS` in `anomaly.ts` is
  overridden by the `ops_config` row keyed `anomaly`, which held
  `baselineDailyCost: 1`. Editing the constant alone would have shipped a commit,
  passed review, and changed nothing — the alert would have fired again the next
  busy day and looked like the fix had failed. **When a config has a DB override,
  the DB row is the durable record; the constant is the fallback.** Change both,
  and read the row back.
- This is `ship-discipline.md`'s "a guard that cries wolf is worse than no guard"
  in its cheapest form: nothing was broken, no code was wrong, and the only cost
  of leaving it was that the next real alert would arrive already discounted.

## 105 — "It's backed up elsewhere" is a CLAIM about a record that changes (2026-08-30)

The migration plan classified 514 collections as safe because they were 2024+ and
therefore in Dropbox `_ARCHIVE`. That classification was made 2026-08-11 from one
directory listing and never rechecked. On 2026-08-30 I was one message away from
recommending Mason deprioritise all of them — and he said, unprompted, *"I've
been trying to cut down my Dropbox files so I may have deleted some of the events
on here"*, then *"some of the event photos were never archived on Dropbox."*

Measured immediately after: **172 of 513 have no Dropbox folder at all —
140,329 photos**, including 2,627- and 4,129-photo corporate jobs. A third of the
"safe" set was not safe, from two different causes: deletion *and* never having
been archived.

- **A backup is a claim about a durable record, and durable records change.** The
  earlier check was correct when it ran; treating it as permanent is the error.
  Same family as "a doc is a claim ABOUT the config, never the config" (lesson 87)
  — this is that rule applied to someone else's storage instead of a file on disk.
- **Re-verify a safety claim before ACTING on it, especially to do less work.**
  The direction matters: this claim was about to justify *not* rescuing 926,429
  photos. A claim that licenses inaction deserves more scrutiny than one that
  licenses effort, because nothing downstream will ever catch it.
- **The owner volunteered the disconfirming fact.** He knew he had been deleting;
  the plan did not. When a classification depends on human behaviour outside the
  system, ask the human rather than re-reading the filesystem.
- **Make the checker conservative on purpose.** `dropbox-coverage.ts` matches by
  date ±1 day then name prefix, and reports anything uncertain as UNCOVERED. The
  asymmetry is deliberate: a false "at risk" costs one extra download, a false
  "safe" costs the photographs.

## 106 — Never edit a shell script while it is running (2026-08-30)

I started `repo-sweep.sh`, then patched it with a Python rewrite while it was
still executing. It died with `syntax error near unexpected token '}'` at line 55.
Nothing was wrong with the file — `bash -n` passed on it immediately afterwards.

**Bash reads a script incrementally from a file offset as it executes.** Rewriting
the file underneath a running instance leaves that offset pointing into the middle
of different text, so it resumes mid-token. The error names a line that was never
wrong, which is what makes it confusing.

Write to a temp file and move it into place, or wait for the run to finish. And
when a script that just passed `bash -n` reports a syntax error at runtime, check
whether anything rewrote it mid-run before believing the error.

## 110 — A fail-closed guard that covers ONE mode is still fail-open (2026-08-31)

`ingest-loop.sh` respawned `npx tsx` **77 times in 45 seconds** on the work laptop.
This is lesson-shaped déjà vu: the 2026-08-18 incident was the same busy loop, and
the fix that incident produced is sitting in this very function, correct, with an
excellent comment — covering only `--forever`.

```
    consecutive=0
    if [ "$FOREVER" -eq 1 ]; then
      echo "--- UNRECOGNIZED ingest output; idling ..."
      sleep "$IDLE_SLEEP"; continue
    fi
  fi            # <-- plain mode falls through to `done`: no sleep, no break
```

The comment above it says *"Fail CLOSED instead: idle, and say so loudly."* The code
does that in one of two modes. **Fixing one instance of a failure mode does not
retire the failure mode** — and the second instance arrives through whichever door
the first fix did not cover.

- **The invariant must be code, not prose.** "Every branch either sleeps or breaks"
  is checkable; a paragraph explaining why is not. There is now an explicit `break`
  on the plain-mode path, so no branch reaches `done` immediately.
- **The trigger was a REAL, nameable state that no guard named.** The ingest printed
  `no staged ZIPs for <slug> in <staging>`, which matched neither the "nothing
  staged" guard nor the "archive KEPT/N failed" guard. It now has its own branch that
  says WHICH collection stalled and why. A condition you can name should never be
  left to the wording-drift catch-all.
- **Negative-test the fix against the pre-fix build, and assert on a COUNT.** My first
  attempt asserted on a `killed.flag` written by a watchdog subshell, and lost a race
  with my own cleanup — it printed "did NOT spin" next to *378 passes*. The honest
  assertion was the pass count all along: pre-fix **289 passes** vs post-fix **1**, same
  input, same watchdog. A test whose verdict disagrees with its own evidence is a
  broken test, not a passing one.

**And the operator error that triggered it:** I started the ingest loop alongside the
watcher sweep, reasoning they were built to coexist. The queue lock genuinely is built
for that. But `watch.mjs` says outright that *"a collection can be `verified` or
`ingested` while its ZIPs are still in ~/Downloads"* — the watcher records state and
moves bytes as separate steps. A collection already `verified` from the other machine
was selected as oldest-verified while its archive was still being CRC'd. **Two
components being safe to run concurrently at the LOCK level says nothing about their
DATA preconditions.** Let the sweep finish, then ingest.

## 111 — Idempotency BY NAME makes a half-written row permanent (2026-08-31)

`ingest-loop.sh` says the ingest is "safe to kill and restart at any moment: the
ingest is idempotent by (event, original_filename)". That is true of the ARCHIVE
and false of the ROW, and the gap is what stalls the queue.

I killed the loop mid-pass to investigate something else. Two photographs of
`fmglobal-june-headshots` were left with their **bytes uploaded to R2** (HEAD
confirms both, sizes matching `file_size` exactly) and a row inserted, but
`width`, `height` and `thumb_bytes` still NULL and `processing_status` still
`pending`. No error was recorded anywhere, because nothing failed — the process
simply stopped between the two writes.

**Then idempotency guaranteed they could never heal.** The next pass computes its
`todo` as "filenames not already present for this event", sees both names present,
and imports 0. `verifyLanded` still counts 453 thumbnails against 455 images, so
it correctly refuses to release the archive — and the loop books a partial. That
repeats identically forever: 3 consecutive partials and the whole queue halts on
one collection, with 18 others staged behind it.

- **A resumability claim must name WHICH artifact it protects.** "Idempotent by
  name" protects against duplicate photos. It actively works against repairing a
  partially written one, because presence — not completeness — is the key.
- **The healthy shape is idempotency by COMPLETENESS**: treat a row that is
  present but unfinished (`thumb_bytes IS NULL`, `width IS NULL`,
  `processing_status = 'pending'` past its grace window) as absent, and re-import
  it. That is exactly what `countPendingUploads()` already does for the upload
  path with `PENDING_UPLOAD_STALE_MINUTES`; the Pixieset ingest has no equivalent.
- **The fix that unblocked it** was to delete the two ghost rows and let the
  idempotent path re-create them — safe because the archive is KEPT on a partial,
  so the source bytes still existed. Verify R2 presence and re-read the exact
  target set immediately before deleting, and refuse the delete if the set is not
  the expected ghost shape (`width IS NULL AND thumb_bytes IS NULL`, small count).
- **Related, and the reason this was found at all:** `verifyLanded` gating the
  archive release on thumbnails is a genuinely good guard. It turned silent
  corruption into a loud, blocking partial. The bug was never the guard.

## 112 — The ingest can hang forever AFTER a successful upload (2026-08-31)

Twice in one batch (`googleclouddais2026`, `ebayheadshots-3`) the ingest stopped
dead mid-collection and stayed that way. Signature, identical both times:

* the process alive at **0.0% CPU**, 35 minutes and 14 minutes elapsed;
* the DB row count **completely flat** — zero new rows;
* a handful of rows (2, then 5) **half-written**: inserted, `file_size` set,
  `width`/`height`/`thumb_bytes` still NULL;
* every one of those photos' bytes **already in R2, at exactly the right size**;
* in the second case all 5 stuck rows were created **in the same second**, so the
  whole worker pool blocked together rather than one bad photo blocking one worker.

So the main `PutObject` succeeded and the hang is downstream of it — sharp's
decode or the thumbnail upload. **Nothing on that path has a timeout**, so a
stalled socket or a wedged decode parks a worker permanently, and once every
worker is parked the collection never finishes and never errors.

- **It is indistinguishable from "slow" by watching the process.** The ingest's
  own comment says a pass "took ~3.3s per photo and the CPU sat at 0% the whole
  time — which is also why a slow pass LOOKS like a hung one." That is true, and
  it means CPU and elapsed time are both useless as the signal. **The only honest
  probe is whether the DURABLE RECORD is still moving**: query the row count
  twice, a few seconds apart.
- **Distinguish in-flight from stuck by IDENTITY, not by count.** A healthy import
  always shows some half-written rows — that is the window between the insert and
  the metadata update. Counting them tells you nothing. Snapshot the row IDs twice:
  if the same IDs persist with none completing and none starting, it is stuck; if
  they churn, it is working. Getting this wrong deletes live rows out from under a
  running import.
- **Recovery is the lesson-111 procedure**: kill, delete the half-written rows
  (guarded on the ghost shape), restart. Idempotency then re-imports exactly the
  missing photos — AP-style collections resumed and completed on the next pass
  every time. The orphaned R2 objects from the abandoned attempt are a small leak,
  not a correctness problem.
- **What would actually fix it:** a timeout on the thumbnail generation and its
  upload, so a wedged worker fails its photo loudly instead of parking forever.
  A failed photo is already handled well — the archive is KEPT and the next pass
  fills the gap. The bug is that this failure mode never reaches that machinery.
- **Frequency, measured, not guessed:** 2 hangs across 19 collections at
  `PIXIESET_CONCURRENCY=8`. Whether the default of 4 avoids it is UNTESTED — there
  is no hang at 4 to compare against, only the absence of prior reports, and
  `ebayheadshots-3` (1,991 photos) hung while much larger collections did not, so
  size is not the driver either.

## 113 — Five confident diagnoses died against measurement; the durable record killed all of them (2026-09-01)

Mason forwarded two `face-cluster … statement timeout (57014)` alerts and asked
"this expected?" One failing event had 2,410 images, the other **38**. A 38-image
event cannot time out on its own size, so the cost had to scale with something
else. Finding out which took five hypotheses, and **every single one was wrong**:

1. *"The faces load joins through `images`, so it scans archive-wide."*
   `EXPLAIN ANALYZE`: **0.653 ms**, index scan on `idx_images_event_id`, nested
   loop into `idx_faces_image_id`. A textbook plan.
2. *"`ORDER BY id LIMIT 1000` with a selective filter makes the planner walk the
   whole PK"* — the classic trap, and it would have been WORSE for small events,
   fitting the evidence perfectly. It wasn't happening.
3. *"An unindexed FK forces a full scan per person delete."* The FK was real and
   genuinely unindexed (`person_identity_suggestions.matched_person_id`, the only
   one of 7 without an index) — but that table is **396 rows / 376 kB**, and
   there were **zero** memberless persons to prune. A true finding that explained
   nothing.
4. *"Clustering re-writes faces that already have the right person."* No:
   `candidates = faces.filter(f => !f.personId)`. Already incremental.
5. *"HNSW makes the write path expensive."* True, and I measured it — 61.9 ms to
   rewrite 38 faces vs 0.66 ms to read them, ~94x. But 62 ms of work is not an
   8-second timeout, so it still did not explain the failure.

**`pg_stat_statements` answered in one query what five hypotheses could not:**

    INSERT INTO faces (…embedding…)   mean 490ms   max 8,574ms   1,955 calls
    SELECT faces for one event        mean 838ms   max 7,633ms     498 calls
    UPDATE faces.person_id            mean  15ms   max 2,157ms  20,025 calls

The read I had benchmarked at **0.66 ms** averages **838 ms in production** —
I was optimistic by ~1000x. The bulk migration inserts faces continuously into a
72 MB HNSW index, so *every* statement touching `faces` is slow. Clustering was
the victim, not the cause.

- **A local benchmark measures an idle database, which is the one state that
  never matters.** `EXPLAIN ANALYZE` at a quiet moment is a lower bound, not a
  prediction. When a thing fails intermittently under load, the question is not
  "how fast is this query" but "how fast was it *when it failed*" — and
  `pg_stat_statements` records exactly that. **Reach for it FIRST**, before
  reading code, before EXPLAIN. It cost one query and would have skipped all five
  dead ends.
- **An alert names the victim, not the cause.** Face clustering did nothing
  wrong; it was the statement unlucky enough to be running when the table was
  saturated. Before fixing the thing that is failing, check whether it is merely
  the smallest thing sharing a resource with the real load.
- **A true finding that explains nothing is still a distraction.** The missing FK
  index (#3) was a genuine defect and I nearly stopped there, because "found a
  missing index" *feels* like a diagnosis. Confirm the finding accounts for the
  MAGNITUDE observed — 396 rows cannot produce 8 seconds — before believing it.
  Fixed it anyway as migration 075, and said plainly it was not the cause.
- **A web timeout applied to batch work manufactures false failures.** PostgREST
  switches roles per request but `service_role` had NO rolconfig, so background
  Inngest jobs silently inherited `authenticator`'s 8s — a budget sized for a
  page load. Migration 074 gives it 15s; `anon` (3s) and `authenticated` (8s) are
  untouched, so guests keep the tighter cap.
- **`ALTER ROLE … SET` binds at LOGIN, and PostgREST logs in as `authenticator`
  then switches role — so the setting is not self-evidently in force.** Reading
  `pg_db_role_setting` only proves the row exists. Verified through the real
  client instead (`scripts/triage/timeout-probe.ts`): service_role 15s, anon 3s.
  PostgREST does apply them; that was a fact to establish, not assume.
- **Two probes lied in the same session, both by returning a clean-looking
  answer.** `activity_log` has no search/selfie action at all, so
  `action ilike '%selfie%'` returned **0** — which reads exactly like "nobody uses
  selfie search" and nearly justified dropping the HNSW index on live galleries.
  Enumerating the real `action` values took one query. Then a hand-rolled JSON
  parser printed "**0 FKs, 0 unindexed**" for a query that returns 7 rows. Same
  rule twice: **a zero from a filter you guessed at is a broken probe until the
  vocabulary is confirmed.**
- **What was NOT done, and why:** dropping the HNSW index during bulk load is the
  real speed lever (it rebuilds in ~21s) but degrades guest selfie search on live
  galleries, and search is not instrumented, so the blast radius is unmeasurable.
  Offered as an option, not taken. **If these alerts return at 15s, the answer is
  not another raise** — it is the HNSW write cost itself.

## 114 — The disk hit 0 bytes, and every safeguard failed in the same direction (2026-09-02)

The mini reached **0 bytes free**. Not "low" — zero. The Bash tool could not
create its own output file, so I had no shell at all; screen control was denied;
the two other Claude sessions on the box were dead the same way. The machine was
reachable only by `ssh` over Tailscale, and Mason was out of town. 106 GB of
Pixieset archives for 19 collections sat in `verified/` while the queue called
every one of them `ingested`.

Four independent mechanisms had to fail together, and **every one failed toward
silence**:

1. **An irreversible commit ran before the check that justified it.**
   `markIngested()` (which makes `--next` skip a collection forever) ran BEFORE
   `verifyLanded()` (a network call, against the same database that was timing
   out under HNSW write load — lesson 113, same week, same root). Every throw in
   that window stranded one archive with nothing left that would revisit it.
   **Order the irreversible step LAST.** Verify → mark → release. A crash then
   costs one wasted pass instead of one permanently leaked archive, and costs
   nothing extra because the ingest is idempotent by (event, original_filename).
2. **The cleanup lived on the path that requires work to be possible.** The
   disk check and snapshot thinning ran only AFTER a successful ingest. With the
   disk full nothing could ingest, so the loop took the "nothing staged" branch
   and `continue`d — skipping the only code that frees space. **Low disk disabled
   the fix for low disk.** This is the 2026-08-18 busy-loop lesson wearing new
   clothes: *every branch must sleep or break* became *every branch must also
   reclaim*. **Anything that recovers from a bad state must run on the pass that
   does no work, or it cannot recover from the state where no work is possible.**
3. **The floor guarded the wrong resource.** `PIXIESET_MIN_FREE_GB=60` fired
   correctly and stopped DOWNLOADS at 45 GB. Downloads were not what was still
   consuming the volume — already-ingested archives and hourly APFS snapshots
   were. **A limit that governs one consumer reads as protection against all of
   them.** Name what a threshold actually gates.
4. **The watchdog shared fate with what it watched.** `stall-check.ts` exists to
   email when the migration loses its pulse. It launches as `npx tsx`, npm writes
   to `~/.npm/_cacache`, so it died with `ENOSPC` every hour and sent nothing.
   **A check for condition X must not depend on X being false.** Its replacement
   (`disk-guard.sh`) is df + awk + curl, on its OWN launchd agent, and its
   throttle fails OPEN. **A silent watchdog is indistinguishable from a healthy
   system** — which is why Mason found this by noticing his machine was broken.

Also learned, in the cleanup:

- **`unzip -Z1` renders any unprintable byte as `?`.** `NaniNa'ope_….jpg` came
  back as `NaniNa???ope_….jpg` and could never match the UTF-8 name in the
  database: **31 false "missing files" on one collection, 0 after switching to a
  listing that decodes per the ZIP spec** (Python's `zipfile`; `bsdtar` merely
  octal-escapes the same bytes). Third instance of this exact family after the
  `[R]` glob bug — **a `?` in a zip listing stands in for bytes, not a
  character.** It was gating a DELETE.
- **The same delete-gating check paged without `ORDER BY`** — lesson 88, in the
  one place where a skipped row reads as a missing photo.
- **Both of those failed CLOSED, which is why this was 39 GB stranded and not
  data loss.** Build the asymmetry deliberately: a false alarm costs one
  redundant copy, a false all-clear costs the originals. The sweep still keeps
  `kinexionslasvegas` today — 8 files genuinely absent from the event — and that
  is the guard working, not a bug.
- **I generated three broken probes in an hour and caught each only by checking
  the vocabulary:** `action ilike '%selfie%'` returned 0 because `activity_log`
  has no search action at all (this nearly justified dropping a live index); a
  queue lookup keyed by slug returned "NOT IN QUEUE" for all 19 because the file
  is keyed by numeric id; and `tail -1` on pretty-printed JSON silently sliced
  every row off, printing 19 confident zeros. **A uniform result across every
  row is the signature of a broken probe, not a finding.**
- **`tmutil thinlocalsnapshots` printed "Thinned local snapshots:" with an empty
  list** — it thinned nothing, and reads as success at a glance. Diagnosis-wise
  that was the useful negative: it proved the space was real files.

## 115 — A popover that waits on a GPU cold start, and an exclusion nobody could see (2026-09-02)

Mason tagged three crew faces on an SPS import review and watched three
panels sit on "Finding the face…" — 12s, 17s, 24s. The same morning: "None
of the AI images imported either — this is a problem."

**The delay was never the search.** The usage ledger had the answer in one
query: warm tags 0.6–1.4s, cold tags 23–44s. The face save runs on the Modal
container that also indexes events, which loads three models on start and
was reclaimed after **120 seconds** idle — so any tag after a pause between
picks paid the full load, and three picks in a row paid it three times over.
- **Measure the ledger before redesigning the UI.** `usage_events` already
  timed every call. The bimodal distribution IS the diagnosis; no code read
  needed to know it was a cold start.
- **Never make a popover wait on a request that can take 40 seconds.** The
  pick is the intent; close on the pick, uncheck the tile at once, and put the
  receipt ON THE TILE ("Moved to crew photos · Joey") where it survives
  scrolling. Failure re-checks the tile and offers Retry — no face saved means
  the frame has no reason to go.
- **Warm the thing while the person is doing something else.** The review
  fires `/api/crew/faces/warm` on open, and the idle window is now 600s. Idle
  T4 time is cents; a person waiting is not.
- **A receipt at 30% opacity is not a receipt.** The dim moved from the tile
  wrapper onto the toggle so the chip stays legible on an unchecked tile.

**The AI exclusion was working exactly as specified**, and that was the
problem: the 2026-08-11 spec dropped renders as "generated renders with no
camera file behind them", the review grid showed the 147 captures, and
nothing on screen said what was missing. A booth event is precisely where
the renders are the shared images.
- **A deliberate exclusion must be VISIBLE at the point of use**, or it reads
  as a bug the day someone wants the excluded thing. The header now says
  "· includes N AI renders"; the tiles are badged AI.
- **Keep provenance as data when reversing an exclusion.** Mason chose to
  index renders like any photo, with the synthetic-face risk on the table.
  `images.sps_source_image_id` is the one filter if that changes — never the
  "(AI) " filename prefix, which is a naming convention (and which
  `parseFilename` now strips, or People mints "(AI) Justin Smith" as a
  second person).
- **The extension follows the BYTES, and both labels were wrong.** SPS's
  render row says `image/webp` and names the file `.jpg`; I built a rename
  off the row (`.jpg` → `.webp`) and only the pre-push probe of the actual
  object (`ff d8 ff`, a JPEG) showed the rename would have mislabelled a
  correct file. `sniffImageMime` now reads the magic number and outranks
  both the row and the name; `extensionForMime` follows it. When two labels
  disagree, fetch twelve bytes before believing either.

## 116 — A bare text field beside a registry is a duplicate-row factory (2026-09-02)

The gig confirm card's "someone else worked this" field was name-only by
design (an email and a city there turn a one-line addition into a form), and
apply-gig created a crew row for whatever was typed. Mason typed "michael"
for someone already on the roster: *"No autocomplete on Crew?!?"* The
duplicate would have carried none of his history, ratings or face.
- **If a field's value can name something that already exists, it reads that
  registry first.** Suggestions from the roster, regulars first, alumni
  labelled, people already on the card excluded, and "Add … as someone new"
  only when the name is nobody's. Same shape as the venue and client pickers,
  which already did this — the crew field was the odd one out.
- **The server matches too.** `crewNameKey` (case, spacing, punctuation and
  accents folded) links a bare typed name to the roster row it belongs to
  before any insert. A picker is a courtesy; the backstop is the invariant.
- **One roster copy per page.** The face tag on the import grid kept its own
  module cache of `/api/crew`; it now reads the shared registry. Two caches
  of one list is how a person added in one control is missing from the next.

## 117 — A dedupe that never asks "is there anything to dedupe?" collapses to one (2026-09-02)

Mason chose Mosaic on Core SJC and got a single photo beside the logo. Rows,
source, logo — nothing on the panel moved it. `dedupeStackLeads` grouped by
person stack unconditionally, and `buildStacks` groups by whatever a filename
parses to: every file of the booth export parses to "Google Booth", so 287
photos were one group and the mosaic drew one lead. Camera-named events
("IMG_…" all key to "img") and the dozens of archive events sitting at 80%+
under one bogus label ("2Dudes WF", "MBA", "Bay, Alarm") had been collapsing
the same way, unnoticed.
- **A grouping step needs the same gate as the feature that shows groups.**
  The grids asked `detectStackable` before stacking; the cover, the crossfade
  and the gallery's single-person title did not. Three surfaces reading one
  grouping function with only one of them gated is how the same bug ships
  three times.
- **A "single stack covering everything" is two different facts**: one
  person's sitting, or a set with no people in its names at all. Only the
  stackability verdict tells them apart; the group count never can.
- **The tell was on the panel**: a control that changes nothing (rows, source)
  means the input to the layout is degenerate, not the layout. Check the pool
  size before the geometry.

## 118 — The obvious discriminator was wrong, and only the measurement said so (2026-09-02)

"Don't let 'Google Booth' be a person." The rule that fixes it is a per-event
share test: a name covering ≥10% of an event with ≥100 photos labels the
event (0.5 at first; "eBayHR" at 19% moved it). Measured before choosing,
every one of the 79 archive pairs it catches is a label — but two of them, "Haley Neil" and "Mason, Tang", READ like
people, and my first instinct was to rescue them with faces: a real sitting
is one face, a booth is hundreds. The face data killed that in one query:
their events hold 271 and 39 clusters (couples' and party names), and on
genuine label events a photographer or host makes the top cluster large
anyway ("2Dudes LIB": one cluster with 78% of the labelled frames).
- **Measure the discriminator against the real candidates before building
  on it.** A signal that is right in the abstract can be wrong on this data
  in both directions; one SQL join settled it for the cost of a minute.
- **A name that reads like a person is not evidence of a person.** The
  two "people" the share rule would have dropped were labels too.
- **Per event, not global.** "Grace" labels a school day and is a real Grace
  elsewhere; a dominant name loses only the event it dominates.
- Pre-existing and left alone: single-word people ("Nachi", 48 frames) have
  never been on /people — the two-word rule, not this change.
- Addendum, same day: Mason chose to admit single-word people with guardrails
  (letters, ≥3, not shouted, not a gallery word, ≤60 frames per event) over
  keeping the two-word rule, on the reasoning that a wrong card is visible and
  one click to fix, while a missing person is invisible. 3,298 → 3,743 people.

## 119 — A refetch that overwrites editor state races every debounced save (2026-09-02)

"Use cover" kept switching itself off after picking Mosaic. The Design
panel saves on a 600ms debounce and `fetchEvent` wrote the server's settings
into page state on EVERY refetch — live upload events, section changes. A
refresh landing inside the debounce window put the server's stale copy back
over the toggle before the save went out, and the next click saved the stale
copy for real. Mason hit it "a number of times".
- **Server state is a seed, not a source, once a human is editing it.** Seed
  local state on first load; after that the page's own state is the truth and
  every editor writes through it. A refetch that clobbers is a race with
  every debounce on the page, and it fails silently in the user's hands.
- **The tell:** a control that "un-does itself" seconds after a click, on a
  page with any background refresh. Look for the refetch before the control.

## 120 — DESC sorts NULLs first, and the probe read as "no matches" (2026-09-02)

Ranking every face in HR Florida by similarity to Francisca's, the top 25
came back `sim: null` — which reads exactly like "her embedding is missing"
or "nothing matches". Postgres puts NULLs FIRST on a descending sort, and 500
of 5,005 faces had no embedding. `ORDER BY sim DESC NULLS LAST` found her
day-two frames at 0.74–0.84 under another name. A probe whose empty result is
plausible is the "empty poll is a broken probe" rule again: filter or order
the nulls out before believing the top of a ranking.

## 121 — A preview that refetches the world on every tweak (2026-09-02)

The Design panel's live preview reloaded its iframe after every setting
change: 600ms save debounce, 1.2s more, then a full preview page — event,
profile, 4,478 image rows with three signed URLs each, every section link,
a complete grid render — before the mosaic laid out again, and the route was
`no-store`. Mason, moving one slider: "it takes seconds to reload after
every tiny adjustment… is it re-pulling images every time?"
- **Push state into a loaded surface; refetch only what only the server can
  mint.** The settings→gallery mapping was pure apart from two signed URLs.
  Split the pure part out (`gallery-fields.ts`), post settings into the
  iframe, and let it re-render from the payload it holds. Reload only for a
  new photo or logo file, which needs a signed URL.
- **"Changes appear after saving" is a design smell, not a caption.** A
  preview that lags its controls by seconds trains the user to stop
  adjusting. If the label has to explain the delay, remove the delay.
- The same shape lived in lesson 119 (a refetch clobbering local state);
  both come from treating the server as the only source once a human is
  editing on the client.

## 122 — A `|| "pro"` on an entitlement column is a grant, not a default (2026-09-05)

The Stripe webhook resolved `plan` with `planFromPriceId(priceId)?.plan || "pro"`
in both writers. The map is built from six `STRIPE_PRICE_*` env vars, so a
deploy missing its env, or any recurring price the map did not know, would
have entitled the second-most-expensive tier — silently, with a 200 to Stripe
and no `system_errors` row. It never fired in production (three subscription
rows, all free), which is the only reason this is a lesson and not an incident.
- **A fallback on a column that grants something is a grant.** `|| "pro"`
  reads as a harmless default because `"pro"` is a plausible value. Ask what
  the column DOES: `getPlanLimits(plan)` is the entitlement, so the default was
  "when unsure, give them 750 GB and proofing." Prefer a visible gap (write
  nothing, alert, let the paying customer see "free" and complain) to a
  plausible value nobody will ever question.
- **A webhook's status code is a message to a retry queue, and the two
  failure kinds want opposite answers.** A price not in the map is permanent:
  200 with an `ignored` reason, or Stripe retries for three days. No price map
  at all is the deployment broken: 500, so Stripe retries once the env is
  fixed and the dashboard shows the endpoint failing. The old catch returned
  200 on ANY handler error "to prevent retrying" — which dropped the event, and
  a dropped `checkout.session.completed` is a customer who paid and got nothing.
- **Look for the second writer, and for the door.** The same `|| "pro"` sat in
  `customer.subscription.updated`; and checkout accepted any `priceId` from the
  browser, so the unmapped price could be minted on purpose. Fixing the webhook
  alone would have left both.
- **Build a lookup from configured values only, in a Map.** The old object had
  the key `""` for every unset env var, and `map["constructor"]` on a plain
  object is a truthy Function. Neither was reachable today; both were one
  refactor away.

## 123 — A deferral that does not move the cursor is a livelock, and "requested" is not "arrived" (2026-09-08)

The STARVED email arrived after the migration had done nothing for 38 hours.
Both causes were silent, and the second one had been quietly losing photos for a
week before the first one stopped everything.

**The livelock.** The download extension picks its next collection as *the first
job not in `done`*. A password-gated collection with no password armed is
deliberately NOT put in `done` — retiring it would silently kill all 282 gated
collections in one unarmed run — but nothing skipped it either, so it came back
to position 0 on every wake-up. `sjcbubblebash-2026` was requested and deferred
**104 times over 32 hours** while 1,191 collections behind it were never
reached. The file's own header documents this exact livelock for
`apannualconferenceblue` (a permanent 404) and fixes it with an attempt counter
— on the failure path only. **Fixing one instance of a failure mode does not
retire the failure mode**; write the invariant as a test, not as a comment.

- **Deferring is a two-part rule and both parts are load-bearing:** skip it when
  choosing the head, AND put it back when the reason to defer goes away (here,
  `arm`). Skipping alone converts a livelock into a silent omission, which is
  worse — it looks like progress.
- **"Queue drained" and "everything left is gated" must not share a message.**
  The first reads as a finished migration.

**Requested ≠ arrived.** `done` was written the moment
`chrome.downloads.download()` accepted a URL. When the mini filled up on
2026-09-01/02, Chrome interrupted the transfers and five collections — 14,516
photos, including one of 8,518 and one of 5,314 — left the queue with no bytes
on disk. Three produced no file at all; two left half a part-set that
`watch.mjs` will wait on **forever**, because the watcher only stages a complete
set and has no timeout. The migration ledger still read `queued`, so no surface
anywhere disagreed with itself.

- **Confirm the effect, never the acceptance of the request.** The downloads are
  now held in `inflight` and confirmed `complete` per id; interrupted, timed out
  and *"Chrome has forgotten this id"* are all failures, because **"I cannot
  prove it arrived" and "it arrived" must never collapse into one answer**.
- **The alert pointed at the wrong person.** STARVED still said "that needs
  Chrome pointed at Pixieset, which is a Mason job" — true until 2026-08-31,
  when the extension took the job over. **An alert whose remedy has been
  automated is now misdirection**, and it costs the reader the one thing an
  alert is for. It now names the popup and the four known causes.
- **The evidence was in the extension's own log the whole time** — the same slug,
  every 20 minutes, 104 times. Nothing reads that log but a human opening a
  popup. A "never happened" counter is the cheapest probe there is (lesson 92's
  `grep -c idling`), and its mirror — *the same thing happening over and over* —
  is just as cheap and just as unread.

## 124 — A pipeline that only carries good news cannot report a loss (2026-09-08)

Follow-on from 123, and the reason that bug could hide for a week.

Every stage of the Pixieset migration was evidence-driven and every piece of
evidence was POSITIVE: a ZIP appears in `~/Downloads`, so the watcher verifies
it and the ledger advances. Nothing anywhere carried the other answer. When the
downloader gave a collection up — deleted on Pixieset, downloads switched off,
password refused, three failed attempts — it recorded that in a 60-line
in-memory log that nothing reads unless a human opens a popup, and `queue.json`
went on saying `queued` for work that had permanently left the queue.

**A missing collection and an unstarted one were the same row.** That is what
made five lost galleries invisible: not an error anybody swallowed, but a shape
of record with no way to express failure.

- **Give the negative outcome a channel with the same durability as the positive
  one.** A retirement now writes a small JSON beacon into the directory the
  watcher already sweeps; it lands in the ledger as `failed` with a reason, and
  the file is filed rather than deleted. No new transport, no new daemon — the
  cheapest possible path was the one already running.
- **Identity goes in the body, never only in the filename.** Chrome dedupes a
  repeat as `… (1).json`, and a parser reading the name would have lost the
  slug — the identical trap the ZIP name parser was written for. Fixing one
  instance of a failure mode does not retire the failure mode (123 again).
- **The stronger evidence must win, and the check must re-run on fresh data.**
  A beacon for a collection that is already `verified` or `ingested` is filed
  and ignored: bytes on disk outrank a claim in a file, and obeying it would
  walk the ledger backwards over real photos. Verified live, on an ingested
  collection, by writing a beacon on purpose and confirming nothing moved.
- **A guard that fails to fire must be loud.** The beacon writer confirms the
  file actually landed and shouts in the log if it did not — a beacon that
  silently does not arrive is precisely the failure it exists to end.
- **Backfill is part of shipping it.** The five collections lost on 2026-09-01/02
  got beacons by hand, so the ledger stopped claiming they were untouched:
  1,212 queued → 1,207 queued and 10 failed. A mechanism that only tells the
  truth about the future leaves the existing lie in place.

## 125 — The backup had been refusing to push for 26 nights, and the refusal was correct (2026-09-08)

Asked to back up `queue.json` nightly — it is gitignored, and its own header
calls it "the only record of what has already been downloaded" for a
1,371-collection migration. The obvious home was `machine-state`, a private
git-crypt repo with a nightly launchd sync. Before trusting it with anything, one
command: `launchctl list | grep machine-state` → **exit status 1**.

`machine-state` was **26 commits ahead of origin**. Its pre-push audit — which
verifies every tracked blob is encrypted — had been correctly refusing to push
since 2026-08-12, the exact day `~/.claude/rules` and friends became symlinks
into `claude-shared`. `rsync -a` preserves a symlink, so the repo tracked six
`120000` blobs holding path strings instead of the rules, skills, hooks and
CLAUDE.md they point at; git-crypt cannot encrypt a symlink, so the audit fired.
Fix: `rsync -aL`.

- **A guard that blocks correctly but reports only into a log is silence.** This
  one worked exactly as designed, every single night, and the outcome was
  identical to a job that had quietly died: no config, no memory, no 32 `.env`
  files off that Mac for a month. Anything that refuses to complete must reach a
  human on a channel they read, or be watched by something that does.
- **A daily commit proves the job RAN, never that it SUCCEEDED.** `git log`
  showed a tidy `sync 2026-09-07` and every day before it. The exit status and
  the ahead/behind count were the two cheap probes that told the truth, and
  neither was being read.
- **Anything that walks or copies `~/.claude` must dereference** — `find -L`,
  `ls -L`, `cp -RL`, `rsync -aL`. This is the THIRD instance of the same shape
  (`claude-memory-path` had it, `claude-repo-path` had it), which is the tell
  that it belongs in the rules file rather than in another lesson: it is now in
  `~/.claude/rules/multi-machine.md`.
- **Verify the vehicle before loading the cargo.** Adding the ledger to a job
  that had not pushed in a month would have produced a backup that existed only
  on the machine it was protecting against — and it would have LOOKED done.
- The independent check now exists: `stall-check.ts` gained an `UNBACKED`
  verdict that asks whether the ledger reached **origin**, not whether it was
  written or committed. Checked last, so it can never mask a pipeline stall —
  verified live, where a real `STARVED` correctly outranked a real missing
  backup in the same run.

## 126 — A silent log is not a stalled process, and I killed one to prove it (2026-09-08)

Twice tonight I read "no output" as "hung". Both times the durable record was
one query away and said otherwise.

The Pixieset ingest runs from a shell loop that pipes its output to a log. Node
buffers stdout when it is a pipe, so a working ingest writes nothing to that log
for minutes at a time. I saw a pass header, no lines after it, `0.38s` of CPU
across a long elapsed time, and no open sockets — and concluded it was wedged on
a promise that would never settle. I killed it.

Then I checked the database: **`PostmanSKO_2026` was gaining images, newest two
minutes old.** It was working the whole time. The process I had killed earlier
may well have been working too.

- **`ps` elapsed-vs-CPU does NOT distinguish an idle process from an I/O-bound
  one.** An uploader is *supposed* to sit at 0% CPU. The signature I trusted —
  hours elapsed, seconds of CPU — is exactly what a healthy upload looks like.
- **`lsof` showing no sockets is a SAMPLE, not a state.** Between HTTP requests
  there are no sockets; a single observation catches that gap and reads as dead.
- **The durable record for "is the ingest working" is the images table**, not the
  log, not `ps`, not `lsof`. `select ... where created_at > now() - interval`
  grouped by event answers it in one query and cannot be misread. I wrote that
  probe *after* killing the process; it should have been the first thing I ran.
  Same rule as lesson 92 — read the durable record before the code — and the
  same shape as "an empty poll result is a BROKEN probe", inverted: here the
  empty result was my probe being wrong, not the system.
- **Buffering is the specific mechanism, and it is worth fixing at the source.**
  A long-running job whose progress is only legible when it finishes cannot be
  supervised. `stdbuf -oL`, or the job flushing per collection, would have made
  the log honest.
- **I also mis-stated a count from a file listing**: `ls | wc -l` said 17 parts
  when there were 17 FILES and 16 distinct parts, two of them Chrome `(1)`
  duplicates. `ls | sed 's/.*download-//' | sort -V` was one pipe further and
  gave the real answer. A count of files is not a count of the things the files
  represent.

## 127 — The pipeline was never the bottleneck; the uplink was (2026-09-08)

A night of real bugs — a livelocked queue, retirement without arrival, no disk
floor — and every one of them was worth fixing. None of them is the constraint.

Measured on the mini: **downloads run at ~29 MB/s and uploads at ~97 KB/s.** A
300:1 asymmetry. Three independent observations agree (a 23 MB `git push` took 11
minutes, a 15 MB R2 probe did not finish in five, the ingest sampled at 97 KB/s),
and the durable cross-check settles it: **0.44 TB ingested over 25.4 days is 195
KB/s sustained.** The migration has run at roughly this rate since the day it
started.

- **The disk kept filling because of a RATE MISMATCH, not a bug.** The
  downloader can fill the volume ~300x faster than the ingest can drain it. That
  reframes the disk brake from a patch into the structural fix: it throttles the
  fast half to the slow half's pace, which is the only stable arrangement.
- **Cross-check a spot measurement against history before quoting it.** 97 KB/s
  over 20 seconds is a sample; 195 KB/s over 25 days of actual ingests is the
  durable record, and the two agreeing is what makes the conclusion safe to act
  on. Either alone would have been a guess — and the estimate that matters here
  (~4.9 TB remaining, 9 months to 1.6 years) is exactly the kind of number that
  gets quoted back as fact.
- **Check the whole path before blaming a layer.** Wi-Fi looked like the obvious
  culprit for an always-on machine — and it is 802.11ax at −18 dBm with a 1200
  Mbps link rate. Syncthing looked like a competitor for the uplink, and a
  10-second delta showed 9 KB. Both exonerated by one command each; the lifetime
  byte totals I first read would have convicted Syncthing.
- **Ask what the constraint IS before optimising anything else.** Every hour
  tonight went into the pipeline. The one number that decides when this
  migration finishes was ten minutes of measurement away.
- **And the probe stole from the thing it was measuring.** Three 5 MB PUTs took
  564s, 325s and 272s — 13 KB/s — because they ran alongside the ingest on the
  same saturated uplink. Their sum with the ingest's 97 KB/s is ~110 KB/s, which
  is the real aggregate, so the measurement was still usable. But for ~20 minutes
  my diagnostic was competing with production for the scarce resource: lesson
  104's rule ("diagnostic traffic spends the SAME budget as production traffic")
  applies to bandwidth exactly as it does to a rate-limited host. Measure a
  saturated link by sampling the EXISTING traffic, not by adding more.

## 128 — Ethernet fixed it, and my "self-limited ingest" reading was a windowing artifact (2026-09-08)

Mason plugged the mini into a hard line. The correction to lesson 127 matters
more than the confirmation:

| | Wi-Fi | Ethernet |
|---|---|---|
| 2 MB R2 PUT | (5 MB took 272–564s) | **0.5s — 30.7 Mbps** |
| ingest | ~97 KB/s | **1.5 MB/s, ~1 image/second** |
| remaining ~4.9 TB | 9 months–1.6 years | **~3–6 weeks** |

The Wi-Fi radio was never the problem — 802.11ax, −18 dBm, 1200 Mbps link rate —
so the limit sat between the access point and the internet. A perfect local link
can still deliver under 1 Mbps upstream, and every layer above it looks broken.

- **A rolling-window count is not a rate, and it reads as a stall.** My probe
  counted "images created in the last 90 minutes". While the ingest ran at ONE
  PER SECOND, that number moved 126 → 127 in two minutes, because rows aged out
  of the window as fast as new ones arrived. I concluded the ingest was
  self-limited on a fast link and went looking for a bug in it. `count(*) where
  event_id = …`, sampled twice with a real gap, gave 91 images in 91 seconds
  immediately. **A window is a filter; a rate needs two counts and a clock.**
- **That is three wrong readings of the same subsystem in one night** — hung,
  then slow, then self-limited — every one from a probe I trusted over the
  durable record. The pattern is not carelessness about any single probe; it is
  that I kept choosing the convenient surface (log, `ps`, a windowed query) over
  the one that defines the fact (rows in the table).
- **Exonerate cheaply, in order.** unzip: 32 ms per entry across five reads. R2:
  30 Mbps. Supabase: 66–204 ms, and 1.7 s for the documented HNSW `faces` count.
  Each one command, each ruling out a layer, and together they said the fast path
  was fine — which was the evidence the link had already been fixed.
- **Correct the record when the cause moves.** Lesson 127 and the project memory
  both asserted "the migration is upload-bound at 100–200 KB/s". True on Wi-Fi,
  stale within the hour. A memory that survives its cause is worse than none.

## 129 — I regexed a binary store four times and it lied to me every time (2026-09-09)

Reading the download extension's `chrome.storage.local` state, I wrote a regex
over the raw LevelDB bytes: find the newest `lastTickAt`, then search backwards
for `"repairs":[` and friends. It produced four wrong answers in two days, each
of which sent me somewhere useless:

- a 400 KB lookback window **spans several stored records**, so "the newest
  state" returned an older record's `repairs`, `done` or `log`;
- **one tick saves more than once**, and taking the first record with the newest
  timestamp returns the earliest of the ties — missing everything the tick did
  after its first save;
- the last of these had me concluding a tick had logged NOTHING, which is
  impossible on any code path, and hunting a hang in a `fetch` with no timeout.
  The line was there the whole time.

The fix was 25 lines: a LevelDB write-ahead log is 32 KB **blocks** of records,
each with a 7-byte header (crc, length, type), and a record may be split across
blocks as FIRST/MIDDLE/LAST fragments. Strip the headers, rejoin the fragments,
`JSON.parse`. No guessing. `scripts/triage/px-state.mjs`.

- **When a probe surprises you, suspect the probe before the system** — and when
  it surprises you twice, stop using it. I kept patching the regex (wider
  window, `>=` instead of `>`, nearest-before instead of first) rather than
  admitting the approach could not be made correct. Each patch made it wrong in
  a new way.
- **"That output is impossible" is information.** A tick with no log line cannot
  happen; every branch notes. That should have indicted the reader immediately
  instead of sending me into the code.
- **A format with a spec deserves a parser, not a pattern.** Regex over a binary
  container is a guess that looks like a measurement, which is the worst kind.
- The parser prints named fields only, because the same blob holds 282 of
  Mason's clients' gallery passwords — see [[secrets-handling]].

## 130 — A throwaway probe took down two production deploys (2026-09-09)

Mason got a Vercel "production deployment failed" notice. The cause was
`scripts/triage/db-latency.ts`, an 18-line latency probe committed the night
before: its `time()` helper typed the callback as `() => Promise<unknown>`, and
a Supabase query builder is a *thenable* (it has `.then`) but not a `Promise`
(no `.catch`, no `.finally`). `next build` typechecks everything `tsconfig`
includes, and `include` is `**/*.ts` — so `scripts/` is part of the production
gate, and the next commit (`162fe53`, the LevelDB parser) inherited the break.
Two red deploys; prod kept serving `3d8bdfa` because Vercel holds the last good
build. Fix: `PromiseLike<unknown>`. One character class of bug, one line.

- **The probe was never built.** It was run with `npx tsx`, which strips types
  and does not check them (same fact as the "vitest does not typecheck" rule in
  `ship-discipline.md`). The ONLY thing that ever typechecked it was Vercel, at
  the moment it mattered most. **Before committing anything under `scripts/`,
  run `npx tsc --noEmit` — 3 seconds here, 164 triage files included.**
- **Nothing runtime was in the failed deploys** (`git diff --stat <last-good>..HEAD
  -- src/` was empty), which is also what made the fix safe to push without the
  live-event check: the app that shipped is byte-equivalent to the one serving.
  Check that diff before deciding how careful a recovery push needs to be.
- **The "73 uncommitted" at session start was 14-behind, not 73-dirty** — the
  `multi-machine.md` phantom set again. After `git reset --mixed origin/main`,
  one real modified file remained. Run the ahead/behind count before reading
  `git status` in any session that opens with a big number.
- **Decided (Mason, same day): a versioned pre-push hook runs `tsc --noEmit`.**
  `scripts/git-hooks/pre-push`, wired by `npm run hooks:install` (sets
  `core.hooksPath`; per clone, because hooks never sync — see
  `multi-machine.md`). Excluding `scripts/` from tsconfig was the other option
  and was rejected: this build is the only type check a probe ever gets, and
  a probe filtering on a renamed column should fail loudly, not at runtime.
  Negative-tested before trusting it: a planted `const n: number = "x"` in
  `scripts/triage/` refused `git push --dry-run` with exit 1; removed, the
  same push passed. A guard that has not been seen to fail is a belief.
- **Trap found while shipping the hook: `core.fileMode` is `false` in this
  repo** (set to hide Syncthing mode-bit noise), so `chmod +x` on disk changed
  nothing in git and the first commit recorded the hook as `100644`. Git
  silently SKIPS a non-executable hook — a fresh clone would have had a guard
  that never ran, failing open. `git update-index --chmod=+x <file>` sets the
  bit in the index regardless of fileMode; `hooks:install` also chmods, belt
  and braces. **After committing any script that must execute, read
  `git ls-tree HEAD <path>` and expect `100755`** — `ls -l` reports the disk,
  not the commit. And `git commit --amend -- <path>` does NOT carry a staged
  mode change for another path; check the committed tree, not the index.
- **Addendum 2026-09-11: the hook checked the wrong tree.** It ran `tsc` in
  the working tree, but Vercel builds the pushed COMMIT, so the hook answered
  a different question and got it wrong in both directions. Observed: another
  session's uncommitted edits (`PersonSpotlight.tsx`, an untracked
  `exclude.ts`) failed tsc and refused a clean scripts-only push. The inverse
  is worse because it is silent: an uncommitted fix lets the broken commit it
  fixes go out, which is the one thing the hook exists to stop. Both were
  reproduced with the old hook against a local bare remote: it refused a
  clean commit over an untracked broken file, and it ACCEPTED a commit with a
  planted type error while the working tree held the fix. The hook now checks
  each pushed tip in a throwaway `git worktree add --detach` under `$TMPDIR`,
  with `node_modules` linked in (unlinked before removal, never walked), and
  runs `next typegen` first so the gitignored `.next/types` route checks that
  `next build` runs are included. The old hook only got those when a dev
  server had happened to leave `.next` behind. A cold tsc there takes ~8s, not
  3: the 3s figure was the incremental cache. The same day, Mason chose to
  add lint: `next build` fails on ESLint errors too, which is what broke the
  2026-05-30 deploy, so `next lint --quiet` now runs in the background beside
  tsc. The total is ~9s. It was negative-tested with a committed `any`, which
  type-checks clean and fails only lint. **A guard must check the
  artifact that ships, not the directory you happen to be standing in.** It
  is the same shape as "assert on the published payload, not the source"
  (`ship-discipline.md`).
- **Rollout trap: `core.hooksPath` is absolute in this clone**, so every
  worktree runs the MAIN checkout's working-tree copy of the hook. Pushing a
  hook change does not arm it; the main checkout pulling it does. Also, the
  zsh refspec trap bit during testing: `"$c:refs/heads/x"` became
  `…efs/heads/x`. Brace it as `"${c}:refs/…"`.

## 131 — One R2 call with no timeout froze a whole collection for two hours (2026-09-09)

The stall checker emailed STUCK: 5 collections staged, oldest waiting 4.2h,
last completion 1.8h ago, agents up, **0 passes and 0 idles in the last hour**.
The durable record (`images`) said Docusign // Feb 2025 had 2,792 of 2,834 rows,
all complete, all thumbnailed, newest 65 minutes old, no share minted. On the
mini: the ingest process at 1h57m elapsed, **0.0% CPU, 69 MB resident, exactly
one ESTABLISHED socket** — to 172.64.66.1, which `dig` resolved as the R2
endpoint. One PUT on a dead connection, waiting forever, and because the four
upload workers are awaited by a single `Promise.all`, that one call held the
entire run: no summary, no publish, no `markIngested`, no next pass.

- **Neither R2 client set a timeout, and neither did the Supabase or Inngest
  calls.** The AWS SDK's default is to wait indefinitely. Fix:
  `requestHandler: { connectionTimeout: 10_000, requestTimeout: 120_000 }` on
  both `S3Client`s (`requestTimeout` is socket IDLE time, so a moving transfer
  never trips it), a 90s `fetch` deadline on the ingest's Supabase client via
  the new `createServiceClient(options)` pass-through, and a 30s race around
  each `inngest.send`. A timeout is a retryable error to the SDK, so the cost
  of a dead socket is now one retry instead of one stalled migration.
  **Negative-tested** (`scripts/triage/r2-timeout-probe.ts`): a blackhole
  endpoint rejects at 10.0s with `TimeoutError`; a real HEAD still answers in
  205ms.
- **The ingest log is silent by DESIGN during a run.** `ingest-loop.sh` does
  `out=$(npx tsx … 2>&1)` and echoes it only when the child exits, so a
  two-hour run shows nothing in `ingest.log` however much it printed. Lesson
  126 ("a silent log is not a stalled process") is therefore not a heuristic
  here, it is a fact of the plumbing — **read the images table, then `ps` and
  `lsof -i` on the process; never the log.** `0.0% CPU + one socket` is the
  hung-call signature; `0.0% CPU + many sockets` is just a network-bound run.
- **`0 passes in the last hour` was the load-bearing line of the email.** A
  pass logs at its START, so zero passes with the agent up means one pass has
  been running the whole window. The stall checker got this right; the
  reaction should be "which call is it waiting on", not "is the ingest broken".
- **Any `Promise.all` over network calls inherits the timeout of its slowest
  member, and with no timeout that is forever.** Before awaiting a pool, name
  the deadline on each member.
- Mini is not reachable over ssh from the laptop; process-level facts there
  come through Mason's terminal. Ask for `ps -Ao pid,etime,%cpu,rss,command`
  and `lsof -nP -i -a -p <pid>` in the same breath — the second is what named
  the culprit.

## 132 — The server was on the wrong coast, and a gallery label had become 57 reference faces (2026-09-11)

Mason: the app is "loading quite slowly across most surfaces", and separately,
the suggestion tray was full of "Is this Weka SKO27?".

- **Every function ran in iad1 (Washington DC); the database is in us-west-2
  (Oregon).** There was no `vercel.json`, so Vercel's default won silently, and
  every sequential query on every page paid a cross-country round trip. One
  response header named it: `x-vercel-id: sfo1::iad1::…` (entry edge ::
  function region). Fix: `"regions": ["pdx1"]`, same price. Measured in
  Mason's browser, warm: dashboard 1.0–1.3s → 0.4–0.5s, an event page 0.6s →
  0.3s, `/api/events` 2.8–3.6s → 0.9s. **When everything
  is uniformly slow, check where the code runs relative to its database before
  profiling any one page** — it is one curl, and it explains a flat tax that no
  single-page profile will.
- **`pg_stat_statements` ordered by TOTAL time found the other one.** The /people
  index scan: 6,323 calls at a 925ms mean, ≈5,800s in all, the biggest consumer
  since February — ≈190 parallel OFFSET pages rebuilt on every visit, then every
  face presigned into a 40 MB page (57s end to end). Fixed with an R2 snapshot
  served stale-while-revalidate and faces signed on demand. Ordering by MEAN put
  backup and catalog queries first; total time is what users feel.
- **A junk-name rule applied at one READER is not applied.** The event-label
  rule (2026-09-02) lived only in the wall's index. The filename namer, a
  WRITER, kept stamping "Weka SKO27" on all 57 clusters of a gallery whose every
  file carries it; those clusters became reference faces; the engine offered
  the label 53 times. The wall looked clean, so it looked fixed — and "Not a
  person" wrote only the table the wall reads. **A filter for a class of junk
  belongs at the writer that mints it, and every consumer of that data gets
  listed before calling it done.** Same family as the NOT NULL DEFAULT rule:
  fixing a reader covers only the readers you looked at.
- **Measure in the user's browser, not from the laptop.** The laptop sits near
  the database (a 26s cold build); Mason's page was 57s because of a payload the
  laptop's script never downloaded.
- **A cache rebuild must be serialized per key, or it publishes pre-write
  data.** My first draft rebuilt the snapshot inside the request with `after()`
  and let concurrent callers join a build already running. The fresh-context
  reviewer found the hole: "Not a person" then Undo inside 26 seconds shares a
  build that read the exclusion, so the restored person stays off the wall until
  the next stale check. Rebuilds are now an Inngest job with concurrency 1 per
  user plus a debounce, and a store never overwrites a newer `builtat`. **Joining
  an in-flight job is only safe for callers that do not care about a write that
  happened after it started** — reads yes, write-triggered refreshes never.
- **An undo must record where its deletions came FROM, not just what it
  changed.** Verifying on production, the exclusion cleared 53 WEKA cards
  across five events and the undo restored all 57 labels and 57 reference
  faces exactly — and the cards never came back. The undo re-scanned only the
  event whose labels it restored; the five events that had held the cards
  were recorded nowhere once their rows were deleted. The notice's promise
  ("its suggestions return at the next scan") was true only for an event that
  happened to be re-clustered, which for a finished shoot is never. Fixed with
  `excluded_people.rescan_event_ids` (migration 078). Every unit check passed
  throughout; only a round trip through the real UI, followed by waiting for
  the thing the notice promised, could see it. Side effect worth knowing: the
  manual re-scan found Ironclad's last scan predated most confirms, and it
  gained ~70 real-name suggestions — a stale scan is invisible until it runs.

## 133 — Two guards that fail closed deadlocked the migration for 37 hours (2026-09-11)

A STARVED email. Nothing had crashed. The Chrome extension will not start a
collection under 80 GB free, and had logged "waiting for the ingest to drain"
every 20 minutes since 9/9 22:44 PT. The ingest had nothing to drain: its
release sweep was KEEPING 45 GB (ALIS, Kinexions, Okta SKO) it could not prove
safe to delete. Each guard was right on its own. Together they were a deadlock.

- **The 91 "missing" photos were two naming bugs, not loss.** 8 were Unicode
  normalization: `ö` as one code point (NFC) in the row, as `o` + a combining
  mark (NFD) in the ZIP. Same name, unequal strings. 83 had been STORED the way
  `unzip -Z1` prints them, one `?` per non-ASCII byte: `AndreasLo??cher`. The
  ingest's own comment documented that this listing garbles names (it is why `?`
  is left open as a wildcard for reads), and still used it as the name it
  RECORDED. The read path was right; the record was the listing. **911 rows
  across 15 events**, all feeding People, stacks, search and download filenames.
  Fix: read by unzip's spelling, record the zipfile-decoded name, and prove each
  pair (the real name must garble back to exactly what unzip printed).
- **Two parsers for one filename format drift.** `parseDownloadName` (watch.mjs)
  stripped Chrome's ` (1)` re-download suffix; `parseParts` (lib/archive.mjs) did
  not. A complete 8,518-photo Atlassian Expo set read as "part 1 of 1" fourteen
  times, failed as "parts disagree on total", and sat in quarantine: 47 GB of
  finished work, which the downloader then retired as "not ready".
- **A guard that fails closed still needs a voice.** The KEPT line was in
  ingest.log every five minutes for 37 hours. The STARVED email listed four
  causes and none was this one. It now prints what housekeeping is keeping and
  names the deadlock. When two safety mechanisms can wait on each other, the
  watcher over them must name the PAIR, not the symptom.
- **Repair by exact inverse, not by likeness.** My first probe paired names by
  an ASCII skeleton, which was enough to believe the photos had landed and not
  enough to write with. The repair accepts a row only when exactly one real name
  garbles to it byte for byte, logs old → new before the first write, and does a
  compare-and-set per row. 115 repaired, 0 ambiguous.
- **Negative-test the check you just "fixed".** After adding NFC normalization,
  the checker had to still FAIL ALIS (38 missing) until its names were repaired.
  Otherwise "normalizing" could have quietly been "loosening".
- **The pre-push hook type-checks the WORKING TREE, not the commit.** Another
  session's uncommitted People edits failed `tsc`, so the hook would refuse a
  clean commit. Pushed from a detached worktree at the commit instead, where the
  hook checks exactly what ships.

Rule: on STARVED, read the last `kept for review:` line and `du -sh
~/pixieset-staging/*` before anything else. A downloader waiting on disk plus
an ingest keeping bytes is a deadlock, and it is fixed at whichever guard is
wrong, never by deleting a kept archive by hand.

## 134 — A first name is not an identity, and a shared module broke the build (2026-09-11)

Mason, looking at the #1 and #2 cards on the Wall of Fame: "These are multiple
Alexes and Brandons… they are totally different people."

- **The index keyed identity on the name, and a name is not evidence of a
  person.** Measured before designing anything: across every identity spanning
  2+ events, comparing the faces filed under the name in each event, 34
  one-word cards and 13 FULL-name cards (two Jessica Johnsons, two Manish
  Patels) were several people. The obvious rule — "split one-word names" —
  would have been wrong both ways: squashed full names ("Linapatel") collide
  too, and 72 one-word names are genuinely one person. **Measure the evidence
  before choosing the rule; the rule that reads right is often the proxy.**
- **The reference library could not answer it, and I nearly assumed it
  could.** The auto-namer never names clusters with single names, so the
  centroids I reached for first did not exist for any Alex. The census used
  per-event solo-frame faces instead — and found no pair in the uncertain band
  at all, which is what made an automatic split defensible.
- **`tsc` passed a change that could not build.** `index-people.ts` is
  imported by a CLIENT page for its name helpers; the new split module
  imported the error reporter, which imports `next/headers`, which Next
  refuses in a browser bundle. Typecheck is clean on that; only `next build`
  sees the client/server boundary — and the pre-push hook runs only `tsc`.
  Fixed by injecting the reporter. **A module imported from both sides must
  take its server dependencies as parameters.**
- **I reused a table because it had the right shape, and it had the wrong
  meaning.** My first "re-join two split cards" stored alias rows on the cards'
  derived keys. The reviewer showed the alias table IS the name resolver — a
  card-key row folded every Alex filename into one card's key — and that
  derived keys move when photos land, orphaning the merge. Fixed with
  `person_split_links`, a pair of EVENTS under the name. **Store a human's
  decision against the most stable thing it is about (here, events), never
  against an id the system recomputes.**
- Found on the way: shoots imported twice (College Board // NASAI, Hilton)
  score 1.000 against themselves and quietly double every count they touch.

## 135 — The obvious fingerprint missed the duplicates that mattered, and I had the original backwards (2026-09-11)

Trimming shoots the Pixieset migration had re-imported (lesson 134's side
finding) went right, but only because two assumptions were measured before
anything was written.

- **The first scan keyed on (filename, bytes) and found 4 pairs. The real
  number was 8**, and it missed NASAI, the case that started it all. The
  migration renames files, so a filename key only sees the pairs where it
  didn't. Capture-second overlap found all of them. **Before trusting a
  duplicate detector, check it against the one case you already know is a
  duplicate** — here the known pair was missing from its first output, and
  that absence was the signal.
- **I assumed DAIS's shape (the migration copy is the curated one) and it was
  the reverse.** Here the ORIGINAL was the gallery delivered in June/July —
  views, favorites, crew — and the copy was the migration's. Created-at dates
  and share views settled it in one query. **A precedent tells you what
  questions to ask, not which answer to expect.**
- **Two directions, not one.** Coverage from A to B and from B to A separates
  "one shoot twice" (both ≈100%) from "a deliberate subset gallery" (one side
  100%, the other small). One-way coverage would have merged four client
  deliverables into their parent shoots.
- **Measure the bytes before deleting either side.** DAIS's copy was
  recompressed to 0.81x; these were 1.00x. The rule "keep the delivered one"
  was only safe because the check said the delivered one was not worse.
- **The root cause is upstream and still live**: the migration ingest does not
  ask whether a shoot already exists, with ~1,200 collections to go. Fixing the
  copies without fixing the writer is lesson 132's reader-vs-writer trap again.

## 136 — Every accented name was missing from /people, and the key had a second home in SQL (2026-09-11)

After the 911 garbled filenames were repaired (lesson 133), the rebuilt wall
showed "Brendan O’Gibney" but not "Cassandra Córdova", "Nicholas Muñoz" or
"Stephan Wächter".

- **An ASCII letter class is a silent filter.** `looksLikePersonName` required
  `[A-Za-z]` per word, so every accented person — 66 distinct name stems
  across 4,945 photos — failed the shape test and was simply not there. No
  error, no count anywhere. The same assumption lived in the siblings: the
  single-name test, the camel splitter (it cannot see the boundary in
  "TaísSales"), the stacks' comparison key, the auto-section person and
  initial tests (the person test also gates the face-cluster namer),
  `nameIsRejected`, and the spotlight's search token. **Fix the class, not the
  instance: grep every name heuristic for `[A-Za-z]`, `[a-z]`, `[A-Z]` before
  calling it done.** `src/lib/people/name-text.ts` is now the one home.
- **Shape and identity want different answers.** A shape test should see real
  letters (`\p{L}`, marks allowed, on NFC). A key should fold them away, so the
  composed "Córdova", a Mac export's decomposed "Co◌́rdova" (59 filenames
  arrive that way) and the plain "Cordova" are one person — the archive files
  Rodrigo Bretón under both "RodrigoBretón" (13) and "RodrigoBreton" (10).
- **The key had a second home, in SQL, and the brief did not list it.**
  `refresh_person_reference_centroids` minted `name_key` with the old
  `regexp_replace(lower(name), '[^a-z]', …)` and compared it against keys
  TypeScript wrote. Changing only the TS side would have made every accented
  exclusion stop reaching its reference faces, silently. **When you change a
  key, grep the migrations AND the live `pg_proc` for its other mints**
  (`prosrc like '%[^a-z]%'` found the one live function). Migration 081 adds
  `person_name_key()` as the SQL twin; `scripts/triage/name-key-parity.ts`
  compares the two on live data.
- **I made the exact mistake the parity check exists for, in my own draft.**
  The SQL `translate()` target string had one letter too many, which shifts
  every later mapping (Ħ→d, ı→n). Real names never contain those letters, so
  every data-driven check would have passed. Caught by counting; a unit test
  now parses the migration and compares its table with the TS one, and was
  negative-tested against two mutations. **A fold table is tested on its
  alphabet, never only on the data that happens to exist.**
- **Two narrowing filters were keyed on text an accent breaks.** The
  spotlight's `ilike` token stripped punctuation out of the MIDDLE of a word
  ("ONeill", "Crdova" — matching none of Molly O’Neill's or Cassandra
  Córdova's files), and "Not a person" narrowed clusters with a
  letters-of-the-key pattern that can never match "á". The token is now the
  longest run of plain letters, which every encoding of the spelling contains
  verbatim; the exclusion reads the user's named clusters (≤7,510) and
  compares keys in code.
- Measured before migrating: 1 stored key changes (Armando Nájera's reference
  centroid); 0 differences from the old rule across every ASCII cluster name
  and 200,000 ASCII filenames — for plain names nothing moves.
- **The reviewer found what widening a gate newly exposes.** Letting accented
  names onto the wall also let on names whose every word is too short for the
  search token ("Lê Hà" has no run of two plain letters), so their card opened
  to a 404 — a path the old gate had made unreachable. It also caught that
  NFKD turns symbols into letters ("Twitch™" → `twitchtm`), so both twins
  use NFD, and that the face engine (auto-namer, split and merge suggestions,
  un-reject on rename) still compared names with `toLowerCase()`. **When a
  change admits new inputs, walk every downstream consumer with the newly
  admitted shapes, not just the ones you were asked about.**
- **Then I searched the finished wall the way a human would, and found one
  more.** The board's own search box still matched on `toLowerCase()`, so
  typing "cordova" returned Damon, Dayanna and Nicko Cordova and NOT Cassandra
  Córdova — the card was there, and the one interaction someone would use to
  look for her said she was not. **Verifying a fix means using the feature,
  not only asserting on its data.**
- **A literal NUL byte in a source file makes every locale-aware grep of that
  file silently return nothing.** `PeopleBoard.tsx` built its memo key as
  `` `${query}\0${sort}` `` with a real NUL, so `file` called it "data" and
  four greps for the search code came back empty while the code sat at line
  205. `LC_ALL=C grep -a` found it instantly. Written as ` ` now — the
  same string, and greppable. **When grep finds nothing in a file you can see
  contains the thing, suspect the FILE, not your pattern** (same family as the
  empty-poll rule: an empty result is a broken probe).

## 137 — Kicked out of his own archive twice a day, and both causes were silent

Mason: *"I also keep getting kicked out of the Two Dudes page (like multiple
times a day when I reload I'm back in my empty ops account)."* Two independent
bugs produced the identical symptom, and neither one said anything.

- **A cookie set ONCE with a fixed lifetime is a timer, not a session.** The
  act-as cookie carried a 12-hour `maxAge` stamped at switch time and was never
  re-sent, so an ops day that started at 8am ended at 8pm regardless of how
  active it was — and the eviction landed mid-task on a reload. The fix is to
  re-set it on every authenticated response, which is what makes it an idle
  timeout instead of an absolute one. **Any cookie representing "who you are
  acting as" must be refreshed on use, or its expiry is measured from the wrong
  event.**
- **The admin check behind it swallowed its error.** `.maybeSingle()` on a
  transient PostgREST failure returns no row, and the code read no-row as "not
  an admin" and dropped the identity. One slow moment in the database logged him
  out. It now retries once and calls `reportSystemError("auth.act-as.admin-check")`.
  **A silent identity DOWNGRADE is indistinguishable from a deliberate sign-out**
  — the user has no way to tell "something broke" from "you were logged out", so
  they report it as flakiness rather than as an error, and nothing in
  `system_errors` corroborates them. Any auth check that can fail transiently
  must retry and report; failing closed is correct, failing *quietly* is not.
- **Two causes, one symptom, and fixing either alone would have looked like a
  partial fix.** The 12-hour timer explains a twice-daily eviction; the swallowed
  error explains the random ones. Had I shipped only the cookie fix, his next
  report would have read "still happening, less often", which is the shape that
  invites widening the same guard (see the Loom double-prompt lesson). **When a
  symptom has a plausible cause AND a plausible frequency mismatch, look for the
  second cause before shipping.**
- **The fix could not import the module that already held the constant.**
  `impersonation.ts` reaches node `crypto` transitively, and edge middleware
  cannot. So the cookie name and TTL moved to `src/lib/auth/act-as-cookie.ts`,
  which imports nothing — and `impersonation.ts` now re-exports from it, so there
  is still one home for the value. **A constant shared across the edge/node
  boundary belongs in a leaf module with zero imports**, not in the file that
  happens to use it most.

## 138 — The drop target was never wired, and my probe for it hit a trap I had already written down

Mason: *"I can't drag a file onto the 'Attach Spreadsheet' area of the email
form."* `GuestListAttachment.tsx` had no `onDrop`/`onDragOver` at all — the card
was styled like a target and was inert.

- **A drop zone with no `preventDefault()` on `dragover` fails SILENTLY and in
  the worst way**: the browser never fires `drop`, and instead navigates the tab
  to the dropped file, discarding whatever the user was composing. No error, no
  console line. That is why it read as a broken feature rather than a missing
  one — an absent feature usually announces itself, and this one could not.
- **Verify a UI fix with a before/after on the SAME probe.** I ran the synthetic
  drop against production BEFORE the deploy (`dragover` prevented: false, class
  unchanged, no toast) and after (true, emerald highlight, toast). The negative
  control is what makes the second reading mean anything; a passing check alone
  would not distinguish "fixed" from "my probe always passes".
- **Exercise the refusal path when the accept path would WRITE.** The test event
  already had a real 786 KB guest list attached, so dropping a spreadsheet would
  have replaced it and killed every emailed link. Dropping a `.txt` proves the
  handler fires, bubbles to React, and validates — and returns before any write.
  For the accept path, patching `window.fetch` to intercept the POST proved the
  upload was invoked without sending it.
- **I hit the `text-transform` trap again, in the same session I was being
  careful.** The overlay check matched `innerText` against "Drop to attach" and
  returned false; the label is CSS `uppercase`, so the rendered text is "DROP TO
  ATTACH" and the overlay was there the whole time. `innerText` is RENDERED text;
  `textContent` is the source. `rules/workflow.md` already carries this lesson
  from tdp-website, and knowing it did not stop me writing it. **Match on
  `textContent`, or `/…/i` — and treat any single false reading in a probe as a
  broken probe until proven otherwise.**

## 139 — A status code that means three things must carry its own message

Building the guest-list pull, the endpoint's 404 turned out to mean *no such
event*, *not your event*, or *nobody has checked in yet*. The archive client's
shared `classify()` rewrites every 404 to "SPS has no such event for this
connection" — correct for the manifest, and a lie here. Left alone it would have
told Mason his connection was broken every time an event simply had no guests.

- **A shared error classifier is a shared ASSUMPTION about what a status means.**
  It was right for three endpoints and wrong for the fourth, and nothing about
  adding the fourth would have surfaced that — the code compiles, the call
  succeeds, and only the sentence is wrong. When adding an endpoint to an
  existing client, read what the classifier does to each status BEFORE reusing
  it. `fetchGuestList` deliberately bypasses it and surfaces the server's own
  sentence.
- **Pin it with a test that asserts the NEGATIVE too.** The regression guard is
  `expect(err.message).not.toContain("no such event")` beside the positive
  match — a test that only checks the good string would still pass if someone
  later routed the call back through `classify()` and the message happened to
  contain both.
- **Extract the builder; never write the second one.** SPS already built this
  workbook for the photographer's own download. Copying those ~90 lines into the
  new route would have compiled and shipped and then drifted the first time a
  column changed. It moved to `lib/guest-list-xlsx.ts` and both routes call it,
  so the two routes now differ ONLY in how they authenticate. Same family as the
  email hero and share cover.
- **`npm test` is not `tsc`, demonstrated again in one command.** 701 tests
  passed while `tsc --noEmit` failed: since TS 5.7 typed arrays are generic over
  their buffer, so a bare `Uint8Array` is `Uint8Array<ArrayBufferLike>`, which
  admits `SharedArrayBuffer` and is therefore not a `BodyInit`. Vitest strips
  types without checking them. The pre-push hook caught nothing because I ran
  the tests first and believed them.
- **Verify a writing path without leaving a write.** The chain was proven twice
  over with no side effects: the event whose guest list is EMPTY exercises auth →
  lookup → token → fetch → error surfacing and writes nothing, and the success
  path was proven by pulling on a small event, asserting the stored bytes matched
  a direct SPS call exactly (7,707 both sides), then revoking — returning the
  event to the state it was found in. Choose the fixture that makes the
  destructive half unnecessary.

## 140 — The ASCII rules outside /people: a filename that ate accents, and a character class that was a range (2026-09-14)

Follow-up to lesson 136, which made the /people identity path Unicode-aware and
deliberately left two ASCII-only rules for later.

- **Guests downloaded "Jos-Garca" and "Caf-Night.zip".** `download-core.ts`
  built the ZIP name and its folders with `.replace(/[^a-zA-Z0-9-_ ]/g, "")`,
  which DELETES an accented letter rather than folding it. Now
  `asciiFilePart()` (`src/lib/gallery/file-part.ts`) folds first through
  `foldAccents()` — the case-preserving sibling of `foldName()` in
  `name-text.ts`, NFD like its sibling (NFKD would turn "™" into "TM") — so the
  output is "Jose-Garcia". Output stays ASCII: entry names inside the ZIP are
  already UTF-8 flagged by archiver, but unzip tools honour that inconsistently
  and the sync route sends a plain `filename=`.
- **The old class was also a range.** Inside `[^a-zA-Z0-9-_ ]`, `9-_` means
  0x39–0x5F, so `: ; < = > ? @ [ \ ] ^` all survived. "Q&A: Panel" made a
  folder with a colon, which Windows will not extract. **A hyphen inside a
  character class is literal only first or last** — read every `-` in a class
  as a possible range before trusting it.
- **Folding `foldName` onto `foldAccents` touched the SQL twin's contract.**
  `person_name_key()` mirrors `foldName` byte for byte, so the refactor is
  pinned by a test that runs the ORIGINAL body beside the new one. The two are
  equal because every fold-table value is ASCII, where uppercasing then
  lowercasing is the identity. Prove equivalence; do not reason it.
- **`parse-calendar.ts` went Unicode by golden diff, not by reading.** Before
  editing, the old file was copied aside and both versions were run over ~24k
  ASCII titles (every literal in the event-intel tests plus generated
  combinations): 143,478 comparisons, zero differences. A second run on
  accented inputs confirmed the probe CAN see a difference, since a diff harness
  that reports zero on everything proves nothing. The one trap: `\b` counts
  digits and `_` as word characters, so its Unicode stand-in is a lookaround on
  `[\p{L}\p{M}\p{N}_]`. A letters-only boundary would have made "COVID19"
  count as a shouted word.
- **What a José in a crew list would have lost.** `looksLikeCrewSegment` failed
  "JOSÉ & JOEY", so the whole title fell through to "no crew" with no error, and
  `titleCaseEventName("ÉCOLE PARTY")` returned "école Party" because the
  capitaliser matched only `[a-z]`. No roster name has an accent today
  (measured 2026-09-11), so this is preventive. `crewNameKey` already folded.
- **Folding makes names meet, so folders are deduped.** A fresh-eyes review
  caught it: "José" and "Jose" both fold to `Jose`, and a ZIP with two sections
  in one folder writes duplicate entry paths (unzip asks to overwrite, or keeps
  one photo). Sections already named identically collided before this change
  too. `uniqueFolderNames()` hands later sections `-2`, `-3` in display order,
  compared case-insensitively because macOS and Windows extract `Jose/` and
  `JOSE/` into one folder.

## 141 — A one-letter camera prefix ate every name starting with P, and SAM ate every Samantha (2026-09-14)

**What happened.** `CAMERA_PREFIXES` was `/^(IMG|DSC|…|P|…|SAM|…|R0|DCIM)/i`,
a bare prefix. Any filename starting with p or sam counted as a camera frame
and got `parsed_name` NULL: "Patricia Smith_26-04-14_CollegeBoard_0101.jpg",
"Sam Derby_…", "sameer mehra_…". Measured on production: **5,194 rows**, and
before the fix not ONE filename starting with p carried a parsed name. The
original report counted only the P half (3,975). Grouping the rows by prefix
turned up SAM as a second instance of the same bug.

**Why it survived.** `personNameFromParts()` falls back to the filename when
parsed_name is NULL, so cards and stacks still showed the right person. A
fallback that hides a wrong column makes the bug invisible, not harmless. The
column was still wrong for search and for anything that reads it directly.

**The fix has two kinds of prefix, because they fail differently.**
- WORD prefixes no name starts with (IMG, DSC, _MG, GOPR, DJI, DCIM) match as
  a whole word, `(?![a-z])`. If every prefix had been required to have a digit
  after it, 951 `IMG_CLASSSY_0005` exports would have become a person named
  "IMG CLASSSY".
- LETTER prefixes that start real names (P, SAM, R0) need digits after them:
  `P1000123` (Panasonic/Olympus), `SAM_0042`, `R0012345`.
- Both kinds were checked against real production shapes before the test
  was written: grouping by shape covers every camera frame the old rule caught.
  The new tests were negative-tested against HEAD's parser (7 fail there, all
  pass here).

**The backfill guard is identity, not the name.** The backfill wrote only rows
whose `personKeyForImage` is identical before and after, so /people could not
move. Aliases, rejections, split links and crew links all key on that value,
and a changed key detaches them silently. The guard skipped 75 rows: 14 of
Patrick Strozzo's (a compact `_260603_` date is not an anchor for
`nameBeforeDate`, so "FMheadshots" joins his key) and 61 non-people. 5,119
rows were written, with an undo ledger of ids. A re-run finds 0 to write.

**Rules.**
- **Before shipping a prefix or pattern rule over names, group the real data by
  the pattern and read the groups.** One query shows both what a rule wrongly
  catches and what a stricter rule would wrongly release.
- **When a column is wrong but a fallback covers for it, measure the column,
  not the page.** "It displays fine" is exactly why this ran for months.
- **A data backfill guards on the downstream KEY it must not move**, not just
  on "the new value is better". Offline diff first (both keys for every row),
  then a dry run that matches the diff, then apply, then a second dry run that
  finds nothing to do.
- A non-HOT update is a heavier write: the row gets a new version, so every index
  on `images` gets a new entry, including the binary HNSW. Here that was because
  `parsed_name` is indexed. The backfill ran as single-row updates at concurrency
  4 rather than one big UPDATE.

**Follow-ons, fixed the same day in lesson 143:** CamelCase `FirstLast` parsed
as "First, Last", and compact `_YYMMDD_` dates were not a date anchor.

## 142 — The parser's guessed comma kept 197 people off /people, and a digit kept 36 more (2026-09-14)

Auditing accented names, DATADOG HEADSHOTS NYC (2,966 photos) turned out to put
only 339 photos on the wall. The brief said undated filenames were the cause.
That was true, and it was the smaller half.

- **The bigger cause was one I was not looking for, found by printing rows.**
  `parseFilename` turns a two-word CamelCase stem into "Last, First"
  ("KellyBottarini" → "Kelly, Bottarini"). `looksLikePersonName` allows letters,
  apostrophes, dots and hyphens in a word, never a comma, and has not since the
  index was built (bbddb80, 2026-08-10). So every such name failed the shape
  test, dated or not: 429 identities, 7,051 photos, including all of KELLY
  BOTTARINI'S HEADSHOTS. No error, and nobody noticed an absence. The comma was
  never evidence: the parser never reorders, and event exports put the first
  name first. Fix: `personNameFromParts` drops it when the filename spells the
  two words fused in that order. Same key either way, so it can only add. It
  also matters for lesson 141: that backfill wrote "First, Last" parsed names
  into 5,119 rows that used to fall back to the filename, which is exactly the
  shape this failed on.
- **Undated event exports** ("AudreyEasley_DataDogHeadshots_NYC30119") kept a
  frame-numbered tag in the parsed name, so each photo was a unique non-name.
  Fix: take the first underscore segment only in the shape every real export
  had. `extractPersonName` alone would have minted "Meaghan Vella Data Dog
  Headshots". The first version guarded only against digits and shoot words; a
  fresh-context review then produced "Group Shot" (`GroupShot_A12`), "(AI) Audrey
  Easley" (the raw filename keeps SPS's render prefix, which only the parser
  strips) and "Maria Jose" minus her surname (`Maria Jose_Garcia_B2`). Fixed by
  requiring a fused segment, a 3+ digit frame counter, and stripping `(AI) `.
  The final diff kept every real addition. "CollegeBoard_SLC1234" still passes:
  shape cannot tell a brand from a person, so that stays with the label filter
  and "Not a person".
- **Row counts overstate a name rule by 2x; measure the WALL.** 429 rescued
  identities became 197 cards once the label filter, vouching and face split
  ran. `scripts/triage/people-index-diff.ts` builds the real index read-only
  before and after, and lists every added, removed, renamed and regrown card.
  Final: +233 cards, +4,202 photos, 0 removed, 0 merged, about 22 labels (mostly
  Staff Photos, which already mints ~70; that gallery is its own problem).
  DATADOG coverage went from 339 to 2,277.
- **A rename in a before/after diff is not automatically yours.** Two cards
  lost their spaces between builds ("Peng Yu Chen" → "PengYuChen"). Their rows
  had null parsed names, which my code never touches, and `updated_at` showed
  lesson 141's backfill rewriting them mid-session. Evaluate the function on the
  exact filename and read the row's timestamp before believing either reading.
- **An identity rule change that only ADDS is still Mason's call when a guest
  sees it**: gallery stacks read the same function, so "Smith, John" became
  "Smith John" there too, and a test pinned the old label. Asked with a card
  before shipping.

## 143 — The parser read FirstLast backwards, and a compact date let event tags into keys (2026-09-14)

**What happened.** Two name bugs next to lesson 141, both live for months. Lesson 142 (another session, the same morning) already hid the comma at READ time in `personNameFromParts`; this one fixes it at the source, so new uploads and the stored column are right and `unfuseParserComma` becomes a fallback for rows the backfill leaves.
1. `parseFilename()` split a single CamelCase part as LastFirst and stored
   "PatrickKrieger_26-01-27_2079.jpg" as "Patrick, Krieger". 7,134 rows had
   the comma. The key was unaffected (the key drops punctuation), so /people
   was fine, but every stack label read backwards.
2. `nameBeforeDate()` / `extractPersonName()` knew `_26-01-27` and `--` as the
   end of a name, but not `_260603_`. So "BrianRey_251217_CoStarGroup_Arlington"
   keyed as `brianreycostargrouparlington`, and Brian got one card per event
   tag.

**How the order was settled: by the archive, then Mason.** Before changing
anything I asked the data. Of 449 distinct comma names, 14 also appear spaced
First Last elsewhere and **0** appear reversed. Gallery titles say the same:
"KELLY BOTTARINI'S HEADSHOTS" holds `KellyBottarini_003.jpg`. Mason confirmed
FirstLast on a card.

**The impact check that made the key change safe to ship.**
`scripts/triage/name-parse-key-diff.ts` snapshots every affected row's key on
the OLD code, then again on the new code, then compares. The date fix moved
**2,477 keys on deploy, with no backfill involved.** Every old and new key went
through every table that stores a human identity decision: `excluded_people`,
`person_aliases` (both sides), `person_split_links`, `person_split_dismissals`,
`persons.rejected_names`, `person_reference_centroids` and
`person_identity_suggestions`. No exclusion, alias, split link or dismissal was
on a moved key. The reference centroids were all on the NEW keys, because the
cluster namer already used clean names. So the change healed a real
disagreement: filename identity said `brianreycostargrouparlington` while the
face engine said `brianrey`.

**The backfill guard has two parts, and each one catches something the other
misses.** `scripts/backfill-camelcase-name-order.ts` writes a row only when
(a) the new parser's name is exactly the stored name with `", "` → `" "`, and
(b) the key is unchanged. The key guard alone would have rewritten nothing
wrong in this case, since a comma never changes a key. But without (a) the
script would "fix" names this parser never made: 36 rows such as
"Rahsaan Ellis, Jr." (a real comma) and `08.jpg` → "Dominique, Hollins" (typed by
a person). The `.eq("parsed_name", old)` on the write makes a concurrent edit
win, and the ledger stores `[id, old]` pairs, because the old value is not NULL
this time.

**Rules.**
- **A parser change that moves keys is a data migration, even when no row is
  written.** The key is derived when the page is read, so the deploy IS the
  migration. Snapshot before, diff after, and check every table that stores a
  human decision against the moved keys before shipping.
- **Settle a convention from the archive before guessing it from one example.**
  A cross-check that looks for BOTH orders elsewhere in the data can come back
  one-sided (14 to 0), which a single sample never can.
- **A backfill's selector names the exact transformation the fix caused.**
  "Any row that looks wrong" also sweeps in values that humans wrote on purpose.
- **Negative-test new tests on the old code** in a throwaway detached worktree
  with `node_modules` linked in. Here 7 tests failed on HEAD and passed on the
  fix. The "is not a date" cases passed on both, as guards should.

## 144 — The People badge read every face in the archive to count one event's (2026-09-14)

Alert email: `people.suggestions-count` hit `57014 statement timeout` on Grow
Therapy Headshots. It fired once, for a badge on a page that otherwise loaded.

- **I tested the wrong query first, and it looked fine.** I hand-wrote the read
  as a plain join and EXPLAIN planned it event-first (687ms cold). PostgREST
  never sends that. The Supabase postgres log held the real statement:
  `faces INNER JOIN LATERAL (SELECT … FROM images WHERE event_id = $1 AND id =
  faces.image_id LIMIT … OFFSET …) ORDER BY faces.id`. With the event filter
  inside a LATERAL subquery (a subquery run once per outer row), Postgres
  walks `faces_pkey` across all 372,934 faces in the archive and probes images
  for each. Page one read 113,870 faces in 4.1s; the last page read all of
  them. **EXPLAIN the statement from the log, never your rewrite of it.**
- **The cost scaled with the ARCHIVE, not the event.** Four pages ran ~10s on a
  quiet database, so a little contention crossed the 8s budget. Every photo the
  migration adds makes every event slower. `pg_stat_statements` showed it long
  before the alert: 1,320 calls, max 12.4s, and a sibling in clustering with a
  14.9s max.
- **An embedded filter on a child table is a plan hazard, not a convenience.**
  `.eq("images.event_id", …)` on a `faces` select reads naturally and fails in
  exactly this way. Fix: `loadEventFaces()` (`src/lib/faces/event-faces.ts`)
  reads the event's image ids through `idx_images_event_id`, then faces
  through `idx_faces_image_id` in chunks of 200, paged and bounded to 6 at
  once, sorted by id so clustering sees the same order.
- **Proven equal before shipping**, with a read-only parity script
  (`scripts/triage/event-faces-parity.ts`): identical faces, order and image
  fields on four events. Grow Therapy 7.8s → 1.3s; Atlassian Expo (31,172
  faces) 37.6s → 2.9s.
- **The timeline was in three logs, and each alone misled.** `system_errors`
  said when; the Vercel runtime log said the page opened 25s before the
  cancel, with light traffic; the postgres log said which statement and role.
  My first write-rate probe returned `[]` because a `tr` pipe mangled the
  JSON, and a control query (newest `updated_at` 14:24) exposed it.

## 145 — UNBACKED measured when the ledger last CHANGED, so a quiet stretch read as a lost backup (2026-09-14)

**What happened.** The stall check emailed `UNBACKED: the migration ledger last
reached GitHub 51h ago`. The backup was complete. The check asked "when did a
commit last touch `ledgers/pixieset-queue.json.gz` on origin", and machine-state's
sync gzips with `-n`, so an unchanged ledger commits nothing. `queue.json` had no
writes from Sept 11 19:00 to Sept 13 22:00 (the pipeline was stalled), both
nightly syncs pushed correctly, and the moment work resumed the check saw a
changing ledger behind a 51h-old commit.

**How it was settled, cheaply.** Byte sizes of the live file vs the backed-up
copy (820,893 vs 809,500) said "differs"; the sync log said both nights pushed
and read the same 790 KB; bucketing the ISO timestamps inside `queue.json` by
hour showed the two-day hole. Three reads, no guessing.

**The fix: content first, then time** (`scripts/pixieset/ledger-backup.ts`).
Live ledger equals the copy on origin → backed up, however old the commit.
Differs → UNBACKED at once if the LAST sync run says it skipped the ledger or did
not push; otherwise only when machine-state's origin tip is older than 48h (the
26-silent-nights shape). Uncertain readings fall to stale, never to fine.

**Rules.**
- **An age check on a deduplicated artifact measures activity, not safety.** If
  the writer skips identical content (gzip -n, content-addressed stores, "no
  changes to commit"), "last changed" and "last verified" diverge whenever
  nothing happens. Compare content, and put the time rule on the JOB (last
  push), not on the file.
- **When matching a log for failure, match the specific phrases that mean THIS
  failure.** sync.sh prints `FAIL 3 repo(s) have NO REMOTE` every night; a
  generic `FAIL` match would have made UNBACKED permanent. There is a test for it.
- **`scripts/pixieset` is excluded from `npm run typecheck`.** A leftover call to
  the deleted function passed it; the `--dry` run against live state threw
  `ReferenceError`. For these scripts the dry run is the verification, and a
  direct `tsc --noEmit <files>` is the type check.
- Negative-tested: forcing the content match off and the skip detector off fails
  exactly the two tests that guard them; a live dry run with
  `PIXIESET_BACKUP_STALE_HOURS=0` flips the real ledger to UNBACKED.

## 146 — Staff Photos put 147 cards on /people and none of them were guests (2026-09-14)

**What happened.** The "Staff Photos" gallery (1,308 photos, the team's own
bucket) was not in `NON_PERSON_GALLERIES`. Its files are named for the job and
the shooter ("Topo_Justin", "Stretch_CoStarGroup_RVA_envr", "Grammarly Rebrand
Launch"), so the filename reader minted a card per job. Lesson 142 flagged it
as "its own problem" and left it.

- **Classify the cards before choosing a rule, and check the roster.** The
  brief framed the trade as "exclude the gallery and lose the real staff
  cards." Comparing the card names against `crew.display_name` showed the
  real people in it were almost all CREW (Caroline Sanchez 107, Adara Toop,
  Vanna Choi, Emil, Enrique, Bridget, Mike Walker, Kate, Libby), who already
  have the crew wall, matched by face and independent of this index. The cost
  of excluding collapsed to ~20 client sample shots of 1–5 photos.
- **The clever rule lost on measurement.** A "crew first name + tag" rule
  scoped to the gallery removed 71 cards and kept 75, including ~40 labels with
  no crew word ("Red Oak", "Hobart Holiday", "Test Shot"). It also needs
  upkeep and fails quietly both ways. The gallery exclusion: 147 removed,
  0 added, 2 counts changed (Mason Foster 36→19, Erik Olson 17→16).
- **The one surprise removal was correct and worth tracing.** "Vi Ve" (9 photos
  in RLDatix // Vive 2026, the conference name) vanished too: it had only
  existed as the larger half of a face split whose other half was one Staff
  Photos frame.
- **A gallery exclusion does not retire the references already built from it.**
  `refresh_person_reference_centroids` deletes and rebuilds per EVENT, so the
  7 reference faces from Staff Photos (including junk ones keyed
  `dougandjustin` and `vannaandcaroline`) would keep matching guest faces until
  Staff Photos itself was refreshed. After deploy, one scoped refresh of that
  event with the new list removed them (0 suggestions had been matched to them
  yet).
- **Mason was confused by the first card**, which led with the fix ("why are we
  removing cards?"). A decision card on a rule change must first say what the
  thing is for and why the input breaks it, and that nothing is deleted, before
  it offers options.

## 147 — Six galleries were never indexed, and a "Mike" card showed three men (2026-09-14)

Mason opened a "Mike" card holding three different people: the Atlassian
headshot subject, a family from an Applovin booth, and an Axos Bank banker. He
had reasonably thought the face split fixed this.

- **The split did run; two events had no face evidence.** Applovin's 4 photos
  are group booth shots (no solo frame, so no usable face, ever). Axos Bank's 14
  had 0 faces because the whole 555-photo gallery had never been AI-indexed. By
  design an event with no evidence joins the largest card, so both did.
  Changing that default is Mason's call and is held until indexing catches up,
  because a stall makes every rule look worse (the no-evidence-gets-its-own-card
  variant split 33 real people, many through unindexed events).
- **AI indexing had stopped for 5 hours with zero errors.** Six migrated
  galleries (3,145 photos, 09:52-11:25 UTC) had `ai_indexed_at` null. It took
  six probes to rule out Modal, a jammed Inngest queue and missing thumbnails.
  The cause was that nothing had ever ASKED for the work: the ingest runs on the
  mini, which has no Inngest event key, so its `ai/index.requested` fails, and
  ingest-loop.sh filters that exact message out of the log on purpose. The only
  other trigger was a nightly sweep at 09:43 UTC, which ran nine minutes before
  the first of the six arrived. **An empty queue and a stalled pipeline look
  identical; the discriminator is whether the work was ever requested.**
- **A fire-and-forget send in a serverless route can vanish.** The processing
  route's stall self-heal ran `inngest.send(...)` without awaiting it and
  returned. The instance can freeze once the response is sent, and a kick I
  triggered at 15:24 produced no run. Now wrapped in `after()`.
- **Fix:** the sweep is its own cron, `ai-index-sweep`, every 30 minutes (:07
  and :37), moved out of the nightly reconciler. The query costs ~0.5s and a
  redundant nudge is one debounced no-op, so a migrated gallery waits at most
  ~30 minutes, not most of a day.
- **Probes that lied along the way:** the ingest log had 0 "settlement" lines
  because the loop greps them out; `grep` on `git show …lessons.md` stopped at
  lesson 136 because it read the rest as binary (use `grep -a`); a Vercel log
  aggregate over 5 hours timed out and returned nothing (scope to a
  deploymentId). Each looked like an answer.

## 148 — "Single-home it" was the wrong fix: the face namer needed agreement, not a new source (2026-09-14)

**What happened.** The face-cluster namer (`consensusName` in
`src/lib/faces/cluster-event.ts`) read names from the raw filename's first
segment (`extractPersonName`), beside the wall's `personNameFromParts`. After
lesson 142 taught the wall to refuse fused event tags, the namer still wrote
them: 24 DATADOG clusters were named "Lauren Smith Data Dog Headshots" and
similar. Those names were live reference centroids, so the suggestion engine
could offer them as names in other events.

- **The brief's fix measured worse than the bug.** The obvious move was to
  point the namer at `personNameFromParts`. Replayed over all 28,634 clusters
  (`scripts/triage/cluster-namer-parity.ts`), that would have named ~237
  clusters after event sessions ("Guardant Team Spirit Night", "CEMA Recep"),
  because `parsed_name` reassembles every segment of a multi-part label, while
  the raw reader stopped at "Guardant" and failed the shape test. Voting on the
  wall's key with the wall's own `looksLikePersonName` gate did not save it.
  Two readers with different blind spots are not fixed by picking one.
- **Agreement is the rule that cannot mint a new name.** `frameName` gives a
  frame a vote only when both readings produce the same key. It declined 45 of
  7,587 auto names and named 1 cluster the old namer would not. The price is a
  few correct names the WALL misreads ("LisaOBrien" parses as "Lisa Brien"),
  and that is the parser's bug to fix, where it also fixes the wall.
- **`persons` records no author.** Provenance had to be inferred: a confirmed
  guest suggestion = human; a name equal to the old namer's consensus = auto.
  Only auto names were candidates for clearing, and the namer is fill-nulls-only,
  so the code change alone renames nothing.
- **Mason approved clearing 40 junk names** (24 DATADOG tags, 4 PG&E
  "Jim H01" suffixes, 12 labels in the marketing galleries) and keeping the 5
  correct ones. `scripts/clear-junk-cluster-names.ts` clears only rows still
  holding the old name, never writes `rejected_names` (a human's memory), and
  runs the scoped reference refresh per event. The plan file
  `tasks/clear-junk-cluster-names-2026-09-14.json` was committed BEFORE the
  write and doubles as the undo (`--undo`). Verified: 0 still named, 0 reference
  centroids left, `people-index-diff` 0 cards changed.
- **An empty pre-push probe got a control query, and it was real** (newest
  upload 4 hours old, 7,972 in 24h). **A refresh that re-inserted 0 references
  for PG&E was checked, not trusted**: its 4 junk names were its only named
  clusters.
- Commits `bfff0da` and `741da46` say "lesson 145": other sessions took 145,
  146 and 147 while this ran. Their code comments were corrected to 148.

**Rule.** When two readers of one fact disagree, measure what EACH would do on
its own before declaring one of them the home. If both have blind spots, gate
on their agreement and fix the disagreement at its source.

## 149 — The parser's CamelCase branch threw letters away, and the fix nearly threw a whole person away (2026-09-14)

**What happened.** `parseFilename()` split a single fused name by collecting
`Upper+lower` runs. Anything outside such a run was dropped: "LisaOBrien"
stored "Lisa Brien" and keyed as a different person, "ShannonD'Arcangelo"
lost her D'. Past two runs it gave up and left the name fused ("KateyStJohn",
"WendyYaWenZheng"). Found by lesson 148's parity harness, which showed the
face namer refusing names the wall itself had wrong.

**The measurement changed the job.** A census over all 213,100 rows, taken
once to a local file (`name-parse-key-diff.ts rows`) and queried offline, then
judged against the wall key rather than the parser output:
- Wrong KEYS from the parser were small: Lisa (16) and Shannon (18) on the
  wall. Most O'/D' names carry an event tag after the date, so
  `personNameFromParts` already read them from the dated filename.
- A different bug was bigger than the reported one: `collapseRepeatedWords`
  ran after the camel split and ate doubled first names, so DeeDee Acquista
  and SinhSinh An keyed WITH their event tags (49 photos, 3 junk cards).
- Most damage was display only: 138 cards read "Mc Farlane", 54 "David
  JBoyle", 14 fused blobs.
- Session labels ("Guardant Team Spirit Night") DO reach /people, ~19 cards.
  The obvious rule (the name shares a word with its event) also hits Kelly
  Bottarini in her own gallery and every "Amy Chime", so it was left out of a
  parser change.

**The fix.** `splitPersonWords()` (stacks.ts) is now the one splitter for the
parser and both filename readers. `splitCamel` keeps Mc/Mac on the surname,
makes a 1–2 capital initial its own word, and leaves a lone O/D glued (a
dropped apostrophe). A doubled word typed FUSED at the start of a longer name
survives the collapse. The parser ends a fused name at a frame counter and
drops `edited`/`retouched`.

**Three regressions, each caught by a different harness before shipping.**
- The wall diff: an unbounded capital run split shouted names wrong
  ("Amanda CHEROM Iah", "VIVIA Nanderson"). Bounded to 1–2 capitals.
- The backfill dry run: the old run collector dropped DIGITS by accident, so a
  faithful split stored "Brian Duffy20626", which fails the person test and
  would have taken his 57-photo card off the wall. The one line that looked
  like pure improvement was the dangerous one.
- The namer parity run: a mixed-case tie-break in `preferredSpelling`
  preferred "Atlassian Champions Breakouts Day 2(20of59)" over its hyphenated
  twin, so the namer would have named 4 clusters after a session. Now only
  between spellings with the same word count. A baseline run on origin/main
  proved the other 35 "stops naming" rows were not mine.

**Shipped.** Code moves 67 row keys on deploy (all fixes). Backfill
(`scripts/backfill-camel-split-names.ts`, Mason approved by card): 1,510 rows,
1,028 key-neutral and 482 across 17 key pairs. `moved-keys-check.ts` found no
exclusion, alias, split link or rejected name on any old key; Lisa's and
Shannon's NEW keys already had reference centroids (the face engine had them
right). Re-run finds 0. Wall: +12 cards (Victor Ochoa Gutierrez 82, Sacha M 74,
eight PG&E people), Lisa and Shannon under their real names, 160 renames.
Ledger `tasks/backfill-camel-split-names-2026-09-14.json`.

**Rules.**
- **An accidental behavior of the old code is part of its contract.** Diff the
  old and new outputs over real data before trusting "the new one is simply
  more correct". Here the old bug was hiding a second, worse one.
- **Run every harness the change touches, not the one it was written for.**
  Key diff, wall diff, backfill dry run and namer parity each caught a
  regression the other three could not see.
- **When two builds disagree, build the old code twice before blaming the
  new.** Two HEAD builds differed on "Mike" and "Alex": live face-split drift,
  not the change.
- **The /people build times out acquiring a DB connection when local CPU is
  busy** (three times, each beside vitest or tsx). Run it alone.
- **A backfill's selector reproduces the OLD code, frozen inline**, so it
  touches only rows that code wrote.

## 150 — A gallery with no face is evidence of nothing, and a first name is where strangers collide (2026-09-14)

Follow-up to lesson 147. With every gallery indexed, the "Mike" card still held
the Applovin booth's 4 photos: booth shots are groups, so no solo face exists to
compare, and the split rule put an event with no evidence on the largest card.

- **"No evidence" was being read as "same person".** The default was chosen as
  the safe one when the split shipped, and for full names it is: a full name in
  two galleries is almost always one person. For a first name it is the least
  safe assumption available.
- **Measured before asking, on the fully indexed archive** (people-index-diff):
  separating no-face galleries for EVERY name adds 31 cards, and 27 of them
  split real people (Sophia Carazo-Ortiz 68 → 31: her eBay National Interns Day
  photos have no solo frame, and she is plainly the same intern at all three
  eBay galleries). Separating for ONE-WORD names only adds exactly 4 cards, all
  from the Applovin booth (Mike, Ashley, Patrick, Brandon), and moves nothing
  else. Mason chose one-word names only.
- **Measure after the pipeline recovers, not during.** The same variant run while
  six galleries were unindexed split 33 people, because a gallery without faces
  YET looks exactly like one that will never have them. A stall makes every
  identity rule look worse.
- **A human link still wins:** "Same person as…" makes a gallery evidence, so a
  linked no-face gallery is never separated. `groupEventsByFace` takes the rule
  as `separateNoEvidence`, and `splitByFaces` passes it for names with no space.

## 151 — A failure nothing records is a retry nothing stops: the 30-minute sweep could bill one broken photo forever (2026-09-14)

Found in review of lesson 147's sweep, before it cost anything. Modal returns
per-image failures in `out.errors`. Those images never got `ai_indexed_at`, and
nothing else wrote down that they had failed. So their event stayed on
`events_needing_ai_index` and was nudged every 30 minutes, and `indexEventBatch`
re-sent the SAME first 100 ids (ordered by id) to paid Modal each pass: ~107
GPU-seconds, ~1.8¢, ~48 times a day, with no end. A batch of 100 failures also
hid every image behind it, and the FIFO queue meant 200+ such events would
starve every newer gallery.

- **Measured first, and the measurement changed the design.** 30 days of
  `usage_events` (kind `ai_index`): 2,027 batches, 6 with errors, 34 failed
  images across 2 events, 0 batches that indexed nothing, no stuck event in the
  queue. Then the question that mattered: did those 34 ever index? **All 34
  did, on a later pass.** They were thumbnail-fetch blips (5 consecutive
  batches in one event on 09-03, then clean). "Mark failed, never retry" is the
  obvious fix, and it would have permanently skipped 34 good photos. The rule
  became retry with a cool-down (60 minutes), give up after 3, and report the
  give-up.
- **A retry loop needs the failure recorded by the thing that retries**, not
  inferred from the absence of success. `ai_indexed_at IS NULL` meant both
  "never tried" and "tried and failed", so the queue could not tell them apart.
  Migration 082 adds `ai_index_attempts` / `ai_index_failed_at` /
  `ai_index_error` (AI-owned), incremented atomically in SQL
  (`record_ai_index_failures`, since PostgREST cannot say `n = n + 1`).
- **Record the failure before the next write that can throw.** The GPU pass is
  metered on return. If the failure marks came after the faces insert, a faces
  timeout would lose them and the retry would bill the failed ids again.
  Success rows keep the old ordering: `ai_indexed_at` last.
- **Ids that come back in NEITHER map are failures too.** `index_images`
  silently `continue`s past an item with no id or url. An id that vanishes
  without a record is the same infinite loop by another door.
- **Order by attempts, then id**, so a retry goes to the back of the line and
  can never again sit in front of fresh work.
- **One definition, passed in.** The batch select, its `remaining` count, the
  backfill script and the SQL queue all apply the same eligibility rule; the
  constants live in `src/lib/ai-index/failures.ts` and the sweep passes them to
  the RPC. If the queue and the select disagree, the sweep either nudges events
  with no work or never nudges events that have it.
- **An attempt counter is only as honest as the concurrency around it.**
  The fresh reviewer caught that `ai-index` was capped at 2 runs overall, not
  per event, so a continuation and a sweep nudge for one gallery could select
  the same batch and each count the same blip. Three tries would quietly
  become two. Fixed with a second concurrency key, 1 per `eventId`.
- **Redact at the one choke point, then reuse it.** Modal's fetch errors come
  from httpx, which prints the full presigned URL (X-Amz-Credential,
  X-Amz-Signature). `redactUrlQueries()` strips the query before the message
  reaches `images.ai_index_error`, the gave-up alert, or the whole-batch
  Modal error that `reportSystemError` already mailed.
- **Verifying it in production, three probes were not what they looked like.**
  The first check after deploy read **0 batches with 4,319 photos queued**,
  which is the shape of a broken job. It was not: before the deploy, batches
  only ever ran once the Pixieset ingest went quiet on a gallery, and the
  queued ones were still receiving photos. (1) Vercel's request log lines for
  `/api/inngest` never name the Inngest function, so searching them for
  `ai-index` returns nothing whether or not it ran. (2) The deployment I
  scoped that search to was not mine: another session had pushed twice since,
  so production was running a later commit that contained mine. Read
  `list_deployments` before scoping by deployment id. (3) The pool timeout in
  that window belonged to `people-index-refresh`, not to this change. **The
  authoritative record for "did indexing run" is `usage_events` (kind
  `ai_index`), read after a gallery has had no uploads in flight through a
  sweep.** At 19:07 it showed 2 BIO-TECHNE batches, 200 photos, 0 per-image
  errors. The one `ai-index` error in that window, a `faces insert` statement
  timeout, correctly marked nothing: a database error is not a Modal
  per-image failure, and the batch stays unindexed for the retry.
- **Follow-up, closed the same day (migration 083): a given-up photo held its
  gallery at "processing" forever.** "Ready" was `indexed >= total`, written out
  THREE times: the archive badge (`status.ts`), the processing banner's
  `complete`, and the event page's `aiReady`, which gates scene sorting and
  Smart section. So one unreadable photo would have disabled those controls for
  good, and the banner's self-heal would have re-kicked an empty lane every 5
  minutes. The rule now has one home, `isAiReady()`: `indexed + gaveUp >=
  total`. `event_readiness` returns `gave_up` beside `indexed`, never inside
  it, and the UI names it ("3 not processed", amber, with a tooltip) instead of
  quietly calling those photos done. **When a new terminal state appears, grep
  for every place the old "done" predicate was re-derived**: the migration that
  created the state was correct and still shipped a permanent stuck badge.
  Render tests needed `esbuild: { jsx: "automatic" }` in `vitest.config.ts`
  (Next's tsconfig preserves JSX, so components died on "React is not
  defined"); fixture page `/dev/status` shows every badge state, since the
  given-up state had no real example in production to look at.

## 152 — Session names became people: "Guardant General Session" was an 83-photo card (2026-09-14)

**What happened.** Event coverage exported per session named every file for
the session: "Guardant General Session" (83), "Atlassian Breakouts" (92),
"Team Shots" (79), "CEMA Recep" (78), "Name Unknown" (53). Each passes
`looksLikePersonName` and sits under the event-label floor of 100 frames. The
live wall carried 38 of them, 1,508 photos, several among its largest cards.

- **The obvious lever was the wrong one.** Lowering `EVENT_LABEL_MIN_COUNT`
  catches them and also catches personal sittings, which are the same size and
  shape: Kelly Bottarini is 92 frames and 100% of her own gallery. Volume and
  share cannot separate a session from a sitting; vocabulary can. Fix:
  `nameHasSessionWord()` in `event-labels.ts`, checked at the vouch step.
- **A stoplist must be audited for surnames, not only for labels.** The first
  draft had "booth" and "gala": John Booth is a person, and "Dahairya Gala" on
  DAIS is likely Dhairya Gala. Both were removed before measuring. The
  single-word stoplist was deliberately not reused ("new", "old" veto nothing
  alone but would veto two-word names).
- **A before/after diff on a live archive needs a second baseline.** The diff
  showed the 38 removals plus 110 cards changing by 1–4 photos, which looked
  like collateral damage. A second build of unchanged main, from a detached
  checkout, differed from the first by 10 added cards and 105 count changes:
  the migration had written 4,341 photos and 518 face clusters in two hours.
  Removals appeared only across the rule; the 10 extra removals against the
  newer baseline were exactly the 10 people ingested between builds. **Diff
  base-against-base before attributing any count change to your code.**
- **A build that times out is a load reading, not a retry signal.** The first
  build hit `57014`; one `pg_stat_activity` look, and the live R2 snapshot
  for offline ranking, cost the database nothing.

## 153 — Session folders were person-shaped, and the obvious label rule would have taken real people with them (2026-09-14)

**What happened.** Galleries exported one folder per session ("Guardant_Team-Spirit-Night_13.jpg", "CEMA_Recep_0053.jpg", "eBay_HR_6503.jpg") put 26 cards on /people (1,111 photos): Guardant, both Atlassian galleries, CEMA Summit, eBay Staff Photos, "FM Logo". Every one passed `looksLikePersonName`, and `eventLabelKeys` (≥100 photos AND ≥10%) never fired because each session is a small share of its event. Lesson 149 measured ~19 and left it.

**Measured, not guessed.** `scripts/triage/session-label-probe.ts` read the index's inputs once (213,114 rows to a local file) and replayed candidate rules offline against a saved `people-index-diff` build:
- "the name shares a word with its event": 73 cards, including Kelly Bottarini in her own gallery, Bill/Dinah/Steve, Victor Ochoa Gutierrez and every "Amy Chime". Rejected (lesson 149 had already seen why).
- "several names in the event start with the same word": 604 cards. Rejected.
- "undated, first segment is an event word": 24, but took "Jack" (a real one-word sitting in the gallery "Jack") and a stray Kelly.
- **Shipped:** undated, the first `_`/`-` token is a WHOLE word of the event's name, and that word is not a first name the archive already knows from DATED person files. Exactly the 26. Guardant, Atlassian, CEMA, eBay and FM score 0 as first names; Julia 185, Kelly 223, Bill 67.

**The guard earned its place on a case the archive does not contain yet.** Without it, v1 also removed exactly 26 today, so a today-only diff could not tell them apart. The difference is "Julia_Chambers_01.jpg" in "CoStar Group // Julia & Tom", a shape the archive already has elsewhere (TESSA_CHIME_10811). A test pins the guard by passing an empty known-name set and watching the same file flip to a label.

**Proof, three ways.** `people-index-diff`: 26 removed, all labels. The 18 "added" cards and ±1 counts were the migration landing BIO-TECHNE // AMP 2025 and live clustering, proven by building HEAD again afterwards as a control: against that, the only non-session change was a 2-photo card whose rows were not in the snapshot at all (uploaded mid-session). `flagged` listed every group the shipped function touches (821 groups, 5,564 rows) and a join against the wall's card keys found exactly 26 on a card. `cluster-namer-parity`: 0 names lost, 0 added, the same 36 "stops naming" rows lesson 149 already attributed elsewhere.

**Also: two collapsed names restored by ledger.** "Dee Acquista" and "Sinh An" were what the pre-149 namer wrote from "DeeDeeAcquista_…" and "SinhSinhAn_…". Provenance, with no author column: no suggestion of any status, no rejected names, and the stored name equals the old code's output on that cluster's own files (19 of 20 Dee faces are hers, 1 stray David Hahn). Mason approved by card; `scripts/restore-doubled-cluster-names.ts` wrote 2 rows guarded on the old name, refreshed both events' references, and the reference rows now key `deedeeacquista` / `sinhsinhan`. Plan file = undo (`--undo`).

**Two sessions fixed the same bug in the same hour.** My push was rejected: a concurrent session had shipped lesson 152's `nameHasSessionWord` (a vocabulary veto: session, breakout, reception, team, group…), measured at 38 cards. I rebased and measured only what mine ADDS, building main and my tree back to back: 4 cards (Guardant NSM GS, eBay HR, Atlassian Braindates, FM Logo), all inside the 26 Mason approved. Three small "removed" names (Robin Barrett, Rebeca Jefferson, Stacy Burrier) were dated BIO-TECHNE files uploaded during the builds; a dated file can never match this rule, so that was drift by construction. The rules are complements, not duplicates: vocabulary catches dated and non-event-word labels ("Team Shots", "Name Unknown"), file shape catches sessions with no session word. The first control build failed silently behind a `tail -1`, which broke the `&&` chain; read a build's whole output before chaining anything on it.

**Rules.**
- **When a push is rejected, read what landed before rebasing.** Here it was the same fix by another route; the right question became "what does mine add on top", measured, not "resolve the conflict".
- **A rule with a guard that changes nothing today still needs a test that proves the guard works.** Construct the input the guard exists for, and show it flip when the guard is off.
- **Build the old code AGAIN after the new build, not only before.** Two builds an hour apart on a live archive differ by whatever landed; a control built at the same time turns "18 added, 125 changed" into "one card, uploaded mid-session".
- **List what a rule touches, not only what it changes on the wall.** 821 groups flagged against 26 cards removed shows the other 795 were already off the wall, which is what makes the rule safe to share with the next reader.
- **A lesson number is claimed at commit time, not at start.** Other sessions took 150, 151 and 152 while this ran (it was drafted as 150, then 151); check `origin/main` before writing the number into code comments.

## 154 — The Web Size guard read five frames, and its own test could not see the bug (2026-09-14)

**What happened.** `sampleDimensions()` judged a Pixieset archive a Web Size
rendition when five evenly spaced frames shared one width at or under 2,560px.
The fix was argued in memory on 2026-08-28 ("the bug is the SAMPLE SIZE") and
never applied, so the ledger kept failing genuine originals: CEMA Summit 2018
(widths 2000×7, 1335×3) went to quarantine on 08-30, two days after the
diagnosis. Four collections sat `failed` with advice ("re-request at High
Resolution") that the same memory had already proven wrong.

- **A settled diagnosis in memory is not a fix.** Grep the code for the change
  before trusting "SETTLED" in a note. `sample = 5` was still there.
- **Every frame is cheap; measure before sampling.** 200 frames of a 3.9 GB part
  took 401 ms (~2 ms each). Reading all of them removes the sample-size risk
  instead of shrinking it.
- **Check a full-population rule against the accepted population.** Of 203
  ingested collections, 4 are uniform across EVERY frame (RSAC 2026 Chairman's
  Reception: 180 at 4,800). Memory claimed none were. All are ≥3,200px, so the
  cap still holds, but the claim was false and is corrected.
- **The first test passed for the wrong reason, twice.** A positional fixture
  (the minority width placed where a 5-frame sample could not see it) did not
  fail on the old code. `zip -r .` stores files in readdir order, and APFS
  readdir is not alphabetical: a 10-frame zip came back 001,003,002,006,…,
  which moved frames under the sample. Zero-padding names did not help. The
  helper now passes files to `zip` by name. **A regression test must be run
  against the old code and fail on the assertion that names the bug** — the
  first run failed on a different assertion, which proved nothing.
- **Uniform narrow width across every frame still fails, deliberately.** CEMA
  Covers is 24 of 24 at 2,400×3,000: a designed export, not the 2,048px Web Size
  signature, but whether it is an original is a human call.

## 155 — "Drive never answered" was a worker Chrome had killed, and the ingest idled behind it (2026-09-15)

**What happened.** Mason asked how the migration was going now that the network
was faster. The ingest had been idle 6.5 hours (`nothing staged; idling 300s`),
and the download extension had spent the night retiring collections of
4,300–15,100 photos as "drive never answered": guidewireconnectionspwc,
money2020au10tix-1, breakthrough2025, docusignignite. The tick `await`ed its
`sendMessage` to the offscreen document, whose reply comes when Pixieset
finishes building the ZIPs. Chrome kills an MV3 service worker that waits ~5
minutes on one reply, so every slower build answered a dead channel. The only
success, sentinelone, answered in 5m43s.

- **The missing log line was the evidence.** The tick had its own 40-minute
  "no answer" timeout. It never once printed; only the storage lock's 60-minute
  expiry did. A timer that never fires means the thing holding it is gone.
- **The previous fix (lesson-era 09-13, "a drive that never answers counts")
  was correct and made this worse in one way:** counting expiries turned a
  silent livelock into three-strike retirements of collections that were fine.
  It also misclassified the cause as a hanging drive. After a second failure
  shape with the same symptom, re-classify, don't widen (workflow rule).
- **Fix: request and answer are separate events.** Offscreen accepts at once,
  then sends `driveResult`, which wakes a dead worker. A token ties it to the
  lock; a late answer is used when nothing else started (throwing away good
  links costs a whole new build). Ticks and results run `serial`, or a tick's
  stale save drops the result's `inflight`. Polling is a 35-minute time budget
  inside a 50-minute lock.
- **The real throughput number was a download-side number.** 09-08→09-15 moved
  ~54 GB/day while the Ethernet link carries ~130 GB/day. Before forecasting,
  check whether the uploader is WAITING, not just how fast it goes when busy.
- **The node harness cannot reproduce worker eviction.** The tests pin the new
  shape (tick returns before the answer; late and stale answers) but the proof
  of the bug fix is live: the first 3,000+ photo collection landing after the
  Reload, and repair `2026-09-15-requeue-lost-drive-answers` (33,384 photos)
  draining.

## 156 — A repair that re-queued nothing, and a Reload that would have stranded a drive (2026-09-15)

**What happened.** The 09-14 repair to re-download ffdc2015 and
foothillsteamphotos logged "0 collection(s) back in the queue" after Mason's
Reload. `requeue` only un-dones slugs in the extension's own `done`, and both
had been downloaded before the extension ran the migration, so they were never
in it. They were already in `jobs`, at 1,132 and 1,133 of 1,136 remaining:
three to four months away while Pixieset is their only copy.

- **Read the thing's own record before writing a repair for it.** One read of
  `px.state` (named fields only; the blob holds client passwords) would have
  shown "in jobs, not done" before the first Reload. The ledger said `failed`,
  which is the watcher's view, not the downloader's.
- **Fix: a `front` option on a repair** moves named slugs already in `jobs` to
  the head, in the order named, and reports a missing slug rather than adding it
  (a typo must not start requesting a collection nobody queued).
- **A Reload kills the running drive but not its lock.** Caught by the other
  session before the second Reload: docusignignite's build was 50 minutes from
  counting a failed attempt for a drive that was never wrong.
  `releaseDeadDrive()` now frees any `driving` lock with no attempt counted,
  from `onInstalled` (then repairs apply) AND `onStartup`: a Chrome restart or
  Mac reboot kills the drive the same way but fires only `onStartup`, which the
  other session caught on review. `inflight` is left alone.
- **A test's control can pass for someone else's reason.** The first reload
  test put the dead lock on docusignignite, which the other session's repair
  names, and a requeue releases a lock held for a slug it names. So "nothing
  releases it" was false. Use a slug no repair names. Mutation checks
  (remove the release, remove the reorder) each failed on the assertion naming
  the bug only after that change.
- **Two sessions on one extension: announce before editing, and read the peer's
  uncommitted diff before pushing into it.** Chrome loads the extension from the
  main checkout, so an uncommitted edit there is live on the next Reload.

## 157 — The stall check's STUCK measured a backlog and called it a hang (2026-09-15)

Mason: "got another STUCK notification over email." The email said five
collections staged, the oldest waiting 4.4h, "with nothing completing". The
ingest had completed four collections in the previous four hours (21.6 GB,
20.1 GB, 2.7 GB, 10.9 GB), the last one eight minutes before the check ran,
and was mid-run on the next. Nothing was wrong.

- **The headline claimed a condition the code never checked.** `STUCK` was
  `verified > 0 && stagedHours > 4`; "nothing completing" was prose. The two
  earlier STUCKs (the dedupe storm, lesson 101; the R2 hang, lesson 131) were
  real because in both nothing WAS completing — the staged clock happened to
  agree with the truth. It stopped agreeing the day the downloader outran the
  ingest: four 15–20 GB collections at ~90 minutes each is a six-hour backlog,
  and the oldest staged waits past any threshold while the ingest is healthy.
  **A headline must be computed from the same predicate that fires the
  verdict.** If the sentence names two conditions, the code tests two.
- **Ask the record that moves DURING the run.** The queue changes only at the
  end of a collection and the log is silent until the run exits (lesson 131),
  so neither can tell a two-hour healthy run from a two-hour hang. The images
  table can: a healthy run lands a row every few seconds. The check now reads
  newest `images.created_at` (125–564 ms, measured) and `STUCK` needs both
  clocks — work staged for the window AND no sign of life (no completion, no
  row) in it. With that signal the threshold dropped 4h → 2h, because the
  largest healthy gap is the couple of minutes of housekeeping between passes.
- **A probe that cannot answer must say so in the body and fall back, never
  decide.** A dead database URL prints `PROBE FAILED — …` and the verdict uses
  the completion clock alone: a blip does not send STUCK, and a real hang is
  still named, just later. Negative-tested both directions before shipping.
- The tell for next time: **"last done 0.1h ago" in the same email as STUCK.**
  Any alert whose body contradicts its own headline is the check, not the
  system.

## 158 — The migration heals itself before it emails (2026-09-15)

Mason, after the false STUCK of lesson 157: "is there anything we can do to make
things get unstuck without me needing to fire off a session?" Every alert so far
had ended in a pointer to a session: kill the hung ingest, restart an agent,
open the popup and read why the extension stopped, reload the extension.

- **A remedy is only automatable when the system was already built to survive
  it — read that guarantee before wiring the action.** Each one here rests on a
  documented invariant, not on hope: `ingest-loop.sh`'s header says "safe to
  kill and restart at any moment" and the ingest writes bytes BEFORE the row
  with a resume idempotent per file, so SIGTERM on a STUCK child costs five
  minutes and re-does the in-flight photos; `kickstart -k` is what a reboot
  does; the extension re-arms its alarm on `onStartup`, so opening Chrome is
  enough; the backup sync is a nightly job run a night early. SPINNING and
  FAILING got none, because a restart does not fix code or data.
- **One try per episode, then escalate once, and say it all in the email.**
  A restart that fixes nothing is not improved by hourly repetition, and a
  remedy nobody is told about is a haunting. The state file records the remedy;
  the next check with the same verdict sends ONE "did not help" email; the
  recovery email names the remedy that preceded it.
- **`--heal <VERDICT>` exists so every remedy is PROVEN, not believed.** Ran
  each against the live pipeline: STUCK killed a run at 2,400 of 5,388 photos,
  the loop printed its fail-closed idle line within seconds and resumed the
  same collection on the next pass; UNBACKED pushed the ledger in 25s. Same
  rule as the negative-tested verdicts: a remedy that has never run is a
  comment.
- **The extension was mute to everything but a human at the keyboard** — its
  popup was the only place it said what it was doing, so the check could say
  STARVED and only guess why. It now POSTs the popup's status to the watcher,
  which files it with its own receipt time; "stopped for passwords", "dead
  worker, Chrome running" and "downloading X" are now three different lines.
  **And it reloads itself** when the brake reports a newer `manifest.json` on
  disk — bump the version with every change. That closes the "it is running old
  code — Reload it" chore for good — after one last manual Reload, because a
  Chrome restart does NOT re-read unpacked code (measured: two relaunches, the
  post-relaunch tick ran the old build both times). Worth knowing before the
  next time someone restarts Chrome to "pick up" an extension change.
- **`failed` rows lived outside every verdict.** A day where every download
  failed verification read as a quiet day. FAILING: nothing staged, nothing in
  flight, 2+ retirements since the last successful ingest, errors in the email.

## 159 — A BROKEN that was a starved Mac, hiding a 73 GB leak nothing was watching (2026-09-17)

The stall check emailed BROKEN: the disk brake timed out (4s, loopback) and the
Supabase row probe timed out (15s) in the same run; the watcher-restart remedy
did not help and it escalated. A laptop session could not reach the mini and
asked this one to look.

- **Two unrelated probes timing out in ONE run is the machine, not either
  service.** The mini had upgraded to macOS 27 at 08:38 and rebooted: load
  average ~30 with 56% CPU idle (Spotlight reindex, suggestd, fileproviderd,
  Time Machine, photoanalysisd). Memory fine, staging volume answering in 4 ms,
  Supabase answering in ~100 ms from the same box, the brake answering in 0.43s
  by the time anyone looked. `sw_vers` + `uptime` + `softwareupdate --history`
  named it in one command. The brake probe now retries once with a patient
  timeout: a brake that is down fails both, a starved box passes the second.
  The remedy that fired (restart the watcher) was harmless and useless, which
  is the right way for a wrong remedy to fail.
- **The real finding was in a line of the email nobody was alarmed by: "47 GB
  free, below the 80 GB start floor".** `~/pixieset-staging/ingested/` held
  73 GB across six collections. The ingest PARKS an archive there when its
  end-of-run landing check says "not yet", and nothing ever looked again:
  `release-sweep.ts` scanned `verified/` only, so its "kept 0 GB" line — the one
  the stall check quotes — was blind by construction. Every parked archive had
  all photos present and published and was short by 1–7 thumbnails at the time;
  all had since been healed. **A holding area with a writer and no reader is a
  leak with a delay.** This is the 2026-09-02 disk-full shape through a second
  door, which that sweep's own header describes.
- **The proof for releasing an archive is per FILE, and a thumbnail is not part
  of it.** Bytes land in R2 before the row exists, so a missing thumbnail is
  rebuilt from the original (`repair-stranded-images.ts`), never from the ZIP.
  The sweep now covers `ingested/`: 19,255 files checked, 0 missing, 72.5 GB
  released. Checked before releasing, in the asymmetric direction: the six
  events showed 0 stranded rows, so every frame had bytes AND a thumbnail.
- **Deleting did not free a byte until the snapshot was thinned** (46 GB before
  and after the release, 131 GB after `tmutil thinlocalsnapshots`). The loop
  already does release-then-thin in that order for this reason; anyone freeing
  space by hand on this Mac has to do both.
- The stall check now prints `parked` (GB in `ingested/`), so this number has
  a reader.

## 160 — An import froze for 4h20m on a run that only Inngest believed in (2026-09-18)

**What happened.** Autodesk University 2026 (6,110 photos) stopped at 4,088. Run 1 of `sps-pull` did its 40 slices and handed off (`status: continued`, nextOffset 4000) exactly as designed. Run 2 imported one slice (16:57→17:10 UTC) and then sat in Inngest as `Running` with nothing executing it. No `system_errors` row, no Vercel error, and the job row still read `running`. Mason found it by watching a number not move.

**Why nothing could recover it.** `sps-pull` runs one run per job (`concurrency: {limit: 1, key: jobId}`), so the zombie held the only slot. A plain re-send would have queued behind it forever.

**The durable record was Inngest's run list, not our row.** `GET /v1/events?name=sps%2Fpull.requested&received_after=…` → `/v1/events/{id}/runs` showed both runs in one call. The fix by hand was `DELETE /v1/runs/{id}`, confirm it reads `Cancelled`, then re-send. The first new photo landed about 5 minutes later.

**Root cause: unproven.** The one slice took ~13 min, close to the 800s `maxDuration`, while `ai-index` faces inserts on the same event were timing out (HNSW write load). The likely story is that Vercel killed the step and Inngest never recorded it. Not verified.

**The fix is structural: `spsPullWatchdog` (src/lib/inngest/sps-pull.ts, migration 084).** Every 15 min it looks for a queued or running job whose row has been quiet for 30 min. The row is written every 5 photos, so 30 minutes of silence is never a slow batch. It cancels that job's STARTED runs, re-sends, does this at most twice, then sends one `sps.pull-stalled` alert and hands the job to a human. Rules live in `decideWatchdog()`; the REST plumbing lives in `src/lib/inngest/rest.ts`. Manual trigger: event `sps/pull-watchdog.run`.

**What review caught before it shipped (each would have defeated the point):**
- **Counting `images_skipped` as progress meant the alert could never fire.** A restart re-walks the half-drained page, and every photo already there is re-counted as skipped. That read as recovery, so the budget reset every time. Progress is `images_done` only.
- **The resume path kept the old job's watchdog memory**, so an alerted job that got resumed read as "handed off" and went silent. `startSpsPull`'s resume now clears the four columns.
- **A run waiting for the slot is not a zombie.** Only runs with `run_started_at` get cancelled. If a waiting run exists, nothing is re-sent, because it will pick the job up. (Evidence that the field means the real start: the continuation event arrived 16:50:08 and its run started 16:57:46.)
- The verdict is memoized, so the row is re-read before cancelling. The watchdog runs one at a time. A failed cancel no longer stops the rest.

**Rules.**
- **A "Running" status is a claim by the orchestrator, not evidence of work.** Check the thing the work produces (here, `max(images.created_at)` and `updated_at`).
- **Any lane with `concurrency: {limit: 1}` can be wedged by one zombie**, and retries cannot help because they queue behind it. It needs a watchdog that works from OUTSIDE the lane.
- **Recovery signals must be ones the remedy itself cannot produce.** A restart generates skips, so skips cannot mean it worked.

**Addendum (same day): the deploy did not register the new function.** Vercel went Ready, but Inngest never learned `sps-pull-watchdog` existed: a manual `sps/pull-watchdog.run` event produced no run in 10 minutes. `curl -X PUT https://app.pixeltrunk.com/api/inngest` answered `{"modified":true}`, which proves the function list had been stale, and the next trigger ran clean (`checked 2, restarted 0, alerted 0`). **After any deploy that ADDS an Inngest function, PUT the serve endpoint and trigger it once.** A new function that is not registered fails in total silence: no error, no run. Existing functions hide this because they were registered long ago. Also measured: events wait ~3–7 min in `Scheduled` before starting on a busy afternoon, which is normal here, well inside the 30-minute stall window.

**Automated (same day):** `.github/workflows/inngest-sync.yml` runs on GitHub's `deployment_status` event (Vercel reports each deploy there). On a successful `Production` deploy it PUTs the serve endpoint, retries 5×, and FAILS unless the response says "Successfully registered". Negative-tested against a wrong path (exit 1) before shipping. Note: `modified:true` also appears when only the registered URL changes (the integration registers per-deployment URLs, this job the production domain), so it does not by itself mean a function changed. The 401 on an unsigned `GET /api/inngest` is the Inngest SDK refusing an unsigned request, not Vercel protection: the body is JSON from the function in pdx1.

## 161 — Six workers, one read-add-write, and a counter that ran short (2026-09-18)

**What happened.** Two completed SPS imports reported fewer photos than landed. "Everpure GSO Onboarding Headshots": `images_done` 1,080 against 1,090 rows, all with distinct `sps_image_id`, 0 failed, 0 skipped, never restarted. Autodesk University 2026: 6,107 against 6,112.

**The screen was not the problem.** The import screen's headline has read `landed` (a row count) since `bf6667c` (2026-08-11), so it showed 1,090 / 1,090. The counter fed the "Stopped. The N photos" line, the watchdog's progress signal and the job summary. Check which surface a number actually reaches before fixing "the screen".

**Cause, with evidence.** `applySliceResult` read the job row, added in JS and wrote the sum. Its comment called that safe because "a job runs with one worker". That is true across Inngest runs, and false inside a slice: `importSlice` runs 6 downloads and flushes every 5 photos, so two flushes overlap, both read the same row, and the later write erases the earlier one. The other suspect was a failed flush, which was claimed and then dropped. It was ruled out: today's production error log was complete (26 entries against a limit of 100) and had no "flush failed" line. Supporting evidence: every loss was a multiple of 5, and Everpure landed 5 photos within 300 ms three times. `scripts/triage/sps-pull-progress-race.ts` races both shapes against a real row. The old fold recorded **15 of 300**.

**Fix.**
- **Migration 085, `sps_pull_add_progress`.** One `UPDATE … SET images_done = images_done + $n`. Postgres serializes concurrent updates of one row on the row lock, so there is no window. The race probe: **300 of 300**.
- **`createProgressFlusher()`** claims each delta before the await and hands it back on a failed write by SUBTRACTING, not by restoring a snapshot. A restore would re-send another flush's claim.
- **The import screen** names a total that was counted too low ("2 more than the 6,110 counted when the import started, usually photos added in SimplePhotoShare along the way") instead of printing 6,112 / 6,110. For Autodesk that cause is certain: it had one job and no deselected photo landed. The copy says "usually" because `landed` counts every SPS row in the event, and rows left by an earlier import would also trip it. Also noted in review: a write that commits but loses its response is re-sent, so the counter can now run OVER by one flush. That is the better failure of the two.

**Rules.**
- **A comment claiming "one writer" is a claim to grep, not an invariant.** Count the concurrent callers of the write, including the ones inside one invocation (`Promise.all` workers), not only the ones the orchestrator schedules.
- **An accumulator that more than one path can write is an atomic SQL increment, never read-add-write in the app.** It costs one small function, and the app-side version fails silently and always low.
- **A race probe must run the broken shape as its control.** One clean run of a race is not evidence. The probe exits non-zero if the control fails to lose updates.

## 162 — "Teamphoto" took #1 on the wall, and the button to remove it was invisible (2026-09-19)

**What happened.** Mason found "Team Photo" at #1 on the /people wall of fame (4 events, 41 photos) and no way to say it was not a person.

**Why the filters missed it.** The filenames are `Teamphoto_25-12-02_AxosBank_574.jpg`, so the name before the date is ONE fused word. The session-word veto (lesson 152) splits on spaces, so it would have blocked "Team Photo" and never saw "team" inside "teamphoto". The single-word stoplist checks whole words only. So "Teamphoto" was admitted as a one-word person, like "Nachi". The pretty "Team Photo" label came from 10 face clusters named "Team Photo", which fold to the same key and win the display spelling.

**Fix.** `isLabelCompound()` (event-labels.ts) flags a word that breaks down COMPLETELY into two or more label pieces (session words plus photo/shot/pic nouns). Both the single-name shape check and the multi-word veto use it. Measured offline over all 29,192 distinct name tokens of 6+ letters (parsed names, filename prefixes, cluster names): exactly 7 hits (awardsdinner, teamphoto, teamphotos, teamshots, groupphoto, groupshot, teamshot) and no real person. The complete-breakdown requirement is what keeps Shotwell, Partyka and Grouper safe.

**The button.** "Not a person" existed on every card, but on desktop it was `opacity-0` until hover. Mason's pointer was over card 2, so card 1's control never appeared. The podium now shows it as quiet text in the always-visible meta line, and the spotlight's header offers it too. The dense tiles keep the hover chip, because a control on every face of a 6-column grid is noise.

**Measurement note.** `people-index-diff.ts save` failed twice with PostgREST's "Timed out acquiring connection from connection pool" while the migration ingest and AI indexing were loading production. Two failures was the stop signal. For a rule that only REMOVES, the offline token scan is a stronger test anyway: it lists every name the rule can possibly touch, rather than the cards that happen to be on today's wall.

**Rules.**
- **Any vocabulary check on names must also see words typed without a space.** Filenames fuse words (lessons 142, 149, 153), so a veto that splits on spaces has a fused twin that passes.
- **A destructive control can be quiet, never invisible.** Hover-reveal is fine on a dense grid only if the same action is reachable somewhere always visible (the spotlight here). Discoverability is part of "does the control exist".

## 163 — 31 parts at once, 14 never landed, and a build that outran its wait (2026-09-24)

**What happened.** The first run on the Mac Studio retired servicenowsko26 (34,274 photos, ~100 GB, 31 parts) after three attempts. Attempt 1 gave up polling at 35 minutes. Attempt 2 got links, started all 31 parts within a minute, and 17 landed (55 GB) while 14 died as NETWORK_FAILED. Attempt 3's fresh build timed out at 35 minutes again.

**What the records showed (all offline, zero Pixieset traffic).** Chrome's History database was the durable record, because the status file keeps only 12 log lines and `watch.log` has no timestamps.
- **The links were not expiring.** The final URL has no expiry parameter, Pixieset links last 7 days (`lib/store.mjs`), and ten parts died with zero bytes seconds after starting.
- **"At the same moment" was the tick, not the failure.** 14:32 UTC is when the scheduler noticed. The doomed parts were marked from their first second: Chrome never gave them a filename (`Unconfirmed NNNN.crdownload`), and they never got a History row, so they show up as **gaps in the `id` sequence**.
- **Loss scaled with parallelism:** 1 of 21 (hiltonsummit), 4 of 20 (servicenowsko2025), 14 of 31, none in any set of 8 or fewer. And parallelism bought nothing, because the wired link tops out near 100 MB/s and 4-5 parts already reach it.
- **The build took ~40 minutes.** Attempt 2 got ready links about a minute in, which reads as it picking up attempt 1's finished build (an inference). That matches atlassian-team26expo's rate (46 GB in 19 min).

**Fix (extension v1.2.0).** At most 6 parts in flight, the rest started by `downloads.onChanged` with each tick as the backstop. The build wait scales at 2.5 min per 1,000 photos (35 to 90), with a slower poll so a longer wait sends fewer requests. The drive lock goes from 50 to 110 minutes. The disk gate counts only the parts still missing: it would have needed 160 GB free for a retry whose real need was ~45 GB. A named repair requeues servicenowsko26 at the front, and its 17 landed parts are reused by `alreadyHave()`.

**Rules.**
- **Parallelism past the link's saturation point is pure risk.** Measure MB/s per part-count from History before choosing a concurrency. Here it was 4-5.
- **A timeout that is FLAT across inputs spanning 100x in size is wrong for one end of the range.** Scale it by the size you know before you start waiting (the photo count from the set picker).
- **A capacity gate must ask about the bytes still to come, not the whole job.** Otherwise the resume path, the one that saves the most, is the one the gate refuses.
- **Absence of a row is data.** An id gap in an append-only log (Chrome's `downloads`) located every lost part exactly, with no probe.

## 164 — Deleting an event leaked 45 GB, and the failure counter could never count (2026-09-24)

**What happened.** `DELETE /api/events/[eventId]` listed image keys with `.range()` paging and no `.order()` (lesson 88: pages can skip rows, and a skipped row's file is never collected). Then it ran R2 cleanup as `void Promise.all(...)` *after* returning, so Vercel could freeze the function partway through a large event. A sweep (`scripts/triage/event-orphan-sweep.ts`) found **9 dead `events/<id>/` folders holding 58,597 orphaned objects (45.29 GB)**, 14,650 of them originals. After Mason approved, `--delete` removed all 58,597 (0 failed), and a fresh listing then showed 0 orphans with all 1,616 still-referenced files present.

**Two traps found while fixing it.**
- **`deleteImageAssets` never rejected.** It caught each per-key failure and logged it. `merge-au2026.ts` counted `Promise.allSettled` rejections to get `r2DeleteFailures`, so that count was always 0 and could never catch a failure. The function now returns the list of keys that failed.
- **A prefix delete would have destroyed live photos.** Consolidation moves ROWS into the kept event and leaves their FILES under the deleted event's folder. The dead DAIS copy (`26ca7bed…`) still holds 1,584 objects (396 frames) that live **GOOGLE CLOUD // DAIS 2026** rows point at. Cleanup is key by key, and it skips any key that a remaining row still references (`src/lib/events/purge-assets.ts`).

**Rules.**
- **Work after the response goes in `after()`**, with a `maxDuration` that covers it. `void promise` in a route is work the platform may never finish.
- **A best-effort helper that swallows errors must return what failed**, or every caller's failure count reads zero.
- **An R2 folder name is not ownership.** Before deleting by prefix, ask whether any row outside the owner points into it.

## 165 — One EXIF reader stored three different capture times, and the offset tag lies when the zone was never set (2026-09-24)

**What happened.** The AU2026 merge found the SPS pull and the direct upload storing `taken_at` 7 hours apart for the same file. It looked like two bugs. It was one: `extractExif()` let exifr revive `DateTimeOriginal` (a wall clock with no zone) with `new Date(...)`, which reads it in the zone of **whatever process runs it**. Vercel is UTC; the mini and the browser are Pacific; a browser upload from a travelling laptop is whatever that hotel was (two upload galleries came out 4h and 5h off). `OffsetTimeOriginal` was never read.

**Measured (read-only, one frame per event over 353 events, `scripts/triage/taken-at-offset-probe.ts`).** 62% of events carry the offset tag, from −04:00 to +00:00. Offsets extrapolated to whole events: ~300k of ~500k rows would move under the corrected reader. Not backfilled.

**Fix.** `src/lib/upload/capture-time.ts` is the one home: raw string (`reviveValues: false`), offset wins, no usable offset → `America/Los_Angeles` DST-aware (Mason's pick: it is what the mini and laptop already stored for untagged files, so they do not move). Intel notes' client reader goes through it too. `twin-skip.ts` now matches a frame on its corrected instant **or** either legacy instant, or it would have gone blind on existing rows the day this shipped.

**The premise was wrong, and the histogram said so.** The brief called 09:27:35Z (tag −08:00) the "true" AU time. AU was at the Venetian; the R3's raw clock runs 19:00–06:00, so believing the tag puts a booth open 8pm–7am. That clock was ~11h fast. A zone rule cannot fix a wrong clock; what the fix buys AU is that both paths now agree.

**`+00:00` is treated as no tag.** The bodies that wrote it also wrote `2000:01:01` and 2023 clocks, and Kinexions (Las Vegas) reads 9am–4pm as Pacific but 2am–9am if `+00:00` is believed. Tags ARE right on configured bodies: Hotel Data (Dallas, −05:00) lands at 8am–4pm local, PG&E (SF, a body left on Eastern) at 10am–4pm instead of 1pm–7pm.

**Rules.**
- **A date parsed without a zone is parsed in the runtime's zone.** Any code that turns a zoneless string into an instant must name the zone, or the same file gets a different answer on every machine. Test under `TZ=UTC` and another zone.
- **Check a "true value" against the shape of the whole set before building on it.** One sample time looked authoritative; an hour histogram of the event showed it was a 3am booth.
- **Metadata that defaults silently is not evidence.** A tag written by a camera that was never configured (`+00:00`, year 2000) carries no information and must not outrank the fallback.
- **Fixing a key's reader breaks every matcher keyed on the old values.** Before shipping, list the matchers (`twin-skip`, `consolidate-duplicates`) and teach them the legacy keys, or backfill first.

## 166 — A deleted event kept its guest list, and a duplicated one borrowed it (2026-09-24)

**What happened.** Event delete removed image files only. Each event's `branding/` (logo), `covers/` (cover raster) and `attachments/` (the SPS guest list, which is PII) stayed in R2 forever. Before deleting those folders wholesale, I checked whether another event could point into them. One path could: `POST /api/events/[id]/duplicate` copied `settings` verbatim, including `settings.guestList`. That gave the copy a pointer into the ORIGINAL event's folder, plus the same token hash, and the token lookup returned whichever event it hit first. The live data was clean (6 guest lists, all in their own folders, no shared hashes), so this was latent.

**Fix.**
- `readGuestList(settings, eventId)` ignores a key outside that event's own `attachments/` folder. This is the same pin `pinnedCoverLogoKey` gives logos.
- Duplicating an event drops `guestList`.
- Delete then clears the three owned folders (`purgeEventOwnedFiles`). It runs independently of the image purge, so a failure in one cannot strand the other.
- `deleteR2Prefix` refuses anything but `events/<id>/<folder>/`.

**Rules.**
- **A folder is safe to delete wholesale only when every reader pins its keys to that owner.** Pin first, delete second.
- **Copying a settings blob copies every pointer in it.** When a JSONB bag holds keys, tokens or PII, a duplicate path must list what it drops.

## 167 — The taste learner scaled with the archive, and learned from dumps (2026-09-24)
**What happened.** Building the "Include a Highlights section" toggle, the first live fill died on a statement timeout inside `trainHighlightDirection`. The learner was designed and validated on 13 events / 782 picks. The Pixieset migration had taken it to **288 sections / 46,095 picks**, and every fit read all of them, about a gigabyte of embeddings. So the *manual* Highlights generator was broken the same way, unnoticed. Two more things hid inside that loop:
- **56 of 73 native Highlights sections held more than half their gallery** (median 100%), left over from the "upload dump lands in Highlights" era. A 100% dump was eventually skipped (no negatives), but only after paging every embedding in the gallery to find that out.
- My first fix made it **slower** (79s → 131s): I sized each gallery with a count on `images`, which is 5.3 s per call under load (the lesson-51 hot-table trap), and ran 20 at once.

**Fix.** Judge a dump from the unpicked page the learner reads anyway (picked share > 25% stops it, measured keep rates top out at 18%) *before* reading any pick embeddings. Take the 20 newest sets, 100 picks + 200 unpicked each: about 6,000 embeddings, the validated scale. Fit 3 at a time, and skip a set whose read fails instead of failing the fit. Result under full migration load: **66 s, 1,231 picks** (it had been a timeout). Order the unpicked page by `(created_at, id)`, which is indexed; `order("id")` alone cost 7 s on a 19k gallery.

**Rules.**
- **A learner that reads "all past examples" has a cost that grows with the archive.** Cap it at the scale it was validated on, and write the cap next to that number.
- **Time each query before parallelising.** The instrumented run (one line per query) found the 5 s count in a minute. Two rounds of guessing had made it worse.
- **A training set is only as clean as the definition of "a pick".** Filter on what the photographer could plausibly have chosen (share of the gallery), not on the section's name.
- Machine-filled Highlights (migration 086) are excluded from training by `highlights_auto_count`. The fail-able test put a set on the NEWEST gallery (so it is inside the 20-set window): machine-owned left the count unchanged, hand-picked moved it.

## 168 — Background indexing took down pages for finished galleries, and the page left no trace (2026-09-24)
**What happened.** Mason's event page showed "Failed to load event" on Autodesk University, a gallery whose AI processing finished days ago. He reasonably asked why background work could break a finished gallery. The page reads the same tables the indexer writes to (`images`, `faces`), on the same disk. With about 32,000 migrated photos waiting and two indexing runs writing faces into the HNSW index, the page's own reads slowed down enough to fail. The same count on the same gallery measured **5,254 ms under load and 96–143 ms once the database was quiet**, identical data. Nothing recorded the failure: the event GET's catch was a bare `console.error`, so the only evidence was his screenshot.

**Fix.** The event GET now reports `events.detail` through `reportSystemError`. `ai-index` runs **one at a time** (was 2). Mason chose a slower backlog over slow pages, and the note says to raise it only after the migration.

**Rules.**
- **"Finished" is a property of the data, not of the load.** A read of completed rows still queues behind every write on the same disk. When a page fails during a backfill, time the same query loaded and quiet before blaming the page.
- **Every route that can show a user an error must leave a `system_errors` row.** A failure a human sees and the system does not is the worst kind to debug later.
- **Check the theory against the code before reporting it.** I suspected the page was downloading every photo's AI fingerprint (98.9 MB vs 9.6 MB for this gallery). The route already selects lean columns, so the measurement was real but irrelevant.

## 169 — The pre-push live check printed "null" mid-ingest and called it a result (2026-09-24)
**What happened.** `scripts/triage/live-activity.ts`, the documented pre-push check for live events, printed `images uploaded in last 6h : null` while the Pixieset ingest was writing images minutes apart. It ran an exact count over ~600k `images` rows with no usable index on `created_at` alone; under ingest load that hit the 15 s service-role statement timeout, and the script destructured only `count`, so the error vanished and `null` printed where a number belonged. "Events dated today: 0" had the same flaw. The check also could not have answered its real question even when it worked: thousands of migration uploads an hour would have read as a live event.

**Fix.** Every query goes through `must()`, which throws on `error`; any failure exits **1** with "the answer is unknown, not quiet". Image queries are scoped to the 38 live events (`.in("event_id", liveIds)`), which Postgres serves from `idx_images_event_created (event_id, created_at)`: **40 ms** measured, versus ~0.9 s for a global 6 h range scan and a timeout for the exact count. Pixieset-migrated events (`settings.pixiesetCollectionId`, 355 of 393) never make the verdict LIVE. Verdict is an exit code: 0 quiet, 2 LIVE, 1 failed. The event-date check now covers local yesterday..tomorrow, since `toISOString()` gave the UTC date and an evening Pacific event is tomorrow in UTC. Verified live: 3.3 s, exit 0 while the ingest wrote rows 0 m ago; a bad column name exited 1 with the Postgres message; a 120-day window exited 2 naming a real event.

**Rules.**
- **A safety check that can print `null` is a check that can pass without looking.** Unwrap every result through one helper that throws on `error`, and give "failed" its own exit code distinct from "all clear".
- **Ask the question the check exists for, not the one that is easy to count.** "Images in the last 6 h" is a proxy; "uploads to a real event" is the question, and the schema already carried the discriminator.
- **Scope a hot-table query by an indexed leading column before filtering by time.** A composite `(event_id, created_at)` index does nothing for a global `created_at` range; an `IN` list of event ids turns it into a handful of index probes.

## 170 — A rename changed the filename and left the name in charge (2026-09-27)
**What happened.** On eBay RCG MiniCon, one guest's name field at the booth held a pasted list of filenames, so 7 frames were stored with `parsed_name` "4kVert 3.jpg4kVert 4.jpg… eBay Bone". Mason renamed them in the editor. The caption did not change and she stayed a separate stack from her own Gels frames, because `POST /api/images/batch` `rename` wrote only `original_filename`, while `personNameFromParts()` (stacks, /people, the face namer) reads `parsed_name` FIRST. Upload and the SPS pull both store `parseFilename(name).name`; rename was the one writer that did not.

**Fix.** Rename stores `parsed_name: parseFilename(newName).name` beside the filename (`ad4e668`), so a renamed photo is indistinguishable from one uploaded under that name; partial failures go to `reportSystemError`. The 7 rows were repaired by hand. The rename had also been typed "Laure Poore", which would have kept her split even with the fix; the repair used "Laura", the spelling Mason gave. Verified with `buildDisplayStacks` over the live section: Laura Poore = 14, one stack.

**Rules.**
- **A derived column has as many writers as the column it derives from.** Adding a column that is parsed from another one means auditing every write to the SOURCE column, not only the inserts. Same shape as the NOT NULL DEFAULT rule in workflow.md: history was right, one writer made the future wrong.
- **When a user fix "didn't take", read the row before the code.** Printing the two name columns showed both causes in one query: the stale `parsed_name`, and the "Laure" typo no code fix would have caught.
- **PostgREST caps a read at 1,000 rows even with `.range(0, 1999)`.** My first verification returned "Laura Poore = 10" from 1,000 of 1,379 rows. Page in 1,000s and print the row count beside the answer.

## 171 — The database froze for 17 minutes with nothing in its logs (2026-09-27)
**What happened.** At 02:25 UTC (7:25 pm Pacific) Postgres stopped logging mid-checkpoint and stopped accepting connections. Edge traffic fell from 300-600 successful requests a minute to about one, all 5xx; the Management API health endpoint said `db=UNHEALTHY "Failed to connect to database"`. No PANIC, no disk-full, no out-of-memory line. Supabase status showed no incident. Disk was 7.9 GB of 12 GB. A restart through the Management API (`POST /v1/projects/{ref}/restart`, Mason approved) brought every service back healthy at 02:42.

**Cause: unknown.** Leading hypothesis only: memory exhaustion on a small instance (`max_connections` 60) under the migration's steady face-index writes. It is not proven, and the load had run at the same level all day (about 15 statement timeouts and 60 killed PostgREST threads per hour for 24 hours). The dashboard's memory and disk-I/O graphs would settle it.

**Rules.**
- **Find the cliff before diagnosing.** Per-minute edge-log counts (`countIf(event_message like '%| 2%')`) gave the exact minute of the outage; per-hour timeout counts showed the timeouts were NOT new. Without that split I would have blamed the background noise.
- **Checkpoint `write=` seconds are not a disk-health signal here.** They run 120-270 s all day because the write is spread across the 5-minute interval. I called it disk starvation at first, then withdrew it after reading 12 hours of history.
- **The health endpoint and the restart need no database connection**, so they work when `db-sql.ts`, `execute_sql` and PostgREST all time out. Script: read the keychain token inside the process, check `/health?services=db,rest,auth`, restart only if db is still unhealthy, then poll project status (`RESTARTING` then `ACTIVE_HEALTHY`) and prove recovery with a real DB-backed route.

## 172 — The /people rebuild grew with the square of the archive and took the site down (2026-09-28)
**What happened.** From ~09:43 PT the site slowed and from 10:02 to 10:14 every database-backed route timed out. `pg_stat_activity` showed 18-21 of ~25 connections running the same query: the /people index build (`buildPeopleIndex`, `index-people.ts`), retried by Inngest after it failed. It counted every photo and fired one OFFSET page per 1,000 rows, ALL concurrently. The comment above it said "~18 round-trips"; at ~730,000 photos it was ~730 simultaneous requests, and OFFSET made the Nth page scan N x 1,000 rows first, so total work grew with the square of the archive. 742 of 742 page reads failed. The Supabase health endpoint said "healthy" throughout, because the database and PostgREST were alive; only the pool was exhausted.

**Recovery.** Deployed a bounded read (`8a5bfd8`), then drained the retry still running on old code by `pg_cancel_backend` on the rebuild's exact query text (92 cancelled in 20 s; read queries only). Site back at 10:14.

**The fix took three tries, each measured.** (1) Keyset over sixteen id ranges with `event_id IN (574 ids)`, 4 at a time: bounded, site stayed up, but pages timed out, because the planner estimated that IN filter at ~15k rows when it matched nearly the whole archive, so every page bitmap-scanned and re-sorted its entire id range. (2) One gallery per query, keyset by id, 4 galleries in flight: 3 of 1,194 pages still hit the 15 s limit, on the 8k-11k-photo galleries, because with only an `event_id` index each page fetched and SORTED the whole gallery. (3) Migration 087 adds `(event_id, id)`: each page is an ordered index range scan that stops at the LIMIT. Measured against production: 1,298 pages, 0 failures, slowest 1.06 s (was 15.2 s), 902,229 photos in 136 s.

**Rules.**
- **Concurrency must never be a function of data size.** "One request per page, all at once" is a fan-out whose width is the archive. Fix a small worker pool (4 here) and let the data size change only the duration.
- **OFFSET paging over a growing table is quadratic.** Use keyset (`col > last order by col limit n`) with an index whose leading columns match the filter AND the order, or each page re-reads everything before it.
- **An `IN` list that covers nearly everything is a planner trap.** Estimates for large IN lists are wrong in the direction that picks bitmap-and-sort. Query per partition instead.
- **A health endpoint answers "is the process alive", not "can a request get a connection".** Prove recovery with a real database-backed route, as in lesson 171.
- **Read a probe's output shape before trusting it.** Twice today a probe was blind: supabase-js sends `.range()` as a Range HEADER, so "offset=" never appears in edge logs, and the edge log truncates the ~20 KB `event_id=in.(…)` URL before any later filter. A marker must be proven matchable first.

**Addendum (2026-09-29): the wall had been dead for two weeks, for a second reason.** Running `rebuildPeopleIndexSnapshot` by hand after the index fix failed in 2 s with `HeadersOverflowError`: `loadFaceMembership` put every gallery id in one `.in("event_id", …)` URL, 23,578 characters at 606 galleries. The snapshot's `builtAt` was **2026-09-14**, and `system_errors` held 16 `people-index-refresh` rows since then. Nobody saw them, so the People wall silently showed a two-week-old archive (9,504 people; the rebuilt one has 56,599). The person spotlight failed the same way. Fixed in `197e918`: gallery lists go 200 at a time, the 132-way face fan-out runs through a pool of 4, and the spotlight loads only its own identity's clusters (79 s → 33 s for Laura Poore). Verified by a full production rebuild in 268 s.
- **A snapshot's age is its health check.** "Built 15 days ago" answered "is /people working" in one read; nothing was watching it. Anything served from a cache needs an alarm on staleness, not just on errors.
- **`.in()` is URL length, again** (lesson from `check-duplicates`, CLAUDE.md). Any `.in()` over a list that grows with the archive (galleries, people) must be chunked. Grep for `.in("event_id", [...` whenever the gallery count jumps.
- **Still open:** a spotlight for a COMMON name times out (Steven Hughes: statement timeout at 15 s), because the candidate filter is `ilike '%token%'`, which no btree index serves. A trigram index would fix it at a memory cost; not built.
- **Correction, same day: "production never rebuilt" was a broken probe.** Two /people loads (08:47, 09:06 UTC) left the info@ snapshot unchanged, which read like a stuck Inngest run holding the one-per-user slot. The runtime log showed `GET /api/crew 403` on the same load: the browser's act-as had lapsed overnight (12-hour cookie), so the page was mason@'s, and it asked to rebuild mason@'s nearly empty wall. Nothing about info@'s trigger was tested. **Before testing a per-user job from a browser, confirm WHICH user the session is.** The Intel 403 is a one-line tell (Intel is info@-only).

## 173 — A hand became a reference face, and one bad reference asked about 11 strangers (2026-09-30)

**What happened.** The "Who is this?" tray showed "Is this Vijaya Kumar Vegi?" on six cards across six galleries, every one pointing at a close-up of a man's hand, and "Is this Semhar Negassa?" pointing at a hand too. Nothing on the cards could be opened to check.

**Two causes, one shape: a face that was nobody's evidence became a reference.**
- The **filename namer** gave a frame's name to EVERY face in it. The detector found Semhar's hand in two of her own headshots (quality 0.24–0.30 beside her face at 0.77–0.87), those two faces clustered, and the cluster took her name from the filenames.
- The **reference centroid** averaged every face in a named cluster. "Vijaya Kumar Vegi" was 9 background faces from crowd shots (7–42 faces per frame, quality 0.007–0.27), named by one human Confirm at 0.558. Blurry or non-face embeddings sit near the middle of the space and match everything a little, so that one centroid was the best match for 11 unrelated clusters at 0.59–0.71, just over the 0.55 floor.

**Fix.** One rule in two places: **a filename, and a reference, belong to a frame's SITTER** — its highest-quality face, ties on id — and a reference face must also clear the 0.15 seed floor. `sitterFaceByImage()` in `cluster-event.ts` gates the namer's vote; migration 088 gates `refresh_person_reference_centroids`. They are twins; change both together. Measured before shipping over all 26,458 references: 24,781 unchanged, 1,455 lost background faces, 221 dropped (every one built from group frames, "HR Team" among them).

**And the card now opens.** Clicking the faces or the question opens `SuggestionReview` (same shape as the event page's "Is this X?" modal): both groups' frames, the claimed face ringed on group shots, enlarge on click, Confirm / Not them / Not a person in the header, ← → between cards, and a decision advances to the next card. The enlarged frame is what exposed the hand. Photos come from `GET /api/people/identity-suggestions/[id]/photos`.

**Rules.**
- **A group shot is not evidence of who a face is (lesson 96) applies to REFERENCES too**, not only to suggestion types. The rule was written for mislabels and splits and never reached the centroid.
- **A reference that is everyone's best match is a hub, not a person.** Eleven pending cards naming one person across six galleries was the tell, visible in one `group by suggested_name`.
- **A decision UI must let you see the evidence.** Two 80px crops made a hand look plausible; the full frame made it obvious in one second.
- **The whole-archive centroid refresh no longer fits one statement** (it passed the 120 s guard twice at 26k references and rolled back). Rebuild per gallery: `npx tsx scripts/triage/rebuild-reference-centroids.ts <userId>` (~2.5 s a gallery).
- **A confirmed name stays.** "Vijaya Kumar Vegi" on those 9 background faces in "PWC Event Photos" was a human's Confirm; the rule removes its reference, not its name. Clearing it is the owner's call.

## 174 — The share email had a button all along; the preview never drew it (2026-10-04)

**What happened.** Mason asked for the gallery link and the guest-list download to be buttons instead of links, working from the composer's preview pane. The sent email already carried a solid "View Gallery" button: `renderEmailShell` appended one after the body. `EmailPreview` was a hand-built React copy of the shell's layout and had no button in it, so the person composing had been looking at a picture that was not the email. The real email also doubled the CTA (the typed link mid-letter, the button after the sign-off).

**What changed.** `renderEmailContent()` in `src/lib/email/shell.ts` is the body cell on its own, and both the send route and `EmailPreview` call it. The preview no longer redraws any card.
- **Gallery button placement, first match wins:** a `{gallery_button}` token; else a paragraph that is NOTHING BUT a link to the gallery becomes the button in place (and keeps the link's own words as its label); else the button is appended. Matching is on the URL's path, and the button always carries the verified `galleryUrl`.
- **Password and PIN ride inside the gallery button's card.** One job, one card.
- **The guest list is a second button on its own card**, with the file's name and size, always last. It was anchor text on purpose until now; Mason reversed that. It shipped outlined on the same near-white card, and the same afternoon he picked, from rendered options, a mid-grey card (stone-200) with a solid ink button: an ink card was "too dark", green cards "too green", and emerald stays the gallery's color.
- **Every button is one size**: 240px wide, same padding and type, only the fill differs. The two had different padding and font size and read as different heights side by side.
- Typed body links get an inline color, and buttons carry `mso-padding-alt` for Outlook. **Not verified in Outlook itself.**

**The review caught what the tests did not.** The first link-line pattern used `.*?` for the href and "anything but `</a>`" for the text. TipTap's HTML has no newlines, so both ran across the whole body. A fresh-context reviewer found, with inputs: a paragraph opening with `<a href="GALLERY?utm=…">` plus any later `</a></p>` collapsed every paragraph between into one button; an earlier link-then-prose paragraph hid the real link line; and `'<p><a href="x">'` repeated 400 times (6 KB) took 8.6 s. All 36 tests were green at the time. Also `replace(token, string)` treats `$$` and `$&` as patterns, so a password "Ca$$h" was mailed as "Ca$h" on the token path (older than this change).

**Rules.**
- **A preview that re-implements the thing it previews will drift, and it drifts toward under-reporting.** This file's own comments recorded it happening three times (password card, PIN card, guest-list card) before the missing button. Render the preview FROM the sender's output. This replaces the older advice that `normalizeBodyForEmail()` is the only place body HTML is touched: `renderEmailContent()` is, and it also styles links and places the gallery block.
- **In a regex over single-line HTML, every group must be bounded to its own tag**: `[^"'<>]*` for an attribute value, a stop at the closing tag AND at the next block boundary for text. `.` and `[\s\S]` are the same thing when there are no newlines.
- **Pass a function to `String.replace` whenever the replacement contains user data.**
- **Test a hostile input under a hard time limit.** A synchronous regex cannot be interrupted by the test runner's timeout; the unfixed pattern hung vitest until it was killed. `perl -e 'alarm 60; exec @ARGV' npx vitest run <file>` is the kill switch on macOS, which has no `timeout`.
- **A fixed-width element inside nested email tables does not shrink: write `width:100%;max-width:Npx`, never `width:Npx;max-width:100%`.** The second form pushed the email 20px wider than a 360px phone, because a percentage max-width is ignored when the parent cell sizes to its content. Found by MEASURING the rendered buttons at 600/375/360/320 in headless Chrome (`scrollWidth` against the frame width, each button's box), not by looking: at desktop width both forms look identical. Outlook ignores max-width, so the button also carries an `<!--[if mso]>` wrapper table that pins the width there.
- **Color choices get rendered side by side from the real markup before anyone argues about them.** Three rounds of five-across sheets took minutes each and settled what a description would not have.
- **Before asking "make X a button", and before building it, render what is actually sent.** `/dev/email-html` shows the mail-client render and the composer preview on one page.

## 175 — The archive outgrew its database and 93 alarms said the wrong thing (2026-10-04)

**What happened.** AAOMS 2026 (7,104 photos, pulled from SPS on 10-03) finished transferring and sat at "Queued" for a day. The transfer was fine. AI indexing had tried it three times, failed on `faces insert: statement timeout`, and given up, and the 30-minute sweep that should have re-requested it was failing too.

**Root cause: the database machine, not the code.** The project was still on Supabase's smallest paid compute (Micro, 1 GB memory, 256 MB shared buffers), holding 9.9 GB of data against a recommended 10 GB. The two HNSW vector indexes had reached 691 MB against 768 MB of cacheable memory, so every new face was woven into the graph by reading from disk. A 50-row face insert went from ~0.1 s (August, measured) to a mean of **8.3 s** against a 15 s limit. Measured consequences:
- about 4 of every 5 indexing batches timed out (1,017 in 48 h), each discarding a Modal pass already paid for (~$18 in two days, estimated at ~1.8¢ a pass);
- throughput fell from ~90,000 photos a day (09-24) to 9,000–17,000 while the migration landed 40,000+ a day, so the backlog reached **471,923 photos in 333 galleries**;
- `events_needing_ai_index` grouped the whole backlog to pick the next galleries: **18.4 s**, over the limit, so the sweep failed on **all 96 runs for 48 hours** and nothing that landed after 10-02 18:37 UTC was ever requested.

**Fix.**
- Compute resized Micro → **Medium** (4 GB, ~$60/month; Mason's call). Restart took ~40 s. Verified from inside: shared buffers 1,024 MB, 120 connections. Indexing resumed with no timeouts; one gallery driven directly ran at 48 photos a minute.
- Migrations 090/091: the queue function **picks galleries first and counts only those** (120 ms at the same backlog), ordered **live galleries first, then newest shoot** instead of oldest-waiting (migrated galleries carry `settings.pixiesetCollectionId`), skips galleries with uploads in flight, clamps at 50.
- **The lane works a plan** (`src/lib/ai-index/plan.ts` + `sweep-plan.ts`: the first galleries in that order holding ~4,000 photos, at least 2; ~8,000 once the lane went to two at a time). The sweep wakes the plan; **every `ai-index` run checks at its start that its gallery is in the plan and otherwise does nothing** (`skipped: "not-next"`); a run that finishes a gallery wakes the plan again. Before this a run indexed whatever woke it and re-queued itself until done, so every gallery ever woken kept a seat in the rotation and a new priority order could not take effect for days. If the plan cannot be read, a run indexes anyway.
- Face inserts **halve their chunk on a timeout** and re-send the same rows (`face-insert.ts`), so a slow database costs time, not the GPU pass. The smaller chunk carries across a run's batches, no statement starts after 11.5 minutes (the route dies at 800 s, and a platform kill reports nothing), and an absorbed timeout is written to `system_errors` as `ai-index.slow-insert` without an email, so the capacity check still sees it.
- **Capacity check** (`src/lib/monitoring/capacity.ts`, hourly `capacity-check`, `scripts/capacity-check.ts`, migrations 089/090): reads vector indexes against memory, data against the compute size's recommended ceiling, connections, the statement-timeout rate, sweep failures, and whether the AI lane is alive and gaining. One plain-language email with the resize and its price attached, once a day per finding unless it worsens. Every reading is kept in `capacity_snapshots`.

**Rules.**
- **An alarm that repeats a symptom is not an alarm about the cause.** `reportSystemError` sent 93 emails in 48 hours, all "ai-index failing: statement timeout". Correct, hourly, and useless: nothing said "resize the database". Timeouts in several contexts at once are a capacity signal; alert on the cause, with the action and its cost.
- **When anything is slow, stuck or timing out, run `npx tsx scripts/capacity-check.ts` FIRST.** This investigation read queues, job rows and code for an hour before reading `pg_settings`. The memory note from 09-27 had even named the suspect ("leading hypothesis: memory on a small instance") and nobody measured it.
- **A vector index must fit in memory.** HNSW insert cost is flat while the graph is cached and falls off a cliff when it is not. The number to watch is index size against `effective_cache_size`, not row count. The collapse was measured at 90%; where it began was not, so the check warns at 50%.
- **A helper query that scans the backlog fails when the backlog is biggest**, which is exactly when it is needed. Migration 058 replaced an unordered `.limit(5000)` with "one grouped pass over the unindexed set" and called it cheap; it was, at 5,000 rows. Pick first, count after, and clamp the limit in SQL.
- **First-in-first-out is fair inside one import and wrong across kinds of work.** A client gallery from last week waited behind 419,014 archive photos. Order by what people are opening now: live work before backfill.
- **A priority order only matters if the worker obeys it.** Reordering the queue query changed nothing by itself, because the queue that decided execution was Inngest's, filled with self-continuing runs. With a single-concurrency lane, put the "is it my turn" check inside the run.
- **A hand-driven backfill and the lane must not work one gallery at once.** Both select the same lowest-id batch, pay Modal twice, and can interleave `faces delete`/`insert` into duplicate faces. `scripts/backfill-ai-index.ts --event` is for a gallery the lane is NOT working; it also does not fire face clustering (only the lane's final run does).
- **A capacity check must report its own blindness.** The catalog reading and the backlog count are separate functions on purpose: if the database is too slow to count, the first still answers and the failure of the second is itself a finding.
- **Disk is the one limit that already scales itself** (Supabase grows it 50% at 90% full on Pro; it went 8 → 12 GB that way and was at 88% on 10-04). It is not readable from SQL, so the check does not cover it.
- **A fix that absorbs a failure must keep the failure visible.** The first version of the shrinking insert only logged to the console, which would have erased the one signal (timeouts) the capacity check was being built to read. Caught in review, not by me.
- **"Stalled" is work that waited, not a lane that is quiet.** Time since the last success fires every busy morning (idle overnight, upload at 9:00, "600 waiting, nothing for 15 hours"). Compare against a stored reading from that long ago. Also caught in review.
- **Known limit:** a gallery whose runs throw at the database level collects no attempts and keeps its place at the front of the plan; two such galleries holding 4,000+ photos each would block everything behind them. `ai-stalled` is what reports it.
- **`ai-index` global concurrency went back to 2 the same day** (Mason, 10-04; it was 1 from 09-25, lesson 168). The reason for 1 was page slowness on the 1 GB database; on Medium the page-load photo count measured ~4 ms with one lane running. The plan target went from ~4,000 to ~8,000 photos to keep both slots busy. If pages slow while indexing runs, this goes back to 1 first.


## 176 — A finished SPS import could never go back for the photos it failed on (2026-10-04)

**What happened.** AAOMS 2026 finished its pull at 7,104 of 7,109 during the run of database timeouts that ended with the resize to Medium. The job was marked `completed`, and `startSpsPull` answers "already imported" for a completed job forever, so the five photos had no way in from `/events/import`. The job's `failures` list named nine photos; four of those were in the gallery.

**What was built.** Every pull now ends with a closing sweep (`src/lib/sps-integration/pull-sweep.ts`): each photo the job logged a failure for gets one more try, is looked up in the event's rows, and what is still absent is stored in `sps_pull_jobs.missing` (migration 093; NULL = never swept, `[]` = nothing left behind). The import screen prints the list with a **Retry N photos** button (`POST /api/sps/pull/jobs/[jobId]/retry`), and the event list shows "N photos did not come over" on the finished event. A retry re-queues the same job; the lane skips the walk (`walked_at`) and fetches only the stored list.

**The design changed twice, and both changes came from measuring before believing.**
- *First plan: re-walk the manifest and let the skip check do the work.* It would have failed on the one case it was for. AAOMS had been sorted into letter sections, which deletes the "Unsorted" intake, and `importSlice` threw "Intake section missing" when it could not find one. `intakeAppendPoint()` now creates it, as the upload route always has. The same throw was waiting for any import resumed after a sort.
- *Second plan: at finish, compare the whole manifest with the rows and fetch whatever is absent.* A count of every job showed why not: eBay RCG MiniCon is 95 under its manifest (moved to private galleries), DAIS 26 is 12 under, Jordan 9 under. Those are decisions. I confined the comparison to finish time and stored the answer, and the fresh-context reviewer showed that was still not enough: a resume after curation, or curation while an import runs, would bring the removed photos back.
- *What shipped: the failure log NOMINATES, the rows DECIDE.* A photo is fetched only if the job recorded a failure for it (or it is on the stored list), and only if it has no row. `planSweep()` is the one home. A clean import nominates nothing, so its sweep reads no manifest page.

**What the reviewer caught that the tests did not** (all confirmed by reading, all fixed before the push):
- The sweep listed a photo as missing when `importOneImage` threw AFTER its row was written. That is exactly how four AAOMS photos came to be "failed" and present, so the new code would have repeated the bug it was written to fix. A failed attempt is now looked up again, row and R2 object, before it is listed.
- `snapshot.walked_at !== null` read `undefined` as "walked": a run in flight across the deploy carries a memoized snapshot without the key. `!= null`.
- A sweep that could not run (SPS event deleted, connection revoked) left a completed gallery showing "Importing" for good, because nothing in this lane writes `failed`. The sweep's steps are now inside a try: the job finishes, and its photos are listed as owed with the reason.
- `finishJob` wrote "completed" unconditionally, over a stop that had already been answered 200.
- The Retry button showed on a stopped retry, where the route answers "resume it instead".

**Rules.**
- **A failure log records attempts; only the rows record state. And "on the source, not here" is not "failed".** A recovery feature needs both records and must not let either do the other's job. Before building anything that re-fetches "what is missing", count how many healthy items are missing on purpose.
- **A re-run inherits every assumption the first run made about the world.** The intake section existed when the import started. Anything a retry depends on has to be created on demand or checked, because the retry runs days later, after people have used the thing.
- **A catch block that counts a failure must say what state it left behind.** `importOneImage` throws from six places, on both sides of the row insert. "It threw" told the caller nothing about whether the photo was there.
- **A cap on a display list becomes a data-loss bug the day the list is used for anything else.** `failures` was capped at 50 "for the screen". The moment it nominates retries, the 51st failure is unrecoverable. Trim at the reader (the status route sends ten), not at the writer.
- **An empty result is a claim.** `missing = []` prints "The import brought every photo over". The audit script refuses to store an empty list for an old job, because it cannot tell a removed photo from one the walk never reached.
- **Look in the other worktrees for uncommitted edits before restructuring a shared file.** The `[object Object]` reason fix (`describeError`) was sitting uncommitted in another worktree, in the middle of `importSlice`'s worker loop. The sweep copies that loop on purpose instead of extracting it; fold the two into one `importBatch` once both are on main. (Folded in lesson 177.)

**Harnesses.** `npx tsx scripts/sps-pull-audit.ts <jobId>` (read-only; one SPS request per 500 photos; splits absences into "failed" and "removed"). `/dev/sps-missing` for the panel's states. `src/lib/sps-integration/pull-sweep.test.ts` for the decisions.

**Proved in production (2026-10-04, commit `6a4cade`).** Stored the audited list on the AAOMS job, pressed **Retry 5 photos** on `app.pixeltrunk.com/events/import`, and the job finished in about 40 seconds: 7,109 rows (the manifest's 7,113 minus the 4 deselected, none of which is present), `missing = []`, 0 rows not complete, 0 without a section, and 7,109 reported to SPS (the four that had landed unreported were HEAD-proved and reported in the same pass). sha256 round-trip: 8 of 8 on the standard sample, and 5 of 5 on the recovered photos by id. That second check needed a new flag, `verify-sps-pull.ts --ids`, because **a random sample of a 7,109-photo event says nothing about the 5 photos a retry just fetched**; verify the rows the change touched, not the population they joined. Grow Therapy Headshots (1 missing, `Court Roberts…3101`) has its list stored and is waiting on a Retry press.

**Open, and it is a product gap.** A retried photo lands in a fresh "Unsorted" section even when the gallery has been sorted, so AAOMS showed an Unsorted tab holding five photos beside its letter sections, on a gallery with an active share. (Mason chose to file them with each person the same day: 2 moved to I–K, 3 to P–S, the empty tab removed, by hand in SQL. The six sections sum to 7,109.) The retry should place a photo beside its person's other frames when exactly one section holds them, and fall back to Unsorted otherwise. **Closed the same day: lesson 177.**

**The pre-push gate fired on this change's own work, and was fixed the same day.** `scripts/triage/live-activity.ts` counted every new row in a non-Pixieset event as a live upload, so the five photos the retry landed made it read LIVE for six hours, about an import that had finished. It now asks three separate questions and names each in a `because:` line: a person's uploads (rows with no `sps_image_id`), an event dated now, and an SPS pull that is queued or running, which still gates because a deploy kills the step in flight. Rows a finished pull landed print on their own line and are left out. Two details that matter because the change makes the check MORE willing to say quiet: uploads and pulled rows are read as two queries, since one combined read capped at 1,000 rows would let a large pull crowd a person's uploads out of the sample; and `--hours 2000` is a standing negative test (exit 2, naming real events). The verdict is `liveVerdict()` in `src/lib/monitoring/live-activity.ts`, under test. **A gate that fires on finished work gets waved through, and then it is waved through on the day it is right.**

- **`[skip ci]` does not stop Vercel here, and it does stop one of the two Inngest sync runs.** Two docs commits tagged that way deployed anyway. Put docs in the same push as the code.

**Not done.** `importOneImage` can still leave a row at `pending` when its last update throws (the reconciler finishes it), and its link-failure path can leave an orphan row if the cleanup delete also fails. Old jobs other than AAOMS and Grow Therapy have no stored list on purpose.

## 177 — A retried photo landed in a new "Unsorted" tab on a sorted, shared gallery (2026-10-04)

**What happened.** Lesson 176's sweep and its "Retry N photos" button placed every photo through `intakeAppendPoint()`, which creates the "Unsorted" intake when a sort has consumed it. AAOMS 2026 had been sorted into letter sections, so its five recovered photos made a new "Unsorted" tab beside A–B … T–Z, on a gallery with a live share. Mason had them moved by hand.

**What was built.** `src/lib/sps-integration/pull-placement.ts`. A swept photo joins the section that already holds its person's other photos when EXACTLY ONE section does; otherwise the intake, as before. The person is the stack `buildStacks` puts the photo in, computed over the event's rows plus the incoming photos, so no name is derived in this lane. The walk is unchanged: a first import lands in the intake. Mason's call on the one open question: the first run's own sweep follows the same rule as a later retry (in an unsorted gallery it lands in the intake either way). `importSlice` and `sweepPage` now share one worker loop, `importBatch`.

**Measured before shipping** (`scripts/triage/sps-placement-probe.ts`, read-only, the real lookup against production): the rule files all five AAOMS photos in the sections Mason chose by hand (I–K, P–S), and Grow Therapy's waiting "Court Roberts 3101" in A–D beside his 44 other frames. Across five sorted galleries 1,712 of 1,724 stacks have exactly one home (DAIS 2026 has 11 split, Grow Therapy 1).

**What the fresh-context reviewer caught** (all four fixed before the push; the loop fold itself came back clean, compared line by line):
- *My fallback rebuilt the bug.* When the lookup failed I sent the whole batch to the intake, "so a failed read never costs a photo". Retries happen when the database is struggling, which is when reads fail, and a photo that has landed is never placed again. It now throws: the step retries, and a sweep that still cannot run ends with its photos listed as owed, with the Retry button.
- *An empty "Unsorted" could still appear.* The intake was found or created while planning, before any byte moved. A retry list is made of photos that failed before; one failing again left an empty tab. `importOneImage` now asks where a photo goes AFTER its bytes are in R2, and the placer creates the intake on first use.
- *A stray in "Unsorted" counted as a second home*, so that person's next photo went to Unsorted as well. The intake means "not filed" and is left out of the count, like Highlights (copies). A person whose photos are all in the intake has no home and lands in the intake: the same place.
- *The wire had no test.* 96 tests passed with `sweepPage` put back on the intake. The fake database also had no 1,000-row cap, so the paging loops, the id chunking and the truncation guard never ran.

**Rules.**
- **Before choosing a fallback, say what state it leaves and whether anything ever looks at that state again.** "Degrade to the old behaviour" sounds safe. Here the old behaviour was the bug, and it was permanent because the lane only places a photo once. A loud failure that keeps the item on a retry list is the recoverable one.
- **Create a container when its first occupant arrives, not when you plan for one.** Anything created "in case" on a path made of things that failed before will sit empty.
- **"Exactly one" depends on what you count.** A link table holds copies (Highlights), holding areas (the intake) and other owners' links (a website section) beside real membership. Name which links mean "filed here" before counting them.
- **A test of the rule is not a test of the wire.** After building a decision function, revert the call site and run the suite. If it still passes, the feature is untested.
- **A fake that cannot truncate cannot test a paged read.** Give the stand-in the real response cap, and a fixture bigger than it.

**Proved in production (2026-10-04, commit `ff45c77`).** Pressed **Retry 1 photo** on Grow Therapy Headshots (3 active shares, sorted into A–D … V–Y, no "Unsorted"). The job finished in about 50 seconds with `missing = []`. "Court Roberts_26-09-09_Grow Therapy_3101.jpg" landed in A–D at the tail (position 755, after 754), beside his 44 other frames: one link, complete, reported to SPS, sha256 identical to SPS's copy (`verify-sps-pull.ts --ids`). The gallery still has five sections, 3,089 rows, 0 without a section, 0 not complete. This was the prediction the probe made before the press.

**Then the screen had to say where they went (same day).** Filing a photo beside its person made it correct and unfindable: "The import brought every photo over" on a 3,000-photo gallery. The import screen now adds "1 needed a second try" and, under it, **Filed in A–D** with the filename (`SpsMissingPanel`, `src/lib/sps-integration/pull-recovered.ts`). Nothing is stored. Which photos: the ones the job logged a failure for whose row was created after `walked_at`. The walk imports everything it can, so a nominated photo that lands later was fetched by the sweep or a retry; the nomination is what keeps out a pulled photo moved in from another import (a consolidation), which also has a late creation date. The reviewer caught that one; my first version used the date alone. Where: their section links as they are now, so a photo moved since shows where it is. Highlights is left out when the photo is also filed elsewhere. Measured on all 17 finished imports before building on it: AAOMS 5 (I–K 2, P–S 3), Grow Therapy 1 (A–D), the other 15 nothing, which is exactly what was recovered. The route reads it only for a completed job (it is polled every 2.5 s while one runs) and a failed read shows nothing and is reported. Fixture: `/dev/sps-missing`.
- **I shipped the line where only a fixture could reach it.** The fixture rendered, the route answered, the build passed, and on the real screen there was no path to the page: the event list links to an import's own page only while photos are missing, so "Filed in A–D" showed for the minute after a retry and never again. Found by opening the production screen after the deploy, which is one deploy later than it should have been. The list now shows a quiet **Import details** link on a finished import that had failed attempts (`images_failed > 0`, already on the row, so no extra read). **Before pushing a new piece of a screen, walk to it from the app's front door, not from its fixture URL.**
- **A page built for one state gets linked from another.** The import's own page was titled "Pulling camera files … it keeps going" for every job, which nobody saw while the only way in was a running import. The "Import details" link sent finished imports there, so the title now follows the job (`importHeading()`, `src/lib/sps-integration/import-heading.ts`): "Import finished" with the event's name and the date, "Import stopped", or the original. Every way into that page goes through `watchJob()`, which clears the previous job and seeds the title from what the list already knows, so a finished import no longer opens under "Starting…" with the last job's numbers. **When a new link points at an old page, read the page as the person arriving from that link.**
- **A fix that removes a visible symptom removes a signpost too.** The stray "Unsorted" tab was wrong, and it was also the only thing telling a person where the recovered photos were. When a change makes something quietly correct, ask what the old, wrong state was telling people, and say it another way.
- **Guests' names do not belong in a test.** I wrote the placement tests with the five real AAOMS names; the fixture one directory over says not to, in a comment. Invented names in the real filename shape test the same thing. Read the neighbouring fixture's header before writing one.

**Harnesses.** `npx tsx scripts/triage/sps-placement-probe.ts <eventId> [filename …]`: the census (stacks with one home, split, locked, none) and, per filename, what the real lookup picks and what the person's OTHER photos say. `pull-placement.test.ts` (rule, laziness, scale), `pull-event.test.ts` (`importBatch`, success path against stubs), `pull-sweep.test.ts` ("sweepPage placement", the wire).

**Not done, and known.**
- A gallery with manual sections beside its sorted ones gives a person two homes, so their retried photo goes to Unsorted. That is the rule as written (12 of 1,724 stacks measured).
- The fallback intake is not lock-checked, the same as the upload route's default target. A section locked or deleted DURING a step is not seen: a deleted one fails the link, the row and object are cleaned up, and the photo stays on the retry list.
- A resumed WALK after a sort still lands in a new Unsorted. The walk keeps the intake on purpose; only the sweep files by person.
- If a photo's bytes land, the intake is created for it, and its row insert then fails, the intake is left empty. Rare, and the next retry uses it.

## 178 — The identity queue was ceremony above 0.58, and the engine's own ledger proved it (2026-10-04)

Mason: "99% of the time the match is correct. I wonder if there's a way we can auto-accept." The suggestions table is a decision ledger, so the claim was measurable before designing anything: 869 confirmed, 7 rejected, every rejection between 0.55 and 0.58, nothing above 0.58 ever rejected (he said 99%; it was 99.2%). He chose auto at 0.70 with a review strip after a card that laid out 0.70 / 0.60 / accept-all / leave it, with the one real risk named: a wrong auto-confirm teaches the engine, silently and compounding.

- **Measure the second-order risk before picking a guard constant.** The line alone looked safe (0.12 cushion), but re-matching every confirmed cluster (`scripts/triage/auto-confirm-margin.ts`, read-only, 135 s) found 19 of 636 above 0.70 with a SECOND identity also above 0.70, some at 0.95. Those are one human under two filename names (`cristinewatsonhdc` beside `cristinewatson`): the face is right either way, the NAME is an alias decision. A 0.10 runner-up margin holds exactly those 17 and passes 619. Without the measurement I would have picked a margin from taste, or none.
- **An auto decision needs three things a human decision never did:** a mark (`decided_by`), a place to be seen (`reviewed_at` null → the strip), and an undo that reverses the side effects, not just the row. A human reject never had to un-teach because a human never confirmed first; the auto undo refreshes references (guest) or removes the snapshot face from the crew set (crew). Reusing the existing reject path alone would have left the wrong face teaching.
- **One confirm path, moved not copied.** `decideOne`/`teachEvent` left the route for `src/lib/people/identity-decide.ts` so the scan and the click share them; the route's own comment had already warned that a second implementation would be a second place for the crew-vs-guest rule to bend.
- **Named clusters stay human.** A crew match that would override an existing label is a correction; corrections are where a wrong auto decision costs the most and the human reads the most.
- **The floating-point boundary is not a test case.** `0.8 - 0.1` is `0.7000000000000001`; my equality test at the margin failed on arithmetic, not logic. Test either side of a boundary, clear of float noise.
- **Side find, same session: Erin Curdie's six headshots were exported under `PhilClarke_…`.** Her face is a cluster Mason confirmed as crew Erin on 09-11; the filename says Phil; the /people card is filename-first, so she sat on Phil's card for three weeks with the evidence in hand. The mislabel detector skips crew-linked clusters (no guest name), so no card ever asked. Follow-up: extend it. The fix was a rename of the six files to `ErinCurdie_…` (ledger with old and new names: `tasks/erin-curdie-rename-2026-10-04.json`); the auto-mode permission layer would not let me write production data, so I handed Mason the exact scoped statement and he ran it (6 renamed, verified). A production data write is a person's click, even when the statement is mine.

**Verified live (same day):** first scan through the new path on WEKA SKO27 // Event Photos auto-confirmed 3 of 3 new matches at 0.78 (Liran Zvibel across 55 frames among them); the strip, the review modal and "Looks right" all checked in Mason's signed-in Chrome. Undo was not exercised: every match was right, and undoing a right one is a durable reject. Per-gallery runner: `scripts/triage/scan-one-event.ts <eventId>`.

**Two corrections to myself, same session.**
- **`cat > file` over a file I had not read destroyed 2,437 lines of history, and I pushed it twice.** I wrote my plan to `tasks/todo.md` with a heredoc redirect. The file already existed (2,473 lines, the build plan back to August). Two commits to main carried the 36-line replacement before I noticed, only because smush checked `git log` for the file. Nothing was lost, since git held the original, and it was restored from the commit before my overwrite with a zero-deletions diff against it. **Rule: before writing a doc path, `ls` or `git ls-files` it. A path that exists is edited, never redirected over. The tell is `M` in `git status` for a file I believed was new.**
- **A progress log that prints every tenth unit cannot tell slow from stalled.** The archive scan logged only on a match or every tenth gallery. After five quiet minutes I could not say whether it was working, and the database showed nothing running at that instant (the calls are milliseconds apart). I stopped it, made it print every gallery, restarted it (safe: writes are per row, decided groups are skipped), and the very next read gave a real pace. **A long job logs once per unit of work, news or not, from its first run.**

**The archive-wide scan, measured (started 2026-10-04 ~17:35 PT, laptop, `caffeinate` attached).** 530 galleries, 34,749 unnamed groups, one connection. After 30 minutes: 18 galleries, 3,992 groups, 132 matched, 124 auto-confirmed, 132 groups/minute, so about 4.4 hours in all and roughly 1,100 matches expected. The first three galleries showed 0 matches and would have predicted a near-empty strip; 3.3% of groups match, 94% of those clear the auto line. Stale-risk note for whoever reads the strip: these are unreviewed, so skim it.

## 179 — "Rebuild all sections" kept Pixieset's sets, because "yours" was defined as "not mine" (2026-10-09)

Mason rebuilt MangoMeet 2025 into Letter ranges, the dialog previewed "3 sections", and the gallery ended with eleven: A–L / M–W / Misc beside Pixieset's C–D / K–M / FIRST NAME – A – B / J / N–S / E–I / T–Z. The rebuild deleted only sections it had made itself (`is_auto=true`) and treated every other section as hand-built. The Pixieset ingest files a gallery's sets as ordinary sections, so on all ~600 migrated galleries a rebuild could only ever pile on. A second miss in the same click: Highlights came from Pixieset with 61 photos, the sort only arms "N picks after AI" on an EMPTY Highlights (right: curation is never discarded), and the preview still promised "40 picks · after AI".

- **A provenance flag is not a consent flag.** `is_auto` answers "who made this", and the rebuild used it to answer "may I replace this". Those drift apart the moment a third author appears (the migration). The question a destructive action must ask is the one the person can answer: Highlights, locked, a smart query, the website lane. New home: `rebuildKeepReason` in `src/lib/sections/rebuild.ts`, the ONE rule the preview (GET section-plan, `existing[]`) and the apply (POST auto-sections) share, so the dialog can only promise what the sort does.
- **A preview that counts only what it creates is a lie by omission.** "3 sections" was true of the inserts and false of the result. The dialog now lists, by name and count, every section the apply will delete ("Replaces 7 sections") and every one it keeps and why, and the header counts the Highlights row it shows.
- **A toggle whose effect is already decided must say so, not offer a slider.** With a filled Highlights the "40 highlights" slider set nothing. It is hidden and the copy says "your 61 picks stay as they are, first in line".
- Mason's choice, from a card with three options: replace everything except Highlights, locked, smart and website sections (over per-section checkboxes, or just honest copy). He wanted "Rebuild all" to mean rebuild all.
- `is_auto` is now provenance only (sort_order placement, labels); nothing deletes by it. Memory `section-model-invariants` rule 7 updated.

## 180 — A fixture typed from a one-off query is a hypothesis; the production function is the record (2026-10-09)

Building the delivery recap, I measured Oktane 2026 by hand (read-only SQL),
typed the result into `src/lib/recap/fixtures.ts`, and briefed the SPS agent to
"reproduce these numbers". It reproduced all of them except three, and all
three were the fixture's fault: `measured` 623 vs 621 (two links point at
frames that were later deleted, and a link you cannot time is not a 0-second
delivery), 22 hour buckets vs 24 (three galleries re-sent days after the
event, so the fixture's hours did not sum to its own `linksSent`), and
"email or SMS" vs every guest share (QR pickups are deliveries too). Each
needed a product decision, not a number fix: leave untimeable links out,
count re-sends but draw shooting days only, count QR.

- **A hand-measured fixture is where the contract gets argued, not settled.**
  Write it, then make the implementer report every disagreement instead of
  matching it ("do not fudge numbers to match" in the brief is what surfaced
  all three).
- **The first timing I quoted was the wrong number.** First frame → send read
  "2 min median"; Mason said guests get the gallery in seconds, and last frame
  → send is 45 s. Measure from the moment the guest is done, not the moment
  they started. The rule generalises: before printing a duration, say which
  two events it spans.
- **`Intl.DateTimeFormat` orders parts by locale ("22 Tue"); assemble labels
  from `formatToParts`,** never from `format()` string order.
- **The agent could not typecheck spsv2 on this Mac:** an untracked `.npmrc`
  pins the pnpm store to the other machine's home (`/Users/masonfoster/…`), so
  `node_modules` holds stripe 20.3.1 against a 23.0.0 pin and three unrelated
  tsc errors pre-exist. The machine-portability rule, again; fix is a
  per-machine `.npmrc` or none at all. Vercel's build is the gate meanwhile.

## 181 — A check-in entry is a sit, not a person; and the guest list was 13 people short (2026-10-09)

Setting up the WebexOne send, Mason had three numbers for one event: 788 on
the recap ("guests checked in"), 1,029 galleries sent, 1,054 rows on the
guest-list spreadsheet. Measured: 788 is `check_in_entries` (the same guest
can sign in twice; 719 people once merged by email or name); 348 addresses
received a gallery without ever signing in (walk-ups, an address typed at the
camera); the union is 1,067 people, which is the spreadsheet's own rule. The
sheet said 1,054 because its `share_links` read was a single select under
PostgREST's ~1,000-row cap, and WebexOne has 1,029: the last 29 links, 13
people, fell off a sheet a client was about to receive. The images read ten
lines above it had paged since bug #15; nobody had asked whether its
neighbours needed to.

- **Name what a count counts before leading with it.** "Guests" meant three
  different things across three surfaces. The recap now carries both
  (`guestsCheckedIn`, `guests`) and every surface leads with people.
- **Mason: "generally I'd prefer to lead with the larger number."** For
  WebexOne that is also the honest one. Where check-ins exceed merged people
  (AAOMS: 540 sits, 528 people) the pages now read 528; flagged, not decided.
- **The 1,000-row cap hides in every per-event read, not only the big table.**
  `share_links` and `check_in_entries` are small until the one event where
  they are not. Page every per-event read; a short page ends the loop.
- **The share composer loaded the whole gallery to show a form.** 10,208
  presigned thumbnails, a minute on "Loading…" on the day of the send.
  `?scope=event` returns the row alone. Any screen that reads
  `/api/events/[id]` should ask what it actually uses.

## 182 — A rule's doc comment listed the case it was wrong about, and nobody tried it (2026-10-11)

The 2026-09-27 display rule ("a view that would fold into ONE stack lays out
flat") was built for a photo-booth section and its own comment named "a search
for one guest" as a case it covered. It did: Justin searched Pramod in WebexOne
and got 8 loose tiles, the stack switch doing nothing (off = flat, on = one
stack = flattened), with no way to grab the lot. The rule had conflated two
views that look identical to the function and mean opposite things to a person:
in a section, one group means the filenames cannot tell people apart, so the
grouping says nothing; in a search, one group IS the answer. The fix is a
`view` option the caller states, and the test that said "flattens a one-name
search too" was the bug written down as a spec.

- When a rule's comment enumerates the cases it applies to, each case is a
  test to RUN, not a sentence to reread. The comment named the failing case a
  fortnight before a user did.
- A function that behaves on the shape of its input cannot tell apart two
  views with the same shape. If the right answer depends on what the user
  asked for, the caller has to say so; do not infer it from the data.
- Same day, same report: the editor's "Download" fired one anchor click per
  photo because the ZIP lane was share-authed and nobody wired an owner
  route; and Select All existed but sat in the divider row where a person who
  had just typed a name did not look. Three items, three different kinds of
  gap: a wrong rule, a missing route, a hidden control. "Does this make
  sense?" was answered by reading the code for each, not by reasoning about
  the feature.

## 183 — "Refused" and "never reached" must not share a verdict; and a seed list is not a queue (2026-10-11)

**What happened.** Mason asked whether the Pixieset migration was complete. The ledger said
1,194 of 1,371 ingested and the extension said "queue drained", but 141 gated collections
(109,700 photos: GitHub Universe, Atlassian Team '24, Data + AI Summit 2023, Hitachi Vantara's
7,405-frame set) had been retired as "the armed password was refused", one or two an hour from
2026-09-24 to 2026-10-10, and 22 more (Palo Alto SKO 24', 13,983 photos) had never been requested.
No alarm fired: STARVED read as "queue empty", which from the extension's view it was.

**Cause one.** The guest-login `unlock()` returned a bare boolean from `!isGated(r.url)`. Chrome
154 stopped sending the profile's Pixieset cookies on fetches from the extension's offscreen
document, so the POST "succeeded" into a cookie jar nothing kept and the follow-up GET was gated
again. The only word the driver had for that was "password rejected", and the beacon carried it
into the ledger as fact. Same with Arm: a 401 from the admin API was reported as "sign in", while
the same call from a page tab answered 200 in the same minute. Proved by the pair of calls, not by
reasoning about Chrome.

**Cause two.** `jobs.json` was seeded on 2026-08-31 and never rebuilt; `queue.mjs` kept adding rows
the extension could not see, and "queued 26" in the stall check could not say which were waiting
on a password and which had never been handed over.

**Fix.** v1.3.0: every Pixieset request runs inside a real tab on the Pixieset origin via
`chrome.scripting.executeScript` (first-party by construction); `unlock()` returns `POST <status>
→ <path>` and that string reaches the log and the beacon; a named repair puts the 141 back, adds
the 22, fronts the two big ones; `stall-check.ts` prints "N NOT in jobs.json" beside the queued
count (negative-tested against the old list: 22; against the new: silent).

**Rules.**
- **A failure verdict must carry the server's answer, not the driver's inference.** "Refused"
  is a status code and a landing path; a boolean that collapses "wrong password", "no cookie",
  "challenged" and "timed out" into one word will retire real work and the ledger will believe it.
- **When a browser-side auth step starts failing at a steady rate while unauthenticated work
  keeps succeeding, suspect the cookie path before the credentials.** The two-call test (same
  request from a page tab vs from the extension) settles it in a minute.
- **A seed list and a live queue drift the moment the second one gains a row.** Either the queue
  is the seed or a guard counts the difference; "queued N" with no provenance hides both.
- **"Queue drained" is only "done" if the queue was complete.** Before calling a migration
  finished, diff the ledger's leftovers against the archive by name (`scripts/triage/
  pixieset-leftovers.ts`): 2 of 177 matched.


## 184. A cover-only upload is an `images` row, so "every row of the event" is not "every photo" (2026-10-15)

**What happened.** 2026 Community Summit: Mason ran Sort into sections with the Highlights toggle
(count 75) at 02:13 UTC. At 02:14 he uploaded `LogoColor.png` as the gallery COVER from the Design
tab. Cover uploads post with `skipSection` and deliberately join no section, but they are still
`images` rows: `event_readiness` counted it ("Processing 4,748 of 4,749"), the AI sweep indexed it,
and the Highlights generator (`allEventImages` in `propose.ts`) read every row of the event with no
section filter. Probed read-only before the fill fired: the logo was one of the 75 picks, as a
"moment" of its own. Production held 17 section-less rows across 13 events, 12 of them covers.

**Fix.** Held the fill by locking the waiting section (a locked section is never filled), then
(SUPERSEDED the same night by the cover mark, see the addendum) `allEventImages` kept only rows linked to a section of the event (`galleryImageIds`, a paged
`section_images` read that throws on failure, so an empty set can never mean "no filter"). Probe
`scripts/triage/summit-picks.ts <eventId> [count]`: 1 section-less pick before, 0 after. Filled the
section from the fixed code (75 picks, 0 logos, every pick also in its letter section).

**Rules.**
- **A gallery photo is a row IN A SECTION.** Any reader that picks, shows, counts or exports an
  event's photos goes through `section_images`, never `images.event_id` alone. The no-orphans
  invariant has one deliberate exception (covers), and every event-wide reader inherits it.
- **When a machine-owned write is about to go out wrong, hold it with the switch it already
  honours** (here `locked`), fix, then release; do not race a deploy against a debounce.

**Addendum, same night: the sweep (Mason chose "fix every spot").** A read-only sweep found the
same assumption in nine more readers. The worst was the guest gallery: it hid a cover row only
while it was the CURRENT photo cover, so on the 6 shared galleries with a mosaic cover (and every
replaced cover) the client logo sat in the guest "All" tab and in Download All.

**First design, rejected by review before it shipped:** "a gallery photo is a row in a section".
It worked on every probe and was wrong: a fresh reviewer showed four existing paths by which a
REAL photo loses its last link (section delete reads only 1,000 links; a failed drag between
sections; a failed transfer; a Rebuild that fails midway), and the rule would then hide that
photo everywhere, silently and for good. Production already held one (Kara Pierce, Fivetran SKO).
**Shipped design:** migration 096 marks cover uploads (`images.is_cover_upload`), set by the upload
route from `skipSection`; readers filter the mark. Failure is now a logo that shows up, visible
and fixable. It is also cheaper (a column filter instead of a link read per event; the /people
build had grown 10% on the first design) and it let `event_readiness` and the counts be fixed too.

Found along the way:
- **Download All had silently lost its folders on big galleries.** The folder lookup put every
  image id in one `.in()` URL and ignored the error: Community Summit's ZIP was 4,749 loose
  files. `scripts/triage/zip-scope-compare.ts <eventId> <oldModule>`: 4,749 loose → 0 loose in 7
  folders; a 188-photo control was identical before and after.
- **/people carded 5 logos** ("What IF logo", "FM Logo", "FartherFaster RGB", "Pacific",
  "Thumbnail"), measured with `people-index-diff.ts`.
- Preview paged its section links with no ORDER BY and ignored errors; Sort and the Rebuild
  preview paged on `created_at` alone. Fixed.
- AI indexing still indexes covers on purpose: the sweep planner counts unindexed rows, so
  skipping them would nudge the event every 30 minutes forever.

**Rules.**
- **Mark the exception; never infer it from an absence.** "No section link" meant "cover" only
  until some other bug made it mean "lost photo" too. A positive mark fails visible.
- **Before a new rule hides rows, list the rows it will hide and look at each one.** 16 of 17
  were covers; the 17th was a guest's photo. Two ambiguous filenames were checked by eye.
- **A rule that removes data from a client's view needs the reviewer pass even when every probe
  is green.** The probes tested the case I had in mind; the review found the cases I did not.

## 185. The app had never been used on a phone, and "fits the screen" was not the test (2026-10-17)

Mason tried to import an SPS event from his phone. The only way into Import was a 9px chevron beside
the New Event button, so his thumb created an event instead. A read-only audit of three areas (editor,
guest gallery, settings) found about 70 problems; measured at 390px, the editor page was 1095px wide
(the 320px sidebar opened by default and left the editor ~55px) and the guest gallery 448px (the logo).

**What shipped** (commits 859e125, f0efad9, 5e0afb2): a phone menu (`AppNav` `MobileMenu`), the
editor sidebar as a full-screen sheet closed by default, a sticky section bar, a `⋯` header menu
(`OverflowMenu`), touch tap rules for the grid and stacks, URL-driven import screens, wrapping
toolbars, and visible two-step versions of every hover-only control.

**Found along the way, each worse than a layout bug:**
- **Hover-hidden controls were invisible AND tappable.** `opacity-0 group-hover:opacity-100` hides a
  button from a finger but not from its tap. Four of them deleted at once (email template, account
  logo, share revoke) and one per tile favourited or zipped for a guest aiming to open a photo.
- **A swipe to scroll reordered sections.** Every editor tile was a dnd-kit handle with
  `touch-action: none`; tiles fill a phone, so a scroll began a drag that saved a new order and
  switched the section to Manual.
- **Double-click-to-open never fires on an iPhone** (a double tap is zoom), so photos could not be
  opened at all.
- **A link to the URL already showing is a no-op in Next.** The import job screen was state on
  `/events/import`, so Import in the nav did nothing while an import ran (Mason, on laptop too).
- **`position: fixed` inside a `backdrop-filter` element is fixed to THAT element**, and inside a
  scroller it is clipped. The selection bar's phone popovers rendered nowhere. Page-width checks were
  green; a fresh reviewer caught it, and a screenshot of the opened popover proved the fix.
- `git commit -- <path>` leaves NEW files out; the first phone commit compiled locally and would
  have failed on Vercel. The pre-push hook builds the pushed commit and would have caught it too.

**Rules.**
- **Touch is a separate input, not a smaller screen.** Use `pointer-coarse:` for what a finger can
  reach and `max-md:` for what fits; tablets are wide AND touch.
- **Anything hidden until hover is also `pointer-events-none` until revealed, and visible on
  `pointer-coarse:`.** A destructive one is two-step and checks `res.ok`.
- **A phone check opens things.** Page width equal to the screen is necessary, not sufficient: tap
  into each popover, menu and sheet in the probe and screenshot it open.
- **Screens worth returning to live in the URL**, so the nav, back links and the back gesture work.
- After `git commit -- <paths>`, `git status --short` must be empty of `??` files the change uses.

## 186. The R2 alert fired at the normal bill, and "dismiss unfinished uploads" deleted landed photos (2026-10-20)

**What happened.** Cloudflare's $75 budget alert fired at $75.95 for the cycle. Nothing was wrong: the
Pixieset migration had landed ~4.3 TB of originals, and storage is $15/TB/month. The alert sat at $75
because on 2026-09-16 I set it at "2x a $30-60 steady state", and that steady state was a guess from the
upload rate, never checked against the size of what was being migrated. One SQL sum
(`select sum(file_size) from images`) would have given the real number then.

While mapping every reader of originals for the Infrequent Access move, the code survey found
`DELETE /api/events/[id]/unfinished-uploads` deciding "did this stale row's photo land?" with
`getObjectMetadata(key)?.size`. That helper returns only custom `x-amz-meta-*` fields; nothing writes
`size`, so every row read as 0 bytes and was deleted, including rows whose photo was in R2 (the bytes
stay there, unnamed). The comment above the check said the opposite of what it did.

**Rules.**
- **A budget threshold is derived from a measured size, not from a rate.** Before setting an alert,
  compute the steady state from what will be stored (row sums, bucket sizes), and write the measurement
  next to the number.
- **A helper's name is not its contract.** `getObjectMetadata` reads custom metadata, not object facts.
  Existence and size come from `getObjectSize` (HEAD ContentLength; null only on a real 404; throws
  otherwise), so a delete can never treat "R2 did not answer" as "the bytes are gone".
- **Swept:** all 6 callers of `getObjectMetadata`; only this route read a field nobody writes.

**Found the same day: the R2 hang guard had been a no-op.** Timing the Infrequent Access copies, the SDK
printed `[WARN] a request has exceeded the configured 120000 ms requestTimeout ... throwOnRequestTimeout=true`.
On `@smithy/node-http-handler` 4.9.2 `requestTimeout` is a TOTAL-time timer that only warns; the idle timer
is `socketTimeout`. So the 2026-09-09 fix (lesson 131) protected nothing after an SDK upgrade, and its probe
(`r2-timeout-probe.ts`) pointed at an address that never accepts a connection, which only exercises
`connectionTimeout`. `scripts/triage/r2-timeout-mode-probe.ts` uses a local server that accepts and never
answers: `requestTimeout` HUNG past an 8 s deadline, `socketTimeout` threw at 2.0 s. Fixed in all three
app clients through one `R2_REQUEST_HANDLER`; within the hour it aborted a real hung copy at 120 s.
- **A timeout guard is tested against the failure it names.** "Hangs mid-request" needs a peer that accepts
  and goes silent; an unroutable address tests the connect phase only.
- **A dependency upgrade can change what an option MEANS without a type error.** Pin the behavior with a
  test (`client.test.ts` asserts the handler has `socketTimeout` and no `requestTimeout`).

## 187. A receipt with no undo turns a misclick into a database edit (2026-10-21)

**What happened.** On the Money 2020 import review, Mason tagged a frame of Mike Walker as Erin Curdie. The tile showed "Moved to crew photos · Erin Curdie" and offered nothing else, so the only way back was a direct row edit. The fix was cheap because the server already had a single-reference DELETE (the crew panel uses it); only the tile never offered it.

**How it was repaired.** Today's six new Erin references were scored against Mike's and Erin's older references (pgvector cosine, `1 - (a <=> b)`). One scored 0.65 to Mike and 0.01 to Erin; the other five scored about 0.71 to 0.74 to Erin. That row (`c1ddbadc…`) was MOVED to Mike rather than deleted, since the tag's intent (keep this crew face) was right and only the name was wrong. Nothing had auto-linked from it: `crew_persons` only changes on a human confirm, and matching reads references live.

**Rule.** Any action that writes and then shows a receipt gets an Undo on that receipt, reversing exactly the row it made (keep the id the write returned). `CrewFaceTag` now does this: Undo deletes the reference, re-checks the tile, and brings the tag button back. Fixture: `/dev/crew-tag` (stubbed fetch, writes nothing).

## 188. The import list forgot which events were imported the day the account passed 1,000 events (2026-10-23)

**What happened.** Mason opened `/events/import` and Grafana, Meta, Stampli, both Stanford reunions, WebexOne and AAOMS, all pulled or linked in the last three weeks, were offered as fresh imports with "Already in the archive?" under them, while BridgeBio (Sept 24) was still marked "In the archive". The links were intact: every one of the 28 `settings.spsEventId` rows was in the database, under the account he was signed in as. The route decided "in the archive" from ONE bare select of the caller's events, and PostgREST caps a bare select at 1,000 rows with no error (lesson 39). The account crossed 1,000 events on 2026-10-05 (the Hitachi Vantara headshot galleries), and from then on whichever 382 rows the server happened to leave off the page were invisible to the check. Physical order, not creation order: AAOMS 2026 was row 848 by date and still fell off, because a recently updated row moves. Proof was one read-only probe: the bare select answered exactly 1,000; a paged one answered 1,382; a select filtered to linked rows answered 28, and the SPS list run through the new read marked 25 of 37 events, every one from the screenshot included.

**The sweep.** The same shape sat in six other places, each a quiet wrong answer waiting on the row count: the link route's one-SPS-event-one-home check (could miss a claim), the unlink route (answered `{ ok: true }` and unlinked nothing for an event past the cap), the archive search's ownership scope (newest galleries unsearchable; an in-event search of one of them returned nothing), `/api/stats` (event count topped out at 1,000), the event-type chips, Event Intel's gig index (oldest gigs left the index and the backlog count), and both event reads in the People index (whole galleries out of `/people` with no error). Nine sites fixed in one commit.

**Rule.** Every read of a user's events goes through `readAllRows()` in `src/lib/supabase/paged.ts`, which pages by `id` until a page comes back short, or is filtered down to the rows the caller actually needs (`.eq("settings->>spsEventId", id)` found the one row in a 1,382-row table; JSON-path filters work through PostgREST and had no precedent in this repo). A bare `select().eq("user_id", …)` on `events` is now a bug on sight: the table is past the cap and only grows. Lesson 39 said "page it" and was applied one site at a time for two months; a shared helper is what stops the eighth instance. The 1,000 mark is a silent threshold for EVERY per-user table here, so when a table nears it, grep its bare selects before the day it crosses.

## 189. Nothing was watching for CVEs, and every production app carried a ten-day-old unauthenticated RCE (2026-10-24)

**What happened.** Mason asked, after the php2shell CVEs, whether our routines checked for vulnerabilities and model currency "as a rule rather than reacting one by one". None did. Dependabot alerts were off on all 23 github.com repos, so GitHub had never been able to tell us about a vulnerable dependency. This app sat on Next 15.5.12 while 15.5.28 (2026-10-14) fixed an unauthenticated RCE in the Image Optimization API (CVE-2026-96889); BFF, tdp-website and FosterWealth had the same bug; spsv2 was on Next 14, a line that left support in October 2025, so no patch exists for it at all. Next 15 itself left maintenance three days before the question was asked. The sharp bump that came with the fix moved its types to an ESM module, so `sharp.OverlayOptions` became a named import in raster.ts; the build caught it.

**Rule.** Vulnerability watching is infrastructure, not a reflex: Dependabot alerts + security-update PRs stay ON for every repo, and the Studio runs `claude-shared/tools/security-sweep.sh` every Monday (Dependabot alerts, framework and Node support status, prod-dependency audits, Supabase advisors, pinned Claude model ids against the deprecations page, Homebrew). A framework major has a support END date the day it ships (Next: two years after release); write that date into todo.md when adopting it, so the migration is a scheduled task and not a surprise. Global rule: `~/.claude/rules/security-currency.md`.
## 190. "Full from Pixieset" was 34 collections short, and the STARVED emails were right (2026-10-24)

Mason: "I think Pixeltrunk is full from Pixieset; should we unwind the notifications and updates?
I'm still getting STARVED emails." Then, mid-check: "Doug did upload a new gallery there yesterday
that we'll need to pull over."

- **Read the ledger before unwinding the alarm that reads it.** `queue.json` said 1,337 of 1,371
  ingested: 24 never requested, 9 deleted on Pixieset, 1 web-size only. The extension had stopped
  itself on 2026-10-14 (three Cloudflare challenges at the first 2015 pet sitting) and the hourly
  check had been sending exactly one STARVED a day since, as designed. The emails were not noise;
  the lane was stopped with work queued. "I think it's done" is a claim about a durable record.
- **A frozen inventory makes "migration complete" and "still an intake" collide.** The queue and the
  extension's job list were built once (2026-08-12) and learn nothing by themselves, so Doug's new
  gallery was invisible to every counter. New rule, now in the extension README: a post-inventory
  gallery is added by hand (ledger entry under the lock, a named `add`+`front` repair, a manifest bump).
- **Post-migration galleries keep their download PIN, and the extension had never sent one.** The
  migration cleared all PINs first (`emit-pin-clear.mjs`), so the auth form was email-only for 1,337
  collections; the 1,338th had `DownloadLoginForm[download_pin]`. Proven by GETting the auth form in
  the browser and listing its inputs before changing code. Fix: the watcher serves gitignored
  `data/pins.json` at `/pins`; the driver posts the PIN; a stay on the form retires as
  `pin-required` / `pin-refused` (v1.3.3).
- **A `chrome-extension://` page cannot be driven**: the navigate tool rewrote the scheme to
  `https://chrome-extension//…`. The popup's Start became `data/resume.json` (`{"at":"<ISO>"}`),
  carried in the brake body and honored once per value. Watch the alarm model when you add a
  resume path: a stopped extension has no tick alarm, only the 20-minute heartbeat, so the resume
  has to live where the heartbeat runs AND re-arm the tick alarm as Start does. The first draft
  only did the tick half and would have cleared the stop without ever requesting anything.
- **Both Chromes were signed out of Pixieset and the 1Password bridge returned `transport_error`
  on both Macs**, so the admin API was out. The gallery was found anyway from the EXPOSURE calendar
  ("DOUG | Meta Event Photography", 10-22) and Pixieset's own "Preview Photos … are ready" email,
  which carries the gallery URL, the date and the download PIN. Check the inbox before asking.
- **Chrome sends no Origin header on a plain GET from an extension service worker.** The
  review asked for the loopback `/pins` route to admit only `Origin: chrome-extension://…`; the
  first live run then retired the gallery as "PIN required, none on record" while the PIN sat in
  the file, because the one caller the check was for never carried the header (v1.3.4, 16:52Z).
  The caller now names itself with `X-Px-Extension: <runtime id>`, refusals are logged with what
  arrived, and the three curl cases (no header, malformed, web origin) print 403 with the
  extension case printing the keys. A guard added for a reviewer gets the same live proof as the
  code it guards; "curl got 403" proved only that curl got 403.
- **The diagnostic settled the "Cloudflare challenge" in one tick.** With the HTTP status, matched
  marker and gallery-markup flag on the line, benandgiddy read: HTTP 200, `challenge-platform` only,
  53,213 chars, gallery markup present. A 200 gallery page carries Cloudflare's passive beacon; with
  downloads switched off it has no `/download/auth/` link, and that pairing was the whole "challenge"
  on 2026-10-14 and 2026-10-24. v1.3.8: a page with gallery markup is never a challenge. Two stops
  of the whole queue, each for 20 collections with downloads off, from one over-broad regex.
- **"Gated, no password armed" has a second meaning.** INFORMATICA 2024 and SJC Bubble Bash have no
  password at all; the gate is `email_registration: 1`, which `unlock()` cannot post and Arm cannot
  free, so they would have been deferred forever. The owner session sees them ungated; v1.3.9 added
  the repair verb `ungate` and fronted both while Mason was signed in. Read the collection's gate
  fields from the admin API before assuming the gate is a password.
- **Live uploads blocked the push** (119 images in the last hour at 16:30Z), so the change was
  committed and held, per the SPS gate, even though it touches no app code (a push still deploys).

## 191. The cover editor's live preview dropped every change made while it was loading, and the email cover called a stale raster "done" (2026-10-24)

**What happened.** On HR Tech 2026 (6,164 photos) Mason turned on the cover, chose Mosaic, and the preview showed nothing until he changed the Logo setting; after uploading a logo the title would not show until he cycled "Show event title too" off and on; and the share page's email preview kept showing the Insert raster after he had switched to Overlay. Three symptoms, two causes.

1. **The preview listener did `setGallery(g => g ? apply(g, next) : g)`.** Until the payload had loaded, `g` was null and the posted settings were discarded. On a 300-photo event the payload lands before a human can click; on a 6,000-photo event it takes seconds, and a logo upload reloads the frame and opens the window again. Every change made in that window vanished, and the next change re-sent the whole settings object, which is why "changing something else" fixed it. Proven both ways with one probe: reload the frame, post `rows: 4` 300 ms after its `load` event, count the rendered tile rows 14 s later. Old code rendered the saved 2; the fix rendered 4. Fix: keep the newest posted settings in a ref and apply them when the payload lands, and have the editor re-post its current settings on the frame's `load`.
2. **`share-readiness` reported `coverComposing = (no raster object)`.** A raster composed from OLDER settings exists, so the page said "done" and showed it, while `resolveCoverRasterUrl` quietly enqueued a regeneration that the sent email then benefited from. Now `coverRasterStatus()` in `pool.ts` is the one place that answers missing / stale / fresh (and enqueues when not fresh); readiness reports composing for missing AND stale, and the share page's existing poll busts the image when it turns fresh.

**Also found, not yet fixed: the live cover and the email raster draw from DIFFERENT pools when no section is chosen.** `CoverSection` (the gallery) uses EVERY image in payload order; `fetchMosaicPool` (the raster) uses the first section with members (for HR Tech: Highlights, 50 photos). The picker's label says "First section (automatic)", so the raster matches the label and the gallery does not. Each side's comment claims to mirror the other. The seeded arrangement is computed from the pool, so the email hero and the gallery hero are different pictures today. The fix is one shared rule on both sides (a section with enough leads, else every image, in one agreed order); it is a day's careful work because the raster hash must stay in step.

**Rules.**
- A message handler that needs state which may not exist yet must QUEUE, not drop. `cond ? apply : ignore` on a message is a race by construction; keep the latest in a ref and replay it when the state arrives.
- "Exists" is not "current". Anything served stale-while-revalidate needs a three-state answer (missing / stale / fresh), and the UI that says "ready" must read the same answer the server acts on.
- A probe for a race is run against the OLD code first; a positive run alone is indistinguishable from the autosave winning the race.
- New galleries now start with a cover (`newGalleryCoverDefaults()`: mosaic, Insert, title below-left, title shown), applied at CREATION only through `withNewGalleryDefaults()`, never at read time: a read-time default would put covers on ~1,300 existing galleries, shares already sent included.

## 192. The gallery cover and the email raster tiled from different photos, and a 500-id `in()` fails as "no photos" (2026-10-24)

**What happened.** With no cover section chosen, `CoverSection` tiled the live gallery from EVERY image in payload order, while `fetchMosaicPool` tiled the raster from the first section with members. Each side's comment claimed to mirror the other. For HR Tech 2026 that was 6,164 photos against the 50 in Highlights: the email hero and the gallery hero were different pictures, and the raster hash could never agree with the live cover. Measured with `scripts/triage/mosaic-pool-parity.ts`, which replays the payload's reads and runs both sides' rule on five production events.

**The rule now (one home, `pickMosaicPool` in `src/lib/cover/mosaic.ts`, called by the gallery and by `fetchMosaicCoverPool` in `pool.ts`):** a chosen section at any size; else the first section, in section order, with enough stack leads to fill the band (`mosaicLeadsNeeded(rows)` = 8 per row; a one-photo Highlights no longer wins and stretches); else every photo ordered by filename then id, an order both sides can compute (the grid's default sort, `created_at`, is not in the payload) and one the grid sort setting cannot reshuffle. Every candidate is cut at `MOSAIC_POOL_CAP` (500) in its own order before the dedupe, on both sides. Crossfade passes `Infinity` so it keeps "chosen section, else every photo". The other `fetchMosaicPool` callers (share cover frame, OG, recap, focal targets) keep the old fallback on purpose: they want a frame, not a wall.

**The second bug the probe found.** The first parity run put eBay RCG MiniCon's CHOSEN 1,289-photo section on the server at 163 photos from another section. The section read used `.in("id", <500 uuids>)`: a ~18 KB GET that fails with a bare "fetch failed", the error was dropped, and an empty read meant "this section has no photos", so the rule walked past the section the photographer picked. The old reader had the same hole. `loadTileRows` now reads ids in chunks of 100 and throws on error.

**Rules.** When two renderers must agree, the rule is one function with one cap and one order, and the proof is a probe that runs BOTH sides on real data and prints the first index where they differ; a probe that only prints sizes would have called 500 vs 500 equal. A PostgREST `in()` list is a URL: chunk it at ~100 ids, and never let a read's error become an empty list.

## 193. A WebP logo uploaded in Insert mode never reached the cover preview, and a same-type replacement changed nothing at all (2026-10-26)

**What happened.** On Stripe Sessions 2026 Mason uploaded a WebP client logo with the mosaic in Insert mode. The Design panel showed it (that thumbnail is a local `blob:` of the picked file, so it proves nothing about the server), but the live preview drew a plain mosaic with no hole. The file was fine: settings held `cover-logo.webp` and R2 served valid WebP bytes. The preview never learned the URL, for two reasons:

1. **The only way a new logo reached the preview was a reload 1.2 s after the change, reading the SAVED settings.** The save is EventSidebar's 600 ms debounce plus a PATCH, so the reload could read the settings before the logo key landed. Worse, the effect's cleanup cleared the reload timer on the NEXT settings change, and that change (a slider, a mode click) needed no reload of its own, so the reload never ran. Lesson 191 fixed the receiving side of this preview; the sending side had the same shape.
2. **The logo key was fixed per extension** (`cover-logo.webp`), so replacing a WebP with another WebP left settings byte-identical. Nothing downstream could see the change: the preview kept the old logo, and the email raster's staleness hash (built from settings, not bytes) kept serving it.

**Fix.** The Design upload mints a versioned key (`coverLogoKey(eventId, ext, version)` → `cover-logo.<v>.<ext>`; the SPS pull keeps the plain shape, `pinnedCoverLogoKey` accepts both). The editor mints the logo's signed URL itself (`GET /api/events/[id]/cover-logo?key=`) whenever `activeCoverLogoKey()` changes and posts it with the settings (`PreviewSettingsMessage.logoUrl`); `applyPreviewSettings` prefers it, which also brings the logo back after Mosaic → Photo → Mosaic. Only a new cover photo still reloads, and a reload once owed (`previewReloadOwed`) survives later changes. Verified in Mason's Chrome against a dev server: upload finished at 10.58 s, a slider nudge at 10.83 s, the new key in the hole with no reload. The browser probe was NOT run against the old code (with the fixed key, a same-file re-upload changes nothing, so it could not have reproduced it); Mason's report is the old-code evidence, and the unit tests go red when `applyPreviewSettings` ignores the posted URL.

**Rules.**
- A debounced timer in an effect whose cleanup clears it is cancelled by the next unrelated change. If the work is OWED rather than superseded, keep it in a ref and re-arm; never let a cleanup forget it.
- Never make a consumer wait on a save to learn something the producer already knows. The editor had the key; it could mint the URL itself.
- A storage key that is stable across content changes makes every settings-derived cache and hash blind to the change. Version the key at write time.
- A preview of a local file (`blob:`) is not evidence the server has it. Check the stored record before blaming the file.

## 194. The verify script wanted a ZIP the ingest loop had already deleted, and the disk brake was right about a drain nobody had measured (2026-10-27)

Bringing 40 trashed wedding and couple galleries back from Pixieset (the "Wedding transfer 2026-10-26" in `tasks/todo.md`).

**What happened.**
- The brief named `scripts/pixieset/verify-pixieset-ingest.ts`; the script lives at `scripts/verify-pixieset-ingest.ts`. A wrong path in a brief fails as `ERR_MODULE_NOT_FOUND`, which reads like a broken install.
- That script does its sha256 round-trip against the staged ZIP, read from `$HOME/pixieset-staging/{verified,ingested}`. `ingest-loop.sh` releases (unlinks) each ZIP seconds after its own landed check, so the first gallery (Mai & Mike) could only be verified by row counts. Fix used for the other 39: hardlink each ZIP while it sits in `verified/` (a second name for the same file, no extra disk), point the verifier at the hold with a `HOME` override, and drop the link after a PASS.
- A zsh `(N)` glob that matched nothing left `ls` with no arguments, which listed the working directory, so a "still staged?" test always answered yes and the verifier never ran. Test the array length (`(( ${#arr} > 0 ))`), never the exit status of `ls $glob`.
- The extension's 80 GB start floor stopped the run twice (03:55Z and 15:35 local). Free disk fell about 10 GB an hour while every ZIP of this batch was already released. The writer was the Dropbox file provider (`fileproviderd` at ~97% CPU for 12 days); when Mason paused Dropbox its CPU went to 0 and free space climbed from 82 to 93 GB within minutes, then held for the rest of the run. Emptying the Trash bought 40 minutes; pausing Dropbox fixed it.
- One ZIP request (Eduardo & Alexandria) sat "being requested" for 35 minutes; the extension gave up (attempt 1/3) and the retry landed in one minute. No intervention was needed.
- `decisions.json` is gitignored, so the trash-to-keep flips cannot be committed; the backup beside it (`decisions.backup-2026-10-26-pre-weddings.json`) is the record.
- `high_res=0` in the Pixieset inventory did not mean small files: Paul & Nicole and Mai & Mike came back at 5,472 px on the long edge.

**Rules.**
- A verify step that needs the staged artifact must run before the release, or hold its own hardlink. Better: give `ingest-loop.sh` a hook (or a `--keep-for-verify` flag) so the byte check is part of the lane, not a sidecar.
- When the disk brake fires and the batch's own files are already gone, measure what else is writing before freeing space: `ps -Ao pcpu,comm | sort -nr | head` and two `df -m` samples a minute apart. The cheapest fix is often pausing the writer, not deleting files.
- Brief paths are claims. `ls` the script before quoting it.
- Glob emptiness is tested by array length, never by `ls` exit status.

## 195. The import screen could not offer the Guidewire job, and had no place to type a venue or a client (2026-10-29)

Mason, importing Guidewire Connections from SPS: "I can't enter a client if they don't exist", "I can't type in a venue either", and the "[GLAM] Guidewire Connections" calendar entry could not be picked, only its set-up. He guessed the all-day flag. It was not: other all-day GLAM entries were offered fine.

**What happened.**
- `classifyGig` called an entry a job only with crew names in the title, or with attendees AND a location. "[GLAM] Guidewire Connections // LV (TWO TEAMS)" had 8 invited crew but no names in the title and no location, so it was "unknown", and `groupIntoGigs` drops unknowns. Only the set-up entry (matched by the word "Set Up") survived.
- For a title with no crew segment, `parseGig` took segment 1 as the client. That is right for nothing in two years of calendar: "Client // City" put the CITY in the client field ("Twilio SKO // Las Vegas" was client "Las Vegas"). Different days of one job ("Docusign // Chicago (Day 1)", "(Day 2)") became different clients and never grouped. Crew-first titles had the same split from "(Day N)" and headcounts ("Hilton (8 TEAMS)").
- Measured on 588 entries from 2024-10 to 2026-12 (old parser vs new, side by side): 173 readings changed, and the picker's gig count went from 451 to 335 because multi-day jobs and set-up days now group. Every changed row was read by hand; the first draft's regressions ("3 TEAMS | MSFT Event" read as client "3 TEAMS") were caught that way. Two fresh reviews then found shapes the two-year window does not contain ("Holiday Party | Acme Corp" read as client "Holiday Party"): client-first now applies only across `//` and only when the first segment is not a label of generic gig words. A tempting regex reorder (strip "photo booth" whole) was measured and reverted: it merged four [GLAM] headshot jobs with same-day [PALMS] booth jobs, which are separate galleries.
- The event's Intel panel had the same dead end for clients (it could add a venue, never a client). It now has a client picker and a remove per client (`PATCH addOrgId` / `removeOrg`, owner-checked).
- The card showed venue and client as read-only text. `VenuePicker` and `ClientPicker` already existed on /intel; the card now shows them where the calendar is silent, and the payload carries `venueId` / `orgIds`, owner-checked in `applyGigIntel` because both routes run on the service client.

**Rules.**
- A parser change is measured against the real calendar, old and new side by side, before it ships: `scratchpad`-style diff of `parseGig` over two years, every changed row read. A unit test only proves the case someone thought of.
- A read-only field fed by a lookup needs an editable fallback for when the lookup is empty. "The calendar named none" with nothing to do about it is a dead end.
- An id that arrives in a request body and is written through the service client is filtered by owner before use (`venueId`, `orgIds`, like `crewId` before them), with a test that fails when the filter is removed.

## 196. The share email went out 32 seconds before its mosaic cover existed, and Gmail kept the fallback for good (2026-10-29)

Philadelphia Executive Summit (SPS import, new-gallery mosaic cover). Mason: the mosaic "worked great, but it didn't carry through into the email."

**What happened (measured).** Pull finished 17:05:25Z; the email was sent 17:22:17Z; the mosaic raster was first written 17:22:49Z. Nothing composed the raster when the import finished: the first request for it was the send itself (`resolveShareCoverUrl` → `coverRasterStatus` enqueues on missing). The hero is a redirect, `/api/gallery/<slug>/cover`, so the design assumed it "self-heals" and the share page promised "the sent email always shows the finished cover". The recipient opened within the 32 s; Gmail's image proxy fetches a hero once and keeps it, so the single fallback photo is now that email's cover permanently.

**Fix.** The SPS pull enqueues `cover/raster.generate` in a `compose-cover` step after it finishes. The send route waits (bounded, `waitForCoverRaster`, up to 55 s) for a MISSING raster on a full share; stale still serves the previous composition and is not waited for. The hero URL carries `?v=<send time>`, so a resend is fetched fresh rather than served the proxy's old copy. The preview copy no longer promises what a redirect cannot deliver.

**Rules.**
- "The URL redirects to the current image" is not "the reader sees the current image". Mail proxies (Gmail, Apple Mail Privacy Protection) fetch once and cache. Anything embedded in an email must be final at send time.
- A derived artifact a send depends on is built when its inputs settle (import finish, cover save), not on first request.
- The existing Philadelphia email cannot be repaired; a resend from the share page now carries a new hero URL.
- A trailing debounce whose period is LONGER than a poll that re-sends the same event never fires until its timeout. The raster job debounced 15 s; the share page's readiness poll re-sent every 10 s while composing, so with the page open the job only ran at the 2-minute cap (and "ready in about a minute" was never true there). Period is now 5 s. Any job debounced on an event that a status poll re-sends: period < poll interval, or the poll must not re-send.
- The send also waits on a STALE raster, not only a missing one: a stale mosaic in a sent email is the same permanent mistake. "Done" is the stored hash EQUALLING the current inputs hash, never "differs from the old one": a compose already in flight, an older overlapping run landing late, or a failed read would each end a differs-from wait on the wrong picture (third review, same day).

## 197. The Pixieset ingest kept one file per filename, and the check that deletes the download agreed with it (2026-10-29)

Mason asked whether he can cancel Pixieset before its Dec 31 renewal. Not yet: the ingest deduped every ZIP entry by BASENAME across all sets and kept the first, on a header comment's belief that "Pixieset repeats a photo's bytes in each set". True for Highlights-style subsets. False for rendition sets (BW / Color / With Logo, Retouched vs originals all share one name) and for camera counters that repeat across days (SPIE 2017's "Day 1" held 511 frames captured on Day 2). The ledger (`files` minus archive rows) says 73,615 entries across 470 collections were merged; 6 collections lost ~2,980 distinct photos, 36 lost every rendition but one (~16,000), 58 are unsettled. The ZIPs were deleted after ingest, so Pixieset is the only copy.

**Why nothing caught it.** Every guard keyed on the same filename:
- `verifyLanded` compared the event to `todo.length`, the planner's own count.
- `px-filecheck` (the release sweep's proof before DELETING a ZIP) checked that every NAME in the ZIP had a row, so a rendition ZIP read "fully present" with all but one version missing.
- `twin-skip` correctly keys on capture-second + bytes, but it only ran on what the planner handed it.
Three checks, one assumption: a check fed by the thing it checks can only agree (global rule, workflow.md).

**Fix (`scripts/pixieset/plan-entries.ts`).** Identity is (filename, CRC-32, size) from the ZIP's central directory, which costs nothing extra to read. Versions keep their real, shared filename (the archive's convention since F1 Cash App's framed/clean prints; the upload route keys on (event, original_filename, file_size); the recap counts one photo per name) and each links only to its own set. A "(BW)" suffix was rejected after a probe: `parseFilename("JohnSmith_001 (BW).jpg")` names the person "JohnSmith (BW)", which would split their stack and their /people card.
- Stored rows are matched to versions by `file_size`, or by the CRC of the R2 object when size does not decide; a row that matches no version leaves its whole name untouched and the archive is kept. Never by archive order: a re-download can list versions differently.
- Wrong links (the kept version shown in another version's set) are removed by exact (section, image) pair after the right version has landed there, never leaving an image with no link, never outside the archive's own sets.
- `verifyLanded` now also requires as many images as distinct (CRC, size) contents in the ZIP, counted WITHOUT the planner; `px-filecheck` compares name AND size.
- Proof: 12 node:test cases (`npx tsx --test scripts/pixieset/plan-entries.test.ts`); the old rule restored as a mutant fails 6 of them. Dry run on the four Debevoise sub-gallery ZIPs still staged: 7 retouched headshots the old rule matched by name to their originals and never imported.

**A fresh review found the fix still had the old shape in two places.** The ingest's own ZIP release still trusted a COUNT, so one unrelated row (a cover upload, an SPS frame, a duplicate) could stand in for a missing version and the ZIP would be deleted; it now also needs no unmatched name and the same per-file (name, size) proof as the sweep. And a one-version name was still "present" by name alone even when the stored row had other bytes. Smaller: set names were compared where section ids decide ("Day_1" and "Day 1" are one section), a version replaced the old one before its thumbnail existed, and `publishGallery` read `.maybeSingle()`'s two-row error as "no share" and minted another full share on every re-run of an event with a guest link. Limit kept on purpose: a stored row whose size equals exactly one version's is claimed without a CRC read; proving every one would mean reading every stored version back from R2. The opposite case is real, not theoretical: the very first re-pull (Aislin) held two versions with the same name AND the same byte count, which the matcher settled by reading the stored object's CRC; `px-filecheck`, keyed on (name, size), cannot tell those two apart and counted 96 files for 97 photos.

**Re-pull.** Extension v1.3.11 repair `2026-10-29-requeue-same-name-collapse` re-requests the 42 collections (122.4 GB). They are `ingested`, so the watcher stages each re-download in `verified/` WITHOUT changing state and the loop's `--next` never picks it: run `npx tsx scripts/pixieset-ingest.ts <id>` (dry run), read the `versions:` and `would remove … link(s)` lines, then `--apply`. The size-aware `px-filecheck` must be live before any of them lands, or the release sweep would delete the ZIP as "fully present".

**Pilot, 2026-10-30 04:58Z (Aislin | Acting Headshots, event d751e59b).** Dry run predicted 15 uploads and 15 links to remove; apply did exactly that; 82 → 97 photos, 0 orphans, 0 without a thumbnail; a rerun plans nothing. The proof that the right crop sits in the right set is geometric: all 41 photos in "8 x 10 for print" are 4:5 and none in "Non-standard crop for digital" is. Per collection: `npx tsx scripts/triage/version-shape.ts <eventId>` before, `pixieset-ingest.ts <id>` dry run, `--apply`, version-shape again (expect + the dry run's count, ORPHANS 0, no name twice in a section).

**The other 41 run unattended (2026-10-30; Mason: "let me know what you need, otherwise keep going").** `scripts/pixieset/repull-runner.ts`, launchd `com.twodudes.pixieset.repull` every 15 min, log `~/pixieset-staging/logs/repull.log`, state `scripts/pixieset/data/repull-ledger.json` (pending → done | held; `repull-list.ts` is the one home for the question). Each landed collection (every part present, quiet for a minute) gets a dry run; a ⚠, an unrecognized plan, or `already delivered:` HOLDS it with an email and nothing written. Else `--apply`. Only exit 0 counts, and the verdict is read from where the ZIP went: released by the ingest's full proof; parked in `ingested/` (held); still staged with "nothing new" (done, the sweep may free it later); still staged otherwise (retry, held after 3). Done also needs version-shape's ORPHANS 0, no thumbnail 0, not complete 0, and no name twice in a section. **The runner never deletes a ZIP.** `release-sweep.ts` skips every open slug, and all 42 before the ledger exists, because px-filecheck cannot see two versions that share a name AND a size. `stall-check.ts` watches the job from outside (`job-watch.ts`): not loaded, bad exit, or a log quiet for 2 h.

**Three reviews, and each changed the design.** Review 1: the first runner deleted ZIPs itself on px-filecheck alone, ignored the import's exit code, and would have marked a collection done with its wrong links still in place after a link-fix timeout; report mode could write and email. Review 2: Hitachi | Gajen's 50 versions are all "already delivered" elsewhere, so the import exits 0 with "nothing new" and the runner called it done with the collapse still in place; a killed run left a lock any reused pid could hold; and the review noticed Kia's "versions" differed by only ~110 bytes. Review 3 covered the importer change below. Fixes made in answer to a review are new code; each round found something in the last.

**A different CRC is not always a different picture (Kia at Dad 2.0, measured 2026-10-30).** All 491 of its "lost versions" have identical image data and differ only in about 110 metadata bytes. Memory had filed it as a confirmed loss, on capture dates; nothing was lost. `mergeSameImage` now folds versions whose image data matches (`jpegImageHash`: tables, frame header and scan, never APPn or COM) into one photo linked to every set, and `contentCount` drops by the same number. Across 37 staged archives: 14,369 real extra versions, 493 metadata-only (Kia 491, Pure 2). **My first probe said 0 metadata-only, and it was the probe that was wrong:** a plain search for the start-of-scan marker stops inside the EXIF thumbnail, so metadata got hashed as image. A reviewer's byte diff disagreed with it; a control pair settled it. Walk the segments.

**A ZIP's table of contents is readable without the ZIP (2026-10-30).** Pixieset's links are presigned S3 and honor HTTP Range: the whole directory of a 331 MB archive of 651 files is 78 KB, with every name, CRC and size. So 438 collections (432 with more entries than rows, 68,897 entries, about 3 TB; 6 with no gallery) are being settled by `zip-audit.ts` instead of by download: extension `BYTE_AUDIT` (v1.3.12) requests each archive, writes `px-audit-<slug>.json` instead of downloading, and the reader runs the same `planEntries` + `matchExisting` the ingest uses. On real links it agreed with the dry run exactly (Trace Data 84 and 84; Pure 321 + 2 and 323). `missing` can overstate, since a file list has no image data (Kia would read as missing), so the error costs one download, never a photo. This is the proof "can I cancel Pixieset?" needed: the old answer called 371 of these "expected same bytes, unverified".

**First unattended run, 2026-10-30.** Worked as designed on the real archive: SPIE 2017 landed at exactly its ZIP's 2,918; Kia at Dad 2.0 correctly did nothing. It held the two it should have. Kia at Mom held because 26 names had byte-identical duplicate rows from the August paging bug: `dedupe-event.ts` removed 80 (now 1,575, the ZIP's count), and 6 wrong-version links on those rows were found from the ZIP's file list, read by Range after the ZIP itself was gone. Hitachi | Gajen's 50 versions were also in "All Photos": `--keep-twins`, Mason's call, because a client's own gallery should show its own sets. Debevoise's 7 retouched picks went into per-person galleries, the shape Laura M.'s already had, so that "decision" was a precedent all along. Sephora x Culture Con (2133x3200, nothing larger on Pixieset) is accepted in `FIDELITY_ACCEPTED`. The 20 January 2015 pet sittings had downloads switched on (`1/true`, read back) and are requeued.

**Two old tools had this bug's shape, found while using them.** `px-dedupe-event.ts` keyed on filename alone, so on any gallery with versions it would have deleted real photos; it now refuses unless each copy hashes the same as its keeper. `dedupe-event.ts` said "byte-identical" while comparing only size, and read pages with no ORDER BY, so a row could look like a duplicate of itself and the keeper could go; it now hashes every group and reads in unique order. Adding that order to a join across `section_images` timed out at once, and it failed closed: read per section instead.

**Next batch, when the audit finishes.** A slug the audit marks `missing` needs: a repair with `unaudit` + `requeue` (a slug in `s.audit` otherwise just writes another list), and a new row in `repull-ledger.json` as `pending` BEFORE it lands, or the release sweep will not protect it. Clear `finishedMailAt` so the finished email fires again.

**The audit's first 183 verdicts overstated, and by how much (2026-11-02).** 138 galleries flagged 26,849 photos. Read before acting: about 11,800 were three galleries whose own event is gone. NASAI and Appfolio Goleta were deleted duplicates of galleries delivered from Pixeltrunk, whose frames sit there under names WITH spaces (Pixieset's ZIP drops them: "Abby Main_" vs "AbbyMain_"), and DAIS lives on its SPS camera originals (other bytes, same names; Mason's 2026-09-02 call). The audit's "elsewhere" matched exact name AND size across the archive, so it found neither. Of the rest, 651 of 676 sampled names already sat in their own gallery with other bytes: versions, or the same picture with other metadata, which a file list cannot tell apart. Version 2 (`AUDIT_VERSION`) reads past the list where it must, by Range, a few photos per gallery: EXIF of up to 8 to find a kept twin by capture second + exact bytes (twin-skip's rule) and then match its rows by size plus the name without spaces or the frame number; `KEPT_BY_DECISION` for DAIS; and same-name photos compared on image data: one "near" photo (size within 1 KB) from every set, at least 4, at most 12, plus 2 far ones, giving a new verdict `metadata` only when every one read matched and no set went unread. Two review rounds tightened it: pending rows (bytes possibly never uploaded) never count as held, and one stored row stands for one photo across every matcher (`RowLedger`), or DAIS's color frame would have vouched for its BW version too. A far photo that reads as the same picture still counts as a version: the error costs a download, never a photo. Old flagged verdicts are not trusted (`settled()`), and extension v1.3.14 repair `2026-11-02-reaudit-v2` asks for the 141 file lists again. Also fixed: on a 200 instead of a 206 the reader buffered the whole archive before refusing it; it now cancels the body and reports the server's `accept-ranges`.

**Rules.**
- A dedupe key is a claim about identity. Before deduping by a name, name what makes two things with that name different, and check the data for it (one `infolist()` over a staged ZIP would have shown it on day one).
- The proof that gates a DELETE must compare the property that distinguishes the things, not just their names.
- Versions of one photo share a filename in this archive; never invent a suffix that a parser will read as part of a person's name.
- Same bytes is identity; different bytes is only a candidate. Before calling two files two photos, compare what decides the pixels.
- Before downloading a big archive to learn what is in it, try a Range request for its tail. Formats that index themselves at the end answer for almost nothing.
- A probe that disagrees with a reviewer's direct observation is the first suspect. Test it on a known pair in each direction before believing a whole table from it.
- "Absent here and not elsewhere" is only as good as the "elsewhere" check, and a deleted duplicate is exactly the case where names and events stop lining up. Before a total of "photos only on X" goes to anyone, sort it by gallery and read the three biggest.

## 198. A gallery took 16 to 25 seconds to show its first photo, and the database was never slow (2026-11-02)

Mason: "When I load a gallery in PT, it always takes like 20-30 seconds for images to appear." Measured on Webex One (8,248 photos): the guest link's payload arrived at 24.9 s and the first thumbnail 0.4 s later, so the browser, R2 and image sizes were never the problem. Every second was the server building one payload before answering.

**Where the time went, measured phase by phase against production (laptop, `scripts/`-style probes):**
- Editor (`GET /api/events/[id]`): **12.7 s** of 16.2 s reading section membership as `section_images` + `sections!inner(event_id)` filtered on `sections.event_id`, sequential 1,000-row pages at ~1.4 s each. The same SQL straight in Postgres: **11 ms**. PostgREST evaluates a filter on an embedded resource per page against the whole 1.7M-row table. Same trap as lesson 144 (faces through `images.event_id`), second instance, so it is now in the global platform gotchas.
- Guest (`GET /api/gallery/[slug]`): signing 33,000 URLs (4 per photo) took 5.3 s on a laptop and more on a Vercel function. The SDK's `getSignedUrl` runs the whole S3 middleware stack per URL.
- The signed-URL memo `clear()`ed itself past 20,000 entries; Webex One's guest load needs ~33,000, so the biggest galleries emptied it mid-request and never hit it.

**Fixes.**
1. The editor reads sections first and passes their ids to `loadSectionLinks` (what the guest gallery, preview and ZIP already used), concurrently with the image read. Parity probe on 7 galleries (Webex One, both WebexOnes, TDP Website with 56 sections and cross-event photos, RSAC, FM Headshots, TDP Work): identical per-section ordered lists; old 1.1 to 8.6 s, new 0.2 to 1.5 s. A dropped link turns the probe red. Even a 185-link gallery went 1.2 s to 0.2 s.
2. `src/lib/r2/presign.ts`: the bare `@smithy/signature-v4` signer, **byte-identical to `getSignedUrl`** with the SDK as the test oracle (`presign.test.ts`, 49 cases incl. accents, `(AI)`, `'!*()`, `+&=?#`, attachments). 16,000 signs: 1,767 ms to 216 ms; 33,000 through `client.ts`: 679 ms. Live: identical URLs for real keys, thumbnails 200, downloads still `attachment`, a forged signature 403.
3. The memo evicts its oldest tenth past 60,000 instead of clearing.

**Two things that nearly went wrong.**
- **My first benchmark compared truncated URLs.** The SDK adds `x-amz-checksum-mode=ENABLED` (its default response-checksum validation) and sends `X-Amz-Content-Sha256` as a HEADER the signer reads as the payload hash and then hoists. The full-string oracle test caught both; a "paths match" eyeball would have shipped URLs with different signatures, valid but cache-busting for every visitor once.
- **`npm install <pkg> --package-lock-only` upgraded the package** (resolved 5.7.5, not the installed 5.6.1 I had tested) and a second try added 64 unrelated lockfile lines from a different npm version. The right change was one line in `package.json` and one in the lock's root block, proven with a real `npm ci` in a scratch folder.

**The review round.** A fresh reviewer found nothing blocking and three things worth doing. (1) The byte-identity test ran nowhere on its own: the pre-push hook only type-checks and lints, and Dependabot bumps `@aws-sdk/*` on GitHub, so an SDK release that changed the URL shape would leave the copy behind silently. `.github/workflows/r2-signing.yml` now runs `vitest run src/lib/r2` on any lockfile or R2 change. (2) The SDK switches to path-style URLs for a bucket that cannot be a hostname label; the signer now throws for those instead of quietly signing a different URL. (3) The external-photo fetch (TDP Website's cross-event members) sent up to 1,000 ids per `.in()`; it is chunked at 100 now. Locally a 489-id request failed outright ("fetch failed") where 100-id chunks returned all 489, but `system_errors` holds no editor failure in production, so the limit looks specific to the local Node 25, not something users hit.

**Rules.**
- Before optimizing a slow page, read the resource timings: where the first image lands relative to the payload tells you whether to look at the client or the server.
- Never filter a PostgREST read through an embedded resource on a big table; read the parent ids first and filter the child by them.
- Anything signed per photo is signed thousands of times: use `getCachedThumbnailUrl` / `getCachedDownloadUrl` (now cheap), never `getSignedUrl` in a loop.
- Still open: the guest payload signs a download URL for every photo up front (half its signing) and reads images sequentially (2.1 s on Webex One); and a first-screenful-first payload would make size irrelevant.

## 199. The guest gallery signed a download link for every photo, for a button most guests never press (2026-11-02)

Follow-up to lesson 198 (Mason: "Yes, build fix 4"). After the signer and section fixes, Webex One's guest payload still did three serial things worth removing.

**What changed.**
- **No download URL in the payload.** Every photo carried a presigned `downloadUrl` (an attachment link to the original), a quarter of the payload's signing. Guests now get one at the click from `POST /api/gallery/[slug]/image-download`, the route built for PIN-gated shares (pre-alpha audit, 2026-08-10), behind the same `authorizeShareDownload` gates and the `image-download` rate budget (300 per 10 min per gallery and IP). The client already fetched on click whenever the URL was missing and every button is driven by `allowDownload`, so no screen changed. Side effect worth having: no attachment link to an original sits in any guest JSON any more.
- **Photo pages and section links read in parallel.** Both the guest photo read and the shared `loadSectionLinks` read page 0, and only when it comes back FULL ask for a count and fetch the remaining pages at once; completion is still a short page (a stale count keeps reading), and an id that shifts onto two pages is kept once. Webex One: photos 1.1 to 1.8 s to 0.4 to 0.6 s, links 1.46 s to 0.45 s, identical sequences on six galleries. The first version counted alongside page 0 and made every SMALL gallery ~100 ms slower (counting costs more than reading one page): measure the small case too, it is most galleries.
- **Photo pages end their ORDER BY on `id`.** Filename and capture time are not unique, and offset paging over a non-unique order can repeat one photo and skip another. The old reader had the same exposure; no duplicates were found in the old reads of the test galleries, so it was latent.

**Tests that would have hidden a bug.** The existing "throws on a failed page" test would have passed for the wrong reason once the count went out first (the fake failed every non-first request, count included), so the count got a clean answer there and its own failure test. And a mutation run found that ignoring a failed FIRST page returned an empty list ("no links", the exact silent short read this helper exists to prevent) with every test green; that test now exists. Every guard in `loadSectionLinks` has a test that fails without it.

**The review round changed three things.** (1) Parallel page reads are capped at 4 in flight (`fetchPagesInWaves`, `PAGE_FETCH_CONCURRENCY` in `src/lib/supabase/paged.ts`): a share email sends many guests at once and each OFFSET page re-sorts the whole set, so an unbounded fan-out of 16 per guest is how the statement-timeout bursts start. It costs some of the gain (Webex One links 0.45 s unbounded, 0.86 s capped, 1.39 s before). The sibling sweep found the editor's photo read had the same fan-out and no unique tiebreaker (`created_at` alone; Webex One has 8 pairs that share one), so it got both. (2) The client re-prompted for a PIN on ANY 401/403 from `/image-download`; with every gallery now using that route, an expired password session or downloads switched off mid-visit would have asked a no-PIN gallery's guest for a PIN that does not exist. A second review found the same loop on PIN galleries themselves (a correct PIN cannot fix a lapsed password or downloads switched off). So the authorizer now returns `code: "pin_required"` on the one refusal a PIN can fix, `/image-download` passes it through, and the gallery re-prompts on that code and nothing else; everything else gets a message. A code, not the wording: a guard that matches message text fails open the day the text changes, and a missing code here fails safe (a message, never a loop). `download-core.pin-code.test.ts` proves the code appears only where a PIN would help. Same review: `fetchPagesInWaves` now throws at the first failed wave instead of firing the later waves into a database that just timed out. (3) The presign budget now applies only behind the per-image PIN, where it was built: a gallery without the PIN used to put every download URL in the payload unmetered, so metering its clicks protects nothing and could stop an office of guests on one IP.

**Coordination.** A parallel session was fixing this route's stale selection-share test (d180376, the fake kept one ops list per table). Its harness change (record every query) is what made the new paging testable, so fix 4 was rebased onto it rather than written around it.

## 200. A big gallery drew nothing until every photo was signed and sent; the first screen now arrives on its own (2026-11-02)

Fix 5 of lesson 198 (Mason: "do fix 5 after all"). After fixes 1 to 4, Webex One's guest payload was 1.2 to 1.4 s on the server when warm, but it was still ONE payload of 8,248 photos: 16 MB of JSON, 1.85 MB compressed, about 2.9 s end to end at 5 Mbps (measured with `curl --limit-rate`), before the phone even parsed it. Three signed URLs per photo are 1,600 of each photo's 1,946 bytes, so the size is the signing, and most of it is for photos in tabs nobody has opened.

**What changed.** The page asks `?part=first`, then `?part=rest` (`src/lib/gallery/first-screen.ts`). The first part is the SAME payload (same reads, settings, sections with every id) with only the photos the first screen reads, marked `partial: { imageCount }`; the rest is the whole payload, and the page takes only its photos and sections, keeping each photo object already on screen (no tile re-renders or re-downloads; 0 duplicate image requests measured) and the first part's settings and branding (their signed URLs would otherwise change and reload the hero and logo). Real galleries: the first part is 1 to 23% of the 40 largest (Webex One 735 of 8,248; WebexOne 2026 75 of 10,208), and a gallery under 600 photos, without sections, or whose first screen is over 60% of it goes in one part. The owner preview route gets the same two parts and now shares the parallel photo reader (`src/lib/gallery/image-rows.ts`): its own loop still waited on each page and paged over a non-unique order (the sibling sweep for lesson 199).

**The trap: send what a rule READS, not what it picks.** The first draft sent the landing section plus the cover's chosen tiles. But the pool rule walks sections in order and asks each whether it "fills the band", and that answer goes through `detectStackable`, which can flip on a subset: a section of 20 people x 3 shots stacks (20 leads, fails a 24-lead band), while 28 of its photos borrowed into a later section (each person once, a few twice) stop stacking and count as 28 leads, so the subset "fills". The cover would have been drawn from the wrong section and redrawn when the rest landed. Now the first part carries every candidate the rule examines in its rule-sized form (first 500 ids of each section up to the one it settled on, or of all of them plus the top of "every photo"). The rule itself moved out of `CoverSection` into `galleryCoverPool` (`mosaic.ts`), so the cover and the first part call one function. The hand-built trap test also proves the naive version fails; 300 random galleries did NOT catch the naive version (the shape needs a narrow alignment), which is why the trap is built by hand. `scripts/triage/first-screen-parity.ts` replays real galleries: the 40 largest and all 46 with a mosaic or crossfade cover hold.

**What waits for the rest.** A tab other than the landing one draws only when every photo it holds is here ("Loading photos…", or a reload message if the rest failed twice); tab counts come from the section ids, which the server already cut to the displayable set, so they never change; the one-person title waits (a landing section can be one person's); and every search waits ("Searching all 8,248 photos…") until the rest lands, since an answer from part of the gallery is wrong three ways: "no matches" for a guest whose photos are in the rest, a "did you mean" for a near name while the exact one is still coming, and a person's landing photos without their others. Verified in the browser with the network stubbed (no `/search` call while waiting; a rest that fails twice releases search to run on what is there).

**One visit, one view.** Both parts hit the same route, and a view is delivery evidence (`src/lib/events/status.ts`), so only the first part counts; a plain request from an older cached page still does. A route test proves both with a control.

**The review round.** A fresh reviewer found nothing serious and four smaller things, now fixed: search answered from the first part for short or near-miss queries (the first version waited only for a 3+ letter query with no name match); a one-person gallery of 600+ photos would flip from the event name to the person's name when the rest landed, so the server now sends it whole using the page's own rule (stacks on, one stack); no test proved a selection share never splits; the retry did not re-check that its load was still current after its pause. A second reviewer, reading only those fixes, added two: the rest request had no deadline, so a hung one could hold search at "Searching…" until the platform killed it (now 45 s per try, two tries), and a selfie match counted only the first part's photos ("Your photos" now waits the same way). Left as known: an unsaved stacks toggle in the owner's preview can still split a one-person gallery (the server reads the saved setting); in the owner's preview, cover settings changed during the first seconds can redraw the cover once when the rest lands, and while the gallery is partial the "All" tab's favorites count is low (that tab cannot open until it is whole). The cost of the design (by construction, not measured): a big gallery is read twice per visit (once per part), and the whole gallery arrives one first-part load later than before, which matters only to a guest who opens another tab within the first second or two.

**Where it is not.** The editor (`/events/[id]`) still loads in one payload; this change covers the guest gallery and the owner's preview, which share `GalleryExperience`.

## 201. The pulled logo was the white one, and choosing a different image only half fixed it (2026-11-05)

**What happened.** The SPS pull put the host's gallery-header logo into the mosaic cover's Insert hole. Hosts upload the header version for a dark header bar, so it is often white, and it landed invisible on the white hole (Confluent: pure white wordmark). Mason asked for the gallery Background Image instead, which is usually the dark on-white version. Looking at real files before building, MSFT Accelerate's Background Image is ALSO white: it sits on a #027bcc gallery. Swapping images would have fixed Confluent and kept MSFT broken.

**Fix.** SPS sends the logo WITH the colors it was designed to sit on (`logoBackground`, from the same source as the image, never crossed), and the pull paints the Insert hole with them. The image choice is Background Image first, header logo as fallback (Mason's call: 64 of 128 events had no Background Image). The full gradient stops travel; Pixeltrunk takes the FIRST stop as the one color. It first averaged them, and Mason caught it the same day: the first stop is usually the main brand color, and a blend of coral and yellow is a dull orange nobody picked. A single color standing in for a gradient should be one the client chose, never a computed one.

**Rule.** A logo's color is only meaningful against its background, so carry the pair, not a guess about the logo. And before swapping one asset for another on a theory ("the background one is the dark one"), open a few real files of the new kind, including ones on a colored background: one look at MSFT disproved the theory in seconds.

## 202. An alumnus worked a gig and no picker could find him (2026-11-05)

**What happened.** Kurt shot College Board. On the import screen Mason could neither tag Kurt's face nor add him to the crew card: the tag said "Nobody matches" and the crew field offered only "Add 'Kurt' as someone new", which would have made a duplicate with none of his history. Restoring him from alumni in Intel did not help either, until a reload. Three causes, stacked. (1) The shared roster cache (`registry-cache.ts`) loaded `/api/crew`, which leaves alumni out, so neither the face tag nor the confirm card's crew field ever had him. The confirm card's `RosterAdder` was written to offer alumni with a label, but the data under it never contained any. (2) That cache loads once per page, so the restore in Intel could not reach a page that was already open. (3) Kurt's roster row had no email, and the calendar matches crew by email, so the gig could never have put him on the card by itself (the invite was to kurt.kloeblen@gmail.com, now on his row). The event page's Intel panel had the same alumni cut, and there it also NAMED the crew already linked to the event, so a linked alumnus would show as "(not on the roster)".

**Fix.** The cache and the event panel load alumni, flagged per row. Each picker finds them by name, sorts them after active people and labels them "alumni"; untyped lists leave them out, except the face tag's "On this job" and "Recent" shortcuts. Tests in `CrewFaceTag.test.ts`.

**Rule.** "Archived" means "off my default list", never "cannot be found". A picker answering "who worked this job" must be able to find everyone on the roster, and hide by default only what nobody typed. Also: a roster row with no email is invisible to the calendar. When someone shows up as "N other attendee is not on your roster", the fix is usually their email on an existing row, not a new person.

## 203. The archive was safe for one account and leaky for two: the pre-pilot tenant audit (2026-11-14)

**What happened.** Before opening Pixeltrunk to SPS hosts, Mason asked for a multi-tenant safety audit. Five parallel reviewers read all 136 API routes, the server pages, the Inngest jobs and the caches. Every hole they found was confirmed in code, and the core held up (search, /people, faces, identity, SPS pull, Stripe, guest galleries). The holes all had one shape: **a value the CLIENT writes was later used by the SERVER as if the server had chosen it.**
- Section links accepted any image id, and the editor, mosaic covers, OG images and the recap then served another account's photos as the caller's own.
- Selection shares stored body ids unchecked, and the public recap read them by id alone.
- `settings.work: true` was client-writable, and it was the ONLY thing that made an event the TDP Work gallery. Any account could publish to the Two Dudes website's Featured Work, because `/api/site/jobs` listed every `job/` section in the database.
- `settings.cover.imageId`, `settings.recap.clientLogoKey` and `user_profiles.logo_url` named photos and R2 keys that later routes presigned, wrote focal points onto, or DELETED.
- Smaller: the email composer had no recipient cap (max ever used: 4); event titles were read by id; `/mockups` answered anonymous visitors because middleware matched `startsWith("/m")`; `/dev` pages were open to any account in production.
- Live already, not just future risk: the usage ledger read `.limit(50_000)` and PostgREST answered at most 1,000 rows (1,359 existed), so /ops and the weekly pricing email undercounted.

**Fix.** One gate, `ownedImageIds()` (`src/lib/auth/ownership.ts`), on every write that names photos and as a second guard on every read that serves them.
- **OWNER scope, not event scope.** Production had 605 cross-event links and 2 live selection shares carrying photos from other events, all same-owner (TDP Website/Work). An event-scoped gate would have broken them; that was measured before choosing.
- The Work and Website galleries are identified by their server-generated unique slug (`isWorkGalleryEvent`), and the flags are server-owned keys (`settings-guard.ts`).
- Keys are pinned to their own folder (`recap/<eventId>/`, `branding/<userId>/`).
- Proof: `scripts/triage/tenant-isolation-probe.ts` (read-only), 14 checks, each with an owner control (keeps all 953 cross-event photos, all photo covers, every recap lead, all 32 jobs) and a stranger control (gets 0).

**Rule.**
- Every value a client can write is untrusted the next time the server reads it, including JSON settings blobs, stored ids and stored keys, not only request bodies. When a route stores an id or key, gate it on write AND scope it on read; two layers, each with its own test.
- Identify special records by something only the server can set (a generated unique slug, an id list in env), never by a flag in a client-writable object.
- A comment saying "X alone scopes this query" is a claim about every writer of X: check them all before believing it.
- Two probe mistakes worth remembering:
  - "Has a cover" proved nothing, because a refused cover correctly falls back to the event's own first photo. The check had to ask whether the NAMED photo appeared.
  - The owner control first failed on a stale non-photo cover id; the probe had to use the card's own rule (`coverImageIdFor`).

**Not done (decisions or follow-ups).** These are listed in memory `pilot-readiness-2026-11.md`:
- Signup sets `email_confirm: true`, so an invited email can be claimed by whoever types it first.
- The gallery password cookie holds the share id itself, so a former guest keeps access after a password change.
- `NON_PERSON_GALLERIES` matches gallery names for every account.
- Share emails have no `reply_to`.
- There is no audit trail of act-as sessions.

## 204. The "breaking" critical was one re-resolve away, and Vite 8 dropped a config key without a word (2026-11-15)

**What happened.** Dependabot listed 49 open alerts, 4 critical: vitest 2.1.9 (UI server file read), tinypool twice (prototype pollution to RCE, under vitest), and protobufjs 8.0.0 (code execution) under Inngest's OpenTelemetry packages. Memory said the protobufjs one "needs a breaking bump". It did not. Inngest 3.54.2 accepts wide ranges (`@opentelemetry/exporter-trace-otlp-http >=0.200 <0.300`, `auto-instrumentations-node >=0.66 <1.0`), and otlp-transformer stopped depending on protobufjs at 0.222. The lockfile had simply frozen 0.212 the day Inngest was installed. `npm update <name>` refused to move the hoisted transitive packages (it changed 4-6 packages and none of the ones named); `npm uninstall inngest && npm install inngest@^3.54.2` re-resolved the whole subtree within those ranges and the critical left the tree. That code is reachable only through `inngest/experimental`, which the app never imports, so it was never live in production.

vitest 2 to 4.1.12 pulled Vite 8, which compiles with oxc and **ignores the `esbuild` key without a warning**. `esbuild: { jsx: "automatic" }` in `vitest.config.ts` stopped applying, and the two `.tsx`-importing test files failed to parse ("make sure to not set jsx to preserve"). The setting is now `oxc: { jsx: { runtime: "automatic" } }`. 1,276 of 1,276 tests pass, before and after.

**Result.** Commit f2251f0, live. Dependabot: 49 open to 7 (0 critical). Left: postcss 8.4.31 (pinned exactly by Next 15; PR #14, the Next 16 move, clears it), zod 3.25.76 (Inngest 3 requires zod 3; the fix is zod 4.6.6, so Inngest 4), glob 10 + minimatch 9 under archiver (minimatch #78 was published the same minute, not introduced here). Dependabot's own PR #15 bumps Next 15 to 16 in the lockfile alone, without the middleware-to-proxy and config changes #14 carries: do not merge it.

**Rule.**
- Before calling a transitive alert "needs a breaking bump", read the parent's declared RANGE (`npm view <parent>@<v> dependencies`), not the lockfile's resolved version. When npm update will not move hoisted transitive deps, uninstall and reinstall the parent at the same range.
- Check whether the vulnerable code is even loaded (`grep` the parent's entry points for the import) before ranking urgency, and say which it is.
- A major bump of a build tool can silently drop a config key: rerun the FULL suite after it, and compare the test count to the pre-bump run, not just the pass/fail line.

## 205. Shipping the Next 16 PR eleven days late: replay it, re-resolve the lockfile, probe the proxy against production (2026-11-15)

**What happened.** PR #14 (Next 15 to 16.4.5, written 2026-11-04) sat while nine commits landed on main, and GitHub marked it conflicting. Meanwhile Dependabot opened #15, which bumps `next` to 16 in `package.json`/the lockfile ALONE: no middleware-to-proxy rename, no `agentRules`, no lint change. Merging #15 would have shipped a Next 16 app still carrying `src/middleware.ts`.

**What worked.**
- Replay, not merge (per the stacked-branch rule): a worktree off `origin/main` and `git cherry-pick` of the PR's one commit. Git's rename detection carried the tenant audit's `/m` fix from `src/middleware.ts` into `src/proxy.ts` on its own; check that by grepping the new file, never by trusting "Auto-merging".
- A lockfile that merges as text is not a resolved tree. `npm install next@^16.4.6` rebuilt it (16.4.6 had shipped since the PR), then `npm ls` showed one `@types/react` (19.3.0; two majors makes `tsc` check React 18's JSX), postcss 8.5.23 inside Next, and protobufjs still 7.x.
- `next typegen` + `tsc`, 1,276 of 1,276 tests, lint 0 errors, `next build` on Turbopack with no warnings, and `tsconfig.json` untouched by the build.
- Lint warnings rose from 2 to 62. That was the runner, not the code: `eslint src` on unchanged main also prints 62. `next lint` reported a smaller rule set.
- The proxy now runs on Node instead of edge, so the production build was started (`next start`, port 3016) and every routing rule probed beside production's answer: marketing host rewrites (`x-middleware-rewrite: /m`, `/m/pricing`), unknown marketing page 404, `/api/*` not rewritten, ops host to login, app pages and `/mockups` 307 to login, public `/gallery` and `/recap` 200, site feed 401 without its key.

**The probe bug.** The first host probes all answered 400, and that looked like a Next 16 regression. It was zsh: `${1:+-H "Host: $1"}` does not word-split, so curl got ONE argument `-H Host: x` and sent a malformed header line. Write `-H "Host: $1"` as two literal words (a function with the header always present), and when a probe and the platform disagree, read the response (the 400 carried the full, correct marketing page) before believing the probe.

**Rule.** A PR that sat while main moved is replayed onto main, its lockfile is re-resolved rather than merged, and any change to the request proxy is proven by starting the production build and comparing each rule's answer with production's, not by a successful build.

**Shipped (addendum, same day).** PR #16 (replaces #14), rebase-merged as 4522758 + 9cc4404. The first branch push was refused: the main checkout's OLD hook copy still ran `next lint --quiet`. Running the commit's own hook (`git -c core.hooksPath=<worktree>/scripts/git-hooks push`) type-checked it and let it through; skipping the hook is blocked by the global guard, correctly. Preview, then production, checked the same way: `data-scroll-behavior="smooth"` present (the new build), every proxy rule as before, two live galleries returning identical payloads (75 photos / 6 sections, 11 photos), TDP site feeds 32 jobs / 25 hero images with the key, Inngest sync green, no runtime errors since the deploy. Dependabot closed its own #15 and the 4 postcss alerts; 3 remain (zod via Inngest 3, glob and minimatch via archiver).

**Addendum 2 (Inngest 4 decided against, same night).** The plan was to move to Inngest 4 to clear the last high alert (zod 3.25.76, GHSA-mrhx-c7xc-m3w5, fixed only in zod 4.6.6). Checked before writing code: **Inngest 4.26.2 still depends on `zod ^3.25.0`**, exactly like 3.54.2, so the migration could not close it. The flaw needs attacker-sent arrays in a zod array schema; the app never imports zod, and Inngest parses request bodies only after the signature check (`InngestCommHandler` returns 401 first in cloud mode; production logs show it rejecting unsigned calls). Mason chose to dismiss alert #74 as `tolerable_risk` with that reasoning on the alert, and to skip the migration. What v4 would still buy, measured against this code: checkpointing (several steps per request; the SPS pull is ~40 slice-steps per 4,000 photos, so ~40 round trips saved per run, unmeasured, at the cost of tuning `maxRuntime` under the 800 s route ceiling), nothing from optimized parallelism (the only `Promise.all` runs inside one step), and staying on the active line. **Revisit when Inngest announces an end date for v3 LTS, or when an Inngest release depends on zod 4** (then the alert can close for real). Reopen #74 if app code ever validates user input with zod.

**Rule.** Before migrating a parent to clear a transitive alert, read the NEW version's dependency range for the vulnerable package (`npm view <parent>@latest dependencies`). A brief I wrote assumed the fix and would have spent a 21-function migration on nothing.

## 206. Icons that respond but say nothing: two names for one label, and only one of them shows (2026-11-16)

**Report.** Justin, with a video: the editor's toolbar icons highlight on hover but show no label. I could not reproduce it from his words alone ("tooltips not displaying"); the video showed the text buttons' tooltips working and the icon-only ones (Grid, Film strip, People) silent.

**Cause.** Those buttons had `aria-label` (read by screen readers only) and no `title` (what a browser shows on hover). The Intel icon beside them had both, so one row behaved two ways. A TypeScript-parser sweep (not grep: a button's text can sit in nested spans) found 66 buttons in 35 files with the same gap and 19 icon buttons with no label at all. Fixed in 5e13b58; `src/components/icon-button-labels.test.ts` now fails on any icon-only `<button>` without a `title` (proven red by removing the Grid view title).

**Rule.** An icon-only control needs a hover label, and `aria-label` is not one. When a report says "X doesn't show", get the exact element before theorising: my first pass checked hover mechanics, page stability and overlays on controls that were fine.

## 207. The Highlights picker had no idea what a bad pick looks like, and a faceless subject could repeat forever (2026-11-16)

**Report.** Justin and Mason on Electronica 2026's auto-filled Highlights (and so its cover mosaic): a robot dog about eight times, a mascot, black-and-white frames, softbox shots, backs of heads, a run of hand-on-eyeglasses poses. Justin asked for: only humans, no profiles, at most 1-2 glasses poses, no b/w, 1-3 groups; Mason added one per person; both wanted variety of people, which Mason chose to get WITHOUT labelling anyone's gender or race.

**Causes.** (1) The picker caps repeats by counting face-cluster ids, so a frame with no recognised face (the robot dog's 15-frame stack) was never counted and could repeat without limit; a false "face" on one dog frame also defeated a face-count rule. (2) The ranker is a taste direction learned from past picks; nothing in it knows black-and-white, gear or profile. (3) `maxPerPerson` was at least 2.

**Fix.** `src/lib/highlights/rules.ts` is the one home: plain-English phrases scored against the SigLIP embeddings the archive already stores (one embed call, one RPC scan per phrase), cutoffs set by LOOKING at the photos around each cutoff, bans cut generously (pool is thousands deep). Subjects are face clusters plus the gallery's own `buildStacks` key, so one-per-person means one per stack on screen. Variety lowers a candidate by its ArcFace similarity to faces already chosen. Measured on Electronica, old vs new: 38 -> 65 distinct people, robot 14 / no-face 17 / b/w 4 / gear 4 -> 0, glasses 11 -> 2, groups 4 -> 3.

**What the second and third events taught.** A fixed black-and-white cutoff banned 2,559 of 3,429 COLOR photos at LinkedIn Holiday Party 2016: a silver sequin photobooth backdrop reads as "black and white" to SigLIP, and "black and white vs a color photo" did not separate it either. Black-and-white is now relative to the event's median (bans 24 / 2 / 0 across the three events). Justin's group cap starved a party (Team Curry is 55% group shots), so it applies only when group shots are under 20% of the shoot. **Team Curry, and two explanations I wrote down before measuring.** It first yielded 12 of 40 and I told Mason it was "his rule working: only 29 recognisable people". After fixes it filled 40/40 and I "corrected" that to "the 12 was two bugs". Both were unmeasured. Measured (`scripts/triage/tc-block-sim.ts`): the 40/40 set held repeats that cluster ids could not see (2,051 of 3,080 faces had no cluster). Under face-based one-per-person it filled 16, with group shots (up to 17 faces) using up their guests. Mason chose (2026-11-16) that a group shot does NOT use its people up: a guest may appear once in a group and once in a portrait, never in two portraits. That lifted Team Curry to 17, and checking those 17 by EYE on production found a repeat the numbers passed: the host, frontal in one pair photo and kissing in profile in another, matched herself at 0.434, under the 0.55 naming floor. Never-twice now uses `IMPOSTOR_MAX` (0.363, the most two different people have ever matched in the archive) as "same person" (`HIGHLIGHT_SAME_PERSON`), which errs toward a shorter set. Then the same eye check on the next production set found two more: the host behind a red fan and a guest behind a magnifier, each with a second portrait. A face behind a prop gets a fingerprint that matches nobody, so one-per-person cannot see it; the face detector's quality score did not help (the fan face scored 0.658, among the party's best). A "face hidden behind an object" rule now drops PORTRAITS AND PAIRS scoring 0.055 above their event's median (relative: a fixed 0.07 banned 400 of LinkedIn's photobooth prop shots with visible faces). Final: Team Curry 11 of 40 with no portrait repeats by eye; Electronica 65 (closest two portraits 0.216); LinkedIn 40 (0.194). (f) After the numbers pass, LOOK at the set: three repeats got past three passing metrics today, every one visible in one glance. `distinct-faces.ts` said ~100 people, but a greedy count at 0.55 splits one person into several when their faces match loosely, so it is an UPPER bound, not a head count.

**The reviews (three rounds).** Eight defects in round one, all fixed: filename keys collapsing camera- and session-named galleries (`subjectNameKeys`, gated on `detectStackable`); the faces read cut at PostgREST's 1,000 rows (`readFaces` pages); frames with no embedding passing every ban ("unscored" veto); an empty or short auto-fill going live silently (now `highlights-auto-fill.short`, claim kept so it does not re-run every sweep); seven parallel full-table scans and a 60 s route (sequential scans, cached rule vectors, `maxDuration` 300); colour+black-and-white captures; unknown faces getting a free pass in the variety pull; background faces as subjects. Then a "Luna x2" repeat: single first names failed `isPersonLike`, so `looksLikeSingleName` joined the gate. Round two found five more, the worst being identity again (unclustered guests invisible to one-per-person). Third identity bug in one day = the design was wrong (workflow.md: two reviews finding one class of bug), so identity was rebuilt on FACE MATCHING at `FACE_MATCH_FLOOR` (0.55; archive impostor max 0.363) instead of cluster ids, with only face-read candidates pickable. Running it on real data then crashed on a negative timeline bucket (the shortlist arrives in score order; buckets assumed capture order), which no unit test had caught. Final Electronica run: 65 distinct people, closest two picks at face similarity 0.240. Eleven mutations, each removing one guard, all turn a test red; three of my own tests passed with their guard removed until rebuilt.

**Rules.** (d) Verify "distinct people" by face similarity between picks, never by counting filename names. (e) Write down no explanation for a number until it is measured on that event; "plausible" put two wrong stories in front of Mason in one afternoon.

**Rules.** (a) Calibrate an image-embedding cutoff on more than one KIND of shoot before shipping it; absolute similarities move with backdrop and lighting. (b) Any cap keyed on recognised people must say what happens to a subject with no recognised face. (c) A hard limit (one per person, caps) is never relaxed to fill a slot; a short set beats a broken rule. Probes: `scripts/triage/highlight-rules-probe.ts`, `highlight-rules-band.ts`, `highlights-propose-probe.ts`, `highlights-compare.ts`.

## 208. Highlights propose: 38-50 s to ~5 s, and the slow part was not the one I would have guessed (2026-11-16)

**Ask.** Mason: "fix the propose speed" (38 s on the review screen, Electronica 2026, 4,964 photos).

**Measured before touching anything** (`scripts/triage/highlights-timing.ts`): embedding the 8 rule PHRASES 28.0 s (the Modal text service, cold), training the taste direction 10.6 s, scoring the phrases 7.5 s, reading faces 6.1 s. My guess had been the database scans.

**Fixes, each measured.** (1) The phrases only change in code, so their vectors live in `src/lib/highlights/rule-vectors.json` (`scripts/highlights-rule-vectors.ts`); propose falls back to a live embed only if a phrase or an event's `embedding_model` differs, and a test fails when a phrase changes without regenerating: 28 s -> 0. (2) `score_images_by_vectors` (migration 100) scores direction + phrases in ONE call returning one jsonb object, which the 1,000-row cap does not page: 8.6 s -> 0.7 s. (3) Face reads run 6 chunks at a time: 6.1 s -> 1.2 s. (4) Trained directions are stored in `highlight_directions` (migration 101) under a signature of the trainer version, constants, owner and candidate sets with their pick counts: 10 s -> a lookup, retrained only when a Highlights section changes. Result: 4.7-5.5 s on Electronica and LinkedIn, 2.6-3.4 s on small events, 14 s on the first propose after any Highlights edit; picks identical before and after.

**Two traps.** (a) The first version of the one-call function took 11.1 s, SLOWER than the nine calls it replaced: Postgres inlines a CTE referenced once, so the vector list was re-parsed from text for every photo (45k parses of ~10 KB). `WITH ... AS MATERIALIZED` made it 0.7 s. Time a "faster" SQL rewrite before believing it. (b) `grant select, insert, update, delete ... to service_role` on a new table left service_role with all EIGHT rights, because its default grant was not revoked first (platform-gotchas.md, again). Revoke from service_role too, then grant, then read `aclexplode(relacl)`.

**Relaxing taste rules to fill (Mason's call).** When a set comes up short, propose re-admits, in order, extra glasses poses, extra group shots, profiles, backs of heads (`RELAX_STEPS`), continuing from the strict picks via `selectMoments({ seed })`. Measured: on every real event tried, a short set came from one-per-person (which never relaxes), not from taste rules: SF CASA's rules removed 2 of 361 photos, both under never-relax rules. The relax path does work (Electronica asked for 300: strict ran out, relaxed group shots added more, 194 picks, no repeat portraits), so it is a correct safety net that rarely fires.

**The review (before shipping).** Six findings, all fixed: (1) each relax round searched only `need*6` candidates, but what a relaxed rule lets in ranks BELOW what one-per-person already refused, so it added 8 fewer picks on Electronica at 300 (now as deep as the strict round: 194 -> 202, glasses and group relaxed); (2) `round(..., 5)` in the SQL created score ties that can reorder picks, so it returns `::real` like the old function (Electronica at 65 is now identical to the pre-speed picks); (3) a cold 34,000-photo event measured ~18 s against the 15 s statement timeout, so a timeout retries once (warm: 2.8 s); (4) a set skipped for missing embeddings (a just-migrated gallery) no longer gets its fit stored, and `MAX_NEG_PAGES` joined the signature; (5) `relaxed` reports every rule in force when photos were added (cumulative); (6) the review screen no longer lists a relaxed ban as "left out", and relaxing refills the swap pool too. My first readers-stop test counted calls at the moment of rejection, before the other readers ran on; mutation showed it could not fail.

## 209. 91 "failed" photos in one day were the network, and 31 of them were quietly stuck (2026-11-20)

**Report.** Mason: "I was transferring a bunch of events today and saw a lot of failures?" Three SPS pulls ran side by side (HLTH US 2026, Stripe Headshots, Docusign Ignite, ~21k photos in all).

**Measured.** 91 failures in ~8,600 photos (about 1%). 56 `ConnectTimeoutError` opening a connection to OUR Supabase (database at 16 of 120 connections, capacity check clean), 33 bare "fetch failed" on the SPS download, 2 SPS 500s. The landing rate never stalled. Stripe's closing sweep recovered all 29 of its failures. But 31 failures had happened AFTER the row was written, on the update that marks a photo complete: those photos sat `pending` with no thumbnail, and the sweep (which looks for ROWS) counted them as present. The nightly reconciler would have completed them eventually, without EXIF, so without capture time.

**Fix.** `src/lib/net/retry.ts`: three tries for what is plainly the network (undici "fetch failed" / socket codes, SPS 5xx and 429, a supabase-js RESULT with status 0 or 502-504), never for data errors (constraint violations, statement timeouts, 4xx) and never for our own 120 s download ceiling. Wired into every step of `importOneImage`. An insert is not idempotent, so a failed insert is judged by `ownRowExists` (its id is a fresh UUID, so a row with it is ours): landed = carry on, absent = take the bytes back, unknown = KEEP the bytes. A link that fails is undone only if the row delete succeeded. The finish step is `finishImportedPhoto`, which `scripts/sps-pull-finish-pending.ts` re-runs on stuck rows (it finished all 31; each matched its neighbors' capture clock and camera). `describeError` now names an Error's `.cause`, so "fetch failed" says which socket error.

**Sibling found on the way: the pre-push live check could not see new events.** `scripts/triage/live-activity.ts` read `events` unpaged, so PostgREST's cap kept the oldest 1,000 of 1,472: it reported 38 live events instead of 76 and "rows landed by SPS pulls: 0" with 3,500 landed. A person uploading to any event created since 2026-10-05 would have read as QUIET. It is paged now (`readAllRows`) and its image reads are chunked (`idChunks`). Same bug as lesson 188, in a file that sweep missed because it lives under `scripts/triage/`.

**Rules.** (a) A failure counter that includes things a later pass will recover is noise; retry the blip where it happens. (b) A retried insert must find out whether its first try landed before it cleans up, or it deletes the bytes a real row points at. (c) "Present" for a pulled photo means complete, not merely a row; a pending row the sweep counts as present is a silent loss of thumbnail and capture time. (d) The lesson-188 sweep for unpaged `events` reads must include `scripts/`, the gates above all.

**The review (before shipping).** No blocker. Three findings in the insert path, all fixed: (1) "no row" after a LOST answer proves nothing, since the third attempt may still be committing, so the bytes are taken back only when the last answer was definite (not status 0 / 502-504 / statement timeout 57014); (2) when the fate is unknown, the link insert settles it (its foreign key accepts only a row that is there), so a row that did land is never left unlinked; (3) the repair script finishes only LINKED rows, because completing an orphan lets the sweep tell SPS it is safe and SPS may delete its copy; orphans are listed for a person. Also: an SPS error body is released before a retry. Measured after: all 9,163 photos pulled that day have a link; all 73 failed-then-recovered photos are complete with a capture time. **Accepted limit:** under a sustained database outage a photo now costs ~70 s instead of ~10 s (three 10 s connect timeouts per call), so a 100-photo step can pass the 800 s ceiling and be replayed by Inngest. The old worst case (slow downloads) could already do that, replays are idempotent, and the day's blips were seconds long. A step deadline or retry breaker is the fix if it ever shows up (unmeasured estimate).

**Second review, of the fixes.** Three more, fixed: (1) the reconciler completes pending rows without looking at links, so the repair script's orphan list would usually be empty and the sweep would then report the orphan to SPS; the SWEEP now reports only LINKED rows and raises `sps.pull-orphan-row` for the rest; (2) "definite" was defined by what it excluded, so a Cloudflare 524 counted as an answer; it is now positive (a Postgres class 22/23/42 code, or a PostgREST 4xx with a code), and 23505 on `images_pkey` is read as our own row landing; (3) a race-lost insert whose lookup failed became a failure; the link probe now settles it, counting a refusal as "no row" only when the IMAGE foreign key refused it (a section deleted meanwhile proves nothing). Known remaining hole, accepted: an attempt delayed in the gateway can arrive after a definite race answer and commit a row whose bytes were taken back; it is pending, unlinked and objectless, and the reconciler deletes it as a ghost after 24 h. Every new guard was mutated and turned a test red.

## 210. A name-matching guard is a backstop, and it must never block the safe action (2026-11-23)

**Context.** Case-study stories on TDP Work jobs (twodudesphoto.com/work). For an anonymized client, the public API must never send a story that names them, so `clientNameMatch` scans the story, and the save refuses to publish a match.

**Three reviews, three rounds of misses.** v1 checked the full name and its first word ("Salesforce, Inc." missed "Salesforce"). v2 checked every distinctive word plus squeezed forms, and still missed spacing ("Service Now"), accents ("Nestle"), initials ("GE", "P&G") and short forms with separators ("I.B.M."), while 2-letter needles matched English ("IT" vs "it"). Nicknames ("a16z", "Coke") can never be caught by a rule built from the name.

**The worse bug was in the refusal, not the matcher.** v2 refused any save that left a named story published. The save that turns on Anonymize, when a public client asks to be hidden, is exactly that save, so it would have failed with a 400 and left the name on the live site. Fixed: a story that was already live is moved back to draft and the save goes through; only newly publishing a named story is refused.

**Rules.** (a) When reviews keep finding the same class of miss, change the stance, not the pattern list: the matcher is a backstop, the human approval is the control, and the UI says so. (b) A guard must never block the action that makes things SAFER (anonymize, unpublish, delete): demote and notify instead of refusing. (c) Match short forms case-sensitively, or the guard refuses ordinary English. (d) Pre-existing finding on the way: `serializeSiteAsset` sends `original_filename`, which held client and guest names ("250423_a16z-4454.jpg", "CaseyGraul_..."); the jobs API now nulls it. The site whitelisted image fields, so nothing reached visitors.

## 211. A learned "stands out" taste is wrong for a gallery that is all one kind of photo (2026-11-23)

**Report.** Mason on Electronica 2026's auto Highlights: "WAY too many glass grab photos and they're just weird shots generally", then "I don't mind glasses grabs, but like 50% of the photos have them!"

**Three findings, measured, in order.** (1) The stored set (7 of 20 glasses poses, two BTS gear frames, one man twice) predated the 2026-11-16 rules; today's picker held glasses to 2. Re-run a picker before rewriting it. (2) The taste learner chose its past sets by the gallery's CREATION date, so the Pixieset migration's 1,028 old galleries (created Oct 30-31) filled the 40-set window; nearly all were dumps and rightly skipped, leaving two real sets, one of them event coverage. Also an unpaged read of 1,045 sections. Fixed (event date, paged), and the picks got WEIRDER: (3) the learner is "picked minus the rest of the gallery", i.e. what stands out. Highlights are chosen for fun and variety, so on 5,000 near-identical portraits "stands out" means a mirror prop, a man eating a pepper, a camera rig, a crew member fixing a collar, and no women.

**Fix (Mason chose it).** A gallery with >= 75% one-face photos (measured: headshot lounges 0.92-1.00, events 0.06-0.28) ranks by the centroid of the owner's curated website headshots (`headshot-reference.ts`); events keep the learned direction. Electronica 2026: median likeness to those headshots 0.760 -> 0.913, 0 glasses poses, 9 women of 20; an event gallery stayed "learned".

**Use going forward (Mason, same day: "these are much better - please make sure to use this going forward").** For any hand-picked headshots (TDP Work job photos, site scenes, ads) start from `npx tsx scripts/site/headshot-sheet.ts <eventId> <count> <outDir>`: it runs the picker's headshot path read-only and writes a numbered contact sheet. Then the eye pass (cut chin-in-hand, hand-at-lapel, looking away, tiny-in-frame; balance the set) and show Mason the sheet before publishing.

**Rules.** (a) Before rewriting a picker, re-run it: the complaint may be about stale output. (b) When a fix to the data a model learns from makes results worse, the objective is the bug: ask what the model is literally rewarded for. (c) Any "newest N" over a table the migration filled must order by when the work happened, not when the row was written (same trap as lesson 188 events ordering, `sort_date`).

## 212. Three browser probes that cannot check a phone layout, the one that can, and a hidden control that still takes space (2026-11-24)

**Context.** Building the TDP Work crew pick page (`/fill/[sectionId]`) and sidebar polish, verified on real data at desktop and 390px.

**What did not work, each one reassuring-looking.**
- Claude in Chrome's `resize_window` to 390 reported success while `innerWidth` stayed 1965. It took effect only at a later reload, with the window left narrow for the next check.
- Framing the page in a 390px iframe on the same origin: the app sends `X-Frame-Options: DENY` (correct), so the frame was empty and `contentDocument` was null.
- The built-in Browser pane emulates a phone but is signed out on localhost, and the session was not open in a window.

**What worked.**
- `scripts/triage/phone-probe.mjs` (saved this time; lesson 185 only described it). It runs headless Chromium at 390x844 with touch, so `pointer: coarse` matches. It mints the session in-process with `admin.generateLink` + `verifyOtp`, writes the cookie with `@supabase/ssr`, and prints no token.
- Run it against `next start` after `npm run build`, which also proves the build that ships.
- `/dev/fill` renders the pick page from a fixture (every call goes through a `FillApi` object), for layout checks with no account.

**The bug a screenshot caught that types never would.** Row actions hidden with `opacity-0` until hover still held their width, so job names cut to "Atlassi…" at the default sidebar width. Adding one more hidden button made it worse.
- First fix: float the strip over the row's right end. A fresh reviewer then caught that the strip covered the lock button, so the lock could not be clicked with a mouse in any gallery.
- Final fix: anchor the strip just left of the image count. It covers only the tail of the name, and leaves the count, "N failed" and the lock clickable.
- On touch the actions stay inline, so names wrap to two lines instead.

**Rules.**
- (a) A control hidden by opacity still takes space and still takes a tap. Hide its layout too, or float it where it covers nothing clickable.
- (b) After moving an overlay, check `elementFromPoint` at every control it could cover, with a real hover.
- (c) For phone checks use the saved probe or a `/dev` fixture, never a desktop window resize.
- (d) A paged list fed by an IntersectionObserver needs a stop on failure (`allFailed`) and a source guard (a ref). Otherwise a persistent error loops, and switching galleries mid-request mixes the two lists.

## 213. A replace-only cache must write on every path, and its ordering stamps must come from one clock (2026-11-24)

The archive stats row moved to a per-account cache (`dashboard_stats_cache`, migration 103): 2.5 s and 31 requests down to ~0.07 s. Two fresh reviews found three bugs in my first two versions, and two of them are general:

- **"Don't cache zeros" was written as "skip the write".** In a cache that is only ever replaced by a write, a skipped write freezes whatever row was there. An archive that dropped from 40 photos to 0 would have served 40 forever, and recounted on every load. The fix is to write a marker that no read accepts (`{}`), under the same ordering, never to skip.
- **Ordering writes by "when the computation started" is only as good as the clock.** I stamped with `new Date()` on whichever Vercel instance ran the work. An invalidation from the delete's instance and a recount from another instance compare two clocks, and a few milliseconds of skew lets a recount that read the archive before the delete win. The database is now the only clock: `dashboard_stats_clock()` before reading, and `invalidate_dashboard_stats` stamps itself.
- **Invalidate where the data changes, not where the screen happens to be.** The first version had the archive list request a recount (`?fresh=1`) after its own delete. It missed the editor's delete, the SPS import and two machine-created galleries, and it made a pin click run the full 2.5 s count. The server-side write now invalidates, so every caller is covered by construction.

**Rules.**
- (a) In a cache replaced only by writes, every computation path writes something, even if only an "unusable" marker.
- (b) Stamps that order writes come from the database, never from an app server.
- (c) Invalidate in the write path (the route or library that changes the data), never in the UI that happened to trigger it. Then grep every insert or delete of that table, and report the count (here: 6 sites).
- (d) Prove the races in a rolled-back transaction. Read the result in a SEPARATE statement: a read inside the same `INSERT ... SELECT` sees the snapshot from before the function's write, and showed the old row for a write that had succeeded.

## 214. Pilot security: proof of email, an audited act-as, a cookie that is not a credential, and a user who could make themselves admin (2026-11-29)

**What happened.** The open items from lesson 203 were closed in one PR (`pf/pilot-security`, migration 104).
- **Invite claim.** Signup created the account CONFIRMED with the typed password, so whoever typed an invited address first owned it. Now `/api/auth/signup` takes no password: `generateLink({type:"invite"})` makes an unconfirmed, password-less account and a one-time token that we mail; `/signup/confirm` verifies it on submit, checks the invite (`/complete`), then sets the password. Supabase's behavior was measured on production with throwaway users before building on it (re-issue voids the old token, no replay, confirmed address 422, email change still needs confirmation despite `mailer_autoconfirm`).
- **The review found the hole the fix opened, and the second review found the first patch was client-side.** Making the account exist from the first submit meant revoking an invite no longer revoked anything: a live link, or forgot-password (no allowlist check), could still finish it. Patch one reordered the confirm PAGE (invite check before the password) and skipped unconfirmed accounts in forgot-password; review two pointed out that opening the link already confirms the account, so any client that skips the page, or a revoke landing after the click, still got in. Patch two deleted accounts server-side; review three showed a delete can fail for good (`events.user_id` has no ON DELETE, so an account that made one gallery cannot be deleted), can race `/complete`, and Supabase's own public recovery endpoints never see our checks. Two reviews finding one class of hole meant the design was wrong: what held is a MEMBERSHIP GATE (`app-access.ts`) checked on every request in the proxy and `getAuthUser`: an `invited_at` account needs `app_metadata.pt_joined`, which only `/complete` grants, after stamping a standing invite. Revoke then only deletes the row.
- **Found while writing the audit policy: any account could set its own `user_profiles.is_admin`.** RLS allowed updating your own row, every column, and the API roles hold UPDATE. Proved in a rolled-back `DO` block run as `authenticated` (1 row, `is_admin` true), then closed with a trigger that refuses the change unless a server role runs it. Nothing in the app had ever written the column, which is exactly why nobody looked at who else could.
- **Act-as** now writes an append-only `act_as_audit` row on start and end; a start that cannot be recorded is refused.
- **Gallery password cookie** was the share id; now a signed token bound to the current password hash, with a key derived from the shared secret so it can never pass as an act-as cookie.
- **Sweep:** all 147 API routes; 5 more same-shape findings fixed (existence oracles on 6 handlers, track logging body ids, a site sync fed foreign ids, favorites ignoring the password).

**Rules.**
- (a0) When the same class of hole survives two patches, stop patching paths and gate the RESOURCE: decide access on every request from a fact only the server writes, so no path (ours or the vendor's) can skip it.
- (a) When a fix moves the moment an account or row comes into existence earlier, re-check every path that acts on "it exists" (revoke, recovery, login). The fix for "claimed too early" created "cannot be un-invited". And an ordering inside a browser page is never a security control: put the rule where every path passes (the server), keyed on a fact the server wrote.
- (b) Writing an RLS policy that READS a privilege column is the moment to check who can WRITE that column. List the table's policies and grants (`aclexplode`), not just the routes.
- (c) Prove a database hole without leaving a trace: a `DO` block that `SET LOCAL ROLE authenticated`, sets `request.jwt.claims`, does the write, reads it back and ends with `RAISE EXCEPTION` carrying the result. One statement, always rolled back.
- (d) Two cookies signed with one secret need domain separation on BOTH sides, or one derives its own key; a prefix inside one payload is not enough when the other signs a raw string.
- (e) Supabase rejects `example.com` addresses for email-change probes (validation of the CURRENT address too); use `delivered+<label>@resend.dev`, Resend's test sink, for both ends.


## 215. A corporate web filter blocks our storage host, not our app: "Highlights downloads, All does not" (2026-11-30)
A client (Kym) on a Zscaler-filtered work network could download the Highlights ZIP but not "All". Her block page said "Not allowed to browse FileHost category" for `sps-prism.<account>.r2.cloudflarestorage.com/zips/...`.
- **Why the split:** ZIPs at or under 300 photos / 750 MB stream from `app.pixeltrunk.com` (allowed); bigger ones are built into R2 and handed over as a presigned link on `*.r2.cloudflarestorage.com`, which filters classify as file hosting. Nothing was broken; the large path simply left our domain.
- **Fix:** every SAVE link goes through `getDownloadLink` → an HMAC-signed `files.pixeltrunk.com` link served by a Cloudflare Worker with an R2 binding (`workers/files/`, `src/lib/r2/file-link.ts`, `file-server.ts`). Proved live on a 12.6 GB ZIP: Range bytes equal R2's, tampered 403, expired 410, wrong-secret control 403.
- **Throughput:** measured with curl from the Studio, 45 MB/s through the Worker vs 71 MB/s direct (one 200 MB sample). A Node `fetch` reader loop measured 2 MB/s on the same path, which was the PROBE, not the Worker; measure download speed with curl.
- **Still exposed:** thumbnails and lightbox images are presigned R2 too, so a filtered guest may see broken tiles. Moving them costs a Worker request per tile (free plan 100k/day). Open decision.
- **Rule:** a guest-facing URL on a third-party host is a dependency on every client's firewall policy. Hand guests our own domain; check `*.r2.cloudflarestorage.com`, `*.r2.dev` and any vendor host before shipping a guest-facing link.

## 216. A job that marks its own failure in a catch is silent when it is KILLED (2026-11-30)
Two "Download All" ZIP builds of the Okta Engineering Leadership Summit gallery (1,209 JPEGs, 9.9 GB) sat `building` from 2026-10-26 until 2026-11-30. `buildShareZip` sets `status = 'error'` and reports in its catch, but a process killed by the Inngest route's 800 s limit or by memory never reaches the catch, so there was no error row, no alert, and the guest watched a frozen progress toast for 20 minutes. Vercel and Inngest logs had expired, so the cause of the kill cannot be recovered (a 12.6 GB / 3,001-photo build succeeded in 4.8 min, so it is not size alone).
- **Fix:** `zip-build` `onFailure` → `failZipJob`, plus a daily `markStalledZipJobs` net in `zip-cleanup` (6 h limit, counted from the click). Both only touch pending/building rows, and the builder's "ready" write only lands on a row still pending/building.
- **Review catch:** the first version sent the new alerts fire-and-forget as the last line of `onFailure` and of the sweep step, so a frozen function would drop exactly the alert the fix exists for. An alert at the END of a serverless handler is awaited. `src/lib/zip/job-failure.ts`.
- **Rule:** any long job that records its own failure needs a SECOND recorder outside the process that can die: the queue's `onFailure`, plus a sweep for rows stuck in a live state past a measured ceiling. Check every Inngest function that writes a status column for this shape.
- **Open:** whether the Okta gallery's Download All works today is unmeasured; a real build is the only test, and it logs as a guest download.
- **Side trap, same day:** cleaning up probe files on the Studio, I deleted `scripts/triage/files-link-probe.ts` there, believing `scripts/triage` was not synced (an earlier `ls` had missed it, which was sync LAG). Syncthing carried the delete to the laptop, where the file was committed; `git status` showed ` D` and `git checkout --` restored it byte-identical. Never delete a file inside `~/Projects` on the other Mac as "my temp copy": it is the same file. Put probe scratch outside `~/Projects` (e.g. `~/.probe-tmp`) and delete only there.

## 217. A backpressure gate that reads the OUTPUT buffer cannot see a stalled queue (2026-11-30)
Testing lesson 216's fix, Okta's Download All was rebuilt for real and died again at 850 of 1,209 photos, now loudly (`gallery.zip-job-died` in seconds). Vercel's log said why: `instance was killed because it ran out of available memory`, on both attempts.
- **Cause:** `appendImagesToArchive` paused only while `archive.readableLength` (archiver's OUTPUT buffer) exceeded 64 MB. When the upload falls behind, archiver stops processing its entry queue, so the output buffer stays near empty while every appended photo waits in the queue at full size. Measured locally with the real archiver: 150 x 4 MB photos against a 150 MB/s consumer held 600 MB; 120 x 8 MB at 60 MB/s held 960 MB, i.e. EVERY photo.
- **Fix:** gate on `bytesHeldByArchive` = bytes appended minus `archive.pointer()` (emitted), plus `readableLength`. Same runs: 84 MB and 88 MB, same wall time. Test `append-images.test.ts` fails on the old gate (120 MB vs a 68 MB bound).
- **Why it hid:** galleries of smaller photos (a 12.6 GB / 3,001-photo build, ~4 MB each) finished before the backlog reached the limit. Average photo size, not gallery size, decides who crashes.
- **Rule:** a backpressure check must measure what the producer has handed over and the consumer has not taken, end to end. Reading one buffer in the middle measures the place the stall does not show up. Prove a gate with a deliberately slow consumer and a worst-case number, never by the job finishing.
- **Proved in production after the deploy (4f1844b):** the same real Okta Download All built in 4.7 min, 10,239,191,074 bytes, served from files.pixeltrunk.com; zip64 end record intact, 1,249 entries = 1,209 photos + 40 that sit in two sections (folder per section); no runtime errors. Progress visibly slowed past ~850 photos, which is the gate holding instead of memory filling.
- **Its mirror, caught in self-review:** a gate that waits for the consumer waits FOREVER when the consumer dies. `buildShareZip` now destroys the archive when the R2 upload rejects, and skips `archive.finalize()` on a destroyed archive (it never settles there) to surface the upload's own error. Test: `build-share-zip.test.ts` "a failed upload stops the producer". The streaming routes already destroy the archive on a client cancel.

## 218. A shortfall alert must judge against what was POSSIBLE, not what was asked for (2026-11-30)
`highlights-auto-fill.short` emailed "auto-filled 3 of 15 Highlights" for LOPEZ LAW GROUP: 69 photos of exactly three people (a headshot sitting). One-per-person is a hard rule, so 3 was the right answer, and `ruledOut: {}` said no rule had removed anything. The alert compared picks with the count on the toggle, so every small sitting would fire it, and an alert that fires on correct output trains everyone to ignore it.
- **Fix:** when a set is short, `proposeHighlights` counts `peopleAvailable` (`countPeopleAvailable`: the picker's own `selectMoments` with one-per-person and every ban lifted, galleries up to 400 moments; null above). `isShortSet` judges picks against min(count, peopleAvailable). An empty set always alerts. Live: Lopez 3 picks / 3 available (silent, was loud); Anthropic Dinners SF asked 100, 30 picks / 29 available (silent); Liran Zvibel // WEKA full set, not counted. Warm propose time unchanged (~3-4 s).
- **Why not filename names:** they were the first idea and the probe said 0 keys. `subjectNameKeys` trusts names only in galleries `detectStackable` accepts, which needs 5+ people (`MIN_PEOPLE`), so the galleries that false-alarm are exactly the ones with no name keys. Faces were the only reliable count.
- **The count is greedy, so its ORDER decides it, and an undercount hides real alerts.** The first version walked moments in capture order (selectMoments' timeline coverage): a review showed a shoot that opens with ten pair shots would count 10 people instead of 20. The reviewer's fix (portraits, then pairs, then groups) was itself wrong, which a live re-run caught: Anthropic Dinners SF fell to 26 against the picker's own 30, because a portrait blocks a later group shot of the same people while a group never uses anyone up. Final order: groups, then single portraits, then pairs (29 vs 30). Tests pin both orders and fail on each wrong one. The alert fires only below half the count, which absorbs a pick of greed.
- **A diagnostic must not be able to fail the feature it describes.** The count reads extra faces, so it runs only for the auto-fill (`countPeople`), never the review screens or /fill, and a failure in it becomes null (judge by the count asked for), not a thrown propose.
- **Rule:** before an alert compares output with a target, ask whether the target was reachable. Put the reachable number in the alert's detail so a reader can tell "the rules removed people" from "there were only three".

## 219. An "every row this user owns" list is not a filter, it is a URL; scope by owner in the database (2026-12-08)
Alert: `search` / "Bad Request" / `{"searchType":"auto"}`, five times in 40 s on 2026-12-07 (someone typing in the top search bar). `/api/search` loaded every event the caller owns and passed all 1,479 ids to one PostgREST `.in("event_id", …)`. PostgREST puts that list in the GET URL (~55,000 characters); the gateway answered a bodiless 400, so archive-wide search had failed for every query since the account passed a few hundred events. Measured with `scripts/triage/search-in-repro.ts`: 300 ids work, 500 = "fetch failed", 1,000+ = 400 "Bad Request". This is the THIRD instance of the shape (check-duplicates in August, the dashboard count on 2026-11-03), and GOTCHAS already warned about it.
- **The fix that looked obvious was the slow one.** Chunking the list with `idChunks` (what the dashboard count did) fixed the 400 and returned the same rows (parity checked at 300 ids), but took 11.8 s for "smith": each chunk must gather and sort its own photos before `limit` applies. One SQL statement joined on `events.user_id` walks `idx_images_filename` in order and stops at 50 matches: 0.6 s. So migration 106 adds `search_images_by_filename(target_user_id, query, target_event_id, match_count)`, the same shape as `search_images_by_embedding`. It is plpgsql with one branch per scope, because as a single statement the planner walked the archive-wide index for a one-gallery search too (34,022-photo gallery, no match: 1.1 s vs 0.24 s; two branches: 0.3 s). Service-role only (ACL read back: postgres + service_role).
- **Side fix:** the query is escaped in SQL, so "IMG_4532" matches literally. The PostgREST version had to blank `_` (a filter metacharacter) and so searched "IMG 4532".
- **Sibling, swept:** `enrichEvents` (events/enrich.ts) put every event in one `.in()` for shares and ignored the error; Event Intel's index passes all 1,479 events, so it got a 400 and 0 share slugs. Now chunked through `idChunks` + `fetchPagesInWaves`, which throws: 1,474 of 1,479 galleries get their slug (8.2 s for the whole background build). Swept all 11 `.in("event_id"` sites in src/: 3 already chunked, scout `client-bts`, `job-proof` and the paged `/api/events` lists are bounded by construction.
- **The review found three latent bugs in the fix itself** (none hitting today): (1) making `enrichEvents` throw meant one malformed client-written `settings.cover.imageId` ("abc", Postgres 22P02) would fail its chunk and take every card's cover and share link with it, and 500 `/intel`; ids are now uuid-checked before the query (proved: a fake "abc" among 50 events, no throw, 49 slugs). (2) `type=auto` runs the filename leg before semantic, and a description matches no filename, which is the slow full scan; once that reaches `service_role`'s 15 s timeout the route would 500 without trying semantic, so in auto mode a filename failure is now reported (`leg: "filename"`) and search continues. (3) A share chunk of 100 events was unpaged, so >1,000 active shares (Books mints one per guest) would truncate and could drop an event's `full` share; each chunk is now `readAllRows`. Plus a nit: `localeCompare` sorts "." before "+", misordering same-second ISO timestamps; sort by `Date.parse`. Turning "ignore the error" into "throw" is a behavior change for every caller: check what the error can be caused by (here, client-written input) before making it fatal.
- **The slow part was the scan, and a trigram index fixed it (migration 107, same day).** After the deploy, a description in auto mode ("people laughing") took 8.3 s warm against 2.0 s for the AI search alone: the filename leg read all 1.68 M photos to find nothing. Measured first, on a 10% sample (14.1 + 9.2 MB, so ~230 MB estimated), then built `gin_trgm_ops` indexes on `original_filename` and `parsed_name` with `CREATE INDEX CONCURRENTLY` (39 s each, uploads not blocked): 129 MB + 81 MB. Archive-wide: no match 3.8 s → 0.14 s, "people laughing" filename leg ~6 s → 0.12 s, "mitchell" 1.6 s → 0.15 s, "IMG_" 3.1 s → 0.18 s, same first rows. 1-2 letter queries have no trigram and keep the btree walk (0.1-0.9 s). Two traps: `CREATE INDEX CONCURRENTLY` refuses to run inside a transaction and `scripts/db-sql.ts --file` sends a file as ONE transaction, so 107 is applied one `--query` per statement and recorded in the ledger by hand; and right after a big index build the first read of other data is cold (one 4.2 s "sm" that repeated at 0.6 s), so time twice before calling a regression.
- **Rule:** when the list you are about to pass to `.in()` is "everything this account owns", do not chunk it: push the ownership join into the database (an RPC taking the user id). Chunk only lists that are genuinely ids you chose (a page of results, a selection), and throw on a chunk's error.

## 220. A "gave up" marker written into the column that names good work destroys the good work (2026-12-15)
Photo overlay, review of 613e408. To stop a failing photo re-firing the render job, I wrote `"!<hash>"` into `images.overlay_hash`, the column that names the branded copy a guest is served. A photo that had a perfectly good copy of the previous look and failed on the new one vanished from the gallery; a missing overlay PNG marked every photo and blanked the whole gallery. The rule I had written in serve.ts ("a guest keeps the previous look until the new copy lands") was broken by my own fix.
- **Fix:** a separate column, `overlay_failed_hash` (migration 110). One column, one meaning. Proved live: with the PNG deleted, guests still saw all four photos on their previous look while every row recorded the give-up.
- **Rule:** before encoding a new state into an existing column, list every reader of that column and what each one does with the new value. If any reader would lose information it relied on (here: "which copy exists"), the state needs its own column.
- **Side trap, same day:** sharp's `linear([1,1,1,k])` (opacity on the alpha channel) throws "Band expansion using linear is unsupported" on a grayscale PNG with alpha (2 channels), and `toColourspace("srgb")` in the SAME pipeline does not help, because sharp applies linear first. Normalize the PNG to 4-channel sRGB once, in its own `toBuffer()`, when it is loaded (`loadOverlayPng`).

## 221. Count "done" with the same filter the job uses, never by subtraction (2026-12-15)
The Design panel's overlay progress said done when `current + failed >= total`, with `failed = failed_hash = H AND overlay_hash != H`. In SQL, `!=` against NULL is never true, so a photo with NO copy that failed was in neither count: the panel would poll every 4 s forever, and every poll asked the job for a render that found nothing to do.
- **Fix:** `overlayProgress` returns `owed`, a head count through `owed()`, the exact filter the render job picks work with. The panel is settled when `owed === 0`. Proved on the test gallery by nulling one row's copy: failed stayed 4 of 4, owed 0.
- **Rule:** any "is it finished" check outside a job must ask the job's own question (same function, same filter), not rebuild the answer from other counts. And every `neq` on a nullable column needs its `is.null` twin (`or(x.is.null,x.neq.v)`), or NULL rows silently drop out.

## 222. A change made for a NEW mode must leave the old modes byte-identical, and a test must say so (2026-12-16)
Adding the overlay's Split placement, two changes meant only for Split reached every mode. (1) The look hash gained `pieces: null` for non-split looks; `JSON.stringify` writes the null, so every frame/band/logo look already live would have hashed differently on deploy and re-rendered every photo. (2) A 40 MP decode cap added for the Split pieces request applied to all modes, so a camera-size frame design (45 to 60 MP, small on disk because mostly transparent) that worked on main would have failed on every photo. Both were caught by fresh reviewers before the push.
- **Fix:** the hash field is `undefined` (dropped by stringify) outside Split, and a test pins one band look's hash to the value origin/main computed; the cap applies only when pieces are requested, with a test that a 108 MP frame still loads. Both tests were mutation-checked (put the bug back, watch it fail).
- **Rule:** when a feature adds a mode beside existing ones, every new field, limit and code path is scoped to that mode, and at least one test pins an OLD mode's output (hash, size, bytes) to what main produces. A test of the new mode alone cannot see a regression in the others.

## 223. "Sent" was Resend accepting the call; and a secret written with `python3 -c` is in argv (2026-12-11)
- **What happened:** building the sharing history (TECHNICAL 9e), the existing `email_sends.status` turned out to mean only "Resend accepted it". On the shared Resend account, 2 of the last 100 emails had bounced and 1 was suppressed, every one a typo of a real address. A history built on that column would have shown them as sent.
- **Rule:** before showing any "sent" or "done" state to a user, name what event actually produced it. Measure how often the real outcome differs (here: Resend's own list) before choosing the design.
- **Second lesson, same day:** I wrote the new webhook signing secret to a file with `python3 -c "...'whsec_...'..."`. The secret was then in a process's argv on the EDR-monitored laptop, which breaks `secrets-handling.md` ("any literal typed into a Bash command is argv"). I rotated it at once (Resend keeps the old secret valid for 24 h), wrote the new one with the Write tool, and gave it to `vercel env add` on stdin.
- **Rule:** a secret goes into a file through the Write tool, or through a tool that reads it from its own output, and never through any command text, `-c` one-liners included.
- **Also met:** a client component importing a module that imports `node:crypto` breaks the bundle. Keep browser-safe logic (`deliveries.ts`) apart from server-only code (`resend-signature.ts`). Next with webpack reports this; it was found through `/dev/sent-history`, not by tsc or the tests.

## 224. Two searches for one question drift apart; the second one built is the moment to fix the first (2026-12-17)
- **What happened:** Mason searched the archive for "AP Conference" and got nothing while "AP Annual Conference 2026" was there. The archive box matched the typed text as one unbroken phrase. A week earlier, TDP Books got its own gallery-name search with the right rule (every word, any order, prefixes), and nobody looked at the archive box beside it.
- **Rule:** when building a second way to answer a question the app already answers (find a gallery by name, find a person, pick a cover), find the first one in the same change and either share the rule or write down why they differ. The sibling sweep applies to new features, not only to fixes.
- **Also met:** Postgres's word marks `\m`/`\M` count `_` as part of a word, so "2026" missed "PostmanSKO_2026" while JavaScript's tokenizer split it. A rule written twice (JavaScript and SQL) needs a parity check over REAL data with a control that fails: `scripts/triage/archive-search-parity.ts` found the underscore and the accent gaps that no hand-written test case had.

## 225. A filter in an ANN query is applied AFTER the index picks its candidates; it worked only while the archive was small (2026-12-22)
Picture search inside a gallery (guest page, owner preview, dashboard with an event) returned nothing for ordinary queries: "people with hats" found 0 of 620 photos on Adobe Joyfest 2025 and 0 of 12,659 on Stripe Sessions 2026. No error, no alert, a polite empty state. Migration 050 named this exact trap, wrote the event filter inside the shortlist subquery, and believed that avoided it.
- **Why it did not:** HNSW walks its graph for `ef_search` (800) nearest candidates over the WHOLE index, and Postgres filters what comes out. SQL position does not change that. At 30,098 photos a gallery's own photos were usually among the 800; at 1.68M almost never.
- **Why nobody saw it:** the A/B harness queried with a photo's own vector, which always finds itself, and distinctive queries still worked ("ski lift chair" gave 100 in the ski gallery).
- **Fix:** migration 112. A call that names an event skips the index and scores that event's photos exactly. Archive-wide search is unchanged (same 100 ids, ~31 ms).
- **Rule:** a filtered nearest-neighbour search is exact over the filtered set, or it is measured for recall against an exact scan at the CURRENT table size, with ordinary queries. `scripts/triage/gallery-search-parity.ts` does that: 9 of 9 failed before the migration.
- **Sibling, measured:** `search_faces_by_embedding` (selfies) has the same shape and kept 550 of 564 true matches over 24 galleries. Left alone; re-measure as the archive grows.
- **Migration trap:** `create function ... set hnsw.ef_search` fails with "permission denied to set parameter" in a session that has not loaded the vector library yet. Run any vector expression first.
- **Found by the review, still open** (all older than this change): (1) a failed or timed-out guest search shows "No photos match" and is not retried (`GalleryExperience.tsx`, the search effect's catch; same in the editor), and a search already in flight is never cancelled, which matters now that a 34,000-photo gallery can take ~10 s the first time; (2) a selection share still ranks the whole event's top 100 before narrowing to its own photos, so a small selection from a big gallery can come up empty; (3) archive-wide search filters by owner after the shortlist too, so an account with a small archive beside a 1.68M one can get too few results.

## 226. A new page guests can open inherits every rule the old guest pages have; list them before writing it (2026-12-22)
Picks links (TECHNICAL 9f) were built as their own small reader so no gallery code would change. That also meant none of the gallery's protections came along by themselves. The first version checked passwords and cover uploads, and missed two: the photo overlay (a guest must get the branded copy or nothing) and the per-photo download PIN (nothing over 800 px). I had even written "clean photos, on purpose" into the docs, a decision nobody made. A fresh reviewer found both against CLAUDE.md.
- **Rule:** before writing a second guest surface, open the gallery payload route and list each thing it withholds or swaps, then apply the shared helper for each (`overlayServeFor`, `guestPhotoKeys`) or get the exception decided by a person. A doc line that excuses skipping a rule is not a decision.
- **A public route that draws pictures answers only its exact addresses.** The CDN keys on the whole query string, so an ignored extra parameter (`?s=xl&x=1`) is a free way past the cache to an 80 MB download and a redraw. Match the query exactly, and rate limit the expensive size.
- **Saving a list you could only partly show deletes the rest.** Editing a link loaded the photos still shareable and saved them back, so fixing a typo would have dropped the hidden ones for good. Send a list only when the person changed it, and say how many are not showing.
- **`autoFocus` loses to `showModal()`**, which focuses the first control (Close). Focus the field after opening.
- **Testing owner screens without touching production:** a small local stand-in for the Supabase address passed real reads through, kept the new table in memory, and refused every other write.

## 227. A search tested only with my own full sentences is untested; try the two words the owner would type (2026-12-22)
- **What happened:** the picks search went live after tests like "overhead view of people lying down". Mason typed "overhead snow" and "overhead booth snow" and could not find a booth he remembered. The picture model answers described scenes and mishandles keyword lists.
- **Tried and rejected:** rewording the query ("a photo of ...", the SigLIP template, "a photo booth picture of people, ..."). Over eight searches each version fixed some and broke others.
- **Rule:** test search with short keyword queries whose right gallery is known beforehand, and print the rank of that gallery. A full page of results with a low top score is a miss that looks like an answer.
- **Fix:** the written gallery notes are searched beside the pictures (migration 114, `docs/TECHNICAL.md` 9g).
- **Same day, the follow-up:** filename matches hid gallery matches ("overhead booth" is in one job's filenames). The first version waited 4 s for the text model and then dropped the galleries without a word, which was the original complaint again. **Rule:** when a slow part misses its deadline, the screen says so or keeps loading it; a time limit that quietly removes results is a bug.
- **Choosing photos inside the gallery:** the plausible idea (compare photos with the gallery's whole note) scored WORSE than the typed words, 44% against 73%; only the phrases holding the typed words helped (89%). **Rule:** galleries whose sections are named for a set ("Overhead Booth") are a ready answer key; score a search change on them before building it, and look at the pictures behind every case that got worse.
