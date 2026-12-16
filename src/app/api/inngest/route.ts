import { serve } from "inngest/next";
import { inngest } from "@/lib/inngest/client";
import { spsPull, spsPullWatchdog } from "@/lib/inngest/sps-pull";
import {
  processUploadedImage,
  processUploadedVideo,
  favoritesDigest,
  zipBuild,
  zipCleanup,
  uploadReconciler,
  aiIndexSweep,
  coverRaster,
  overlayRender,
  overlayCleanup,
  coverFocal,
  autoFocal,
  aiIndex,
  faceCluster,
  highlightsAutoFill,
  identityScan,
} from "@/lib/inngest/functions";
import {
  usageAnomalyDaily,
  pricingSummaryWeekly,
  capacityCheck,
  r2InfrequentAccess,
} from "@/lib/inngest/ops-functions";
import { peopleIndexRefresh } from "@/lib/inngest/people-index";
import { scoutClipCleanup } from "@/lib/inngest/scout-cleanup";

// zip-build streams a whole gallery into R2 inside one step — give the
// execution route the Fluid ceiling, same reasoning as the download route.
export const maxDuration = 800;

export const { GET, POST, PUT } = serve({
  client: inngest,
  functions: [
    processUploadedImage,
    processUploadedVideo,
    spsPull,
    spsPullWatchdog,
    favoritesDigest,
    zipBuild,
    zipCleanup,
    uploadReconciler,
    aiIndexSweep,
    coverRaster,
    overlayRender,
    overlayCleanup,
    coverFocal,
    autoFocal,
    aiIndex,
    faceCluster,
    highlightsAutoFill,
    identityScan,
    peopleIndexRefresh,
    usageAnomalyDaily,
    pricingSummaryWeekly,
    capacityCheck,
    r2InfrequentAccess,
    scoutClipCleanup,
  ],
});
