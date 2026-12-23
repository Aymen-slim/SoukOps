import { z } from "zod";
import type { createAdminClient } from "@/lib/supabase/admin";
import { insertOut } from "./simulator";

export const GRAPH_VERSION = "v25.0";
export const GRAPH_BASE = `https://graph.facebook.com/${GRAPH_VERSION}`;

const errors = {
  unavailable: "Couldn’t verify the channel or recipient. Check the linked account.",
  paused: "AI is paused for this conversation.",
  expired: "The reply window has closed. Wait for a new customer message.",
  rejected: "The channel rejected this message. Check the linked account before retrying.",
  unknown: "Delivery is uncertain. Check the original inbox before retrying.",
  history: "The channel accepted this message, but saving it failed. Don’t resend it.",
  media: "Couldn’t prepare the attachment.",
} as const;

export class DeliveryError extends Error {
  constructor(readonly code: keyof typeof errors) {
    super(errors[code]);
  }
}

export type DeliveryResult =
  | { ok: true; status: "simulated" | "accepted" }
  | { ok: false; status: keyof typeof errors; error: string };

type Admin = ReturnType<typeof createAdminClient>;

export async function checkReplyWindow(db: Admin, conversationId: string) {
  const { data, error } = await db.from("messages").select("*")
    .eq("conversation_id", conversationId).eq("direction", "in")
    .order("created_at", { ascending: false }).limit(1).maybeSingle();
  if (error) throw new DeliveryError("unavailable");
  const age = Date.now() - Date.parse(data?.provider_timestamp ?? data?.created_at ?? "");
  if (!Number.isFinite(age) || age < 0 || age >= 24 * 60 * 60 * 1000) throw new DeliveryError("expired");
}

export function messageStatus(row: {
  direction: string; external_id?: string | null; delivery_status?: string | null;
} | undefined) {
  if (row?.direction !== "out" || !row.external_id) return null;
  return row.delivery_status ?? "accepted";
}

// A send can fail before there's an outbound row. Keep an operator-visible
// warning without inserting unsent text into customer history or AI context.
export async function recentSendIssues(db: Admin, conversationIds: string[]) {
  const issues = new Map<string, { at: number; message: string }>();
  if (!conversationIds.length) return issues;
  const { data } = await db.from("agent_events").select("conversation_id, created_at, detail")
    .in("conversation_id", conversationIds).eq("kind", "channel.send_issue")
    .order("created_at", { ascending: false }).limit(200);
  for (const row of data ?? []) {
    if (issues.has(row.conversation_id)) continue;
    const code = row.detail?.code;
    if (typeof code !== "string" || code === "paused" || !Object.hasOwn(errors, code)) continue;
    issues.set(row.conversation_id, { at: Date.parse(row.created_at), message: errors[code as keyof typeof errors] });
  }
  return issues;
}

export function latestIssue(issue: { at: number; message: string } | undefined, lastMessage?: string) {
  return issue && (!lastMessage || issue.at > Date.parse(lastMessage)) ? issue.message : null;
}

const providerId = z.string().trim().min(1).max(512);
const whatsappResponse = z.object({ messages: z.array(z.object({ id: providerId })).min(1) });
const pageResponse = z.object({ message_id: providerId });

/** Do not retry a timeout. The provider may have accepted the request already. */
export async function postMessage(path: string, token: string, payload: unknown, whatsapp = false) {
  let res: Response;
  try {
    res = await fetch(`${GRAPH_BASE}/${path}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(12_000),
    });
  } catch {
    throw new DeliveryError("unknown");
  }
  if (!res.ok) throw new DeliveryError(res.status >= 500 || res.status === 408 ? "unknown" : "rejected");
  const body: unknown = await res.json().catch(() => null);
  const id = whatsapp
    ? whatsappResponse.safeParse(body).data?.messages[0]?.id
    : pageResponse.safeParse(body).data?.message_id;
  if (!id) throw new DeliveryError("unknown");
  return id;
}

export async function recordAccepted(id: string, externalId: string, kind: string, body: string, mediaPath?: string) {
  try {
    await insertOut(id, kind, body, mediaPath, externalId);
  } catch {
    throw new DeliveryError("history");
  }
}
