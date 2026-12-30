import { prisma } from "../lib/db";
import { logger } from "../lib/logger";
import { withInventoryLock } from "../lib/inventoryLock";
import { ShopifyService } from "./ShopifyService";

/**
 * A parcel scanned back in at the store (Fittez Shipping > Returns): puts the piece inside it back in stock, once.
 *   - Exchange delivered (Bosta type 30): the customer's OLD piece came back.
 *   - Exchange that failed (Bosta turns it into type 20): the NEW piece came back, the customer kept the old one.
 *   - Customer return pickup (type 25): the pieces of the refund request.
 * It never cancels an order, moves money or emails a customer.
 */
export interface ReturnedParcel { tn: string; ref: string; type: number; phone: string }
export interface ReturnScanResult { st: "done" | "stop"; text: string; order?: string; items?: Array<{ title: string; quantity: number }> }

interface Piece { variantId: string; lineItemId?: string; title: string; quantity: number }

const DEAD = ["REJECTED", "CANCELED", "FAILED"] as const;
const ITEM = "RETURN_SCAN_ITEM_RESTOCKED";
const UNSURE = "RETURN_SCAN_RESTOCK_UNSURE";
const stop = (text: string, order?: string): ReturnScanResult => ({ st: "stop", text, order });

export const orderNumber = (ref: string): string | null => ref.match(/(?<!\w)(\d{4,6})(?!\d)/)?.[1] ?? null;
const last10 = (p: string | null | undefined) => (p ?? "").replace(/\D/g, "").slice(-10);
const exInclude = { items: true, auditLogs: true, inventoryTx: true } as const;
const reInclude = { items: true, auditLogs: true } as const;

function merge(list: Piece[]): Piece[] {
  const out: Piece[] = [];
  for (const p of list) {
    if (p.quantity <= 0) continue;
    const same = out.find((x) => x.variantId === p.variantId);
    if (same) same.quantity += p.quantity;
    else out.push({ ...p });
  }
  return out;
}

export class ReturnScanService {
  constructor(private shopify: ShopifyService, private storeId: string, private locationId: string) {}

  async returned(parcel: ReturnedParcel): Promise<ReturnScanResult> {
    const found = await this.find(parcel);
    if ("st" in found) return found;
    try {
      return await withInventoryLock(`return-scan:${found.id}`, found.id, 120000, () => this.restock(parcel, found));
    } catch (err) {
      if ((err as Error).name === "InventoryLockError") return stop("This request is being handled right now. Scan it again in a minute.");
      throw err;
    }
  }

  /** The request this parcel belongs to. Tracking number first, then the reference, the order number, and the phone. Never a guess between two. */
  private async find(p: ReturnedParcel): Promise<{ kind: "exchange" | "refund"; id: string } | ReturnScanResult> {
    const ex = (where: object) => prisma.exchangeRequest.findMany({ where: { storeId: this.storeId, ...where }, select: { id: true, customerPhone: true, bostaTrackingNumber: true }, take: 50 });
    const sure = await ex({ OR: [{ bostaTrackingNumber: p.tn }, { bostaShipments: { some: { bostaTrackingNumber: p.tn } } }, ...(p.ref ? [{ businessReference: p.ref }] : [])] });
    if (sure.length === 1) return { kind: "exchange", id: sure[0].id };
    if (sure.length > 1) return stop("Two exchange requests have this tracking number. Put the piece back in stock by hand.");

    // Scanned before: the same parcel must find the same request again.
    const before = await prisma.auditLog.findFirst({ where: { action: ITEM, metadata: { path: ["tn"], equals: p.tn } } });
    if (before?.exchangeRequestId) return { kind: "exchange", id: before.exchangeRequestId };
    if (before?.refundRequestId) return { kind: "refund", id: before.refundRequestId };

    const open = { status: { notIn: [...DEAD] }, auditLogs: { none: { action: { in: [ITEM, "RETURN_RESTOCKED"] } } } };
    const re = (where: object) => prisma.refundRequest.findMany({ where: { storeId: this.storeId, ...open, ...where }, select: { id: true, customerPhone: true }, take: 50 });
    const no = orderNumber(p.ref);
    const steps: object[] = [];
    if (no) steps.push({ shopifyOrderName: { in: [no, "#" + no] } });
    const phone = last10(p.phone);
    if (!no && phone.length === 10) steps.push({ customerPhone: { contains: phone.slice(-4) } });
    for (const where of steps) {
      const byPhone = "customerPhone" in where;
      const hits: Array<{ kind: "exchange" | "refund"; id: string }> = [];
      for (const e of await ex({ ...open, ...where })) if (!byPhone || (last10(e.customerPhone) === phone && !e.bostaTrackingNumber)) hits.push({ kind: "exchange", id: e.id });
      if (p.type === 25) for (const r of await re(where)) if (!byPhone || last10(r.customerPhone) === phone) hits.push({ kind: "refund", id: r.id });
      if (hits.length === 1) return hits[0];
      if (hits.length > 1) return stop("This customer has more than one open request. Put the piece back in stock by hand.");
    }
    return stop("No open exchange or refund request was found for this parcel. Put the piece back in stock by hand.");
  }

