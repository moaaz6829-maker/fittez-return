// Lets the Fittez Office app read this app for the owner. A request is accepted only with a fresh badge signed by the office.
// The key below is the public half: it can check a badge but cannot make one.
import crypto from "crypto";
import { Request } from "express";
const KEY = process.env.OFFICE_PUBLIC_KEY || 'MCowBQYDK2VwAyEAimywyh2kTHxKcI8ttGX21ckXAElhLjpBgLWNXPmKnZo=';
let pub: crypto.KeyObject | null = null; try { pub = crypto.createPublicKey({ key: Buffer.from(KEY, 'base64'), format: 'der', type: 'spki' }); } catch { /* no office */ }
const used = new Map<string, number>();
export function officeBadge(req: Request, aud: string): boolean {
  const [p, sig] = String(req.headers?.["x-office"] || "").split('.'); if (!pub || !p || !sig) return false;
  try {
    if (!crypto.verify(null, Buffer.from(p), pub, Buffer.from(sig, 'base64url'))) return false;
    const b = JSON.parse(Buffer.from(p, 'base64url').toString('utf8')), now = Date.now();
    if (b.aud !== aud || b.m !== req.method || b.u !== req.originalUrl || !(Math.abs(now - b.t) < 60e3) || !b.n || used.has(b.n)) return false;
    for (const [k, t] of used) if (now - t > 180e3) used.delete(k);
    used.set(b.n, now); return true;
  } catch { return false; }
}
