"use client";

import { Suspense, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import { createClient } from "@/lib/supabase/client";
import { BrandButton } from "@/components/ui/brand-button";
import { Nav } from "@/components/layout/Nav";
import { Footer } from "@/components/layout/Footer";
import { hasAppAccess } from "@/lib/auth/app-access";

/**
 * /signup/confirm?token_hash=…&type=invite|magiclink — the end of an invited
 * signup. With no token but a signed-in session that has not finished joining
 * (the proxy sends such sessions here), it finishes from that session.
 *
 * The emailed link lands here. Nothing is verified on load: the one-time
 * token is spent only when the person submits the form, so a mail scanner
 * that pre-fetches the link (Outlook, Gmail) cannot use it up. On submit:
 * verify the token (this is the proof the address is theirs, and it creates
 * the session), then /complete (grants access only while the invite stands;
 * the membership gate in app-access.ts is what actually keeps a revoked
 * invitee out, at the app and the database), then set the password. The page
 * names the account it is finishing, with a way out, so nobody finishes
 * someone else's account by following a forwarded link.
 */
export default function SignupConfirmPage() {
  return (
    <Suspense fallback={<Shell><p className="caption-italic mt-3">Loading…</p></Shell>}>
      <ConfirmInner />
    </Suspense>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-screen flex flex-col">
      <Nav />
      <main className="flex-1 flex items-start justify-center pt-24 px-8 md:px-16">
        <div className="w-full max-w-md">
          <h1 className="font-editorial text-[clamp(36px,5vw,56px)] leading-[0.95] text-stone-900 reveal">
            Almost <span className="italic font-normal">in</span>
          </h1>
          {children}
        </div>
      </main>
      <Footer />
    </div>
  );
}

function ConfirmInner() {
  const searchParams = useSearchParams();
  const tokenHash = searchParams.get("token_hash");
  const rawType = searchParams.get("type");
  const type = rawType === "invite" || rawType === "magiclink" ? rawType : null;
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const hasToken = !!tokenHash && !!type;
  const [linkDead, setLinkDead] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  // Set once the token is spent (or a session already proves the email), so a
  // retry after a failed step does not try to verify a used link again.
  const [verified, setVerified] = useState(false);
  // No token: decide from the session. Finishing needs a signed-in account
  // that has not joined yet; an account with access has nothing to do here.
  const [checkingSession, setCheckingSession] = useState(!hasToken);
  const [accountEmail, setAccountEmail] = useState<string | null>(null);

  useEffect(() => {
    if (hasToken) return;
    createClient()
      .auth.getUser()
      .then(({ data: { user } }) => {
        if (user && hasAppAccess(user)) {
          window.location.href = "/";
          return;
        }
        if (user) {
          setVerified(true);
          setAccountEmail(user.email ?? null);
        } else setLinkDead(true);
        setCheckingSession(false);
      });
  }, [hasToken]);

  // Step one with a token: spend it (a click, so mail scanners cannot) and
  // learn WHICH account it opened, so the person sees the address before they
  // choose a password for it.
  const handleConfirm = async () => {
    setIsLoading(true);
    setError(null);
    const supabase = createClient();
    try {
      const { error: verifyError } = await supabase.auth.verifyOtp({
        token_hash: tokenHash!,
        type: type ?? "invite",
      });
      if (verifyError) {
        setLinkDead(true);
        return;
      }
      const { data: who } = await supabase.auth.getUser();
      setAccountEmail(who.user?.email ?? null);
      setVerified(true);
    } catch {
      setError("Something went wrong. Please try again.");
    } finally {
      setIsLoading(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (password.length < 8) {
      setError("Use at least 8 characters.");
      return;
    }
    if (password !== confirmPassword) {
      setError("Passwords don’t match.");
      return;
    }
    setIsLoading(true);
    setError(null);
    const supabase = createClient();
    try {
      const res = await fetch("/api/auth/signup/complete", { method: "POST" });
      if (res.status === 403) {
        await supabase.auth.signOut();
        const j = await res.json().catch(() => ({}));
        setError(j.error ?? "This invite is no longer active.");
        setLinkDead(true);
        return;
      }
      if (!res.ok) {
        // Transient (a 401 while the new session settles, a 500): the link is
        // spent but the session holds, so pressing the button again retries.
        setError("Something went wrong. Please try again.");
        return;
      }

      const { error: updateError } = await supabase.auth.updateUser({ password });
      if (updateError) {
        setError(updateError.message);
        return;
      }
      window.location.href = "/";
    } catch {
      setError("Something went wrong. Please try again.");
    } finally {
      setIsLoading(false);
    }
  };

  if (checkingSession) {
    return (
      <Shell>
        <p className="caption-italic mt-3">Checking your account…</p>
      </Shell>
    );
  }

  if (linkDead) {
    return (
      <Shell>
        <p className="caption-italic mt-3 mb-8">This link has expired or was already used</p>
        <div className="space-y-6 reveal">
          {error && <p className="text-[14px] text-red-600">{error}</p>}
          <p className="text-[14px] leading-relaxed text-stone-600">
            Links work once, for one hour, and a newer one replaces an older
            one. Ask for a fresh link with the same email address. Already
            confirmed your address? Set your password with{" "}
            <Link href="/forgot-password" className="text-accent hover:text-accent-hover transition-colors duration-300">
              Forgot password
            </Link>
            .
          </p>
          <Link href="/signup">
            <BrandButton className="w-full">Send a new link</BrandButton>
          </Link>
        </div>
      </Shell>
    );
  }

  if (!verified) {
    return (
      <Shell>
        <p className="caption-italic mt-3 mb-12">Confirm your email to finish your account</p>
        <div className="space-y-6 reveal">
          {error && <p className="text-[13px] text-red-600 fade-in">{error}</p>}
          <BrandButton type="button" onClick={handleConfirm} disabled={isLoading} color="emerald" className="w-full">
            {isLoading ? "Confirming..." : "Confirm my email"}
          </BrandButton>
        </div>
      </Shell>
    );
  }

  return (
    <Shell>
      <p className="caption-italic mt-3 mb-12">
        Choose a password to finish your account
        {accountEmail && (
          <>
            {" "}for <span className="not-italic font-medium text-stone-700">{accountEmail}</span>.{" "}
            <button
              type="button"
              onClick={async () => {
                await createClient().auth.signOut();
                window.location.href = "/login";
              }}
              className="not-italic text-accent hover:text-accent-hover transition-colors duration-300"
            >
              Not you? Sign out
            </button>
          </>
        )}
      </p>
      <form onSubmit={handleSubmit} className="space-y-8">
        <div className="reveal" style={{ animationDelay: "0.1s" }}>
          <label className="label-caps mb-3 block">Password</label>
          <input
            type="password"
            autoComplete="new-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="At least 8 characters"
            required
            minLength={8}
            className="w-full border-b border-stone-200 bg-transparent py-3 text-[16px] text-stone-900 placeholder:text-stone-300 focus:border-stone-900 focus:outline-none transition-colors duration-300"
          />
        </div>
        <div className="reveal" style={{ animationDelay: "0.15s" }}>
          <label className="label-caps mb-3 block">Confirm password</label>
          <input
            type="password"
            autoComplete="new-password"
            value={confirmPassword}
            onChange={(e) => setConfirmPassword(e.target.value)}
            required
            minLength={8}
            className="w-full border-b border-stone-200 bg-transparent py-3 text-[16px] text-stone-900 placeholder:text-stone-300 focus:border-stone-900 focus:outline-none transition-colors duration-300"
          />
        </div>
        {error && <p className="text-[13px] text-red-600 fade-in">{error}</p>}
        <div className="reveal" style={{ animationDelay: "0.2s" }}>
          <BrandButton type="submit" disabled={isLoading} color="emerald" className="w-full">
            {isLoading ? "Finishing..." : "Finish and go to my archive"}
          </BrandButton>
        </div>
      </form>
    </Shell>
  );
}
