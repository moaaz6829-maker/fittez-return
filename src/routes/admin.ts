import { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { v4 as uuidv4 } from "uuid";
import { prisma } from "../lib/db";
import { getShopifyServiceForRequest, getBostaService } from "../lib/shopifyContext";
import { ExchangeService } from "../services/ExchangeService";
import { ShopifyService } from "../services/ShopifyService";
import { sendRefundFinalized } from "../services/EmailService";
import { requireAdmin } from "../middleware/requireAdmin";

const router = Router();

// All admin routes require an authenticated Shopify Embedded App admin
// session (Section 6/39: "Only Admin users can enable/disable Test Mode").
router.use(requireAdmin);

/**
 * Express 4 does not catch a rejected promise thrown inside an async route
 * handler -- it becomes an unhandled rejection and crashes the whole
 * process (this is exactly what happened the first time a store had no
 * Settings row yet: `findUniqueOrThrow` rejected, nothing caught it, and
 * the Node process exited). Wrapping every async handler below in this
 * forwards any rejection to Express's error-handling middleware instead
 * (see the generic error handler in server.ts), so a bug in one request
 * returns a 500 to that one request instead of taking the server down.
 */
function asyncHandler(
  handler: (req: Request, res: Response, next: NextFunction) => Promise<unknown>
) {
  return (req: Request, res: Response, next: NextFunction) => {
    handler(req, res, next).catch(next);
  };
}


/**
 * The ORIGINAL shipment's tracking number, looked up from the Shopify order
 * (cached for 10 minutes so the dashboard stays fast).
 */
const trackingCache = new Map<string, { v: string | null; t: number }>();
const imageCache = new Map<string, { at: number; url: string | null }>();

/** Product image urls for the dashboard cards (cached 10 min; failures just mean no picture). */
async function lookupImages(shopify: ShopifyService, ids: string[]): Promise<Record<string, string | null>> {
  const now = Date.now();
  const out: Record<string, string | null> = {};
  const missing: string[] = [];
  for (const id of Array.from(new Set(ids.filter(Boolean)))) {
    const c = imageCache.get(id);
    if (c && now - c.at < 10 * 60_000) out[id] = c.url;
    else missing.push(id);
  }
  for (let i = 0; i < missing.length; i += 50) {
    const batch = missing.slice(i, i + 50);
    try {
      const r = await shopify.getProductImages(batch);
      for (const id of batch) {
        const u = r[id] ?? null;
        imageCache.set(id, { at: now, url: u });
        out[id] = u;
      }
    } catch {
      /* no pictures this time */
    }
  }
  return out;
}

async function lookupOriginalTracking(shopify: ShopifyService, orderNames: string[]) {
  const out = new Map<string, string | null>();
  const unique = Array.from(new Set(orderNames));
  const now = Date.now();
  const todo: string[] = [];
  for (const n of unique) {
    const hit = trackingCache.get(n);
    if (hit && now - hit.t < 10 * 60_000) out.set(n, hit.v);
    else todo.push(n);
  }
  for (let i = 0; i < todo.length; i += 5) {
    await Promise.all(
      todo.slice(i, i + 5).map(async (n) => {
        let v: string | null = null;
        try {
          const order = await shopify.getOrderByName(n);
          v = order?.fulfillment?.trackingNumber ?? null;
        } catch {
          v = null;
        }
        trackingCache.set(n, { v, t: Date.now() });
        out.set(n, v);
      })
    );
  }
  return out;
}

/**
 * A store's Settings row is normally created by prisma/seed.ts. That seed
 * runs against whatever SHOPIFY_SHOP was configured at the time, so it's
 * easy for a store to end up with no Settings row yet (e.g. the shop
 * domain used during setup didn't match the real *.myshopify.com domain
 * Shopify actually sends). Rather than hard-failing every admin request
 * for that store, create the same defaults prisma/seed.ts would have, the
 * first time they're needed. Safe to call repeatedly -- a second call
 * just returns the existing row.
 */
async function getOrCreateSettings(storeId: string) {
  const existing = await prisma.settings.findUnique({ where: { storeId } });
  if (existing) return existing;

  return prisma.settings.create({
    data: { storeId },
    // All other fields use the schema's own defaults (testModeEnabled,
    // refundFeeEgp, bostaWebhookHeaderName, inventoryLockLeaseMs, etc).
  });
}

/** GET /api/admin/settings */
router.get(
  "/settings",
  asyncHandler(async (req, res) => {
    const settings = await getOrCreateSettings(req.storeId!);
    // Never return the Bosta API key itself (it isn't stored in this table;
    // it lives only in server env / secret manager).
    return res.json(settings);
  })
);

const updateSettingsSchema = z.object({
  refundFeeEgp: z.number().positive().optional(),
  inventoryLocationId: z.string().optional(),
  bostaBusinessLocationId: z.string().optional(),
  inventoryLockLeaseMs: z.number().int().positive().optional(),
  bostaWebhookHeaderName: z.string().min(1).optional(),
});

/** PATCH /api/admin/settings */
router.patch(
  "/settings",
  asyncHandler(async (req, res) => {
    const parsed = updateSettingsSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Invalid settings payload." });

    await getOrCreateSettings(req.storeId!);

    const updated = await prisma.settings.update({
      where: { storeId: req.storeId! },
      data: parsed.data,
    });

    await prisma.adminAction.create({
      data: {
        storeId: req.storeId!,
        adminId: req.adminId!,
        action: "UPDATE_SETTINGS",
        targetType: "Settings",
        notes: JSON.stringify(parsed.data),
      },
    });

    return res.json(updated);
  })
);

/** POST /api/admin/test-mode  { enabled: boolean } -- Section 6/42/34 */
router.post(
  "/test-mode",
  asyncHandler(async (req, res) => {
    const enabled = Boolean(req.body?.enabled);

    await getOrCreateSettings(req.storeId!);

    const updated = await prisma.settings.update({
      where: { storeId: req.storeId! },
      data: { testModeEnabled: enabled },
    });

    await prisma.adminAction.create({
      data: {
        storeId: req.storeId!,
        adminId: req.adminId!,
        action: enabled ? "TEST_MODE_ENABLED" : "TEST_MODE_DISABLED",
        targetType: "Settings",
      },
    });

    return res.json(updated);
  })
);

/**
 * GET /api/admin/shipping-rates
 *
 * Lists every governorate and the exchange fee of the zone it currently
 * belongs to (Section 20: governorate -> zone -> fee mapping, seeded by
 * prisma/seed.ts). Several governorates can share one zone/fee; this
 * endpoint returns the flattened per-governorate view the dashboard
 * displays, while PATCHing a fee actually updates the shared zone (see
 * the PATCH route below).
 */
router.get(
  "/shipping-rates",
  asyncHandler(async (req, res) => {
    const rates = await prisma.shippingRate.findMany({
      where: { zone: { storeId: req.storeId! } },
      include: { zone: true },
      orderBy: { governorateName: "asc" },
    });
    return res.json(rates);
  })
);

const updateZoneFeeSchema = z.object({
  exchangeFeeEgp: z.number().positive(),
});

/**
 * PATCH /api/admin/shipping-zones/:zoneId  { exchangeFeeEgp }
 *
 * Updates a zone's exchange fee. Because governorates are grouped into
 * zones (not given a fee individually), this changes the fee for every
 * governorate currently mapped to this zone -- the dashboard surfaces
 * that explicitly rather than silently.
 */
router.patch(
  "/shipping-zones/:zoneId",
  asyncHandler(async (req, res) => {
    const parsed = updateZoneFeeSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Invalid fee." });

    const zone = await prisma.shippingZone.findUnique({ where: { id: req.params.zoneId } });
    if (!zone || zone.storeId !== req.storeId) {
      return res.status(404).json({ error: "Shipping zone not found." });
    }

    const updated = await prisma.shippingZone.update({
      where: { id: req.params.zoneId },
      data: { exchangeFeeEgp: parsed.data.exchangeFeeEgp },
    });

    await prisma.adminAction.create({
      data: {
        storeId: req.storeId!,
        adminId: req.adminId!,
        action: "UPDATE_SHIPPING_ZONE_FEE",
        targetType: "Settings",
        targetId: updated.id,
        notes: JSON.stringify(parsed.data),
      },
    });

    return res.json(updated);
  })
);

/** POST /api/admin/bosta/test-connection -- Section 43, must NOT create a shipment. */
router.post(
  "/bosta/test-connection",
  asyncHandler(async (_req, res) => {
    const bosta = getBostaService();
    const result = await bosta.testConnection();
    return res.json(result);
  })
);

/** GET /api/admin/refunds -- dashboard list */
router.get(
  "/refunds",
  asyncHandler(async (req, res) => {
    const refunds = await prisma.refundRequest.findMany({
      where: { storeId: req.storeId! },
      include: { items: true },
      orderBy: { createdAt: "desc" },
      take: 500,
    });
    const tracking = await lookupOriginalTracking(
      getShopifyServiceForRequest(req),
      refunds.map((r) => r.shopifyOrderName)
    );
    const images = await lookupImages(
      getShopifyServiceForRequest(req),
      refunds.flatMap((r) => r.items.map((i) => i.shopifyProductId))
    );
    return res.json(
      refunds.map((r) => ({
        ...r,
        originalTracking: tracking.get(r.shopifyOrderName) ?? null,
        items: r.items.map((i) => ({ ...i, imageUrl: images[i.shopifyProductId] ?? null })),
      }))
    );
  })
);

const refundActionSchema = z.object({
  action: z.enum(["APPROVE", "REJECT", "MARK_REFUNDED", "MARK_COMPLETED"]),
  notes: z.string().max(1000).optional(),
  proofImage: z.string().max(3_000_000).optional(),
});

/** POST /api/admin/refunds/:id/action */
router.post(
  "/refunds/:id/action",
  asyncHandler(async (req, res) => {
    const parsed = refundActionSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Invalid action." });

    const statusMap: Record<string, string> = {
      APPROVE: "APPROVED",
      REJECT: "REJECTED",
      MARK_REFUNDED: "REFUNDED",
      MARK_COMPLETED: "COMPLETED",
    };

    const existing = await prisma.refundRequest.findUnique({ where: { id: req.params.id }, include: { items: true } });
    if (!existing || existing.storeId !== req.storeId) return res.status(404).json({ error: "Refund request not found." });

    const updated = await prisma.refundRequest.update({
      where: { id: req.params.id },
      data: {
        status: statusMap[parsed.data.action] as any,
        adminNotes: parsed.data.notes,
      },
    });

    await prisma.adminAction.create({
      data: {
        storeId: req.storeId!,
        adminId: req.adminId!,
        action: parsed.data.action,
        targetType: "RefundRequest",
        targetId: updated.id,
        notes: parsed.data.notes,
      },
    });

    if (parsed.data.action === "MARK_REFUNDED" && existing.status !== "REFUNDED") {
      const send = async () => {
        let images: Record<string, string | null> = {};
        try {
          images = await getShopifyServiceForRequest(req).getProductImages(existing.items.map((i) => i.shopifyProductId));
        } catch {
          images = {};
        }
        await sendRefundFinalized({
          customerEmail: existing.customerEmail,
          customerName: existing.customerName,
          orderName: existing.shopifyOrderName,
          items: existing.items.map((i) => ({
            title: i.productTitle,
            variant: i.variantTitle,
            quantity: i.quantity,
            lineTotal: Number(i.lineTotal),
            imageUrl: images[i.shopifyProductId] ?? null,
          })),
          subtotal: Number(existing.subtotal),
          fee: Number(existing.refundFee),
          finalAmount: Number(existing.finalRefundAmount),
          proofImageDataUrl: parsed.data.proofImage ?? null,
        });
      };
      void send().catch(() => undefined);
    }

    return res.json(updated);
  })
);

/** GET /api/admin/exchanges -- dashboard list */
router.get(
  "/exchanges",
  asyncHandler(async (req, res) => {
    const exchanges = await prisma.exchangeRequest.findMany({
      where: { storeId: req.storeId! },
      include: { items: true },
      orderBy: { createdAt: "desc" },
      take: 500,
    });
    const missing = exchanges.filter((e) => !e.originalTrackingNumber).map((e) => e.shopifyOrderName);
    const tracking = await lookupOriginalTracking(getShopifyServiceForRequest(req), missing);
    const images = await lookupImages(
      getShopifyServiceForRequest(req),
      exchanges.flatMap((e) => e.items.flatMap((i) => [i.originalProductId, i.replacementProductId]))
    );
    return res.json(
      exchanges.map((e) => ({
        ...e,
        originalTracking: e.originalTrackingNumber ?? tracking.get(e.shopifyOrderName) ?? null,
        items: e.items.map((i) => ({
          ...i,
          originalImageUrl: images[i.originalProductId] ?? null,
          replacementImageUrl: images[i.replacementProductId] ?? null,
        })),
      }))
    );
  })
);

/** GET /api/admin/orders/lookup?orderNumber=1234 -- every line item of the order, nothing filtered. */
router.get(
  "/orders/lookup",
  asyncHandler(async (req, res) => {
    const orderNumber = String(req.query.orderNumber ?? "").trim();
    if (!orderNumber) return res.status(400).json({ error: "Enter an order number." });
    const order = await getShopifyServiceForRequest(req).getOrderByName(orderNumber);
    if (!order) return res.status(404).json({ error: "Order not found." });
    return res.json({
      orderName: order.orderName,
      customerName: order.customerName,
      customerPhone: order.customerPhoneE164 ?? null,
      governorate: order.shippingAddress?.province ?? null,
      items: order.lineItems.map((li) => ({
        lineItemId: li.lineItemId,
        productId: li.productId,
        variantId: li.variantId,
        productTitle: li.productTitle,
        variantTitle: li.variantTitle,
        quantity: li.quantity,
        price: li.price,
        onSale: Number(li.compareAtPrice ?? 0) > 0,
      })),
    });
  })
);

const adminCreateSchema = z.object({
  orderNumber: z.string().min(1).max(20),
  phone: z.string().max(30).optional(),
  items: z
    .array(
      z.object({
        originalLineItemId: z.string().min(1),
        originalQuantity: z.number().int().min(1),
        replacementProductId: z.string().min(1),
        replacementVariantId: z.string().min(1),
        replacementQuantity: z.number().int().min(1),
      })
    )
    .min(1),
  refundMethod: z.enum(["E_WALLET", "INSTAPAY"]).optional(),
  refundMobile: z.string().max(30).optional(),
});

/**
 * POST /api/admin/exchanges/create
 * Admin-created exchange: order number + mobile. Skips EVERY customer rule
 * (3-day window, delivered check, sale items, open request, quantity left).
 */
router.post(
  "/exchanges/create",
  asyncHandler(async (req, res) => {
    const parsed = adminCreateSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Please fill the order number and pick the items." });
    const settings = await getOrCreateSettings(req.storeId!);
    if (!settings.inventoryLocationId) {
      return res.status(500).json({ error: "Inventory location not configured." });
    }
    const shopify = getShopifyServiceForRequest(req);
    let order = await shopify.getOrderByName(parsed.data.orderNumber);
    if (!order) return res.status(404).json({ error: "Order not found." });
    const digits = (parsed.data.phone ?? "").replace(/\D/g, "");
    if (digits.length >= 10) {
      const e164 = digits.startsWith("20") ? "+" + digits : digits.startsWith("0") ? "+20" + digits.slice(1) : "+20" + digits;
      order = { ...order, customerPhoneE164: e164 };
    }
    const service = new ExchangeService(shopify, getBostaService());
    try {
      const result = await service.createExchange({
        storeId: req.storeId!,
        order,
        testModeEnabled: settings.testModeEnabled,
        idempotencyKey: uuidv4(),
        items: parsed.data.items,
        refundMethod: parsed.data.refundMethod,
        refundMobile: parsed.data.refundMobile,
        inventoryLocationId: settings.inventoryLocationId,
        inventoryLockLeaseMs: settings.inventoryLockLeaseMs,
        adminOverride: true,
      });
      await prisma.adminAction.create({
        data: {
          storeId: req.storeId!,
          adminId: req.adminId!,
          action: "ADMIN_CREATE_EXCHANGE",
          targetType: "ExchangeRequest",
          targetId: result.id,
          notes: parsed.data.orderNumber,
        },
      });
      return res.json(result);
    } catch (err) {
      return res.status(422).json({ error: (err as Error).message });
    }
  })
);

const trackingSchema = z.object({ trackingNumber: z.string().trim().max(60).optional() });

/** Loads the exchange for this store or answers 404. */
async function ownedExchange(req: Request, res: Response) {
  const ex = await prisma.exchangeRequest.findUnique({ where: { id: req.params.id } });
  if (!ex || ex.storeId !== req.storeId) {
    res.status(404).json({ error: "Exchange request not found." });
    return null;
  }
  return ex;
}

async function logAdmin(req: Request, action: string, notes?: string) {
  await prisma.adminAction.create({
    data: {
      storeId: req.storeId!,
      adminId: req.adminId!,
      action,
      targetType: "ExchangeRequest",
      targetId: req.params.id,
      notes,
    },
  });
}

/** POST /api/admin/exchanges/:id/approve  { trackingNumber? } -- stock check + stock deduction + approval email. */
router.post(
  "/exchanges/:id/approve",
  asyncHandler(async (req, res) => {
    const parsed = trackingSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "Invalid tracking number." });
    const settings = await getOrCreateSettings(req.storeId!);
    if (!settings.inventoryLocationId) {
      return res.status(500).json({ error: "Inventory location not configured." });
    }
    if (!(await ownedExchange(req, res))) return;

    const service = new ExchangeService(getShopifyServiceForRequest(req));
    try {
      const result = await service.approveExchange(
        req.params.id,
        { inventoryLocationId: settings.inventoryLocationId, inventoryLockLeaseMs: settings.inventoryLockLeaseMs },
        { trackingNumber: parsed.data.trackingNumber }
      );
      await logAdmin(req, "APPROVE_EXCHANGE");
      return res.json(result);
    } catch (err) {
      return res.status(422).json({ error: (err as Error).message });
    }
  })
);

