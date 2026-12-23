import { NextResponse } from "next/server";
import { z } from "zod";
import { dispatchPasswordResetEmail } from "@/lib/auth/password-reset";

const bodySchema = z.object({
  email: z.string().trim().email().max(160),
});

const GENERIC_SUCCESS_MESSAGE =
  "If an account exists for that email address, we've sent a password reset link.";

export async function POST(request: Request) {
  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Enter a valid email address." }, { status: 400 });
  }

  // Always return a generic 200 response to prevent account email enumeration.
  await dispatchPasswordResetEmail(parsed.data.email).catch((err) => {
    console.warn("[auth/forgot-password]", err instanceof Error ? err.message : err);
  });

  return NextResponse.json({
    ok: true,
    message: GENERIC_SUCCESS_MESSAGE,
  });
}
