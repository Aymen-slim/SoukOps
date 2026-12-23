"use client";

import Link from "next/link";
import { useState } from "react";
import { usePoll } from "@/app/dashboard/use-poll";
import { PageHeader } from "@/components/workspace/page-header";
import { dinarsToMillimes, formatMillimesForChat } from "@/lib/domain/pricing";
import type { Property, PropertyLead } from "@/lib/pro/property";

interface Desk {
  listings: Property[];
  visits: { id:string; channel:string; lead:PropertyLead }[];
  hosts:string[];
}
const field = "mt-1 block w-full rounded-lg border border-secondary bg-primary px-3 py-2 text-sm text-primary";
const primary = "rounded-lg bg-zinc-800 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50";
const panel = "rounded-xl border border-secondary bg-primary p-5";

export default function PropertiesPage() {
  const { data, error, reload } = usePoll<Desk>("/api/pro/properties", 30000);
  const [editing,setEditing] = useState<Property|null>(null);
  const [busy,setBusy] = useState(false);
  const [notice,setNotice] = useState("");
  const [revision,setRevision] = useState(0);
  async function submit(body:Record<string,unknown>) {
    setBusy(true);
    setNotice("");
    try {
      const response=await fetch("/api/pro/properties",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
      const result=await response.json();
      setNotice(result.message || result.error);
      if(response.ok) {
        if(body.action==="save"){ setEditing(null); setRevision(n=>n+1); }
        await reload();
      }
    } catch {setNotice("Connection interrupted. Refresh before retrying.");}
    finally{setBusy(false);}
  }
  return <div className="space-y-5">
    <PageHeader title="Properties & viewings" description="Manage rentals and sales. Review each request before booking a 30-minute visit in Tunis time."/>
    <div className="flex flex-wrap gap-5 text-sm font-medium text-zinc-800">
      <Link href="/demo?track=pro&preset=real_estate">Try the example agency ↗</Link>
      <Link href="/pro/calendar">Calendar & Google sync →</Link>
      <Link href="/pro/inbox">Inbox →</Link>
    </div>
    {notice && <p role="status" className="rounded-xl bg-zinc-100 p-4 text-sm text-zinc-950">{notice}</p>}
    {error && <p role="alert">{String(error)}</p>}
    {!data ? !error && <p>Loading listings…</p> : <>
      <section className={panel}><h2 className="mb-3 font-semibold">Awaiting approval · {data.visits.length}</h2>
        {!data.visits.length && <p className="text-sm text-tertiary">Confirmed requests from your live inbox will appear here.</p>}
        {data.visits.map(({id,channel,lead})=><div key={id} className="flex flex-wrap items-center justify-between gap-3 border-t border-secondary py-3 text-sm">
          <div><b>{lead.ref} · {lead.name}</b><p>{lead.phone} · {channel}</p></div>
          <time>{lead.start && new Date(lead.start).toLocaleString("en-GB",{dateStyle:"medium",timeStyle:"short",timeZone:"Africa/Tunis"})}</time>
          <div className="flex gap-3"><button disabled={busy} className={primary} onClick={()=>submit({action:"review",id,lead,approve:true})}>Book viewing</button>
          <button disabled={busy} onClick={()=>submit({action:"review",id,lead,approve:false})}>Decline</button></div>
        </div>)}
        <p className="mt-3 text-xs text-tertiary">Check Google sync before approving. AI pauses on request. Reply personally in the inbox to confirm or suggest another time.</p>
      </section>
      <div className="grid items-start gap-5 xl:grid-cols-2">
        <section className={panel}><h2 className="mb-3 font-semibold">Listings · {data.listings.length}</h2>
          {!data.listings.length && <p className="text-sm text-tertiary">Add your first listing. Include its reference in your social posts so clients can ask about it directly.</p>}
          {data.listings.map(p=><button key={p.reference} onClick={()=>setEditing(p)} className="block w-full border-t border-secondary py-4 text-left text-sm">
            <span className="float-right font-medium text-zinc-800">Edit</span>
            <b>{p.reference} · {p.area} · S+{p.rooms}</b><br/>{p.sqm} m² · {formatMillimesForChat(p.price_millimes)} {p.offer==="rent"?"/ month":"for sale"} · {p.status}
            <span className="mt-1 block text-tertiary">{p.details}</span>
          </button>)}
        </section>
        <form key={(editing?.reference??"new")+revision} className={panel+" space-y-4 text-sm"} onSubmit={event=>{
          event.preventDefault();
          const f = new FormData(event.currentTarget);
          void submit({action:"save",editing:!!editing,listing:{
            reference:f.get("reference"),area:f.get("area"),offer:f.get("offer"),status:f.get("status"),
            rooms:Number(f.get("rooms")),sqm:Number(f.get("sqm")),price_millimes:dinarsToMillimes(Number(f.get("price"))),
            details:f.get("details"),payment_url:f.get("payment")||null,
          }});
        }}>
          <h2 className="text-base font-semibold">{editing?"Edit listing":"New listing"}</h2>
          <div className="grid grid-cols-2 gap-3">
            <label>Reference<input name="reference" className={field} required readOnly={!!editing} placeholder="MR-21" pattern="[a-zA-Z]{2,6}-[0-9]{2,6}" defaultValue={editing?.reference}/></label>
            <label>Neighborhood<input name="area" className={field} required minLength={2} maxLength={70} placeholder="La Marsa" defaultValue={editing?.area}/></label>
            <label>Offer<select className={field} name="offer" defaultValue={editing?.offer}><option value="rent">Monthly rental</option><option value="sale">Sale</option></select></label>
            <label>Price in DT<input type="number" required min="1" max="99999999" step="0.001" name="price" className={field} defaultValue={editing && editing.price_millimes/1000 || ""}/></label>
            <label>Bedrooms (S+)<input type="number" name="rooms" className={field} required min={0} max={15} defaultValue={editing?.rooms}/></label>
            <label>Area in m²<input type="number" name="sqm" className={field} required min={1} max={10000} defaultValue={editing?.sqm}/></label>
          </div>
          <label className="block">Availability<select className={field} name="status" defaultValue={editing?.status}>{["available","reserved","rented","sold"].map(s=><option key={s}>{s}</option>)}</select></label>
          <label className="block">Public features<textarea className={field} name="details" maxLength={240} placeholder="Terrace, parking, furnished…" defaultValue={editing?.details}/></label>
          <label className="block">Payment link (optional)<input type="url" className={field} name="payment" disabled={!data.hosts.length && !editing?.payment_url} defaultValue={editing?.payment_url??""}/></label>
          <p className="text-xs text-tertiary">{data.hosts.length?"Shared only on explicit request. Approved hosts include "+data.hosts.join(", "):"Disabled until approved checkout hosts are configured on the server."}</p>
          <button className={primary} disabled={busy}>{editing?"Save changes":"Add listing"}</button>
          {editing && <button type="button" className="ml-4" onClick={()=>setEditing(null)}>Cancel</button>}
        </form>
      </div>
    </>}
  </div>;
}
