"use client";

import Link from "next/link";
import { FormEvent, useId, useState } from "react";
import { ArrowLeft, Mail01 } from "@untitledui/icons";
import { Button } from "@/components/base/buttons/button";
import { SiteBar } from "@/components/site-bar";
import { Alert } from "@/components/foundations/alert/alert";

export default function ForgotPasswordPage() {
  const hintId = useId();
  const errorId = useId();
  const [email, setEmail] = useState("");
  const [touched, setTouched] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sentMessage, setSentMessage] = useState<string | null>(null);

  const emailInvalid =
    (touched || submitted) && email.trim().length > 0 && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    setSubmitted(true);
    setError(null);
    setSentMessage(null);

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      setError("Enter an email address in the format you@example.com.");
      return;
    }

    setBusy(true);
    try {
      const res = await fetch("/api/auth/forgot-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email.trim() }),
      });
      const body = (await res.json().catch(() => null)) as { error?: string; message?: string } | null;
      if (!res.ok) {
        setError(body?.error ?? "Could not send password reset email.");
        return;
      }
      setSentMessage(
        body?.message ??
          "If an account exists for that email address, we've sent a password reset link.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="wassalha-public min-h-screen">
      <SiteBar />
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
            Reset your password
          </h1>
          <p className="mt-2 text-sm text-[#52525B]">
            Enter the email address for your Wassalha workspace and we&apos;ll send you a one-time reset link.
          </p>
        </div>

        <form
          onSubmit={(e) => void onSubmit(e)}
          className="flex flex-col gap-4 border border-[#E4E4E7] bg-white p-6"
          noValidate
        >
          {error ? <Alert color="error">{error}</Alert> : null}
          {sentMessage ? <Alert color="success">{sentMessage}</Alert> : null}
          {sentMessage && (
            <p className="text-sm text-secondary">
              Open the newest link in the same browser and profile you used here.
              If your email opens a different browser, copy the link into this one.
            </p>
          )}

          <div className="flex flex-col gap-1.5">
            <label htmlFor="forgot-email" className="text-sm font-medium text-[#09090B]">
              Email address
            </label>
            <span id={hintId} className="font-mono text-[11px] text-[#71717A]">
              Format: you@example.com
            </span>
            <input
              id="forgot-email"
              name="email"
              type="email"
              autoComplete="username"
              spellCheck={false}
              enterKeyHint="done"
              required
              aria-invalid={emailInvalid ? "true" : "false"}
              aria-describedby={emailInvalid ? `${hintId} ${errorId}` : hintId}
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              onBlur={() => setTouched(true)}
              placeholder="you@example.com"
              className={`h-11 w-full rounded-none border bg-white px-3 text-base text-[#09090B] outline-none ${
                emailInvalid
                  ? "border-[#D13C2E] bg-[#FBF3F2]"
                  : "border-[#D4D4D8] focus:border-[#09090B]"
              }`}
            />
            {emailInvalid ? (
              <p id={errorId} className="text-xs text-[#D13C2E]">
                Error: Enter an email address in the format you@example.com.
              </p>
            ) : null}
          </div>

          <Button
            type="submit"
            className="min-h-11 font-mono text-xs uppercase tracking-[0.06em]"
            isDisabled={busy}
          >
            <Mail01 className="size-4" />
            {busy ? "Sending reset link…" : "Send reset link"}
          </Button>
        </form>
      </div>
    </main>
  );
}
