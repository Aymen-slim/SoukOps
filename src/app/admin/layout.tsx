import type { ReactNode } from "react";

export default function AdminLayout({ children }: { children: ReactNode }) {
  return <div className="min-h-dvh bg-[#FAFAF9] text-[#09090B]">{children}</div>;
}
