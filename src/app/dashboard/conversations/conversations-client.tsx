"use client";

import { FormEvent, useEffect, useState } from "react";
import { AlertCircle, Inbox01 as Inbox, PlayCircle, Send01 as Send } from "@untitledui/icons";
import { Avatar } from "@/components/base/avatar/avatar";
import { Badge } from "@/components/base/badges/badges";
import { Button } from "@/components/base/buttons/button";
import { TextArea } from "@/components/base/textarea/textarea";
import { Toggle } from "@/components/base/toggle/toggle";
import { EmptyState } from "@/components/application/empty-state/empty-state";
import { Alert } from "@/components/foundations/alert/alert";
import { Card, CardContent } from "@/components/foundations/card/card";
import { PageHeader } from "@/components/workspace/page-header";
import { SectionTabs } from "@/components/workspace/section-tabs";
import { useSessionInfo } from "@/lib/auth/client-session";
import { usePoll } from "../use-poll";
import { useReplyDrafts } from "../use-reply-drafts";

interface ConversationRow {
  id: string;
  channel: string;
  deliveryStatus: string | null;
  sendIssue: string | null;
  aiPaused: boolean;
  customerName: string | null;
  phone: string | null;
  updatedAt: string;
  lastMessage: string | null;
  handoverReason: string | null;
}

type InboxFilter = "all" | "paused" | "active";

