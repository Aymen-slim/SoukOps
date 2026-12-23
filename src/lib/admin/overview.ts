import { getServerEnv } from "@/lib/env";
import type { ProCategory, WorkspaceMode } from "@/lib/pro/types";
import type { createAdminClient } from "@/lib/supabase/admin";
import {
  classifyAiEventBucket,
  computeAiCallCostMicros,
  usdMicrosToTndMillimes,
} from "./cost-pricing";
import { isAdminEmail } from "./guard";

type AdminDb = ReturnType<typeof createAdminClient>;

export type AdminRange = "7d" | "30d" | "all";

export interface AdminUserSummary {
  merchantId: string;
  userId: string | null;
  email: string | null;
  name: string;
  slug: string | null;
  workspaceMode: WorkspaceMode;
  proCategory: ProCategory | null;
  isSandbox: boolean;
  isAdmin: boolean;
  accountStatus: "active" | "suspended";
  aiSuspended: boolean;
  suspendedAt: string | null;
  suspendedReason: string | null;
  createdAt: string;
  lastSignInAt: string | null;
  channels: string[];
  usage: {
    aiCalls: number;
    llmCalls: number;
    asrCalls: number;
    visionCalls: number;
    embedCalls: number;
    imageCalls: number;
    inputTokens: number;
    outputTokens: number;
    costUsdMicros: number;
    costTndMillimes: number;
    conversations: number;
    messages: number;
    orders: number;
    products: number;
    gmvMillimes: number;
  };
}

export interface AdminAuditLogRow {
  id: string;
  admin_user_id: string | null;
  admin_email: string;
  action: string;
  target_merchant_id: string | null;
  target_user_id: string | null;
  target_email: string | null;
  target_name: string | null;
  reason: string | null;
  detail: Record<string, unknown>;
  created_at: string;
}

export interface AdminOverviewPayload {
  range: AdminRange;
  usdToTndRate: number;
  totals: {
    totalAccounts: number;
    ecommerceAccounts: number;
    proAccounts: number;
    sandboxAccounts: number;
    activeAccounts: number;
    aiPausedAccounts: number;
    suspendedAccounts: number;
    aiCalls: number;
    inputTokens: number;
    outputTokens: number;
    costUsdMicros: number;
    costTndMillimes: number;
    orders: number;
    messages: number;
    gmvMillimes: number;
  };
  costByProvider: Array<{
    provider: string;
    calls: number;
    costUsdMicros: number;
    costTndMillimes: number;
  }>;
  costByBucket: Array<{
    bucket: string;
    calls: number;
    costUsdMicros: number;
  }>;
  users: AdminUserSummary[];
  auditLogs: AdminAuditLogRow[];
}

export interface AdminUserDetailPayload {
  user: AdminUserSummary;
  modelBreakdown: Array<{
    provider: string;
    model: string;
    calls: number;
    inputTokens: number;
    outputTokens: number;
    costUsdMicros: number;
    costTndMillimes: number;
  }>;
  recentEvents: Array<{
    id: string;
    kind: string;
    provider: string | null;
    model: string | null;
    latencyMs: number | null;
    ok: boolean;
    inputTokens: number | null;
    outputTokens: number | null;
    costUsdMicros: number;
    createdAt: string;
  }>;
}

export function parseAdminRange(raw: string | null | undefined): AdminRange {
  if (raw === "7d" || raw === "30d" || raw === "all") return raw;
  return "30d";
}

function rangeCutoffIso(range: AdminRange): string | null {
  if (range === "all") return null;
  const days = range === "7d" ? 7 : 30;
  return new Date(Date.now() - days * 86_400_000).toISOString();
}

async function listAllAuthUsers(
  supabase: AdminDb,
): Promise<Map<string, { email: string | null; lastSignInAt: string | null; bannedUntil: string | null }>> {
  const map = new Map<string, { email: string | null; lastSignInAt: string | null; bannedUntil: string | null }>();
  try {
    let page = 1;
    while (page <= 5) {
      const { data, error } = await supabase.auth.admin.listUsers({ page, perPage: 200 });
      if (error || !data?.users?.length) break;
      for (const u of data.users) {
        map.set(u.id, {
          email: u.email ?? null,
          lastSignInAt: u.last_sign_in_at ?? null,
          bannedUntil: (u as { banned_until?: string | null }).banned_until ?? null,
        });
      }
      if (data.users.length < 200) break;
      page += 1;
    }
  } catch {
    // Non-fatal if auth admin API is unreachable during offline tests.
  }
  return map;
}

