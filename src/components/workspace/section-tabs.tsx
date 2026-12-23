"use client";

import type { ComponentType } from "react";
import { cx } from "@/utils/cx";

export interface SectionTabItem<T extends string = string> {
  id: T;
  label: string;
  icon?: ComponentType<{ className?: string }>;
  count?: number;
  alertCount?: boolean;
}

export function SectionTabs<T extends string>({
  items,
  activeId,
  onChange,
  ariaLabel,
  track = "ecommerce",
  className,
}: {
  items: ReadonlyArray<SectionTabItem<T>>;
  activeId: T;
  onChange: (id: T) => void;
  ariaLabel: string;
  track?: "ecommerce" | "pro";
  className?: string;
}) {
  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className={cx(
        "inline-flex w-fit max-w-full flex-wrap items-center gap-1 rounded-xl bg-[#F4F4F5] p-1 ring-1 ring-[#E4E4E7]/80",
        className,
      )}
    >
      {items.map((item) => {
        const active = item.id === activeId;
        const Icon = item.icon;
        return (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(item.id)}
            className={cx(
              "inline-flex cursor-pointer items-center gap-2 rounded-lg px-3.5 py-2 text-sm font-medium transition-[background-color,color,box-shadow] duration-150 focus-visible:outline-2 focus-visible:outline-offset-2",
              track === "pro"
                ? "focus-visible:outline-[#4338CA]"
                : "focus-visible:outline-[#1B8A5E]",
              active
                ? cx(
                    "bg-white shadow-[0_1px_2px_rgba(9,9,11,0.06)]",
                    track === "pro" ? "text-[#3730A3]" : "text-[#065F46]",
                  )
                : "text-[#52525B] hover:text-[#09090B]",
            )}
          >
            {Icon ? <Icon className="size-4 shrink-0" aria-hidden="true" /> : null}
            <span>{item.label}</span>
            {typeof item.count === "number" && item.count > 0 ? (
              <span
                className={cx(
                  "inline-flex min-w-5 items-center justify-center rounded-full px-1.5 py-0.5 text-[11px] font-semibold tabular-nums",
                  item.alertCount
                    ? "bg-[#FEF2F2] text-[#DC2626] ring-1 ring-[#FECACA]"
                    : active
                      ? track === "pro"
                        ? "bg-[#EEF2FF] text-[#3730A3]"
                        : "bg-[#ECFDF5] text-[#065F46]"
                      : "bg-white text-[#52525B]",
                )}
              >
                {item.count}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
