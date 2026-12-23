"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { FormEvent, Suspense, useId, useState } from "react";
import { ArrowLeft, Key01 } from "@untitledui/icons";
import { Button } from "@/components/base/buttons/button";
import { SiteBar } from "@/components/site-bar";
import { Alert } from "@/components/foundations/alert/alert";

export default function ResetPasswordPage() {
  return (
    <main className="wassalha-public min-h-screen">
      <SiteBar />
      <Suspense fallback={<p className="px-6 py-14 text-center text-sm text-[#71717A]">Loading…</p>}>
        <ResetPasswordInner />
      </Suspense>
    </main>
  );
}

function ResetPasswordInner() {
  const router = useRouter();
  const params = useSearchParams();
  const tokenHash = params.get("token_hash") ?? "";
  const linkError = params.get("error");
  const rulesId = useId();
  const errId = useId();

  const [newPassword, setNewPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [touched, setTouched] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(
    linkError === "link_expired"
      ? "This link expired, was used, or opened in a different browser. Request a new link and open it in the same browser."
      : linkError
        ? "Could not verify your reset link. Request a new one."
        : null,
  );

  const invalidPw = (touched || submitted) && newPassword.length > 0 && newPassword.length < 8;

  if (linkError) {
    return (
      <div className="mx-auto flex max-w-lg flex-col gap-5 px-4 py-14">
        <Alert color="error">{error}</Alert>
        <Link className="underline" href="/forgot-password">Request a new reset link</Link>
      </div>
    );
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    setSubmitted(true);
    setError(null);

    if (newPassword.length < 8) {
      setError("Choose a password with at least 8 characters.");
      return;
    }

    setBusy(true);
    try {
      const res = await fetch("/api/auth/reset-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          newPassword,
          ...(tokenHash ? { tokenHash } : {}),
        }),
      });
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      if (!res.ok) {
        setError(body?.error ?? "Could not reset password.");
        return;
      }
      router.push("/login?reset=ok");
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto flex w-full max-w-lg flex-col gap-6 px-4 py-14 sm:px-6">
      <div>
        <Link
          href="/login"
          className="inline-flex items-center gap-1.5 font-mono text-xs uppercase tracking-[0.06em] text-[#52525B] hover:text-[#09090B]"
        >
          <ArrowLeft className="size-3.5" />
          Back to login
        </Link>
        <h1 className="mt-4 text-3xl font-medium tracking-[-0.03em] text-[#09090B]">
          Choose a new password
        </h1>
        <p className="mt-2 text-sm text-[#52525B]">
          Enter your new password below. After saving, you&apos;ll sign in cleanly with your new credentials.
        </p>
      </div>

      <form
        onSubmit={(e) => void onSubmit(e)}
        className="flex flex-col gap-4 border border-[#E4E4E7] bg-white p-6"
        noValidate
      >
        {error ? <Alert color="error">{error}</Alert> : null}

        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor="reset-new-password" className="text-sm font-medium text-[#09090B]">
              New password
            </label>
            <button
              type="button"
              aria-pressed={showPassword}
              onClick={() => setShowPassword((v) => !v)}
              className="cursor-pointer font-mono text-[11px] uppercase tracking-[0.06em] text-[#52525B] underline hover:text-[#09090B]"
            >
              {showPassword ? "Hide" : "Show password"}
            </button>
          </div>
          <p id={rulesId} className="font-mono text-[11px] text-[#71717A]">
            At least 8 characters. Password pasting and browser password generators are supported.
          </p>
          <input
            id="reset-new-password"
            name="new-password"
            type={showPassword ? "text" : "password"}
            autoComplete="new-password"
            enterKeyHint="done"
            minLength={8}
            maxLength={72}
            required
            aria-invalid={invalidPw ? "true" : "false"}
            aria-describedby={invalidPw ? `${rulesId} ${errId}` : rulesId}
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
            onBlur={() => setTouched(true)}
            className={`h-11 w-full rounded-none border bg-white px-3 text-base text-[#09090B] outline-none ${
              invalidPw
                ? "border-[#D13C2E] bg-[#FBF3F2]"
                : "border-[#D4D4D8] focus:border-[#09090B]"
            }`}
          />
          {invalidPw ? (
            <p id={errId} className="text-xs text-[#D13C2E]">
              Error: Password must be at least 8 characters.
            </p>
          ) : null}
        </div>

        <Button
          type="submit"
          className="min-h-11 font-mono text-xs uppercase tracking-[0.06em]"
          isDisabled={busy}
        >
          <Key01 className="size-4" />
          {busy ? "Saving new password…" : "Save new password"}
        </Button>

        <Link
          href="/forgot-password"
          className="text-center font-mono text-xs text-[#52525B] underline hover:text-[#09090B]"
        >
          Need a fresh reset link? Request another email
        </Link>
      </form>
    </div>
  );
}
