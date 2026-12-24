import { z } from "zod";

export const periods = ["today", "7d", "30d", "month", "all", "custom"] as const;
export const filters = z
  .object({
    q: z.string().max(160).default(""),
    type: z.enum(["", "shop", "doctor", "real_estate", "creator", "cameraman", "custom"]).default(""),
    state: z.enum(["", "active", "suspended", "bin"]).default(""),
    ai: z.enum(["", "running", "paused", "errors"]).default(""),
    channel: z.enum(["", "whatsapp", "instagram", "messenger", "shopify", "none"]).default(""),
    role: z.enum(["", "admin", "regular", "demo"]).default(""),
    activity: z.enum(["", "messages", "orders", "bookings", "idle"]).default(""),
    login: z.enum(["", "recent", "inactive", "never"]).default(""),
    min: z
      .string()
      .regex(/^\d{0,10}(\.\d{1,3})?$/)
      .default(""),
    max: z
      .string()
      .regex(/^\d{0,10}(\.\d{1,3})?$/)
      .default(""),
    joined: z.union([z.literal(""), z.iso.date()]).default(""),
    until: z.union([z.literal(""), z.iso.date()]).default(""),
    sort: z.enum(["new", "name", "login", "cost", "orders", "calls"]).default("new"),
    range: z.enum(periods).default("30d"),
    from: z.union([z.literal(""), z.iso.date()]).default(""),
    to: z.union([z.literal(""), z.iso.date()]).default(""),
  })
  .refine((x) => x.range !== "custom" || (!!x.from && !!x.to && x.from <= x.to))
  .refine((x) => !x.joined || !x.until || x.joined <= x.until)
  .refine((x) => !x.min || !x.max || Number(x.min) <= Number(x.max));
