import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  db: { from: vi.fn(), rpc: vi.fn() }, gate: vi.fn(), after: vi.fn(),
  fetch: vi.fn(), insert: vi.fn(), event: vi.fn(),
}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => mocks.db }));
vi.mock("@/lib/dashboard/guard", () => ({ requireMerchant: mocks.gate, parseUuid: () => true }));
vi.mock("@/lib/pro/guard", () => ({ requireProMerchant: mocks.gate }));
vi.mock("@/lib/pipeline/events", () => ({ logEvent: mocks.event }));
vi.mock("@/lib/pipeline/handleTurn", () => ({ runTurn: vi.fn(), burstDelayMs: () => 0 }));
vi.mock("next/server", async importOriginal => ({
  ...await importOriginal<typeof import("next/server")>(), after: mocks.after,
}));
vi.mock("@/lib/env", () => ({
  getServerEnv: () => ({
    WHATSAPP_APP_SECRET: "test-secret", WHATSAPP_PHONE_NUMBER_ID: "999", WHATSAPP_ACCESS_TOKEN: "wrong-account",
  }),
}));

import { POST as shopReply } from "@/app/api/dashboard/conversations/[id]/reply/route";
import { POST as proReply } from "@/app/api/pro/inbox/route";
import { POST as receive } from "@/app/api/whatsapp/webhook/route";
import { channelAdapter } from "@/lib/channels";
import { latestIssue, messageStatus } from "@/lib/channels/delivery";

const id = "9be63a5c-a0df-4aa8-96d4-a8aa5cf9d53e";
const text = "Ey, fih parking.";
const sender = "21622000000";
type Row = Record<string, unknown>;
let rows: Record<string, Row>;
let duringWindowCheck: (() => void) | undefined;

