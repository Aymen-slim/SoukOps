"use client";

import { useEffect, useState } from "react";
import { Inbox01, PauseCircle, PlayCircle, Send01 } from "@untitledui/icons";
import { usePoll } from "@/app/dashboard/use-poll";
import { useReplyDrafts } from "@/app/dashboard/use-reply-drafts";
import { Badge } from "@/components/base/badges/badges";
import { Button } from "@/components/base/buttons/button";
import { TextArea } from "@/components/base/textarea/textarea";
import { Alert } from "@/components/foundations/alert/alert";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/foundations/card/card";
import { formatMillimesForChat } from "@/lib/domain/pricing";

interface InboxConversationSummary {
  id: string;
  sendIssue: string | null;
  deliveryStatus: string | null;
  channel: string;
  aiPaused: boolean;
  clientName: string | null;
  phone: string | null;
  matchedServiceTitle: string | null;
  leadScore?: number | null;
  leadStage?: string | null;
  conversationPosture?: string | null;
  updatedAt: string;
  lastMessage: string | null;
  lastDirection: string | null;
  inquiry: {
    id: string;
    status: string;
    scopeSummary: string;
    budgetMillimes: number | null;
    requestedDate: string | null;
  } | null;
  unreadAlert: {
    id: string;
    severity: string;
    title: string;
  } | null;
}

interface InboxThreadDetail {
  conversation: {
    id: string;
    channel: string;
    ai_paused: boolean;
    slots: Record<string, unknown>;
    updated_at: string;
  };
  customer: { id: string; name: string | null; phone: string | null } | null;
  inquiry: {
    id: string;
    status: string;
    scope_summary: string;
    requested_date: string | null;
    location_text: string | null;
    budget_millimes: number | null;
  } | null;
  messages: Array<{
    id: string;
    direction: "in" | "out";
    deliveryStatus: string | null;
    kind: string;
    body: string | null;
    created_at: string;
  }>;
}

function renderMessageBody(kind: string, body: string | null): string {
  if (!body) return "(media attachment)";
  if (kind === "pin_link" || kind === "buttons") {
    try {
      const parsed = JSON.parse(body) as { text?: string; url?: string };
      return parsed.url ? `${parsed.text ?? "Location pin"} — ${parsed.url}` : (parsed.text ?? body);
    } catch {
      return body;
    }
  }
  return body;
}

