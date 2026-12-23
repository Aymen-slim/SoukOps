import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { getServerEnv } from "@/lib/env";
import { createAdminClient } from "@/lib/supabase/admin";
import { checkReplyWindow, DeliveryError, GRAPH_BASE, postMessage, recordAccepted } from "./delivery";
import type { ChannelAdapter, ChannelButton } from "./types";

// Customer replies use only the account linked to this workspace.

export interface WhatsAppConfig {
  phoneNumberId: string;
  wabaId: string | null;
  accessToken: string;
  verifyToken: string | null;
  source: "database" | "env";
}

type Admin = ReturnType<typeof createAdminClient>;

export function envWhatsAppConfig(): WhatsAppConfig | null {
  const env = getServerEnv();
  if (!env.WHATSAPP_PHONE_NUMBER_ID || !env.WHATSAPP_ACCESS_TOKEN) return null;
  return {
    phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID,
    wabaId: env.WHATSAPP_WABA_ID ?? null,
    accessToken: env.WHATSAPP_ACCESS_TOKEN,
    verifyToken: env.WHATSAPP_VERIFY_TOKEN ?? null,
    source: "env",
  };
}

/** DB-saved config (Settings wizard) wins; env is the fallback. A missing
 * migration 0002 makes the select fail and we fall back silently. */
export async function resolveWhatsAppConfig(supabase: Admin, merchantId: string): Promise<WhatsAppConfig | null> {
  const { data, error } = await supabase
    .from("merchants")
    .select("whatsapp_phone_number_id, whatsapp_waba_id, whatsapp_access_token, whatsapp_verify_token")
    .eq("id", merchantId)
    .maybeSingle();
  if (!error && data?.whatsapp_phone_number_id && data?.whatsapp_access_token) {
    return {
      phoneNumberId: data.whatsapp_phone_number_id as string,
      wabaId: (data.whatsapp_waba_id as string | null) ?? null,
      accessToken: data.whatsapp_access_token as string,
      verifyToken: (data.whatsapp_verify_token as string | null) ?? null,
      source: "database",
    };
  }
  return envWhatsAppConfig();
}

// ---------------------------------------------------------------- pure bits

export interface InboundWhatsAppMessage {
  phoneNumberId: string | null;
  externalId: string;
  providerTimestamp?: string;
  waId: string;
  profileName: string | null;
  kind: "text" | "button" | "location" | "image" | "audio";
  body: string | null;
  mediaId: string | null;
}

const webhookMessageSchema = z
  .object({
    from: z.string().regex(/^\d{6,15}$/),
    id: z.string().min(1).max(512),
    timestamp: z.string().regex(/^\d{9,10}$/).optional(),
    type: z.string(),
    text: z.object({ body: z.string() }).partial().optional(),
    button: z.object({ text: z.string() }).partial().optional(),
    interactive: z
      .object({
        button_reply: z.object({ id: z.string().optional(), title: z.string().optional() }).optional(),
        list_reply: z.object({ id: z.string().optional(), title: z.string().optional() }).optional(),
      })
      .optional(),
    location: z.object({ latitude: z.number(), longitude: z.number(), name: z.string().optional() }).optional(),
    image: z.object({ id: z.string(), caption: z.string().optional() }).optional(),
    audio: z.object({ id: z.string() }).optional(),
    voice: z.object({ id: z.string() }).optional(),
  })
  .passthrough();

const webhookValue = z.object({
  metadata: z.object({ phone_number_id: z.string() }).optional(),
  contacts: z.array(z.object({ wa_id: z.string(), profile: z.object({ name: z.string().optional() }).optional() })).optional(),
  messages: z.array(z.unknown()).optional(),
  statuses: z.array(z.unknown()).optional(),
});
const envelope = z.object({
  entry: z.array(z.object({ changes: z.array(z.object({ value: z.unknown() })) })),
});
function* webhookValues(payload: unknown) {
  const root = envelope.safeParse(payload);
  if (!root.success) return;
  for (const entry of root.data.entry) {
    for (const change of entry.changes) {
      const parsed = webhookValue.safeParse(change.value);
      if (parsed.success) yield parsed.data;
    }
  }
}

