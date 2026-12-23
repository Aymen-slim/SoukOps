import { after, NextResponse } from "next/server";
import {
  downloadWhatsAppMedia,
  parseWebhookPayload,
  parseWhatsAppReceipts,
  resolveWhatsAppConfig,
  verifyWebhookSignature,
  type InboundWhatsAppMessage,
} from "@/lib/channels/whatsapp";
import { oggOpusToWav16k } from "@/lib/channels/oggToWav";
import { merchantForWhatsAppPhone } from "@/lib/dashboard/merchant";
import { getServerEnv } from "@/lib/env";
import { burstDelayMs, runTurn } from "@/lib/pipeline/handleTurn";
import { createAdminClient } from "@/lib/supabase/admin";

type Admin = ReturnType<typeof createAdminClient>;

/** Meta subscription handshake: GET ?hub.mode=subscribe&hub.verify_token=… */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const mode = url.searchParams.get("hub.mode");
  const token = url.searchParams.get("hub.verify_token");
  const challenge = url.searchParams.get("hub.challenge");
  const expected = getServerEnv().WHATSAPP_VERIFY_TOKEN;
  if (mode === "subscribe" && expected && token === expected && challenge) {
    return new NextResponse(challenge, { status: 200 });
  }
  return NextResponse.json({ error: "verification failed" }, { status: 403 });
}

