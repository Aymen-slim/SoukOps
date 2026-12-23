import { NextResponse } from "next/server";
import { z } from "zod";
import { clearMerchantSessionCache, resolveRequestMerchant } from "@/lib/auth/session";
import { createClient } from "@/lib/supabase/server";

const bodySchema = z
  .object({
    currentPassword: z.string().min(1, "Enter your current password.").max(72),
    newPassword: z.string().min(8, "New password must be at least 8 characters.").max(72),
  })
  .refine((val) => val.newPassword !== val.currentPassword, {
    message: "New password must be different from your current password.",
  });

export async function POST(request: Request) {
  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "Check your current and new passwords." },
      { status: 400 },
    );
  }

  const merchant = await resolveRequestMerchant().catch(() => null);
  if (merchant?.is_sandbox) {
    return NextResponse.json(
      { error: "Demo sandbox accounts do not have a password. Create a full account first." },
      { status: 403 },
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

  const { data: userRes, error: userErr } = await supabase.auth.getUser();
  if (userErr || !userRes.user?.email) {
    return NextResponse.json({ error: "Sign in to change your password." }, { status: 401 });
  }

  // Verify the current password before allowing any credential change.
  const verify = await supabase.auth.signInWithPassword({
    email: userRes.user.email,
    password: parsed.data.currentPassword,
  });
  if (verify.error) {
    return NextResponse.json({ error: "Current password is incorrect." }, { status: 400 });
  }

  const updated = await supabase.auth.updateUser({ password: parsed.data.newPassword });
  if (updated.error) {
    return NextResponse.json(
      { error: updated.error.message || "Could not update password." },
      { status: 400 },
    );
  }

  clearMerchantSessionCache();
  return NextResponse.json({ ok: true });
}
