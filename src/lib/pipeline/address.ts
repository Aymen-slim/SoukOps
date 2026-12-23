import { createHash, randomBytes } from "node:crypto";
import { channelAdapter } from "@/lib/channels";
import { getServerEnv } from "@/lib/env";
import {
  geocodeTunisiaAddress,
  reverseGeocodeTunisiaPoint,
} from "@/lib/domain/google-geocoding";
import { buyerLanguageOf, buyerScriptOf } from "@/lib/domain/language";
import {
  dedupeLandmarkCandidates,
  haversineKm,
  isAmbiguousPair,
  MAX_TRIANGULATION_KM,
  nominatimSearch,
  resolveLandmark,
  resolveLandmarkPair,
  searchGooglePlaces,
  searchLandmarkSnapshot,
  searchNominatimCandidates,
  triangulate,
  type CandidatePrecision,
  type LandmarkCandidate,
} from "@/lib/domain/landmarks";
import { governoratePoint, localityPoint, lookupLocality } from "@/lib/geo/tunisia";
import { createAdminClient } from "@/lib/supabase/admin";
import { logEvent } from "./events";
import {
  detectManualPinRequest,
  interpretLocationDescription,
  isLikelyStreetAddressQuery,
  type LocationInterpretation,
} from "./location-ai";

type SupabaseClient = ReturnType<typeof createAdminClient>;

export const PIN_TTL_MS = 24 * 60 * 60 * 1000;
export const TUNISIA_OVERVIEW_CENTER = { lat: 35.8, lng: 9.8 };

/** Tokens are random; only their SHA-256 hash is stored (single-use, 24h). */
export function generatePinToken(): string {
  return randomBytes(32).toString("base64url");
}

export function hashPinToken(rawToken: string): string {
  return createHash("sha256").update(rawToken).digest("hex");
}

export type PinMatchConfidence = "exact" | "approximate" | "manual";

export interface PendingAlternate {
  id: string;
  name: string;
  governorate: string | null;
  delegation: string | null;
  lat: number;
  lng: number;
  source: string;
  formattedAddress?: string | null;
  placeId?: string | null;
}

export interface PendingAddress {
  landmarkName: string;
  governorate: string | null;
  delegation: string | null;
  lat: number;
  lng: number;
  source: string;
  matchConfidence?: PinMatchConfidence;
  suggestedZoom?: number;
  placeId?: string | null;
  formattedAddress?: string | null;
  alternates?: PendingAlternate[];
  floor?: string | null;
  driverNote?: string | null;
  descriptionHint?: string | null;
}

function slotStr(slots: Record<string, unknown>, key: string): string | null {
  const v = slots[key];
  return typeof v === "string" && v.trim() ? v : null;
}

async function saveSlots(supabase: SupabaseClient, conversationId: string, slots: Record<string, unknown>) {
  const { error } = await supabase
    .from("conversations")
    .update({ slots })
    .eq("id", conversationId);
  if (error) throw new Error(`slots update failed: ${error.message}`);
}

export function buildPinLinkMessage(input: {
  slots: Record<string, unknown>;
  landmarkName: string;
  matchConfidence: PinMatchConfidence;
}): string {
  const lang = buyerLanguageOf(input.slots) ?? "derja";
  const isArDerja = lang === "derja" && buyerScriptOf(input.slots) === "arabic";

  if (input.matchConfidence === "exact") {
    if (lang === "fr") {
      return `Parfait ! J'ai trouvé ${input.landmarkName}. Placez le pin exactement sur votre porte puis confirmez :`;
    }
    if (lang === "en") {
      return `Great! I found ${input.landmarkName}. Place the pin right on your door and confirm:`;
    }
    if (lang === "ar") {
      return `ممتاز! وجدت ${input.landmarkName}. ضع الدبوس بدقة على باب منزلك ثم أكد:`;
    }
    if (isArDerja) {
      return `مريقل! لقيت ${input.landmarkName}. ثبت الـ pin على الخريطة على دارك وأكد:`;
    }
    return `Mrigel! 7ot el pin 3al kharita win el dar (9rib le ${input.landmarkName}) w akked:`;
  }

  if (lang === "fr") {
    return "Je n'ai pas trouvé cet endroit exactement — ouvrez la carte ici pour chercher, utiliser le GPS ou poser le pin sur votre porte :";
  }
  if (lang === "en") {
    return "I couldn't pinpoint that exact spot automatically — open the map here to search, use GPS, or drop the pin on your door:";
  }
  if (lang === "ar") {
    return "لم أتمكن من تحديد هذا المكان بدقة — افتح الخريطة هنا للبحث أو استخدام GPS أو وضع الدبوس مباشرة على منزلك:";
  }
  if (isArDerja) {
    return "ما لقيتش البلاصة بالضبط على الخريطة — حل الخريطة من هنا باش تلوج وإلا تستعمل GPS وتحط الـ pin مباشرة على دارك:";
  }
  return "Ma l9itch el blasa bethabt 3al kharita — open el kharita houni bch tlawwej walla t7ot el pin direct 3la darek (walla b el GPS):";
}