async function fetchMerchants(supabase: AdminDb): Promise<Array<Record<string, unknown>>> {
  const fullCols =
    "id, name, slug, owner_user_id, workspace_mode, pro_category, is_sandbox, is_admin, account_status, ai_suspended, suspended_at, suspended_reason, whatsapp_phone_number_id, messenger_page_id, instagram_business_id, created_at";
  const midCols =
    "id, name, slug, owner_user_id, workspace_mode, pro_category, is_sandbox, whatsapp_phone_number_id, messenger_page_id, instagram_business_id, created_at";
  const basicCols = "id, name, created_at";

  for (const cols of [fullCols, midCols, basicCols]) {
    const res = await supabase.from("merchants").select(cols).order("created_at", { ascending: false }).limit(500);
    if (!res.error) return (res.data ?? []) as unknown as Array<Record<string, unknown>>;
  }
  return [];
}

async function fetchAgentEvents(
  supabase: AdminDb,
  cutoffIso: string | null,
): Promise<Array<Record<string, unknown>>> {
  const richCols =
    "id, merchant_id, conversation_id, kind, model, provider, latency_ms, ok, input_tokens, output_tokens, cost_usd_micros, created_at";
  const legacyCols = "id, conversation_id, kind, model, provider, latency_ms, ok, created_at";

  for (const cols of [richCols, legacyCols]) {
    let q = supabase.from("agent_events").select(cols).order("created_at", { ascending: false }).limit(8000);
    if (cutoffIso) q = q.gte("created_at", cutoffIso);
    const res = await q;
    if (!res.error) return (res.data ?? []) as unknown as Array<Record<string, unknown>>;
    if (!/merchant_id|input_tokens|output_tokens|cost_usd_micros/i.test(res.error.message)) break;
  }
  return [];
}

