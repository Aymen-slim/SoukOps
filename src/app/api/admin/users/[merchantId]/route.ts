import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdmin } from "@/lib/admin/guard";
import { loadAdminUserDetail, parseAdminRange, recordAdminAuditLog } from "@/lib/admin/overview";
import { clearMerchantSessionCache } from "@/lib/auth/session";
import { parseUuid } from "@/lib/dashboard/guard";

type IdContext = { params: Promise<{ merchantId: string }> };

const deleteSchema = z.object({
  confirmText: z.string().trim().min(1).max(160),
  reason: z.string().trim().max(240).optional(),
});

export async function GET(request: Request, ctx: IdContext) {
  const { merchantId } = await ctx.params;
  if (!parseUuid(merchantId)) {
    return NextResponse.json({ error: "Invalid merchant ID." }, { status: 400 });
  }
  const gate = await requireAdmin();
  if ("error" in gate) return gate.error;

  const url = new URL(request.url);
  const range = parseAdminRange(url.searchParams.get("range"));

  try {
    const detail = await loadAdminUserDetail(gate.supabase, merchantId, range);
    if (!detail) {
      return NextResponse.json({ error: "Account not found." }, { status: 404 });
    }
    return NextResponse.json(detail);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Could not load account detail." },
      { status: 500 },
    );
  }
}

export async function DELETE(request: Request, ctx: IdContext) {
  const { merchantId } = await ctx.params;
  if (!parseUuid(merchantId)) {
    return NextResponse.json({ error: "Invalid merchant ID." }, { status: 400 });
  }
  const gate = await requireAdmin();
  if ("error" in gate) return gate.error;

  if (gate.adminMerchant?.id === merchantId) {
    return NextResponse.json(
      { error: "You cannot delete your own administrator account." },
      { status: 400 },
    );
  }

  const parsed = deleteSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Type the user's email or workspace slug to confirm permanent deletion." },
      { status: 400 },
    );
  }

  const { data: merchant, error: mErr } = await gate.supabase
    .from("merchants")
    .select("id, name, slug, owner_user_id, is_sandbox")
    .eq("id", merchantId)
    .maybeSingle();
  if (mErr) return NextResponse.json({ error: mErr.message }, { status: 500 });
  if (!merchant) return NextResponse.json({ error: "Account not found." }, { status: 404 });

  const ownerUserId = (merchant.owner_user_id as string | null) ?? null;
  if (ownerUserId && ownerUserId === gate.adminUserId) {
    return NextResponse.json(
      { error: "You cannot delete your own administrator account." },
      { status: 400 },
    );
  }

  let ownerEmail: string | null = null;
  if (ownerUserId) {
    const authRes = await gate.supabase.auth.admin.getUserById(ownerUserId).catch(() => null);
    ownerEmail = authRes?.data?.user?.email ?? null;
  }

  const expectedMatches = [
    ownerEmail?.toLowerCase(),
    (merchant.slug as string | null)?.toLowerCase(),
    (merchant.name as string | null)?.toLowerCase(),
  ].filter((x): x is string => Boolean(x));

  const typed = parsed.data.confirmText.trim().toLowerCase();
  if (!expectedMatches.includes(typed)) {
    return NextResponse.json(
      {
        error: `Confirmation mismatch. Type "${ownerEmail ?? (merchant.slug as string) ?? (merchant.name as string)}" to permanently delete this account.`,
      },
      { status: 400 },
    );
  }

  // Delete merchant row first (cascades products, orders, conversations, messages, pro_*, shopify_*)
  const { error: delMerchantErr } = await gate.supabase
    .from("merchants")
    .delete()
    .eq("id", merchantId);
  if (delMerchantErr) {
    return NextResponse.json({ error: delMerchantErr.message }, { status: 500 });
  }

  let authDeleted = false;
  if (ownerUserId) {
    const delAuth = await gate.supabase.auth.admin.deleteUser(ownerUserId);
    if (!delAuth.error) authDeleted = true;
  }

  clearMerchantSessionCache();
  await recordAdminAuditLog(gate.supabase, {
    adminUserId: gate.adminUserId,
    adminEmail: gate.adminEmail,
    action: "delete_account",
    targetMerchantId: merchantId,
    targetUserId: ownerUserId,
    targetEmail: ownerEmail,
    targetName: merchant.name as string,
    reason: parsed.data.reason ?? null,
    detail: { slug: merchant.slug, isSandbox: merchant.is_sandbox, authDeleted },
  });

  return NextResponse.json({ ok: true, deletedMerchantId: merchantId, authDeleted });
}
