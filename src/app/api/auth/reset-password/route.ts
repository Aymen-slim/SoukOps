import { NextResponse, type NextRequest } from "next/server";
import { recoveryCookie, recoveryOptions, validRecoveryProof } from "@/lib/auth/recovery";
import { z } from "zod";
import { clearMerchantSessionCache } from "@/lib/auth/session";
import { createClient } from "@/lib/supabase/server";

const bodySchema = z.object({
  newPassword: z.string().min(8, "Password must be at least 8 characters.").max(72),
  tokenHash: z.string().trim().min(10).max(512).optional(),
});

export async function POST(request: NextRequest) {
  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "Password must be at least 8 characters." },
      { status: 400 },
    );
  }

  let supabase: Awaited<ReturnType<typeof createClient>>;
  try {
    supabase = await createClient();
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Supabase is not configured." },
      { status: 500 },
    );
  }

  if (parsed.data.tokenHash) {
    const verified = await supabase.auth.verifyOtp({
      token_hash: parsed.data.tokenHash,
      type: "recovery",
    });
    if (verified.error || !verified.data.session) {
      return NextResponse.json(
        { error: "This password reset link is invalid or has expired. Request a new one." },
        { status: 400 },
      );
    }
  } else {
    const proof = request.cookies.get(recoveryCookie)?.value;
    const { data } = await supabase.auth.getSession();
    if (!validRecoveryProof(proof, data.session?.access_token)) {
      return NextResponse.json(
        { error: "Open a fresh password reset link in the browser where you requested it." },
        { status: 401 },
      );
    }
  }

  const { data: userRes, error: userErr } = await supabase.auth.getUser();
  if (userErr || !userRes.user) {
    return NextResponse.json(
      { error: "Your reset session has expired. Request a fresh password reset link." },
      { status: 401 },
    );
  }

  const updated = await supabase.auth.updateUser({ password: parsed.data.newPassword });
  if (updated.error) {
    return NextResponse.json(
      { error: updated.error.message || "Could not update password." },
      { status: 400 },
    );
  }

  // Sign out cleanly so the user logs in fresh with their new password.
  await supabase.auth.signOut().catch(() => undefined);
  clearMerchantSessionCache();
  const response = NextResponse.json({ ok: true });
  response.cookies.set(recoveryCookie, "", { ...recoveryOptions, maxAge: 0 });
  return response;
}
