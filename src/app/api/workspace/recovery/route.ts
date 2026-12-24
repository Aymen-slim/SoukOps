import { z } from "zod";
import { requireMerchant } from "@/lib/dashboard/guard";

export async function GET() {
  const gate = await requireMerchant();
  if ("error" in gate) return gate.error;
  const { merchant, supabase: db } = gate;
  const id = merchant.id;
  const review = await db
    .from("admin_recovery_reviews")
    .select("removed_at,restored_at")
    .eq("merchant_id", id)
    .eq("dismissed", false)
    .maybeSingle();
  if (review.error) return new Response(null, { status: 503 });
  if (!review.data) return new Response(null, { status: 204 });
  const { removed_at, restored_at } = review.data;
  const [orders, calendar, messages] = await Promise.all([
    db
      .from("orders")
      .select("id,status")
      .eq("merchant_id", id)
      .in("status", ["CONFIRMED_BY_BUYER", "APPROVED", "WAYBILL_CREATED", "SHIPPED"])
      .order("created_at"),
    db
      .from("workspace_calendar_events")
      .select("id,start_at,end_at,event_type")
      .eq("merchant_id", id)
      .neq("status", "cancelled")
      .neq("event_type", "reminder")
      .gte("end_at", removed_at)
      .order("start_at"),
    db
      .from("messages")
      .select("conversation_id,created_at,conversations!inner(merchant_id)")
      .eq("conversations.merchant_id", id)
      .eq("direction", "in")
      .gte("created_at", removed_at)
      .lte("created_at", restored_at)
      .order("created_at", { ascending: false }),
  ]);
  if (!orders.data || !calendar.data || !messages.data) return new Response(null, { status: 503 });
  const items: { title: string; href: string }[] = [];
  const pro = merchant.workspace_mode === "pro";
  const seen = new Set<string>();
  for (const m of messages.data) {
    if (seen.has(m.conversation_id)) continue;
    seen.add(m.conversation_id);
    items.push({
      title: "Conversation · " + m.conversation_id.slice(0, 8),
      href: (pro ? "/pro/inbox" : "/dashboard/conversations") + "?open=" + m.conversation_id,
    });
  }
  for (const o of orders.data)
    items.push({
      title: "Order " + o.id.slice(0, 8) + " · " + o.status.replaceAll("_", " "),
      href: "/dashboard/orders/" + o.id,
    });
  let last = 0;
  for (const event of calendar.data) {
    const start = Date.parse(event.start_at);
    const missed = start <= Date.parse(restored_at) && !["blocked", "external_google"].includes(event.event_type);
    if (missed || start < last)
      items.push({
        title:
          (missed ? "Missed event" : "Calendar overlap") +
          " · " +
          new Date(start).toLocaleString("en-GB", { timeZone: "Africa/Tunis" }),
        href: pro ? "/pro/calendar" : "/dashboard/calendar",
      });
    last = Math.max(last, Date.parse(event.end_at));
  }
  return Response.json(
    { items, restored_at, limited: [orders, calendar, messages].some((x) => x.data?.length === 1000) },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}
export async function POST(request: Request) {
  const gate = await requireMerchant();
  if ("error" in gate) return gate.error;
  const result = z
    .object({ restored_at: z.iso.datetime({ offset: true }) })
    .safeParse(await request.json().catch(() => null));
  if (!result.success || !request.headers.get("content-type")?.includes("application/json"))
    return new Response(null, { status: 400 });
  const { error } = await gate.supabase
    .from("admin_recovery_reviews")
    .update({ dismissed: true })
    .eq("merchant_id", gate.merchant.id)
    .eq("restored_at", result.data.restored_at)
    .select("merchant_id")
    .single();
  return new Response(null, { status: error ? 409 : 204 });
}
