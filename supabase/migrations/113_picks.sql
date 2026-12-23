-- Picks: one link to hand-picked photos from ANY of the owner's galleries (2026-12-22).
--
-- Mason: "a hyper-performant way to search our whole catalog and I could select
-- a few images to add to a custom PT link that I could share with people."
--
-- Its own table, not a `shares` row. A share belongs to one event: event_id is
-- NOT NULL and the payload, cover, downloads, favorites and recap all read the
-- event through it. Picks span events and show none of that, so they get their
-- own small reader (src/lib/picks) and no existing link changes.
--
-- The second half keeps a NEW archive search fast. The fingerprint index is
-- 725 MB on a 4 GB database; once its pages leave memory a search reads
-- thousands of them from disk one by one (1.3 to 8.5 s measured). Reading the
-- index in order takes ~6 s and leaves a new search at ~1 s, so the search page
-- asks for it when it opens. Only the index: reading the table's rows as well
-- pushes the index back out (measured).

begin;

set local lock_timeout = '8s';

create table public.picks (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  slug text not null unique,
  title text not null check (char_length(title) between 1 and 120),
  note text check (char_length(note) <= 600),
  -- In the order the owner arranged them. Not a foreign key: a photo that is
  -- deleted later simply stops appearing (src/lib/picks/resolve.ts).
  image_ids uuid[] not null check (cardinality(image_ids) between 1 and 200),
  is_active boolean not null default true,
  view_count integer not null default 0,
  last_viewed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index idx_picks_user_created on public.picks (user_id, created_at desc);

-- Server only: every read goes through a route that checks the owner or the
-- link. RLS on with no policy, and the default API grants removed.
alter table public.picks enable row level security;
revoke all on table public.picks from public, anon, authenticated, service_role;
grant select, insert, update, delete on table public.picks to service_role;

create function public.increment_picks_views(p_id uuid)
returns void
language sql volatile
set search_path to 'public'
as $$
  update picks set view_count = view_count + 1, last_viewed_at = now() where id = p_id;
$$;
revoke all on function public.increment_picks_views(uuid) from public, anon, authenticated;
grant execute on function public.increment_picks_views(uuid) to service_role;

-- ─── Keep the archive search index in memory ───────────────────────────────

create extension if not exists pg_prewarm with schema extensions;

create table public.search_warmups (
  id boolean primary key default true check (id),
  warmed_at timestamptz not null
);
alter table public.search_warmups enable row level security;
revoke all on table public.search_warmups from public, anon, authenticated, service_role;

-- Returns true when this call did the read. The update is the gate: two people
-- opening the page together, or one person reloading, cost one read per window.
create function public.warm_archive_search()
returns boolean
language plpgsql volatile
security definer
set search_path to ''
as $$
begin
  -- Someone is reading it now: don't wait behind them.
  if not pg_try_advisory_xact_lock(hashtext('warm_archive_search')) then
    return false;
  end if;
  insert into public.search_warmups as w (id, warmed_at) values (true, now())
  on conflict (id) do update set warmed_at = now()
    where w.warmed_at < now() - interval '10 minutes';
  if not found then
    return false;
  end if;
  -- 'read' fills the operating system's cache and leaves the database's own
  -- buffers, which every other page depends on, alone.
  -- A read the statement timeout cuts short still counts as this window's try;
  -- otherwise every page open would repeat a 15 s read on an already busy disk.
  begin
    perform extensions.pg_prewarm('public.idx_images_siglip_binary'::regclass, 'read');
  exception when query_canceled then
    return false;
  end;
  return true;
end;
$$;
revoke all on function public.warm_archive_search() from public, anon, authenticated;
grant execute on function public.warm_archive_search() to service_role;

commit;
