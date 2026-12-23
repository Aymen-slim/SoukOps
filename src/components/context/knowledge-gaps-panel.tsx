"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertCircle, CheckCircle, HelpCircle, Send01, Stars01 as Sparkles, X } from "@untitledui/icons";
import { Badge } from "@/components/base/badges/badges";
import { Button } from "@/components/base/buttons/button";
import { Alert } from "@/components/foundations/alert/alert";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/foundations/card/card";
import type { WorkspaceKnowledgeGap } from "@/lib/context/knowledge-gaps";

interface GapsApiResponse {
  gaps?: WorkspaceKnowledgeGap[];
  openCount?: number;
  recurringCount?: number;
  threshold?: number;
  error?: string;
}

export function KnowledgeGapsPanel({
  apiBase,
  mode,
  compact = false,
  onCountChange,
  onAnswered,
}: {
  apiBase: string;
  mode: "ecommerce" | "pro";
  compact?: boolean;
  onCountChange?: (counts: { openCount: number; recurringCount: number }) => void;
  onAnswered?: () => void;
}) {
  const [gaps, setGaps] = useState<WorkspaceKnowledgeGap[]>([]);
  const [threshold, setThreshold] = useState(2);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch(apiBase);
      const body = (await res.json().catch(() => null)) as GapsApiResponse | null;
      if (!res.ok || body?.error) {
        setError(body?.error ?? "Couldn't load unanswered questions.");
        return;
      }
      const list = body?.gaps ?? [];
      setGaps(list);
      if (typeof body?.threshold === "number") setThreshold(body.threshold);
      setError(null);
      onCountChange?.({
        openCount: body?.openCount ?? list.length,
        recurringCount: body?.recurringCount ?? list.filter((g) => g.ask_count >= (body?.threshold ?? 2)).length,
      });
    } catch {
      setError("Couldn't load unanswered questions.");
    } finally {
      setLoading(false);
    }
  }, [apiBase, onCountChange]);

  useEffect(() => {
    setLoading(true);
    void load();
    const timer = setInterval(() => {
      void load();
    }, compact ? 5_000 : 10_000);
    return () => clearInterval(timer);
  }, [load, compact]);

  async function submitAnswer(gap: WorkspaceKnowledgeGap, notifyWaitingClients: boolean) {
    const answer = (answers[gap.id] ?? "").trim();
    if (!answer) return;
    setBusyId(gap.id);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(apiBase, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "answer",
          id: gap.id,
          answer,
          notifyWaitingClients,
        }),
      });
      const body = (await res.json().catch(() => null)) as { notifiedCount?: number; error?: string } | null;
      if (!res.ok) {
        setError(body?.error ?? "Couldn't save answer.");
        return;
      }
      setAnswers((prev) => {
        const next = { ...prev };
        delete next[gap.id];
        return next;
      });
      setNotice(
        notifyWaitingClients && (body?.notifiedCount ?? 0) > 0
          ? `Saved to AI Knowledge permanently & replied to ${body?.notifiedCount} waiting client(s).`
          : "Saved to AI Knowledge — your assistant will answer this automatically from now on.",
      );
      await load();
      onAnswered?.();
    } finally {
      setBusyId(null);
    }
  }

  async function dismiss(id: string) {
    setBusyId(id);
    setError(null);
    try {
      const res = await fetch(apiBase, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "dismiss", id }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        setError(body?.error ?? "Couldn't dismiss question.");
        return;
      }
      await load();
    } finally {
      setBusyId(null);
    }
  }

  const recurringCount = gaps.filter((g) => g.ask_count >= threshold).length;

  const content = (
    <div className="flex flex-col gap-3">
      {error ? <Alert color="error">{error}</Alert> : null}
      {notice ? <Alert color="success">{notice}</Alert> : null}

      {loading ? (
        <p className="py-3 text-center text-xs text-tertiary">Checking unanswered client questions…</p>
      ) : gaps.length === 0 ? (
        <div className="rounded-xl border border-dashed border-secondary bg-[#FAFAF9] px-3.5 py-4 text-center">
          <p className="text-xs font-medium text-primary">No unanswered client questions right now.</p>
          <p className="mt-1 text-[11.5px] text-tertiary">
            When strict knowledge mode catches a question your AI doesn&apos;t know (like payment methods, hours, or policies), it never guesses — it logs it here and alerts you when people keep asking.
          </p>
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {gaps.map((gap) => {
            const isRecurring = gap.ask_count >= threshold;
            const waitingCount = gap.waiting_conversation_ids.length;
            const draftVal = answers[gap.id] ?? "";
            const isBusy = busyId === gap.id;
            const latestSample = gap.sample_messages[gap.sample_messages.length - 1];

            return (
              <div
                key={gap.id}
                className={`flex flex-col gap-2.5 rounded-xl border p-3.5 transition-colors ${
                  isRecurring
                    ? "border-[#F5C6C2] bg-[#FBF3F2]/70"
                    : "border-secondary bg-[#FAFAF9]"
                }`}
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge
                        color={isRecurring ? "error" : "warning"}
                        size="sm"
                        className="font-mono text-[10px] uppercase tabular-nums"
                      >
                        {isRecurring ? "Urgent · " : ""}Asked {gap.ask_count}×
                        {gap.unique_senders_count > 1 ? ` (${gap.unique_senders_count} people)` : ""}
                      </Badge>
                      <Badge color="gray" size="sm" className="font-mono text-[10px] uppercase">
                        {gap.topic_key.replace(/_/g, " ")}
                      </Badge>
                    </div>
                    <p className="mt-1.5 text-sm font-semibold text-[#09090B]" dir="auto">
                      {gap.canonical_question}
                    </p>
                    {latestSample?.text ? (
                      <p className="mt-1 rounded-lg border border-[#E4E4E7] bg-white px-2.5 py-1.5 text-xs text-[#52525B]" dir="auto">
                        Latest client message: &ldquo;{latestSample.text}&rdquo;
                      </p>
                    ) : null}
                  </div>
                  <button
                    type="button"
                    disabled={isBusy}
                    aria-label="Dismiss unanswered question"
                    onClick={() => void dismiss(gap.id)}
                    className="cursor-pointer rounded p-1 text-[#71717A] hover:bg-black/5 hover:text-[#09090B] disabled:opacity-40"
                  >
                    <X className="size-3.5" />
                  </button>
                </div>

                <textarea
                  value={draftVal}
                  onChange={(e) => setAnswers((prev) => ({ ...prev, [gap.id]: e.target.value }))}
                  rows={2}
                  dir="auto"
                  disabled={isBusy}
                  placeholder={
                    mode === "pro"
                      ? "Type the verified answer once (e.g. Yes, CNAM accepted & free parking behind building)…"
                      : "Type the verified answer once (e.g. Yes, we accept Cash on Delivery, Flouci & D17)…"
                  }
                  className="w-full rounded-lg border border-secondary bg-white px-3 py-2 text-xs text-primary outline-none placeholder:text-tertiary focus:border-zinc-800 disabled:opacity-50"
                />

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      type="button"
                      size="xs"
                      color="primary"
                      iconLeading={CheckCircle}
                      isDisabled={isBusy || !draftVal.trim()}
                      onClick={() => void submitAnswer(gap, false)}
                    >
                      Save to AI Knowledge
                    </Button>
                    {waitingCount > 0 ? (
                      <Button
                        type="button"
                        size="xs"
                        color="secondary"
                        iconLeading={Send01}
                        isDisabled={isBusy || !draftVal.trim()}
                        onClick={() => void submitAnswer(gap, true)}
                      >
                        Save &amp; Reply ({waitingCount})
                      </Button>
                    ) : null}
                  </div>
                  <span className="font-mono text-[10px] text-tertiary">
                    Saves straight to live context
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );

  if (compact) {
    return (
      <div className="flex flex-col gap-2.5 rounded-xl border border-secondary bg-white p-3">
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-primary">
            {recurringCount > 0 ? (
              <AlertCircle className="size-3.5 text-[#D13C2E]" aria-hidden="true" />
            ) : (
              <HelpCircle className="size-3.5 text-brand-secondary" aria-hidden="true" />
            )}
            Unanswered Questions ({gaps.length})
          </span>
          {recurringCount > 0 ? (
            <Badge color="error" size="sm" className="font-mono text-[10px] uppercase">
              {recurringCount} recurring
            </Badge>
          ) : null}
        </div>
        {content}
      </div>
    );
  }

  return (
    <Card className={recurringCount > 0 ? "ring-[#F5C6C2]" : undefined}>
      <CardHeader className="border-b border-[#E4E4E7]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle className="flex items-center gap-2 text-base">
              <Sparkles className="size-4 text-brand-secondary" aria-hidden="true" />
              Unanswered Client Questions &amp; Recurring Alerts
            </CardTitle>
            <CardDescription>
              Your AI never invents facts outside what it knows. Questions people ask appear here — answer once to teach your AI permanently.
            </CardDescription>
          </div>
          <div className="flex items-center gap-1.5">
            {recurringCount > 0 ? (
              <Badge color="error" size="sm" className="font-mono text-[10px] uppercase">
                {recurringCount} recurring alert{recurringCount === 1 ? "" : "s"}
              </Badge>
            ) : null}
            <Badge color="brand" size="sm" className="font-mono text-[10px] uppercase">
              {gaps.length} open
            </Badge>
          </div>
        </div>
      </CardHeader>
      <CardContent className="pt-4">{content}</CardContent>
    </Card>
  );
}
