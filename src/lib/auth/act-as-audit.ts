import type { createServiceClient } from "@/lib/supabase/server";

type ServiceClient = ReturnType<typeof createServiceClient>;

/**
 * The act-as audit trail (migration 104): one row when an admin starts acting
 * as another account, one when they stop. THE one writer; /api/ops/act-as is
 * its only caller. The table is append-only for every role, so a row, once
 * written, is the record.
 *
 * Returns the write error rather than throwing, because the two callers
 * treat it differently: a START that cannot be recorded is refused (an
 * unrecorded act-as is exactly what the trail exists to prevent), while an
 * END is still honored (clearing the cookie only ever narrows access) and the
 * failure is reported.
 */
export interface ActAsAuditEntry {
  action: "start" | "end";
  adminUserId: string;
  adminEmail: string | null;
  targetUserId: string | null;
  targetEmail: string | null;
  endReason?: "stopped" | "replaced" | null;
  ip: string | null;
  userAgent: string | null;
}

export async function recordActAs(
  supabase: ServiceClient,
  entry: ActAsAuditEntry
): Promise<{ error: unknown | null }> {
  const { error } = await supabase.from("act_as_audit").insert({
    action: entry.action,
    admin_user_id: entry.adminUserId,
    admin_email: entry.adminEmail,
    target_user_id: entry.targetUserId,
    target_email: entry.targetEmail,
    end_reason: entry.endReason ?? null,
    ip: entry.ip ? entry.ip.slice(0, 100) : null,
    user_agent: entry.userAgent ? entry.userAgent.slice(0, 400) : null,
  });
  return { error: error ?? null };
}

