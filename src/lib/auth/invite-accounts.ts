import type { User } from "@supabase/supabase-js";
import type { createServiceClient } from "@/lib/supabase/server";

type ServiceClient = ReturnType<typeof createServiceClient>;

/**
 * Helpers for accounts made by the invited-signup flow (since 2026-11-29).
 * Access itself is decided by the membership gate in `app-access.ts`; these
 * only answer "did the invite flow make this account" (`invited_at`, which
 * Supabase stamps on every account `generateLink({type: "invite"})` creates and
 * keeps after verification; 0 of the 3 older accounts have it), find an account
 * by email, and say whether an invite row still stands.
 */

export function isInviteFlowAccount(user: Pick<User, "invited_at"> | null | undefined): boolean {
  return !!user?.invited_at;
}

/** The auth user with this email (case-insensitive), or null. Throws on a read error. */
export async function findAuthUserByEmail(supabase: ServiceClient, email: string): Promise<User | null> {
  const wanted = email.trim().toLowerCase();
  for (let page = 1; page <= 50; page++) {
    const { data, error } = await supabase.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw error;
    const hit = data.users.find((u) => u.email?.toLowerCase() === wanted);
    if (hit) return hit;
    const next = (data as { nextPage?: number | null }).nextPage;
    if (!next || data.users.length === 0) return null;
  }
  throw new Error("findAuthUserByEmail: more than 50 pages of users; use a direct lookup");
}

/** Does `email` still have an allowlist row? Throws on a read error. */
export async function inviteStands(supabase: ServiceClient, email: string): Promise<boolean> {
  const { data, error } = await supabase
    .from("allowed_signups")
    .select("email")
    .eq("email", email.trim().toLowerCase())
    .maybeSingle();
  if (error) throw error;
  return !!data;
}
