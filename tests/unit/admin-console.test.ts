import { describe, expect, it, vi, afterEach } from "vitest";
import {
  allowed,
  csv,
  defaults,
  filters,
  matchBill,
  period,
  selectAccounts,
  type Account,
  type Bill,
} from "@/lib/admin/console";
import { invoice, readCost } from "@/lib/admin/billing";
import { computeAiCallCostMicros } from "@/lib/admin/cost-pricing";
import { report, type Db } from "@/lib/admin/overview";

vi.mock("@/lib/env", () => ({ getServerEnv: () => ({ USD_TO_TND_RATE: 3 }) }));
vi.mock("@/lib/admin/guard", () => ({ isAdminEmail: () => false }));

const account = {
  id: "sample",
  email: "test@example.org",
  type: "doctor",
  state: "active",
  role: "regular",
  joined: "2026-01-01",
  name: "Clinic",
  channels: ["whatsapp"],
  cost: 1_000_000,
  paused: false,
} as Account;
describe("Admin accounts", () => {
  it("searches the entire filtered set before pagination", () => {
    const users = Array.from({ length: 501 }, (_, i) => ({
      ...account,
      id: String(i),
      email: i + "@example.org",
      joined: new Date(Date.UTC(2026, 1, 501 - i)).toISOString(),
    }));
    expect(
      selectAccounts(users, { ...defaults, type: "doctor", channel: "whatsapp", min: "3", q: "500@" }, 3),
    ).toEqual([users[500]]);
    expect(selectAccounts(users, { ...defaults, min: "4" }, 3)).toHaveLength(0);
    expect(filters.safeParse({ min: "4", max: "3" }).success).toBe(false);
    expect(period({ ...defaults, range: "month" }, Date.parse("2026-01-31T23:01Z"))).toEqual({
      start: "2026-02-01",
      end: "2026-02-01",
    });
  });
  it("protects admins, suspended AI settings and expired accounts", () => {
    expect(allowed("recycle", { ...account, role: "admin" })).toBe(false);
    expect(allowed("resume_ai", { ...account, state: "suspended", paused: true })).toBe(false);
    expect(allowed("restore", { ...account, state: "bin", expires: new Date().toISOString() })).toBe(false);
    expect(
      allowed("restore", { ...account, state: "bin", expires: new Date(Date.now() + 1e6).toISOString() }),
    ).toBe(true);
    expect(csv([{ ...account, name: " =SUM(3,2)", email: 'a"b' }])).toContain(`"' =SUM(3,2)","a""b"`);
  });
  it("counts all pages and separates internal events, failures and unattached usage", async () => {
    const events = Array.from({ length: 8050 }, (_, i) => ({
      merchant_id: i > 0 ? "m" : null,
      provider: "openai",
      model: "test",
      kind: "llm.reply",
      ok: i !== 1,
      cost_usd_micros: 5,
      created_at: "2026-05-01",
      detail: "sensitive",
    }));
    events.push(
      { ...events[1], kind: "pro.calendar.booked" },
      { ...events[1], kind: "channel.send_issue", provider: "", model: "" },
    );
    const tables: Record<string, unknown[]> = {
      merchants: [{ id: "m", name: "Test", created_at: "2026-01-01", account_status: "active" }],
      agent_events: events,
    };
    const db = {
      auth: { admin: { listUsers: async () => ({ data: { users: [] } }) } },
      from: (table: string) => {
        const data = tables[table] ?? [];
        return {
          select() {
            return this;
          },
          order() {
            return this;
          },
          eq() {
            return this;
          },
          limit() {
            return this;
          },
          lt() {
            return this;
          },
          gte() {
            return this;
          },
          range(i: number, end: number) {
            return { data: data.slice(i, end + 1), count: data.length };
          },
        };
      },
    } as unknown as Db;
    const result = await report(db, "owner", { ...defaults, range: "all" });
    expect(result.usage[0]).toMatchObject({ calls: 8050, cost: 40250, unassigned: 5, errors: 1 });
    expect(result.users[0]).toMatchObject({ calls: 8049, cost: 40245, failed: 1 });
    expect(JSON.stringify(result)).not.toContain("sensitive");
    expect(computeAiCallCostMicros({ kind: "pro.calendar.booked", provider: "openai" })).toBe(0);
  });
});
describe("Provider costs", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("uses a matching invoice once and skips another period", () => {
    const b = {
      provider: "openai",
      amount: 10,
      from_date: "2026-02-01",
      through_date: "2026-02-28",
      currency: "USD",
      source: "report",
    } as Bill;
    const bills = [b, { ...b, source: "invoice" as const, amount: 12 }];
    expect(matchBill(bills, b.provider, b.from_date, b.through_date)?.amount).toBe(12);
    expect(matchBill(bills, b.provider, b.from_date, "2026-02-27")).toBeUndefined();
    expect(invoice.safeParse({ ...b, amount: -5 }).success).toBe(false);
  });
  it("follows pagination and fails closed on partial billing responses", async () => {
    const response = (more: boolean, value: number, cursor?: string) =>
      Response.json({
        data: [{ results: [{ amount: { value, currency: "usd" } }] }],
        has_more: more,
        next_page: cursor,
      });
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(response(true, 1.1, "next"))
        .mockResolvedValueOnce(response(false, 0.2))
        .mockResolvedValueOnce(response(true, 2)),
    );
    expect(await readCost("openai", "2026-01-01", "2026-01-31")).toBe(1.3);
    await expect(readCost("openai", "2026-01-01", "2026-01-31")).rejects.toThrow();
  });
});
