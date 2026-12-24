"use client";
import { useState } from "react";
import type { Report } from "@/lib/admin/overview";
import { type Account, providers, providerNames, matchBill, types, dateKey } from "@/lib/admin/console";
import { Activity, ArrowLeft, CheckCircle, Trash01, ShieldTick } from "@untitledui/icons";
export type Data = Report & { email: string; connections: string[]; recovery: boolean };
export const money = (micros: number, rate: number) =>
  ((micros * rate) / 1e6).toLocaleString("en", { minimumFractionDigits: 2, maximumFractionDigits: 3 }) + " TND";
export const date = (v: string) =>
  v
    ? new Date(v).toLocaleString("en-GB", {
        timeZone: "Africa/Tunis",
        day: "numeric",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "Never";
const usd = (v: number) => "$" + v.toFixed(v > 0 && v < 0.01 ? 5 : 2);
export function Identity({ u }: { u: Account }) {
  return (
    <span className="id">
      <span className={"avatar " + u.type}>
        {u.name
          .trim()
          .split(/\s+/)
          .slice(0, 2)
          .map((a) => a[0])
          .join("")
          .toUpperCase()}
      </span>
      <span>
        <strong>{u.name}</strong>
        <small>{u.email || types[u.type]}</small>
      </span>
    </span>
  );
}
export function Status({ u, ai = false }: { u: Account; ai?: boolean }) {
  const k = ai ? (u.state !== "active" ? "stopped" : u.paused ? "paused" : "on") : u.state;
  return <span className={"pill " + k}>{k === "bin" ? "Recycle bin" : k}</span>;
}
export function Facts({ items }: { items: [string, React.ReactNode][] }) {
  return (
    <dl>
      {items.map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}
export function Chart({ data }: { data: Data }) {
  const [hover, setHover] = useState(-1);
  const points = data.daily;
  const max = Math.max(1, ...points.map((p) => p[1]));
  if (!points.length) return <p className="empty">No recorded AI usage in this period.</p>;
  const coords = points.map((p, i) => [
    points.length === 1 ? 240 : (480 * i) / (points.length - 1),
    110 - (100 * p[1]) / max,
  ]);
  const active = points[hover];
  return (
    <figure onMouseLeave={() => setHover(-1)}>
      <svg
        viewBox="0 0 480 122"
        role="img"
        aria-label="Estimated cost by day with recorded usage"
        onMouseMove={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          setHover(Math.round(((e.clientX - r.left) / r.width) * (points.length - 1)));
        }}
      >
        <defs>
          <linearGradient id="area" x1="0" x2="0" y1="0" y2="1">
            <stop stopColor="currentColor" stopOpacity=".22" />
            <stop offset="1" stopColor="currentColor" stopOpacity="0" />
          </linearGradient>
        </defs>
        {[10, 44, 78, 112].map((y) => (
          <path key={y} stroke="var(--line)" d={"M0 " + y + "h480"} />
        ))}
        <polygon points={"0,118 " + coords.join(" ") + " 480,118"} fill="url(#area)" />
        <polyline
          points={coords.join(" ")}
          fill="none"
          stroke="currentColor"
          strokeWidth={3}
          strokeLinejoin="round"
        />
        {coords.map(([x, y], i) =>
          i === hover || points.length === 1 ? <circle key={i} cx={x} cy={y} r={5} fill="currentColor" /> : null,
        )}
      </svg>
      <figcaption>
        {active
          ? active[0] + " · " + money(active[1], data.rate)
          : points[0][0] + " — " + points[points.length - 1][0] + " · Usage days"}
      </figcaption>
    </figure>
  );
}
export function History({ data, short = false }: { data: Data; short?: boolean }) {
  return (
    <section className="box">
      <h2>Admin history</h2>
      {!short && <small>Latest 200 actions, independent of the usage period</small>}
      {data.audit.length === 0 ? (
        <p className="empty">No account changes recorded.</p>
      ) : (
        data.audit.slice(0, short ? 4 : 200).map((a) => (
          <div className="history" key={a.id}>
            {a.outcome || a.action === "cleanup_failed" ? (
              <Activity />
            ) : a.action === "recycle" ? (
              <Trash01 />
            ) : (
              <CheckCircle />
            )}
            <span>
              <b>
                {a.action.replaceAll("_", " ")}
                {a.outcome ? " · " + a.outcome : ""}
              </b>
              <small>
                {a.target_name || a.target_merchant_id?.slice(0, 8)} · {a.admin_email}
              </small>
            </span>
            <small>{date(a.created_at)}</small>
          </div>
        ))
      )}
    </section>
  );
}
export function Spend({
  data,
  send,
  profile = false,
}: {
  data: Data;
  send: (b: object) => Promise<void>;
  profile?: boolean;
}) {
  const [chosen, choose] = useState("");
  const [provider, setProvider] = useState<string>("gemini");
  const { start, end } = data.window;
  const [currency, setCurrency] = useState("USD");
  const [value, setValue] = useState("");
  const [open, setOpen] = useState(false);
  const names = [
    ...new Set([
      ...data.usage.map((x) => x.provider),
      ...data.bills.map((x) => x.provider),
      ...(!profile ? data.connections : []),
    ]),
  ];
  const estimated = data.usage.reduce((n, x) => n + x.cost, 0);
  const matches = names.map((name) => matchBill(data.bills, name, start, end)).filter((x) => !!x);
  const billed = matches.reduce((n, x) => n + Number(x.amount) * (x.currency === "USD" ? data.rate : 1), 0);
  const flat = data.usage.reduce((n, x) => n + x.flat, 0);
  const report = data.usage.filter((x) => !chosen || x.provider === chosen);
  return (
    <div className="stack">
      <div className="split">
        <section className="box">
          <h2>Estimated AI cost</h2>
          <div className="big">{money(estimated, data.rate)}</div>
          <small>
            {usd(estimated / 1e6)} · 1 USD ≈ {data.rate} TND
          </small>
          <Chart data={data} />
        </section>
        <section className="box">
          <h2>{profile ? "Usage summary" : "Provider charges"}</h2>
          {!profile && (
            <>
              <div className="big">{matches.length ? money(billed * 1e6, 1) : "Pending"}</div>
              <small>
                {matches.length} of {names.length} providers for the exact period · Invoices take priority
              </small>
            </>
          )}
          <Facts
            items={[
              ["Recorded calls", data.usage.reduce((n, x) => n + x.calls, 0)],
              ["Flat estimates", flat],
              ["Recorded tokens", data.usage.reduce((n, x) => n + x.tokens, 0).toLocaleString()],
              ...(!profile
                ? ([
                    [
                      "Demo usage",
                      money(
                        data.usage.reduce((n, x) => n + x.demo, 0),
                        data.rate,
                      ),
                    ],
                    [
                      "Unassigned",
                      money(
                        data.usage.reduce((n, x) => n + x.unassigned, 0),
                        data.rate,
                      ),
                    ],
                  ] as [string, string][])
                : []),
            ]}
          />
          {!profile && (
            <button className="primary wide" onClick={() => setOpen(!open)}>
              {open ? "Close billing" : "Record or sync charges"}
            </button>
          )}
        </section>
      </div>
      {open && !profile && (
        <section className="box">
          <h2>
            Wassalha billing · {start || "All time"} — {end}
          </h2>
          <p className="hint">
            Use a dedicated project or account for the selected period. An invoice replaces the report for those
            dates. Provider reports can change.
          </p>
          <form
            className="toolbar"
            onSubmit={async (e) => {
              e.preventDefault();
              await send({
                operation: "invoice",
                bill: { provider, amount: Number(value), currency, from_date: start, through_date: end },
              });
            }}
          >
            <select aria-label="Provider" value={provider} onChange={(e) => setProvider(e.target.value)}>
              {providers.map((p) => (
                <option key={p} value={p}>
                  {providerNames[p]}
                </option>
              ))}
            </select>
            <input
              aria-label="Invoice amount"
              required
              type="number"
              min="0"
              step=".000001"
              placeholder="Invoice amount"
              value={value}
              onChange={(e) => setValue(e.target.value)}
            />
            <select aria-label="Currency" value={currency} onChange={(e) => setCurrency(e.target.value)}>
              <option>USD</option>
              <option>TND</option>
            </select>
            <button disabled={!start || !data.ready}>Save invoice total</button>
            <button
              disabled={!data.ready || !start || !data.connections.includes(provider)}
              type="button"
              onClick={() => void send({ operation: "sync", provider, start, end })}
            >
              Sync report
            </button>
          </form>
          <small>
            {!start
              ? "Choose a specific date range first."
              : data.connections.includes(provider)
                ? "Sync up to 31 days at a time."
                : "No billing connection for this provider. Enter the invoice total manually."}
          </small>
          {data.bills.length > 0 && (
            <details>
              <summary>All recorded periods</summary>
              {data.bills.map((b) => (
                <p key={b.id}>
                  {providerNames[b.provider]} · {b.from_date} — {b.through_date} · {b.source} · {b.amount}{" "}
                  {b.currency} · {date(b.updated_at)}
                </p>
              ))}
            </details>
          )}
        </section>
      )}
      {!profile && (
        <section className="box">
          <h2>Spend by provider</h2>
          <p className="hint">
            Select a provider for model details. Difference is the charge minus the estimate. Incomplete periods
            stay separate.
          </p>
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  {["Provider", "Calls", "Estimated", "Reported / billed", "Difference", "Updated"].map((k) => (
                    <th key={k}>{k}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {names.map((n) => {
                  const group = data.usage.filter((x) => x.provider === n),
                    cost = group.reduce((v, x) => v + x.cost, 0),
                    bill = matchBill(data.bills, n, start, end),
                    diff = bill
                      ? Number(bill.amount) * (bill.currency === "USD" ? data.rate : 1) - (cost / 1e6) * data.rate
                      : 0;
                  return (
                    <tr className={chosen === n ? "picked" : ""} key={n}>
                      <td>
                        <button className="link" onClick={() => choose(chosen === n ? "" : n)}>
                          {providerNames[n] ?? n}
                        </button>
                        <small>{estimated ? ((cost / estimated) * 100).toFixed(1) : 0}% of estimate</small>
                      </td>
                      <td>{group.reduce((v, x) => v + x.calls, 0)}</td>
                      <td>
                        {group.length ? money(cost, data.rate) : "—"}
                        <small>{(group.length && usd(cost / 1e6)) || ""}</small>
                      </td>
                      <td>
                        {bill ? bill.amount + " " + bill.currency : "Pending"}
                        <small>{bill?.source}</small>
                      </td>
                      <td>{bill && group.length ? (diff > 0 ? "+" : "") + diff.toFixed(3) + " TND" : "—"}</td>
                      <td>{bill ? date(bill.updated_at) : "—"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}
      {chosen && !profile && (
        <section className="box">
          <h2>Contributing workspaces</h2>
          {data.contributors
            .filter((c) => c.provider === chosen)
            .map((c) => (
              <div className="history" key={c.id}>
                <a href={"/admin?profile=" + c.id}>{c.name}</a>
                <small>{c.calls} calls</small>
                <b>{money(c.cost, data.rate)}</b>
              </div>
            ))}
        </section>
      )}
      <section className="box">
        <h2>{chosen ? providerNames[chosen] : "All providers"} · Models and services</h2>
        <div className="scroll">
          <table>
            <thead>
              <tr>
                {["Provider / model", "Task", "Calls", "Failed", "Tokens", "Estimated cost"].map((k) => (
                  <th key={k}>{k}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {report.map((x) => (
                <tr key={x.provider + x.model + x.task}>
                  <td>
                    {providerNames[x.provider] ?? x.provider}
                    <small>{x.model}</small>
                  </td>
                  <td>{x.task.toUpperCase()}</td>
                  <td>{x.calls}</td>
                  <td>{x.errors}</td>
                  <td>{x.tokens.toLocaleString()}</td>
                  <td>
                    {money(x.cost, data.rate)}
                    <small>{usd(x.cost / 1e6)}</small>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="hint">
          Estimates use recorded usage or a flat rate when units are missing. Historical data can be incomplete.
        </p>
      </section>
    </div>
  );
}
export function Profile({
  data,
  back,
  manage,
  send,
}: {
  data: Data;
  back: () => void;
  manage: () => void;
  send: (b: object) => Promise<void>;
}) {
  const u = data.selected!,
    [tab, setTab] = useState("Overview");
  const business = (
    <Facts
      items={
        u.type === "shop"
          ? [
              ["Products", u.products],
              ["Orders", u.orders],
              ["Order value", money(u.gmv * 1000, 1)],
              ["Open orders", u.open],
              ["In transit", u.transit],
            ]
          : [
              ["Bookings created", u.bookings],
              ["Upcoming", u.upcoming],
              ["Calendar conflicts", u.conflicts],
              ...(u.type === "real_estate" ? ([["Property listings", u.listings]] as [string, number][]) : []),
            ]
      }
    />
  );
  return (
    <div className="stack">
      <div>
        <button className="link" onClick={back}>
          <ArrowLeft />
          Back to accounts
        </button>
      </div>
      <div className="row hero">
        <Identity u={u} />
        <Status u={u} />
        <Status u={u} ai />
        <button className="primary push" onClick={manage}>
          Manage account
        </button>
      </div>
      <div className="tabs">
        {["Overview", "AI usage", "Channels", "Business", "Diagnostics", "Admin history"].map((k) => (
          <button key={k} aria-pressed={tab === k} onClick={() => setTab(k)}>
            {k}
          </button>
        ))}
      </div>
      {tab === "Overview" && (
        <>
          {data.audit[0]?.action === "restore" && !data.audit[0]?.outcome && (
            <div className="note">
              <CheckCircle /> Account restored. The team can review missed work in their workspace.
            </div>
          )}
          <div className="split">
            <section className="box">
              <h2>Estimated AI cost</h2>
              <div className="big">{money(u.cost, data.rate)}</div>
              <Chart data={data} />
            </section>
            <section className="box">
              <h2>Account details</h2>
              <Facts
                items={[
                  ["Business", types[u.type]],
                  ["Joined", date(u.joined)],
                  ["Last login", date(u.login)],
                  ["Messages", u.messages],
                  ["Missed conversations", u.missed],
                  ["Errors", u.errors + u.failed],
                ]}
              />
            </section>
          </div>
          <History data={data} short />
        </>
      )}
      {tab === "AI usage" && <Spend data={data} send={send} profile />}
      {tab === "Business" && (
        <section className="box">
          <h2>{types[u.type]} activity</h2>
          {business}
          {u.type === "shop" && (
            <small>
              Order value excludes cancellations. Collected revenue is unavailable without payment records.
            </small>
          )}
        </section>
      )}
      {tab === "Channels" && (
        <section className="box">
          <h2>Connections</h2>
          <Facts
            items={["WhatsApp", "Instagram", "Messenger", "Shopify"].map((c) => [
              c,
              u.channels.includes(c.toLowerCase()) ? "Linked" : "Not linked",
            ])}
          />
          <small>
            Linked channels have saved configuration. Send issues and delivery failures in this period · {u.failed}
          </small>
        </section>
      )}
      {tab === "Diagnostics" && (
        <section className="box">
          <h2>Recent requests and delivery failures</h2>
          <p className="hint">Model latency measures the API request. Customer wait time is unavailable.</p>
          {!data.diagnostics.length && <p>No events in this period.</p>}
          {data.diagnostics.map((d, i) => (
            <div className="history" key={i}>
              {d.ok ? <ShieldTick /> : <Activity />}
              <span>
                {providerNames[d.provider] ?? d.provider} · {d.step.toUpperCase()} ·{" "}
                {d.ok ? "Succeeded" : "Failed"}
                <small>{date(d.when)}</small>
              </span>
              <b>{d.latency === null ? "—" : d.latency + " ms"}</b>
            </div>
          ))}
        </section>
      )}
      {tab === "Admin history" && <History data={data} />}
    </div>
  );
}
