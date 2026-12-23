import { describe, expect, it } from "vitest";
import {
  extractTunisiaAdminFromComponents,
  parseGeocodingAddressResponse,
  parseNearbyPlacesAsReverse,
  parseReverseGeocodingResponse,
} from "@/lib/domain/google-geocoding";
import { nextAction } from "@/lib/domain/slots";
import { buildPinLinkMessage } from "@/lib/pipeline/address";
import { detectManualPinRequest, isLikelyStreetAddressQuery } from "@/lib/pipeline/location-ai";

describe("google geocoding v4 parsers & manual-pin fallback", () => {
  it("extracts Tunisian governorate, delegation, and street from Google addressComponents", () => {
    const admin = extractTunisiaAdminFromComponents(
      [
        { longText: "14", shortText: "14", types: ["street_number"] },
        { longText: "Avenue Hédi Nouira", shortText: "Av. Hédi Nouira", types: ["route"] },
        { longText: "Ennasr 2", shortText: "Ennasr 2", types: ["neighborhood", "political"] },
        { longText: "Gouvernorat de l'Ariana", shortText: "Ariana", types: ["administrative_area_level_1", "political"] },
      ],
      "14 Avenue Hédi Nouira, Ennasr 2, Ariana, Tunisie",
    );
    expect(admin.governorate).toBe("Ariana");
    expect(admin.delegation).toBe("Ennasr");
    expect(admin.streetLabel).toBe("14 Avenue Hédi Nouira");
  });

  it("parses Geocoding v4 forward address results and classifies precision", () => {
    const hits = parseGeocodingAddressResponse({
      results: [
        {
          placeId: "ChIJStreet1",
          formattedAddress: "14 Avenue Habib Bourguiba, Tunis, Tunisie",
          granularity: "ROOFTOP",
          location: { latitude: 36.7995, longitude: 10.1812 },
          types: ["street_address"],
          addressComponents: [
            { longText: "14", types: ["street_number"] },
            { longText: "Avenue Habib Bourguiba", types: ["route"] },
            { longText: "Tunis", types: ["administrative_area_level_1"] },
          ],
        },
        {
          placeId: "ChIJCityOnly",
          formattedAddress: "Sousse, Tunisie",
          granularity: "APPROXIMATE",
          location: { latitude: 35.8256, longitude: 10.6369 },
          types: ["locality", "political"],
        },
        {
          placeId: "ChIJOutside",
          formattedAddress: "Paris, France",
          granularity: "ROOFTOP",
          location: { latitude: 48.8566, longitude: 2.3522 },
          types: ["street_address"],
        },
      ],
    });
    expect(hits).toHaveLength(2);
    expect(hits[0].precision).toBe("street");
    expect(hits[0].governorate).toBe("Tunis");
    expect(hits[0].score).toBeGreaterThanOrEqual(0.88);
    expect(hits[1].precision).toBe("city");
    expect(hits[1].score).toBeLessThan(0.5);
  });

  it("parses Reverse Geocoding v4 + SearchDestinations nearby landmark readout", () => {
    const rev = parseReverseGeocodingResponse(
      {
        plusCode: { compoundCode: "R5QG+8C La Marsa, Tunisie" },
        results: [
          {
            placeId: "ChIJPlus",
            formattedAddress: "R5QG+8C La Marsa, Tunisie",
            types: ["plus_code"],
          },
          {
            placeId: "ChIJStreet",
            formattedAddress: "Rue Taieb Mhiri, La Marsa, Tunis, Tunisie",
            types: ["route"],
            addressComponents: [
              { longText: "Rue Taieb Mhiri", types: ["route"] },
              { longText: "La Marsa", types: ["locality"] },
              { longText: "Tunis", types: ["administrative_area_level_1"] },
            ],
          },
        ],
      },
      {
        destinations: [
          {
            landmarks: [
              {
                place: { displayName: { text: "Café Journal" } },
                relationalDescription: { text: "Près de Café Journal" },
                straightLineDistanceMeters: 42,
              },
            ],
          },
        ],
      },
    );
    expect(rev).not.toBeNull();
    expect(rev?.shortLabel).toBe("Rue Taieb Mhiri");
    expect(rev?.nearbyLandmark).toBe("Près de Café Journal");
    expect(rev?.governorate).toBe("Tunis");
    expect(rev?.delegation).toBe("La Marsa");
    expect(rev?.placeId).toBe("ChIJStreet");
  });

  it("detects explicit buyer requests for the map pin page in Derja, Arabic, French, and English", () => {
    expect(detectManualPinRequest("ab3athli el kharita n7ot el pin")).toBe(true);
    expect(detectManualPinRequest("ma na3rafch repère 9rib")).toBe(true);
    expect(detectManualPinRequest("send me the map please")).toBe(true);
    expect(detectManualPinRequest("donne-moi la carte pour mettre le pin")).toBe(true);
    expect(detectManualPinRequest("ابعثلي الخريطة نحط الموقع")).toBe(true);
    expect(detectManualPinRequest("noskon fi Ennasr 2 ba7dha Cosmitto")).toBe(false);
  });

  it("recognizes Tunisian street addresses and Plus Codes", () => {
    expect(isLikelyStreetAddressQuery("14 Avenue Habib Bourguiba Tunis")).toBe(true);
    expect(isLikelyStreetAddressQuery("tri9 gremda km 4 sfax")).toBe(true);
    expect(isLikelyStreetAddressQuery("8F7G+4M La Marsa")).toBe(true);
    expect(isLikelyStreetAddressQuery("Cosmitto Coffee")).toBe(false);
  });

  it("routes buyers with manualPinRequested or landmark-only descriptions straight to need_pin", () => {
    const base = {
      matchedProductId: "p1",
      size: "L",
      customerName: "Aymen",
      phone: "+21622123456",
    };
    expect(nextAction({ ...base, manualPinRequested: true })).toBe("need_pin");
    expect(nextAction({ ...base, landmarks: [{ name: "Café Journal", relation: "near" }] })).toBe("need_pin");
    expect(nextAction({ ...base, confirmedAddressId: "addr-1" })).toBe("need_summary");
    expect(nextAction({ ...base, pinPending: true })).toBe("awaiting_pin");
  });

  it("produces honest localized manual-pin messages vs exact-match messages", () => {
    const exactDerja = buildPinLinkMessage({
      slots: { buyerLanguage: "derja" },
      landmarkName: "Cosmitto Coffee",
      matchConfidence: "exact",
    });
    const manualDerja = buildPinLinkMessage({
      slots: { buyerLanguage: "derja" },
      landmarkName: "Ariana",
      matchConfidence: "manual",
    });
    const manualEn = buildPinLinkMessage({
      slots: { buyerLanguage: "en" },
      landmarkName: "Tunisia",
      matchConfidence: "manual",
    });
    expect(exactDerja).toContain("Cosmitto Coffee");
    expect(manualDerja).toMatch(/Ma l9itch/i);
    expect(manualEn).toMatch(/couldn't pinpoint/i);
  });

  it("falls back cleanly to Places Nearby Search for live reverse-geocode readouts", () => {
    const rev = parseNearbyPlacesAsReverse({
      places: [
        {
          id: "ChIJMarsa1",
          displayName: { text: "Café Journal" },
          formattedAddress: "17 Av. Ali Balhaouène, Marsa 2070, Tunisie",
          addressComponents: [
            { longText: "17", types: ["street_number"] },
            { longText: "Av. Ali Balhaouène", types: ["route"] },
            { longText: "La Marsa", types: ["locality"] },
            { longText: "Tunis", types: ["administrative_area_level_1"] },
          ],
        },
      ],
    });
    expect(rev).not.toBeNull();
    expect(rev?.shortLabel).toBe("17 Av. Ali Balhaouène");
    expect(rev?.nearbyLandmark).toBe("Near Café Journal");
    expect(rev?.governorate).toBe("Tunis");
    expect(rev?.delegation).toBe("La Marsa");
    expect(rev?.placeId).toBe("ChIJMarsa1");
  });
});
