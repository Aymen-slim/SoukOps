"use client";
import { useState, useRef, useEffect, type ReactNode } from "react";
import {
  Users01,
  CheckCircle,
  PauseCircle,
  Trash01,
  SearchMd,
  FilterLines,
  RefreshCw01,
  Sun,
  Moon01,
  XClose,
  LogOut01,
  ArrowLeft,
} from "@untitledui/icons";
import { BrandMark } from "@/components/brand-mark";
import { ChangePasswordCard } from "@/components/account/change-password-card";
import {
  allowed,
  defaults,
  filters,
  labels,
  types,
  dateKey,
  type Action,
  type Account,
  type Filters,
} from "@/lib/admin/console";
import { History, Profile, Spend, Identity, Status, Facts, date, money, type Data } from "./reports";
import "./admin.css";

const choices: Partial<Record<keyof Filters, Record<string, string>>> = {
  type: types,
  state: { active: "Active", suspended: "Suspended", bin: "Recycle bin" },
  role: { admin: "Administrator", regular: "Business", demo: "Demo" },
  channel: {
    whatsapp: "WhatsApp",
    instagram: "Instagram",
    messenger: "Messenger",
    shopify: "Shopify",
    none: "No channel",
  },
  ai: { running: "Enabled", paused: "Paused", errors: "Has errors" },
  login: { recent: "Last 7 days", inactive: "Over 30 days ago", never: "Never signed in" },
  activity: { messages: "Messages", orders: "Orders", bookings: "Appointments", idle: "No activity" },
  range: {
    today: "Today",
    "7d": "Last 7 days",
    "30d": "Last 30 days",
    month: "This month",
    all: "All time",
    custom: "Custom dates",
  },
  sort: {
    new: "Newest first",
    name: "Name",
    login: "Last login",
    cost: "AI cost",
    calls: "AI calls",
    orders: "Orders",
  },
};
const captions: Record<keyof Filters, string> = {
  q: "Search",
  type: "Business",
  role: "Account type",
  state: "Status",
  ai: "AI status",
  channel: "Channel",
  login: "Last login",
  activity: "Activity",
  min: "Min TND",
  max: "Max TND",
  joined: "Joined from",
  until: "Joined through",
  range: "Period",
  from: "Start",
  to: "End",
  sort: "Sort by",
};
const common: Action[] = ["pause_ai", "resume_ai", "suspend_account", "reactivate_account", "export"];
const risky = (a: Action) => a === "recycle" || a === "suspend_account";
type Prompt = { action: Action; users: Account[] };
function Modal({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = ref.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return (
    <dialog
      ref={ref}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      aria-label={title}
    >
      <div className="row">
        <h2>{title}</h2>
        <button className="link push" aria-label="Close" onClick={close}>
          <XClose />
        </button>
      </div>
      {children}
    </dialog>
  );
}
function Controls({
  u,
  ask,
  disabled,
  recovery,
}: {
  u: Account;
  ask: (p: Prompt) => void;
  disabled: boolean;
  recovery: boolean;
}) {
  return (
    <div className="stack controls">
      {u.role === "admin" && <small>Administrator account protected</small>}
      {u.state === "bin" && (
        <p className="note">
          {u.failure
            ? "Cleanup needs attention"
            : Date.parse(u.expires) <= Date.now()
              ? "Awaiting cleanup"
              : "Restore before " + date(u.expires)}
        </p>
      )}
      {([...common.slice(0, -1), "send_password_reset", "restore", "recycle"] as Action[])
        .filter((a) => allowed(a, u))
        .map((action) => (
          <button
            disabled={disabled || (!recovery && action === "recycle")}
            className={risky(action) ? "danger" : ""}
            key={action}
            onClick={() => ask({ action, users: [u] })}
          >
            {action === "recycle" && <Trash01 />}
            {labels[action]}
          </button>
        ))}
    </div>
  );
}
async function post(payload: object, signal?: AbortSignal) {
  const r = await fetch("/api/admin/overview", {
    method: "POST",
    body: JSON.stringify(payload),
    headers: { "Content-Type": "application/json" },
    signal,
  });
  const result = await r.json().catch(() => null);
  if (!r.ok || !result) throw new Error(result?.error ?? "Unable to load admin data.");
  return result;
}
export function AdminClient() {
  const [dark, setDark] = useState(false),
    [section, sectionTo] = useState("Accounts");
  const [data, show] = useState<Data>(),
    [error, fail] = useState(""),
    [notice, notify] = useState("");
  const [loading, load] = useState(true),
    [busy, save] = useState(false),
    [tick, reload] = useState(0);
  const [f, filter] = useState(defaults),
    [page, go] = useState(1),
    [advanced, expand] = useState(false);
  const [picked, pick] = useState(""),
    [marked, mark] = useState<string[]>([]),
    [focus, visit] = useState("");
  const [modal, open] = useState(""),
    [pending, ask] = useState<Prompt>(),
    [saved, setSaved] = useState(""),
    [problem, warn] = useState("");
  const [retry, setRetry] = useState<Prompt>();
  const scroll = useRef(0),
    panel = useRef<HTMLElement>(null);
  const refresh = () => reload((x) => x + 1);
  const close = () => {
    if (!busy) {
      open("");
      ask(undefined);
      warn("");
    }
  };
  function navigate(id: string) {
    if (id) scroll.current = window.scrollY;
    window.history.pushState(null, "", id ? "/admin?profile=" + id : "/admin");
    visit(id);
    sectionTo("Accounts");
    window.scrollTo(0, 0);
  }
  useEffect(() => {
    setDark(
      (localStorage.getItem("admin-theme") ??
        (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")) === "dark",
    );
    const restore = () => {
      visit(new URLSearchParams(location.search).get("profile") ?? "");
      sectionTo("Accounts");
    };
    restore();
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, []);
  const valid = filters.safeParse(f).success;
  useEffect(() => {
    if (!valid) {
      load(false);
      return;
    }
    const controller = new AbortController();
    load(true);
    fail("");
    const timer = setTimeout(
      () =>
        post({ operation: "query", criteria: f, page, focus }, controller.signal)
          .then((d) => {
            if (controller.signal.aborted) return;
            show(d);
            load(false);
            if (!focus && scroll.current) {
              window.scrollTo(0, scroll.current);
              scroll.current = 0;
            }
          })
          .catch((e) => {
            if (!controller.signal.aborted) {
              load(false);
              fail(e.message);
              show(undefined);
            }
          }),
      220,
    );
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [page, f, focus, tick, valid]);
  useEffect(() => {
    if (picked && !focus && panel.current) panel.current.focus({ preventScroll: true });
  }, [picked, focus]);
  function apply(next: Filters) {
    filter(next);
    go(1);
    mark([]);
    pick("");
    setSaved("");
    setRetry(undefined);
  }
  function field(k: keyof Filters) {
    const opts = choices[k];
    function update(v: string) {
      const next = { ...f, [k]: v };
      if (k === "range") {
        next.from = next.to = v === "custom" ? dateKey() : "";
      }
      apply(next);
    }
    return (
      <label key={k}>
        {!["range", "sort"].includes(k) && captions[k]}
        {opts ? (
          <select aria-label={captions[k]} value={f[k]} onChange={(e) => update(e.target.value)}>
            {!["range", "sort"].includes(k) && <option value="">Any</option>}
            {Object.entries(opts).map(([v, t]) => (
              <option key={v} value={v}>
                {t}
              </option>
            ))}
          </select>
        ) : (
          <input
            type={k === "max" || k === "min" ? "number" : "date"}
            min={k === "max" || k === "min" ? 0 : undefined}
            value={f[k]}
            onChange={(e) => update(e.target.value)}
          />
        )}
      </label>
    );
  }
  async function send(payload: object) {
    if (busy) return;
    save(true);
    warn("");
    notify("");
    try {
      const r = await post(payload);
      if (r.csv) {
        const a = document.createElement("a");
        a.href = URL.createObjectURL(new Blob([r.csv], { type: "text/csv" }));
        a.download = "wassalha-accounts.csv";
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 2000);
      }
      notify(r.message);
      mark([]);
      open("");
      ask(undefined);
      refresh();
      setRetry(
        pending && r.failed?.length
          ? { ...pending, users: pending.users.filter((x) => r.failed.includes(x.id)) }
          : undefined,
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Action failed";
      if (modal || pending) warn(msg);
      else notify(msg);
    } finally {
      save(false);
    }
  }
  const rows = data?.users ?? [],
    u = rows.find((a) => a.id === picked),
    selected = rows.filter((a) => marked.includes(a.id));
  const prompt = (p: Prompt) => {
    open("");
    ask(p);
  };
  const disabled = busy || loading || !valid || !data?.ready;
  const active = (Object.keys(f) as (keyof Filters)[]).filter(
    (k) => !["range", "q", "sort", "from", "to"].includes(k) && f[k],
  );
  const first = pending?.users[0],
    view = data?.views.find((v) => v.id === saved);
  const title = focus ? "Workspace profile" : section;
  return (
    <div className={"wa-admin" + (dark ? " night" : "")}>
      <header>
        <div className="shell row">
          <div className="row brand">
            <BrandMark className="size-7" />
            Wassalha<span>Platform admin</span>
          </div>
          <nav className="tabs">
            {["Accounts", "AI usage", "Audit log"].map((k) => (
              <button
                key={k}
                aria-pressed={section === k}
                onClick={() => {
                  if (focus) navigate("");
                  sectionTo(k);
                  mark([]);
                }}
              >
                {k}
              </button>
            ))}
          </nav>
          <button
            className="push icon"
            aria-label={dark ? "Light mode" : "Dark mode"}
            onClick={() => {
              setDark(!dark);
              localStorage.setItem("admin-theme", dark ? "light" : "dark");
            }}
          >
            {dark ? <Sun /> : <Moon01 />}
          </button>
          <button className="avatar" aria-label="My account" onClick={() => open("My account")}>
            {data?.email.slice(0, 2).toUpperCase() || "W"}
          </button>
        </div>
      </header>
      <main className="shell stack">
        <div className="toolbar">
          <h1>{title}</h1>
          <span className="push" />
          {section !== "Audit log" && (
            <>
              {field("range")}
              {f.range === "custom" && (
                <>
                  {field("from")}
                  {field("to")}
                </>
              )}
            </>
          )}
          <button onClick={refresh} disabled={loading} aria-label="Refresh">
            <RefreshCw01 />
            {loading ? "Loading…" : "Refresh"}
          </button>
        </div>
        {!valid && (
          <p className="note" role="alert">
            Check your dates and spending limits. <button onClick={() => apply(defaults)}>Clear filters</button>
          </p>
        )}
        {error && (
          <div role="alert" className="note">
            {error} <a href="/login?next=%2Fadmin">Sign in</a>
            <button
              onClick={() => {
                if (focus) navigate("");
                refresh();
              }}
            >
              Try again
            </button>
          </div>
        )}
        {notice && (
          <div role="status" className="note">
            {notice}
            {retry && <button onClick={() => prompt(retry)}>Retry failed</button>}
            <button aria-label="Dismiss" className="link push" onClick={() => notify("")}>
              <XClose />
            </button>
          </div>
        )}
        {data && !data.ready && <div className="note">Read-only preview. Account controls are disabled.</div>}
        {data &&
          (focus ? (
            data.selected?.id === focus ? (
              <Profile
                key={focus}
                data={data}
                back={() => navigate("")}
                manage={() => open("Manage account")}
                send={send}
              />
            ) : (
              !loading && <button onClick={() => navigate("")}>Workspace unavailable · Return to accounts</button>
            )
          ) : section === "AI usage" ? (
            <Spend data={data} send={send} />
          ) : section === "Audit log" ? (
            <History data={data} />
          ) : (
            <>
              <div className="stats">
                {(
                  [
                    ["All accounts", data.counts.total, Users01, {}],
                    ["Active", data.counts.active, CheckCircle, { state: "active" }],
                    ["AI paused", data.counts.paused, PauseCircle, { state: "active", ai: "paused" }],
                    ["Recycle bin", data.counts.bin, Trash01, { state: "bin" }],
                  ] as const
                ).map(([k, n, Icon, query]) => (
                  <button key={k} onClick={() => apply({ ...defaults, ...query })}>
                    <span>
                      <Icon />
                    </span>
                    <span>
                      {k}
                      <b>{n.toLocaleString()}</b>
                    </span>
                  </button>
                ))}
              </div>
              <div className={"workspace" + (u ? " inspecting" : "")}>
                <section className="box directory stack">
                  <div className="toolbar">
                    <div className="search">
                      <SearchMd />
                      <input
                        type="search"
                        aria-label="Search accounts"
                        maxLength={160}
                        placeholder="Search name or email"
                        value={f.q}
                        onChange={(e) => apply({ ...f, q: e.target.value })}
                      />
                    </div>
                    <button aria-expanded={advanced} onClick={() => expand(!advanced)}>
                      <FilterLines />
                      Filters{active.length ? " (" + active.length + ")" : ""}
                    </button>
                    <select
                      aria-label="Saved searches"
                      value={saved}
                      onChange={(e) => {
                        apply(data.views.find((v) => v.id === e.target.value)?.criteria ?? defaults);
                        setSaved(e.target.value);
                      }}
                    >
                      <option value="">Saved searches</option>
                      {data.views.map((v) => (
                        <option key={v.id} value={v.id}>
                          {v.name}
                        </option>
                      ))}
                    </select>
                    <button disabled={disabled} onClick={() => open(view ? "Edit search" : "Save search")}>
                      {view ? "Edit search" : "Save search"}
                    </button>
                  </div>
                  {advanced && (
                    <div className="fields">
                      {(
                        [
                          "type",
                          "state",
                          "ai",
                          "role",
                          "channel",
                          "activity",
                          "login",
                          "joined",
                          "until",
                          "min",
                          "max",
                        ] as const
                      ).map(field)}
                    </div>
                  )}
                  {!!active.length && (
                    <div className="toolbar">
                      {active.map((k) => (
                        <button className="chip" key={k} onClick={() => apply({ ...f, [k]: "" })}>
                          {captions[k]} · {choices[k]?.[f[k]] ?? f[k]}
                          <XClose />
                        </button>
                      ))}
                      <button className="link" onClick={() => apply(defaults)}>
                        Clear all
                      </button>
                    </div>
                  )}
                  <div className="toolbar">
                    {selected.length ? (
                      <>
                        <b>{selected.length} selected</b>
                        {common.map((a) => (
                          <button
                            key={a}
                            disabled={disabled || !selected.some((x) => allowed(a, x))}
                            onClick={() => prompt({ action: a, users: selected })}
                          >
                            {labels[a]}
                          </button>
                        ))}
                      </>
                    ) : (
                      <>
                        <b>{data.total} results</b>
                        <span className="push" />
                        {field("sort")}
                      </>
                    )}
                  </div>
                  <div className="scroll" aria-busy={loading}>
                    <table>
                      <thead>
                        <tr>
                          <th>
                            <input
                              aria-label="Select page"
                              type="checkbox"
                              checked={!!rows.length && selected.length === rows.length}
                              onChange={(e) => mark(e.target.checked ? rows.map((r) => r.id) : [])}
                            />
                          </th>
                          {[
                            "Account",
                            "Business",
                            "Status",
                            "AI",
                            "Est. cost",
                            f.state === "bin" ? "Expires" : "Last login",
                          ].map((k) => (
                            <th key={k}>{k}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {rows.map((r) => (
                          <tr key={r.id} className={picked === r.id ? "picked" : ""} onClick={() => pick(r.id)}>
                            <td onClick={(e) => e.stopPropagation()}>
                              <input
                                aria-label={"Select " + r.name}
                                type="checkbox"
                                checked={marked.includes(r.id)}
                                onChange={(e) =>
                                  mark(e.target.checked ? [...marked, r.id] : marked.filter((id) => id !== r.id))
                                }
                              />
                            </td>
                            <td>
                              <button className="link" aria-expanded={picked === r.id} onClick={() => pick(r.id)}>
                                <Identity u={r} />
                              </button>
                            </td>
                            <td>{types[r.type]}</td>
                            <td>
                              <Status u={r} />
                            </td>
                            <td>
                              <Status u={r} ai />
                            </td>
                            <td>{money(r.cost, data.rate)}</td>
                            <td>{date(r.expires || r.login)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {!rows.length && (
                      <p className="empty">
                        No matching accounts.{" "}
                        <button className="link" onClick={() => apply(defaults)}>
                          Reset search
                        </button>
                      </p>
                    )}
                  </div>
                  <div className="toolbar">
                    <small>
                      Page {data.page} of {Math.max(1, Math.ceil(data.total / data.size))}
                    </small>
                    <span className="push" />
                    {[-1, 1].map((n) => (
                      <button
                        key={n}
                        disabled={loading || (n < 0 ? data.page === 1 : data.page * data.size >= data.total)}
                        onClick={() => {
                          go(data.page + n);
                          mark([]);
                          pick("");
                        }}
                      >
                        {n < 0 ? "Previous" : "Next"}
                      </button>
                    ))}
                  </div>
                </section>
                {u && (
                  <aside
                    className="box stack"
                    tabIndex={-1}
                    ref={panel}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") pick("");
                    }}
                  >
                    <div className="row">
                      <h2>Account details</h2>
                      <button className="link push" aria-label="Close details" onClick={() => pick("")}>
                        <XClose />
                      </button>
                    </div>
                    <Identity u={u} />
                    <div className="row">
                      <Status u={u} />
                      <Status u={u} ai />
                    </div>
                    <button className="primary" onClick={() => navigate(u.id)}>
                      View full profile <ArrowLeft style={{ transform: "rotate(180deg)" }} />
                    </button>
                    <Facts
                      items={[
                        ["Business", types[u.type]],
                        ["Last login", date(u.login)],
                        ["Channels", u.channels.join(", ") || "None"],
                        ["Messages", u.messages],
                        ["Open orders", u.open],
                        ["Upcoming", u.upcoming],
                        ["Est. AI cost", money(u.cost, data.rate)],
                      ]}
                    />
                    <Controls u={u} ask={prompt} disabled={disabled} recovery={data.recovery} />
                  </aside>
                )}
              </div>
            </>
          ))}
      </main>
      {modal && (
        <Modal title={modal} close={close}>
          {modal === "My account" ? (
            <div className="stack">
              <b>{data?.email}</b>
              {data && <ChangePasswordCard />}
              <button
                onClick={async () => {
                  await fetch("/api/auth/logout", { method: "POST" });
                  location.assign("/login");
                }}
              >
                <LogOut01 />
                Sign out
              </button>
            </div>
          ) : modal === "Manage account" && data?.selected ? (
            <Controls u={data.selected} ask={prompt} disabled={disabled} recovery={data.recovery} />
          ) : (
            <form
              className="stack"
              onSubmit={(e) => {
                e.preventDefault();
                void send({
                  operation: "save",
                  id: view?.id,
                  name: new FormData(e.currentTarget).get("name"),
                  criteria: f,
                });
              }}
            >
              <label>
                Search name
                <input required autoFocus defaultValue={view?.name} maxLength={70} name="name" />
              </label>
              <button className="primary" disabled={busy}>
                Save search
              </button>
              {view && (
                <button
                  className="danger"
                  type="button"
                  disabled={busy}
                  onClick={() => void send({ operation: "remove", id: view.id })}
                >
                  Remove search
                </button>
              )}
            </form>
          )}
          {problem && <p role="alert">{problem}</p>}
        </Modal>
      )}
      {pending && first && (
        <Modal title={labels[pending.action]} close={close}>
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              const form = new FormData(e.currentTarget);
              void send({
                operation: "act",
                action: pending.action,
                targets: pending.users.map(({ id, version }) => ({ id, version })),
                criteria: f,
                impact: [first.open, first.transit, first.upcoming].join("/"),
                confirm: form.get("confirm") || "",
                reason: form.get("reason") || "",
              });
            }}
          >
            {pending.users.map((a) => (
              <div className="history" key={a.id}>
                <Identity u={a} />
                <small>
                  {!allowed(pending.action, a)
                    ? "Skip · protected or ineligible"
                    : pending.action === "reactivate_account" || pending.action === "restore"
                      ? a.paused
                        ? "AI preference · paused"
                        : "AI preference · enabled"
                      : labels[pending.action]}
                </small>
              </div>
            ))}
            {pending.action === "recycle" ? (
              <>
                <p className="note">
                  {first.open} open orders including {first.transit} in transit · {first.upcoming} upcoming
                  appointments. Access and routine automation stop immediately. The workspace and login will be
                  permanently deleted after 30 days, around{" "}
                  {date(new Date(Date.now() + 30 * 86400000).toISOString())} Tunis time.
                </p>
                <label>
                  Type {first.email || first.name} to confirm
                  <input required autoComplete="off" name="confirm" />
                </label>
              </>
            ) : (
              <p>
                {
                  {
                    pause_ai: "Stop routine replies. Clinic emergency handling stays active.",
                    resume_ai: "Enable replies for new activity.",
                    suspend_account: "Block access and routine automation. AI preferences stay saved.",
                    reactivate_account: "Allow access and resume new activity according to each AI preference.",
                    restore:
                      "Restore previous access, including any suspension. Missed work stays available for review.",
                    export: "Download selected account and activity summaries, including owner emails.",
                    send_password_reset: "Send a password recovery email to this owner.",
                  }[pending.action]
                }
              </p>
            )}
            {pending.action !== "export" && (
              <label>
                Reason (optional)
                <input name="reason" maxLength={240} />
              </label>
            )}
            {problem && <p role="alert">{problem}</p>}
            <div className="toolbar">
              <button type="button" onClick={close}>
                Cancel
              </button>
              <button disabled={disabled} className={"primary push" + (risky(pending.action) ? " danger" : "")}>
                Confirm {labels[pending.action].toLowerCase()}
              </button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}