const receiptSchema = z.object({
  id: z.string().min(1).max(512),
  status: z.enum(["sent", "delivered", "read", "failed"]),
});
export function* parseWhatsAppReceipts(payload: unknown) {
  for (const value of webhookValues(payload)) {
    const destination = value.metadata?.phone_number_id;
    if (!destination || !/^\d+$/.test(destination)) continue;
    for (const raw of value.statuses ?? []) {
      const parsed = receiptSchema.safeParse(raw);
      if (parsed.success) yield { destination, provider_id: parsed.data.id, receipt: parsed.data.status };
    }
  }
}

/** Extracts buyer messages from a Cloud API webhook payload. Statuses and
 * other change types yield nothing. Unknown shapes are skipped, not thrown. */
export function parseWebhookPayload(payload: unknown): InboundWhatsAppMessage[] {
  const out: InboundWhatsAppMessage[] = [];
  for (const value of webhookValues(payload)) {
    if (!value?.messages?.length) continue;
    const names = new Map(
      (value.contacts ?? []).map((c) => [c.wa_id ?? "", c.profile?.name ?? null] as const),
    );
    for (const raw of value.messages) {
      const parsed = webhookMessageSchema.safeParse(raw);
      if (!parsed.success) continue;
      const m = parsed.data;
      const phoneNumberId = z.string().regex(/^\d+$/).safeParse(value.metadata?.phone_number_id);
      const base = {
        phoneNumberId: phoneNumberId.success ? phoneNumberId.data : null, externalId: m.id,
        waId: m.from, profileName: names.get(m.from) ?? null, mediaId: null,
        providerTimestamp: m.timestamp ? new Date(Number(m.timestamp) * 1000).toISOString() : undefined,
      };
      if (m.type === "text" && m.text?.body) {
        out.push({ ...base, kind: "text", body: m.text.body });
      } else if (m.type === "button" && m.button?.text) {
        out.push({ ...base, kind: "button", body: m.button.text });
      } else if (m.type === "interactive") {
        const title = m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title;
        if (title) out.push({ ...base, kind: "button", body: title });
      } else if (m.type === "location" && m.location) {
        out.push({
          ...base,
          kind: "location",
          body: `location:${m.location.latitude},${m.location.longitude}${m.location.name ? ` (${m.location.name})` : ""}`,
        });
      } else if (m.type === "image" && m.image?.id) {
        out.push({ ...base, kind: "image", body: m.image.caption ?? null, mediaId: m.image.id });
      } else if ((m.type === "audio" && m.audio?.id) || (m.type === "voice" && m.voice?.id)) {
        out.push({ ...base, kind: "audio", body: null, mediaId: (m.audio?.id ?? m.voice?.id) as string });
      }
    }
  }
  return out;
}

/** `X-Hub-Signature-256: sha256=<hmac>` check requires a configured app secret. */
export function verifyWebhookSignature(rawBody: string, signatureHeader: string | null, appSecret: string | undefined): boolean {
  if (!appSecret) return false;
  if (!signatureHeader?.startsWith("sha256=")) return false;
  const expected = createHmac("sha256", appSecret).update(rawBody).digest("hex");
  const given = signatureHeader.slice("sha256=".length);
  if (!/^[a-f0-9]{64}$/.test(given)) return false;
  return timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

export function truncateButtonTitle(title: string): string {
  return title.length <= 20 ? title : `${title.slice(0, 19)}…`;
}

export function buildTextPayload(to: string, text: string) {
  return { messaging_product: "whatsapp", recipient_type: "individual", to, type: "text", text: { body: text } };
}

export function buildButtonsPayload(to: string, text: string, buttons: ChannelButton[]) {
  return {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to,
    type: "interactive",
    interactive: {
      type: "reply_button",
      body: { text },
      action: {
        buttons: buttons.slice(0, 3).map((b, i) => ({
          type: "reply",
          reply: { id: b.id || `btn_${i}`, title: truncateButtonTitle(b.title) },
        })),
      },
    },
  };
}

export function buildImagePayload(to: string, link: string, caption?: string) {
  return {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to,
    type: "image",
    image: { link, ...(caption ? { caption } : {}) },
  };
}

export function buildLocationRequestPayload(to: string, text: string) {
  return {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to,
    type: "interactive",
    interactive: { type: "location_request_message", body: { text }, action: { name: "send_location" } },
  };
}

// ------------------------------------------------------------- Graph client

async function graph(config: WhatsAppConfig, path: string, init?: RequestInit): Promise<unknown> {
  const res = await fetch(`${GRAPH_BASE}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${config.accessToken}`, "Content-Type": "application/json", ...(init?.headers ?? {}) },
  });
  const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
  if (!res.ok) throw new Error(`WhatsApp Graph ${res.status}: ${body?.error?.message ?? "unknown error"}`);
  return body;
}

