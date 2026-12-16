import { Inngest, EventSchemas } from "inngest";

// Typed event schemas for the processing pipeline
type Events = {
  "image/uploaded": {
    data: {
      imageId: string;
      eventId: string;
      r2Key: string;
    };
  };
  "image/processed": {
    data: {
      imageId: string;
      eventId: string;
    };
  };
  "video/uploaded": {
    data: {
      imageId: string;
      eventId: string;
      r2Key: string;
    };
  };
  /**
   * Pull an SPS event's camera files into the archive. Carries only the job id —
   * every other fact lives on the `sps_pull_jobs` row, so a re-send is always a
   * resume rather than a second interpretation of the same import. The lane
   * self-continues by re-sending this event when a run has used its step budget.
   */
  "sps/pull.requested": {
    data: {
      jobId: string;
    };
  };
  /**
   * Manual trigger for the pull watchdog (it also runs on a 15-minute cron).
   * Lets a real run be verified on demand instead of waiting for a stall.
   */
  "sps/pull-watchdog.run": {
    data: Record<string, never>;
  };
  "event/processing.complete": {
    data: {
      eventId: string;
    };
  };
  "zip/requested": {
    data: {
      jobId: string;
    };
  };
  // Manual trigger for the nightly upload reconciler (on-demand sweeps).
  "reconciler/run": {
    data: Record<string, never>;
  };
  // Manual triggers for the ops crons (first-run verification, on-demand).
  "ops/anomaly.run": {
    data: Record<string, never>;
  };
  "ops/pricing-summary.run": {
    data: Record<string, never>;
  };
  "ops/capacity.run": {
    data: Record<string, never>;
  };
  "ops/r2-ia.run": {
    data: Record<string, never>;
  };
  // Recompose the cover raster (mosaic/solid) for email/OG serving.
  "cover/raster.generate": {
    data: {
      eventId: string;
    };
  };
  // Render branded copies of an event's photos with its overlay
  // (src/lib/overlay/run.ts). Debounced per event; re-fires while work remains.
  "overlay/render": {
    data: {
      eventId: string;
    };
  };
  // Delete branded copies no photo names any more (src/lib/overlay/cleanup.ts).
  "overlay/cleanup": {
    data: {
      eventId: string;
    };
  };
  // Face-scan a cover's source images and fill missing focal points.
  "cover/focal.suggest": {
    data: {
      eventId: string;
    };
  };
  /**
   * Give an event's images face-based focal points. Debounced per event, so an
   * hour-long upload session fires it once after the dust settles rather than
   * per photo. Self-continues while candidates remain.
   */
  "focal/auto.suggest": {
    data: {
      eventId: string;
    };
  };
  /**
   * AI-index an event (SigLIP-2 embeddings, face embeddings, quality scores).
   * Settlement-triggered: debounced 2m per event AND the job re-checks that
   * no uploads are pending before touching anything. Fired from upload
   * finalize, the processing route's stall self-heal, and the 30-minute
   * `ai-index-sweep` cron.
   */
  "ai/index.requested": {
    data: {
      eventId: string;
    };
  };
  /**
   * (Re)cluster an event's faces into persons. Fired when ai-index finishes
   * an event; incremental and name-preserving, so safe to over-fire.
   */
  /**
   * Fill an event's waiting Highlights section (the "Sort into sections"
   * toggle, migration 086). Safe to over-fire: it no-ops unless a section is
   * waiting and AI has settled. Sent by the sort, the face-cluster job, and
   * the 30-minute sweep's safety net.
   */
  "highlights/auto-fill.requested": {
    data: {
      eventId: string;
      /** Set by the face-cluster job, which IS the settle signal. */
      afterClustering?: boolean;
    };
  };
  "faces/cluster.requested": {
    data: {
      eventId: string;
    };
  };
  /**
   * Ask the naming engine to match an event's anonymous face clusters against
   * the archive's named identities. Fired after clustering; writes only
   * SUGGESTIONS — a human confirms, always.
   */
  "people/identity-scan.requested": {
    data: {
      eventId: string;
    };
  };
  /**
   * Rebuild one photographer's /people snapshot. Sent by every write that
   * changes who is on the wall and by any read of a stale snapshot; the job
   * runs one build per user at a time (src/lib/inngest/people-index.ts).
   */
  "people/index-refresh.requested": {
    data: {
      userId: string;
    };
  };
  /**
   * A Scout clip attempt did not finish: wait `sleepSeconds` (past the silent-
   * copy pipeline's upload URLs), then delete every key the attempt could
   * have written, unless a row uses it (src/lib/inngest/scout-cleanup.ts).
   */
  "scout/clip.cleanup": {
    data: {
      eventId: string;
      imageId: string;
      sleepSeconds: number;
    };
  };
};

export const inngest = new Inngest({
  id: "pixeltrunk",
  schemas: new EventSchemas().fromRecord<Events>(),
});
