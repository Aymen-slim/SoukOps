"use client";

import Link from "next/link";
import { FormEvent, useId, useState } from "react";
import { Key01 } from "@untitledui/icons";
import { Button } from "@/components/base/buttons/button";
import { Alert } from "@/components/foundations/alert/alert";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/foundations/card/card";
import { useSessionInfo } from "@/lib/auth/client-session";

export function ChangePasswordCard() {
  const session = useSessionInfo();
  const isSandbox = Boolean(session?.isSandbox);
  const rulesId = useId();
  const errId = useId();

  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [showPasswords, setShowPasswords] = useState(false);
  const [touchedNew, setTouchedNew] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const newInvalid = (touchedNew || submitted) && newPassword.length > 0 && newPassword.length < 8;
  const sameAsCurrent =
    (touchedNew || submitted) && newPassword.length >= 8 && newPassword === currentPassword;

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    setSubmitted(true);
    setError(null);
    setSuccess(null);

    if (!currentPassword || newPassword.length < 8) {
      setError("Enter your current password and a new password of at least 8 characters.");
      return;
    }
    if (newPassword === currentPassword) {
      setError("Your new password must be different from your current password.");
      return;
    }

    setBusy(true);
    try {
      const res = await fetch("/api/auth/change-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ currentPassword, newPassword }),
      });
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      if (!res.ok) {
        setError(body?.error ?? "Could not change password.");
        return;
      }
      setCurrentPassword("");
      setNewPassword("");
      setTouchedNew(false);
      setSubmitted(false);
      setSuccess("Password updated successfully.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <CardHeader className="border-b border-[#E4E4E7]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle className="flex items-center gap-2 text-base">
              <Key01 className="size-4 text-brand-secondary" aria-hidden="true" />
              Account password &amp; security
            </CardTitle>
            <CardDescription>
              Update your sign-in password{session?.email ? ` for ${session.email}` : ""}.
            </CardDescription>
          </div>
          {!isSandbox ? (
            <button
              type="button"
              aria-pressed={showPasswords}
              onClick={() => setShowPasswords((v) => !v)}
              className="cursor-pointer border border-[#E4E4E7] bg-[#FAFAF9] px-2.5 py-1 font-mono text-[11px] uppercase tracking-[0.06em] text-[#52525B] hover:border-[#09090B] hover:text-[#09090B]"
            >
              {showPasswords ? "Hide passwords" : "Show passwords"}
            </button>
          ) : null}
        </div>
      </CardHeader>
      <CardContent>
        {isSandbox ? (
          <Alert color="warning">
            You&apos;re exploring a demo sandbox account.{" "}
            <Link href="/signup" className="font-semibold underline">
              Create a full account
            </Link>{" "}
            to set and manage your own password.
          </Alert>
        ) : (
          <form onSubmit={(e) => void onSubmit(e)} className="flex max-w-lg flex-col gap-4" noValidate>
            {error ? <Alert color="error">{error}</Alert> : null}
            {success ? <Alert color="success">{success}</Alert> : null}

            {/* Hidden username field helps browser password managers link password updates */}
            {session?.email ? (
              <input
                type="email"
                name="username"
                autoComplete="username"
                value={session.email}
                readOnly
                tabIndex={-1}
                aria-hidden="true"
                className="sr-only"
              />
            ) : null}

            <div className="flex flex-col gap-1.5">
              <label htmlFor="current-password" className="text-sm font-medium text-[#09090B]">
                Current password
              </label>
              <input
                id="current-password"
                name="current-password"
                type={showPasswords ? "text" : "password"}
                autoComplete="current-password"
                enterKeyHint="next"
                required
                aria-invalid={Boolean(error && !currentPassword)}
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
                className="h-10 w-full rounded-none border border-[#D4D4D8] bg-white px-3 text-sm text-[#09090B] outline-none focus:border-[#09090B]"
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <label htmlFor="new-password" className="text-sm font-medium text-[#09090B]">
                New password
              </label>
              {/* Placed above the input so mobile keyboards / password manager popovers do not cover it */}
              <p id={rulesId} className="font-mono text-[11px] text-[#71717A]">
                At least 8 characters. Use a unique password or your browser&apos;s suggested password.
              </p>
              <input
                id="new-password"
                name="new-password"
                type={showPasswords ? "text" : "password"}
                autoComplete="new-password"
                enterKeyHint="done"
                minLength={8}
                maxLength={72}
                required
                aria-invalid={newInvalid || sameAsCurrent ? "true" : "false"}
                aria-describedby={newInvalid || sameAsCurrent ? `${rulesId} ${errId}` : rulesId}
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                onBlur={() => setTouchedNew(true)}
                className={`h-10 w-full rounded-none border bg-white px-3 text-sm text-[#09090B] outline-none ${
                  newInvalid || sameAsCurrent
                    ? "border-[#D13C2E] bg-[#FBF3F2]"
                    : "border-[#D4D4D8] focus:border-[#09090B]"
                }`}
              />
              {newInvalid || sameAsCurrent ? (
                <p id={errId} className="text-xs text-[#D13C2E]">
                  {sameAsCurrent
                    ? "Error: Choose a password different from your current one."
                    : "Error: Enter at least 8 characters for your new password."}
                </p>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3">
              <Button type="submit" size="sm" isDisabled={busy}>
                {busy ? "Updating password…" : "Update password"}
              </Button>
              <Link
                href="/forgot-password"
                className="font-mono text-xs text-[#52525B] underline hover:text-[#09090B]"
              >
                Forgot current password?
              </Link>
            </div>
          </form>
        )}
      </CardContent>
    </Card>
  );
}