  private async restock(p: ReturnedParcel, at: { kind: "exchange" | "refund"; id: string }): Promise<ReturnScanResult> {
    let order: string, orderId: string, pieces: Piece[], logs: Array<{ action: string; metadata: unknown }>, back: Array<{ variantId: string }>;
    const failed = p.type === 20;
    if (at.kind === "exchange") {
      const e = await prisma.exchangeRequest.findUniqueOrThrow({ where: { id: at.id }, include: exInclude });
      order = e.shopifyOrderName; orderId = e.shopifyOrderId; logs = e.auditLogs;
      if (logs.some((l) => l.action === "EXCHANGE_REQUESTED" && (l.metadata as any)?.testMode === true)) return stop("This is a test request. Stock was not changed.", order);
      if (logs.some((l) => l.action === "RETURN_RESTOCKED")) return { st: "done", text: "Already back in stock.", order };
      back = e.inventoryTx.filter((t) => t.quantityDelta > 0).map((t) => ({ variantId: t.shopifyVariantId }));
      if (failed) {
        // The exact pieces this app took out of stock for the exchange.
        pieces = e.inventoryTx.filter((t) => t.quantityDelta < 0).map((t) => {
          const i = e.items.find((x) => x.replacementVariantId === t.shopifyVariantId);
          return { variantId: t.shopifyVariantId, title: i ? `${i.replacementProductTitle} ${i.replacementVariantTitle}` : "New piece", quantity: -t.quantityDelta };
        });
        if (!pieces.length) return stop("The exchange was not delivered, and its new piece was never taken out of stock by the app. Check the stock by hand.", order);
      } else pieces = e.items.map((i) => ({ variantId: i.originalVariantId, lineItemId: i.originalLineItemId, title: `${i.originalProductTitle} ${i.originalVariantTitle}`, quantity: i.originalQuantity }));
    } else {
      const r = await prisma.refundRequest.findUniqueOrThrow({ where: { id: at.id }, include: reInclude });
      order = r.shopifyOrderName; orderId = r.shopifyOrderId; logs = r.auditLogs; back = [];
      pieces = r.items.map((i) => ({ variantId: i.shopifyVariantId, lineItemId: i.lineItemId, title: `${i.productTitle} ${i.variantTitle}`, quantity: i.quantity }));
    }
    if (logs.some((l) => l.action === UNSURE)) return stop("Shopify did not confirm this one earlier. Check the stock of the piece by hand.", order);
    for (const l of logs) if (l.action === ITEM) back.push({ variantId: String((l.metadata as any)?.variantId) });

    // Pieces already put back by a refund made inside Shopify are not added again.
    if (!failed) {
      const inShopify = await this.shopify.getRestockedQuantities(orderId);
      for (const x of pieces) if (x.lineItemId && inShopify[x.lineItemId]) x.quantity -= inShopify[x.lineItemId];
    }
    const todo = merge(pieces).filter((x) => !back.some((b) => b.variantId === x.variantId));
    if (!todo.length) return { st: "done", text: "Already back in stock.", order };

    const link = at.kind === "exchange" ? { exchangeRequestId: at.id } : { refundRequestId: at.id };
    const log = (action: string, metadata: object) => prisma.auditLog.create({ data: { action, actorType: "SYSTEM", ...link, metadata: { tn: p.tn, ...metadata } } });
    const did: Piece[] = [];
    for (const x of todo) {
      const info = await this.shopify.getSingleVariantAvailability(x.variantId, this.locationId);
      if (!info?.inventoryItemId) return stop(`${x.title} is no longer in Shopify. Check the stock by hand.`, order);
      let r;
      try {
        r = await this.shopify.deductInventory({ inventoryItemId: info.inventoryItemId, locationId: this.locationId, delta: x.quantity, reason: "restock" });
      } catch (err: any) {
        // No clear answer: Shopify may have added it. Never add it twice.
        const code = err?.response?.status;
        if (err?.isAxiosError && (!code || code >= 500)) {
          await log(UNSURE, { variantId: x.variantId, quantity: x.quantity });
          return stop(`Shopify did not confirm the stock of ${x.title}. Check it by hand.`, order);
        }
        throw err;
      }
      if (!r.success) return stop(`Shopify did not add ${x.title} to stock. Add it by hand.`, order);
      await log(ITEM, { variantId: x.variantId, quantity: x.quantity });
      if (at.kind === "exchange") {
        await prisma.inventoryTransaction.create({
          data: { exchangeRequestId: at.id, shopifyVariantId: x.variantId, shopifyInventoryItemId: info.inventoryItemId, shopifyLocationId: this.locationId, quantityDelta: x.quantity,
            reason: failed ? "Exchange Not Delivered Restock" : "Exchange Return Restock", bostaTrackingNumber: p.tn, shopifyResponseSnapshot: r.rawResponse as any },
        });
      }
      did.push(x);
    }
    if (at.kind === "exchange") {
      await prisma.exchangeRequest.update({ where: { id: at.id }, data: { returnStatus: "RETURNED_TO_BUSINESS", auditLogs: { create: { action: "RETURN_RESTOCKED", actorType: "SYSTEM", metadata: { tn: p.tn, by: "fittez-shipping", failed } } } } });
    }
    logger.info({ kind: at.kind, id: at.id, pieces: did.length }, "return_scan_restocked");
    const names = did.map((x) => `${x.title.replace(/ Default Title$/, "")}${x.quantity > 1 ? ` x${x.quantity}` : ""}`).join(" + ");
    return { st: "done", order, text: failed ? `The exchange was not delivered. The new piece is back in stock: ${names}.` : `Back in stock: ${names}.`, items: did.map((x) => ({ title: x.title, quantity: x.quantity })) };
  }
}
