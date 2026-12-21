import axios, { AxiosInstance } from "axios";
import crypto from "crypto";
import { logger } from "../lib/logger";

/**
 * Bosta integration. Endpoint, auth header (raw key, no "Bearer"), exchange
 * type code 30 and the webhook trust model are verified against Bosta's docs.
 * The receiver / dropOffAddress / cod shapes are isolated in
 * buildExchangeDeliveryPayload so they can be corrected in one place.
 * Bosta has no field linking an exchange to the original shipment, and no
 * confirmed search-by-reference endpoint, so retry safety lives in FITTEZ's DB.
 */

export const BOSTA_EXCHANGE_TYPE_CODE = 30;

/** Public Bosta tracking page the customer can open from the email. */
export function bostaTrackingUrl(trackingNumber: string): string {
  return `https://bosta.co/ar-eg/tracking-shipments?shipment-number=${encodeURIComponent(trackingNumber)}`;
}
const BOSTA_EXCHANGE_ENDPOINT = "/deliveries?apiVersion=1";
export const BOSTA_WEBHOOK_SOURCE_IPS = ["34.89.199.241", "35.246.223.19"];

export interface CreateExchangeParams {
  businessReference: string;
  businessLocationId?: string;
  receiver: { firstName: string; lastName: string; phone: string; email?: string };
  dropOffAddress: { city: string; firstLine: string; districtName?: string; districtId?: string };
  cod: number;
  packageDescription: string;
  itemsCount: number;
  packageType?: "SMALL" | "MEDIUM" | "LARGE" | "Light Bulky" | "Heavy Bulky";
  pickupAddress?: { city: string; firstLine: string };
  /** Product photo URLs (1-10). When present the package may be opened by the customer. */
  deliveryImages?: string[];
  notes?: string;
}

export interface CreateExchangeResult {
  bostaShipmentId: string;
  bostaTrackingNumber: string;
  rawResponse: unknown;
}

export function buildExchangeDeliveryPayload(params: CreateExchangeParams) {
  return {
    type: BOSTA_EXCHANGE_TYPE_CODE,
    businessReference: params.businessReference,
    businessLocationId: params.businessLocationId,
    dropOffAddress: params.dropOffAddress,
    receiver: params.receiver,
    cod: params.cod,
    notes: params.notes,
    ...(params.pickupAddress ? { pickupAddress: params.pickupAddress } : {}),
    // Per-delivery webhook (Bosta docs: webhookUrl + webhookCustomHeaders), so no dashboard setup is needed.
    ...(process.env.BOSTA_WEBHOOK_SECRET
      ? {
          webhookUrl: process.env.BOSTA_WEBHOOK_URL ?? "https://returns.fittez.com/api/bosta/webhook",
          webhookCustomHeaders: { "X-Fittez-Webhook-Secret": process.env.BOSTA_WEBHOOK_SECRET },
        }
      : {}),
    ...(params.deliveryImages && params.deliveryImages.length > 0
      ? { allowToOpenPackage: true, deliveryImages: [{ type: "ALLOW_TO_OPEN_THE_PACKAGE", images: params.deliveryImages.slice(0, 10) }] }
      : {}),
    specs: {
      packageType: "Parcel",
      size: "SMALL",
      packageDetails: {
        description: params.packageDescription,
        itemsCount: params.itemsCount,
      },
    },
  };
}

export class BostaService {
  private client: AxiosInstance;

  constructor(apiKey: string, baseUrl: string) {
    this.client = axios.create({
      baseURL: baseUrl,
      headers: { Authorization: apiKey, "Content-Type": "application/json" },
      timeout: 20000,
    });
  }

  async testConnection(): Promise<{ ok: boolean; detail?: string }> {
    try {
      await this.client.get("/pickup-locations");
      return { ok: true };
    } catch (err) {
      logger.error({ err: (err as Error).message }, "bosta_connection_test_failed");
      return { ok: false, detail: "Unable to authenticate with Bosta" };
    }
  }