function isPreciseCandidate(c: LandmarkCandidate | undefined): boolean {
  if (!c) return false;
  if (c.source === "neighborhood") return false;
  if (c.precision === "city" || c.precision === "neighborhood") return false;
  return true;
}

/** Sends the pin link centred on a resolved candidate; stores the token hash. */
export async function sendPinForCandidate(input: {
  supabase: SupabaseClient;
  conversationId: string;
  slots: Record<string, unknown>;
  centre: { lat: number; lng: number };
  landmarkName: string;
  governorate: string | null;
  delegation: string | null;
  source: string;
  matchConfidence?: PinMatchConfidence;
  suggestedZoom?: number;
  placeId?: string | null;
  formattedAddress?: string | null;
  alternates?: PendingAlternate[];
  floor?: string | null;
  driverNote?: string | null;
  descriptionHint?: string | null;
}): Promise<void> {
  const rawToken = generatePinToken();
  const floorHint = input.floor ?? slotStr(input.slots, "floor");
  const driverNoteHint = input.driverNote ?? slotStr(input.slots, "driverNote");
  const matchConfidence: PinMatchConfidence =
    input.matchConfidence ??
    (input.source === "buyer_manual"
      ? "manual"
      : input.source === "neighborhood"
        ? "approximate"
        : "exact");
  const suggestedZoom =
    input.suggestedZoom ??
    (matchConfidence === "exact"
      ? 17
      : input.delegation
        ? 14
        : input.governorate
          ? 12
          : 7);

  const pending: PendingAddress = {
    landmarkName: input.landmarkName,
    governorate: input.governorate,
    delegation: input.delegation,
    lat: input.centre.lat,
    lng: input.centre.lng,
    source: input.source,
    matchConfidence,
    suggestedZoom,
    ...(input.placeId ? { placeId: input.placeId } : {}),
    ...(input.formattedAddress ? { formattedAddress: input.formattedAddress } : {}),
    ...(input.alternates && input.alternates.length > 0 ? { alternates: input.alternates.slice(0, 4) } : {}),
    ...(floorHint ? { floor: floorHint } : {}),
    ...(driverNoteHint ? { driverNote: driverNoteHint } : {}),
    ...(input.descriptionHint ? { descriptionHint: input.descriptionHint } : {}),
  };
  const slots: Record<string, unknown> = {
    ...input.slots,
    ...(input.governorate ? { governorate: input.governorate } : {}),
    ...(input.delegation ? { delegation: input.delegation } : {}),
    ...(floorHint ? { floor: floorHint } : {}),
    ...(driverNoteHint ? { driverNote: driverNoteHint } : {}),
    pinPending: true,
    pendingAddress: pending,
  };
  delete slots.pendingLandmarkChoice;
  delete slots.manualPinRequested;

  const { error } = await input.supabase
    .from("conversations")
    .update({
      slots,
      pin_token: hashPinToken(rawToken),
      pin_token_expires_at: new Date(Date.now() + PIN_TTL_MS).toISOString(),
    })
    .eq("id", input.conversationId);
  if (error) throw new Error(`pin token save failed: ${error.message}`);

  const url = `${getServerEnv().APP_BASE_URL}/pin/${rawToken}`;
  const message = buildPinLinkMessage({
    slots,
    landmarkName: input.landmarkName,
    matchConfidence,
  });
  await channelAdapter.sendPinLink(input.conversationId, url, message);
  await logEvent(input.conversationId, "address.pin_sent", {
    landmark: input.landmarkName,
    source: input.source,
    matchConfidence,
    lat: input.centre.lat,
    lng: input.centre.lng,
  });
}

/**
 * Fallback pin page handoff: whenever a place cannot be matched precisely (or
 * the buyer asks directly for the map), immediately sends a `/pin/[token]` link
 * centered on their delegation/governorate (or Tunisia overview) so they can
 * search, tap GPS, or drop the pin directly onto their door.
 */