// ------------------------------------------------------- Embedded Signup

/** Session-info message the Embedded Signup popup posts back to the opener. */
export function parseEmbeddedSignupMessage(data: unknown): { wabaId: string; phoneNumberId: string } | null {
  const msg = data as { type?: string; event?: string; data?: { waba_id?: unknown; phone_number_id?: unknown } } | null;
  if (!msg || msg.type !== "WA_EMBEDDED_SIGNUP" || msg.event !== "FINISH") return null;
  const wabaId = typeof msg.data?.waba_id === "string" ? msg.data.waba_id : null;
  const phoneNumberId = typeof msg.data?.phone_number_id === "string" ? msg.data.phone_number_id : null;
  return wabaId && phoneNumberId ? { wabaId, phoneNumberId } : null;
}

export function buildTokenExchangeUrl(appId: string, appSecret: string, code: string, redirectUri?: string): string {
  const params = new URLSearchParams({ client_id: appId, client_secret: appSecret, code });
  // Required when the code came from the OAuth redirect dialog: Meta checks
  // it is identical to the redirect_uri of the authorization request.
  if (redirectUri) params.set("redirect_uri", redirectUri);
  return `${GRAPH_BASE}/oauth/access_token?${params.toString()}`;
}

export interface EmbeddedSignupResult {
  config: WhatsAppConfig;
  info: WhatsAppConnectionInfo;
}

/**
 * One-click link, server half: exchange the Facebook Login code for a
 * business access token, subscribe this app to the seller's WABA webhook,
 * and prove the token by reading the phone number. The caller persists the
 * returned config; the token never goes back to the browser.
 */
export async function completeEmbeddedSignup(input: {
  code: string;
  wabaId: string;
  phoneNumberId: string;
  verifyToken: string;
}): Promise<EmbeddedSignupResult> {
  const env = getServerEnv();
  const appId = env.META_APP_ID;
  const appSecret = env.META_APP_SECRET ?? env.WHATSAPP_APP_SECRET;
  if (!appId || !appSecret) {
    throw new Error("Embedded Signup not configured: META_APP_ID / META_APP_SECRET missing in .env.local.");
  }
  const res = await fetch(buildTokenExchangeUrl(appId, appSecret, input.code));
  const body = (await res.json().catch(() => null)) as { access_token?: string; error?: { message?: string } } | null;
  if (!res.ok || !body?.access_token) {
    throw new Error(`Facebook code exchange failed: ${body?.error?.message ?? res.status}`);
  }
  const config: WhatsAppConfig = {
    phoneNumberId: input.phoneNumberId,
    wabaId: input.wabaId,
    accessToken: body.access_token,
    verifyToken: input.verifyToken,
    source: "database",
  };
  const info = await connectWhatsAppWithToken(config);
  return { config, info };
}

/** Subscribes the app to the WABA webhook and proves the token works. */
export async function connectWhatsAppWithToken(config: WhatsAppConfig): Promise<WhatsAppConnectionInfo> {
  if (config.wabaId) {
    await graph(config, `/${config.wabaId}/subscribed_apps`, { method: "POST", body: JSON.stringify({}) });
  }
  return testWhatsAppConnection(config);
}

/**
 * OAuth-redirect variant of Embedded Signup: the redirect only returns a
 * code (no session-info message like the JS popup), so after the exchange
 * we discover the seller's WABA from the token's granular scopes and take
 * its first phone number.
 */
async function graphGet(accessToken: string, path: string): Promise<unknown> {
  const res = await fetch(`${GRAPH_BASE}${path}`, { headers: { Authorization: `Bearer ${accessToken}` } });
  if (!res.ok) return null;
  return res.json().catch(() => null);
}

