import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";
import { proxy } from "@/proxy";
import { GET } from "@/app/auth/callback/route";
import { POST } from "@/app/api/auth/reset-password/route";
import { recoveryCookie, resetOrigin, validRecoveryProof } from "@/lib/auth/recovery";

const exchange = vi.hoisted(() => vi.fn());
const update = vi.hoisted(() => vi.fn(async () => ({ error: null })));
vi.mock("@/lib/env", () => ({ getServerEnv: () => ({ supabaseSecretKey: "test-key" }) }));
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({ auth: {
    exchangeCodeForSession: exchange,
    getSession: async () => ({ data: { session: { access_token: "first" } } }),
    getUser: async () => ({ data: { user: { id: "test" } } }),
    updateUser: update,
    signOut: async () => ({}),
  } }),
}));
vi.mock("@/lib/auth/session", () => ({ clearMerchantSessionCache: vi.fn() }));

const base = "http://localhost:3000";
const reset = (proof = "") => POST(new NextRequest(base + "/api/auth/reset-password", {
  method: "POST", headers: { cookie: recoveryCookie + "=" + proof },
  body: JSON.stringify({ newPassword: "example-only" }),
}));
describe("password reset redirects", () => {
  it("uses the public site in production even if the base is localhost", () => {
    expect(resetOrigin(base, "production")).toBe("https://souk-ops.vercel.app");
    expect(resetOrigin(base, "development")).toBe(base);
  });
  it("requires more than a signed-in session", async () => {
    expect((await reset()).status).toBe(401);
    exchange.mockResolvedValueOnce({ data: { session: { access_token: "first" }, redirectType: null } });
    const res = await GET(new Request(base + "/auth/callback?code=other"));
    expect(res.cookies.has(recoveryCookie)).toBe(false);
  });
  it("passes a site-root recovery code to Supabase and returns to the password form", async () => {
    exchange.mockResolvedValueOnce({ data: { session: { access_token: "first" }, redirectType: "recovery" } });
    const root = await proxy(new NextRequest(base + "/?code=fake&next=//example.org"));
    const target = root.headers.get("location");
    expect(target).toBe(base + "/auth/callback?code=fake");
    const result = await GET(new Request(target!));
    expect(exchange).toHaveBeenCalledWith("fake");
    expect(result.headers.get("location")).toBe(base + "/reset-password");
    const proof = result.cookies.get(recoveryCookie)!;
    expect(proof.httpOnly).toBe(true);
    expect(validRecoveryProof(proof.value, "other")).toBe(false);
    const changed = await reset(proof.value);
    expect(changed.status).toBe(200);
    expect(changed.cookies.get(recoveryCookie)?.maxAge).toBe(0);
    expect(update).toHaveBeenCalledTimes(1);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 901000);
    try {
      expect((await reset(proof.value)).status).toBe(401);
    } finally {
      clock.mockRestore();
    }
  });
  it("handles expired codes without redirecting to login or home", async () => {
    exchange.mockResolvedValueOnce({ error: new Error("expired") });
    const result = await GET(new Request(base + "/auth/callback?code=old"));
    expect(result.headers.get("location")).toBe(base + "/reset-password?error=link_expired");
  });
  it("leaves a normal landing page visit alone", async () => {
    const result = await proxy(new NextRequest(base + "/?track=shops"));
    expect(result.headers.get("location")).toBeNull();
  });
});
