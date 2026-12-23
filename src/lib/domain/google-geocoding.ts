import { getServerEnv } from "@/lib/env";
import { inTunisiaBounds, lookupLocality, type GeoPoint } from "@/lib/geo/tunisia";

/**
 * Google Maps Platform Geocoding API v4 server client (Tunisia-scoped).
 *
 * Uses official v4 REST endpoints strictly on the server (never browser fetch,
 * avoiding CF1 CORS blocks and keeping server keys protected):
 * - Forward geocoding: GET https://geocode.googleapis.com/v4/geocode/address/{addr}
 * - Reverse geocoding: GET https://geocode.googleapis.com/v4/geocode/location
 * - Nearby landmark descriptors: POST https://geocode.googleapis.com/v4/geocode/destinations
 *
 * Docs: https://developers.google.com/maps/documentation/geocoding?utm_campaign=gmp_git_agentskills_v1
 */

export const GMP_SOLUTION_ID = "gmp_git_agentskills_v1";

export type PlacePrecision = "exact_poi" | "street" | "neighborhood" | "city";

export interface GoogleAddressComponent {
  longText?: string;
  shortText?: string;
  types?: string[];
}

export interface GeocodedCandidate {
  id: string;
  placeId: string | null;
  name: string;
  formattedAddress: string;
  governorate: string | null;
  delegation: string | null;
  lat: number;
  lng: number;
  score: number;
  precision: PlacePrecision;
  viewport: { south: number; west: number; north: number; east: number } | null;
  source: "google";
}

export interface ReverseGeocodeResult {
  formattedAddress: string | null;
  shortLabel: string;
  nearbyLandmark: string | null;
  governorate: string | null;
  delegation: string | null;
  placeId: string | null;
  plusCode: string | null;
}

interface RawGeocodeResult {
  placeId?: string;
  formattedAddress?: string;
  granularity?: string;
  location?: { latitude?: number; longitude?: number };
  viewport?: {
    low?: { latitude?: number; longitude?: number };
    high?: { latitude?: number; longitude?: number };
  };
  addressComponents?: GoogleAddressComponent[];
  types?: string[];
  plusCode?: { globalCode?: string; compoundCode?: string };
}

interface RawDestinationsResponse {
  destinations?: Array<{
    primary?: {
      displayName?: { text?: string };
      formattedAddress?: string;
      primaryType?: string;
    };
    landmarks?: Array<{
      place?: { displayName?: { text?: string } };
      relationalDescription?: { text?: string };
      straightLineDistanceMeters?: number;
    }>;
  }>;
}

const BROAD_CITY_TYPES = new Set([
  "country",
  "administrative_area_level_1",
  "administrative_area_level_2",
  "locality",
  "postal_code",
]);

const NEIGHBORHOOD_TYPES = new Set([
  "sublocality",
  "sublocality_level_1",
  "sublocality_level_2",
  "neighborhood",
  "colloquial_area",
]);

const STREET_TYPES = new Set([
  "route",
  "intersection",
  "street_address",
  "street_number",
  "premise",
  "subpremise",
]);

/**
 * Extracts canonical Tunisian governorate, delegation/suburb, and street label
 * from Google Geocoding v4 / Places API (New) `addressComponents`, falling back
 * to the deterministic Tunisian gazetteer over `formattedAddress`.
 */
export function extractTunisiaAdminFromComponents(
  components?: GoogleAddressComponent[] | null,
  formattedAddress?: string | null,
): { governorate: string | null; delegation: string | null; streetLabel: string | null } {
  let governorate: string | null = null;
  let delegation: string | null = null;
  let route: string | null = null;
  let streetNumber: string | null = null;

  for (const comp of components ?? []) {
    const types = comp.types ?? [];
    const text = comp.longText?.trim() || comp.shortText?.trim() || "";
    if (!text) continue;

    if (types.includes("street_number") && !streetNumber) {
      streetNumber = text;
    } else if (types.includes("route") && !route) {
      route = text;
    }

    if (
      !delegation &&
      (types.includes("neighborhood") ||
        types.includes("sublocality_level_1") ||
        types.includes("sublocality") ||
        types.includes("locality") ||
        types.includes("administrative_area_level_2"))
    ) {
      const hit = lookupLocality(text);
      if (hit?.delegation) {
        delegation = hit.delegation;
        if (!governorate) governorate = hit.governorate;
      } else if (
        (types.includes("neighborhood") ||
          types.includes("sublocality_level_1") ||
          types.includes("sublocality") ||
          types.includes("locality")) &&
        !/^tunisi[ea]$/i.test(text)
      ) {
        delegation = text;
      }
    }

    if (!governorate && types.includes("administrative_area_level_1")) {
      const cleaned = text.replace(/^(?:gouvernorat\s+de\s+|wilaya\s+de\s+|governorate\s+of\s+|ولاية\s+)/i, "").trim();
      const hit = lookupLocality(cleaned) ?? lookupLocality(text);
      governorate = hit?.governorate ?? (cleaned || null);
    }
  }

  if (formattedAddress) {
    const fromAddr = lookupLocality(formattedAddress);
    if (fromAddr) {
      if (!governorate) governorate = fromAddr.governorate;
      if (!delegation && fromAddr.delegation) delegation = fromAddr.delegation;
    }
  }

  const streetLabel =
    route && streetNumber
      ? `${streetNumber} ${route}`
      : route ?? null;

  return { governorate, delegation, streetLabel };
}