export async function loadAdminOverview(
  supabase: AdminDb,
  range: AdminRange = "30d",
): Promise<AdminOverviewPayload> {
  const usdToTndRate = getServerEnv().USD_TO_TND_RATE || 3.1;
  const cutoffIso = rangeCutoffIso(range);

  const [
    authUsers,
    merchantRows,
    convRes,
    ordersRes,
    productsRes,
    shopifyRes,
    events,
    auditRes,
  ] = await Promise.all([
    listAllAuthUsers(supabase),
    fetchMerchants(supabase),
    supabase.from("conversations").select("id, merchant_id").limit(10_000),
    (() => {
      let q = supabase
        .from("orders")
        .select("id, merchant_id, status, total_millimes, created_at")
        .neq("status", "CANCELLED")
        .limit(5000);
      if (cutoffIso) q = q.gte("created_at", cutoffIso);
      return q;
    })(),
    supabase.from("products").select("id, merchant_id").limit(5000),
    supabase.from("shopify_connections").select("merchant_id, mode").limit(500),
    fetchAgentEvents(supabase, cutoffIso),
    supabase.from("admin_audit_logs").select("*").order("created_at", { ascending: false }).limit(40),
  ]);

  // Count messages per conversation in range
  const convToMerchant = new Map<string, string>();
  const convCountByMerchant = new Map<string, number>();
  for (const row of convRes.data ?? []) {
    const cid = row.id as string;
    const mid = row.merchant_id as string;
    convToMerchant.set(cid, mid);
    convCountByMerchant.set(mid, (convCountByMerchant.get(mid) ?? 0) + 1);
  }

  let msgQuery = supabase.from("messages").select("conversation_id").limit(15_000);
  if (cutoffIso) msgQuery = msgQuery.gte("created_at", cutoffIso);
  const msgRes = await msgQuery;
  const msgCountByMerchant = new Map<string, number>();
  for (const m of msgRes.data ?? []) {
    const mid = convToMerchant.get(m.conversation_id as string);
    if (mid) msgCountByMerchant.set(mid, (msgCountByMerchant.get(mid) ?? 0) + 1);
  }

  const orderCountByMerchant = new Map<string, number>();
  const gmvByMerchant = new Map<string, number>();
  for (const o of ordersRes.data ?? []) {
    const mid = o.merchant_id as string;
    orderCountByMerchant.set(mid, (orderCountByMerchant.get(mid) ?? 0) + 1);
    gmvByMerchant.set(mid, (gmvByMerchant.get(mid) ?? 0) + ((o.total_millimes as number) || 0));
  }

  const productCountByMerchant = new Map<string, number>();
  for (const p of productsRes.data ?? []) {
    const mid = p.merchant_id as string;
    productCountByMerchant.set(mid, (productCountByMerchant.get(mid) ?? 0) + 1);
  }

  const shopifyConnectedSet = new Set<string>();
  if (!shopifyRes.error) {
    for (const s of shopifyRes.data ?? []) {
      shopifyConnectedSet.add(s.merchant_id as string);
    }
  }

  // Per-merchant AI usage & cost accumulation
  const usageByMerchant = new Map<
    string,
    {
      aiCalls: number;
      llmCalls: number;
      asrCalls: number;
      visionCalls: number;
      embedCalls: number;
      imageCalls: number;
      inputTokens: number;
      outputTokens: number;
      costUsdMicros: number;
    }
  >();
  const providerTotals = new Map<string, { calls: number; costUsdMicros: number }>();
  const bucketTotals = new Map<string, { calls: number; costUsdMicros: number }>();

  for (const ev of events) {
    const kind = (ev.kind as string | null) ?? "";
    const provider = (ev.provider as string | null) ?? null;
    const bucket = classifyAiEventBucket(kind, provider);
    if (!bucket) continue;

    const mid =
      (ev.merchant_id as string | null) ??
      (ev.conversation_id ? (convToMerchant.get(ev.conversation_id as string) ?? null) : null);

    const inTok = typeof ev.input_tokens === "number" ? ev.input_tokens : 0;
    const outTok = typeof ev.output_tokens === "number" ? ev.output_tokens : 0;
    const storedCost = typeof ev.cost_usd_micros === "number" ? ev.cost_usd_micros : null;
    const cost =
      storedCost ??
      computeAiCallCostMicros({
        provider,
        model: (ev.model as string | null) ?? null,
        kind,
        inputTokens: inTok,
        outputTokens: outTok,
        ok: ev.ok !== false,
      });

    const provKey = provider || "other";
    const pSlot = providerTotals.get(provKey) ?? { calls: 0, costUsdMicros: 0 };
    pSlot.calls += 1;
    pSlot.costUsdMicros += cost;
    providerTotals.set(provKey, pSlot);

    const bSlot = bucketTotals.get(bucket) ?? { calls: 0, costUsdMicros: 0 };
    bSlot.calls += 1;
    bSlot.costUsdMicros += cost;
    bucketTotals.set(bucket, bSlot);

    if (!mid) continue;
    const u = usageByMerchant.get(mid) ?? {
      aiCalls: 0,
      llmCalls: 0,
      asrCalls: 0,
      visionCalls: 0,
      embedCalls: 0,
      imageCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      costUsdMicros: 0,
    };
    u.aiCalls += 1;
    if (bucket === "llm") u.llmCalls += 1;
    else if (bucket === "asr") u.asrCalls += 1;
    else if (bucket === "vision") u.visionCalls += 1;
    else if (bucket === "embed") u.embedCalls += 1;
    else if (bucket === "image") u.imageCalls += 1;
    u.inputTokens += inTok;
    u.outputTokens += outTok;
    u.costUsdMicros += cost;
    usageByMerchant.set(mid, u);
  }

  const users: AdminUserSummary[] = merchantRows.map((m) => {
    const mid = String(m.id);
    const ownerUserId = typeof m.owner_user_id === "string" ? m.owner_user_id : null;
    const authUser = ownerUserId ? authUsers.get(ownerUserId) : undefined;
    const email = authUser?.email ?? null;
    const channels: string[] = [];
    if (m.whatsapp_phone_number_id) channels.push("whatsapp");
    if (m.instagram_business_id) channels.push("instagram");
    if (m.messenger_page_id) channels.push("messenger");
    if (shopifyConnectedSet.has(mid)) channels.push("shopify");

    const ai = usageByMerchant.get(mid) ?? {
      aiCalls: 0,
      llmCalls: 0,
      asrCalls: 0,
      visionCalls: 0,
      embedCalls: 0,
      imageCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      costUsdMicros: 0,
    };

    const workspaceMode: WorkspaceMode = m.workspace_mode === "pro" ? "pro" : "ecommerce";
    const proCategory =
      typeof m.pro_category === "string" ? (m.pro_category as ProCategory) : null;

    return {
      merchantId: mid,
      userId: ownerUserId,
      email,
      name: String(m.name ?? "Shop"),
      slug: typeof m.slug === "string" ? m.slug : null,
      workspaceMode,
      proCategory,
      isSandbox: Boolean(m.is_sandbox),
      isAdmin: Boolean(m.is_admin) || isAdminEmail(email),
      accountStatus: m.account_status === "suspended" ? "suspended" : "active",
      aiSuspended: Boolean(m.ai_suspended),
      suspendedAt: typeof m.suspended_at === "string" ? m.suspended_at : null,
      suspendedReason: typeof m.suspended_reason === "string" ? m.suspended_reason : null,
      createdAt: String(m.created_at ?? new Date().toISOString()),
      lastSignInAt: authUser?.lastSignInAt ?? null,
      channels,
      usage: {
        ...ai,
        costTndMillimes: usdMicrosToTndMillimes(ai.costUsdMicros, usdToTndRate),
        conversations: convCountByMerchant.get(mid) ?? 0,
        messages: msgCountByMerchant.get(mid) ?? 0,
        orders: orderCountByMerchant.get(mid) ?? 0,
        products: productCountByMerchant.get(mid) ?? 0,
        gmvMillimes: gmvByMerchant.get(mid) ?? 0,
      },
    };
  });

  const totalCostUsdMicros = [...providerTotals.values()].reduce((s, p) => s + p.costUsdMicros, 0);
  const totalAiCalls = [...providerTotals.values()].reduce((s, p) => s + p.calls, 0);

  return {
    range,
    usdToTndRate,
    totals: {
      totalAccounts: users.length,
      ecommerceAccounts: users.filter((u) => u.workspaceMode === "ecommerce" && !u.isSandbox).length,
      proAccounts: users.filter((u) => u.workspaceMode === "pro" && !u.isSandbox).length,
      sandboxAccounts: users.filter((u) => u.isSandbox).length,
      activeAccounts: users.filter((u) => u.accountStatus === "active").length,
      aiPausedAccounts: users.filter((u) => u.aiSuspended && u.accountStatus === "active").length,
      suspendedAccounts: users.filter((u) => u.accountStatus === "suspended").length,
      aiCalls: totalAiCalls,
      inputTokens: users.reduce((s, u) => s + u.usage.inputTokens, 0),
      outputTokens: users.reduce((s, u) => s + u.usage.outputTokens, 0),
      costUsdMicros: totalCostUsdMicros,
      costTndMillimes: usdMicrosToTndMillimes(totalCostUsdMicros, usdToTndRate),
      orders: users.reduce((s, u) => s + u.usage.orders, 0),
      messages: users.reduce((s, u) => s + u.usage.messages, 0),
      gmvMillimes: users.reduce((s, u) => s + u.usage.gmvMillimes, 0),
    },
    costByProvider: [...providerTotals.entries()]
      .map(([provider, v]) => ({
        provider,
        calls: v.calls,
        costUsdMicros: v.costUsdMicros,
        costTndMillimes: usdMicrosToTndMillimes(v.costUsdMicros, usdToTndRate),
      }))
      .sort((a, b) => b.costUsdMicros - a.costUsdMicros),
    costByBucket: [...bucketTotals.entries()]
      .map(([bucket, v]) => ({ bucket, calls: v.calls, costUsdMicros: v.costUsdMicros }))
      .sort((a, b) => b.costUsdMicros - a.costUsdMicros),
    users,
    auditLogs: auditRes.error ? [] : ((auditRes.data ?? []) as AdminAuditLogRow[]),
  };
}

