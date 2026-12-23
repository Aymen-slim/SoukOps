import { beforeEach, describe, expect, it, vi } from "vitest";

const { sendTextMock } = vi.hoisted(() => ({
  sendTextMock: vi.fn(),
}));

vi.mock("@/lib/channels", () => ({
  channelAdapter: {
    sendText: sendTextMock,
    sendButtons: vi.fn(),
    sendPinLink: vi.fn(),
    sendImage: vi.fn(),
    sendLocationRequest: vi.fn(),
  },
}));

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: vi.fn(),
  hasAdminConfig: () => false,
}));

import {
  answerKnowledgeGap,
  buildHonestUnknownReply,
  listKnowledgeGaps,
  passesKnowledgeGroundGuardrail,
  recordKnowledgeGap,
  resolveKnowledgeGap,
} from "@/lib/context/knowledge-gaps";
import { listContextEntries } from "@/lib/context/workspace-context";

function createInMemorySupabaseStub() {
  const cache = new Map<string, unknown>();
  const alerts: Array<Record<string, unknown>> = [];
  const missingTableErr = (name: string) => ({
    code: "42P01",
    message: `relation "${name}" does not exist`,
  });

  const supabase = {
    from: vi.fn((table: string) => {
      if (table === "workspace_knowledge_gaps" || table === "workspace_context_entries") {
        const err = missingTableErr(table);
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              order: vi.fn().mockResolvedValue({ data: null, error: err }),
              maybeSingle: vi.fn().mockResolvedValue({ data: null, error: err }),
            })),
          })),
          insert: vi.fn(() => ({
            select: vi.fn(() => ({
              single: vi.fn().mockResolvedValue({ data: null, error: err }),
            })),
          })),
          update: vi.fn(() => ({
            eq: vi.fn(() => ({
              eq: vi.fn(() => ({
                select: vi.fn(() => ({
                  maybeSingle: vi.fn().mockResolvedValue({ data: null, error: err }),
                })),
                then: (resolve: (v: { error: typeof err }) => void) => resolve({ error: err }),
              })),
            })),
          })),
        };
      }
      if (table === "ai_cache") {
        return {
          select: vi.fn(() => ({
            eq: vi.fn((_col: string, key: string) => ({
              maybeSingle: vi.fn().mockResolvedValue({
                data: cache.has(key) ? { value: cache.get(key) } : null,
                error: null,
              }),
            })),
          })),
          upsert: vi.fn((row: { key: string; value: unknown }) => {
            cache.set(row.key, row.value);
            return Promise.resolve({ error: null });
          }),
        };
      }
      if (table === "pro_alerts") {
        return {
          insert: vi.fn((row: Record<string, unknown>) => {
            const id = `alert-${alerts.length + 1}`;
            alerts.push({ id, ...row });
            return {
              select: vi.fn(() => ({
                maybeSingle: vi.fn().mockResolvedValue({ data: { id }, error: null }),
              })),
            };
          }),
          update: vi.fn((patch: Record<string, unknown>) => ({
            eq: vi.fn((_col: string, id: string) => ({
              eq: vi.fn(() => {
                const idx = alerts.findIndex((a) => a.id === id);
                if (idx >= 0) alerts[idx] = { ...alerts[idx], ...patch };
                return Promise.resolve({ error: null });
              }),
            })),
          })),
        };
      }
      return {
        insert: vi.fn().mockResolvedValue({ data: null, error: null }),
        select: vi.fn(() => ({ eq: vi.fn(() => ({ maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }) })) })),
      };
    }),
  };

  return { supabase, alerts, cache };
}

beforeEach(() => {
  sendTextMock.mockReset().mockResolvedValue({ ok: true, status: "simulated" });
});