export default function ProInboxPage() {
  const { data: listData, error: listErr, reload: reloadList } = usePoll<{
    conversations: InboxConversationSummary[];
  }>("/api/pro/inbox", 4_000);

  const conversations = listData?.conversations ?? [];
  const [selectedId, setSelectedId] = useState<string | null>(null);
  useEffect(() => {
    const open = new URLSearchParams(window.location.search).get("open");
    if (open && /^[0-9a-f-]{36}$/i.test(open)) setSelectedId(open);
  }, []);
  const activeId = selectedId ?? conversations[0]?.id ?? null;

  const { data: thread, reload: reloadThread } = usePoll<InboxThreadDetail>(
    activeId ? `/api/pro/inbox?conversationId=${activeId}` : null,
    3_000,
  );

  const draft = useReplyDrafts(activeId);
  const [toggling, setToggling] = useState(false);
  const [actionErr, setActionErr] = useState<string | null>(null);

  const activeSummary = conversations.find((c) => c.id === activeId) ?? null;
  const aiPaused = thread?.conversation.ai_paused ?? activeSummary?.aiPaused ?? false;

  async function sendReply() {
    if (activeId && await draft.send("/api/pro/inbox", { conversationId: activeId, action: "reply" })) {
      await Promise.all([reloadThread(), reloadList()]);
    }
  }

  async function toggleAiPause() {
    if (!activeId) return;
    setToggling(true);
    setActionErr(null);
    try {
      const res = await fetch("/api/pro/inbox", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: activeId,
          action: aiPaused ? "resume" : "pause",
        }),
      });
      if (res.ok) {
        await Promise.all([reloadThread(), reloadList()]);
      } else setActionErr("Couldn’t change AI status.");
    } catch {
      setActionErr("Couldn’t confirm AI status. Check the conversation.");
    } finally {
      setToggling(false);
    }
  }

  return (
    <div className="flex flex-col gap-5">
      <div>
        <h1 className="text-2xl font-semibold tracking-[-0.025em] text-[#09090B] sm:text-[1.75rem]">
          Style-Cloned DM Conversations
        </h1>
        <p className="mt-1 text-sm text-[#52525B]">
          Review live Derja, French, Arabic &amp; English conversations, inspect extracted client context, or step in anytime.
        </p>
      </div>

      {listErr ? <Alert color="error">{listErr}</Alert> : null}
      {actionErr ? <Alert color="error">{actionErr}</Alert> : null}

      <div className="grid gap-5 lg:grid-cols-[330px_minmax(0,1fr)]">
        {/* Conversation List */}
        <Card className="h-fit">
          <CardHeader className="border-b border-[#EFEFF1]">
            <CardTitle className="flex items-center justify-between text-base">
              <span className="flex items-center gap-2">
                <Inbox01 className="size-4 text-zinc-800" aria-hidden="true" />
                Threads
              </span>
              <span className="font-mono text-xs tabular-nums text-[#71717A]">
                {conversations.length}
              </span>
            </CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col divide-y divide-[#EFEFF1] p-0">
            {conversations.length === 0 ? (
              <p className="p-5 text-sm text-[#52525B]">
                No DM threads yet. Test a live conversation from the <strong>Live DM Demo</strong> button in the top bar.
              </p>
            ) : (
              conversations.map((conv) => {
                const selected = conv.id === activeId;
                return (
                  <button
                    key={conv.id}
                    type="button"
                    onClick={() => setSelectedId(conv.id)}
                    className={`flex w-full cursor-pointer flex-col gap-1.5 px-4 py-3.5 text-left transition-colors ${
                      selected ? "bg-zinc-100" : "bg-white hover:bg-[#F8F8F7]"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-sm font-medium text-[#09090B]">
                        {conv.clientName ?? conv.phone ?? "New Client"}
                      </span>
                      <div className="flex shrink-0 items-center gap-1">
                        {conv.leadStage === "hot" || conv.leadStage === "booked" ? (
                          <Badge
                            color={conv.leadStage === "booked" ? "success" : "error"}
                            size="sm"
                            className="font-mono text-[10px] uppercase"
                          >
                            {conv.leadStage}
                          </Badge>
                        ) : null}
                        {conv.unreadAlert ? (
                          <Badge color="error" size="sm" className="font-mono text-[10px] uppercase">
                            {conv.unreadAlert.severity}
                          </Badge>
                        ) : null}
                        <Badge
                          color={conv.aiPaused ? "warning" : "brand"}
                          size="sm"
                          className="font-mono text-[10px] uppercase"
                        >
                          {conv.aiPaused ? "Paused" : "AI"}
                        </Badge>
                      </div>
                    </div>
                    {conv.matchedServiceTitle ? (
                      <p className="truncate font-mono text-[11px] text-zinc-700">
                        {conv.matchedServiceTitle}
                      </p>
                    ) : null}
                    <p className="line-clamp-2 text-xs text-[#52525B]" dir="auto">
                      {conv.lastMessage ?? "No messages yet"}
                    </p>
                      {(conv.sendIssue || conv.deliveryStatus === "failed") && <Badge color="error" size="sm">Check delivery</Badge>}
                  </button>
                );
              })
            )}
          </CardContent>
        </Card>

        {/* Thread Detail + Context Card */}
        <Card className="flex min-h-[540px] flex-col">
          {!activeId ? (
            <CardContent className="flex flex-1 items-center justify-center p-8 text-sm text-[#52525B]">
              Select a conversation to view messages and client intake context.
            </CardContent>
          ) : (
            <>
              <CardHeader className="flex flex-wrap items-start justify-between gap-3 border-b border-[#E4E4E7]">
                <div>
                  <CardTitle className="text-base">
                    {activeSummary?.clientName ?? thread?.customer?.name ?? "Client Thread"}
                  </CardTitle>
                  <CardDescription className="mt-0.5 flex flex-wrap items-center gap-2 font-mono text-xs">
                    <span>{activeSummary?.phone ?? thread?.customer?.phone ?? "No phone captured yet"}</span>
                    <span>·</span>
                    <span className="uppercase">{thread?.conversation.channel ?? activeSummary?.channel ?? "DM"}</span>
                  </CardDescription>
                </div>
                <Button
                  size="sm"
                  color={aiPaused ? "primary" : "secondary"}
                  iconLeading={aiPaused ? PlayCircle : PauseCircle}
                  isDisabled={toggling}
                  onClick={() => void toggleAiPause()}
                >
                  {aiPaused ? "Resume AI" : "Take Over (Pause AI)"}
                </Button>
              </CardHeader>

              {/* Extracted Client Context Strip */}
              {thread?.inquiry ? (
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E4E4E7] bg-[#FAFAF9] px-5 py-3 text-xs">
                  <div className="flex flex-wrap items-center gap-3">
                    <span className="font-semibold text-[#09090B]">
                      {thread.inquiry.scope_summary}
                    </span>
                    {thread.inquiry.requested_date ? (
                      <span className="font-mono text-[#52525B]">
                        Date: {thread.inquiry.requested_date}
                      </span>
                    ) : null}
                    {thread.inquiry.location_text ? (
                      <span className="font-mono text-[#52525B]">
                        Location: {thread.inquiry.location_text}
                      </span>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-2">
                    {thread.inquiry.budget_millimes != null ? (
                      <span className="font-mono font-semibold tabular-nums text-zinc-700">
                        {formatMillimesForChat(thread.inquiry.budget_millimes)}
                      </span>
                    ) : null}
                    <Badge color="gray" size="sm" className="font-mono text-[10px] uppercase">
                      {thread.inquiry.status.replace(/_/g, " ")}
                    </Badge>
                  </div>
                </div>
              ) : null}

              {/* Message Feed */}
              <CardContent className="flex max-h-[380px] flex-1 flex-col gap-3 overflow-y-auto bg-[#F8F8F7] p-5">
                {(thread?.messages ?? []).map((msg) => {
                  const isClient = msg.direction === "in";
                  return (
                    <div
                      key={msg.id}
                      className={`max-w-[82%] rounded-2xl border px-4 py-2.5 text-sm shadow-[0_1px_2px_rgba(9,9,11,0.03)] ${
                        isClient
                          ? "self-start border-[#E4E4E7] bg-white text-[#09090B]"
                          : "self-end border-zinc-800 bg-zinc-800 text-white"
                      }`}
                    >
                      <p dir="auto" className="whitespace-pre-wrap leading-relaxed">
                        {renderMessageBody(msg.kind, msg.body)}
                      </p>
                      <p
                        className={`mt-1.5 text-right font-mono text-[10px] tabular-nums ${
                          isClient ? "text-[#71717A]" : "text-white/75"
                        }`}
                      >
                        {msg.deliveryStatus && <span className="mr-2 capitalize">{msg.deliveryStatus}</span>}
                        {new Date(msg.created_at).toLocaleTimeString([], {
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
                      </p>
                    </div>
                  );
                })}
              </CardContent>

              {/* Direct Human Composer */}
              <div className="flex flex-col gap-2.5 border-t border-[#EFEFF1] bg-white p-4">
                {(draft.error || activeSummary?.sendIssue) && <Alert color="error">{draft.error ?? activeSummary?.sendIssue}</Alert>}
                <TextArea
                  label="Reply directly as yourself"
                  placeholder="Write a reply in Derja, French, Arabic, or English…"
                  rows={2}
                  value={draft.text}
                  onChange={value => { setSelectedId(activeId); draft.change(value); }}
                  textAreaClassName="dir-auto"
                />
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs text-[#71717A]">
                    {aiPaused
                      ? "AI is paused on this thread — only your replies will be sent."
                      : "AI is active — pause AI above if you want full manual takeover."}
                  </span>
                  <Button
                    size="sm"
                    color="pro"
                    iconLeading={Send01}
                    isDisabled={draft.sending || !draft.text.trim()}
                    onClick={() => void sendReply()}
                  >
                    {draft.sending ? "Sending…" : "Send Reply"}
                  </Button>
                </div>
              </div>
            </>
          )}
        </Card>
      </div>
    </div>
  );
}
