import { Router } from "express";
import { prisma } from "../lib/db";
import { shippingBadge } from "../middleware/shipping";
import { ShopifyService } from "../services/ShopifyService";
import { ReturnScanService } from "../services/ReturnScanService";

const router = Router();

/** POST /api/shipping/returned -- Fittez Shipping scanned an exchange or a customer return back in. */
router.post("/returned", async (req, res) => {
  try {
    const d = await shippingBadge(req);
    if (!d) return res.status(401).json({ error: "Only for Fittez Shipping." });
    const text = (v: unknown) => String(v ?? "").trim().slice(0, 100);
    const parcel = { tn: text(d.tn), ref: text(d.ref), type: Number(d.type), phone: text(d.phone) };
    if (!/^\d{6,15}$/.test(parcel.tn) || ![20, 25, 30].includes(parcel.type)) return res.status(400).json({ error: "Not an exchange or a customer return." });
    const store = await prisma.store.findUnique({ where: { shopDomain: process.env.SHOPIFY_SHOP ?? "" } });
    const settings = store && (await prisma.settings.findUnique({ where: { storeId: store.id } }));
    if (!store?.isActive || !settings?.inventoryLocationId) return res.status(500).json({ error: "Inventory location not configured." });
    const service = new ReturnScanService(new ShopifyService(store.shopDomain, store.accessToken), store.id, settings.inventoryLocationId);
    return res.json(await service.returned(parcel));
  } catch (err) {
    req.log?.error({ err: (err as Error).message }, "return_scan_failed");
    return res.status(500).json({ error: "Could not put the piece back in stock." });
  }
});

export default router;
