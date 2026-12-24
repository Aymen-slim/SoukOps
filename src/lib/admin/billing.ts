import { z } from "zod";
import { providers, type Bill } from "./console";
import type { Db } from "./overview";
export const invoice = z
  .object({
    provider: z.enum(providers),
    currency: z.enum(["TND", "USD"]),
    amount: z.number().finite().min(0).max(99999999),
    from_date: z.iso.date(),
    through_date: z.iso.date(),
  })
  .refine((v) => v.from_date <= v.through_date);
export function connections() {
  return [
    process.env.OPENAI_ADMIN_KEY && "openai",
    process.env.ANTHROPIC_ADMIN_KEY && "anthropic",
    process.env.GEMINI_BILLING_VIEW && process.env.GOOGLE_BILLING_TOKEN && "gemini",
    process.env.BASETEN_BILLING_KEY && "baseten",
    process.env.FAL_BILLING_KEY && "fal",
  ].filter((v): v is string => !!v);
}

const charge = z.object({ value: z.number(), currency: z.literal("usd") });
const openai = z.object({
  data: z.array(z.object({ results: z.array(z.object({ amount: charge })) })),
  has_more: z.boolean(),
  next_page: z.string().nullish(),
});
const claude = z.object({
  data: z.array(
    z.object({ cost: z.object({ amount: z.string().regex(/^-?\d+(\.\d+)?$/), currency: z.literal("USD") }) }),
  ),
  has_more: z.boolean(),
  next_page: z.string().nullish(),
  data_refreshed_at: z.string(),
});
async function read(url: URL, headers: Record<string, string>, body?: unknown) {
  const res = await fetch(url, {
    headers,
    signal: AbortSignal.timeout(12000),
    cache: "no-store",
    redirect: "error",
    ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) throw Error("Provider unavailable");
  return res.json();
}
export async function readCost(provider: string, from: string, to: string) {
  const start = Date.parse(from + "T00:00:00+01:00"),
    end = Date.parse(to + "T00:00:00+01:00") + 86400000;
  if (end <= start || end - start > 31 * 86400000) throw Error("Choose 1–31 days.");
  if (provider === "gemini") {
    // Scoped, pre-aggregated BigQuery view of only the project's Gemini charges.
    const view = process.env.GEMINI_BILLING_VIEW!;
    if (!/^[a-z0-9-]+\.\w+\.\w+$/.test(view)) throw Error("Invalid view");
    const url = new URL("https://bigquery.googleapis.com/bigquery/v2/projects/" + view.split(".")[0] + "/queries");
    const result = await read(
      url,
      { Authorization: "Bearer " + process.env.GOOGLE_BILLING_TOKEN, "Content-Type": "application/json" },
      {
        useLegacySql: false,
        maximumBytesBilled: "1000000000",
        query: "select sum(cost_usd) from `" + view + "` where usage_date between @from_date and @to_date",
        parameterMode: "NAMED",
        queryParameters: [from, to].map((value, i) => ({
          name: i ? "to_date" : "from_date",
          parameterType: { type: "DATE" },
          parameterValue: { value },
        })),
      },
    );
    return z
      .object({
        jobComplete: z.literal(true),
        rows: z.array(z.object({ f: z.array(z.object({ v: z.string().pipe(z.coerce.number()) })) })),
      })
      .parse(result).rows[0].f[0].v;
  }
  if (provider === "fal" || provider === "baseten") return extraCost(provider, from, to);
  const isClaude = provider === "anthropic";
  const url = new URL(
    isClaude
      ? "https://api.anthropic.com/v1/organizations/analytics/cost"
      : "https://api.openai.com/v1/organization/costs",
  );
  const headers: Record<string, string> = {};
  if (isClaude) {
    headers["x-api-key"] = process.env.ANTHROPIC_ADMIN_KEY!;
    headers["anthropic-version"] = "2026-10-21";
    headers["anthropic-beta"] = "analytics-usage-cost-2026-08-24";
    url.searchParams.set("starting_at", new Date(start).toISOString());
    url.searchParams.set("ending_at", new Date(end).toISOString());
  } else {
    headers.Authorization = "Bearer " + process.env.OPENAI_ADMIN_KEY;
    url.searchParams.set("start_time", String(start / 1000));
    url.searchParams.set("end_time", String(end / 1000));
    if (process.env.OPENAI_BILLING_PROJECT)
      url.searchParams.set("project_ids", process.env.OPENAI_BILLING_PROJECT);
  }
  let micros = 0,
    n = 0;
  for (let page = 0; page < 50; page++) {
    const raw = await read(url, headers);
    const response = isClaude ? claude.parse(raw) : openai.parse(raw);
    for (const row of response.data) {
      const charges = "cost" in row ? [Number(row.cost.amount) / 100] : row.results.map((r) => r.amount.value);
      for (const amount of charges) {
        micros += Math.round(amount * 1e6);
        n++;
      }
    }
    if (!response.has_more && n) return micros / 1e6;
    if (!response.next_page) break;
    url.searchParams.set("page", response.next_page);
  }
  throw Error("Incomplete report");
}
export async function saveBill(db: Db, actor: string, email: string, bill: Omit<Bill, "updated_at">) {
  const { error } = await db
    .from("admin_bills")
    .upsert(
      { ...bill, updated_by: actor, updated_at: new Date().toISOString() },
      { onConflict: "provider,scope,from_date,through_date" },
    );
  if (error) throw Error("Billing update failed");
  const audit = await db.from("admin_audit_logs").insert({
    admin_user_id: actor,
    admin_email: email,
    action: bill.source,
    target_name: bill.provider,
    detail: bill,
  });
  if (audit.error) throw Error("Bill saved but log failed");
}
async function extraCost(provider: string, from: string, to: string) {
  const fal = provider === "fal";
  const url = new URL(
    fal ? "https://api.fal.ai/v1/models/usage" : "https://api.baseten.co/v1/billing/usage_summary",
  );
  if (!fal) {
    url.searchParams.set("start_date", from);
    url.searchParams.set("end_date", to);
    const response = await read(url, { Authorization: "Api-Key " + process.env.BASETEN_BILLING_KEY });
    return z.object({ total_cost: z.number() }).parse(response).total_cost;
  }
  url.searchParams.set("start", new Date(from + "T00:00:00+01:00").toISOString());
  url.searchParams.set("end", new Date(Date.parse(to + "T00:00:00+01:00") + 86400000).toISOString());
  url.searchParams.set("bound_to_timeframe", "false");
  let total = 0,
    n = 0;
  for (let i = 0; i < 100; i++) {
    const res = z
      .object({
        has_more: z.boolean(),
        next_cursor: z.string().nullish(),
        time_series: z.array(
          z.object({ results: z.array(z.object({ cost_total: z.number(), currency: z.enum(["USD", "usd"]) })) }),
        ),
      })
      .parse(await read(url, { Authorization: "Key " + process.env.FAL_BILLING_KEY }));
    for (const group of res.time_series)
      for (const entry of group.results) {
        total += entry.cost_total;
        n++;
      }
    if (!res.has_more && n) return total;
    if (!res.next_cursor) break;
    url.searchParams.set("cursor", res.next_cursor);
  }
  throw Error("Incomplete billing period");
}