function normalizeViewport(
  vp?: { low?: { latitude?: number; longitude?: number }; high?: { latitude?: number; longitude?: number } } | null,
): { south: number; west: number; north: number; east: number } | null {
  const south = vp?.low?.latitude;
  const west = vp?.low?.longitude;
  const north = vp?.high?.latitude;
  const east = vp?.high?.longitude;
  if (
    typeof south === "number" &&
    typeof west === "number" &&
    typeof north === "number" &&
    typeof east === "number" &&
    Number.isFinite(south) &&
    Number.isFinite(west) &&
    Number.isFinite(north) &&
    Number.isFinite(east)
  ) {
    return { south, west, north, east };
  }
  return null;
}

function precisionFromGeocodeResult(result: RawGeocodeResult): PlacePrecision {
  const types = result.types ?? [];
  const gran = (result.granularity ?? "").toUpperCase();
  const hasStreet = types.some((t) => STREET_TYPES.has(t));
  const hasNeighborhood = types.some((t) => NEIGHBORHOOD_TYPES.has(t));
  const onlyBroadCity = types.length > 0 && types.every((t) => BROAD_CITY_TYPES.has(t) || t === "political");

  if (onlyBroadCity) return "city";
  if (gran === "ROOFTOP") return hasStreet ? "street" : "exact_poi";
  if (gran === "RANGE_INTERPOLATED") return "street";
  if (gran === "GEOMETRIC_CENTER") {
    if (hasStreet) return "street";
    if (hasNeighborhood) return "neighborhood";
    return "exact_poi";
  }
  if (hasNeighborhood) return "neighborhood";
  return "city";
}

function baseScoreForGeocodePrecision(precision: PlacePrecision, granularity?: string): number {
  const gran = (granularity ?? "").toUpperCase();
  if (precision === "exact_poi") return gran === "ROOFTOP" ? 0.92 : 0.85;
  if (precision === "street") return gran === "ROOFTOP" || gran === "RANGE_INTERPOLATED" ? 0.9 : 0.82;
  if (precision === "neighborhood") return 0.56;
  return 0.42;
}

