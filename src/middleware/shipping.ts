// Fittez Shipping asks this app to put a returned piece back in stock. Every request carries a fresh badge signed by Fittez Shipping.
// Its public key is read from Fittez Shipping itself over HTTPS, so there is no shared secret to store here.
import crypto from "crypto";
import axios from "axios";
import { Request } from "express";

const URL_ = (process.env.SHIPPING_URL || "https://fittez-shipping-production.up.railway.app").replace(/\/$/, "");
let key: crypto.KeyObject | null = null;
let readAt = 0;
const used = new Map<string, number>();

async function readKey(): Promise<void> {
  if (Date.now() - readAt < 30e3) return; // a wrong badge cannot make us ask again and again
  readAt = Date.now();
  const res = await axios.get(URL_ + "/link-key", { timeout: 10000, maxRedirects: 0 });
  key = crypto.createPublicKey({ key: Buffer.from(String(res.data?.key), "base64"), format: "der", type: "spki" });
}

/** The signed content of the request, or null when it did not come from Fittez Shipping. */
export async function shippingBadge(req: Request): Promise<Record<string, unknown> | null> {
  const [p, sig] = String(req.headers?.["x-shipping"] || "").split(".");
  if (!p || !sig) return null;
  const ok = () => {
    try { return !!key && crypto.verify(null, Buffer.from(p), key, Buffer.from(sig, "base64url")); } catch { return false; }
  };
  if (!ok()) {
    await readKey().catch(() => undefined);
    if (!ok()) return null;
  }
  try {
    const b = JSON.parse(Buffer.from(p, "base64url").toString("utf8"));
    const now = Date.now();
    if (b.aud !== "returns" || b.m !== req.method || b.u !== req.originalUrl || !(Math.abs(now - b.t) < 60e3) || !b.n || used.has(b.n)) return null;
    for (const [k, t] of used) if (now - t > 180e3) used.delete(k);
    used.set(b.n, now);
    return b.d && typeof b.d === "object" ? b.d : null;
  } catch {
    return null;
  }
}
