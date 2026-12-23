import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { sparkJsonMock, sparkTextMock, sendTextMock, sendButtonsMock, sendPinLinkMock } = vi.hoisted(() => ({
  sparkJsonMock: vi.fn(),
  sparkTextMock: vi.fn(),
  sendTextMock: vi.fn(),
  sendButtonsMock: vi.fn(),
  sendPinLinkMock: vi.fn(),
}));

vi.mock("@/lib/ai/spark", () => ({
  sparkJson: sparkJsonMock,
  sparkText: sparkTextMock,
  aiJson: sparkJsonMock,
  aiText: sparkTextMock,
}));

vi.mock("@/lib/channels", () => ({
  channelAdapter: {
    sendText: sendTextMock,
    sendButtons: sendButtonsMock,
    sendPinLink: sendPinLinkMock,
    sendImage: vi.fn(),
    sendLocationRequest: vi.fn(),
  },
}));

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: vi.fn(),
  hasAdminConfig: () => false,
}));

import { findNextAvailableSlots, formatTunisDateTime } from "@/lib/calendar/date-parser";
import {
  computeProLeadScore,
  findLowerTierAlternativeService,
  passesNonSalesyGuardrail,
  resolveProConversationPosture,
  selectProgressiveIntakeFields,
} from "@/lib/pro/posture";
import { getProPreset } from "@/lib/pro/presets";
import { runProTurn, validateProCandidateReply, type ProConversationRow, type ProMessageRow } from "@/lib/pro/turn";
import type { ProCategory, ProProfileRow, ProServiceRow } from "@/lib/pro/types";

function seededProfile(category: ProCategory, merchantId = "m-pro-test"): ProProfileRow {
  const preset = getProPreset(category);
  return {
    merchant_id: merchantId,
    display_name: preset.defaultDisplayName,
    headline: preset.headline,
    profession_preset: category,
    bio: preset.bio,
    location_city: preset.locationCity,
    clinic_or_studio_address: preset.clinicOrStudioAddress,
    lat: preset.lat,
    lng: preset.lng,
    style_samples: preset.styleSamples,
    style_rules: preset.styleRules,
    boundaries_note: preset.boundariesNote,
    opportunity_goals: preset.opportunityGoals,
    opportunity_keywords: preset.opportunityKeywords,
    min_deal_budget_millimes: preset.minDealBudgetMillimes,
    auto_reply_enabled: true,
    alert_whatsapp_phone: null,
    alert_email: null,
  };
}

function seededServices(category: ProCategory, merchantId = "m-pro-test"): ProServiceRow[] {
  return getProPreset(category).services.map((s, idx) => ({
    id: `svc-${category}-${idx + 1}`,
    merchant_id: merchantId,
    title: s.title,
    category: s.category,
    description: s.description,
    deliverables: s.deliverables,
    duration_label: s.duration_label,
    price_millimes: s.price_millimes,
    price_display: s.price_display,
    floor_millimes: s.floor_millimes,
    pricing_mode: s.pricing_mode,
    intake_questions: s.intake_questions,
    prep_or_details_template: s.prep_or_details_template,
    booking_url: s.booking_url ?? null,
    active: true,
  }));
}

