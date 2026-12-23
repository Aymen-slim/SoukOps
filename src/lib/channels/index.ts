import { createAdminClient } from "@/lib/supabase/admin";
import { makeFacebookAdapter } from "./facebook";
import { simulatorAdapter } from "./simulator";
import type { ChannelAdapter, ChannelButton } from "./types";
import { makeWhatsAppAdapter } from "./whatsapp";
import { DeliveryError, type DeliveryResult } from "./delivery";

type Origin = "automation" | "handover" | { staffMerchantId: string };

// Return a result instead of throwing through an already committed order or booking.
async function route(
  id: string,
  send: (adapter: ChannelAdapter) => Promise<void>,
  origin: Origin,
): Promise<DeliveryResult> {
  let verified = false;
  try {
    const db = createAdminClient();
    let query = db.from("conversations").select("channel, ai_paused, merchant_id, customer_id").eq("id", id);
    if (typeof origin === "object") query = query.eq("merchant_id", origin.staffMerchantId);
    const { data, error } = await query.maybeSingle();
    if (error || !data) throw new DeliveryError("unavailable");
    verified = true;
    if (origin === "automation" && data.ai_paused) throw new DeliveryError("paused");

    // Signing media and resolving recipients can take several round trips.
    // Check again immediately before dispatch, including each part of a multi-message reply.
    const beforeSend = async () => {
      const { data: latest, error } = await db.from("conversations").select("ai_paused")
        .eq("id", id).eq("merchant_id", data.merchant_id).eq("customer_id", data.customer_id)
        .eq("channel", data.channel).maybeSingle();
      if (error || !latest) throw new DeliveryError("unavailable");
      if (origin === "automation" && latest.ai_paused) throw new DeliveryError("paused");
    };
    const adapter = data.channel === "whatsapp" ? makeWhatsAppAdapter(beforeSend)
      : data.channel === "instagram" || data.channel === "messenger" ? makeFacebookAdapter(data.channel, beforeSend)
      : data.channel === "simulator" ? simulatorAdapter : null;
    if (!adapter) throw new DeliveryError("unavailable");
    await send(adapter);
    return { ok: true, status: data.channel === "simulator" ? "simulated" : "accepted" };
  } catch (err) {
    const failure = err instanceof DeliveryError ? err : new DeliveryError("unavailable");
    if (verified && failure.code !== "paused") {
      try {
        const { error } = await createAdminClient().from("agent_events").insert({
          conversation_id: id, kind: "channel.send_issue", ok: false,
          detail: { code: failure.code, origin: typeof origin === "object" ? "staff" : origin },
        });
        if (error) console.error("[delivery] Could not record send issue");
      } catch {
        console.error("[delivery] Could not record send issue");
      }
    }
    return { ok: false, status: failure.code, error: failure.message };
  }
}

export const channelAdapter = {
  sendText(id: string, text: string, origin: Origin = "automation") {
    return route(id, adapter => adapter.sendText(id, text), origin);
  },
  sendImage(id: string, path: string, caption?: string) {
    return route(id, adapter => adapter.sendImage(id, path, caption), "automation");
  },
  sendButtons(id: string, text: string, buttons: ChannelButton[]) {
    return route(id, adapter => adapter.sendButtons(id, text, buttons), "automation");
  },
  sendLocationRequest(id: string, text: string) {
    return route(id, adapter => adapter.sendLocationRequest(id, text), "automation");
  },
  sendPinLink(id: string, url: string, text: string, origin: Origin = "automation") {
    return route(id, adapter => adapter.sendPinLink(id, url, text), origin);
  },
};
