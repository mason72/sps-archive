import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth/admin";
import { getAuthUser } from "@/lib/auth/helpers";
import { ACT_AS_COOKIE, ACT_AS_MAX_AGE, decodeActAs, encodeActAs } from "@/lib/auth/impersonation";
import { recordActAs } from "@/lib/auth/act-as-audit";
import { clientIp } from "@/lib/security/rate-limit";
import { reportSystemError } from "@/lib/monitoring/report";

/**
 * POST /api/ops/act-as { userId } — start acting as another account (admin
 * only; see impersonation.ts). DELETE — return to your own identity.
 * The cookie is honored only while the REAL session stays an admin.
 *
 * Every start and every stop is written to `act_as_audit` (migration 104,
 * append-only): who, as whom, when, IP and browser. A start that cannot be
 * recorded is REFUSED, because an unrecorded act-as is what the trail exists
 * to prevent. A stop is always honored and its record is best effort.
 */
function requestMeta(request: NextRequest) {
  const ip = clientIp(request);
  return {
    ip: ip === "unknown" ? null : ip,
    userAgent: request.headers.get("user-agent"),
  };
}

export async function POST(request: NextRequest) {
  const admin = await requireAdmin();
  if (!admin) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const { supabase, user } = admin;

  try {
    const { userId } = await request.json();
    if (typeof userId !== "string" || !userId) {
      return NextResponse.json({ error: "userId required" }, { status: 400 });
    }
    if (userId === user.id) {
      return NextResponse.json({ error: "That's already you" }, { status: 400 });
    }

    const { data: target, error } =
      await supabase.auth.admin.getUserById(userId);
    if (error || !target?.user?.email) {
      return NextResponse.json({ error: "No such account" }, { status: 404 });
    }

    const cookieValue = encodeActAs(target.user.id, target.user.email);
    if (!cookieValue) {
      // No GALLERY_SESSION_SECRET — refuse rather than set an unsigned cookie.
      await reportSystemError(
        "ops.act-as",
        "GALLERY_SESSION_SECRET unset — cannot sign act-as cookie"
      );
      return NextResponse.json({ error: "Not configured" }, { status: 503 });
    }

    const meta = requestMeta(request);
    // Starting over an active act-as ends that one first, so every start in
    // the trail has a matching end when it was replaced.
    const previous = decodeActAs(request.cookies.get(ACT_AS_COOKIE)?.value);
    if (previous) {
      const { error: endError } = await recordActAs(supabase, {
        action: "end",
        adminUserId: user.id,
        adminEmail: user.email ?? null,
        targetUserId: previous.uid,
        targetEmail: previous.email,
        endReason: "replaced",
        ...meta,
      });
      if (endError) {
        await reportSystemError("ops.act-as.audit", endError, { userId: user.id });
      }
    }

    const { error: auditError } = await recordActAs(supabase, {
      action: "start",
      adminUserId: user.id,
      adminEmail: user.email ?? null,
      targetUserId: target.user.id,
      targetEmail: target.user.email,
      ...meta,
    });
    if (auditError) {
      await reportSystemError("ops.act-as.audit", auditError, { userId: user.id });
      const refused = NextResponse.json(
        { error: "Could not record the switch, so it was not made. Try again." },
        { status: 503 }
      );
      // An end may already be on record for the previous act-as, so the
      // cookie goes too: the trail must never say a session ended that is
      // still live. Back to the admin's own account.
      if (previous) refused.cookies.set(ACT_AS_COOKIE, "", { path: "/", maxAge: 0 });
      return refused;
    }

    const res = NextResponse.json({ ok: true, actingAs: target.user.email });
    res.cookies.set(ACT_AS_COOKIE, cookieValue, {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      path: "/",
      // 12 idle hours; the proxy slides it forward on every request.
      maxAge: ACT_AS_MAX_AGE,
    });
    return res;
  } catch (err) {
    await reportSystemError("ops.act-as", err, { userId: user.id });
    return NextResponse.json({ error: "Something went wrong" }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest) {
  // No admin gate: clearing the cookie only ever narrows access, and a
  // demoted admin must still be able to shed a stale act-as.
  const res = NextResponse.json({ ok: true });
  res.cookies.set(ACT_AS_COOKIE, "", { path: "/", maxAge: 0 });

  // Record the end when there is something to end and someone to name: a
  // real session plus a cookie that still verifies. Best effort; the cookie
  // is cleared regardless.
  try {
    const acting = decodeActAs(request.cookies.get(ACT_AS_COOKIE)?.value);
    if (acting) {
      const { realUser, supabase } = await getAuthUser();
      if (realUser && realUser.id !== acting.uid) {
        const { error } = await recordActAs(supabase, {
          action: "end",
          adminUserId: realUser.id,
          adminEmail: realUser.email ?? null,
          targetUserId: acting.uid,
          targetEmail: acting.email,
          endReason: "stopped",
          ...requestMeta(request),
        });
        if (error) {
          await reportSystemError("ops.act-as.audit", error, { userId: realUser.id });
        }
      }
    }
  } catch (err) {
    await reportSystemError("ops.act-as.audit", err);
  }
  return res;
}