function makeProSupabaseStub(opts: {
  profile: ProProfileRow;
  services: ProServiceRow[];
  inquiriesInserted: Array<Record<string, unknown>>;
  busyEvents?: Array<Record<string, unknown>>;
}) {
  return {
    rpc: vi.fn().mockResolvedValue({ data: [], error: null }),
    storage: { from: vi.fn(() => ({ download: vi.fn() })) },
    from: vi.fn((table: string) => {
      if (table === "pro_profiles") {
        return { select: vi.fn(() => ({ eq: vi.fn(() => ({ maybeSingle: vi.fn().mockResolvedValue({ data: opts.profile, error: null }) })) })) };
      }
      if (table === "pro_services") {
        return { select: vi.fn(() => ({ eq: vi.fn(() => ({ eq: vi.fn(() => ({ order: vi.fn().mockResolvedValue({ data: opts.services, error: null }) })) })) })) };
      }
      if (table === "service_inquiries") {
        return {
          select: vi.fn(() => ({ eq: vi.fn(() => ({ eq: vi.fn(() => ({ maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }) })) })) })),
          insert: vi.fn((payload: Record<string, unknown>) => {
            opts.inquiriesInserted.push(payload);
            return { select: vi.fn(() => ({ maybeSingle: vi.fn().mockResolvedValue({ data: { id: "inq-1" }, error: null }) })) };
          }),
          update: vi.fn(() => ({ eq: vi.fn().mockResolvedValue({ data: null, error: null }) })),
        };
      }
      if (table === "workspace_calendar_events") {
        return {
          select: vi.fn(() => ({ eq: vi.fn(() => ({ order: vi.fn().mockResolvedValue({ data: opts.busyEvents ?? [], error: null }) })) })),
        };
      }
      return {
        select: vi.fn(() => ({
          eq: vi.fn(() => ({
            lt: vi.fn(() => ({ order: vi.fn(() => ({ limit: vi.fn().mockResolvedValue({ data: [], error: null }) })) })),
            order: vi.fn(() => ({ limit: vi.fn().mockResolvedValue({ data: [], error: null }) })),
            maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
          })),
        })),
        insert: vi.fn(() => ({ select: vi.fn(() => ({ maybeSingle: vi.fn().mockResolvedValue({ data: { id: "id-1" }, error: null }) })) })),
        update: vi.fn(() => ({ eq: vi.fn().mockResolvedValue({ data: null, error: null }) })),
        upsert: vi.fn().mockResolvedValue({ error: null }),
      };
    }),
  };
}

