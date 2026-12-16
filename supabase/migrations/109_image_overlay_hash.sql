-- 109: photo overlay (2026-12-15). Which branded copy of a photo exists.
--
-- When a gallery's overlay is live (events.settings.overlay), guests get a
-- branded COPY of each photo, rendered by the Inngest `overlay-render` job
-- under events/<event>/branded/<hash>/{full,lg,md}/<image id>.jpg. This
-- column records the hash of the copy that exists for this photo:
--
--   NULL          no branded copy: a guest is NOT shown this photo while the
--                 overlay is live (never the clean original by accident)
--   <hash>        the copy at that hash exists in R2; when settings change, a
--                 guest keeps seeing this older copy until the new one lands
--
-- Written only by the render job (service role). Nullable with no default, so
-- adding it is a catalog change and does not rewrite the images table.

SET lock_timeout = '5s';

ALTER TABLE public.images ADD COLUMN IF NOT EXISTS overlay_hash text;

COMMENT ON COLUMN public.images.overlay_hash IS
  'Hash of the branded overlay copy rendered for this photo (NULL = none). Written by the overlay-render job only.';