export async function loadAdminUserDetail(
  supabase: AdminDb,
  merchantId: string,
  range: AdminRange = "30d",
): Promise<AdminUserDetailPayload | null> {
  const overview = await loadAdminOverview(supabase, range);
  const user = overview.users.find((u) => u.merchantId === merchantId);
  if (!user) return null;

  const usdToTndRate = overview.usdToTndRate;
  const cutoffIso = rangeCutoffIso(range);

  const { data: convs } = await supabase
    .from("conversations")
    .select("id")
    .eq("merchant_id", merchantId)
    .limit(2000);
  const convIds = (convs ?? []).map((c) => c.id as string);

  const allEvents = await fetchAgentEvents(supabase, cutoffIso);
  const convSet = new Set(convIds);
  const userEvents = allEvents.filter(
    (ev) =>
      ev.merchant_id === merchantId ||
      (typeof ev.conversation_id === "string" && convSet.has(ev.conversation_id)),
  );

  const byModel = new Map<
    string,
    { provider: string; model: string; calls: number; inputTokens: number; outputTokens: number; costUsdMicros: number }
  >();

  const recentEvents: AdminUserDetailPayload["recentEvents"] = [];
  for (const ev of userEvents) {
    const kind = (ev.kind as string | null) ?? "";
    const provider = (ev.provider as string | null) ?? null;
    const model = (ev.model as string | null) ?? "unknown";
    const inTok = typeof ev.input_tokens === "number" ? ev.input_tokens : 0;
    const outTok = typeof ev.output_tokens === "number" ? ev.output_tokens : 0;
    const cost =
      typeof ev.cost_usd_micros === "number"
        ? ev.cost_usd_micros
        : computeAiCallCostMicros({
            provider,
            model,
            kind,
            inputTokens: inTok,
            outputTokens: outTok,
            ok: ev.ok !== false,
          });

    if (classifyAiEventBucket(kind, provider)) {
      const key = `${provider ?? "other"}::${model}`;
      const slot = byModel.get(key) ?? {
        provider: provider ?? "other",
        model,
        calls: 0,
        inputTokens: 0,
        outputTokens: 0,
        costUsdMicros: 0,
      };
      slot.calls += 1;
      slot.inputTokens += inTok;
      slot.outputTokens += outTok;
      slot.costUsdMicros += cost;
      byModel.set(key, slot);
    }

    if (recentEvents.length < 30) {
      recentEvents.push({
        id: String(ev.id),
        kind,
        provider,
        model: (ev.model as string | null) ?? null,
        latencyMs: typeof ev.latency_ms === "number" ? ev.latency_ms : null,
        ok: ev.ok !== false,
        inputTokens: typeof ev.input_tokens === "number" ? ev.input_tokens : null,
        outputTokens: typeof ev.output_tokens === "number" ? ev.output_tokens : null,
        costUsdMicros: cost,
        createdAt: String(ev.created_at ?? ""),
      });
    }
  }

  return {
    user,
    modelBreakdown: [...byModel.values()]
      .map((row) => ({
        ...row,
        costTndMillimes: usdMicrosToTndMillimes(row.costUsdMicros, usdToTndRate),
      }))
      .sort((a, b) => b.costUsdMicros - a.costUsdMicros),
    recentEvents,
  };
}

export async function recordAdminAuditLog(
  supabase: AdminDb,
  entry: {
    adminUserId: string;
    adminEmail: string;
    action:
      | "pause_ai"
      | "resume_ai"
      | "suspend_account"
      | "reactivate_account"
      | "delete_account"
      | "send_password_reset"
      | "toggle_admin";
    targetMerchantId?: string | null;
    targetUserId?: string | null;
    targetEmail?: string | null;
    targetName?: string | null;
    reason?: string | null;
    detail?: Record<string, unknown>;
  },
): Promise<void> {
  const { error } = await supabase.from("admin_audit_logs").insert({
    admin_user_id: entry.adminUserId,
    admin_email: entry.adminEmail,
    action: entry.action,
    target_merchant_id: entry.targetMerchantId ?? null,
    target_user_id: entry.targetUserId ?? null,
    target_email: entry.targetEmail ?? null,
    target_name: entry.targetName ?? null,
    reason: entry.reason ?? null,
    detail: entry.detail ?? {},
  });
  if (error && !/admin_audit_logs|does not exist/i.test(error.message)) {
    console.warn("[admin] audit log insert failed:", error.message);
  }
}
