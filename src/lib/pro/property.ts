import { z } from "zod";
import { extractCustomerName, extractNameWithPhone, extractPhone } from "@/lib/domain/derja";
import { dinarsToMillimes, firewallChecked, formatMillimesForChat } from "@/lib/domain/pricing";
import type { BuyerLanguage } from "@/lib/domain/language";
import { formatTunisDateTime, parseRequestedDateToSlot } from "@/lib/calendar/date-parser";

const reference = z.string().trim().toUpperCase().regex(/^[A-Z]{2,6}-\d{2,6}$/);
const safeText = (max: number) => z.string().trim().max(max)
  .refine(s => !/(?:https?:|www\.|@|\b\d+\s*(?:dt|tnd|dinar|alf)\b)/i.test(s));
export const propertySchema = z.object({
  reference,
  offer: z.enum(["rent", "sale"]),
  area: safeText(70).refine(s => s.length >= 2),
  rooms: z.number().int().min(0).max(15),
  sqm: z.number().int().positive().max(10000),
  details: safeText(240),
  price_millimes: z.number().int().positive().max(99_999_999_000),
  status: z.enum(["available", "reserved", "rented", "sold"]),
  payment_url: z.string().url().max(500).nullable(),
});
export type Property = z.infer<typeof propertySchema>;
export function approvedCheckout(url: string, hosts: string[]) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && !u.port && !u.username && !u.password &&
      !/[\s\\]/.test(url) && hosts.includes(u.hostname);
  } catch { return false; }
}