/** POST /api/admin/exchanges/:id/reject  { notes? } */
router.post(
  "/exchanges/:id/reject",
  asyncHandler(async (req, res) => {
    if (!(await ownedExchange(req, res))) return;
    const service = new ExchangeService(getShopifyServiceForRequest(req));
    const notes = typeof req.body?.notes === "string" ? req.body.notes.slice(0, 1000) : undefined;
    try {
      const result = await service.rejectExchange(req.params.id, notes);
      await logAdmin(req, "REJECT_EXCHANGE", notes);
      return res.json(result);
    } catch (err) {
      return res.status(422).json({ error: (err as Error).message });
    }
  })
);

/** POST /api/admin/exchanges/:id/out-for-delivery  { trackingNumber? } -- status + email #2. */
router.post(
  "/exchanges/:id/out-for-delivery",
  asyncHandler(async (req, res) => {
    const parsed = trackingSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "Invalid tracking number." });
    if (!(await ownedExchange(req, res))) return;
    const service = new ExchangeService(getShopifyServiceForRequest(req));
    try {
      const result = await service.markOutForDelivery(req.params.id, parsed.data.trackingNumber);
      await logAdmin(req, "EXCHANGE_OUT_FOR_DELIVERY");
      return res.json(result);
    } catch (err) {
      return res.status(422).json({ error: (err as Error).message });
    }
  })
);

