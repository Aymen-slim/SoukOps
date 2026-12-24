import { getServerEnv } from "@/lib/env";
import { isAdminEmail } from "./guard";
import type { createAdminClient } from "@/lib/supabase/admin";
import { computeAiCallCostMicros, classifyAiEventBucket } from "./cost-pricing";
import {
  type Account,
  type Bill,
  type Filters,
  filters,
  period,
  dateKey,
  selectAccounts,
  defaults,
} from "./console";
export type Db = ReturnType<typeof createAdminClient>;
type Row = Record<string, string>;
type Point = {
  provider: string;
  model: string;
  task: string;
  calls: number;
  cost: number;
  flat: number;
  tokens: number;
  errors: number;
  unassigned: number;
  demo: number;
};
export type Diagnostic = { when: string; step: string; provider: string; latency: number | null; ok: boolean };
export type Audit = {
  id: string;
  created_at: string;
  admin_email: string;
  action: string;
  target_name: string;
  outcome?: string;
  target_merchant_id: string;
};
export type Report = Awaited<ReturnType<typeof report>>;

// Fetch only non-content fields. Stable ordering avoids repeating rows at a page boundary.
async function rows(
  db: Db,
  table: string,
  fields: string,
  options: { start?: string; end?: string; optional?: boolean; key?: string } = {},
) {
  const result: Row[] = [];
  for (let i = 0; ;) {
    let q = db
      .from(table)
      .select(fields, { count: "exact" })
      .order(options.key ?? "id");
    if (table === "property_listings") q = q.order("reference");
    if (options.start) q = q.gte("created_at", options.start + "T00:00:00+01:00");
    if (options.end) q = q.lt("created_at", dateKey(Date.parse(options.end) + 86400000) + "T00:00:00+01:00");
    const { data, error, count } = await q.range(i, i + 999);
    if (error) {
      if (options.optional && ["42P01", "PGRST205"].includes(error.code)) return result;
      throw new Error("Cannot load " + table + " " + error.code);
    }
    if (!data?.length) return result;
    result.push(...(data as unknown as Row[]));
    i += data.length;
    if (count !== null && i >= count) return result;
  }
}
async function owners(db: Db) {
  const result = new Map<string, { email?: string; last_sign_in_at?: string }>();
  for (let page = 1; ; page++) {
    const { data, error } = await db.auth.admin.listUsers({ page, perPage: 200 });
    if (error) throw new Error("Cannot load logins");
    for (const u of data.users) result.set(u.id, { email: u.email, last_sign_in_at: u.last_sign_in_at });
    if (data.users.length < 200) return result;
  }
}
export async function report(db: Db, actor: string, f: Filters = defaults, page = 1, focus = "", ids?: string[]) {
  const rate = getServerEnv().USD_TO_TND_RATE || 3.1;
  const window = period(f);
  const { error: probe } = await db.from("admin_recycle").select("merchant_id").limit(1);
  const ready = !probe;
  const reviews = ready
    ? await rows(db, "admin_recovery_reviews", "merchant_id,removed_at,restored_at,dismissed", {
        key: "merchant_id",
      })
    : [];
  const reviewStart = reviews
    .filter((r) => !r.dismissed)
    .map((r) => dateKey(Date.parse(r.removed_at)))
    .sort()[0];
  const [
    merchants,
    auth,
    convos,
    orders,
    products,
    listings,
    appointments,
    msgs,
    ai,
    shopify,
    bin,
    history,
    views,
    bills,
  ] = await Promise.all([
    rows(
      db,
      "merchants",
      "id,name,owner_user_id,workspace_mode,pro_category,is_sandbox,is_admin,account_status,ai_suspended,whatsapp_phone_number_id,messenger_page_id,instagram_business_id,created_at" +
        (ready ? ",admin_revision" : ""),
    ),
    owners(db),
    rows(db, "conversations", "id,merchant_id"),
    rows(db, "orders", "id,merchant_id,status,total_millimes,created_at"),
    rows(db, "products", "id,merchant_id"),
    rows(db, "property_listings", "merchant_id,reference", { key: "merchant_id" }),
    rows(db, "workspace_calendar_events", "id,merchant_id,event_type,status,start_at,end_at,created_at"),
    rows(db, "messages", "id,conversation_id,direction,created_at,delivery_status", {
      start: reviewStart && reviewStart < window.start ? reviewStart : window.start,
      end: reviewStart ? undefined : window.end,
    }),
    rows(
      db,
      "agent_events",
      "id,merchant_id,conversation_id,provider,model,kind,created_at,input_tokens,output_tokens,latency_ms,cost_usd_micros,ok",
      window,
    ),
    rows(db, "shopify_connections", "merchant_id", { key: "merchant_id", optional: true }),
    ready ? rows(db, "admin_recycle", "merchant_id,expires_at,failure,claimed_at", { key: "merchant_id" }) : [],

    rows(
      db,
      "admin_audit_logs",
      "id,created_at,admin_email,action,target_name,target_merchant_id,outcome:detail->>outcome",
    ),
    ready ? db.from("admin_searches").select("id,name,criteria").eq("owner_id", actor).order("name") : null,
    ready
      ? rows(db, "admin_bills", "id,provider,scope,from_date,through_date,currency,amount,source,updated_at")
      : [],
  ]);
  const recycled = new Map(bin.map((b) => [b.merchant_id, b]));
  const recovering = new Map(reviews.filter((r) => !r.dismissed).map((r) => [r.merchant_id, r]));
  const accounts = new Map<string, Account>();
  const shops = new Set(shopify.map((r) => r.merchant_id));
  for (const m of merchants) {
    const user = auth.get(m.owner_user_id),
      deleted = recycled.get(m.id);
    accounts.set(m.id, {
      id: m.id,
      version: Number(m.admin_revision ?? 0),
      name: m.name,
      email: user?.email ?? "",
      joined: m.created_at,
      login: user?.last_sign_in_at ?? "",
      type: m.workspace_mode === "pro" ? m.pro_category || "custom" : "shop",
      role:
        m.is_admin || isAdminEmail(user?.email) || m.owner_user_id === actor
          ? "admin"
          : m.is_sandbox
            ? "demo"
            : "regular",
      state: deleted ? "bin" : m.account_status,
      paused: Boolean(m.ai_suspended),
      expires: deleted?.expires_at ?? "",
      failure: deleted?.failure || (deleted?.claimed_at ? "Cleanup pending" : ""),
      channels: [
        m.whatsapp_phone_number_id && "whatsapp",
        m.instagram_business_id && "instagram",
        m.messenger_page_id && "messenger",
        shops.has(m.id) ? "shopify" : "",
      ].filter(Boolean),
      messages: 0,
      orders: 0,
      bookings: 0,
      upcoming: 0,
      open: 0,
      transit: 0,
      products: 0,
      listings: 0,
      gmv: 0,
      calls: 0,
      errors: 0,
      failed: 0,
      cost: 0,
      tokens: 0,
      missed: 0,
      conflicts: 0,
    });
  }
  const inPeriod = (d: string) => {
    const k = dateKey(Date.parse(d));
    return k >= window.start && k <= window.end;
  };
  for (const o of orders) {
    const u = accounts.get(o.merchant_id);
    if (!u || o.status === "CANCELLED") continue;
    if (inPeriod(o.created_at)) {
      u.orders++;
      u.gmv += Number(o.total_millimes);
    }
    if (["CONFIRMED_BY_BUYER", "APPROVED", "WAYBILL_CREATED", "SHIPPED"].includes(o.status)) u.open++;
    if (o.status === "SHIPPED") u.transit++;
  }
  for (const p of products) {
    const u = accounts.get(p.merchant_id);
    if (u) u.products++;
  }
  for (const p of listings) {
    const u = accounts.get(p.merchant_id);
    if (u) u.listings++;
  }
  const lastEnd = new Map<string, number>();
  for (const e of appointments.sort((a, b) => a.start_at.localeCompare(b.start_at))) {
    const u = accounts.get(e.merchant_id);
    if (!u || e.status === "cancelled" || e.event_type === "reminder") continue;
    const isBooking = !["blocked", "external_google"].includes(e.event_type);
    if (isBooking && inPeriod(e.created_at)) u.bookings++;
    if (Date.parse(e.end_at) > Date.now()) {
      if (isBooking) u.upcoming++;
      if ((lastEnd.get(u.id) ?? 0) > Date.parse(e.start_at)) u.conflicts++;
      lastEnd.set(u.id, Math.max(lastEnd.get(u.id) ?? 0, Date.parse(e.end_at)));
    }
  }
  const ownersByConv = new Map(convos.map((c) => [c.id, c.merchant_id]));
  const diagnostics: Diagnostic[] = [];
  const missed = new Set<string>();
  for (const m of msgs) {
    const u = accounts.get(ownersByConv.get(m.conversation_id) ?? "");
    if (!u) continue;
    const rev = recovering.get(u.id);
    if (
      rev &&
      m.direction === "in" &&
      m.created_at >= rev.removed_at &&
      m.created_at <= rev.restored_at &&
      !missed.has(m.conversation_id)
    ) {
      missed.add(m.conversation_id);
      u.missed++;
    }
    if (!inPeriod(m.created_at)) continue;
    u.messages++;
    if (m.delivery_status === "failed") {
      u.failed++;
      if (focus === u.id)
        diagnostics.push({ when: m.created_at, provider: "whatsapp", step: "Delivery", ok: false, latency: null });
    }
  }
  const contributors = new Map<
    string,
    { provider: string; id: string; name: string; cost: number; calls: number }
  >();
  const summary = new Map<string, Point>(),
    daily = new Map<string, number>();
  for (const e of ai) {
    const provider = e.provider,
      model = /^[a-z0-9._:/-]{1,100}$/i.test(e.model ?? "") ? e.model : "unknown",
      task = classifyAiEventBucket(e.kind, provider);

    const u = accounts.get(e.merchant_id || ownersByConv.get(e.conversation_id) || "");
    if (e.kind === "channel.send_issue" && u) {
      u.failed++;
      if (focus === u.id)
        diagnostics.push({
          when: e.created_at,
          provider: "Channel",
          step: "Send issue",
          ok: false,
          latency: null,
        });
    }
    if (!provider || !task || !e.model || !/^[a-z0-9_-]{1,40}$/i.test(provider)) continue;
    const inputTokens = Number(e.input_tokens ?? 0),
      outputTokens = Number(e.output_tokens ?? 0),
      tokens = inputTokens + outputTokens;
    const ok = e.ok !== null ? Boolean(e.ok) : true;
    const cost =
      e.cost_usd_micros != null
        ? Number(e.cost_usd_micros)
        : computeAiCallCostMicros({ provider, model, kind: e.kind, inputTokens, outputTokens, ok });
    if (u) {
      u.calls++;
      u.cost += cost;
      u.tokens += tokens;
      if (!ok) u.errors++;
    }
    if (focus && u?.id !== focus) continue;
    if (focus)
      diagnostics.push({
        when: e.created_at,
        provider,
        step: task,
        latency: e.latency_ms == null ? null : Number(e.latency_ms),
        ok,
      });
    if (u && !focus) {
      const key = provider + ":" + u.id;
      const c = contributors.get(key) ?? { provider, id: u.id, name: u.name, cost: 0, calls: 0 };
      c.cost += cost;
      c.calls++;
      contributors.set(key, c);
    }
    const day = dateKey(Date.parse(e.created_at));
    daily.set(day, (daily.get(day) ?? 0) + cost);
    const key = JSON.stringify([provider, model, task]);
    const line = summary.get(key) ?? {
      provider,
      model,
      task,
      calls: 0,
      cost: 0,
      flat: 0,
      tokens: 0,
      errors: 0,
      unassigned: 0,
      demo: 0,
    };
    line.calls++;
    line.cost += cost;
    line.tokens += tokens;
    if (!ok) line.errors++;
    if (!tokens && ok) line.flat++;
    if (!u) line.unassigned += cost;
    else if (u.role === "demo") line.demo += cost;
    summary.set(key, line);
  }
  const all = [...accounts.values()];
  const matches = ids ? all.filter((u) => ids.includes(u.id)) : selectAccounts(all, f, rate);
  const size = 15,
    current = Math.max(1, Math.min(page, Math.ceil(matches.length / size)));
  const audit = (history as unknown as Audit[])
    .filter((e) => !focus || e.target_merchant_id === focus)
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  return {
    contributors: [...contributors.values()].sort((a, b) => b.cost - a.cost),
    ready,
    rate,
    window,
    counts: {
      total: all.length - bin.length,
      active: all.filter((u) => u.state === "active").length,
      paused: all.filter((u) => u.state === "active" && u.paused).length,
      suspended: all.filter((u) => u.state === "suspended").length,
      bin: bin.length,
    },
    users: ids ? matches : matches.slice((current - 1) * size, current * size),
    size,
    page: current,
    total: matches.length,
    selected: accounts.get(focus) ?? null,
    audit: audit.slice(0, 200),
    usage: [...summary.values()].sort((a, b) => b.cost - a.cost),
    daily: [...daily.entries()].sort(([a], [b]) => a.localeCompare(b)),
    diagnostics: diagnostics.sort((a, b) => b.when.localeCompare(a.when)).slice(0, 50),
    views: (views?.data ?? []).flatMap((v) => {
      const parsed = filters.safeParse(v.criteria);
      return parsed.success ? [{ id: v.id as string, name: v.name as string, criteria: parsed.data }] : [];
    }),
    bills: focus ? [] : (bills as unknown as Bill[]),
  };
}