export const leadSchema = z.object({
  ref: reference.optional(),
  budgetMaxMillimes: z.number().int().positive().optional(),
  name: z.string().trim().min(2).max(80).regex(/^[\p{L}\p{M}'’ -]+$/u).optional(),
  phone: z.string().regex(/^\+216[24579]\d{7}$/).optional(),
  viewing: z.boolean().optional(),
  requestedDay: z.string().date().optional(),
  start: z.string().datetime().optional(),
  stage: z.enum(["inquiry", "collecting", "review", "pending", "booked", "declined"]).default("inquiry"),
});
export type PropertyLead = z.infer<typeof leadSchema>;
export const emptyLead = (): PropertyLead => ({ stage: "inquiry" });
const norm = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()
  .replace(/[^\p{L}\d+]+/gu, " ").trim();

// Only treat an explicit budget as a ceiling. A listing price, phone or S+2 is not one.
function budgetCeiling(text: string) {
  const amount = text.match(/(?:\b(?:budget(?:\s+max(?:imum)?)?|max(?:imum)?|up to|jusqu['’]à)|ميزانيتي|أقصى)\s*[:=]?\s*(\d{1,3}(?:[ \u00a0]\d{3})+|\d{2,8})\s*(?:dt\b|tnd\b|dinars?\b|دينار|د\.ت)/i)
    ?? text.match(/\b(\d{1,3}(?:[ \u00a0]\d{3})+|\d{2,8})\s*(?:dt|tnd|dinars?)\s+max(?:imum)?\b/i);
  return amount ? dinarsToMillimes(Number(amount[1].replace(/\s/g, ""))) || undefined : undefined;
}

function parkingInfo(details: string) {
  const features = details.split(/[·,;\n]/).map(norm);
  if (features.some(f => /^(?:sans parking|pas de parking|no parking|بدون موقف)$/.test(f))) return false;
  if (features.some(f => /^(?:(?:une |deux |[1-9] )?places? de )?parking(?: prive| inclus)?$|^موقف سيارات$/.test(f))) return true;
  return null;
}

export function matchProperty(text: string, rows: Property[], prior?: string) {
  const refs = [...text.toUpperCase().matchAll(/\b([A-Z]{2,6})\s*-\s*(\d{2,6})\b/g)].map(m => m[1]+"-"+m[2]);
  if (new Set(refs).size > 1) return [];
  if (refs.length) return rows.filter(p => refs.includes(p.reference));
  const query = " " + norm(text).replace(/المرسى|المرسا/g,"marsa").replace(/عين زغوان/g,"ain zaghouan") + " ";
  const rooms = query.match(/\bs\s*\+?\s*(\d{1,2})\b/);
  const rent = /\b(?:louer|location|loyer|rent|rental|kre|kree|kra|nekri)\b|كراء|نكري/.test(query);
  const sale = /\b(?:acheter|achat|vente|vendre|buy|sale|nechri)\b|للبيع|نشري/.test(query);
  const size = query.match(/\b(\d{2,5})\s*(?:m²|m2|m|metres|sqm)\b/);
  const areas = rows.filter(p => {
    const area = norm(p.area).replace(/^(?:la|le|les|el) /, "");
    return query.includes(" "+area+" ");
  });
  if (!areas.length && /\b(?:in|fi)\s+(?!(?:the|person)\b)[a-z]{3,}/.test(query)) return [];
  if (!areas.length && /\b(?:appartement|apartment|studio|s\s*\+?\d+)\s+a\s+(?!(?:vendre|louer|acheter)\b)[a-z]{3,}/.test(query)) return [];
  if (areas.length || rooms || size || rent || sale) {
    return (areas.length ? areas : rows).filter(p => (!rooms || p.rooms === Number(rooms[1])) && (!size || p.sqm === Number(size[1])) &&
      (rent === sale || p.offer === (rent ? "rent" : "sale")));
  }
  return rows.filter(p => p.reference === prior);
}

export function propertyTurn(input: {
  text: string; rows: Property[]; prior?: PropertyLead; language?: BuyerLanguage;
  hosts?: string[]; now?: Date; suggested?: string; nameHint?: string | null;
}) {
  const {text, rows, prior = emptyLead(), language = "fr", now = new Date()} = input;
  const q = norm(text);
  const say = (fr: string, en: string, derja: string, ar: string) => ({fr,en,derja,ar})[language];
  const ask = say("Quelle est la référence de l’annonce ?", "Which listing reference do you mean?", "Chnowa référence mta3 l'annonce ?", "شنوّة مرجع الإعلان؟");
  const fallback = say("Un agent doit vérifier les détails.", "An agent needs to check the details.", "L'agent ythabetlek.", "الوكيل باش يتثبّت.");
  function finish(lead: PropertyLead, reply: string, allowed: number[] = []) {
    return {lead: leadSchema.parse(lead), reply: firewallChecked(reply, allowed) ?? fallback};
  }
  if (prior.stage === "pending" || prior.stage === "booked") {
    return finish(prior, say("Votre agent suit cette visite. Contactez-le pour tout changement.", "Your agent is handling this visit. Contact them for changes.", "L'agent yetabba3 el visite. Kalmou ken t7eb tbaddel.", "الوكيل يتابع في الزيارة. كلّمو للتغيير."));
  }
  if (/^(?:cancel|annuler|non|no|stop|لا|الغاء)$/.test(q)) return finish(emptyLead(), say("Demande annulée.", "Request cancelled.", "Talab tfasa5.", "تم إلغاء الطلب."));
  if (!rows.length) return finish(emptyLead(),fallback);
  const budgetMaxMillimes = budgetCeiling(text) ?? prior.budgetMaxMillimes;
  const search = budgetMaxMillimes ? {...emptyLead(), budgetMaxMillimes} : emptyLead();
  const candidates = matchProperty(text, rows, prior.ref);
  const matches = candidates.filter(p => !budgetMaxMillimes || p.price_millimes <= budgetMaxMillimes);
  const label = (p: Property) => p.reference+" · "+p.area+" · S+"+p.rooms+" · "+p.sqm+" m²";
  if (!matches.length && candidates.length) {
    return finish(search, say("Aucun bien ne correspond à ce budget. Un autre quartier vous irait ?",
      "Nothing matches within that budget. Would another area work?",
      "Ma famech bel budget hedha. T7eb nchouflek fi 7ouma o5ra ?",
      "ما فمّاش بالميزانية هاذي. تحب نشوفلك في حومة أخرى؟"));
  }
  if (matches.length !== 1) {
    const options = matches.filter(p => p.status === "available");
    options.sort((a,b) => Number(b.reference === input.suggested) - Number(a.reference === input.suggested));
    return finish(search, [ask,...options.slice(0,4).map(label)].join("\n"));
  }
  const p = matches[0]!;
  if (p.status !== "available") return finish(search, p.reference+" · "+say("Ce bien est indisponible.", "This property is unavailable.", "El appartement hedha mouch disponible.", "الشقة هاذي موش متوفرة."));
  const lead = prior.ref === p.reference && prior.stage !== "declined" ? {...prior} : {...search,ref:p.reference};
  if (budgetMaxMillimes) lead.budgetMaxMillimes = budgetMaxMillimes;
  const offer = p.offer === "rent" ? say("Loyer mensuel","Monthly rent","Kre fel chhar","الكراء الشهري") : say("Prix de vente","Sale price","Soum el bi3","سعر البيع");
  const summary = [label(p), offer+" · "+formatMillimesForChat(p.price_millimes),p.details].filter(Boolean).join("\n");
  if (/\b(?:payment link|checkout link|lien (?:de )?paiement|lien (?:de )?payement|lien bech nkhalles)\b|رابط الدفع/.test(q)) {
    // A broad search alone cannot authorize sending a payment link.
    if (prior.ref !== p.reference && !text.toUpperCase().includes(p.reference)) return finish(search, ask+"\n"+label(p));
    const link = p.payment_url && approvedCheckout(p.payment_url, input.hosts ?? []) ? p.payment_url : null;
    return finish(lead, link ? p.reference+" · "+say("Lien de paiement","Payment link","Lien de paiement","رابط الدفع")+"\n"+link : fallback);
  }
  if (lead.stage === "review" && lead.start && Date.parse(lead.start)>now.getTime() &&
    /^(?:confirm|confirmer|je confirme|oui|yes|akked|ok|نعم|نأكد)$/.test(q)) {
    return finish({...lead,stage:"pending"},say("Demande reçue. La visite attend l’accord de l’agent.", "Request received. Your viewing awaits agent approval.", "Talab wesel, nestanew confirmation mta3 l'agent.", "وصل طلبك، نستناو موافقة الوكيل."));
  }
  const wantsVisit = /\b(?:visite|visiter|visit|viewing|rdv|rendez vous|nzour|nchouf(?:ou|ha)?|book)\b|زيارة|نعاين|نشوفها/.test(q);
  if (!wantsVisit) {
    const facts: string[] = [];
    if (/\b(?:parking|stationnement)\b|باركينغ|باركينق|موقف/.test(q)) {
      const parking = parkingInfo(p.details);
      facts.push(parking === null
        ? say("Le parking n’est pas précisé dans l’annonce.", "The listing doesn’t specify parking.", "El parking mouch madhkour fel annonce.", "الباركينغ موش مذكور في الإعلان.")
        : parking
          ? say("Oui, il y a un parking.", "Yes, there’s parking.", "Ey, fih parking.", "إي، فيها باركينغ.")
          : say("Non, il n’y a pas de parking.", "There’s no parking.", "Lé, ma fihch parking.", "لا، ما فيهاش باركينغ."));
    }
    if (/\b(?:prix|price|loyer|combien|b9add?ech|soum\w*)\b|قداش|سعر/.test(q)) {
      facts.push(offer+" · "+formatMillimesForChat(p.price_millimes));
    }
    if (facts.length) return finish(lead, facts.join("\n"), [p.price_millimes]);
    if (!lead.viewing) return finish(lead,summary,[p.price_millimes]);
  }
  lead.viewing = true;
  const dateText = text.replace(/الساعة\s*(\d{1,2})(?![\d:])/g," $1h");
  const parseDate = (value: string) => parseRequestedDateToSlot(value, {referenceDate:now,durationMinutes:30});
  const slot = parseDate(dateText) ?? (lead.requestedDay && /\d{1,2}\s*(?:h|:|pm|am)/i.test(dateText)
    ? parseDate(lead.requestedDay+" "+dateText) : null);
  const phone = extractPhone(text);
  const hint = input.nameHint && text.includes(input.nameHint) ? input.nameHint : null;
  const name = extractCustomerName(text) || extractNameWithPhone(text) || hint;
  if (name && leadSchema.shape.name.safeParse(name).success) lead.name = name.trim();
  if (phone && leadSchema.shape.phone.safeParse(phone).success) lead.phone = phone;
  if (lead.start && Date.parse(lead.start) <= now.getTime()) delete lead.start;
  if (slot) {
    delete lead.start;
    delete lead.requestedDay;
    const day = formatTunisDateTime(slot.startAt).date;
    if (day >= formatTunisDateTime(now.toISOString()).date && Date.parse(slot.startAt)-now.getTime()<90*86400000) {
      if (slot.confidence === "high" && Date.parse(slot.startAt)>now.getTime()) lead.start=slot.startAt;
      else if (/\b(?:ghodwa|demain|tomorrow|lyoum|today)\b|غدوة|غدا|اليوم/.test(q)) lead.requestedDay=day;
    }
  }
  if (!lead.start) {
    const question = lead.requestedDay
      ? say("À quelle heure pour la visite ?", "What time would suit you for the viewing?", "Fi 9addech t7eb ta3mel el visite ?", "في قدّاش تحب تعاينها؟")
      : say("Quel jour et à quelle heure pour la visite ?", "What day and time would suit you for the viewing?", "Ané nhar w fi 9addech t7eb ta3mel el visite ?", "أنهي نهار وفي قدّاش تحب تعاينها؟");
    return finish({...lead,stage:"collecting"}, question);
  }
  const missing = [
    !lead.name && say("nom","name","esmek","الاسم"),
    !lead.phone && say("téléphone","phone","numrouk","التليفون"),
  ].filter(Boolean);
  if (missing.length) return finish({...lead,stage:"collecting"},
    say("Je peux avoir votre","Can I have your","Tnajem tab3athli","تنجم تبعثلي")+" "+missing.join(say(" et votre "," and "," w "," و"))+" ?");
  const when = new Date(lead.start).toLocaleString("fr-FR",{timeZone:"Africa/Tunis",dateStyle:"medium",timeStyle:"short"});
  return finish({...lead,stage:"review"}, p.reference+" · "+when+" (Tunis)\n"+say("Confirmer la demande de visite ?", "Confirm this viewing request?", "T2akked talab el visite ?", "تأكّد طلب الزيارة؟"));
}
