"use client";

import { Suspense, useEffect, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { useSessionInfo } from "@/lib/auth/client-session";
import { resolveWorkspaceRedirect } from "@/lib/auth/workspace-routing";
import type { WorkspaceMode } from "@/lib/pro/types";

/**
 * Client-side workspace track guard complementing `src/proxy.ts`.
 * Wraps `usePathname()` inside `<Suspense>` so Next.js 16 `cacheComponents`
 * prerendering stays valid on dynamic routes like `/dashboard/orders/[id]`.
 */
export function WorkspaceGate({ expected }: { expected: WorkspaceMode }) {
  return (
    <Suspense fallback={null}>
      <WorkspaceGateInner expected={expected} />
    </Suspense>
  );
}

function WorkspaceGateInner({ expected }: { expected: WorkspaceMode }) {
  const session = useSessionInfo();
  const pathname = usePathname();
  const router = useRouter();

  useEffect(() => {
    if (!session?.authenticated) return;
    if (session.accountStatus === "suspended") {
      router.replace("/suspended");
      return;
    }
    if (!session.workspaceMode || session.workspaceMode === expected) return;
    const target = resolveWorkspaceRedirect(pathname, session.workspaceMode);
    if (target) router.replace(target);
  }, [expected, pathname, router, session]);

  return session?.authenticated && session.workspaceMode === expected ? <RecoveryReview /> : null;
}

function RecoveryReview() {
  const [review, setReview] = useState<{
    items: { title: string; href: string }[];
    restored_at: string;
    limited: boolean;
  }>();
  const [error, setError] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/workspace/recovery", { signal: controller.signal })
      .then(async (r) => {
        if (r.status === 200) setReview(await r.json());
      })
      .catch(() => {});
    return () => controller.abort();
  }, []);
  if (!review) return null;
  return (
    <details className="fixed bottom-5 right-5 z-50 max-h-[70dvh] w-80 max-w-[90vw] overflow-auto rounded-xl border border-gray-300 bg-white p-4 text-sm text-gray-900 shadow-xl">
      <summary className="cursor-pointer font-semibold">
        Restored account · Review work ({review.items.length})
      </summary>
      <p className="my-3">
        Open each item to follow up. No missed messages or deliveries were sent automatically.
      </p>
      {review.limited && (
        <p>Showing the first 1,000 records per category. Check your inbox and calendar for more.</p>
      )}
      {review.items.map((item, i) => (
        <a key={i} className="block py-2 underline" href={item.href}>
          {item.title}
        </a>
      ))}
      {error && <p role="alert">Refresh to check the latest review.</p>}
      <button
        className="mt-3 cursor-pointer font-semibold"
        onClick={async () => {
          const res = await fetch("/api/workspace/recovery", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ restored_at: review.restored_at }),
          }).catch(() => null);
          if (res?.ok) setReview(undefined);
          else setError(true);
        }}
      >
        Mark review complete
      </button>
    </details>
  );
}
