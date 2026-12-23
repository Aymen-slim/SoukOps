import { NextResponse } from "next/server";
import { z } from "zod";
import { issueRecoveryProof, recoveryCookie, recoveryOptions } from "@/lib/auth/recovery";
import { clearMerchantSessionCache } from "@/lib/auth/session";
import { createClient } from "@/lib/supabase/server";

export async function GET(request: Request) {
  const url = new URL(request.url);
  const params = z.union([
    z.object({ code: z.string().min(1).max(1024) }),
    z.object({ token_hash: z.string().min(10).max(512), type: z.literal("recovery") }),
  ]).safeParse(Object.fromEntries(url.searchParams));
  const redirect = (path: string) => NextResponse.redirect(new URL(path, url.origin), {
    headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
  });
  const expired = "/reset-password?error=link_expired";
  if (!params.success || url.searchParams.has("error") || url.searchParams.has("error_code")) {
    return redirect(expired);
  }

  try {
    const supabase = await createClient();
    let accessToken: string | undefined;
    if ("code" in params.data) {
      const { data, error } = await supabase.auth.exchangeCodeForSession(params.data.code);
      if (error || !("redirectType" in data) || data.redirectType !== "recovery") return redirect(expired);
      accessToken = data.session?.access_token;
    } else {
      const { data, error } = await supabase.auth.verifyOtp(params.data);
      if (error) return redirect(expired);
      accessToken = data.session?.access_token;
    }
    if (!accessToken) return redirect(expired);
    clearMerchantSessionCache();
    const response = redirect("/reset-password");
    response.cookies.set(recoveryCookie, issueRecoveryProof(accessToken), recoveryOptions);
    return response;
  } catch {
    return redirect("/reset-password?error=callback_failed");
  }
}
