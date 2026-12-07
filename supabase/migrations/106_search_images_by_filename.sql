-- Archive filename search, scoped by owner INSIDE the database (2026-12-08).
--
-- Why: GET /api/search sent every one of the caller's event ids in one
-- PostgREST in() filter. That list travels in the URL; at 1,479 events it is
-- ~55,000 characters and the gateway answered a bodiless 400 ("Bad Request"),
-- so the top search bar failed for every query (system_errors, 2026-12-07).
-- Chunking the list fixed the 400 but took 11.8 s for "smith", because each
-- chunk must gather and sort its own photos before the limit applies.
--
-- One statement joined on events.user_id lets Postgres walk
-- idx_images_filename in order and stop at the limit: 0.1 s for a common
-- word, 1.5 s for a rarer one, 4.4 s for a word that matches nothing (a full
-- scan; only a trigram index would fix that, and pg_trgm is not installed).
-- Same shape as search_images_by_embedding: the caller passes the user id,
-- so a caller cannot forget ownership.
--
-- The query is matched literally: % _ and \ are escaped here, so "IMG_4532"
-- finds IMG_4532 (the PostgREST version had to turn _ into a space).
--
-- Additive: one new function, no table change. Undo: drop function
-- public.search_images_by_filename(uuid, text, uuid, integer).
-- Apply before the code that calls it deploys.
set lock_timeout = '5s';

create or replace function public.search_images_by_filename(
  target_user_id uuid,
  query text,
  target_event_id uuid default null::uuid,
  match_count integer default 50
)
returns table(
  id uuid, event_id uuid, original_filename text, parsed_name text,
  r2_key text, aesthetic_score real, stack_id uuid, stack_rank integer
)
language plpgsql stable
set search_path to 'public'
as $function$
declare
  pat text := '%' || replace(replace(replace(query, '\', '\\'), '%', '\%'), '_', '\_') || '%';
  n integer := least(greatest(match_count, 1), 400);
begin
  -- Two branches, two plans. As one SQL statement the planner walked the
  -- archive-wide filename index for a one-gallery search too: a no-match
  -- search in a 34,022-photo gallery took 1.1 s instead of 0.24 s.
  if target_event_id is not null then
    -- One gallery: read its photos by event_id, sort, cut. Ownership is
    -- still checked here, not trusted from the caller.
    return query
      select i.id, i.event_id, i.original_filename, i.parsed_name,
             i.r2_key, i.aesthetic_score, i.stack_id, i.stack_rank
      from images i
      where i.event_id = target_event_id
        and exists (select 1 from events e where e.id = target_event_id and e.user_id = target_user_id)
        and (i.original_filename ilike pat or i.parsed_name ilike pat)
      order by i.original_filename
      limit n;
  else
    -- Whole archive: walk filenames in order and stop at the limit.
    return query
      select i.id, i.event_id, i.original_filename, i.parsed_name,
             i.r2_key, i.aesthetic_score, i.stack_id, i.stack_rank
      from images i
      join events e on e.id = i.event_id
      where e.user_id = target_user_id
        and (i.original_filename ilike pat or i.parsed_name ilike pat)
      order by i.original_filename
      limit n;
  end if;
end;
$function$;

-- Server-only: the route calls it with the service key after its own auth.
revoke all on function public.search_images_by_filename(uuid, text, uuid, integer)
  from public, anon, authenticated;
grant execute on function public.search_images_by_filename(uuid, text, uuid, integer)
  to service_role;
