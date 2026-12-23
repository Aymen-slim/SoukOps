"use client";

import { useRef, useState } from "react";

type Draft = { text: string; sending?: boolean; error?: string };
const uncertain = "Couldn’t confirm the send. Check the conversation before trying again.";

/** A delayed response can only clear the text that was submitted for that thread. */
export function useReplyDrafts(id: string | null) {
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const pending = useRef(new Set<string>());
  const current = id ? drafts[id] : undefined;
  const text = current?.text ?? "";
  function change(value: string) {
    if (id) setDrafts(prev => ({ ...prev, [id]: { text: value, sending: prev[id]?.sending } }));
  }
  async function send(url: string, extra: Record<string, string> = {}) {
    if (!id || !text.trim() || pending.current.has(id)) return false;
    pending.current.add(id);
    setDrafts(prev => ({ ...prev, [id]: { text, sending: true } }));
    let error: string | undefined;
    let accepted = false;
    try {
      const res = await fetch(url, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...extra, text: text.trim() }),
      });
      const body = await res.json().catch(() => null);
      accepted = (res.ok && body?.ok === true) || body?.status === "history";
      if (!res.ok || !accepted) error = typeof body?.error === "string" ? body.error : uncertain;
    } catch {
      error = uncertain;
    } finally {
      pending.current.delete(id);
      setDrafts(prev => {
        const latest = prev[id]?.text ?? "";
        return { ...prev, [id]: { text: accepted && latest === text ? "" : latest, error } };
      });
    }
    return accepted;
  }
  return { text, change, send, sending: Boolean(current?.sending), error: current?.error };
}
