-- Pick the photos inside a matching gallery by the note's own phrases (2026-12-22).
--
-- Migration 114 found the right gallery and often the wrong photo: "overhead
-- booth" put dark stage portraits ahead of PCMA's pool set, because the picture
-- model reads the typed keywords badly. The note already describes the set in
-- words the model reads well ("overhead pool floor set"). So the photos are now
-- compared with the note phrases that hold the typed words.
--
-- Measured on 36 pairs of a search and a gallery whose section names give the
-- right answer, the first four photos were
-- right 73% of the time before and 89% after. On 34 with the client's name typed
-- too ("atlassian overhead booth"), 63% and 86%.
--
-- The phrases are embedded AHEAD of time, by the `phrases` step in TDP Books:
-- nine at search time took 4 to 6 s against about 1.2 s for one.
--
-- Same function name, arguments and columns, so no caller changes. Until the
-- phrases are published it answers exactly as before. `model` is the text model
-- a vector came from: publishing replaces the rows still in use that came from another.
--
-- Rollback: the search_images_by_gallery_notes block of migration 114, with
-- "create or replace".

begin;

set local lock_timeout = '8s';

-- Each phrase of the note, folded like gallery_notes.words (a space at both ends).
alter table public.gallery_notes add column phrases text[] not null default '{}';

-- One row per distinct phrase, shared by every gallery that uses it.
create table public.note_phrases (
  words text primary key check (words like ' % '),
  embedding vector(1152) not null,
  model text not null
);
alter table public.note_phrases enable row level security;
revoke all on table public.note_phrases from public, anon, authenticated, service_role;
grant select, insert, update, delete on table public.note_phrases to service_role;

-- As migration 114, except `aimed`: what each gallery's photos are compared
-- with is the average of its phrases that hold the MOST typed words, plus the
-- typed words themselves when there are several. The
-- similarity returned is to that, so it orders photos within one gallery only.
create or replace function public.search_images_by_gallery_notes(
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
  ),
  aimed as materialized (
    select c.*, coalesce(
      (
        with said as (
          select p.embedding, h.held, max(h.held) over () as most
          from gallery_notes n
          cross join lateral unnest(n.phrases) as phrase
          join note_phrases p on p.words = phrase
          cross join lateral (
            select count(*) as held from unnest(word_patterns) w where phrase ~ w
          ) h
          where n.event_id = c.event_id and h.held > 0
        )
        select avg(v.embedding)
        from (
          select embedding from said where held = most
          union all
          -- Several typed words say something themselves, and may hold one no
          -- phrase does ("atlassian overhead booth"): they count as one more.
          -- A single word ("overhead") is what the model reads worst.
          select query_embedding
          where cardinality(word_patterns) > 1 and exists (select 1 from said)
        ) v
      ),
      -- No phrase says it (the word is in the gallery's name, or its phrases
      -- are not prepared yet): go by the words typed, as before.
      query_embedding
    ) as target
    from chosen c
  )
  select p.id, p.event_id, p.filename, p.original_filename, p.r2_key,
         (1 - p.distance)::real
  from aimed c
  cross join lateral (
    -- One row per file: a shoot uploaded twice would show each photo twice.
    select * from (
      select distinct on (t.original_filename) t.*
      from (
        select i.id, i.event_id, i.filename, i.original_filename, i.r2_key,
               i.siglip_embedding <=> c.target as distance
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
