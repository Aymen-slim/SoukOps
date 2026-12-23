import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/admin/guard";
import { loadAdminOverview, parseAdminRange } from "@/lib/admin/overview";

export async function GET(request: Request) {
  const gate = await requireAdmin();
  if ("error" in gate) return gate.error;

  const url = new URL(request.url);
  const range = parseAdminRange(url.searchParams.get("range"));

  try {
    const overview = await loadAdminOverview(gate.supabase, range);
    return NextResponse.json({
      adminEmail: gate.adminEmail,
      adminMerchantId: gate.adminMerchant?.id ?? null,
      ...overview,
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Could not load platform overview." },
      { status: 500 },
    );
  }
}