export async function sendManualPinLink(input: {
  supabase: SupabaseClient;
  conversationId: string;
  slots: Record<string, unknown>;
  governorate?: string | null;
  delegation?: string | null;
  descriptionHint?: string | null;
  floor?: string | null;
  driverNote?: string | null;
  centreOverride?: { lat: number; lng: number } | null;
  alternates?: PendingAlternate[];
}): Promise<void> {
  const gov = input.governorate ?? slotStr(input.slots, "governorate");
  const del = input.delegation ?? slotStr(input.slots, "delegation");
  const centre =
    input.centreOverride ??
    localityPoint(del, gov) ??
    governoratePoint(gov) ??
    TUNISIA_OVERVIEW_CENTER;
  const hasArea = Boolean(del || gov);
  const matchConfidence: PinMatchConfidence = hasArea ? "approximate" : "manual";
  const suggestedZoom = del ? 14 : gov ? 12 : 7;
  const landmarkName = del ?? gov ?? "Tunisia";

  const nextSlots: Record<string, unknown> = {
    ...input.slots,
    manualPinOffered: true,
  };

  await logEvent(input.conversationId, "address.manual_pin_offered", {
    governorate: gov,
    delegation: del,
    matchConfidence,
    descriptionHint: input.descriptionHint ?? null,
  });

  await sendPinForCandidate({
    supabase: input.supabase,
    conversationId: input.conversationId,
    slots: nextSlots,
    centre,
    landmarkName,
    governorate: gov,
    delegation: del,
    source: "buyer_manual",
    matchConfidence,
    suggestedZoom,
    alternates: input.alternates,
    floor: input.floor,
    driverNote: input.driverNote,
    descriptionHint: input.descriptionHint,
  });
}

export interface DescriptionSearchResult {
  candidates: LandmarkCandidate[];
  triangulated: { a: string; b: string; distanceKm: number; midpoint: { lat: number; lng: number } } | null;
  interpretation: LocationInterpretation;
  aiUsed: boolean;
  bestPrecision: CandidatePrecision | "none";
}

function googlePipelineAllowed(allowGoogleOverride?: boolean): boolean {
  const env = getServerEnv();
  if (env.AI_MODE === "replay") return false;
  const hasServerKey = Boolean(env.GOOGLE_PLACES_API_KEY ?? env.GOOGLE_MAPS_API_KEY);
  if (!hasServerKey) return false;
  // Google Maps Platform ToS non-mixing rule: only return Google Places /
  // Geocoding content when rendering on a Google Map canvas.
  if (allowGoogleOverride !== undefined) return allowGoogleOverride;
  return Boolean(env.NEXT_PUBLIC_GOOGLE_MAPS_API_KEY);
}

/**
 * Resolves a free-form Tunisian location description (Derja, Arabizi, Arabic,
 * or French) into ranked map candidates using:
 * 1) AI Location Description Interpreter (`location_interpret`)
 * 2) Google Maps Places API (New) Text Search + Geocoding API v4 (streets/Plus Codes/fallback)
 * 3) Curated DB `landmarks` snapshot
 * 4) Cross-source 2-landmark triangulation + geo-ranked OpenStreetMap fallback
 */