export type Filters = z.infer<typeof filters>;
export const defaults = filters.parse({});
export const actions = [
  "pause_ai",
  "resume_ai",
  "suspend_account",
  "reactivate_account",
  "restore",
  "recycle",
  "send_password_reset",
  "export",
] as const;
export type Action = (typeof actions)[number];
export const labels: Record<Action, string> = {
  pause_ai: "Pause AI",
  resume_ai: "Resume AI",
  suspend_account: "Suspend",
  reactivate_account: "Reactivate",
  restore: "Restore",
  recycle: "Move to recycle bin",
  send_password_reset: "Send reset link",
  export: "Export CSV",
};
export const types: Record<string, string> = {
  shop: "Online shop",
  doctor: "Clinic",
  real_estate: "Real estate",
  cameraman: "Media",
  creator: "Creator",
  custom: "Services",
};
export const providers = [
  "gemini",
  "openai",
  "anthropic",
  "elevenlabs",
  "baseten",
  "meta",
  "fal",
  "voyage",
] as const;
export const providerNames: Record<string, string> = {
  gemini: "Google Gemini",
  openai: "OpenAI",
  anthropic: "Anthropic",
  elevenlabs: "ElevenLabs",
  baseten: "Baseten",
  meta: "Meta",
  fal: "fal",
  voyage: "Voyage",
};
export type Bill = {
  id?: string;
  provider: string;
  scope: string;
  from_date: string;
  through_date: string;
  currency: "USD" | "TND";
  amount: number;
  source: "invoice" | "report";
  updated_at: string;
};
export type Account = {
  id: string;
  version: number;
  name: string;
  email: string;
  type: string;
  role: string;
  joined: string;
  login: string;
  state: string;
  paused: boolean;
  channels: string[];
  expires: string;
  failure: string;
  messages: number;
  orders: number;
  bookings: number;
  upcoming: number;
  open: number;
  transit: number;
  products: number;
  listings: number;
  gmv: number;
  calls: number;
  errors: number;
  failed: number;
  cost: number;
  tokens: number;
  missed: number;
  conflicts: number;
};
export const dateKey = (d = Date.now()) => new Date(d + 3600000).toISOString().slice(0, 10);
export function period(f: Filters, now = Date.now()) {
  const end = dateKey(now);
  const start =
    f.range === "custom"
      ? f.from
      : f.range === "all"
        ? ""
        : f.range === "month"
          ? end.slice(0, 7) + "-01"
          : dateKey(now - 86400000 * (f.range === "30d" ? 29 : f.range === "7d" ? 6 : 0));
  return { start, end: f.range === "custom" ? f.to : end };
}
export function selectAccounts(users: Account[], f: Filters, rate: number, now = Date.now()) {
  const q = f.q.trim().toLowerCase();
  return users
    .filter((u) => {
      const joined = dateKey(Date.parse(u.joined)),
        login = Date.parse(u.login),
        cost = (u.cost * rate) / 1e6;
      return (
        (!q || [u.name, u.email, u.id, types[u.type]].some((s) => s?.toLowerCase().includes(q))) &&
        (!f.type || u.type === f.type) &&
        (!f.role || u.role === f.role) &&
        (f.state ? u.state === f.state : u.state !== "bin") &&
        (!f.ai ||
          (f.ai === "errors"
            ? u.errors + u.failed > 0
            : f.ai === "running"
              ? u.state === "active" && !u.paused
              : u.paused)) &&
        (!f.channel || (f.channel === "none" ? !u.channels.length : u.channels.includes(f.channel))) &&
        (!f.login ||
          (f.login === "never"
            ? !u.login
            : f.login === "recent"
              ? login >= now - 7 * 86400000
              : login < now - 30 * 86400000)) &&
        (!f.joined || joined >= f.joined) &&
        (!f.until || joined <= f.until) &&
        (!f.min || cost >= Number(f.min)) &&
        (!f.max || cost <= Number(f.max)) &&
        (!f.activity || (f.activity === "idle" ? !u.messages && !u.orders && !u.bookings : u[f.activity] > 0))
      );
    })
    .sort(
      (a, b) =>
        (f.sort === "name"
          ? a.name.localeCompare(b.name)
          : f.sort === "new"
            ? b.joined.localeCompare(a.joined)
            : f.sort === "login"
              ? b.login.localeCompare(a.login)
              : b[f.sort] - a[f.sort]) || a.id.localeCompare(b.id),
    );
}
export function allowed(action: Action, u: Account) {
  if (action === "export") return true;
  if (u.role === "admin") return false;
  if (action === "restore") return u.state === "bin" && !u.failure && Date.parse(u.expires) > Date.now();
  if (u.state === "bin") return false;
  if (action === "recycle") return true;
  if (action === "reactivate_account") return u.state === "suspended";
  if (u.state !== "active") return false;
  return (
    action === "suspend_account" ||
    (action === "send_password_reset" && !!u.email) ||
    (action === "pause_ai" && !u.paused) ||
    (action === "resume_ai" && u.paused)
  );
}
export function csv(users: Account[]) {
  const escape = (v: unknown) => {
    const t = String(v);
    return '"' + (/^[\s\u0000-\u001f]*[=+@-]/.test(t) ? "'" : "") + t.replaceAll('"', '""') + '"';
  };
  return [
    ["Workspace", "Email", "Type", "Access", "AI", "Channels", "Messages", "Orders", "Bookings", "Estimated USD"],
    ...users.map((u) => [
      u.name,
      u.email,
      u.type,
      u.state,
      u.paused ? "paused" : "enabled",
      u.channels.join(", "),
      u.messages,
      u.orders,
      u.bookings,
      (u.cost / 1e6).toFixed(6),
    ]),
  ]
    .map((row) => row.map(escape).join(","))
    .join("\r\n");
}
export function matchBill(rows: Bill[], provider: string, start: string, end: string) {
  const same = rows.filter((b) => b.provider === provider && b.from_date === start && b.through_date === end);
  return same.find((b) => b.source === "invoice") ?? same[0];
}
