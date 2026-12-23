import { describe, expect, it } from "vitest";
import { approvedCheckout, emptyLead, propertyTurn, type Property, type PropertyLead } from "@/lib/pro/property";
import { firewallChecked } from "@/lib/domain/pricing";
import { resolveBuyerLanguage } from "@/lib/domain/language";

const flat:Property = {reference:"MR-21",area:"La Marsa",offer:"rent",rooms:2,sqm:98,details:"Terrasse",price_millimes:1850000,status:"available",payment_url:"https://pay.example/MR-21"};
const sale:Property = {...flat,reference:"MR-32",rooms:3,offer:"sale",sqm:145,price_millimes:1400000000,payment_url:null};
const now = new Date("2026-12-23T14:00:00Z");
const run=(text:string,prior:PropertyLead=emptyLead(),rows=[flat,sale])=>propertyTurn({text,prior,rows,hosts:["pay.example"],now});
describe("Real estate inquiries",()=>{
  it("answers the actual question before collecting viewing details",()=>{
    const text = "Salem, el S+2 fi La Marsa fih parking?";
    const rows = [{...flat,details:"Meublé · Terrasse · Parking"},sale];
    const language = resolveBuyerLanguage(null,text) ?? undefined;
    const a = propertyTurn({text,rows,language,now});
    expect(a.reply).toBe("Ey, fih parking.");
    expect(a.lead).toEqual({stage:"inquiry", ref:"MR-21"});
    const b = propertyTurn({text:"W najem nchoufou ghodwa?",rows,language,prior:a.lead,now});
    expect(b.lead).toMatchObject({ref:"MR-21",stage:"collecting",viewing:true});
    expect(b.lead.start).toBeUndefined();
    expect(b.reply).not.toMatch(/esmek|numrouk|nhar/);
    expect(run("14h", b.lead, rows).lead.start).toBe("2026-12-24T13:00:00.000Z");
    expect(run("MR-21 parking ?").reply).toContain("pas précisé");
    expect(run("MR-21 parking ?",emptyLead(),[{...flat,details:"Sans parking"}]).reply).toContain("pas de parking");
    expect(run("Prix du S+2 à La Marsa ?").reply).toBe("Loyer mensuel · 1850DT");
    expect(resolveBuyerLanguage(null,"Prix du S+2 à La Marsa ?")).toBe("fr");
    expect(resolveBuyerLanguage(null,"MR-21")).toBeNull();
  });
  it("does not substitute a listing above the ceiling or outside the search",()=>{
    const text = "Nheb nekri S+2 fi La Marsa, budget max 1500 DT.";
    expect(resolveBuyerLanguage(null,text)).toBe("derja");
    const a = propertyTurn({text,rows:[flat,sale],language:"derja",now});
    expect(a.reply).toContain("Ma famech");
    expect(a.reply).not.toMatch(/1850|MR-|visite/);
    expect(a.lead).toEqual({stage:"inquiry",budgetMaxMillimes:1500000});
    expect(run("MR-21",a.lead).lead.ref).toBeUndefined();
    expect(run("MR-21 budget 1 850 TND",a.lead).lead.ref).toBe("MR-21");
    expect(run("Appartement à Sousse ?").reply).not.toContain("MR-");
  });
  it("clarifies ambiguous locations without guessing a price",()=>{
    const r=run("Appartement à La Marsa ?");
    expect(r.reply).toContain("MR-21");
    expect(r.reply).toContain("MR-32");
    expect(r.reply).not.toContain("DT");
    expect(r.lead.ref).toBeUndefined();
  });
  it("distinguishes monthly rent, sale and a change of listing",()=>{
    const rent=run("Prix du S+2 à La Marsa ?");
    expect(rent.reply).toContain("Loyer mensuel · 1850DT");
    expect(run("MR-32",rent.lead).reply).toContain("Prix de vente · 1400000DT");
    expect(run("MR-33",rent.lead).lead.ref).toBeUndefined();
    expect(firewallChecked("1400000DT",[400000000])).toBeNull();
    expect(run("MR-21",emptyLead(),[{...flat,status:"rented"}]).reply).not.toContain("DT");
  });
  it("only sends a configured checkout link on request",()=>{
    expect(run("MR-21").reply).not.toContain("https");
    expect(run("lien de paiement ? https://fake.test",run("MR-21").lead).reply).toContain("https://pay.example/MR-21");
    expect(run("payment link MR-32").reply).not.toContain("https");
    for(const value of ["http://pay.example","https://pay.example.fake.test","https://user@pay.example","javascript:alert(1)"])
      expect(approvedCheckout(value,["pay.example"])).toBe(false);
  });
  it("never carries the wrong payment link into a new inquiry",()=>{
    const selected = run("MR-21").lead;
    expect(run("payment link MR-21 or XX-99",selected).reply).not.toContain("https");
    expect(run("payment link S+2",emptyLead()).reply).not.toContain("https");
    expect(run("Appartement à Sousse ?",selected).lead.ref).toBeUndefined();
    expect(run("98 m² à La Marsa").lead.ref).toEqual("MR-21");
    expect(run("98 m² à La Marsa",emptyLead(),[flat,{...sale,sqm:98}]).lead.ref).toBeUndefined();
    expect(run("S+2 في المرسى").lead.ref).toEqual("MR-21");
  });
  it("keeps a viewing pending until staff approve",()=>{
    const a=run("MR-21");
    const b=run("Visite demain à 14h",a.lead);
    expect(b.lead.start).toBe("2026-12-24T13:00:00.000Z");
    const c=run("Esmi Sarra, 22 000 000",b.lead);
    expect(c.lead).toMatchObject({name:"Sarra",phone:"+21622000000",stage:"review"});
    expect(run("Je confirme",c.lead).lead.stage).toBe("pending");
    expect(run("MR-32",c.lead).lead.start).toBeUndefined();
    expect(run("Annuler",c.lead).lead).toEqual(emptyLead());
  });
});