export async function searchLocationByDescription(
  supabase: SupabaseClient,
  input: {
    description: string;
    governorate?: string | null;
    delegation?: string | null;
    conversationId?: string;
    allowGoogle?: boolean;
    anchorOverride?: { lat: number; lng: number } | null;
  },
): Promise<DescriptionSearchResult> {
  const { interpretation, aiUsed } = await interpretLocationDescription({
    description: input.description,
    governorate: input.governorate,
    delegation: input.delegation,
    conversationId: input.conversationId,
  });

  const gov = input.governorate ?? interpretation.governorate ?? null;
  const del = input.delegation ?? interpretation.delegation ?? null;
  const canUseGoogle = googlePipelineAllowed(input.allowGoogle);

  // Multi-landmark triangulation (e.g. "bin Carrefour w clinique el manar")
  if (interpretation.places.length >= 2) {
    const q1 = interpretation.places[0].osmQueryFr || interpretation.places[0].rawName;
    const q2 = interpretation.places[1].osmQueryFr || interpretation.places[1].rawName;
    let pair = await resolveLandmarkPair(supabase, {
      queries: [q1, q2],
      governorate: gov,
      delegation: del,
      conversationId: input.conversationId,
      allowOsmFallback: !canUseGoogle,
    }).catch(() => null);
    if (!pair) {
      const [googleA, googleB, osmA, osmB] = await Promise.all([
        canUseGoogle
          ? searchGooglePlaces({
              queries: [q1],
              governorate: gov,
              delegation: del,
              category: interpretation.places[0].category,
              anchorOverride: input.anchorOverride,
            }).catch(() => [] as LandmarkCandidate[])
          : Promise.resolve([] as LandmarkCandidate[]),
        canUseGoogle
          ? searchGooglePlaces({
              queries: [q2],
              governorate: gov,
              delegation: del,
              category: interpretation.places[1].category,
              anchorOverride: input.anchorOverride,
            }).catch(() => [] as LandmarkCandidate[])
          : Promise.resolve([] as LandmarkCandidate[]),
        searchNominatimCandidates({ queries: [q1], governorate: gov, delegation: del }).catch(() => [] as LandmarkCandidate[]),
        searchNominatimCandidates({ queries: [q2], governorate: gov, delegation: del }).catch(() => [] as LandmarkCandidate[]),
      ]);
      const first = dedupeLandmarkCandidates([
        ...googleA.filter(isPreciseCandidate),
        ...osmA.filter((c) => c.source !== "neighborhood"),
      ]);
      const second = dedupeLandmarkCandidates([
        ...googleB.filter(isPreciseCandidate),
        ...osmB.filter((c) => c.source !== "neighborhood"),
      ]);
      pair = triangulate(first, second, MAX_TRIANGULATION_KM);
    }
    if (pair) {
      const midpointCandidate: LandmarkCandidate = {
        id: "triangulated",
        name: `${pair.a.name} / ${pair.b.name}`,
        governorate: pair.a.governorate ?? gov,
        delegation: pair.a.delegation ?? del,
        lat: pair.midpoint.lat,
        lng: pair.midpoint.lng,
        score: 0.96,
        precision: "exact_poi",
        source: canUseGoogle && pair.a.source === "google" ? "google" : "ai_osm",
      };
      return {
        candidates: [midpointCandidate, pair.a, pair.b],
        triangulated: {
          a: pair.a.name,
          b: pair.b.name,
          distanceKm: Math.round(pair.distanceKm * 100) / 100,
          midpoint: pair.midpoint,
        },
        interpretation,
        aiUsed,
        bestPrecision: "exact_poi",
      };
    }
  }

  const queries: string[] = [];
  for (const place of interpretation.places) {
    if (place.osmQueryFr) queries.push(place.osmQueryFr);
    if (place.osmQueryAr) queries.push(place.osmQueryAr);
    if (place.rawName) queries.push(place.rawName);
  }
  if (interpretation.streetOrZone) {
    const zoneNorm = interpretation.streetOrZone.trim().toLowerCase();
    const isBareArea =
      (del && zoneNorm === del.trim().toLowerCase()) ||
      (gov && zoneNorm === gov.trim().toLowerCase());
    if (!isBareArea) queries.push(interpretation.streetOrZone);
  }
  if (queries.length === 0 && input.description.trim()) queries.push(input.description.trim());
  const uniqueQueries = [...new Set(queries)];

  const primaryCategory = interpretation.places[0]?.category ?? null;
  const looksLikeStreet =
    isLikelyStreetAddressQuery(input.description) ||
    primaryCategory === "street" ||
    Boolean(interpretation.streetOrZone && interpretation.streetOrZone !== del);
  const anchor = input.anchorOverride ?? localityPoint(del, gov) ?? governoratePoint(gov);

  let coarseGoogleBackup: LandmarkCandidate[] = [];

  if (canUseGoogle) {
    const placesPromise = searchGooglePlaces({
      queries: uniqueQueries,
      governorate: gov,
      delegation: del,
      category: primaryCategory,
      anchorOverride: input.anchorOverride,
    }).catch(() => [] as LandmarkCandidate[]);

    const geocodeQuery = interpretation.streetOrZone || uniqueQueries[0] || input.description;
    const geocodePromise = looksLikeStreet
      ? geocodeTunisiaAddress({
          query: geocodeQuery,
          governorate: gov,
          delegation: del,
          anchor,
        }).catch(() => [])
      : Promise.resolve([]);

    const [placesHits, initialGeocodeHits] = await Promise.all([placesPromise, geocodePromise]);
    let combinedGoogle = dedupeLandmarkCandidates([...placesHits, ...initialGeocodeHits]);

    // If Places returned no precise POI/street and we didn't run Geocoding yet, try Geocoding v4 now.
    const hasPrecise = combinedGoogle.some(isPreciseCandidate);
    if (!hasPrecise && !looksLikeStreet && geocodeQuery) {
      const extraGeo = await geocodeTunisiaAddress({
        query: geocodeQuery,
        governorate: gov,
        delegation: del,
        anchor,
      }).catch(() => []);
      if (extraGeo.length > 0) {
        combinedGoogle = dedupeLandmarkCandidates([...combinedGoogle, ...extraGeo]);
      }
    }

    const preciseGoogle = combinedGoogle.filter(isPreciseCandidate);
    if (preciseGoogle.length > 0) {
      return {
        candidates: preciseGoogle.slice(0, 5),
        triangulated: null,
        interpretation,
        aiUsed,
        bestPrecision: preciseGoogle[0].precision ?? "exact_poi",
      };
    }
    coarseGoogleBackup = combinedGoogle;
  }

  // Curated DB snapshot on AI-cleaned queries (require solid score >= 0.55 when live Google missed)
  const snapMinScore = canUseGoogle ? 0.55 : 0.35;
  for (const q of uniqueQueries.slice(0, 3)) {
    const snap = (await searchLandmarkSnapshot(supabase, q, gov).catch(() => [])).filter(
      (c) => c.score >= snapMinScore,
    );
    if (snap.length > 0) {
      return {
        candidates: snap.map((c) => ({ ...c, precision: "exact_poi" as const })),
        triangulated: null,
        interpretation,
        aiUsed,
        bestPrecision: "exact_poi",
      };
    }
  }

  const osmCandidates = await searchNominatimCandidates({
    queries: uniqueQueries,
    governorate: gov,
    delegation: del,
    source: aiUsed ? "ai_osm" : "nominatim",
  });
  const preciseOsm = osmCandidates
    .filter((c) => c.source !== "neighborhood")
    .map((c) => ({ ...c, precision: "exact_poi" as const }));
  if (preciseOsm.length > 0) {
    return {
      candidates: preciseOsm,
      triangulated: null,
      interpretation,
      aiUsed,
      bestPrecision: "exact_poi",
    };
  }

  const fallbackCoarse =
    coarseGoogleBackup.length > 0
      ? coarseGoogleBackup
      : osmCandidates.map((c) => ({ ...c, precision: "neighborhood" as const }));

  return {
    candidates: fallbackCoarse,
    triangulated: null,
    interpretation,
    aiUsed,
    bestPrecision: fallbackCoarse[0]?.precision ?? "none",
  };
}