beforeEach(() => {
  sparkJsonMock.mockReset();
  sparkTextMock.mockReset();
  sendTextMock.mockReset().mockResolvedValue({ ok: true, status: "simulated" });
  sendButtonsMock.mockReset().mockResolvedValue(undefined);
  sendPinLinkMock.mockReset().mockResolvedValue({ ok: true, status: "simulated" });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Pro Capability-First, Non-Salesy Posture & Lead Conversion", () => {
  it("answers the clinic fee without intake even when the model pushes for a booking", async () => {
    const profile = seededProfile("doctor");
    const services = seededServices("doctor");
    const inquiriesInserted: Array<Record<string, unknown>> = [];
    const supabase = makeProSupabaseStub({ profile, services, inquiriesInserted });
    const conversation: ProConversationRow = {
      id: "conv-fee", merchant_id: profile.merchant_id, customer_id: "cust",
      slots: {}, negotiation: null, ai_paused: false, updated_at: "2026-11-20T08:00:00.000Z",
    };
    sparkJsonMock.mockResolvedValue({
      intent: "service_inquiry", matchedServiceIndex: 0, wantsToBookOrBuy: true,
      clientName: null, clientPhone: null, requestedDate: null, locationOrVenue: null,
      scopeSummary: null, deliverablesRequested: null, proposedBudgetMillimes: null,
      asksDiscountOrGifted: false, requestedCapabilityOutsideServices: false,
      knowledgeGap: { isUnknown:false, topicKey:null, questionSummary:null },
      flags: { isMedicalEmergency:false, asksMedicalDiagnosisOrPrescription:false, insultOrAngry:false, wantsHuman:false, isHighValueOpportunity:false },
      replyText:"80DT. A3tini esmek w numrok.",
    });
    sparkTextMock.mockRejectedValue(new Error("offline"));
    await runProTurn(conversation.id, {
      conversation, supabase: supabase as never, proCategory:"doctor",
      messages:[{id:"m1", kind:"text", body:"B9addech el consultation?", media_path:null, created_at:"2026-11-20T08:01:00.000Z"}],
    });
    expect(sendTextMock.mock.calls[0]?.[1]).toBe("B 80DT.");
    expect(inquiriesInserted).toHaveLength(0);
    const decide = (text:string) => resolveProConversationPosture({
      text, preset:"doctor", intent:"service_inquiry", matchedService:services[0],
      priorServiceId:services[0].id, hasExistingInquiry:true, proposedBudgetMillimes:null, asksDiscountOrGifted:false,
    },services,profile);
    for (const text of ["T7ellou el 3chiya?", "وقتاش تحلو؟", "Vous êtes ouverts cet après-midi ?", "How much is an appointment?"]) {
      expect(decide(text)).toMatchObject({posture:"info_only",allowIntakeAsk:false,shouldUpsertInquiry:false});
    }
    expect(decide("Nheb rdv ghodwa après 15h")).toMatchObject({posture:"active_lead",shouldUpsertInquiry:true});
    sparkJsonMock.mockReset().mockRejectedValue(new Error("offline"));
    await runProTurn(conversation.id, {
      conversation:{ ...conversation, slots:{matchedServiceId:services[0].id}, updated_at:"2026-11-20T08:01:00.000Z" },
      supabase:supabase as never, proCategory:"doctor",
      messages:[{id:"m2",kind:"text",body:"Nheb rdv ghodwa après 15h",media_path:null,created_at:"2026-11-20T08:02:00.000Z"}],
    });
    expect(inquiriesInserted).toHaveLength(1);
    expect(sendTextMock).toHaveBeenCalledTimes(2);
  });
  it("keeps Doctor casual greetings completely non-salesy: 0 prices, 0 intake form, 0 inquiry rows", async () => {
    const profile = seededProfile("doctor");
    const services = seededServices("doctor");
    const inquiriesInserted: Array<Record<string, unknown>> = [];
    const supabase = makeProSupabaseStub({ profile, services, inquiriesInserted });

    // Even if a rogue LLM tries to push 80DT & phone number on a simple "Ahla docteur labes?",
    // the deterministic posture gate + validator MUST block it and send a warm human reply!
    sparkJsonMock.mockResolvedValue({
      intent: "greeting",
      matchedServiceIndex: null,
      clientName: null,
      clientPhone: null,
      requestedDate: null,
      locationOrVenue: null,
      scopeSummary: null,
      deliverablesRequested: null,
      proposedBudgetMillimes: null,
      asksDiscountOrGifted: false,
      wantsToBookOrBuy: false,
      requestedCapabilityOutsideServices: false,
      knowledgeGap: { isUnknown: false, topicKey: null, questionSummary: null },
      flags: { isMedicalEmergency: false, asksMedicalDiagnosisOrPrescription: false, insultOrAngry: false, wantsHuman: false, isHighValueOpportunity: false },
      replyText: "Ahla bik! El consultation b 80DT — a3tini esmek w numrok (+216) bch n9ayedlek!",
    });
    sparkTextMock.mockRejectedValue(new Error("fallback to non-salesy template"));

    const conv: ProConversationRow = {
      id: "conv-doc-casual",
      merchant_id: profile.merchant_id,
      customer_id: "cust-1",
      slots: {},
      negotiation: null,
      ai_paused: false,
      updated_at: "2026-11-20T08:00:00.000Z",
    };
    const msgs: ProMessageRow[] = [
      { id: "m1", kind: "text", body: "Ahla docteur labes?", media_path: null, created_at: "2026-11-20T08:01:00.000Z" },
    ];

    await runProTurn("conv-doc-casual", {
      supabase: supabase as never,
      conversation: conv,
      messages: msgs,
      proCategory: "doctor",
    });

    expect(sendTextMock).toHaveBeenCalledTimes(1);
    const reply = sendTextMock.mock.calls[0]![1] as string;
    expect(reply).not.toContain("80DT");
    expect(reply).not.toContain("+216");
    expect(inquiriesInserted).toHaveLength(0);
  });

  it("checks capabilities before offering anything and handles outside-scope requests honestly", async () => {
    const profile = seededProfile("cameraman");
    const services = seededServices("cameraman");
    const decision = resolveProConversationPosture(
      {
        text: "Ahla khoya, est-ce que tu fais du développement site web?",
        intent: "capability_check",
        wantsToBookOrBuy: false,
        requestedCapabilityOutsideServices: true,
        matchedService: null,
        priorServiceId: null,
        proposedBudgetMillimes: null,
        asksDiscountOrGifted: false,
        hasExistingInquiry: false,
        preset: "cameraman",
      },
      services,
      profile,
    );

    expect(decision.posture).toBe("capability_check");
    expect(decision.capabilityFit).toBe("outside_scope");
    expect(decision.allowPricing).toBe(false);
    expect(decision.shouldUpsertInquiry).toBe(false);
  });

  it("blocks pushy intake interrogations in passesNonSalesyGuardrail and validateProCandidateReply", () => {
    expect(
      passesNonSalesyGuardrail("Ahla bik! Labes hamdoullah, marhba bik fi ay wa9t.", "casual_connect", false),
    ).toBe(true);
    expect(
      passesNonSalesyGuardrail("Envoyez-moi votre numéro (+216) pour réserver dès maintenant!", "info_only", false),
    ).toBe(false);

    const profile = seededProfile("doctor");
    const rejected = validateProCandidateReply(
      "Bonjour ! Notre consultation est à 80DT, donnez-moi votre nom et numéro (+216).",
      {
        profile,
        service: null,
        rateDecision: {
          action: "quote_standard",
          quotedMillimes: 80_000,
          listMillimes: 80_000,
          floorMillimes: 80_000,
          acceptedClientBudget: false,
          belowFloor: false,
        },
        intake: { complete: false, missingFields: ["clientName", "clientPhone"] },
        slots: {},
        language: "fr",
        script: "latin",
        clientText: "Bonjour, juste pour dire bonjour !",
        isFanMessage: false,
        askedLocation: false,
        posture: "casual_connect",
      },
    );
    expect(rejected).toBeNull();
  });

  it("limits progressive intake asks to at most 2 natural fields per turn", () => {
    const picked = selectProgressiveIntakeFields("doctor", [
      "service",
      "clientName",
      "clientPhone",
      "requestedDate",
    ]);
    expect(picked.length).toBeLessThanOrEqual(2);

    const camPicked = selectProgressiveIntakeFields("cameraman", [
      "requestedDate",
      "locationOrVenue",
      "clientPhone",
    ]);
    expect(camPicked).toEqual(["requestedDate", "locationOrVenue"]);
  });

  it("rescues lowball offers by finding a verified lower-tier active service package", () => {
    const camServices = seededServices("cameraman"); // 750DT (floor 650), 1800DT (floor 1550), 450DT (floor 400)
    const alt = findLowerTierAlternativeService({
      services: camServices,
      currentServiceId: camServices[0]!.id, // Pack Brand Reels (750DT, floor 650DT)
      proposedBudgetMillimes: 450_000,
      currentFloorMillimes: 650_000,
    });
    expect(alt?.title).toBe("Shooting Produit E-Commerce / Studio");
    expect(alt?.price_millimes).toBe(450_000);
  });

  it("computes deterministic open calendar slots skipping busy events and Sundays", () => {
    // Friday 2026-11-20 08:00 Africa/Tunis (07:00 UTC)
    const ref = new Date("2026-11-20T07:00:00.000Z");
    const busy = [
      // Friday 09:00-11:00 Tunis (08:00-10:00 UTC)
      { id: "b1", title: "Busy Morning", start_at: "2026-11-20T08:00:00.000Z", end_at: "2026-11-20T10:00:00.000Z", status: "confirmed" },
    ];
    const open = findNextAvailableSlots(busy, { referenceDate: ref, durationMinutes: 60, count: 3 });
    expect(open).toHaveLength(3);
    // First slot should NOT be 09:00 or 10:00 on Friday 2026-11-20
    expect(formatTunisDateTime(open[0]!.startAt)).toEqual({ date: "2026-11-20", time: "11:00" });
    // None of the slots may land on Sunday (2026-11-22)
    expect(open.every((s) => s.date !== "2026-11-22")).toBe(true);
  });

  it("scores Pro lead temperature cleanly from casual -> qualified -> hot -> booked", () => {
    expect(
      computeProLeadScore({
        posture: "casual_connect",
        hasMatchedService: false,
        hasPhone: false,
        hasName: false,
        hasDate: false,
        hasLocation: false,
        hasCalendarBooked: false,
        isBrandOpportunity: false,
        proposedBudgetMillimes: null,
        minFloorMillimes: null,
        intakeComplete: false,
      }).stage,
    ).toBe("casual");

    const hot = computeProLeadScore({
      posture: "active_lead",
      hasMatchedService: true,
      hasPhone: true,
      hasName: true,
      hasDate: true,
      hasLocation: true,
      hasCalendarBooked: false,
      isBrandOpportunity: false,
      proposedBudgetMillimes: 800_000,
      minFloorMillimes: 650_000,
      intakeComplete: true,
    });
    expect(hot.stage).toBe("hot");
    expect(hot.score).toBeGreaterThanOrEqual(75);

    const booked = computeProLeadScore({
      posture: "active_lead",
      hasMatchedService: true,
      hasPhone: true,
      hasName: true,
      hasDate: true,
      hasLocation: false,
      hasCalendarBooked: true,
      isBrandOpportunity: false,
      proposedBudgetMillimes: null,
      minFloorMillimes: null,
      intakeComplete: true,
    });
    expect(booked.stage).toBe("booked");
  });
});