/** POST /api/admin/exchanges/:id/delivered -- status + email #3. */
router.post(
  "/exchanges/:id/delivered",
  asyncHandler(async (req, res) => {
    if (!(await ownedExchange(req, res))) return;
    const service = new ExchangeService(getShopifyServiceForRequest(req));
    try {
      const result = await service.markDelivered(req.params.id);
      await logAdmin(req, "EXCHANGE_DELIVERED");
      return res.json(result);
    } catch (err) {
      return res.status(422).json({ error: (err as Error).message });
    }
  })
);

/** POST /api/admin/exchanges/:id/tracking  { trackingNumber } */
router.post(
  "/exchanges/:id/tracking",
  asyncHandler(async (req, res) => {
    const parsed = trackingSchema.safeParse(req.body ?? {});
    if (!parsed.success || !parsed.data.trackingNumber) {
      return res.status(400).json({ error: "Tracking number is required." });
    }
    if (!(await ownedExchange(req, res))) return;
    const service = new ExchangeService(getShopifyServiceForRequest(req));
    const result = await service.setTracking(req.params.id, parsed.data.trackingNumber);
    await logAdmin(req, "EXCHANGE_TRACKING_UPDATED");
    return res.json(result);
  })
);

const resolveAmbiguousSchema = z.discriminatedUnion("outcome", [
  z.object({
    outcome: z.literal("SHIPMENT_EXISTS"),
    bostaShipmentId: z.string().min(1),
    bostaTrackingNumber: z.string().min(1),
  }),
  z.object({ outcome: z.literal("SHIPMENT_NOT_CREATED") }),
]);

