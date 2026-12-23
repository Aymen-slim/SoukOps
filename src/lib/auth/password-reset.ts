import { getServerEnv } from "@/lib/env";
import { resetOrigin } from "@/lib/auth/recovery";
import { sendEmailAlert } from "@/lib/pro/notify";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";

export interface PasswordResetDispatchResult {
  sent: boolean;
  via: "resend" | "supabase" | "none";
  error?: string;
}

/**
 * Dispatches a password recovery link for `email`.
 * - When `RESEND_API_KEY` is configured: generates a one-time Supabase recovery
 *   `hashed_token` via `auth.admin.generateLink` and emails a direct cross-device
 *   link to `${APP_BASE_URL}/reset-password?token_hash=...&type=recovery` via Resend.
 * - Otherwise: falls back to Supabase Auth's built-in `resetPasswordForEmail`
 *   targeting the site's fixed /auth/callback route.
 */
export async function dispatchPasswordResetEmail(
  rawEmail: string,
  initiatedByAdmin = false,
): Promise<PasswordResetDispatchResult> {
  const email = rawEmail.trim().toLowerCase();
  const env = getServerEnv();
  const baseUrl = resetOrigin(env.APP_BASE_URL);

  if (env.RESEND_API_KEY) {
    try {
      const admin = createAdminClient();
      const generated = await admin.auth.admin.generateLink({
        type: "recovery",
        email,
        options: {
          redirectTo: `${baseUrl}/auth/callback`,
        },
      });
      if (generated.error || !generated.data?.properties?.hashed_token) {
        return {
          sent: false,
          via: "none",
          error: generated.error?.message ?? "No recovery token generated",
        };
      }
      const tokenHash = generated.data.properties.hashed_token;
      const resetUrl = `${baseUrl}/reset-password?token_hash=${encodeURIComponent(tokenHash)}&type=recovery`;
      const subject = "Reset your Wassalha password";
      const text = [
        "Hi,",
        "",
        "We received a request to reset your Wassalha password.",
        `Open this one-time link to choose a new password:`,
        resetUrl,
        "",
        "If you did not request a password reset, you can safely ignore this email.",
        "",
        "— Wassalha Security",
      ].join("\n");
      await sendEmailAlert(email, subject, text);
      return { sent: true, via: "resend" };
    } catch (err) {
      return {
        sent: false,
        via: "none",
        error: err instanceof Error ? err.message : "Failed to send reset email",
      };
    }
  }

  // Supabase PKCE binds the link to the browser requesting it.
  if (initiatedByAdmin) {
    return { sent: false, via: "none", error: `Ask the user to request a link at ${baseUrl}/forgot-password in their own browser.` };
  }
  try {
    const supabase = await createClient();
    const res = await supabase.auth.resetPasswordForEmail(email, {
      redirectTo: `${baseUrl}/auth/callback`,
    });
    if (res.error) {
      return { sent: false, via: "none", error: res.error.message };
    }
    return { sent: true, via: "supabase" };
  } catch (err) {
    return {
      sent: false,
      via: "none",
      error: err instanceof Error ? err.message : "Failed to request reset",
    };
  }
}
