import { NextResponse } from "next/server";
import { isAdminEmail } from "@/lib/admin/guard";
import { resolveRequestMerchant, WORKSPACE_MODE_COOKIE, workspaceModeCookieOptions } from "@/lib/auth/session";
import { createClient } from "@/lib/supabase/server";

export async function GET() {
  try {
    const merchant = await resolveRequestMerchant();
    if (!merchant) return NextResponse.json({ authenticated: false, kind: "guest" as const });

    let email: string | null = null;
    if (!merchant.is_sandbox) {
      try {
        const supabase = await createClient();
        const { data } = await supabase.auth.getUser();
        email = data.user?.email ?? null;
      } catch {
        email = null;
      }
    }

    const isAdmin = !merchant.is_sandbox && (Boolean(merchant.is_admin) || isAdminEmail(email));

    const response = NextResponse.json({
      authenticated: true,
      kind: merchant.is_sandbox ? ("sandbox" as const) : ("seller" as const),
      name: merchant.name,
      slug: merchant.slug,
      email,
      isSandbox: merchant.is_sandbox,
      isAdmin,
      accountStatus: merchant.account_status,
      aiSuspended: merchant.ai_suspended,
      suspendedReason: merchant.suspended_reason,
      workspaceMode: merchant.workspace_mode,
      proCategory: merchant.pro_category,
    });
    response.cookies.set(WORKSPACE_MODE_COOKIE, merchant.workspace_mode, workspaceModeCookieOptions());
    return response;
  } catch {
    return NextResponse.json({ authenticated: false, kind: "guest" as const });
  }
}
