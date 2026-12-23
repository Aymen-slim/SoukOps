"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { type KeyboardEvent, type PointerEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertOctagon,
  ArrowLeft,
  CheckCircle,
  Lock01,
  LockUnlocked01,
  LogOut01,
  Mail01,
  PauseCircle,
  PlayCircle,
  RefreshCw01,
  SearchMd,
  ShieldTick,
  ShoppingBag01,
  Stars01,
  Trash01,
  Users01,
  XClose,
  Zap,
} from "@untitledui/icons";
import { invalidateDashboardUrl } from "@/app/dashboard/use-poll";
import { Badge } from "@/components/base/badges/badges";
import { Button } from "@/components/base/buttons/button";
import { BrandMark } from "@/components/brand-mark";
import { ChangePasswordCard } from "@/components/account/change-password-card";
import { Alert } from "@/components/foundations/alert/alert";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/foundations/card/card";
import {
  formatMicroTnd,
  formatUsdMicros,
} from "@/lib/admin/cost-pricing";
import type {
  AdminOverviewPayload,
  AdminRange,
  AdminUserDetailPayload,
  AdminUserSummary,
} from "@/lib/admin/overview";
import { invalidateClientSession, useSessionInfo } from "@/lib/auth/client-session";
import { getProPreset } from "@/lib/pro/presets";

type FilterTab = "all" | "ecommerce" | "pro" | "sandbox" | "ai_paused" | "suspended";
type SortKey = "cost_desc" | "calls_desc" | "newest" | "last_login" | "orders_desc";

const RANGE_OPTIONS: Array<{ id: AdminRange; label: string }> = [
  { id: "7d", label: "7 days" },
  { id: "30d", label: "30 days" },
  { id: "all", label: "All time" },
];

const BUCKET_LABELS: Record<string, string> = {
  llm: "LLM Reasoning & DM Brain",
  asr: "Voice Transcription (ASR)",
  vision: "Vision Segmentation (SAM)",
  embed: "Multimodal Embeddings",
  image: "Image Generation",
};

const ACTION_LABELS: Record<string, { label: string; color: "warning" | "success" | "error" | "gray" | "brand" }> = {
  pause_ai: { label: "AI Paused", color: "warning" },
  resume_ai: { label: "AI Resumed", color: "success" },
  suspend_account: { label: "Account Stopped", color: "error" },
  reactivate_account: { label: "Reactivated", color: "success" },
  delete_account: { label: "Deleted", color: "error" },
  send_password_reset: { label: "Password Reset Sent", color: "brand" },
  toggle_admin: { label: "Admin Updated", color: "gray" },
};

