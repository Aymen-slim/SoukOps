import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/admin/overview/route";
import { DELETE as legacyDelete } from "@/app/api/admin/users/[merchantId]/route";
import { defaults } from "@/lib/admin/console";

const mock = vi.hoisted(() => ({
  user: { id: "actor", email: "test@example.org" } as { id: string; email: string } | null,
  merchant: { account_status: "active", is_admin: true, is_sandbox: false },
  phase: "controls",
  rpc: vi.fn(),
  audit: vi.fn(),
  report: vi.fn(),
}));
vi.mock("@/lib/env", () => ({ getServerEnv: () => ({ ADMIN_EMAILS: "" }) }));
vi.mock("@/lib/dashboard/merchant", () => ({ selectMerchantRow: async () => mock.merchant }));
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: mock.user } }) } }),
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: () => ({
      select() {
        return this;
      },
      eq() {
        return this;
      },
      maybeSingle: async () => ({ data: { phase: mock.phase } }),
      insert: mock.audit,
    }),
    rpc: mock.rpc,
  }),
}));
vi.mock("@/lib/admin/overview", () => ({ report: mock.report }));
vi.mock("@/lib/auth/session", () => ({ clearMerchantSessionCache: vi.fn() }));
vi.mock("@/lib/auth/password-reset", () => ({ dispatchPasswordResetEmail: vi.fn() }));

const id = "58c86e39-cc32-43c5-a113-348d63a1fc67";
const next = "58c86e39-cc32-43c5-a113-348d63a1fc68";
const body = {
  operation: "act",
  action: "suspend_account",
  targets: [{ id, version: 0 }],
  criteria: defaults,
  confirm: "Shop",
  reason: "",
  impact: "1/0/0",
};
const post = (changes: object = {}) =>
  POST(
    new Request("https://test.invalid/api/admin/overview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, ...changes }),
    }),
  );
describe("Platform owner actions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mock.user = { id: "actor", email: "test@example.org" };
    mock.merchant = { account_status: "active", is_admin: true, is_sandbox: false };
    mock.phase = "controls";
    mock.rpc.mockResolvedValue({ error: null });
    mock.audit.mockResolvedValue({ error: null });
    mock.report.mockResolvedValue({
      ready: true,
      users: [
        { id, version: 0, name: "Shop", role: "regular", state: "active", open: 1, transit: 0, upcoming: 0 },
        { id: next, version: 1, name: "Changed", role: "regular", state: "active" },
      ],
    });
  });
  it("blocks guests, demo, suspended and regular users before querying workspaces", async () => {
    mock.merchant.is_admin = false;
    expect((await post()).status).toBe(403);
    mock.merchant.is_admin = true;
    mock.merchant.is_sandbox = true;
    expect((await post()).status).toBe(403);
    mock.merchant.is_sandbox = false;
    mock.merchant.account_status = "suspended";
    expect((await post()).status).toBe(403);
    mock.user = null;
    expect((await post()).status).toBe(401);
    expect(mock.report).not.toHaveBeenCalled();
  });
  it("blocks old clients and checks release phase, bulk limits and pending work", async () => {
    expect((await legacyDelete()).status).toBe(410);
    mock.phase = "preview";
    expect((await post()).status).toBe(403);
    mock.phase = "controls";
    expect((await post({ action: "recycle" })).status).toBe(403);
    mock.phase = "recovery";
    expect((await post({ action: "recycle", targets: [...body.targets, { id: next, version: 1 }] })).status).toBe(
      400,
    );
    expect((await post({ action: "recycle", impact: "0/0/0" })).status).toBe(409);
    expect(mock.rpc).not.toHaveBeenCalled();
    expect((await post({ action: "recycle" })).status).toBe(200);
    expect(mock.rpc).toHaveBeenCalledOnce();
  });
  it("skips stale targets and exposes only failed IDs for retry", async () => {
    mock.rpc.mockResolvedValueOnce({ error: { code: "error" } });
    const result = await post({ targets: [...body.targets, { id: next, version: 0 }] });
    const response = await result.json();
    expect(response.failed).toEqual([id]);
    expect(response.message).toContain("Skipped Changed");
    expect(mock.rpc).toHaveBeenCalledOnce();
    expect(mock.audit).toHaveBeenCalledOnce();
  });
});
