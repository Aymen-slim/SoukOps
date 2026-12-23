"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { ArrowRight, Calendar, RefreshCw01 } from "@untitledui/icons";
import { dinarsToMillimes, formatMillimesForChat } from "@/lib/domain/pricing";
import { emptyLead, propertyTurn, type Property } from "@/lib/pro/property";
import { detectTextScript, resolveBuyerLanguage, type BuyerLanguage } from "@/lib/domain/language";

const listings: Property[] = [
  {reference:"MR-21",area:"La Marsa",offer:"rent",rooms:2,sqm:98,details:"Meublé · Terrasse · Parking",price_millimes:dinarsToMillimes(1850),status:"available",payment_url:"https://checkout.example.invalid/MR-21"},
  {reference:"MR-32",area:"La Marsa",offer:"sale",rooms:3,sqm:145,details:"Vue mer · Deux places de parking",price_millimes:dinarsToMillimes(465000),status:"available",payment_url:null},
  {reference:"AC-12",area:"Aïn Zaghouan",offer:"rent",rooms:1,sqm:65,details:"Ascenseur · Cuisine équipée",price_millimes:dinarsToMillimes(1200),status:"available",payment_url:null},
];

export default function PropertyDemo() {
  const [lead, setLead] = useState(emptyLead);
  const [language, setLanguage] = useState<BuyerLanguage | null>(null);
  const [messages, setMessages] = useState<string[]>([]);
  const [draft,setDraft] = useState("");
  const chat = useRef<HTMLDivElement>(null);
  const property = listings.find(p=>p.reference===lead.ref);
  const complete = lead.stage==="booked";
  const pending = lead.stage==="pending";
  const prompts = !property ? ["S+2 fi La Marsa fih parking ?", "Nheb nekri S+2 fi La Marsa, budget max 1500 DT.", "MR-32 à vendre ?"] :
    lead.stage==="review" ? ["Je confirme", "Annuler"] :
    lead.requestedDay ? ["14h", "16h30", "Annuler"] :
    lead.start ? ["Esmi Sarra, 22 000 000", "Annuler"] :
    ["Visite demain à 14h", "Esmi Sarra, 22 000 000", "Lien de paiement ?"];
  function send(text:string){
    if (!text.trim() || pending || complete) return;
    const next = detectTextScript(text) === "arabic" ? "ar" : resolveBuyerLanguage(language, text) ?? language ?? "fr";
    setLanguage(next);
    const result = propertyTurn({text,prior:lead,language:next,rows:listings,hosts:["checkout.example.invalid"]});
    setLead(result.lead);
    setMessages(old=>[...old,text,result.reply.replace(/https:\/\/checkout\.example\.invalid\/\S+/,"[Simulated checkout · No payment]")]);
    setDraft("");
    requestAnimationFrame(()=>chat.current?.scrollTo({top:chat.current.scrollHeight}));
  }
  function reset(){ setLead(emptyLead()); setLanguage(null); setDraft(""); setMessages([]); }
  const when = lead.start && new Date(lead.start).toLocaleString("en-GB",{timeZone:"Africa/Tunis",dateStyle:"medium",timeStyle:"short"});
  return <section className="mx-auto max-w-6xl px-4 py-8 sm:px-8" data-track="pro">
    <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
      <div><p className="text-sm font-semibold text-indigo-700">Real estate · Interactive demo</p>
        <h1 className="my-2 text-3xl font-semibold tracking-tight">From listing to viewing</h1>
        <p className="text-sm text-tertiary">Try a rental or sale. Use fictional details. No messages, payments or bookings leave this page.</p></div>
      <button onClick={reset} className="flex items-center gap-2 rounded-lg border border-secondary px-4 py-2 text-sm"><RefreshCw01 className="size-4"/>Reset</button>
    </div>
    <div className="grid gap-5 lg:grid-cols-[1.4fr_1fr]">
      <div className="flex flex-col overflow-hidden rounded-2xl border border-secondary bg-white">
        <div className="bg-indigo-950 px-5 py-4 font-semibold text-white">Medina Immobilier <span className="ml-2 text-xs font-normal text-indigo-200">Client chat</span></div>
        <div ref={chat} aria-live="polite" className="flex h-72 flex-col gap-3 overflow-auto bg-stone-50 p-5">
          {["Bonjour ! Quel appartement vous intéresse ?",...messages].map((m,i)=><p key={i} className={"max-w-[90%] rounded-2xl px-4 py-3 text-sm whitespace-pre-wrap "+(i%2?"self-end bg-indigo-700 text-white":"self-start border border-secondary bg-white")}>{m}</p>)}
        </div>
        {pending || complete ? <p className="p-5 text-sm font-medium text-indigo-800">{complete?"Viewing added to the demo calendar.":"Switch to the agency panel to approve this visit."}</p> :
        <><div className="flex flex-wrap gap-2 p-4">{prompts.map(s=><button key={s} onClick={()=>send(s)} className="rounded-full bg-indigo-50 px-3 py-2 text-xs font-medium text-indigo-800 hover:bg-indigo-100">{s}</button>)}</div>
        <form className="mt-auto flex gap-2 px-4 pb-4" onSubmit={e=>{e.preventDefault(); send(draft)}}>
          <input aria-label="Client message" maxLength={500} className="min-w-0 flex-1 rounded-xl border border-secondary p-3 text-sm" placeholder="Ask about an apartment…" value={draft} onChange={e=>setDraft(e.target.value)}/>
          <button aria-label="Send" className="rounded-xl bg-indigo-700 px-4 text-white"><ArrowRight className="size-5"/></button>
        </form></>}
      </div>
      <aside className="rounded-2xl border border-secondary bg-white p-5">
        <h2 className="mb-3 text-lg font-semibold">Agency desk</h2>
        <div className="space-y-2">{listings.map(p=><button key={p.reference} disabled={pending||complete} onClick={()=>send("Prix "+p.reference+" ?")} className={"flex w-full flex-wrap justify-between gap-2 rounded-xl border p-3 text-left text-sm "+(property===p?"border-indigo-500 bg-indigo-50":"border-secondary hover:bg-stone-50")}>
          <span><b>{p.area} · S+{p.rooms}</b><br/>{p.reference} · {p.sqm} m²</span>
          <span className="text-right">{p.offer==="rent"?"Monthly rent":"For sale"}<br/><b>{formatMillimesForChat(p.price_millimes)}</b></span>
        </button>)}</div>
        <div className="mt-5 space-y-2 text-sm">
          <h3 className="flex items-center gap-2 font-semibold"><Calendar className="size-4"/> {complete?"Viewing booked":pending?"Awaiting agent approval":"Viewing request"}</h3>
          <p>{lead.name || "Name pending"} · {lead.phone || "Phone pending"}</p>
          <p>{when ? when+" · Tunis" : "Waiting for a date and time"}</p>
          {pending && <button onClick={()=>setLead({...lead,stage:"booked"})} className="rounded-lg bg-indigo-700 px-4 py-2 text-white">Approve demo viewing</button>}
        </div>
      </aside>
    </div>
    <div className="mt-6 flex flex-wrap justify-between gap-4 text-sm font-medium text-indigo-700">
      <Link href="/demo?track=pro&preset=doctor">Try another profession</Link>
      <Link href="/signup?mode=pro&preset=real_estate">Create a real estate workspace →</Link>
    </div>
  </section>;
}
