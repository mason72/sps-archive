-- Search INSIDE one gallery scores every photo in it (2026-12-22).
--
-- WHAT WAS WRONG. Guests, the owner's preview and an in-event dashboard search
-- mostly got nothing. Measured live: "people with hats" returned 0 photos in a
-- gallery of 620 and 0 in one of 12,659. Migration 050 wrote the event filter
-- inside the shortlist query and took that to mean the shortlist was cut from
-- that event's photos. It is not. An HNSW index walk picks its candidates first
-- (ef_search, 800 of them, across the WHOLE archive) and Postgres applies the
-- filters to those candidates afterwards. At 30,098 photos the event's own
-- photos were usually among the 800. At 1.68 million they almost never are.
--
-- WHAT CHANGES. Only calls that name an event. They skip the index and compare
-- the query with every photo in that event, which is exact by construction and
-- cannot get worse as the archive grows. Cost is the size of the GALLERY.
-- Archive-wide search keeps the fingerprint shortlist, unchanged.
--
-- Same name, arguments and columns, so no caller changes and the grants stay
-- (create or replace keeps them; restated at the end anyway).
--
-- Cover uploads (a client's logo, is_cover_upload) are left out of the event
-- branch: with exact scoring a logo would always compete, and one that tops a
-- brand-name query raises the relative cut in search-filter.ts above every real
-- photo. /api/search already dropped them afterwards.
--
-- Rollback: `select '[1]'::vector <=> '[1]'::vector;` first (see below), then
-- the search_images_by_embedding block of migration 050, in the same session.

begin;

set local lock_timeout = '8s';

-- Loads the vector library into this session. Until it is loaded, Postgres does
-- not know hnsw.ef_search and refuses the SET below ("permission denied to set
-- parameter"). Migration 050 got this for free by building an index first.
select '[1]'::vector <=> '[1]'::vector;

create or replace function public.search_images_by_embedding(
  query_embedding vector,
  target_user_id uuid,
  target_event_id uuid default null::uuid,
  match_threshold real default 0.02,
  match_count integer default 50
)
returns table(
  id uuid, event_id uuid, filename text, original_filename text,
  r2_key text, similarity real
)
language plpgsql stable
set search_path to 'public'
-- Archive-wide branch only: ef_search must be >= the shortlist size, or the
-- index walk truncates and nothing errors (migration 050).
set hnsw.ef_search to 800
as $function$
-- The output columns share names with table columns; every reference below is
-- qualified, and this settles any that is not.
#variable_conflict use_column
begin
  if target_event_id is not null then
    -- One gallery: exact. No vector index serves <=> (migration 051 dropped
    -- them), so this reads the event's photos by idx_images_event_id.
    return query
    select
      s.id, s.event_id, s.filename, s.original_filename, s.r2_key,
      (1 - s.distance)::real
    from (
      select
        i.id, i.event_id, i.filename, i.original_filename, i.r2_key,
        i.siglip_embedding <=> query_embedding as distance
      from images i
      join events e on e.id = i.event_id
      where i.event_id = target_event_id
        and e.user_id = target_user_id
        and i.siglip_embedding is not null
        and i.thumbnail_generated = true
        and i.is_cover_upload is not true
      -- offset 0 keeps the distance computed once per photo: each one has to
      -- fetch a 4.6 KB vector.
      offset 0
    ) s
    where 1 - s.distance > match_threshold
    order by s.distance, s.id
    limit match_count;
    return;
  end if;

  -- Whole archive: fingerprint shortlist, then re-rank (migration 050).
  return query
  with shortlist as (
    select
      i.id, i.event_id, i.filename, i.original_filename, i.r2_key,
      i.siglip_embedding
    from images i
    join events e on e.id = i.event_id
    where i.siglip_embedding is not null
      and i.thumbnail_generated = true
      and e.user_id = target_user_id
    order by binary_quantize(i.siglip_embedding)::bit(1152)
           <~> binary_quantize(query_embedding)::bit(1152)
    limit greatest(match_count * 10, 200)
  )
  select
    s.id, s.event_id, s.filename, s.original_filename, s.r2_key,
    (1 - (s.siglip_embedding <=> query_embedding))::real
  from shortlist s
  where 1 - (s.siglip_embedding <=> query_embedding) > match_threshold
  order by s.siglip_embedding <=> query_embedding
  limit match_count;
end;
$function$;

revoke all on function public.search_images_by_embedding(vector, uuid, uuid, real, integer) from public, anon, authenticated;
grant execute on function public.search_images_by_embedding(vector, uuid, uuid, real, integer) to service_role;

commit;