/**
 * POST /api/admin/exchanges/:id/resolve-ambiguous
 *
 * For requests in BOSTA_CREATION_AMBIGUOUS. Per Bosta API verification,
 * there is no confirmed endpoint to search Bosta by reference, so this
 * can only be resolved by an admin manually checking the Bosta Dashboard
 * and telling FITTEZ what they found.
 */
router.post(
  "/exchanges/:id/resolve-ambiguous",
  asyncHandler(async (req, res) => {
    const parsed = resolveAmbiguousSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Invalid resolution payload." });

    const settings = await getOrCreateSettings(req.storeId!);
    if (!settings.inventoryLocationId) {
      return res.status(500).json({ error: "Inventory location not configured." });
    }

    const shopify = getShopifyServiceForRequest(req);
    const bosta = getBostaService();
    const service = new ExchangeService(shopify, bosta);

    try {
      const result = await service.resolveAmbiguousBostaCreation(req.params.id, parsed.data, {
        shopify,
        inventoryLocationId: settings.inventoryLocationId,
        inventoryLockLeaseMs: settings.inventoryLockLeaseMs,
      });

      await prisma.adminAction.create({
        data: {
          storeId: req.storeId!,
          adminId: req.adminId!,
          action: "RESOLVE_AMBIGUOUS_BOSTA_CREATION",
          targetType: "ExchangeRequest",
          targetId: req.params.id,
          notes: JSON.stringify(parsed.data),
        },
      });

      return res.json(result);
    } catch (err) {
      return res.status(422).json({ error: (err as Error).message });
    }
  })
);

/** POST /api/admin/inventory/retry  { exchangeRequestId } -- Section 39/30 */
router.post(
  "/inventory/retry",
  asyncHandler(async (req, res) => {
    const exchangeRequestId = req.body?.exchangeRequestId as string | undefined;
    if (!exchangeRequestId) return res.status(400).json({ error: "exchangeRequestId is required." });

    const settings = await getOrCreateSettings(req.storeId!);
    if (!settings.inventoryLocationId) {
      return res.status(500).json({ error: "Inventory location not configured." });
    }

    const shopify = getShopifyServiceForRequest(req);
    const bosta = getBostaService();
    const service = new ExchangeService(shopify, bosta);

    try {
      const result = await service.retryInventorySync(exchangeRequestId, settings.inventoryLocationId);
      await prisma.adminAction.create({
        data: {
          storeId: req.storeId!,
          adminId: req.adminId!,
          action: "RETRY_INVENTORY",
          targetType: "ExchangeRequest",
          targetId: exchangeRequestId,
        },
      });
      return res.json(result);
    } catch (err) {
      return res.status(422).json({ error: (err as Error).message });
    }
  })
);

export default router;
