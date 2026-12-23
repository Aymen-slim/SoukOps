"use client";

import { useRouter } from "next/navigation";
import { AlertOctagon, LogOut01 } from "@untitledui/icons";
import { invalidateDashboardUrl } from "@/app/dashboard/use-poll";
import { Button } from "@/components/base/buttons/button";
import { SiteBar } from "@/components/site-bar";
import { invalidateClientSession, useSessionInfo } from "@/lib/auth/client-session";

export default function SuspendedAccountPage() {
  const router = useRouter();
  const session = useSessionInfo();

  async function logout() {
    await fetch("/api/auth/logout", { method: "POST" });
    invalidateClientSession();
    invalidateDashboardUrl();
    router.push("/login");
    router.refresh();
  }

  return (
    <main className="wassalha-public min-h-screen">
      <SiteBar />
      <div className="mx-auto flex w-full max-w-lg flex-col gap-6 px-4 py-16 sm:px-6">
        <div className="border border-[#F5C6C2] bg-[#FBF3F2] p-6">
          <div className="flex items-start gap-3">
            <AlertOctagon className="mt-0.5 size-6 shrink-0 text-[#D13C2E]" aria-hidden="true" />
            <div>
              <p className="font-mono text-[11px] font-medium uppercase tracking-[0.1em] text-[#D13C2E]">
                Account Stopped
              </p>
              <h1 className="mt-1 text-2xl font-medium tracking-[-0.02em] text-[#09090B]">
                This workspace has been suspended
              </h1>
              <p className="mt-2 text-sm text-[#52525B]">
                {session?.suspendedReason
                  ? `Reason: ${session.suspendedReason}`
                  : "Access and automated AI replies have been paused by the platform administrator."}
              </p>
            </div>
          </div>
          <div className="mt-6">
            <Button
              type="button"
              color="secondary"
              iconLeading={LogOut01}
              onClick={() => void logout()}
            >
              Log out
            </Button>
          </div>
        </div>
      </div>
    </main>
  );
}