/** Pure parser for Google Geocoding API v4 forward address responses (exported for unit tests). */
export function parseGeocodingAddressResponse(
  body: unknown,
  fallback: { governorate?: string | null; delegation?: string | null } = {},
): GeocodedCandidate[] {
  const results = (body as { results?: RawGeocodeResult[] } | null)?.results;
  if (!Array.isArray(results)) return [];

  const out: GeocodedCandidate[] = [];
  const seen = new Set<string>();
  for (const r of results) {
    const lat = r.location?.latitude;
    const lng = r.location?.longitude;
    if (typeof lat !== "number" || typeof lng !== "number" || !inTunisiaBounds(lat, lng)) continue;
    const key = `${lat.toFixed(4)}:${lng.toFixed(4)}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const formattedAddress = r.formattedAddress?.trim() ?? "";
    const admin = extractTunisiaAdminFromComponents(r.addressComponents, formattedAddress);
    const precision = precisionFromGeocodeResult(r);
    const shortFirst = formattedAddress.split(",")[0]?.trim() || "";
    const name =
      admin.streetLabel && !shortFirst.toLowerCase().includes(admin.streetLabel.toLowerCase())
        ? `${admin.streetLabel}${admin.delegation ? `, ${admin.delegation}` : ""}`
        : shortFirst || admin.delegation || admin.governorate || "Tunisia location";

    out.push({
      id: r.placeId ? `google-geo-${r.placeId}` : `google-geo-${key}`,
      placeId: r.placeId ?? null,
      name,
      formattedAddress,
      governorate: admin.governorate ?? fallback.governorate ?? null,
      delegation: admin.delegation ?? fallback.delegation ?? null,
      lat,
      lng,
      score: baseScoreForGeocodePrecision(precision, r.granularity),
      precision,
      viewport: normalizeViewport(r.viewport),
      source: "google",
    });
  }
  return out;
}

/** Pure parser for Google Geocoding API v4 reverse geocode + optional destinations landmarks. */
export function parseReverseGeocodingResponse(
  locationBody: unknown,
  destinationsBody?: unknown,
): ReverseGeocodeResult | null {
  const results = (locationBody as { results?: RawGeocodeResult[] } | null)?.results;
  const topPlus = (locationBody as { plusCode?: { compoundCode?: string; globalCode?: string } } | null)?.plusCode;
  const first = Array.isArray(results) && results.length > 0 ? results[0] : null;
  if (!first) return null;

  // Prefer the first non-plus-code formatted address for human readability, while
  // still scanning all results for governorate/delegation components.
  const readable =
    results!.find((r) => !(r.types ?? []).includes("plus_code") && r.formattedAddress) ?? first;
  const formattedAddress = readable.formattedAddress?.trim() ?? null;

  let governorate: string | null = null;
  let delegation: string | null = null;
  let streetLabel: string | null = null;
  for (const r of results!.slice(0, 4)) {
    const admin = extractTunisiaAdminFromComponents(r.addressComponents, r.formattedAddress);
    if (!streetLabel && admin.streetLabel) streetLabel = admin.streetLabel;
    if (!delegation && admin.delegation) delegation = admin.delegation;
    if (!governorate && admin.governorate) governorate = admin.governorate;
    if (governorate && delegation && streetLabel) break;
  }

  let nearbyLandmark: string | null = null;
  const destList = (destinationsBody as RawDestinationsResponse | null)?.destinations;
  const firstDest = Array.isArray(destList) ? destList[0] : null;
  const lm = firstDest?.landmarks?.[0];
  if (lm?.relationalDescription?.text?.trim()) {
    nearbyLandmark = lm.relationalDescription.text.trim();
  } else if (lm?.place?.displayName?.text?.trim()) {
    nearbyLandmark = lm.place.displayName.text.trim();
  } else if (firstDest?.primary?.displayName?.text?.trim()) {
    nearbyLandmark = firstDest.primary.displayName.text.trim();
  }

  const firstPart = formattedAddress
    ? formattedAddress
        .split(",")
        .map((s) => s.trim())
        .find((s) => s && !/^[A-Z0-9]{4}\+[A-Z0-9]{2,3}/i.test(s) && !/^tunisi[ea]$/i.test(s)) ?? null
    : null;

  const shortLabel =
    streetLabel ||
    nearbyLandmark ||
    firstPart ||
    [delegation, governorate].filter(Boolean).join(", ") ||
    "Pinned spot";

  return {
    formattedAddress,
    shortLabel,
    nearbyLandmark,
    governorate,
    delegation,
    placeId: readable.placeId ?? first.placeId ?? null,
    plusCode: topPlus?.compoundCode ?? first.plusCode?.compoundCode ?? topPlus?.globalCode ?? null,
  };
}

interface RawNearbyPlace {
  id?: string;
  displayName?: { text?: string };
  formattedAddress?: string;
  shortFormattedAddress?: string;
  addressComponents?: GoogleAddressComponent[];
  plusCode?: { globalCode?: string; compoundCode?: string };
}

/**
 * Parses a Places API (New) `places:searchNearby` (rankPreference=DISTANCE)
 * response into a ReverseGeocodeResult. Used automatically when Geocoding API
 * is not enabled on the project so live pin readouts and governorate detection
 * still work seamlessly on Places API (New).
 */
export function parseNearbyPlacesAsReverse(body: unknown): ReverseGeocodeResult | null {
  const places = (body as { places?: RawNearbyPlace[] } | null)?.places;
  if (!Array.isArray(places) || places.length === 0) return null;
  const closest = places[0];
  const formattedAddress = closest.formattedAddress?.trim() || closest.shortFormattedAddress?.trim() || null;

  let governorate: string | null = null;
  let delegation: string | null = null;
  let streetLabel: string | null = null;
  for (const p of places.slice(0, 3)) {
    const admin = extractTunisiaAdminFromComponents(p.addressComponents, p.formattedAddress);
    if (!streetLabel && admin.streetLabel) streetLabel = admin.streetLabel;
    if (!delegation && admin.delegation) delegation = admin.delegation;
    if (!governorate && admin.governorate) governorate = admin.governorate;
    if (governorate && delegation && streetLabel) break;
  }

  const nearbyName = closest.displayName?.text?.trim() || null;
  const shortLabel =
    streetLabel ||
    nearbyName ||
    [delegation, governorate].filter(Boolean).join(", ") ||
    "Pinned spot";

  return {
    formattedAddress,
    shortLabel,
    nearbyLandmark: nearbyName ? `Near ${nearbyName}` : null,
    governorate,
    delegation,
    placeId: closest.id ?? null,
    plusCode: closest.plusCode?.compoundCode ?? closest.plusCode?.globalCode ?? null,
  };
}

// Short in-memory caches (10 min << 30-day ToS maximum, capped to 250 entries).
const CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_CACHE_ENTRIES = 250;
const forwardCache = new Map<string, { expiresAt: number; hits: GeocodedCandidate[] }>();
const reverseCache = new Map<string, { expiresAt: number; result: ReverseGeocodeResult | null }>();
let loggedGeocodingErrorStatus: number | null = null;
let geocodingDisabledOnKey = false;

function setBounded<V>(map: Map<string, V>, key: string, value: V) {
  if (map.size >= MAX_CACHE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

/**
 * Forward geocodes a Tunisian street address, avenue, Plus Code, or landmark
 * description via Google Geocoding API v4. Returns [] when no key is set, in
 * replay mode, or if the API is not enabled.
 */
export async function geocodeTunisiaAddress(req: {
  query: string;
  governorate?: string | null;
  delegation?: string | null;
  anchor?: GeoPoint | null;
}): Promise<GeocodedCandidate[]> {
  const env = getServerEnv();
  const apiKey = env.GOOGLE_PLACES_API_KEY ?? env.GOOGLE_MAPS_API_KEY;
  if (!apiKey || env.AI_MODE === "replay") return [];

  const clean = req.query.trim();
  if (clean.length < 2) return [];

  const area = [req.delegation, req.governorate].filter(Boolean).join(", ");
  const hasTunisia = /\btunisi[ea]\b|تونس/i.test(clean);
  const fullQuery =
    area && !clean.toLowerCase().includes((req.delegation ?? req.governorate ?? "").toLowerCase())
      ? `${clean}, ${area}, Tunisie`
      : hasTunisia
        ? clean
        : `${clean}, Tunisie`;

  const cacheKey = `${fullQuery.toLowerCase()}|${req.anchor ? `${req.anchor.lat.toFixed(2)},${req.anchor.lng.toFixed(2)}` : ""}`;
  const cached = forwardCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.hits;

  const url = new URL(`https://geocode.googleapis.com/v4/geocode/address/${encodeURIComponent(fullQuery)}`);
  url.searchParams.set("regionCode", "TN");
  url.searchParams.set("languageCode", "fr");
  if (req.anchor) {
    const delta = req.delegation ? 0.12 : 0.28;
    url.searchParams.set("locationBias.rectangle.low.latitude", String(req.anchor.lat - delta));
    url.searchParams.set("locationBias.rectangle.low.longitude", String(req.anchor.lng - delta));
    url.searchParams.set("locationBias.rectangle.high.latitude", String(req.anchor.lat + delta));
    url.searchParams.set("locationBias.rectangle.high.longitude", String(req.anchor.lng + delta));
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4_000);
  try {
    const res = await fetch(url.toString(), {
      method: "GET",
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": apiKey,
        "X-Goog-FieldMask":
          "results.placeId,results.location,results.granularity,results.formattedAddress,results.addressComponents,results.types,results.viewport",
        "X-Goog-Maps-Solution-ID": GMP_SOLUTION_ID,
      },
      signal: controller.signal,
    });
    if (!res.ok) {
      if (loggedGeocodingErrorStatus !== res.status) {
        loggedGeocodingErrorStatus = res.status;
        console.error(`[google-geocoding] Forward geocode HTTP ${res.status} (ensure Geocoding API is enabled)`);
      }
      return [];
    }
    const hits = parseGeocodingAddressResponse(await res.json().catch(() => null), req);
    setBounded(forwardCache, cacheKey, { expiresAt: Date.now() + CACHE_TTL_MS, hits });
    return hits;
  } catch {
    return [];
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Reverse geocodes a pinned Tunisian coordinate via Google Geocoding API v4
 * (plus optional SearchDestinations nearby landmark enrichment) to give the
 * buyer a live street/landmark readout and auto-populate governorate/delegation.
 */
export async function reverseGeocodeTunisiaPoint(req: {
  lat: number;
  lng: number;
  includeNearbyLandmarks?: boolean;
}): Promise<ReverseGeocodeResult | null> {
  const env = getServerEnv();
  const apiKey = env.GOOGLE_PLACES_API_KEY ?? env.GOOGLE_MAPS_API_KEY;
  if (!apiKey || env.AI_MODE === "replay") return null;
  if (!inTunisiaBounds(req.lat, req.lng)) return null;

  // Quantize to ~11m grid so tiny sub-pixel jitters hit cache.
  const cacheKey = `${req.lat.toFixed(4)},${req.lng.toFixed(4)}|${req.includeNearbyLandmarks ? "1" : "0"}`;
  const cached = reverseCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.result;

  const url = new URL("https://geocode.googleapis.com/v4/geocode/location");
  url.searchParams.set("location.latitude", req.lat.toFixed(6));
  url.searchParams.set("location.longitude", req.lng.toFixed(6));
  url.searchParams.set("languageCode", "fr");
  url.searchParams.set("regionCode", "TN");

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4_000);

  async function reverseViaPlacesNearby(): Promise<ReverseGeocodeResult | null> {
    try {
      const nearbyRes = await fetch("https://places.googleapis.com/v1/places:searchNearby", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Goog-Api-Key": apiKey!,
          "X-Goog-FieldMask":
            "places.id,places.displayName,places.formattedAddress,places.shortFormattedAddress,places.addressComponents,places.plusCode",
          "X-Goog-Maps-Solution-ID": GMP_SOLUTION_ID,
        },
        body: JSON.stringify({
          maxResultCount: 3,
          rankPreference: "DISTANCE",
          languageCode: "fr",
          regionCode: "TN",
          locationRestriction: {
            circle: {
              center: { latitude: req.lat, longitude: req.lng },
              radius: 300.0,
            },
          },
        }),
        signal: controller.signal,
      });
      if (!nearbyRes.ok) return null;
      return parseNearbyPlacesAsReverse(await nearbyRes.json().catch(() => null));
    } catch {
      return null;
    }
  }

  try {
    if (geocodingDisabledOnKey) {
      const fallbackResult = await reverseViaPlacesNearby();
      setBounded(reverseCache, cacheKey, { expiresAt: Date.now() + CACHE_TTL_MS, result: fallbackResult });
      return fallbackResult;
    }

    const revPromise = fetch(url.toString(), {
      method: "GET",
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": apiKey,
        "X-Goog-FieldMask":
          "results.placeId,results.formattedAddress,results.addressComponents,results.types,results.granularity,plusCode",
        "X-Goog-Maps-Solution-ID": GMP_SOLUTION_ID,
      },
      signal: controller.signal,
    });

    const destPromise = req.includeNearbyLandmarks
      ? fetch("https://geocode.googleapis.com/v4/geocode/destinations", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Goog-Api-Key": apiKey,
            "X-Goog-FieldMask": "destinations.primary,destinations.landmarks",
            "X-Goog-Maps-Solution-ID": GMP_SOLUTION_ID,
          },
          body: JSON.stringify({
            locationQuery: {
              location: { latitude: req.lat, longitude: req.lng },
            },
            languageCode: "fr",
          }),
          signal: controller.signal,
        }).catch(() => null)
      : Promise.resolve(null);

    const [revRes, destRes] = await Promise.all([revPromise, destPromise]);
    if (!revRes.ok) {
      if (revRes.status === 403) geocodingDisabledOnKey = true;
      if (loggedGeocodingErrorStatus !== revRes.status) {
        loggedGeocodingErrorStatus = revRes.status;
        console.error(
          `[google-geocoding] Reverse geocode HTTP ${revRes.status} — falling back to Places Nearby Search`,
        );
      }
      const fallbackResult = await reverseViaPlacesNearby();
      setBounded(reverseCache, cacheKey, { expiresAt: Date.now() + CACHE_TTL_MS, result: fallbackResult });
      return fallbackResult;
    }

    const revJson = await revRes.json().catch(() => null);
    const destJson = destRes && destRes.ok ? await destRes.json().catch(() => null) : null;
    const result = parseReverseGeocodingResponse(revJson, destJson);
    setBounded(reverseCache, cacheKey, { expiresAt: Date.now() + CACHE_TTL_MS, result });
    return result;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}
