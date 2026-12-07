-- Crew postcards on a TDP Work job page (twodudesphoto.com/work/<slug>), 2026-12-07.
--
-- scout_postcard_links.site_public_at is Pixeltrunk's own record that SCOUT said
-- "an admin marked this postcard Public" (PUT /api/integrations/scout/postcards/:id/site).
-- The jobs feed shows a postcard on a job page only when BOTH hold:
--   - this stamp is set, and
--   - the photo is a member of the website gallery's `bts/jobs` section.
-- Membership alone is not enough on purpose: anyone editing the TDP Website gallery
-- can add a photo to that section by hand, and that must never put a crew-only or
-- NDA-gig postcard on a public job page (review, 2026-12-07). Removing a photo from
-- the section by hand still takes it off the page.
--
-- Additive: one nullable column, no default, no rewrite, no index (the feed reads
-- by gig_id, already indexed). Apply before the code that reads it deploys.
set lock_timeout = '5s';

alter table scout_postcard_links
  add column if not exists site_public_at timestamptz;

comment on column scout_postcard_links.site_public_at is
  'When Scout last said an admin marked this postcard Public. Null = not public. Written only by setPostcardSitePublic.';