function staff(pro = false) {
  const req = new Request("http://localhost/api/test", {
    method: "POST", body: JSON.stringify({ text, action: "reply", conversationId: id }),
  });
  return pro ? proReply(req) : shopReply(req, { params: Promise.resolve({ id }) });
}
function webhook(messages: Row[], statuses: Row[] = []) {
  const value = { metadata: { phone_number_id: "123" }, messages, statuses };
  const body = JSON.stringify({ entry: [{ changes: [{ value }] }] });
  const signature = createHmac("sha256", "test-secret").update(body).digest("hex");
  return receive(new Request("http://localhost/api/whatsapp/webhook", {
    method: "POST", body, headers: { "x-hub-signature-256": "sha256=" + signature },
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  duringWindowCheck = undefined;
  vi.stubGlobal("fetch", mocks.fetch);
  mocks.fetch.mockReset().mockImplementation(async () => Response.json({ messages: [{ id: "wamid.out" }] }));
  mocks.gate.mockResolvedValue({ supabase: mocks.db, merchant: { id: "tenant" } });
  mocks.insert.mockReset().mockResolvedValue({ error: null });
  mocks.db.rpc.mockResolvedValue({ error: null });
  rows = {
    conversations: { id, channel: "whatsapp", merchant_id: "tenant", customer_id: "buyer", ai_paused: true },
    customers: { id: "buyer", merchant_id: "tenant", wa_id: sender, phone: "+21624000000" },
    merchants: {
      id: "tenant", whatsapp_phone_number_id: "123", whatsapp_access_token: "tenant-token",
      is_sandbox: false, account_status: "active", ai_suspended: false,
    },
    messages: { conversation_id: id, direction: "in", created_at: new Date(Date.now() - 1000).toISOString() },
  };
  mocks.db.from.mockImplementation((table: string) => {
    if (table === "agent_events") return { insert: mocks.event.mockResolvedValue({ error: null }) };
    let match = true;
    const query = {
      select: () => query, order: () => query, limit: () => query,
      eq: (key: string, val: unknown) => { match &&= rows[table]?.[key] === val; return query; },
      maybeSingle: async () => {
        if (table === "messages") duringWindowCheck?.();
        return { data: match ? { ...rows[table] } : null, error: null };
      },
      insert: (row: Row) => mocks.insert(table, row),
    };
    return query;
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

describe("Inbox delivery", () => {
  it.each([false, true])("routes a staff reply to the linked WhatsApp sender during takeover (pro=%s)", async pro => {
    expect(await (await staff(pro)).json()).toEqual(expect.objectContaining({ ok: true, status: "accepted" }));
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    const [url, init] = mocks.fetch.mock.calls[0];
    expect(url).toBe("https://graph.facebook.com/v25.0/123/messages");
    expect(init.headers.Authorization).toBe("Bearer tenant-token");
    expect(JSON.parse(init.body)).toMatchObject({ to: sender, text: { body: text } });
    expect(mocks.insert).toHaveBeenCalledWith("messages", expect.objectContaining({
      external_id: "wamid.out", conversation_id: id, direction: "out", body: text,
    }));
    expect(mocks.fetch.mock.invocationCallOrder[0]).toBeLessThan(mocks.insert.mock.invocationCallOrder[0]);
  });
  it("rechecks pause for queued AI replies, while allowing the handover notice", async () => {
    expect(await channelAdapter.sendText(id, text)).toMatchObject({ ok: false, status: "paused" });
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(await channelAdapter.sendText(id, text, "handover")).toMatchObject({ ok: true });
  });
  it("uses local delivery only for a simulator conversation", async () => {
    rows.conversations.channel = "simulator";
    expect(await (await staff()).json()).toEqual({ ok: true, status: "simulated" });
    expect(mocks.insert).toHaveBeenCalledOnce();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
  it("cancels automation if staff take over while the recipient is being prepared", async () => {
    rows.conversations.ai_paused = false;
    duringWindowCheck = () => { rows.conversations.ai_paused = true; };
    expect(await channelAdapter.sendText(id, text)).toMatchObject({ ok:false, status:"paused" });
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.insert).not.toHaveBeenCalled();
  });
  it.each(["instagram", "messenger"])("routes %s staff replies through the linked page", async channel => {
    rows.conversations.channel = channel;
    Object.assign(rows.customers, { instagram_scoped_id:"111", messenger_psid:"222" });
    Object.assign(rows.merchants, {
      instagram_business_id:"333", instagram_page_token:"ig-token", messenger_page_id:"444", messenger_page_token:"page-token",
    });
    mocks.fetch.mockResolvedValueOnce(Response.json({message_id:"mid.123"}));
    expect(await (await staff()).json()).toMatchObject({ok:true,status:"accepted"});
    const [url, init] = mocks.fetch.mock.calls[0];
    expect(url).toBe("https://graph.facebook.com/v25.0/" + (channel === "instagram" ? "333" : "me") + "/messages");
    expect(JSON.parse(init.body).recipient.id).toBe(channel === "instagram" ? "111" : "222");
    expect(mocks.insert).toHaveBeenCalledWith("messages",expect.objectContaining({external_id:"mid.123"}));
  });
  it.each([
    ["conversations", "merchant_id", "another-tenant", 404],
    ["conversations", "channel", "unsupported", 502],
    ["customers", "merchant_id", "another-tenant", 502],
    ["customers", "wa_id", null, 502],
    ["merchants", "whatsapp_access_token", null, 502],
    ["messages", "provider_timestamp", "2020-01-01T12:00:00Z", 409],
  ] as const)("blocks unsafe routing on %s.%s", async (table, field, value, status) => {
    rows[table][field] = value;
    expect((await staff()).status).toBe(status);
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.insert).not.toHaveBeenCalled();
  });
  it("does not misreport a rejection or leak a provider error to staff", async () => {
    mocks.fetch.mockResolvedValueOnce(Response.json({ error: { message: "private details" } }, { status: 400 }));
    const response = await staff(true);
    expect(response.status).toBe(502);
    const body = await response.json();
    expect(body.status).toBe("rejected");
    expect(body.error).not.toContain("private");
    expect(mocks.event).toHaveBeenCalledWith({conversation_id:id,kind:"channel.send_issue",ok:false,
      detail:{code:"rejected",origin:"staff"}});
    expect(mocks.insert).not.toHaveBeenCalled();
  });
  it("does not retry an ambiguous send or invent an outbound message", async () => {
    mocks.fetch.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(Response.json({}));
    for (const pro of [false, true]) expect(await (await staff(pro)).json()).toMatchObject({ ok: false, status: "unknown" });
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    expect(mocks.insert).not.toHaveBeenCalled();
  });
  it("warns against resending after provider acceptance if history storage fails", async () => {
    mocks.insert.mockResolvedValueOnce({ error: { code: "503" } });
    expect(await (await staff()).json()).toMatchObject({ status: "history", error: expect.stringContaining("Don’t resend") });
    expect(mocks.fetch).toHaveBeenCalledOnce();
  });
  it("supports an active AI conversation and a provider-confirmed receipt", async () => {
    rows.conversations.ai_paused = false;
    expect(await channelAdapter.sendText(id, text)).toEqual({ ok: true, status: "accepted" });
    const row = { direction: "out", external_id: "wamid.out" };
    expect(messageStatus(row)).toBe("accepted");
    expect(messageStatus({ ...row, delivery_status: "delivered" })).toBe("delivered");
    expect(messageStatus({ ...row, direction: "in" })).toBeNull();
    const issue = {at:Date.parse("2026-12-22T13:01:00Z"), message:"Check delivery"};
    expect(latestIssue(issue, "2026-12-22T13:00:00Z")).toBe("Check delivery");
    expect(latestIssue(issue, "2026-12-22T13:02:00Z")).toBeNull();
  });
});

describe("Signed WhatsApp webhook", () => {
  const inbound = { from: sender, type: "text", id: "wamid.in", timestamp: "1780000000", text: { body: "Fih parking?" } };
  it("requests a retry on storage failure and runs a saved message only once", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      mocks.insert.mockResolvedValueOnce({ error: { code: "503" } });
      expect((await webhook([inbound])).status).toBe(503);
      expect(mocks.after).not.toHaveBeenCalled();
      expect((await webhook([inbound])).status).toBe(200);
      expect(mocks.insert).toHaveBeenCalledWith("messages", expect.objectContaining({
        external_id: "wamid.in", direction: "in", provider_timestamp: new Date(1780000000000).toISOString(),
      }));
      mocks.insert.mockResolvedValueOnce({ error: { code: "23505" } });
      expect((await webhook([inbound])).status).toBe(200);
      expect(mocks.after).toHaveBeenCalledOnce();
    } finally { log.mockRestore(); }
  });
  it("applies only valid delivery events scoped to the destination and never runs AI for receipts", async () => {
    const response = await webhook([], [{ id: "wamid.out", status: "delivered" }, { id: "ignored", status: "other" }]);
    expect(response.status).toBe(200);
    expect(mocks.db.rpc).toHaveBeenCalledExactlyOnceWith("apply_whatsapp_receipt",
      { destination: "123", provider_id: "wamid.out", receipt: "delivered" });
    expect(mocks.after).not.toHaveBeenCalled();
  });
});
