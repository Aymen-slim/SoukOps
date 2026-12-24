import { NextResponse } from "next/server";
import { requireMerchant } from "@/lib/dashboard/guard";
import { approveOrder } from "@/lib/couriers/dispatch";
import { parseUuid } from "@/lib/dashboard/guard";

export async function POST(_request: Request, ctx: RouteContext<"/api/orders/[id]/approve">) {
  const { id } = await ctx.params;
  if (!parseUuid(id)) return NextResponse.json({ error: "identifiant invalide" }, { status: 400 });
  const gate=await requireMerchant(); if("error" in gate)return gate.error;
  const {merchant,supabase}=gate;
  const order=await supabase.from("orders").select("id").eq("id",id).eq("merchant_id",merchant.id).maybeSingle();
  if(!order.data)return NextResponse.json({error:"Order unavailable"},{status:404});
  const result = await approveOrder(id);
  if (!result.ok) return NextResponse.json({ error: result.reason }, { status: result.status });
  return NextResponse.json(result);
}
