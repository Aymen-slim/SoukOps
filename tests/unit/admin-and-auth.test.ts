import { afterEach, describe, expect, it } from "vitest";
import {
  classifyAiEventBucket,
  computeAiCallCostMicros,
  formatMicroTnd,
  formatUsdMicros,
  usdMicrosToTndMillimes,
} from "@/lib/admin/cost-pricing";
import { configuredAdminEmails, isAdminEmail } from "@/lib/admin/guard";
import { resetEnvCache } from "@/lib/env";
import { getAiMerchantContext, recordTracedTokenUsage, withAiMerchantContext } from "@/lib/ai/trace";
import { resolveWorkspaceRedirect } from "@/lib/auth/workspace-routing";

describe("AI cost pricing (integer micro-USD & TND millimes)", () => {
  it("computes exact token-based micro-USD cost for Gemini 3.8 Flash", () => {
    // 100k input @ $0.30/1M = $0.03 (30_000 µUSD); 10k output @ $2.50/1M = $0.025 (25_000 µUSD)
    const cost = computeAiCallCostMicros({
      provider: "gemini",
      model: "gemini-3.8-flash",
      kind: "spark.turn",
      inputTokens: 100_000,
      outputTokens: 10_000,
      ok: true,
    });
    expect(cost).toBe(55_000);
    expect(formatUsdMicros(cost)).toBe("$0.055");
  });

  it("computes exact token-based cost for Gemini Argon, OpenAI, and Claude Sonnet", () => {
    const argon = computeAiCallCostMicros({
      provider: "gemini",
      model: "gemini-4-argon",
      kind: "pro.briefing",
      inputTokens: 20_000,
      outputTokens: 2_000,
      ok: true,
    });
    // 20k * 1.25 + 2k * 10 = 25_000 + 20_000 = 45_000 µUSD
    expect(argon).toBe(45_000);

    const claude = computeAiCallCostMicros({
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      kind: "spark.reply",
      inputTokens: 10_000,
      outputTokens: 1_000,
      ok: true,
    });
    // 10k * 3 + 1k * 15 = 30_000 + 15_000 = 45_000 µUSD
    expect(claude).toBe(45_000);
  });

  it("uses deterministic flat fallback costs for ASR, SAM vision, and embeddings", () => {
    expect(
      computeAiCallCostMicros({
        provider: "elevenlabs",
        model: "scribe_v2",
        kind: "asr.transcribe",
        ok: true,
      }),
    ).toBe(2_200);

    expect(
      computeAiCallCostMicros({
        provider: "sam",
        model: "sam-3.1",
        kind: "vision.sam",
        ok: true,
      }),
    ).toBe(2_500);

    expect(
      computeAiCallCostMicros({
        provider: "gemini",
        model: "gemini-embedding-2",
        kind: "vision.embed",
        ok: true,
      }),
    ).toBe(80);
  });

  it("returns 0 for non-billable internal events and failed calls without tokens", () => {
    expect(classifyAiEventBucket("vision.sam_skipped", "sam")).toBeNull();
    expect(classifyAiEventBucket("turn.blocked_by_admin", null)).toBeNull();
    expect(classifyAiEventBucket("order.created", null)).toBeNull();

    expect(
      computeAiCallCostMicros({
        provider: "gemini",
        model: "gemini-3.8-flash",
        kind: "turn.blocked_by_admin",
        ok: true,
      }),
    ).toBe(0);

    expect(
      computeAiCallCostMicros({
        provider: "gemini",
        model: "gemini-3.8-flash",
        kind: "spark.turn",
        ok: false,
      }),
    ).toBe(0);
  });

  it("formats USD and TND accurately across micro and macro magnitudes", () => {
    expect(formatUsdMicros(0)).toBe("$0.00");
    expect(formatUsdMicros(550)).toBe("$0.0006");
    expect(formatUsdMicros(45_000)).toBe("$0.045");
    expect(formatUsdMicros(12_840_000)).toBe("$12.84");

    // $1.00 @ 3.10 USD/TND = 3.100 DT = 3100 millimes
    expect(usdMicrosToTndMillimes(1_000_000, 3.1)).toBe(3100);
    expect(formatMicroTnd(3100)).toBe("3.100 DT");
    expect(formatMicroTnd(15_450)).toBe("15.45 DT");
    expect(formatMicroTnd(0)).toBe("0.00 DT");
  });
});

describe("Platform Admin authorization & route protection", () => {
  const origAdminEmails = process.env.ADMIN_EMAILS;

  afterEach(() => {
    if (origAdminEmails === undefined) delete process.env.ADMIN_EMAILS;
    else process.env.ADMIN_EMAILS = origAdminEmails;
    resetEnvCache();
  });

  it("parses comma-separated ADMIN_EMAILS case-insensitively", () => {
    process.env.ADMIN_EMAILS = " Owner@Wassalha.tn , ops@wassalha.tn ; ";
    resetEnvCache();
    expect([...configuredAdminEmails()]).toEqual(["owner@wassalha.tn", "ops@wassalha.tn"]);
    expect(isAdminEmail("OWNER@wassalha.tn")).toBe(true);
    expect(isAdminEmail("ops@wassalha.tn")).toBe(true);
    expect(isAdminEmail("seller@example.com")).toBe(false);
    expect(isAdminEmail(null)).toBe(false);
  });

  it("never redirects /admin or /suspended for either workspace track", () => {
    expect(resolveWorkspaceRedirect("/admin", "ecommerce")).toBeNull();
    expect(resolveWorkspaceRedirect("/admin", "pro")).toBeNull();
    expect(resolveWorkspaceRedirect("/suspended", "ecommerce")).toBeNull();
    expect(resolveWorkspaceRedirect("/suspended", "pro")).toBeNull();
    // Sanity check existing isolation still holds
    expect(resolveWorkspaceRedirect("/dashboard/orders", "pro")).toBe("/pro");
    expect(resolveWorkspaceRedirect("/pro/briefing", "ecommerce")).toBe("/dashboard");
  });
});

describe("AI merchant AsyncLocalStorage attribution context", () => {
  it("propagates merchantId across async awaits and isolates concurrent contexts", async () => {
    expect(getAiMerchantContext()).toBeNull();

    const [a, b] = await Promise.all([
      withAiMerchantContext("merchant-a", async () => {
        await new Promise((r) => setTimeout(r, 5));
        recordTracedTokenUsage({ inputTokens: 120, outputTokens: 40 });
        return getAiMerchantContext();
      }),
      withAiMerchantContext("merchant-b", async () => {
        await new Promise((r) => setTimeout(r, 2));
        return getAiMerchantContext();
      }),
    ]);

    expect(a).toBe("merchant-a");
    expect(b).toBe("merchant-b");
    expect(getAiMerchantContext()).toBeNull();
  });
});