export async function discoverWhatsAppAccount(accessToken: string): Promise<{ wabaId: string; phoneNumberId: string }> {
  const env = getServerEnv();
  const appId = env.META_APP_ID;
  const appSecret = env.META_APP_SECRET ?? env.WHATSAPP_APP_SECRET;
  if (!appId || !appSecret) throw new Error("META_APP_ID / META_APP_SECRET missing in .env.local.");

  // Strategy 1: the token's granular scopes carry the WABA as target_ids.
  const debugUrl = `${GRAPH_BASE}/debug_token?input_token=${encodeURIComponent(accessToken)}&access_token=${encodeURIComponent(`${appId}|${appSecret}`)}`;
  const debugRes = await fetch(debugUrl);
  const debugBody = (await debugRes.json().catch(() => null)) as {
    data?: { granular_scopes?: Array<{ scope?: string; target_ids?: string[] }> };
  } | null;
  const scopes = debugBody?.data?.granular_scopes ?? [];
  console.log("[whatsapp] discovery scopes:", scopes.map((s) => `${s.scope}:[${(s.target_ids ?? []).join(",")}]`).join(" "));
  let wabaId = scopes.flatMap((s) => s.target_ids ?? [])[0] ?? null;

  // Strategy 2: walk the user's businesses to their WhatsApp accounts.
  if (!wabaId) {
    const businesses = (await graphGet(accessToken, "/me/businesses?fields=id,name")) as {
      data?: Array<{ id: string }>;
    } | null;
    for (const business of businesses?.data ?? []) {
      for (const edge of ["owned_whatsapp_business_accounts", "client_whatsapp_business_accounts"] as const) {
        const wabas = (await graphGet(accessToken, `/${business.id}/${edge}?fields=id,name`)) as {
          data?: Array<{ id: string }>;
        } | null;
        if (wabas?.data?.[0]?.id) {
          wabaId = wabas.data[0].id;
          break;
        }
      }
      if (wabaId) break;
    }
  }

  if (!wabaId) throw new Error("No WhatsApp Business account found on this Facebook login. Create one in the signup flow, then retry.");
  const config: WhatsAppConfig = { phoneNumberId: "", wabaId, accessToken, verifyToken: null, source: "database" };
  const numbers = (await graph(config, `/${wabaId}/phone_numbers?fields=id,display_phone_number`)) as {
    data?: Array<{ id: string }>;
  } | null;
  const phoneNumberId = numbers?.data?.[0]?.id;
  if (!phoneNumberId) throw new Error("No phone number found on the WhatsApp Business account. Add a number in Meta, then retry.");
  return { wabaId, phoneNumberId };
}

/** Exchanges an OAuth code for a business access token (shared by the
 * WhatsApp, Messenger and Instagram redirect callbacks). */
export async function exchangeOAuthCode(code: string): Promise<string> {
  const env = getServerEnv();
  const appId = env.META_APP_ID;
  const appSecret = env.META_APP_SECRET ?? env.WHATSAPP_APP_SECRET;
  if (!appId || !appSecret) throw new Error("META_APP_ID / META_APP_SECRET missing in .env.local.");
  const redirectUri = `${env.APP_BASE_URL.replace(/\/$/, "")}/api/meta/oauth/callback`;
  const res = await fetch(buildTokenExchangeUrl(appId, appSecret, code, redirectUri));
  const body = (await res.json().catch(() => null)) as { access_token?: string; error?: { message?: string } } | null;
  if (!res.ok || !body?.access_token) {
    throw new Error(`Facebook code exchange failed: ${body?.error?.message ?? res.status}`);
  }
  return body.access_token;
}

export interface WhatsAppConnectionInfo {
  displayPhoneNumber: string | null;
  verifiedName: string | null;
  qualityRating: string | null;
}

/** One-click proof the pasted credentials work (Settings wizard). */
export async function testWhatsAppConnection(config: WhatsAppConfig): Promise<WhatsAppConnectionInfo> {
  const data = (await graph(
    config,
    `/${config.phoneNumberId}?fields=display_phone_number,verified_name,quality_rating`,
  )) as { display_phone_number?: string; verified_name?: string; quality_rating?: string } | null;
  return {
    displayPhoneNumber: data?.display_phone_number ?? null,
    verifiedName: data?.verified_name ?? null,
    qualityRating: data?.quality_rating ?? null,
  };
}