export type ResolveOutcome =
  | { status: "sent" }
  | { status: "manual_sent" }
  | { status: "miss" }
  | { status: "ambiguous"; candidates: LandmarkCandidate[] };

/**
 * Address step: resolve the buyer's landmark(s) or natural location description
 * from the slots and send the pin link.
 * - Direct manual-pin requests immediately send `/pin/[token]` in manual mode.
 * - High-confidence curated snapshot hits fast-path with zero extra AI latency.
 * - Otherwise runs AI Location Interpreter + Google Places API (New) + Geocoding v4
 *   + triangulation + OSM fallback.
 * - Whenever no exact place can be matched (empty or only coarse city/suburb
 *   centroid), immediately sends `/pin/[token]` in manual/approximate mode so the
 *   buyer can search, tap GPS, or drop their exact pin without looping in chat.
 */
export async function resolveAndSendPin(input: {
  supabase: SupabaseClient;
  conversationId: string;
  slots: Record<string, unknown>;
}): Promise<ResolveOutcome> {
  const { supabase, conversationId, slots } = input;
  const rawLandmarks = Array.isArray(slots.landmarks) ? slots.landmarks : [];
  const names = rawLandmarks
    .map((l) => (l && typeof l === "object" ? (l as { name?: unknown }).name : null))
    .filter((n): n is string => typeof n === "string" && Boolean(n.trim()));
  const locationMeta = slots.locationMeta as { description?: unknown } | undefined;
  const locationDescription =
    slotStr(slots, "locationDescription") ??
    (typeof locationMeta?.description === "string" && locationMeta.description.trim()
      ? locationMeta.description.trim()
      : null);

  const governorate = slotStr(slots, "governorate");
  const delegation = slotStr(slots, "delegation");

  // 0. Buyer explicitly asked to pin on the map (or signaled no landmark known)
  if (
    slots.manualPinRequested === true &&
    names.length === 0 &&
    (!locationDescription || detectManualPinRequest(locationDescription))
  ) {
    await sendManualPinLink({
      supabase,
      conversationId,
      slots,
      governorate,
      delegation,
      descriptionHint: locationDescription,
    });
    return { status: "manual_sent" };
  }

  if (locationDescription && detectManualPinRequest(locationDescription)) {
    await sendManualPinLink({
      supabase,
      conversationId,
      slots,
      governorate,
      delegation,
      descriptionHint: locationDescription,
    });
    return { status: "manual_sent" };
  }

  if (names.length === 0 && !locationDescription) return { status: "miss" };

  const canUseGoogle = googlePipelineAllowed();

  // 1. Fast path: 2-landmark triangulation in curated snapshot
  if (names.length >= 2) {
    const pair = await resolveLandmarkPair(supabase, {
      queries: [names[0], names[1]],
      governorate,
      delegation,
      conversationId,
    }).catch(() => null);
    if (pair) {
      await logEvent(conversationId, "address.resolved", {
        mode: "triangulation",
        landmarks: [pair.a.name, pair.b.name],
        distanceKm: Math.round(pair.distanceKm * 100) / 100,
      });
      await sendPinForCandidate({
        supabase,
        conversationId,
        slots,
        centre: pair.midpoint,
        landmarkName: `${pair.a.name} / ${pair.b.name}`,
        governorate: pair.a.governorate ?? governorate,
        delegation: pair.a.delegation ?? delegation,
        source: "triangulation",
        matchConfidence: "exact",
        suggestedZoom: 16,
        descriptionHint: locationDescription,
      });
      return { status: "sent" };
    }
  }

  // 2. Fast path: single landmark in curated snapshot.
  // When live Google Maps is active, require a strong match (>= 0.78) so weak
  // fuzzy DB hits don't steal real-world landmarks away from Google Places.
  // In replay mode / without Google, keep the 0.35 threshold for deterministic cassettes.
  const fastSnapshotThreshold = canUseGoogle ? 0.78 : 0.35;
  if (names.length > 0) {
    const snap = await searchLandmarkSnapshot(supabase, names[0], governorate).catch(() => []);
    if (snap.length > 0 && snap[0].score >= fastSnapshotThreshold) {
      const top = snap[0];
      const second = snap[1];
      if (second && top.score - second.score < 0.05) {
        const topCandidates = snap.slice(0, 3);
        await saveSlots(supabase, conversationId, { ...slots, pendingLandmarkChoice: topCandidates });
        await logEvent(conversationId, "address.ambiguous", {
          query: names[0],
          candidates: topCandidates.map((c) => c.name),
        });
        return { status: "ambiguous", candidates: topCandidates };
      }
      await logEvent(conversationId, "address.resolved", {
        mode: "single",
        landmark: top.name,
        score: Math.round(top.score * 1000) / 1000,
        source: "snapshot",
      });
      await sendPinForCandidate({
        supabase,
        conversationId,
        slots,
        centre: { lat: top.lat, lng: top.lng },
        landmarkName: top.name,
        governorate: top.governorate ?? governorate,
        delegation: top.delegation ?? delegation,
        source: "snapshot",
        matchConfidence: "exact",
        suggestedZoom: 17,
        descriptionHint: locationDescription,
      });
      return { status: "sent" };
    }
  }

  // 3. Rich AI Location Interpreter + Google Places (New) + Geocoding v4 + OSM fallback
  const fullDescription = locationDescription ?? names.join(", ");
  const aiSearch = await searchLocationByDescription(supabase, {
    description: fullDescription,
    governorate,
    delegation,
    conversationId,
  });

  if (aiSearch.aiUsed) {
    await logEvent(conversationId, "address.ai_interpreted", {
      places: aiSearch.interpretation.places.map((p) => p.osmQueryFr),
      governorate: aiSearch.interpretation.governorate,
      delegation: aiSearch.interpretation.delegation,
    });
  }

  if (aiSearch.triangulated) {
    const mid = aiSearch.candidates[0];
    await logEvent(conversationId, "address.resolved", {
      mode: "triangulation",
      landmarks: [aiSearch.triangulated.a, aiSearch.triangulated.b],
      distanceKm: aiSearch.triangulated.distanceKm,
      source: mid.source ?? "ai_osm",
    });
    await sendPinForCandidate({
      supabase,
      conversationId,
      slots,
      centre: aiSearch.triangulated.midpoint,
      landmarkName: mid.name,
      governorate: mid.governorate ?? governorate,
      delegation: mid.delegation ?? delegation,
      source: "triangulation",
      matchConfidence: "exact",
      suggestedZoom: 16,
      alternates: aiSearch.candidates.slice(1, 5).map((c) => ({
        id: c.id,
        name: c.name,
        governorate: c.governorate,
        delegation: c.delegation,
        lat: c.lat,
        lng: c.lng,
        source: c.source ?? "google",
        formattedAddress: c.formattedAddress ?? null,
        placeId: c.placeId ?? null,
      })),
      floor: aiSearch.interpretation.floor,
      driverNote: aiSearch.interpretation.driverNote,
      descriptionHint: fullDescription,
    });
    return { status: "sent" };
  }

  let candidates = aiSearch.candidates;
  if (candidates.length === 0 && names[0]) {
    candidates = await resolveLandmark(supabase, {
      query: names[0],
      governorate,
      delegation,
      conversationId,
      nominatim: nominatimSearch,
    });
  }

  const top = candidates[0];
  const hasPreciseHit = isPreciseCandidate(top);

  // If nothing matched OR only a coarse city/neighborhood centroid was found,
  // immediately take the buyer to `/pin/[token]` in manual/approximate mode.
  if (!top || !hasPreciseHit) {
    await logEvent(conversationId, "address.miss", {
      query: fullDescription,
      governorate: governorate ?? aiSearch.interpretation.governorate ?? top?.governorate ?? null,
      reason: top ? `coarse_${top.precision ?? top.source}` : "no_candidates",
    });
    const fallbackGov = top?.governorate ?? aiSearch.interpretation.governorate ?? governorate;
    const fallbackDel = top?.delegation ?? aiSearch.interpretation.delegation ?? delegation;
    await sendManualPinLink({
      supabase,
      conversationId,
      slots,
      governorate: fallbackGov,
      delegation: fallbackDel,
      centreOverride: top ? { lat: top.lat, lng: top.lng } : null,
      descriptionHint: fullDescription,
      floor: aiSearch.interpretation.floor,
      driverNote: aiSearch.interpretation.driverNote,
    });
    return { status: "manual_sent" };
  }

  const second = candidates[1];
  if ((top.source === "google" || top.source === "snapshot" || !top.source) && isAmbiguousPair(top, second)) {
    const topCandidates = candidates.slice(0, 3);
    await saveSlots(supabase, conversationId, { ...slots, pendingLandmarkChoice: topCandidates });
    await logEvent(conversationId, "address.ambiguous", {
      query: fullDescription,
      candidates: topCandidates.map((c) => c.name),
    });
    return { status: "ambiguous", candidates: topCandidates };
  }

  const resolvedSource = top.source ?? (top.id === "nominatim" ? "nominatim" : "snapshot");
  await logEvent(conversationId, "address.resolved", {
    mode: "single",
    landmark: top.name,
    score: Math.round(top.score * 1000) / 1000,
    precision: top.precision ?? "exact_poi",
    source: resolvedSource,
    lat: Math.round(top.lat * 10000) / 10000,
    lng: Math.round(top.lng * 10000) / 10000,
  });
  await sendPinForCandidate({
    supabase,
    conversationId,
    slots,
    centre: { lat: top.lat, lng: top.lng },
    landmarkName: top.name,
    governorate: top.governorate ?? aiSearch.interpretation.governorate ?? governorate,
    delegation: top.delegation ?? aiSearch.interpretation.delegation ?? delegation,
    source: resolvedSource,
    matchConfidence: "exact",
    suggestedZoom: top.precision === "street" ? 17 : 18,
    placeId: top.placeId ?? null,
    formattedAddress: top.formattedAddress ?? null,
    alternates: candidates.slice(1, 5).map((c) => ({
      id: c.id,
      name: c.name,
      governorate: c.governorate,
      delegation: c.delegation,
      lat: c.lat,
      lng: c.lng,
      source: c.source ?? resolvedSource,
      formattedAddress: c.formattedAddress ?? null,
      placeId: c.placeId ?? null,
    })),
    floor: aiSearch.interpretation.floor,
    driverNote: aiSearch.interpretation.driverNote,
    descriptionHint: fullDescription,
  });
  return { status: "sent" };
}