  /** Bosta needs a district: look up the city + district ids from Bosta's own lists. */
  private async resolveDropOff(addr: CreateExchangeParams["dropOffAddress"]): Promise<CreateExchangeParams["dropOffAddress"]> {
    if (addr.districtId || !addr.districtName) return addr;
    const norm = (s: unknown) => String(s ?? "").toLowerCase().replace(/[^a-z0-9\u0600-\u06ff]/g, "");
    const key = (s: unknown) => norm(s).replace(/6thof|6th|of|city/g, "");
    const pick = (res: any): any[] => {
      const d = res?.data?.data ?? res?.data;
      if (Array.isArray(d)) return d;
      for (const k of ["list", "cities", "districts", "data"]) if (Array.isArray(d?.[k])) return d[k];
      return [];
    };
    const countryId = process.env.BOSTA_COUNTRY_ID ?? "60e4482c7cb7d4bc4849c4d5";
    let cities = pick(await this.client.get("/cities", { params: { countryId } }));
    if (cities.length === 0) cities = pick(await this.client.get("/cities"));
    // Shopify province names -> Bosta city names (Bosta has no "6th of October" or "Helwan" city).
    const CITY_ALIASES: Record<string, string> = {
      "6thofoctober": "giza", "6thofoctobercity": "giza", "october": "giza", "helwan": "cairo",
      "asyut": "assuit", "benisuef": "banisuif", "beheira": "behira", "qalyubia": "elkalioubia",
      "qalubiya": "elkalioubia", "faiyum": "fayoum", "kafrelsheikh": "kafralsheikh", "minya": "menya",
      "alsharqia": "sharqia", "aldakahlia": "dakahlia", "algharbia": "gharbia", "almonufia": "monufia",
    };
    const wantCity = CITY_ALIASES[norm(addr.city)] ?? norm(addr.city);
    const city = cities.find((c: any) => [c.name, c.nameAr, c.code, c.alias, c.otherName].some((v) => norm(v) === wantCity));
    if (!city) {
      logger.error({ wanted: addr.city, sample: cities.slice(0, 40).map((c: any) => c.name ?? c.code) }, "bosta_city_not_found");
      throw new Error("Bosta city not found: " + addr.city);
    }
    const cityId = city._id ?? city.id ?? city.cityId;
    const districts = pick(await this.client.get("/cities/" + cityId + "/districts"));
    const want = norm(addr.districtName);
    const wantKey = key(addr.districtName);
    const names = (d: any) => [d.districtName, d.districtOtherName, d.name];
    const found =
      districts.find((d: any) => names(d).some((n) => norm(n) === want)) ??
      districts.find((d: any) => names(d).some((n) => key(n) !== "" && key(n) === wantKey)) ??
      districts.find((d: any) => names(d).some((n) => key(n) !== "" && wantKey !== "" && (key(n).includes(wantKey) || wantKey.includes(key(n)))));
    if (!found) {
      logger.error({ wanted: addr.districtName, cityId, sample: districts.slice(0, 80).map((d: any) => d.districtName ?? d.name) }, "bosta_district_not_found");
      throw new Error("Bosta district not found: " + addr.districtName);
    }
    const { districtName: _dn, ...rest } = addr;
    return { ...rest, districtId: String(found.districtId ?? found._id ?? found.id) };
  }

  async createExchange(params: CreateExchangeParams): Promise<CreateExchangeResult> {
    const payload = buildExchangeDeliveryPayload({ ...params, dropOffAddress: await this.resolveDropOff(params.dropOffAddress) });

    let res;
    try {
      res = await this.client.post(BOSTA_EXCHANGE_ENDPOINT, payload);
    } catch (err: any) {
      // Log Bosta's own rejection message (never the API key) so a 400 can be
      // diagnosed. The payload contains customer details, so it is not logged.
      logger.error(
        { status: err?.response?.status, bostaResponse: err?.response?.data },
        "bosta_create_exchange_rejected"
      );
      throw err;
    }
    const created = (res.data?.data ?? res.data) as any;

    if (!created?.trackingNumber && !created?._id) {
      logger.error({ rawResponse: res.data }, "bosta_create_exchange_unexpected_response_shape");
      throw new Error("Bosta Exchange creation returned an unexpected response shape");
    }

    return {
      bostaShipmentId: created._id ?? created.id,
      bostaTrackingNumber: created.trackingNumber,
      rawResponse: created,
    };
  }
}

export function isAllowedBostaSourceIp(ip: string | undefined): boolean {
  if (!ip) return false;
  return BOSTA_WEBHOOK_SOURCE_IPS.includes(ip);
}

export function verifyWebhookSharedSecret(
  receivedHeaderValue: string | undefined,
  configuredSecret: string
): boolean {
  if (!receivedHeaderValue || !configuredSecret) return false;
  const received = Buffer.from(receivedHeaderValue);
  const configured = Buffer.from(configuredSecret);
  if (received.length !== configured.length) {
    crypto.timingSafeEqual(Buffer.alloc(configured.length), Buffer.alloc(configured.length));
    return false;
  }
  return crypto.timingSafeEqual(received, configured);
}