export async function sendWhatsAppTestMessage(config: WhatsAppConfig, toDigits: string): Promise<void> {
  await postMessage(config.phoneNumberId, config.accessToken, buildTextPayload(toDigits, "Wassalha: your WhatsApp is connected ✅"), true);
}

async function downloadMedia(config: WhatsAppConfig, mediaId: string): Promise<{ buffer: Buffer; mime: string }> {
  const meta = (await graph(config, `/${mediaId}`)) as { url?: string; mime_type?: string } | null;
  if (!meta?.url) throw new Error("WhatsApp media URL missing");
  const res = await fetch(meta.url, { headers: { Authorization: `Bearer ${config.accessToken}` } });
  if (!res.ok) throw new Error(`WhatsApp media download failed: ${res.status}`);
  return { buffer: Buffer.from(await res.arrayBuffer()), mime: meta.mime_type ?? "application/octet-stream" };
}

// ------------------------------------------------------------------- adapter

async function sendGraph(supabase: Admin, conversationId: string, beforeSend: BeforeSend, payloadFor: (to: string) => unknown) {
  const { data: conversation } = await supabase.from("conversations")
    .select("merchant_id, customer_id").eq("id", conversationId).eq("channel", "whatsapp").maybeSingle();
  if (!conversation?.customer_id) throw new DeliveryError("unavailable");
  const [{ data: customer }, config] = await Promise.all([
    supabase.from("customers").select("wa_id")
      .eq("merchant_id", conversation.merchant_id).eq("id", conversation.customer_id).maybeSingle(),
    resolveWhatsAppConfig(supabase, conversation.merchant_id),
  ]);
  // A phone collected during checkout may belong to someone else.
  const to = customer?.wa_id;
  if (typeof to !== "string" || !/^\d{6,15}$/.test(to) || config?.source !== "database") {
    throw new DeliveryError("unavailable");
  }
  await checkReplyWindow(supabase, conversationId);
  await beforeSend();
  return postMessage(config.phoneNumberId, config.accessToken, payloadFor(to), true);
}

async function signedMediaUrl(supabase: Admin, mediaPath: string): Promise<string | null> {
  const prefixed = mediaPath.match(/^([a-z-]+):(.+)$/);
  const bucket = prefixed ? prefixed[1] : "buyer-media";
  const path = prefixed ? prefixed[2] : mediaPath;
  const { data } = await supabase.storage.from(bucket).createSignedUrl(path, 3600);
  return data?.signedUrl ?? null;
}

type BeforeSend = () => Promise<void>;

export function makeWhatsAppAdapter(beforeSend: BeforeSend): ChannelAdapter {
  return {
    async sendText(id, text) {
      const externalId = await sendGraph(createAdminClient(), id, beforeSend, to => buildTextPayload(to, text));
      await recordAccepted(id, externalId, "text", text);
    },
    async sendImage(id, mediaPath, caption) {
      const db = createAdminClient();
      const link = await signedMediaUrl(db, mediaPath).catch(() => null);
      if (!link) throw new DeliveryError("media");
      const externalId = await sendGraph(db, id, beforeSend, to => buildImagePayload(to, link, caption));
      await recordAccepted(id, externalId, "image", caption ?? "", mediaPath);
    },
    async sendButtons(id, text, buttons) {
      const externalId = await sendGraph(createAdminClient(), id, beforeSend, to => buildButtonsPayload(to, text, buttons));
      await recordAccepted(id, externalId, "buttons", JSON.stringify({ text, buttons }));
    },
    async sendLocationRequest(id, text) {
      const externalId = await sendGraph(createAdminClient(), id, beforeSend, to => buildLocationRequestPayload(to, text));
      await recordAccepted(id, externalId, "location_request", text);
    },
    async sendPinLink(id, url, text) {
      const externalId = await sendGraph(createAdminClient(), id, beforeSend, to => buildTextPayload(to, `${text}\n${url}`));
      await recordAccepted(id, externalId, "pin_link", JSON.stringify({ text, url }));
    },
  };
}

export { downloadMedia as downloadWhatsAppMedia };
