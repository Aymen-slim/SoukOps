import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdmin } from "@/lib/admin/guard";
import { recordAdminAuditLog } from "@/lib/admin/overview";
import { dispatchPasswordResetEmail } from "@/lib/auth/password-reset";
import { clearMerchantSessionCache } from "@/lib/auth/session";
import { parseUuid } from "@/lib/dashboard/guard";

type IdContext = { params: Promise<{ merchantId: string }> };

const actionSchema = z.object({
  action: z.enum(["pause_ai", "resume_ai", "suspend", "reactivate", "send_password_reset"]),
  reason: z.string().trim().max(240).optional(),
});

export async function POST(request: Request, ctx: IdContext) {
  const { merchantId } = await ctx.params;
  if (!parseUuid(merchantId)) {
    return NextResponse.json({ error: "Invalid merchant ID." }, { status: 400 });
  }
  const gate = await requireAdmin();
  if ("error" in gate) return gate.error;

  const parsed = actionSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Unsupported admin action." }, { status: 400 });
  }

  const { data: merchant, error: mErr } = await gate.supabase
    .from("merchants")
    .select("id, name, slug, owner_user_id, is_sandbox")
    .eq("id", merchantId)
    .maybeSingle();
  if (mErr) return NextResponse.json({ error: mErr.message }, { status: 500 });
  if (!merchant) return NextResponse.json({ error: "Account not found." }, { status: 404 });

  const ownerUserId = (merchant.owner_user_id as string | null) ?? null;
  const isSelf = gate.adminMerchant?.id === merchantId || (ownerUserId && ownerUserId === gate.adminUserId);
  if (isSelf && (parsed.data.action === "suspend" || parsed.data.action === "pause_ai")) {
    return NextResponse.json(
      { error: "You cannot suspend or pause AI on your own administrator account." },
      { status: 400 },
    );
  }

  let ownerEmail: string | null = null;
  if (ownerUserId) {
    const authRes = await gate.supabase.auth.admin.getUserById(ownerUserId).catch(() => null);
    ownerEmail = authRes?.data?.user?.email ?? null;
  }

  const reason = parsed.data.reason?.trim() || null;

  if (parsed.data.action === "send_password_reset") {
    if (!ownerEmail) {
      return NextResponse.json(
        { error: "This workspace has no registered email (sandbox demo account)." },
        { status: 400 },
      );
    }
    const dispatched = await dispatchPasswordResetEmail(ownerEmail, true);
    if (!dispatched.sent) {
      return NextResponse.json(
        { error: dispatched.error ?? "Could not send password reset email." },
        { status: 502 },
      );
    }
    await recordAdminAuditLog(gate.supabase, {
      adminUserId: gate.adminUserId,
      adminEmail: gate.adminEmail,
      action: "send_password_reset",
      targetMerchantId: merchantId,
      targetUserId: ownerUserId,
      targetEmail: ownerEmail,
      targetName: merchant.name as string,
      detail: { via: dispatched.via },
    });
    return NextResponse.json({ ok: true, via: dispatched.via, email: ownerEmail });
  }

  if (parsed.data.action === "pause_ai" || parsed.data.action === "resume_ai") {
    const pause = parsed.data.action === "pause_ai";
    const { error } = await gate.supabase
      .from("merchants")
      .update({ ai_suspended: pause })
      .eq("id", merchantId);
    if (error) {
      const hint = /ai_suspended/i.test(error.message)
        ? " Apply supabase/migrations/0014_admin_and_usage_costs.sql."
        : "";
      return NextResponse.json({ error: `${error.message}${hint}` }, { status: 500 });
    }
    clearMerchantSessionCache();
    await recordAdminAuditLog(gate.supabase, {
      adminUserId: gate.adminUserId,
      adminEmail: gate.adminEmail,
      action: pause ? "pause_ai" : "resume_ai",
      targetMerchantId: merchantId,
      targetUserId: ownerUserId,
      targetEmail: ownerEmail,
      targetName: merchant.name as string,
      reason,
    });
    return NextResponse.json({ ok: true, aiSuspended: pause });
  }

  // suspend | reactivate
  const suspend = parsed.data.action === "suspend";
  const { error } = await gate.supabase
    .from("merchants")
    .update({
      account_status: suspend ? "suspended" : "active",
      ai_suspended: suspend ? true : false,
      suspended_at: suspend ? new Date().toISOString() : null,
      suspended_reason: suspend ? reason : null,
    })
    .eq("id", merchantId);
  if (error) {
    const hint = /account_status/i.test(error.message)
      ? " Apply supabase/migrations/0014_admin_and_usage_costs.sql."
      : "";
    return NextResponse.json({ error: `${error.message}${hint}` }, { status: 500 });
  }

  if (ownerUserId) {
    await gate.supabase.auth.admin
      .updateUserById(ownerUserId, {
        ban_duration: suspend ? "876000h" : "none",
      })
      .catch(() => undefined);
  }

  clearMerchantSessionCache();
  await recordAdminAuditLog(gate.supabase, {
    adminUserId: gate.adminUserId,
    adminEmail: gate.adminEmail,
    action: suspend ? "suspend_account" : "reactivate_account",
    targetMerchantId: merchantId,
    targetUserId: ownerUserId,
    targetEmail: ownerEmail,
    targetName: merchant.name as string,
    reason,
  });

  return NextResponse.json({ ok: true, accountStatus: suspend ? "suspended" : "active" });
}