export function ConversationsClient() {
  const session = useSessionInfo();
  const { data, error, reload } = usePoll<{ conversations: ConversationRow[] }>("/api/dashboard/conversations");
  const [openId, setOpenId] = useState<string | null>(null);
  const draft = useReplyDrafts(openId);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [tab, setTab] = useState<InboxFilter>("all");

  async function reply(event: FormEvent, id: string) {
    event.preventDefault();
    if (openId === id && await draft.send(`/api/dashboard/conversations/${id}/reply`)) await reload();
  }

  async function setPaused(id: string, paused: boolean) {
    setBusy(true);
    setActionError(null);
    try {
      const res = await fetch(`/api/dashboard/conversations/${id}/${paused ? "pause" : "resume"}`, { method: "POST" });
      if (!res.ok) setActionError("Couldn’t change AI status.");
      await reload();
    } catch {
      setActionError("Couldn’t confirm AI status. Check the conversation.");
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    const timer = setTimeout(() => {
      const open = new URLSearchParams(window.location.search).get("open");
      if (open) setOpenId(open);
    }, 0);
    return () => clearTimeout(timer);
  }, []);

  const rows = data?.conversations ?? [];
  const pausedCount = rows.filter((r) => r.aiPaused).length;
  const activeCount = rows.length - pausedCount;
  const visibleRows =
    tab === "paused" ? rows.filter((r) => r.aiPaused) : tab === "active" ? rows.filter((r) => !r.aiPaused) : rows;

  const demoHref = session?.slug ? `/demo/${session.slug}` : "/demo";

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="Inbox"
        description="Step into any buyer conversation when AI is paused, or hand it back to your assistant."
        actions={
          <div className="flex items-center gap-2">
            <Badge color={pausedCount > 0 ? "warning" : "gray"} className="font-mono tabular-nums">
              {pausedCount} waiting for you
            </Badge>
            <Badge color="gray" className="font-mono tabular-nums">
              {rows.length} total
            </Badge>
          </div>
        }
      />

      {error ? <Alert color="error">{error}</Alert> : null}
      {actionError ? <Alert color="error">{actionError}</Alert> : null}

      <SectionTabs<InboxFilter>
        track="ecommerce"
        ariaLabel="Filter conversations"
        activeId={tab}
        onChange={setTab}
        items={[
          { id: "all", label: "All chats", count: rows.length },
          { id: "paused", label: "Waiting for you", count: pausedCount, alertCount: pausedCount > 0 },
          { id: "active", label: "AI active", count: activeCount },
        ]}
      />

      {data && visibleRows.length === 0 ? (
        <Card className="py-12">
          <EmptyState size="md">
            <EmptyState.Header>
              <EmptyState.FeaturedIcon color="gray" icon={Inbox} />
            </EmptyState.Header>
            <EmptyState.Content>
              <EmptyState.Title>
                {rows.length === 0 ? "No conversations yet" : "No chats in this filter"}
              </EmptyState.Title>
              <EmptyState.Description>
                {rows.length === 0
                  ? "Incoming WhatsApp, Instagram, Messenger, and live demo chats will appear here automatically."
                  : "Switch to All chats to see active AI conversations."}
              </EmptyState.Description>
            </EmptyState.Content>
            {rows.length === 0 ? (
              <EmptyState.Footer>
                <Button href={demoHref} color="brand" size="sm">
                  Start a test chat
                </Button>
              </EmptyState.Footer>
            ) : null}
          </EmptyState>
        </Card>
      ) : null}

      <div className="flex flex-col gap-3">
        {visibleRows.map((row) => {
          const isOpen = openId === row.id;
          return (
            <Card
              key={row.id}
              className={row.aiPaused ? "ring-[#FDE68A] bg-white" : undefined}
            >
              <CardContent className="flex flex-col gap-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => setOpenId(isOpen ? null : row.id)}
                    aria-expanded={isOpen}
                    className="flex min-w-0 cursor-pointer items-center gap-2.5 rounded-lg px-1.5 py-1 text-left transition-colors hover:bg-[#F8F8F7] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-zinc-800"
                  >
                    <Avatar
                      size="sm"
                      initials={(row.customerName ?? "B")
                        .split(/\s+/)
                        .slice(0, 2)
                        .map((part) => part[0])
                        .join("")
                        .toUpperCase()}
                      alt={row.customerName ?? "Buyer"}
                    />
                    <span className="truncate text-sm font-semibold text-[#09090B]">
                      {row.customerName ?? "Buyer"}
                    </span>
                    {row.phone ? (
                      <span className="font-mono text-xs tabular-nums text-[#71717A]">
                        {row.phone}
                      </span>
                    ) : null}
                  </button>

                  <div className="flex items-center gap-2.5">
                    {row.aiPaused ? (
                      <Badge color="warning">Waiting for you</Badge>
                    ) : (
                      <Badge color="success">AI active</Badge>
                    )}
                    <Toggle
                      size="sm"
                      aria-label={`AI agent for ${row.customerName ?? "buyer"}`}
                      isSelected={!row.aiPaused}
                      isDisabled={busy}
                      onChange={(selected) => {
                        void setPaused(row.id, !selected);
                      }}
                    />
                  </div>
                </div>

                {row.handoverReason ? (
                  <div className="flex items-center gap-2 rounded-lg border border-[#FDE68A] bg-[#FFFBEB] px-3 py-2 text-xs font-medium text-[#92400E]">
                    <AlertCircle className="size-3.5 shrink-0" aria-hidden="true" />
                    <span>Handover reason: {row.handoverReason}</span>
                  </div>
                ) : null}

                {row.lastMessage ? (
                  <p className="rounded-lg bg-[#F8F8F7] px-3.5 py-2.5 text-sm text-[#27272A]" dir="auto">
                    {row.lastMessage}
                  </p>
                ) : null}
                <div className="flex items-center gap-2 text-xs capitalize text-tertiary">
                  {row.channel}
                  {row.deliveryStatus && <Badge color={row.deliveryStatus === "failed" ? "error" : "gray"}>{row.deliveryStatus}</Badge>}
                </div>
                {row.sendIssue && !(isOpen && draft.error) && <Alert color="error">{row.sendIssue}</Alert>}

                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => setOpenId(isOpen ? null : row.id)}
                    className="cursor-pointer text-xs font-semibold text-zinc-700 hover:underline"
                  >
                    {isOpen ? "Hide reply box" : "Reply to buyer →"}
                  </button>
                  {row.aiPaused && !isOpen ? (
                    <Button
                      type="button"
                      size="xs"
                      color="secondary"
                      isDisabled={busy}
                      onClick={() => void setPaused(row.id, false)}
                    >
                      <PlayCircle className="size-3.5" aria-hidden="true" />
                      Resume AI
                    </Button>
                  ) : null}
                </div>

                {isOpen ? (
                  <form className="flex flex-col gap-2.5 border-t border-[#EFEFF1] pt-3" onSubmit={(event) => void reply(event, row.id)}>
                    {draft.error && <Alert color="error">{draft.error}</Alert>}
                    <TextArea
                      value={draft.text}
                      onChange={draft.change}
                      rows={3}
                      placeholder="Write a personal reply to the buyer…"
                      dir="auto"
                      aria-label="Write to the buyer"
                    />
                    <div className="flex flex-wrap gap-2">
                      <Button type="submit" color="brand" isDisabled={busy || draft.sending || !draft.text.trim()}>
                        <Send className="size-3.5" aria-hidden="true" />
                        {draft.sending ? "Sending…" : "Send reply"}
                      </Button>
                      {row.aiPaused ? (
                        <Button
                          type="button"
                          color="secondary"
                          isDisabled={busy}
                          onClick={() => void setPaused(row.id, false)}
                        >
                          <PlayCircle className="size-3.5" aria-hidden="true" />
                          Resume the agent
                        </Button>
                      ) : null}
                    </div>
                  </form>
                ) : null}
              </CardContent>
            </Card>
          );
        })}
      </div>
    </div>
  );
}