/** Latest confirmed address for a returning customer (pin reuse). */
export async function findConfirmedAddress(
  supabase: SupabaseClient,
  customerId: string,
): Promise<{ id: string; landmark: string | null; governorate: string | null } | null> {
  const { data } = await supabase
    .from("addresses")
    .select("id, landmark, governorate")
    .eq("customer_id", customerId)
    .not("confirmed_at", "is", null)
    .order("confirmed_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  return data
    ? {
        id: data.id as string,
        landmark: (data.landmark as string | null) ?? null,
        governorate: (data.governorate as string | null) ?? null,
      }
    : null;
}

export type PinSession =
  | { status: "ok"; conversationId: string; pending: PendingAddress }
  | { status: "invalid" }
  | { status: "expired"; conversationId: string };

export async function getPinSession(supabase: SupabaseClient, rawToken: string): Promise<PinSession> {
  const { data } = await supabase
    .from("conversations")
    .select("id, slots, pin_token_expires_at")
    .eq("pin_token", hashPinToken(rawToken))
    .maybeSingle();
  if (!data) return { status: "invalid" };
  const expires = data.pin_token_expires_at ? new Date(data.pin_token_expires_at as string).getTime() : 0;
  if (!expires || expires < Date.now()) return { status: "expired", conversationId: data.id as string };
  const slots = (data.slots ?? {}) as Record<string, unknown>;
  const pending = slots.pendingAddress as PendingAddress | undefined;
  if (!pending) return { status: "invalid" };
  return { status: "ok", conversationId: data.id as string, pending };
}

/**
 * Confirms the pin: writes the confirmed address, burns the token, resolves
 * missing governorate/delegation from the pinned coordinates (for exact COD
 * delivery fees), records distance to landmark ONLY for exact-matched pins
 * (avoiding unfair `pin_far` penalties on manual pins), and marks the slot.
 */
export async function confirmPin(input: {
  supabase: SupabaseClient;
  rawToken: string;
  lat: number;
  lng: number;
  floor?: string | null;
  driverNote?: string | null;
  landmarkOverride?: string | null;
  governorateOverride?: string | null;
  delegationOverride?: string | null;
  placeId?: string | null;
}): Promise<{ conversationId: string; distanceKm: number | null } | { error: string }> {
  const { supabase } = input;
  const session = await getPinSession(supabase, input.rawToken);
  if (session.status !== "ok") return { error: session.status };

  const { data: conversation } = await supabase
    .from("conversations")
    .select("id, merchant_id, customer_id, slots")
    .eq("id", session.conversationId)
    .single();
  if (!conversation?.customer_id) return { error: "invalid" };
  const slots = (conversation.slots ?? {}) as Record<string, unknown>;
  const pending = session.pending;

  // Normalize any buyer/map-supplied admin override through the Tunisian gazetteer.
  const overrideLoc = lookupLocality(
    [input.delegationOverride, input.governorateOverride, input.landmarkOverride].filter(Boolean).join(" "),
  );
  let finalGovernorate =
    overrideLoc?.governorate ?? input.governorateOverride?.trim() ?? pending.governorate ?? slotStr(slots, "governorate");
  let finalDelegation =
    overrideLoc?.delegation ?? input.delegationOverride?.trim() ?? pending.delegation ?? slotStr(slots, "delegation");
  let reverseLabel: string | null = null;

  // When governorate/delegation or landmark is missing (e.g., manual pin from
  // country overview), reverse-geocode the confirmed spot server-side so
  // delivery fees and courier locality resolve accurately.
  if (!finalGovernorate || (!input.landmarkOverride?.trim() && pending.source === "buyer_manual")) {
    const rev = await reverseGeocodeTunisiaPoint({
      lat: input.lat,
      lng: input.lng,
      includeNearbyLandmarks: true,
    }).catch(() => null);
    if (rev) {
      if (!finalGovernorate && rev.governorate) finalGovernorate = rev.governorate;
      if (!finalDelegation && rev.delegation) finalDelegation = rev.delegation;
      reverseLabel = rev.shortLabel;
    }
  }

  let localityId: number | null = null;
  if (finalGovernorate) {
    const { data: fees } = await supabase
      .from("delivery_fees")
      .select("delegation, locality_id")
      .eq("merchant_id", conversation.merchant_id as string)
      .eq("governorate", finalGovernorate);
    const match =
      (fees ?? []).find((f) => f.delegation && finalDelegation && f.delegation === finalDelegation) ??
      (fees ?? []).find((f) => !f.delegation) ??
      (fees ?? [])[0];
    localityId = (match?.locality_id as number | null) ?? null;
  }

  const finalLandmark = input.landmarkOverride?.trim() || reverseLabel || pending.landmarkName;

  const { data: address, error: addrError } = await supabase
    .from("addresses")
    .insert({
      customer_id: conversation.customer_id as string,
      governorate: finalGovernorate,
      delegation: finalDelegation,
      locality_id: localityId,
      landmark: finalLandmark,
      lat: input.lat,
      lng: input.lng,
      floor: input.floor ?? pending.floor ?? slotStr(slots, "floor"),
      driver_note: input.driverNote ?? pending.driverNote ?? slotStr(slots, "driverNote"),
      confirmed_at: new Date().toISOString(),
    })
    .select("id")
    .single();
  if (addrError || !address) return { error: `address insert failed: ${addrError?.message}` };

  const effectiveConfidence: PinMatchConfidence =
    pending.matchConfidence ??
    (pending.source === "buyer_manual" || pending.source === "neighborhood" ? "manual" : "exact");
  const rawDistanceKm = haversineKm({ lat: pending.lat, lng: pending.lng }, { lat: input.lat, lng: input.lng });
  // Only score pin-distance risk when the initial pin was an exact landmark match.
  // Asking a buyer to move a manual city/country pin must never trigger `pin_far`.
  const distanceKm = effectiveConfidence === "exact" ? Math.round(rawDistanceKm * 1000) / 1000 : null;

  const nextSlots: Record<string, unknown> = {
    ...slots,
    pinPending: false,
    confirmedAddressId: address.id as string,
    pinConfirmedAt: new Date().toISOString(),
    pinDistanceKm: distanceKm,
    ...(finalGovernorate ? { governorate: finalGovernorate } : {}),
    ...(finalDelegation ? { delegation: finalDelegation } : {}),
    ...(input.placeId ? { confirmedPlaceId: input.placeId } : {}),
  };
  delete nextSlots.pendingAddress;
  delete nextSlots.manualPinRequested;
  if (input.floor) nextSlots.floor = input.floor;
  if (input.driverNote) nextSlots.driverNote = input.driverNote;

  const { error: convError } = await supabase
    .from("conversations")
    .update({
      slots: nextSlots,
      pin_token: null,
      pin_token_expires_at: null,
    })
    .eq("id", session.conversationId);
  if (convError) return { error: `conversation update failed: ${convError.message}` };

  await logEvent(session.conversationId, "address.pin_confirmed", {
    landmark: finalLandmark,
    governorate: finalGovernorate,
    delegation: finalDelegation,
    matchConfidence: effectiveConfidence,
    distanceKm,
  });
  return { conversationId: session.conversationId, distanceKm };
}