describe("Strict Knowledge-Only Guardrail & Recurring Knowledge-Gap Alert Loop", () => {
  it("deterministically catches unverified factual questions and clears them once owner adds knowledge", () => {
    const emptyKnowledge = "Shop Name: Medina Wear\nActive Product Catalog:\n- Hoodie Noir: 120DT · in stock (5)";

    const flouciGap = resolveKnowledgeGap({
      senderText: "Ta9blou paiement b Flouci walla D17?",
      verifiedKnowledgeBlock: emptyKnowledge,
    });
    expect(flouciGap.isUnknown).toBe(true);
    expect(flouciGap.topicKey).toBe("payment_digital_methods");

    const cnamGap = resolveKnowledgeGap({
      senderText: "Est-ce que vous acceptez la CNAM ?",
      verifiedKnowledgeBlock: "Cabinet Dr. Amine Ben Amor — Consultation 80DT",
    });
    expect(cnamGap.isUnknown).toBe(true);
    expect(cnamGap.topicKey).toBe("insurance_cnam_coverage");

    // Once owner teaches the AI that Flouci is accepted, gap disappears!
    const taughtKnowledge = `${emptyKnowledge}\nLive Owner Knowledge:\n- [policy] Q: Flouci? — A: Oui on accepte Flouci et D17.`;
    const resolved = resolveKnowledgeGap({
      senderText: "Ta9blou paiement b Flouci walla D17?",
      verifiedKnowledgeBlock: taughtKnowledge,
    });
    expect(resolved.isUnknown).toBe(false);
  });

  it("blocks hallucinated answers when strictKnowledgeOnly is true and allows honest deferrals", () => {
    const gap = {
      isUnknown: true,
      topicKey: "payment_digital_methods",
      canonicalQuestion: "Do you accept Flouci?",
      source: "deterministic" as const,
    };

    expect(
      passesKnowledgeGroundGuardrail("Oui bien sûr, on accepte Flouci et D17 sans problème !", gap, true),
    ).toBe(false);

    const honest = buildHonestUnknownReply({ ownerLabel: "Medina Wear", language: "fr", script: "latin" });
    expect(passesKnowledgeGroundGuardrail(honest, gap, true)).toBe(true);
    expect(passesKnowledgeGroundGuardrail("Oui bien sûr!", gap, false)).toBe(true);
  });

  it.each([true, false])("clusters recurring questions and counts only successful follow-ups (first accepted=%s)", async firstAccepted => {
    if (!firstAccepted) sendTextMock.mockResolvedValueOnce({ ok: false, status: "expired" });
    const { supabase, alerts } = createInMemorySupabaseStub();

    // Ask #1 (threshold = 2): logged quietly, no urgent alert yet
    const first = await recordKnowledgeGap(supabase as never, {
      merchantId: "m-shop-1",
      conversationId: "conv-1",
      topicKey: "payment_digital_methods",
      canonicalQuestion: "Do you accept Flouci / D17?",
      senderMessage: "Ta9blou Flouci?",
      language: "derja",
      script: "latin",
      alertThreshold: 2,
      workspaceMode: "ecommerce",
    });
    expect(first.isNew).toBe(true);
    expect(first.escalated).toBe(false);
    expect(first.gap.ask_count).toBe(1);
    expect(alerts).toHaveLength(0);

    // Ask #2 from a second buyer (reaches threshold = 2) -> clusters & escalates urgent owner alert!
    const second = await recordKnowledgeGap(supabase as never, {
      merchantId: "m-shop-1",
      conversationId: "conv-2",
      topicKey: "payment_digital_methods",
      canonicalQuestion: "Do you accept Flouci / D17?",
      senderMessage: "Est-ce que vous acceptez D17 ou Flouci ?",
      language: "fr",
      script: "latin",
      alertThreshold: 2,
      workspaceMode: "ecommerce",
    });
    expect(second.isNew).toBe(false);
    expect(second.escalated).toBe(true);
    expect(second.gap.ask_count).toBe(2);
    expect(second.gap.unique_senders_count).toBe(2);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      severity: "urgent",
      category: "knowledge_gap",
      status: "unread",
    });

    // Owner answers once + chooses to notify waiting clients
    const answered = await answerKnowledgeGap(supabase as never, "m-shop-1", {
      id: second.gap.id,
      answer: "Oui, paiement à la livraison (COD), Flouci et D17 acceptés.",
      notifyWaitingClients: true,
    });
    expect(answered.gap?.status).toBe("answered");
    expect(answered.contextEntryId).toBeTruthy();
    expect(answered.notifiedCount).toBe(firstAccepted ? 2 : 1);
    expect(sendTextMock).toHaveBeenCalledTimes(2);
    // Conv-1 gets Derja follow-up, Conv-2 gets French follow-up!
    expect(sendTextMock.mock.calls[0]![1]).toContain("Rja3tlek");
    expect(sendTextMock.mock.calls[1]![1]).toContain("Comme promis");

    // Linked alert marked acted, open gaps now 0, and workspace context now contains the learned answer!
    expect(alerts[0]!.status).toBe("acted");
    const openNow = await listKnowledgeGaps(supabase as never, "m-shop-1", { status: "open" });
    expect(openNow).toHaveLength(0);
    const notes = await listContextEntries(supabase as never, "m-shop-1", { activeOnly: true });
    expect(notes.some((n) => n.content.includes("Flouci et D17"))).toBe(true);
  });
});
