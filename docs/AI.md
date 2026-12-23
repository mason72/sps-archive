# The AI System (v2, shipped 2026-08-09/10)

Everything AI in Pixeltrunk, end to end. The v1 pipeline never deployed and was
deleted; this is a from-scratch rebuild. History/verification detail:
`tasks/todo.md` ("AI revival" sections); field lessons: `tasks/lessons.md` 43+.

## The one invariant that matters

**AI never writes anything the upload or display path reads.** Not
`processing_status`, not `thumbnail_generated`, nothing. AI owns:
`siglip_embedding`, `embedding_model`, `ai_indexed_at`, `aesthetic_score`,
`sharpness_score`, `faces` rows, `persons` rows, `focal_x/y` (fill-nulls-only).
If every AI job dies, galleries are byte-for-byte unaffected. Kill switch:
`AI_INDEXING_ENABLED` (Vercel env; off = pre-AI behavior).

Second invariant: **AI suggests, humans apply.** Sections, names, merges,
splits, mislabel fixes — everything routes through a preview/card the
photographer clicks. Nothing reorganizes anything autonomously (the v1
pipeline's fatal sin).

**One measured exception (Mason, 2026-10-04): the identity engine applies
its own sure matches.** Decided on the engine's own ledger: 869 confirmed
against 7 rejected, every rejection between 0.55 and 0.58, nothing above
0.58 ever rejected. A match on an UNNAMED cluster at or above
`AUTO_CONFIDENCE` (0.70) whose runner-up of a different identity trails by
`AUTO_MARGIN` (0.10) is confirmed by the scan itself through the same
`decideOne()` a click uses (`src/lib/people/identity-decide.ts`), stamped
`decided_by = 'auto'`, and shown on /people as "Auto-matched · Review"
(`AutoMatched.tsx`, `/api/people/identity-suggestions/auto`) until a person
clicks "Looks right" or "Undo". The margin exists because re-matching every
confirmed cluster found 19 of 636 above 0.70 with a SECOND identity also
above 0.70 (one human under two filename names) — an alias decision, held
for a person. Named clusters are never auto-decided, and the floor card
queue below the line is unchanged. Undo is a reject plus un-teach (guest:
name cleared if still the engine's, references refreshed; crew: link and the
snapshot face removed). Calibration: `scripts/triage/auto-confirm-margin.ts`
(read-only); re-run it before moving either constant.

## Compute: Modal app `sps-archive-ai` (modal/ai_pipeline.py)

- `index_images` (GPU, T4): batches ≤100 presigned thumb-lg URLs → SigLIP-2
  so400m image embeddings (1152-dim), ArcFace buffalo_l face boxes + 512-dim
  embeddings, aesthetic-predictor-v2.5 + Laplacian sharpness. Weights baked at
  image build; `pipeline_key` auth (shares VIDEO_PIPELINE_KEY); pure compute —
  no storage/DB credentials, persistence happens in Next.js.
- `embed_text` (CPU, 6GB — Gemma vocab is 1.2GB): search/scene queries never
  wait on a GPU. ~1s warm, ~15-20s cold (UI shows a "warming up" hint).
  Two cores and shared containers since 2026-12-22: on Modal's default eighth of
  a core one phrase took ~1.6 s, and two queries together started a second, cold
  container (~16 s). Billed only while a container is up (5 idle minutes).
- `embed_selfie` (GPU class method): guest selfie → embedding IN MEMORY, never
  stored anywhere. Also the crew-face tag path. **Cold start is the whole
  latency**: measured 23–44s cold vs 0.6–1.4s warm (`usage_events`, kind
  `ai_embed_selfie`). The class now idles **600s** before reclaim (was 120s;
  ~8¢ of idle T4 per burst at most), and `POST /api/crew/faces/warm` wakes it —
  the import review fires that on open so the load overlaps the scrolling.
  Guests get the same: opening "Find my photos" POSTs
  `/api/gallery/[slug]/selfie-search/warm` (preview twin under
  `/api/gallery/preview/[eventId]/…`), skipped when any `ai_embed_selfie` row
  is under 8 minutes old, rate-limited 5 per 15 min per IP and gallery
  (2026-10-28; cold measured 24 s on production). Warm pings carry
  `metadata.warm` = crew / guest / preview, so from that date a real search
  or tag is a row WITHOUT it (older warm pings carry no marker). Containers take one input at a time, so a search that lands mid-cold-start
  waits for that container (or Modal starts a second one): the warm-up shortens
  the wait, it cannot remove it for a guest who shoots within seconds.
- Deploy: `~/.venvs/modal-cli/bin/modal deploy modal/ai_pipeline.py`.
- Gotcha: fixed-res SigLIP-2 checkpoints are `model_type: siglip` — use
  `AutoImageProcessor`/`AutoTokenizer`/`SiglipTextModel`, never `AutoProcessor`
  (hardcodes a sentencepiece tokenizer that crashes). Lesson 43.

## Indexing lane (settlement-triggered, never in an upload path)

`/api/upload/complete` fire-and-forgets `ai/index.requested` → Inngest
`ai-index` (2m/event debounce + zero-pending-uploads check + kill switch) →
`src/lib/ai-index/index-event.ts` batches → Modal → writes AI columns + faces
(replace-per-image, idempotent; focal_x/y untouched). Completion fires
`faces/cluster.requested`.

**The lane works a PLAN (2026-10-04, lesson 175).** `events_needing_ai_index`
(migrations 090/091) returns waiting galleries in priority order: **live
galleries before Pixieset-migrated ones** (`settings.pixiesetCollectionId`),
then newest shoot first. `src/lib/ai-index/plan.ts` takes the first of them
holding ~8,000 photos (at least 2 galleries; `sweep-plan.ts`), which is about
what the lane does between sweeps (two galleries at a time since 2026-10-04,
was one from 09-25; the plan is ~8,000 photos). Three readers, one
definition: the `ai-index-sweep` cron wakes the plan **every 30 minutes**
(:07/:37 UTC); **every `ai-index` run checks at its start that its gallery is
in the plan and otherwise returns `skipped: "not-next"`**; and a run that
finishes a gallery wakes the plan again so the lane does not idle. Both wakes
skip a gallery indexed in the last 30 minutes (`loadAiWakeList`): it already
has a live chain of runs, and a second chain would give it a double share.
**Known limits:** new photos added to a MIGRATED gallery wait behind every live
gallery; and a gallery whose runs throw at the database level keeps its place
at the front (two of them holding 4,000+ photos each would block the lane until
the capacity check's `ai-stalled` reports it). A run whose
plan read fails indexes anyway. Before this a run indexed whatever woke it and
re-queued itself until done, so the rotation was every gallery ever woken (a
client gallery sat 238th behind the archive backlog). Do not drive one gallery
from `scripts/backfill-ai-index.ts` while the lane is working it: both pick the
same batch. The sweep was a nightly step until
2026-09-14 (lesson 147), and for Pixieset migrations it is the ONLY trigger:
the ingest runs on the mini, which has no Inngest event key, so its own send
fails silently. A migrated gallery therefore waits up to ~30 minutes for
faces and search, not up to a day. Backfill/ops: `scripts/backfill-ai-index.ts`
(~1 img/s, T4 ≈ $0.60/hr; the 19.6k archive cost ~$5).

**Face rows insert 50 at a time (`FACE_INSERT_CHUNK`, `face-insert.ts`), and a
statement timeout halves the chunk and re-sends the same rows** (2026-10-04,
lesson 175), so a slow database costs time instead of the Modal pass already
paid for. If chunks are shrinking, the database is short of memory: run
`npx tsx scripts/capacity-check.ts`. **The 50 is measured, not chosen.** `faces` carries an HNSW index on the binary-quantized
embedding, so every inserted row is woven into that graph at a per-row cost that
climbs as the graph grows — a fixed batch size is therefore on a clock even
though no code changes. Writing a whole 100-image batch as one statement lost to
PostgREST's 8s `statement_timeout` four times (57014: 2026-08-12 at 02:30 and
04:10 UTC, 08-29 and 08-30 at 09:47).

**The failure is an EXCURSION, not a volume problem — do not re-derive it as a
density story.** The four failing events run 1.0, 1.0, 2.0 and 3.2 faces per
image (DAIS 26, Island HQ Headshot Day, Power Rangers, Ivana's Bridal Shower):
headshot days, not group shots. Their failing statements were ~100-320 rows,
which warm costs ~0.2-0.7s against an 8s ceiling — so something >10x slow did
it, not the row count. Measured on the live index, warm cost is flatly linear at
~2.1ms/row (50 rows 107ms, 150 rows 360ms), but one cold first-write ran 8,606ms
for 150 rows. Chunking works because the timeout is PER STATEMENT: less work per
statement moves the same excursion under the ceiling. The archive DOES reach 9.7
faces/image on some galleries (one frame holds 129) and those batches really are
~1,000 rows — but none of them is what failed.

Ordering makes a mid-chunk failure safe: `ai_indexed_at` is written LAST, so a
throw leaves the batch unindexed and the retry's `faces delete` wipes what
landed. **Never chunk a write here that is not ordered that way** — it turns one
atomic statement into a partial commit.

`recordUsage` fires BEFORE the faces write, so a failure anywhere after Modal
bills a GPU pass that is then thrown away and redone. That is correct (the GPU
time was genuinely spent) but it means a write that reliably fails costs real
money on every retry and every nightly sweep, not just once.

**A per-image Modal failure is recorded, retried with a cool-down, then left
alone** (migration 082, `src/lib/ai-index/failures.ts`, lesson 151). Before it,
an image Modal put in `errors` never got `ai_indexed_at` and nothing else noted
the failure: its event was nudged every 30 minutes and the same first 100 ids
went back to paid Modal each pass, a batch of 100 failures hid every image
behind it, and the FIFO queue could starve newer galleries. Now
`record_ai_index_failures` increments `images.ai_index_attempts` and stamps
`ai_index_failed_at` / `ai_index_error` (AI-owned columns; ids Modal returned in
NEITHER map count too), written right after metering and before faces so a later
throw cannot re-bill them. An image is eligible when it has never failed, or has
fewer than `AI_INDEX_MAX_ATTEMPTS` (3) and its last failure is over
`AI_INDEX_RETRY_AFTER_MINUTES` (60) old. The batch select, its `remaining` count,
the backfill script and `events_needing_ai_index` all apply that rule, with the
constants passed in from TS. Fewest attempts sort first, so retries go to the
back. A success resets all three columns. Reaching the cap reports
`ai-index.gave-up` to `system_errors`. `ai-index` runs at most ONE per event
(second concurrency key), or two overlapping runs would count one blip twice.
Messages pass `redactUrlQueries()` first: httpx errors print the presigned
thumbnail URL, signature included. **Why retries and not give-up-on-first:**
all 34 per-image failures in the 30 days before (6 of 2,027 batches) indexed on
a later pass. They were fetch blips, not bad files. To retry an image after a
fix: `update images set ai_index_attempts = 0 where …`. **A given-up photo is
SETTLED, not indexed** (migration 083): `event_readiness` returns `gave_up`
beside `indexed`, and `isAiReady()` (`src/lib/events/status.ts`) is the one
"finished" rule, `indexed + gaveUp >= total`, shared by the archive badge, the
processing banner's `complete` and the event page's AI-dependent controls. The
UI names the count ("N not processed") rather than hiding it, and the banner's
ETA and self-heal exclude it. Before 083 each of the three said `indexed >=
total`, so one unreadable photo would have kept Smart section disabled forever.
Badge states: `/dev/status`.

## Search

- RPCs (`search_images_by_embedding`, `search_faces_by_embedding`,
  `score_images_by_embedding`) all REQUIRE `target_user_id` — ownership can't
  be forgotten (the getAuthUser IDOR class) — and gate on
  `thumbnail_generated`, never legacy `processing_status`.
- `search_images_by_embedding` has two modes (migration 112): with an event id
  it scores every photo in that event (exact; ~0.1 s warm at 12,659 photos,
  up to ~10 s the first time a 34,000-photo gallery is read from disk);
  without one it uses the archive-wide fingerprint shortlist.
- Thresholds are ADAPTIVE, not constants (`src/lib/ai-index/search-filter.ts`):
  keep matches within 60% of the top score, floor 0.04. SigLIP cosines are
  small (real matches 0.05-0.16) and overlap nonsense ranges; fixed constants
  hide real results. Lesson: calibrate on the biggest corpus you have.
- Surfaces: `/search` (archive-wide, auto mode: filename hits win, else
  semantic), editor in-event box (same fallback, event-scoped), guest gallery
  search (`/api/gallery/[slug]/search`, ids-only responses resolved against
  the share's visible payload — layered leak-proofing; per-event `guestSearch`
  toggle default ON), guest selfie search (`selfie-search`, default **ON**
  since 2026-08-10 — the selfie is embedded in memory and never stored, so
  there is nothing retained to be cautious about; face hits vote for a PERSON,
  winner's complete set returns — sunglasses-proof recall).
  Read the flag ONLY via `selfieSearchEnabled()` (`src/types/event-settings.ts`):
  absent means on, and only an explicit `false` opts out. A `=== true` read
  would have left every pre-existing event dark forever, since events store
  `{}` and the defaults live entirely at read time. Whether the BUTTON shows
  is one step wider: `selfieSearchAvailable()` (`src/lib/faces/selfie-availability.ts`)
  = that flag AND the gallery has at least one face (2–4 ms, fails open). Both
  gallery payloads, the guest selfie route and both warm routes read it, so a
  product shoot with no people never shows a button that can only find
  nothing. The owner preview payload did not set `selfieSearch` at all until
  2026-10-28, so the button had never appeared in a preview.

### Names first, then the AI — on BOTH sides (2026-08-21)

Every search surface that has filenames matches them first and only then
asks the model. The guest search box always did (filename/parsed-name
contains, AI fallback when that finds nothing); the Smart section modal was
AI-only, so "group" returned 14 there and 36 for a guest, and Justin asked
whether the two were the same engine. They are — `type=semantic` on
`/api/search` — the inputs differed. The modal now unions `type=filename`
(leading, tagged "name") with `type=semantic`, and the header counts each.

Why the AI alone found 14 of 36: `filterSemanticMatches` keeps matches within
60% of the TOP score (a fixed threshold was measured wrong both ways on
2026-08-10). "group" is a weak query for SigLIP — top 0.115 vs 0.16 for
"several people posing together" — and to the model "group" means a crowd:
the 20-person frame leads, four-person rows sit mid-pack, two people together
barely register, so the 60% cut at 0.069 dropped every two-person frame.
Describe the scene ("people posing together"), not the category noun. The
modal's example chips say so.

### Names forgive a typo before the AI is asked (2026-10-26)

A client searched Money 2020 USA for "Stacey Chen" and got "No photos
match". Her 10 photos were stored as "stacy chen", the spelling the guest
typed at the booth check-in. "stac" matched (it is inside both spellings);
"stace" did not, so the box fell through to the AI search, which reads what a
photo shows and cannot read a name. Booth-typed names are routinely off
("AINSLEY JOHSNTON" sat in the same gallery), and clients search from a
correctly spelled attendee list, so this is the normal case, not an edge.

`searchByName` (`src/lib/gallery/name-search.ts`) is now the one matcher for
the guest gallery box and the editor box:
- **Exact first**: the whole query inside the folded name or inside the
  folded filename (the old rule, field by field, kept whole), or every query
  word a NAME FORM, in any order ("chen stacy"): it starts a word, or, with
  punctuation dropped, EQUALS neighbouring words of one field joined
  ("obrien" → O'Brien, "maryann" → Mary-Ann); the query with spaces dropped
  counts too ("de la cruz" → Delacruz). Four review rounds measured why each
  limit is there: as loose substrings "old man" found Harold Bowman; joins
  that merely started a word gave "bench" → Ben Chen and "dog" → Do Gia Bao;
  joining across fields gave "gray" → Lang + Raymond; dropping separators in
  digits gave "1020" → every photo of a 10-20 shoot. A false exact hit is the
  worst failure here, because it hides the AI search with no link through.
  A digit word in a phrase must be 3+ digits (a frame number), since every
  SPS filename carries 26, 10 and 20. Full-width letters fold to normal ones.
- **Fuzzy only when exact finds nothing**: every query word close to a word of
  the PERSON's name, or to two or three neighbouring words joined ("delacruz")
  (`personNameFromParts`, never the raw filename, so frame numbers cannot
  match). One edit at 5–8 letters, two at 9+, a swapped pair is one edit; a
  3–4 letter word gets one edit only inside a phrase of two or more words
  ("stacy chan", "jon smith"), since every word must land on the same person.
  The first letter must match (C and K count as one). The word still being
  typed, at 6+ letters, is also compared to the start of longer name words.
  Only Latin-script words take edits (NFD splits Hangul into jamo, so a
  letter count is wrong there). Only the closest tier is kept.
- **The limits are measured.** On a 3,000-photo, 1,000-person test gallery the
  first cut (fuzzy from 4 letters, any first letter, start-of-word compare on
  every word) turned 34 of 141 common visual searches into strangers' names
  ("blue" → Bauer, "band" → 60 photos). The final rules leave 3 there and 13
  of 232 on a second gallery: lone 5–8 letter words one letter from a surname
  ("apron" / Aaron, "coffee" / Coffey). Closing those would also stop "stacy"
  finding a stored "stacey", so the "Search the photos instead" link carries
  them. NEW exact matches on visual words must stay at 0; the script counts
  both. Re-measure before loosening anything:
  `npx tsx scripts/triage/name-search-false-positives.ts` (offline, same
  gallery every run).
- **On screen** (`DidYouMean`): the fuzzy photos show at once under "No exact
  match for 'stacey'. Did you mean Stacy Chen?". A name click searches it
  exactly. "Search the photos instead" runs the AI for that query, because a
  description can land one letter from a name ("blue" / "Blum"). If the AI
  then finds nothing, the empty state still offers the names.
- The AI search no longer fires while any name match is showing, so typing a
  name never flashes the elephant loader.

Not changed: `/api/search?type=filename` (archive-wide `/search`, the Smart
section modal) is still SQL `ilike`, and the /people board filter is still a
folded substring. Both are owner-only; a typo there needs `pg_trgm` or the same
matcher over the index, not this client-side one. The editor's People view
name filter now folds accents ("jose" finds José).

### "Group" is a face count, not a concept (2026-08-21)

Mason: "can we cheat the index and let it recognize a group as any image with
2+ faces?" Yes — the detector already counted. `count_faces_by_image(event)`
(migration 071) returns faces per frame; `src/lib/ai-index/face-count-query.ts`
holds the vocabulary (`group`/`together`/`team` = 2+, `two people`/`pair`/
`couple` = exactly 2, `crowd`/`everyone`/`whole team` = 5+). Both search routes
apply it: the guest route answers structural words from counts and never
embeds them; `/api/search?type=faces` serves the Smart section modal, which
unions name → faces → AI and tags each. Measured on Appfolio: 2+ faces = 42
frames = all 36 group files + 5 Kaitlin-with-dog (the detector's dog face) + 1.
No quality floor on purpose: small faces in a 20-person frame score low too,
and losing the crowd is worse than one dog the modal lets you click away.

## Faces suite (src/lib/faces/)

- `clustering-core.ts` (pure) + `cluster-event.ts` (DB): incremental,
  name-preserving clustering; never merges existing persons (splits are
  durable by construction); consensus auto-naming from filenames (≥80%
  dominance, ≥2 files, person-like — junk filenames stay blank);
  representative face prefers SOLO-portrait faces (group-photo reps can show
  the wrong person). Inngest `face-cluster` after indexing; ops:
  `scripts/cluster-all-events.ts`.
  **A human clearing a name is durable** (migration 063): the cleared name
  lands in `persons.rejected_names` and `nameIsRejected()` blocks the
  consensus namer from re-applying it (letters-only compare, so spelling
  variants stay rejected). Without this, a cleared name was a null and nulls
  get refilled — the human's "this filename is wrong" undid itself every
  clustering run (seen live: a stranger's photos exported under "Jenna
  Wombles"'s filename). Typing a name un-rejects it; rejection gates only the
  automatic path. Proof harness: `scripts/triage/verify-rejected-name.ts`.
- `suggestions.ts` (pure) + `people-data.ts` (assembly) + people routes: the
  identity-correction engine. Card types: mislabel (SOLO portraits only —
  group photos would ping-pong renames; grouped per person+label),
  refine-name (fuller filename form; names get truncated, not invented),
  merge (same-name clusters; per-side rename in the review modal for the
  "two people share a misfiled name" case), split (two strong non-family
  filename camps — also exactly the consensus-blocked unnamed population).
  `sameNameFamily`: word-boundary prefix = agreement, never conflict.
  Dismissals persist in `events.settings.people.dismissedSuggestions`.
- **`match_person_cluster` shortlists on a fingerprint, then ranks exactly**
  (migration 099, 2026-11-05). It was the database's most expensive query:
  every call compared one cluster's average face against all 83k reference
  faces at full precision, 618 ms each, 19.2 h of CPU in 38 days. Each
  reference row now carries `centroid_bits`, a 1-bit-per-dimension copy that
  Postgres computes itself (a stored generated column, so writers never set
  it); the function takes the nearest `greatest(p_limit × 50, 200)` by
  Hamming distance (how many bits differ) with an EXACT scan, then re-ranks
  those on the real vectors. ~45 ms. Equivalence, not similarity, is the bar:
  every hit at ≥ 0.45 (below the 0.55 suggestion floor and the 0.70/0.10
  auto-confirm rule, so the only hits that can change a decision) matched an
  exact search in 303 of 303 clusters (prototype) and 304 of 304 (live), and
  the deepest fingerprint rank any decisive hit reached was 6 of 200. The
  margin shrinks if one identity gains hundreds of near-identical references,
  so re-run the parity check as the reference set grows. ⚠️ **Do not put an HNSW index on the
  fingerprints** (050's pattern): tried first, it missed a 0.84 match that
  ranked #1 by exact Hamming distance. Nearly every reference sits at the
  same distance from any query, so the graph cannot steer to the few that are
  close. The exact scan is linear (~24 ms per 83k references). Re-check with
  `npx tsx scripts/triage/match-cluster-parity.ts` (read-only) after any
  change to the function or the reference set's shape.
- `split.ts`: filename-seeded proposals, 2-means face fallback with a
  minority guard (≥ max(2, 10%) — a 34-vs-1 "split" is an outlier, not a
  person). Splits move FACES, not photos (shared frames belong to both).
- UI: PeopleView (circle crops, A-Z + Unnamed groups, badge on the toolbar
  Users button, search filters by matching-photo membership) + modals
  (compare/person/split/merge — all with Filenames toggles; filenames are the
  identity evidence).

## Sections

- "By scene" mode in SortSectionsModal: taxonomies live in CODE
  (`scene-taxonomies.ts` — editing costs nothing, nothing persisted at
  ingest), scored at suggest time via `score_images_by_embedding` (exact scan,
  paged past PostgREST's 1000-row cap), assigned with per-label event-mean
  DEBIASING (raw argmax let "Portraits" swallow 96% of a wedding),
  multi-membership by margin, "Everything Else" catch-all guarantees full
  coverage (required: apply consumes the Unsorted intake). Applies through
  the unchanged auto-sections contract (is_auto wipe, additive, manual
  sections untouchable).
- Smart section (additive): describe → event-scoped semantic search → curate
  → Copy (adds membership) or Move (also strips others) — memberships are
  references, never file copies. `is_auto: false`, so rebuilds never eat it.

## Focal points

`computeAutoFocal` (src/lib/site/focal.ts): one confident face → eye-level
anchor; SEVERAL → union-box center x, mean eye level y (groups, since
2026-08-10); zero → null. `ensureAutoFocal` uses stored faces rows wherever
they exist (indexed images = pure arithmetic, zero Modal); the CPU detector
(`modal/face_pipeline.py`) survives only for the minutes-old upload window.
Fill-nulls-only, always.

## Env vars

`MODAL_AI_INDEX_URL`, `MODAL_AI_EMBED_TEXT_URL`, `MODAL_AI_SELFIE_URL`,
`AI_INDEXING_ENABLED`, `VIDEO_PIPELINE_KEY` (shared pipeline auth). Set in
Vercel prod + `.env.local`. Env changes apply on next deploy only.

## Verification scripts (all read-only or self-restoring unless noted)

`verify-ai-pipeline.ts` (Modal contract + retrieval), `verify-semantic-search.ts`
(query → RPC, threshold calibration), `verify-face-clustering.ts` (purity vs
filename ground truth; --reset is destructive), `verify-people-suggestions.ts`,
`verify-split-proposal.ts`, `verify-scene-plan.ts`, `verify-selfie-search.ts`,
`verify-smart-section.ts`, backfills: `backfill-ai-index.ts`,
`cluster-all-events.ts`, `backfill-group-focals.ts`.
