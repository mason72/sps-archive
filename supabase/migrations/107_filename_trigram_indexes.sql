-- Trigram indexes for filename search (2026-12-08, lesson 219).
--
-- search_images_by_filename (migration 106) matches `ilike '%word%'` on
-- original_filename and parsed_name. A btree cannot serve a pattern that
-- starts with %, so a word matching few or no photos read all 1.68 M rows:
-- ~4 s for no match, and auto search waited ~6 s on it before every AI
-- search of a description ("people laughing": 8.3 s warm vs 2.0 s for the AI
-- search alone). A trigram index (pg_trgm: the three-letter fragments of each
-- name) finds those rows without the scan. Queries of 1-2 letters have no
-- trigram and keep the old plan, which is fast for them anyway.
--
-- Size, measured 2026-12-08 on a 10% sample (169,228 rows): 14.1 MB +
-- 9.2 MB, so about 230 MB for the full table (an estimate scaled from the
-- sample). Vector indexes were then 1,544 MB of 3,072 MB cacheable memory.
--
-- APPLY BY HAND, one statement per call: CREATE INDEX CONCURRENTLY builds
-- without blocking writes (uploads keep landing) and cannot run inside a
-- transaction, and scripts/db-sql.ts --file sends the whole file as one.
-- Undo: drop index concurrently idx_images_filename_trgm;
--       drop index concurrently idx_images_parsed_name_trgm;
create extension if not exists pg_trgm with schema extensions;

create index concurrently if not exists idx_images_filename_trgm
  on public.images using gin (original_filename extensions.gin_trgm_ops);

create index concurrently if not exists idx_images_parsed_name_trgm
  on public.images using gin (parsed_name extensions.gin_trgm_ops);