function formatCompactInt(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}k`;
  return n.toLocaleString("en-US");
}

function formatGmv(millimes: number): string {
  if (!millimes) return "0 DT";
  return `${Math.round(millimes / 1000).toLocaleString("en-US")} DT`;
}

function formatShortDate(iso: string | null): string {
  if (!iso) return "Never";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "2-digit" });
}

function formatDateTime(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("en-GB", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function pointerOutsideDialog(dialog: HTMLDialogElement, clientX: number, clientY: number): boolean {
  const rect = dialog.getBoundingClientRect();
  return clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom;
}

export function AdminClient() {
  const router = useRouter();
  const session = useSessionInfo();

  const [range, setRange] = useState<AdminRange>("30d");
  const [changingPassword, setChangingPassword] = useState(false);
  const [data, setData] = useState<AdminOverviewPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [forbidden, setForbidden] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ kind: "success" | "error"; text: string } | null>(null);

  const [activeTab, setActiveTab] = useState<FilterTab>("all");
  const [search, setSearch] = useState("");
  const [sortBy, setSortBy] = useState<SortKey>("cost_desc");
  const [busyKey, setBusyKey] = useState<string | null>(null);

  // Modal state
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const pointerDownOutsideRef = useRef(false);
  const [selectedUserId, setSelectedUserId] = useState<string | null>(null);
  const [detail, setDetail] = useState<AdminUserDetailPayload | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [actionReason, setActionReason] = useState("");
  const [deleteConfirm, setDeleteConfirm] = useState("");
  const [deleteTouched, setDeleteTouched] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const applyOverviewResult = useCallback(
    (
      outcome:
        | { kind: "unauthorized" }
        | { kind: "forbidden"; message: string }
        | { kind: "error"; message: string }
        | { kind: "ok"; payload: AdminOverviewPayload },
    ) => {
      if (outcome.kind === "unauthorized") {
        router.replace("/login?next=/admin");
        return;
      }
      if (outcome.kind === "forbidden") {
        setForbidden(outcome.message);
        setError(null);
        setData(null);
        return;
      }
      if (outcome.kind === "error") {
        setError(outcome.message);
        return;
      }
      setForbidden(null);
      setError(null);
      setData(outcome.payload);
    },
    [router],
  );

  const requestOverview = useCallback(async (targetRange: AdminRange, signal?: AbortSignal) => {
    try {
      const res = await fetch(`/api/admin/overview?range=${targetRange}`, {
        cache: "no-store",
        signal,
      });
      if (res.status === 401) return { kind: "unauthorized" as const };
      const body = (await res.json().catch(() => ({}))) as AdminOverviewPayload & { error?: string };
      if (res.status === 403) {
        return { kind: "forbidden" as const, message: body.error ?? "Administrator access required." };
      }
      if (!res.ok) {
        return { kind: "error" as const, message: body.error ?? `Failed to load admin overview (${res.status}).` };
      }
      return { kind: "ok" as const, payload: body };
    } catch (err) {
      return {
        kind: "error" as const,
        message: err instanceof Error ? err.message : "Network error loading admin data.",
      };
    }
  }, []);

  const fetchOverview = useCallback(
    async (targetRange: AdminRange, silent = false) => {
      if (silent) setRefreshing(true);
      else setLoading(true);
      setError(null);
      setForbidden(null);
      const outcome = await requestOverview(targetRange);
      applyOverviewResult(outcome);
      setLoading(false);
      setRefreshing(false);
    },
    [requestOverview, applyOverviewResult],
  );

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    requestOverview(range, controller.signal).then((outcome) => {
      if (!active || controller.signal.aborted) return;
      applyOverviewResult(outcome);
      setLoading(false);
      setRefreshing(false);
    });
    return () => {
      active = false;
      controller.abort();
    };
  }, [range, requestOverview, applyOverviewResult]);

  const fetchUserDetail = useCallback(
    async (merchantId: string, targetRange: AdminRange) => {
      setDetailLoading(true);
      setDetailError(null);
      try {
        const res = await fetch(`/api/admin/users/${merchantId}?range=${targetRange}`, {
          cache: "no-store",
        });
        const body = (await res.json().catch(() => ({}))) as AdminUserDetailPayload & { error?: string };
        if (!res.ok) {
          setDetailError(body.error ?? "Could not load account detail.");
          setDetail(null);
          return;
        }
        setDetail(body);
      } catch (err) {
        setDetailError(err instanceof Error ? err.message : "Network error loading user detail.");
      } finally {
        setDetailLoading(false);
      }
    },
    [],
  );

  // Attach closedby="any" progressively on the native dialog element
  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog) {
      dialog.setAttribute("closedby", "any");
    }
  }, []);

  function openInspector(user: AdminUserSummary) {
    setSelectedUserId(user.merchantId);
    setDetail(null);
    setDetailError(null);
    setActionReason(user.suspendedReason ?? "");
    setDeleteConfirm("");
    setDeleteTouched(false);
    setDeleteError(null);
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) {
      dialog.returnValue = "";
      dialog.showModal();
    }
    void fetchUserDetail(user.merchantId, range);
  }

  function closeInspector() {
    const dialog = dialogRef.current;
    if (dialog?.open) {
      dialog.close("dismiss");
    }
    setSelectedUserId(null);
  }

  function onDialogPointerDown(e: PointerEvent<HTMLDialogElement>) {
    const dialog = dialogRef.current;
    if (!dialog) return;
    pointerDownOutsideRef.current = pointerOutsideDialog(dialog, e.clientX, e.clientY);
  }

  function onDialogPointerUp(e: PointerEvent<HTMLDialogElement>) {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (pointerDownOutsideRef.current && pointerOutsideDialog(dialog, e.clientX, e.clientY)) {
      closeInspector();
    }
    pointerDownOutsideRef.current = false;
  }

  async function runAccountAction(
    user: AdminUserSummary,
    action: "pause_ai" | "resume_ai" | "suspend" | "reactivate" | "send_password_reset",
    reason?: string,
  ) {
    setBusyKey(`${user.merchantId}:${action}`);
    setBanner(null);
    try {
      const res = await fetch(`/api/admin/users/${user.merchantId}/action`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action,
          reason: reason?.trim() || undefined,
        }),
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string; email?: string; via?: string };
      if (!res.ok) {
        setBanner({ kind: "error", text: body.error ?? "Action failed." });
        return;
      }

      const labelMap: Record<typeof action, string> = {
        pause_ai: `AI paused for ${user.name}. No new AI calls will be billed.`,
        resume_ai: `AI resumed for ${user.name}.`,
        suspend: `Account stopped for ${user.name}. Login, dashboard APIs, and webhooks are now blocked.`,
        reactivate: `Account reactivated for ${user.name}.`,
        send_password_reset: `Password reset email sent to ${body.email ?? user.email} (${body.via ?? "email"}).`,
      };
      setBanner({ kind: "success", text: labelMap[action] });
      await fetchOverview(range, true);
      if (selectedUserId === user.merchantId) {
        await fetchUserDetail(user.merchantId, range);
      }
    } catch (err) {
      setBanner({
        kind: "error",
        text: err instanceof Error ? err.message : "Network error while running action.",
      });
    } finally {
      setBusyKey(null);
    }
  }

  async function runPermanentDelete(user: AdminUserSummary) {
    setDeleteTouched(true);
    const expected = (user.email ?? user.slug ?? user.name).trim();
    if (!deleteConfirm.trim() || deleteConfirm.trim().toLowerCase() !== expected.toLowerCase()) {
      setDeleteError(`Type "${expected}" exactly to confirm permanent deletion.`);
      return;
    }

    setBusyKey(`${user.merchantId}:delete`);
    setDeleteError(null);
    setBanner(null);
    try {
      const res = await fetch(`/api/admin/users/${user.merchantId}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          confirmText: deleteConfirm.trim(),
          reason: actionReason.trim() || undefined,
        }),
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string; authDeleted?: boolean };
      if (!res.ok) {
        setDeleteError(body.error ?? "Could not delete account.");
        return;
      }
      closeInspector();
      setBanner({
        kind: "success",
        text: `Permanently deleted ${user.name}${user.email ? ` (${user.email})` : ""}${body.authDeleted ? " and its login credentials" : ""}.`,
      });
      await fetchOverview(range, true);
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : "Network error during deletion.");
    } finally {
      setBusyKey(null);
    }
  }

  async function logout() {
    await fetch("/api/auth/logout", { method: "POST" });
    invalidateClientSession();
    invalidateDashboardUrl();
    router.push("/");
    router.refresh();
  }

  const users = useMemo(() => data?.users ?? [], [data]);
  const selectedUser = useMemo(
    () => detail?.user ?? users.find((u) => u.merchantId === selectedUserId) ?? null,
    [detail, users, selectedUserId],
  );

  const tabCounts = useMemo(
    () => ({
      all: users.length,
      ecommerce: users.filter((u) => u.workspaceMode === "ecommerce" && !u.isSandbox).length,
      pro: users.filter((u) => u.workspaceMode === "pro" && !u.isSandbox).length,
      sandbox: users.filter((u) => u.isSandbox).length,
      ai_paused: users.filter((u) => u.aiSuspended && u.accountStatus === "active").length,
      suspended: users.filter((u) => u.accountStatus === "suspended").length,
    }),
    [users],
  );

  const filterTabs: Array<{ id: FilterTab; label: string; count: number }> = [
    { id: "all", label: "All accounts", count: tabCounts.all },
    { id: "ecommerce", label: "Online Shops", count: tabCounts.ecommerce },
    { id: "pro", label: "Creator & Pro", count: tabCounts.pro },
    { id: "sandbox", label: "Sandboxes", count: tabCounts.sandbox },
    { id: "ai_paused", label: "AI Paused", count: tabCounts.ai_paused },
    { id: "suspended", label: "Stopped", count: tabCounts.suspended },
  ];

  const filteredUsers = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = users.filter((u) => {
      if (activeTab === "ecommerce" && (u.workspaceMode !== "ecommerce" || u.isSandbox)) return false;
      if (activeTab === "pro" && (u.workspaceMode !== "pro" || u.isSandbox)) return false;
      if (activeTab === "sandbox" && !u.isSandbox) return false;
      if (activeTab === "ai_paused" && !(u.aiSuspended && u.accountStatus === "active")) return false;
      if (activeTab === "suspended" && u.accountStatus !== "suspended") return false;
      if (!q) return true;
      const presetLabel = u.proCategory ? getProPreset(u.proCategory).label.toLowerCase() : "";
      return (
        u.name.toLowerCase().includes(q) ||
        (u.email?.toLowerCase().includes(q) ?? false) ||
        (u.slug?.toLowerCase().includes(q) ?? false) ||
        presetLabel.includes(q)
      );
    });

    const sorted = [...list];
    sorted.sort((a, b) => {
      if (sortBy === "cost_desc") return b.usage.costUsdMicros - a.usage.costUsdMicros || b.usage.aiCalls - a.usage.aiCalls;
      if (sortBy === "calls_desc") return b.usage.aiCalls - a.usage.aiCalls;
      if (sortBy === "orders_desc") return b.usage.orders - a.usage.orders || b.usage.messages - a.usage.messages;
      if (sortBy === "last_login") {
        const at = a.lastSignInAt ? Date.parse(a.lastSignInAt) : 0;
        const bt = b.lastSignInAt ? Date.parse(b.lastSignInAt) : 0;
        return bt - at;
      }
      return Date.parse(b.createdAt) - Date.parse(a.createdAt);
    });
    return sorted;
  }, [users, activeTab, search, sortBy]);

  function onFilterTabKeyDown(e: KeyboardEvent<HTMLButtonElement>, idx: number) {
    const len = filterTabs.length;
    let nextIdx: number | null = null;
    if (e.key === "ArrowRight") nextIdx = (idx + 1) % len;
    else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + len) % len;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = len - 1;
    if (nextIdx === null) return;
    e.preventDefault();
    const target = filterTabs[nextIdx];
    setActiveTab(target.id);
    document.getElementById(`admin-filter-tab-${target.id}`)?.focus();
  }

  function onRangeTabKeyDown(e: KeyboardEvent<HTMLButtonElement>, idx: number) {
    const len = RANGE_OPTIONS.length;
    let nextIdx: number | null = null;
    if (e.key === "ArrowRight") nextIdx = (idx + 1) % len;
    else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + len) % len;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = len - 1;
    if (nextIdx === null) return;
    e.preventDefault();
    const target = RANGE_OPTIONS[nextIdx];
    setRange(target.id);
    document.getElementById(`admin-range-tab-${target.id}`)?.focus();
  }

  function isSelfAccount(user: AdminUserSummary): boolean {
    if (session?.email && user.email && session.email.toLowerCase() === user.email.toLowerCase()) return true;
    if (session?.slug && user.slug && session.slug === user.slug) return true;
    return false;
  }

  const workspaceHome = session?.workspaceMode === "pro" ? "/pro" : "/dashboard";

  return (
    <div className="min-h-dvh bg-[#FAFAF9]">
      {/* Top sticky header bar */}
      <header className="sticky top-0 z-20 border-b border-[#E4E4E7] bg-white">
        <div className="mx-auto flex max-w-[1440px] flex-wrap items-center justify-between gap-4 px-4 py-3.5 sm:px-6 lg:px-8">
          <div className="flex items-center gap-3">
            <Link
              href="/admin"
              className="flex items-center gap-2.5 text-[#09090B] no-underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1B8A5E]"
            >
              <BrandMark className="size-6 shrink-0" />
              <span className="text-[1.0625rem] font-medium tracking-[-0.02em]">Wassalha</span>
            </Link>
            <span className="bg-[#1D1E1A] px-2 py-0.5 font-mono text-[10px] font-medium uppercase tracking-[0.1em] text-white">
              Platform Admin
            </span>
            {session?.email ? (
              <span className="hidden font-mono text-xs text-[#71717A] md:inline">{session.email}</span>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {!forbidden ? (
              <div
                role="tablist"
                aria-label="Usage reporting window"
                className="flex items-center border border-[#E4E4E7] bg-[#FAFAF9]"
              >
                {RANGE_OPTIONS.map((opt, idx) => {
                  const selected = range === opt.id;
                  return (
                    <button
                      key={opt.id}
                      id={`admin-range-tab-${opt.id}`}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      tabIndex={selected ? 0 : -1}
                      onClick={() => {
                        if (opt.id !== range) {
                          setRefreshing(true);
                          setRange(opt.id);
                        }
                      }}
                      onKeyDown={(e) => onRangeTabKeyDown(e, idx)}
                      className={`cursor-pointer border-b-2 px-3 py-1.5 font-mono text-[11px] font-medium uppercase tracking-[0.06em] transition-colors ${
                        selected
                          ? "border-[#1B8A5E] bg-white text-[#09090B]"
                          : "border-transparent text-[#71717A] hover:text-[#09090B]"
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            ) : null}

            {!forbidden ? (
              <Button
                size="xs"
                color="secondary"
                iconLeading={RefreshCw01}
                isDisabled={refreshing || loading}
                onClick={() => void fetchOverview(range, true)}
              >
                {refreshing ? "Refreshing…" : "Refresh"}
              </Button>
            ) : null}

            <Link
              href={workspaceHome}
              className="inline-flex items-center gap-1.5 border border-[#D4D4D8] bg-white px-3 py-1.5 text-xs font-medium text-[#09090B] no-underline transition-colors hover:border-[#09090B]"
            >
              <ArrowLeft className="size-3.5" aria-hidden="true" />
              My workspace
            </Link>

            {data && !forbidden ? (
              <Button size="xs" color="secondary" aria-expanded={changingPassword} onClick={() => setChangingPassword(!changingPassword)}>
                {changingPassword ? "Close password settings" : "Change password"}
              </Button>
            ) : null}
            <Button size="xs" color="tertiary" iconLeading={LogOut01} onClick={() => void logout()}>
              Log out
            </Button>
          </div>
        </div>
      </header>

      <main className="mx-auto flex max-w-[1440px] flex-col gap-6 px-4 py-6 sm:px-6 lg:px-8">
        {changingPassword && data && !forbidden ? <ChangePasswordCard /> : null}
        {forbidden ? (
          <Card className="mx-auto mt-10 max-w-xl">
            <CardHeader>
              <div className="flex items-center gap-2 font-mono text-[11px] uppercase tracking-[0.1em] text-[#D13C2E]">
                <AlertOctagon className="size-4" aria-hidden="true" />
                403 · Administrator Access Required
              </div>
              <CardTitle className="mt-2 text-2xl">This page is restricted to platform owners</CardTitle>
              <CardDescription>{forbidden}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4 text-sm text-[#52525B]">
              <p>
                Signed in as{" "}
                <strong className="font-mono text-[#09090B]">{session?.email ?? "unknown account"}</strong>. To grant
                this account platform administrator privileges, add your email to{" "}
                <code className="bg-[#F4F4F5] px-1.5 py-0.5 font-mono text-xs text-[#09090B]">ADMIN_EMAILS</code> in{" "}
                <code className="bg-[#F4F4F5] px-1.5 py-0.5 font-mono text-xs text-[#09090B]">.env.local</code> or set{" "}
                <code className="bg-[#F4F4F5] px-1.5 py-0.5 font-mono text-xs text-[#09090B]">
                  merchants.is_admin = true
                </code>{" "}
                in Supabase.
              </p>
              <div className="flex flex-wrap gap-2">
                <Link
                  href={workspaceHome}
                  className="inline-flex items-center gap-1.5 bg-[#1D1E1A] px-4 py-2 text-sm font-medium text-white no-underline hover:bg-[#27272A]"
                >
                  Return to workspace
                </Link>
              </div>
            </CardContent>
          </Card>
        ) : (
          <>
            {/* Page Heading */}
            <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[#E4E4E7] pb-5">
              <div>
                <p className="font-mono text-[11px] font-medium uppercase tracking-[0.1em] text-[#15704C]">
                  Owner Control Plane · Usage, Cost &amp; Account Governance
                </p>
                <h1 className="mt-1.5 text-2xl font-medium tracking-[-0.03em] text-[#09090B] sm:text-3xl">
                  Users, AI Spend &amp; Access Controls
                </h1>
                <p className="mt-1 text-sm text-[#52525B]">
                  Inspect every Online Shop and Creator/Pro account, track exact AI API costs in USD &amp; TND, pause AI
                  spend, stop accounts, or delete them permanently.
                </p>
              </div>
              {data ? (
                <p className="font-mono text-xs text-[#71717A] tabular-nums">
                  FX rate: 1 USD = {data.usdToTndRate.toFixed(2)} TND · Window:{" "}
                  {RANGE_OPTIONS.find((r) => r.id === data.range)?.label}
                </p>
              ) : null}
            </div>

            {banner ? (
              <Alert color={banner.kind === "success" ? "success" : "error"}>{banner.text}</Alert>
            ) : null}
            {error ? <Alert color="error">{error}</Alert> : null}

            {/* 5-Up KPI Strip */}
            <section aria-label="Platform metrics summary" className="grid gap-px border border-[#E4E4E7] bg-[#E4E4E7] sm:grid-cols-2 lg:grid-cols-5">
              <KpiTile
                icon={Users01}
                label="Total Accounts"
                value={loading ? "—" : String(data?.totals.totalAccounts ?? 0)}
                sub={
                  data
                    ? `${data.totals.ecommerceAccounts} shops · ${data.totals.proAccounts} pro · ${data.totals.sandboxAccounts} demo`
                    : "Loading accounts…"
                }
              />
              <KpiTile
                icon={ShieldTick}
                label="Account Health"
                value={loading ? "—" : `${data?.totals.activeAccounts ?? 0} active`}
                sub={
                  data
                    ? `${data.totals.aiPausedAccounts} AI paused · ${data.totals.suspendedAccounts} stopped`
                    : "—"
                }
                tone={
                  (data?.totals.suspendedAccounts ?? 0) > 0
                    ? "error"
                    : (data?.totals.aiPausedAccounts ?? 0) > 0
                      ? "warning"
                      : "success"
                }
              />
              <KpiTile
                icon={Zap}
                label="AI API Calls"
                value={loading ? "—" : formatCompactInt(data?.totals.aiCalls ?? 0)}
                sub={
                  data
                    ? `${formatCompactInt(data.totals.inputTokens)} in · ${formatCompactInt(data.totals.outputTokens)} out tok`
                    : "—"
                }
              />
              <KpiTile
                icon={Activity}
                label="Estimated AI Cost"
                value={loading ? "—" : formatUsdMicros(data?.totals.costUsdMicros ?? 0)}
                sub={data ? `≈ ${formatMicroTnd(data.totals.costTndMillimes)}` : "—"}
                tone="brand"
              />
              <KpiTile
                icon={ShoppingBag01}
                label="Workspace Volume"
                value={loading ? "—" : `${formatCompactInt(data?.totals.orders ?? 0)} orders`}
                sub={
                  data
                    ? `${formatCompactInt(data.totals.messages)} DMs · ${formatGmv(data.totals.gmvMillimes)} GMV`
                    : "—"
                }
              />
            </section>

            {/* Cost Breakdown by Provider & Capability */}
            {data ? (
              <div className="grid gap-4 lg:grid-cols-2">
                <Card>
                  <CardHeader>
                    <CardTitle className="text-base">Cost by AI Provider</CardTitle>
                    <CardDescription>
                      Actual token-metered + fixed-rate spend across Gemini, OpenAI, Anthropic, ElevenLabs, and vision APIs.
                    </CardDescription>
                  </CardHeader>
                  <CardContent className="space-y-3">
                    {data.costByProvider.length === 0 ? (
                      <p className="text-sm text-[#71717A]">No billable AI calls recorded in this window.</p>
                    ) : (
                      data.costByProvider.map((row) => {
                        const pct =
                          data.totals.costUsdMicros > 0
                            ? Math.round((row.costUsdMicros / data.totals.costUsdMicros) * 100)
                            : 0;
                        return (
                          <div key={row.provider} className="space-y-1">
                            <div className="flex items-center justify-between gap-2 text-sm">
                              <span className="flex items-center gap-2 font-medium text-[#09090B] capitalize">
                                {row.provider}
                                <span className="font-mono text-xs text-[#71717A] tabular-nums">
                                  {row.calls.toLocaleString("en-US")} calls
                                </span>
                              </span>
                              <span className="font-mono text-xs text-[#09090B] tabular-nums">
                                <strong>{formatUsdMicros(row.costUsdMicros)}</strong>{" "}
                                <span className="text-[#71717A]">({formatMicroTnd(row.costTndMillimes)})</span>
                              </span>
                            </div>
                            <div className="h-1.5 w-full bg-[#F4F4F5]">
                              <div
                                className="h-full bg-[#1B8A5E]"
                                style={{ width: `${Math.max(pct, row.calls > 0 ? 2 : 0)}%` }}
                              />
                            </div>
                          </div>
                        );
                      })
                    )}
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader>
                    <CardTitle className="text-base">Cost by Capability</CardTitle>
                    <CardDescription>
                      Breakdown between DM reasoning, voice note ASR, product segmentation, and catalog embeddings.
                    </CardDescription>
                  </CardHeader>
                  <CardContent className="space-y-3">
                    {data.costByBucket.length === 0 ? (
                      <p className="text-sm text-[#71717A]">No AI capability activity in this window.</p>
                    ) : (
                      data.costByBucket.map((row) => {
                        const pct =
                          data.totals.costUsdMicros > 0
                            ? Math.round((row.costUsdMicros / data.totals.costUsdMicros) * 100)
                            : 0;
                        return (
                          <div key={row.bucket} className="space-y-1">
                            <div className="flex items-center justify-between gap-2 text-sm">
                              <span className="font-medium text-[#09090B]">
                                {BUCKET_LABELS[row.bucket] ?? row.bucket}
                              </span>
                              <span className="font-mono text-xs text-[#09090B] tabular-nums">
                                {row.calls.toLocaleString("en-US")} calls ·{" "}
                                <strong>{formatUsdMicros(row.costUsdMicros)}</strong>{" "}
                                <span className="text-[#71717A]">({pct}%)</span>
                              </span>
                            </div>
                            <div className="h-1.5 w-full bg-[#F4F4F5]">
                              <div
                                className="h-full bg-[#1D1E1A]"
                                style={{ width: `${Math.max(pct, row.calls > 0 ? 2 : 0)}%` }}
                              />
                            </div>
                          </div>
                        );
                      })
                    )}
                  </CardContent>
                </Card>
              </div>
            ) : null}

            {/* Users & Workspaces Table */}
            <Card>
              <CardHeader className="gap-4 pb-0">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <CardTitle className="text-lg">Users &amp; Workspaces</CardTitle>
                    <CardDescription>
                      Click Inspect on any account for model-level cost telemetry, password reset, suspension, or
                      permanent deletion.
                    </CardDescription>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="relative">
                      <SearchMd
                        className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-[#71717A]"
                        aria-hidden="true"
                      />
                      <input
                        type="search"
                        value={search}
                        onChange={(e) => setSearch(e.target.value)}
                        placeholder="Search name, email, slug…"
                        aria-label="Search accounts"
                        className="h-9 w-56 border border-[#D4D4D8] bg-white pr-3 pl-8 text-sm text-[#09090B] outline-none placeholder:text-[#71717A] focus:border-[#1B8A5E]"
                      />
                    </div>
                    <select
                      value={sortBy}
                      onChange={(e) => setSortBy(e.target.value as SortKey)}
                      aria-label="Sort accounts"
                      className="h-9 border border-[#D4D4D8] bg-white px-3 text-sm text-[#09090B] outline-none focus:border-[#1B8A5E]"
                    >
                      <option value="cost_desc">Sort: Highest cost</option>
                      <option value="calls_desc">Sort: Most AI calls</option>
                      <option value="orders_desc">Sort: Most orders</option>
                      <option value="newest">Sort: Newest accounts</option>
                      <option value="last_login">Sort: Last sign-in</option>
                    </select>
                  </div>
                </div>

                {/* Single-row scrollable tabs with bottom underline indicator */}
                <div role="tablist" aria-label="Filter accounts by type or status" className="shopify-tablist">
                  {filterTabs.map((tab, idx) => {
                    const selected = activeTab === tab.id;
                    return (
                      <button
                        key={tab.id}
                        id={`admin-filter-tab-${tab.id}`}
                        type="button"
                        role="tab"
                        aria-selected={selected}
                        aria-controls="admin-users-panel"
                        tabIndex={selected ? 0 : -1}
                        onClick={() => setActiveTab(tab.id)}
                        onKeyDown={(e) => onFilterTabKeyDown(e, idx)}
                        className="shopify-tab"
                      >
                        <span>{tab.label}</span>
                        <span className="ml-1.5 font-mono text-[11px] text-[#71717A] tabular-nums">
                          {tab.count}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </CardHeader>

              <CardContent id="admin-users-panel" role="tabpanel" className="p-0">
                <div
                  tabIndex={0}
                  role="region"
                  aria-label="Platform accounts and AI cost usage"
                  className="overflow-x-auto focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[#1B8A5E]"
                >
                  <table className="w-full min-w-[960px] border-collapse text-left text-sm">
                    <caption className="sr-only">
                      All Wassalha user workspaces, account types, AI usage, estimated USD and TND costs, status, and
                      management controls.
                    </caption>
                    <thead>
                      <tr className="border-b border-[#E4E4E7] bg-[#FAFAF9] font-mono text-[11px] uppercase tracking-[0.06em] text-[#52525B]">
                        <th scope="col" className="px-4 py-3 font-medium">
                          User / Workspace
                        </th>
                        <th scope="col" className="px-4 py-3 font-medium">
                          Account Type
                        </th>
                        <th scope="col" className="px-4 py-3 font-medium">
                          Usage
                        </th>
                        <th scope="col" className="px-4 py-3 text-right font-medium">
                          Est. Cost
                        </th>
                        <th scope="col" className="px-4 py-3 font-medium">
                          Status
                        </th>
                        <th scope="col" className="px-4 py-3 text-right font-medium">
                          Actions
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#E4E4E7] bg-white">
                      {loading ? (
                        <tr>
                          <td colSpan={6} className="px-4 py-10 text-center text-sm text-[#71717A]">
                            Loading accounts and AI cost telemetry…
                          </td>
                        </tr>
                      ) : filteredUsers.length === 0 ? (
                        <tr>
                          <td colSpan={6} className="px-4 py-10 text-center text-sm text-[#71717A]">
                            No accounts match your current filter.
                          </td>
                        </tr>
                      ) : (
                        filteredUsers.map((user) => {
                          const self = isSelfAccount(user);
                          const preset = user.proCategory ? getProPreset(user.proCategory) : null;
                          const totalTokens = user.usage.inputTokens + user.usage.outputTokens;
                          return (
                            <tr key={user.merchantId} className="align-top transition-colors hover:bg-[#FAFAF9]">
                              <td className="px-4 py-3.5">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="font-medium text-[#09090B]">{user.name}</span>
                                  {user.isAdmin ? (
                                    <Badge color="brand" size="sm" className="font-mono text-[10px] uppercase">
                                      Admin
                                    </Badge>
                                  ) : null}
                                  {self ? (
                                    <Badge color="gray" size="sm" className="font-mono text-[10px] uppercase">
                                      You
                                    </Badge>
                                  ) : null}
                                </div>
                                <p className="mt-0.5 font-mono text-xs text-[#52525B]">
                                  {user.email ?? (user.isSandbox ? "Demo sandbox (no login)" : "No email linked")}
                                </p>
                                <p className="mt-1 font-mono text-[11px] text-[#71717A] tabular-nums">
                                  Joined {formatShortDate(user.createdAt)} · Last login{" "}
                                  {formatShortDate(user.lastSignInAt)}
                                </p>
                              </td>

                              <td className="px-4 py-3.5">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <Badge
                                    color={user.workspaceMode === "pro" ? "indigo" : "gray"}
                                    size="sm"
                                    className="font-mono text-[10px] uppercase"
                                  >
                                    {user.workspaceMode === "pro" ? (
                                      <span className="inline-flex items-center gap-1">
                                        <Stars01 className="size-3" aria-hidden="true" />
                                        Creator &amp; Pro
                                      </span>
                                    ) : (
                                      <span className="inline-flex items-center gap-1">
                                        <ShoppingBag01 className="size-3" aria-hidden="true" />
                                        Online Shop
                                      </span>
                                    )}
                                  </Badge>
                                  {user.isSandbox ? (
                                    <Badge color="warning" size="sm" className="font-mono text-[10px] uppercase">
                                      Demo
                                    </Badge>
                                  ) : null}
                                </div>
                                {preset ? (
                                  <p className="mt-1 text-xs text-[#52525B]">{preset.label}</p>
                                ) : (
                                  <p className="mt-1 font-mono text-xs text-[#71717A] tabular-nums">
                                    {user.usage.products} products
                                  </p>
                                )}
                                {user.channels.length > 0 ? (
                                  <div className="mt-1.5 flex flex-wrap gap-1">
                                    {user.channels.map((ch) => (
                                      <span
                                        key={ch}
                                        className="border border-[#E4E4E7] bg-[#FAFAF9] px-1.5 py-0.5 font-mono text-[10px] uppercase text-[#52525B]"
                                      >
                                        {ch}
                                      </span>
                                    ))}
                                  </div>
                                ) : null}
                              </td>

                              <td className="px-4 py-3.5 font-mono text-xs tabular-nums">
                                <p className="font-medium text-[#09090B]">
                                  {user.usage.aiCalls.toLocaleString("en-US")} AI calls
                                </p>
                                <p className="mt-0.5 text-[11px] text-[#52525B]">
                                  {totalTokens > 0 ? `${formatCompactInt(totalTokens)} tokens` : "Estimated by call"}
                                </p>
                                <p className="mt-0.5 text-[11px] text-[#71717A]">
                                  {user.usage.messages} msgs · {user.usage.orders} orders
                                </p>
                              </td>

                              <td className="px-4 py-3.5 text-right font-mono tabular-nums">
                                <p
                                  className={`text-sm font-medium ${
                                    user.usage.costUsdMicros >= 1_000_000
                                      ? "text-[#D13C2E]"
                                      : user.usage.costUsdMicros > 0
                                        ? "text-[#09090B]"
                                        : "text-[#71717A]"
                                  }`}
                                >
                                  {formatUsdMicros(user.usage.costUsdMicros)}
                                </p>
                                <p className="mt-0.5 text-[11px] text-[#71717A]">
                                  {formatMicroTnd(user.usage.costTndMillimes)}
                                </p>
                              </td>

                              <td className="px-4 py-3.5">
                                {user.accountStatus === "suspended" ? (
                                  <Badge color="error" size="sm" className="font-mono text-[10px] uppercase">
                                    Stopped
                                  </Badge>
                                ) : user.aiSuspended ? (
                                  <Badge color="warning" size="sm" className="font-mono text-[10px] uppercase">
                                    AI Paused
                                  </Badge>
                                ) : (
                                  <Badge color="success" size="sm" className="font-mono text-[10px] uppercase">
                                    Active
                                  </Badge>
                                )}
                                {user.suspendedReason ? (
                                  <p className="mt-1 max-w-[180px] truncate text-xs text-[#71717A]" title={user.suspendedReason}>
                                    {user.suspendedReason}
                                  </p>
                                ) : null}
                              </td>

                              <td className="px-4 py-3.5">
                                <div className="flex flex-wrap justify-end gap-1.5">
                                  <Button size="xs" color="secondary" onClick={() => openInspector(user)}>
                                    Inspect
                                  </Button>

                                  {!self && user.accountStatus === "active" ? (
                                    <Button
                                      size="xs"
                                      color="secondary"
                                      iconLeading={user.aiSuspended ? PlayCircle : PauseCircle}
                                      isDisabled={busyKey !== null}
                                      onClick={() =>
                                        void runAccountAction(user, user.aiSuspended ? "resume_ai" : "pause_ai")
                                      }
                                    >
                                      {user.aiSuspended ? "Resume AI" : "Pause AI"}
                                    </Button>
                                  ) : null}

                                  {!self ? (
                                    <Button
                                      size="xs"
                                      color={user.accountStatus === "suspended" ? "secondary" : "secondary-destructive"}
                                      iconLeading={user.accountStatus === "suspended" ? LockUnlocked01 : Lock01}
                                      isDisabled={busyKey !== null}
                                      onClick={() =>
                                        void runAccountAction(
                                          user,
                                          user.accountStatus === "suspended" ? "reactivate" : "suspend",
                                        )
                                      }
                                    >
                                      {user.accountStatus === "suspended" ? "Reactivate" : "Stop"}
                                    </Button>
                                  ) : null}
                                </div>
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </CardContent>
            </Card>

            {/* Admin Audit Log */}
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Admin Audit Log</CardTitle>
                <CardDescription>
                  Immutable record of every pause, suspension, password reset, and account deletion performed on the
                  platform.
                </CardDescription>
              </CardHeader>
              <CardContent className="p-0">
                {!data || data.auditLogs.length === 0 ? (
                  <p className="px-6 pb-6 text-sm text-[#71717A]">
                    No admin actions recorded yet. Actions you take appear here immediately.
                  </p>
                ) : (
                  <div
                    tabIndex={0}
                    role="region"
                    aria-label="Admin audit history"
                    className="overflow-x-auto focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[#1B8A5E]"
                  >
                    <table className="w-full min-w-[720px] border-collapse text-left text-xs">
                      <caption className="sr-only">Recent administrator governance actions</caption>
                      <thead>
                        <tr className="border-y border-[#E4E4E7] bg-[#FAFAF9] font-mono text-[11px] uppercase tracking-[0.06em] text-[#52525B]">
                          <th scope="col" className="px-4 py-2.5 font-medium">
                            Time
                          </th>
                          <th scope="col" className="px-4 py-2.5 font-medium">
                            Action
                          </th>
                          <th scope="col" className="px-4 py-2.5 font-medium">
                            Target Account
                          </th>
                          <th scope="col" className="px-4 py-2.5 font-medium">
                            Admin
                          </th>
                          <th scope="col" className="px-4 py-2.5 font-medium">
                            Reason
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#E4E4E7]">
                        {data.auditLogs.map((log) => {
                          const meta = ACTION_LABELS[log.action] ?? { label: log.action, color: "gray" as const };
                          return (
                            <tr key={log.id} className="hover:bg-[#FAFAF9]">
                              <td className="px-4 py-2.5 font-mono text-[#71717A] tabular-nums">
                                {formatDateTime(log.created_at)}
                              </td>
                              <td className="px-4 py-2.5">
                                <Badge color={meta.color} size="sm" className="font-mono text-[10px] uppercase">
                                  {meta.label}
                                </Badge>
                              </td>
                              <td className="px-4 py-2.5">
                                <span className="font-medium text-[#09090B]">{log.target_name ?? "—"}</span>
                                {log.target_email ? (
                                  <span className="ml-1.5 font-mono text-[#71717A]">{log.target_email}</span>
                                ) : null}
                              </td>
                              <td className="px-4 py-2.5 font-mono text-[#52525B]">{log.admin_email}</td>
                              <td className="px-4 py-2.5 text-[#52525B]">{log.reason ?? "—"}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </CardContent>
            </Card>
          </>
        )}
      </main>

      {/* Native <dialog> Inspector & Account Controls Modal */}
      <dialog
        ref={dialogRef}
        aria-labelledby="admin-inspector-title"
        onPointerDown={onDialogPointerDown}
        onPointerUp={onDialogPointerUp}
        onClose={() => setSelectedUserId(null)}
        className="w-[min(820px,calc(100vw-2rem))] max-h-[88dvh] overflow-y-auto border border-[#1D1E1A] bg-white p-0 text-[#09090B]"
      >
        {selectedUser ? (
          <div className="flex flex-col">
            {/* Modal Header */}
            <div className="sticky top-0 z-10 flex items-start justify-between gap-4 border-b border-[#E4E4E7] bg-white px-6 py-4">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 id="admin-inspector-title" className="text-lg font-medium tracking-[-0.02em] text-[#09090B]">
                    {selectedUser.name}
                  </h2>
                  <Badge
                    color={selectedUser.workspaceMode === "pro" ? "indigo" : "gray"}
                    size="sm"
                    className="font-mono text-[10px] uppercase"
                  >
                    {selectedUser.workspaceMode === "pro" ? "Creator & Pro" : "Online Shop"}
                  </Badge>
                  {selectedUser.accountStatus === "suspended" ? (
                    <Badge color="error" size="sm" className="font-mono text-[10px] uppercase">
                      Stopped
                    </Badge>
                  ) : selectedUser.aiSuspended ? (
                    <Badge color="warning" size="sm" className="font-mono text-[10px] uppercase">
                      AI Paused
                    </Badge>
                  ) : (
                    <Badge color="success" size="sm" className="font-mono text-[10px] uppercase">
                      Active
                    </Badge>
                  )}
                </div>
                <p className="mt-1 font-mono text-xs text-[#52525B]">
                  {selectedUser.email ?? "No email (sandbox)"} · slug: {selectedUser.slug ?? "—"} · joined{" "}
                  {formatShortDate(selectedUser.createdAt)}
                </p>
              </div>
              <button
                type="button"
                aria-label="Close account inspector"
                onClick={closeInspector}
                className="cursor-pointer border border-[#E4E4E7] p-1.5 text-[#52525B] transition-colors hover:border-[#09090B] hover:text-[#09090B]"
              >
                <XClose className="size-4" aria-hidden="true" />
              </button>
            </div>

            <div className="space-y-6 p-6">
              {/* Summary Metrics */}
              <div className="grid grid-cols-2 gap-px border border-[#E4E4E7] bg-[#E4E4E7] sm:grid-cols-4">
                <div className="bg-white p-3.5">
                  <p className="font-mono text-[10px] uppercase tracking-[0.08em] text-[#71717A]">Est. Cost</p>
                  <p className="mt-1 font-mono text-base font-medium text-[#09090B] tabular-nums">
                    {formatUsdMicros(selectedUser.usage.costUsdMicros)}
                  </p>
                  <p className="font-mono text-[11px] text-[#71717A] tabular-nums">
                    {formatMicroTnd(selectedUser.usage.costTndMillimes)}
                  </p>
                </div>
                <div className="bg-white p-3.5">
                  <p className="font-mono text-[10px] uppercase tracking-[0.08em] text-[#71717A]">AI Calls</p>
                  <p className="mt-1 font-mono text-base font-medium text-[#09090B] tabular-nums">
                    {selectedUser.usage.aiCalls.toLocaleString("en-US")}
                  </p>
                  <p className="font-mono text-[11px] text-[#71717A] tabular-nums">
                    {selectedUser.usage.llmCalls} LLM · {selectedUser.usage.asrCalls} ASR
                  </p>
                </div>
                <div className="bg-white p-3.5">
                  <p className="font-mono text-[10px] uppercase tracking-[0.08em] text-[#71717A]">Tokens</p>
                  <p className="mt-1 font-mono text-base font-medium text-[#09090B] tabular-nums">
                    {formatCompactInt(selectedUser.usage.inputTokens + selectedUser.usage.outputTokens)}
                  </p>
                  <p className="font-mono text-[11px] text-[#71717A] tabular-nums">
                    {formatCompactInt(selectedUser.usage.inputTokens)} in ·{" "}
                    {formatCompactInt(selectedUser.usage.outputTokens)} out
                  </p>
                </div>
                <div className="bg-white p-3.5">
                  <p className="font-mono text-[10px] uppercase tracking-[0.08em] text-[#71717A]">Activity</p>
                  <p className="mt-1 font-mono text-base font-medium text-[#09090B] tabular-nums">
                    {selectedUser.usage.orders} orders
                  </p>
                  <p className="font-mono text-[11px] text-[#71717A] tabular-nums">
                    {selectedUser.usage.messages} msgs · {selectedUser.usage.conversations} chats
                  </p>
                </div>
              </div>

              {/* Per-Model Cost Breakdown */}
              <div className="space-y-2">
                <h3 className="font-mono text-[11px] font-medium uppercase tracking-[0.08em] text-[#52525B]">
                  Model Cost Breakdown ({RANGE_OPTIONS.find((r) => r.id === range)?.label})
                </h3>
                {detailLoading ? (
                  <p className="text-sm text-[#71717A]">Loading model-level telemetry…</p>
                ) : detailError ? (
                  <Alert color="error">{detailError}</Alert>
                ) : detail && detail.modelBreakdown.length > 0 ? (
                  <div
                    tabIndex={0}
                    role="region"
                    aria-label="Per-model AI usage breakdown"
                    className="overflow-x-auto border border-[#E4E4E7]"
                  >
                    <table className="w-full min-w-[540px] border-collapse text-left text-xs">
                      <thead>
                        <tr className="border-b border-[#E4E4E7] bg-[#FAFAF9] font-mono text-[10px] uppercase tracking-[0.06em] text-[#52525B]">
                          <th scope="col" className="px-3 py-2 font-medium">
                            Provider
                          </th>
                          <th scope="col" className="px-3 py-2 font-medium">
                            Model
                          </th>
                          <th scope="col" className="px-3 py-2 text-right font-medium">
                            Calls
                          </th>
                          <th scope="col" className="px-3 py-2 text-right font-medium">
                            Tokens
                          </th>
                          <th scope="col" className="px-3 py-2 text-right font-medium">
                            USD / TND
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#E4E4E7]">
                        {detail.modelBreakdown.map((m) => (
                          <tr key={`${m.provider}-${m.model}`}>
                            <td className="px-3 py-2 font-mono capitalize text-[#52525B]">{m.provider}</td>
                            <td className="px-3 py-2 font-mono text-[#09090B]">{m.model}</td>
                            <td className="px-3 py-2 text-right font-mono tabular-nums">{m.calls}</td>
                            <td className="px-3 py-2 text-right font-mono text-[#52525B] tabular-nums">
                              {m.inputTokens + m.outputTokens > 0
                                ? `${formatCompactInt(m.inputTokens)} / ${formatCompactInt(m.outputTokens)}`
                                : "flat rate"}
                            </td>
                            <td className="px-3 py-2 text-right font-mono tabular-nums">
                              <strong>{formatUsdMicros(m.costUsdMicros)}</strong>{" "}
                              <span className="text-[#71717A]">({formatMicroTnd(m.costTndMillimes)})</span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <p className="border border-[#E4E4E7] bg-[#FAFAF9] px-3.5 py-3 text-xs text-[#71717A]">
                    No billable AI calls for this account in the selected window.
                  </p>
                )}
              </div>

              {/* Recent AI Events */}
              {detail && detail.recentEvents.length > 0 ? (
                <div className="space-y-2">
                  <h3 className="font-mono text-[11px] font-medium uppercase tracking-[0.08em] text-[#52525B]">
                    Recent Traced Events (last {Math.min(detail.recentEvents.length, 10)})
                  </h3>
                  <div className="max-h-48 overflow-y-auto border border-[#E4E4E7] divide-y divide-[#E4E4E7]">
                    {detail.recentEvents.slice(0, 10).map((ev) => (
                      <div key={ev.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 font-mono text-[11px]">
                        <div className="flex items-center gap-2">
                          <span
                            className={`size-1.5 ${ev.ok ? "bg-[#1B8A5E]" : "bg-[#D13C2E]"}`}
                            aria-hidden="true"
                          />
                          <span className="text-[#09090B]">{ev.kind}</span>
                          {ev.model ? <span className="text-[#71717A]">{ev.model}</span> : null}
                        </div>
                        <div className="flex items-center gap-3 text-[#52525B] tabular-nums">
                          {ev.latencyMs !== null ? <span>{ev.latencyMs}ms</span> : null}
                          <span>{formatUsdMicros(ev.costUsdMicros)}</span>
                          <span className="text-[#71717A]">{formatDateTime(ev.createdAt)}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}

              {/* Governance Controls */}
              <div className="space-y-4 border-t border-[#E4E4E7] pt-5">
                <h3 className="font-mono text-[11px] font-medium uppercase tracking-[0.08em] text-[#52525B]">
                  Account Controls
                </h3>

                <div>
                  <label
                    htmlFor="admin-action-reason"
                    className="block font-mono text-[11px] uppercase tracking-[0.06em] text-[#52525B]"
                  >
                    Reason / Audit Note (optional)
                  </label>
                  <input
                    id="admin-action-reason"
                    type="text"
                    value={actionReason}
                    onChange={(e) => setActionReason(e.target.value)}
                    placeholder="e.g. Exceeded free AI quota, billing review, spam activity…"
                    className="mt-1.5 h-9 w-full border border-[#D4D4D8] bg-white px-3 text-sm text-[#09090B] outline-none placeholder:text-[#71717A] focus:border-[#1B8A5E]"
                  />
                </div>

                {isSelfAccount(selectedUser) ? (
                  <Alert color="info">
                    This is your own administrator account. Self-suspension, AI pause, and self-deletion are disabled to
                    prevent locking yourself out.
                  </Alert>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      color="secondary"
                      iconLeading={selectedUser.aiSuspended ? PlayCircle : PauseCircle}
                      isDisabled={busyKey !== null || selectedUser.accountStatus === "suspended"}
                      onClick={() =>
                        void runAccountAction(
                          selectedUser,
                          selectedUser.aiSuspended ? "resume_ai" : "pause_ai",
                          actionReason,
                        )
                      }
                    >
                      {selectedUser.aiSuspended ? "Resume AI Calls" : "Pause AI Calls Only"}
                    </Button>

                    <Button
                      size="sm"
                      color={selectedUser.accountStatus === "suspended" ? "primary" : "secondary-destructive"}
                      iconLeading={selectedUser.accountStatus === "suspended" ? CheckCircle : Lock01}
                      isDisabled={busyKey !== null}
                      onClick={() =>
                        void runAccountAction(
                          selectedUser,
                          selectedUser.accountStatus === "suspended" ? "reactivate" : "suspend",
                          actionReason,
                        )
                      }
                    >
                      {selectedUser.accountStatus === "suspended" ? "Reactivate Account" : "Stop / Suspend Account"}
                    </Button>

                    {selectedUser.email ? (
                      <Button
                        size="sm"
                        color="secondary"
                        iconLeading={Mail01}
                        isDisabled={busyKey !== null}
                        onClick={() => void runAccountAction(selectedUser, "send_password_reset", actionReason)}
                      >
                        Send Password Reset Email
                      </Button>
                    ) : null}
                  </div>
                )}
              </div>

              {/* Permanent Delete Danger Zone */}
              {!isSelfAccount(selectedUser) ? (
                <div className="space-y-3 border border-[#F5C6C2] bg-[#FBF3F2] p-4">
                  <div className="flex items-center gap-2 font-mono text-[11px] font-medium uppercase tracking-[0.08em] text-[#D13C2E]">
                    <Trash01 className="size-4" aria-hidden="true" />
                    Danger Zone · Permanent Account Deletion
                  </div>
                  <p className="text-xs text-[#52525B]">
                    Deletes this workspace, all products, orders, conversations, messages, and the Supabase login
                    credentials. This cannot be undone.
                  </p>
                  <div>
                    <label htmlFor="admin-delete-confirm" className="block text-xs font-medium text-[#09090B]">
                      Type{" "}
                      <code className="bg-white px-1.5 py-0.5 font-mono text-[#D13C2E]">
                        {selectedUser.email ?? selectedUser.slug ?? selectedUser.name}
                      </code>{" "}
                      to confirm:
                    </label>
                    <input
                      id="admin-delete-confirm"
                      type="text"
                      value={deleteConfirm}
                      onChange={(e) => {
                        setDeleteConfirm(e.target.value);
                        if (deleteError) setDeleteError(null);
                      }}
                      onBlur={() => setDeleteTouched(true)}
                      aria-invalid={deleteTouched && Boolean(deleteError)}
                      aria-describedby={deleteTouched && deleteError ? "admin-delete-error" : undefined}
                      placeholder={selectedUser.email ?? selectedUser.slug ?? selectedUser.name}
                      className="mt-1.5 h-9 w-full border border-[#F5C6C2] bg-white px-3 font-mono text-sm text-[#09090B] outline-none focus:border-[#D13C2E]"
                    />
                    {deleteTouched && deleteError ? (
                      <p id="admin-delete-error" className="mt-1 text-xs font-medium text-[#D13C2E]">
                        {deleteError}
                      </p>
                    ) : null}
                  </div>
                  <Button
                    size="sm"
                    color="primary-destructive"
                    iconLeading={Trash01}
                    isDisabled={busyKey !== null}
                    onClick={() => void runPermanentDelete(selectedUser)}
                  >
                    {busyKey === `${selectedUser.merchantId}:delete` ? "Deleting…" : "Delete Account Permanently"}
                  </Button>
                </div>
              ) : null}
            </div>
          </div>
        ) : null}
      </dialog>
    </div>
  );
}

function KpiTile({
  icon: Icon,
  label,
  value,
  sub,
  tone = "neutral",
}: {
  icon: typeof Users01;
  label: string;
  value: string;
  sub: string;
  tone?: "neutral" | "brand" | "success" | "warning" | "error";
}) {
  const accentClass =
    tone === "brand"
      ? "text-[#15704C]"
      : tone === "success"
        ? "text-[#15704C]"
        : tone === "warning"
          ? "text-[#B45309]"
          : tone === "error"
            ? "text-[#D13C2E]"
            : "text-[#09090B]";

  return (
    <div className="bg-white p-4 sm:p-5">
      <div className="flex items-center justify-between gap-2">
        <p className="font-mono text-[11px] font-medium uppercase tracking-[0.08em] text-[#71717A]">{label}</p>
        <Icon className="size-4 text-[#71717A]" aria-hidden="true" />
      </div>
      <p className={`mt-2 font-mono text-2xl font-medium tracking-[-0.02em] tabular-nums ${accentClass}`}>
        {value}
      </p>
      <p className="mt-1 font-mono text-[11px] text-[#71717A] tabular-nums">{sub}</p>
    </div>
  );
}
