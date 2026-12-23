-- Search the gallery notes as well as the pictures (2026-12-22).
--
-- Mason: "overhead booth worked, but overhead snow or overhead booth snow
-- didnt". The set exists (RSO Day '22, 173 photos). The picture model scores a
-- described scene well ("people lying in the snow seen from above" puts it
-- first) and a pile of keywords badly: "overhead snow" returned 200 photos of
-- one unrelated conference. Rewording the query for the model was measured on
-- eight searches and fixed some while breaking others.
--
-- What does know the answer is the work map: one looked-at note per gallery
-- (service, set, props, theme, camera), written in TDP Books. This stores its
-- words here so archive search can use both.

begin;

set local lock_timeout = '8s';

create table public.gallery_notes (
  event_id uuid primary key references public.events(id) on delete cascade,
  -- Every word of the note and the gallery name: lower case, accents folded,
  -- one space between words AND at both ends, so ' snow' is a word start.
  words text not null check (words like ' % '),
  -- How strong an example the gallery is: 0 ordinary to 3 standout.
  star smallint not null default 0 check (star between 0 and 3),
  updated_at timestamptz not null default now()
);

alter table public.gallery_notes enable row level security;
revoke all on table public.gallery_notes from public, anon, authenticated, service_role;
grant select, insert, update, delete on table public.gallery_notes to service_role;

-- Galleries whose note holds EVERY word (each a regular expression of letters,
-- digits and spaces from gallery-notes.ts), and the photos in each that look
-- most like the query. Strongest examples first.
--
-- Nothing comes back when more than max_matches galleries fit: "headshot booth"
-- is in 519 notes, which says nothing about which one, and the picture search
-- already answers it.
--
-- max_photos bounds the work, since each photo compared reads a 4.6 KB vector.
-- It is split evenly, so a gallery bigger than its share is SAMPLED (ids are
-- random, so the first N by id are a fair sample) and none is ever left out for
-- its size or for the size of the one before it.
create function public.search_images_by_gallery_notes(
  query_embedding vector,
  target_user_id uuid,
  word_patterns text[],
  max_matches integer default 40,
  max_galleries integer default 8,
  max_photos integer default 6000
)
returns table(
  id uuid, event_id uuid, filename text, original_filename text,
  r2_key text, similarity real
)
language sql stable
set search_path to 'public'
as $$
  with matched as materialized (
    select n.event_id, n.star, e.event_date
    from gallery_notes n
    join events e on e.id = n.event_id
    where e.user_id = target_user_id
      and cardinality(word_patterns) > 0
      and n.words ~ all (word_patterns)
  ),
  chosen as materialized (
    select m.*,
      row_number() over (order by m.star desc, m.event_date desc nulls last, m.event_id) as place,
      count(*) over () as galleries
    from (
      select * from matched
      where (select count(*) from matched) <= max_matches
        -- A gallery with nothing to show must not use up a place.
        and exists (
          select 1 from images i
          where i.event_id = matched.event_id
            and i.siglip_embedding is not null
            and i.thumbnail_generated = true
            and i.is_cover_upload is not true
        )
      order by star desc, event_date desc nulls last, event_id
      limit max_galleries
    ) m
  )
  select p.id, p.event_id, p.filename, p.original_filename, p.r2_key,
         (1 - p.distance)::real
  from chosen c
  cross join lateral (
    -- One row per file: a shoot uploaded twice would show each photo twice.
    select * from (
      select distinct on (t.original_filename) t.*
      from (
        select i.id, i.event_id, i.filename, i.original_filename, i.r2_key,
               i.siglip_embedding <=> query_embedding as distance
        from (
          select s.id from images s
          where s.event_id = c.event_id
            and s.siglip_embedding is not null
            and s.thumbnail_generated = true
            and s.is_cover_upload is not true
          order by s.id
          limit greatest(1, max_photos / c.galleries)
        ) sample
        join images i on i.id = sample.id
        -- offset 0: compute each distance once (migration 112).
        offset 0
      ) t
      order by t.original_filename, t.distance, t.id
    ) u
    order by u.distance, u.id
    -- One matching gallery shows plenty of itself; eight show a few each.
    limit greatest(4, 24 / c.galleries)
  ) p
  order by c.place, p.distance, p.id;
$$;

revoke all on function public.search_images_by_gallery_notes(vector, uuid, text[], integer, integer, integer) from public, anon, authenticated;
grant execute on function public.search_images_by_gallery_notes(vector, uuid, text[], integer, integer, integer) to service_role;

commit;
