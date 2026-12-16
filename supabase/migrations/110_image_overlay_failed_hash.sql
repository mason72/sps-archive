-- 110: photo overlay, failures (2026-12-15). Which look the render job GAVE UP on.
--
-- Kept apart from overlay_hash on purpose. A photo can fail on a new look
-- while its copy of the previous look is still good: overlay_hash keeps
-- naming that copy, so guests keep seeing it, and this column stops the
-- photo counting as work, so a busy gallery cannot keep re-firing a job that
-- will only fail again (one column for both erased the previous look; review
-- of 613e408).
--
--   NULL     not failed (or the failure was cleared by the Design panel's Retry)
--   <hash>   the render job could not make this photo's copy of that look
--            (failed twice, or the overlay image itself is unusable). A new
--            look is a new hash, so the photo is tried again then.
--
-- Written only by the render job and the Retry route (service role).
-- Nullable with no default: a catalog change, no table rewrite.

SET lock_timeout = '5s';

ALTER TABLE public.images ADD COLUMN IF NOT EXISTS overlay_failed_hash text;

COMMENT ON COLUMN public.images.overlay_failed_hash IS
  'Overlay look (hash) the render job could not make a copy of for this photo (NULL = none). Written by overlay-render and Retry only.';