async function findOrCreateConversation(
  supabase: Admin,
  merchantId: string,
  message: InboundWhatsAppMessage,
): Promise<string> {
  const phone = `+${message.waId}`;
  const bySender = await supabase
    .from("customers")
    .select("id")
    .eq("merchant_id", merchantId)
    .eq("wa_id", message.waId)
    .maybeSingle();
  if (bySender.error) throw new Error("Customer lookup failed");
  let customer = bySender.data;
  if (!customer) {
    const byPhone = await supabase
      .from("customers")
      .select("id")
      .eq("merchant_id", merchantId)
      .eq("phone", phone)
      .is("wa_id", null)
      .maybeSingle();
    if (byPhone.error) throw new Error("Customer phone lookup failed");
    if (byPhone.data) {
      const linked = await supabase.from("customers").update({ wa_id: message.waId })
        .eq("merchant_id", merchantId).eq("id", byPhone.data.id).is("wa_id", null)
        .select("id").single();
      if (linked.error || !linked.data) throw new Error("Customer link failed");
      customer = linked.data;
    }
  }
  if (!customer) {
    const { data: created, error } = await supabase
      .from("customers")
      .insert({ merchant_id: merchantId, name: message.profileName, phone, wa_id: message.waId })
      .select("id")
      .single();
    if (error || !created) throw new Error(`customer insert failed: ${error?.message}`);
    customer = created;
  }

  const { data: existing, error: lookupError } = await supabase
    .from("conversations")
    .select("id")
    .eq("merchant_id", merchantId)
    .eq("customer_id", customer.id as string)
    .eq("channel", "whatsapp")
    .order("updated_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (lookupError) throw new Error("Conversation lookup failed");
  if (existing) return existing.id as string;
  const { data: created, error } = await supabase
    .from("conversations")
    .insert({ merchant_id: merchantId, customer_id: customer.id, channel: "whatsapp" })
    .select("id")
    .single();
  if (error || !created) throw new Error(`conversation insert failed: ${error?.message}`);
  return created.id as string;
}

async function storeInbound(supabase: Admin, merchantId: string, message: InboundWhatsAppMessage): Promise<{ conversationId: string; kind: "text" | "image" | "audio" | "button" } | null> {
  const conversationId = await findOrCreateConversation(supabase, merchantId, message);

  let kind: "text" | "image" | "audio" | "button" = message.kind === "location" ? "text" : message.kind;
  let mediaPath: string | null = null;
  if ((message.kind === "image" || message.kind === "audio") && message.mediaId) {
    const config = await resolveWhatsAppConfig(supabase, merchantId);
    if (config?.source === "database" && config.phoneNumberId === message.phoneNumberId) {
      try {
        const media = await downloadWhatsAppMedia(config, message.mediaId);
        let bytes: Buffer = media.buffer;
        let ext = message.kind === "image" ? (media.mime.includes("png") ? "png" : "jpg") : "ogg";
        if (message.kind === "audio") {
          bytes = await oggOpusToWav16k(media.buffer);
          ext = "wav";
        }
        mediaPath = `${conversationId}/${message.externalId}.${ext}`;
        const { error: uploadError } = await supabase.storage
          .from("buyer-media")
          .upload(mediaPath, bytes, {
            contentType: message.kind === "audio" ? "audio/wav" : media.mime,
            upsert: true,
          });
        if (uploadError) throw new Error(uploadError.message);
      } catch {
        console.error("[whatsapp] media processing failed");
        mediaPath = null;
        if (message.kind === "audio") kind = "text"; // body explains below
      }
    } else throw new Error("WhatsApp media account unavailable");
  }

  const row = {
    conversation_id: conversationId,
    external_id: message.externalId,
    direction: "in",
    kind: kind === "button" ? "text" : kind,
    body:
      message.kind === "audio" && kind === "text"
        ? "(unreadable voice note — ask the customer to try again)"
        : message.body,
    media_path: mediaPath,
  };
  // Older workspaces can still receive messages while 0016 is rolling out.
  let { error } = await supabase.from("messages").insert({ ...row, provider_timestamp: message.providerTimestamp });
  if (error?.code === "PGRST204" && error.message.includes("provider_timestamp")) {
    ({ error } = await supabase.from("messages").insert(row));
  }
  if (error) {
    // Unique external_id: Meta retried a delivery we already stored.
    if (error.code === "23505") return null;
    throw new Error(`message insert failed: ${error.message}`);
  }
  return { conversationId, kind };
}

/**
 * Acknowledge only saved or intentionally ignored messages. On a partial
 * failure, unique external_id keeps retries from running the same turn twice.
 * Buyer text stays untrusted: it only becomes a `messages` row; `runTurn`'s
 * policy engine decides every write, exactly like the simulator channel.
 */
export async function POST(request: Request) {
  const raw = await request.text();
  const env = getServerEnv();
  if (!verifyWebhookSignature(raw, request.headers.get("x-hub-signature-256"), env.WHATSAPP_APP_SECRET ?? env.META_APP_SECRET)) {
    return NextResponse.json({ error: "bad signature" }, { status: 401 });
  }
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: "invalid json" }, { status: 400 });
  }

  const supabase = createAdminClient();
  const byConversation = new Map<string, "text" | "image" | "audio" | "button">();
  const destinations = new Map<string, Awaited<ReturnType<typeof merchantForWhatsAppPhone>>>();
  let stored = 0;
  let failed = false;
  for (const message of parseWebhookPayload(payload)) {
    try {
      const destination = message.phoneNumberId;
      if (!destination) continue;
      if (!destinations.has(destination)) destinations.set(destination, await merchantForWhatsAppPhone(supabase, destination));
      const merchant = destinations.get(destination);
      if (!merchant || merchant.account_status === "suspended") continue;
      const row = await storeInbound(supabase, merchant.id, message);
      if (!row) continue;
      stored++;
      if (!merchant.ai_suspended) byConversation.set(row.conversationId, row.kind);
    } catch {
      failed = true;
      console.error("[whatsapp] inbound storage failed");
    }
  }
  for (const receipt of parseWhatsAppReceipts(payload)) {
    try {
      const { error } = await supabase.rpc("apply_whatsapp_receipt", receipt);
      if (error) failed = true;
    } catch {
      failed = true;
    }
  }
  for (const [conversationId, kind] of byConversation) {
    after(async () => {
      await new Promise((resolve) => setTimeout(resolve, burstDelayMs(kind)));
      await runTurn(conversationId).catch((err) => {
        console.error(`[handleTurn] whatsapp ${conversationId}:`, err);
      });
    });
  }
  return NextResponse.json({ received: !failed, stored }, { status: failed ? 503 : 200 });
}
