import axios from "axios";
import { logger } from "../lib/logger";
import { bostaTrackingUrl } from "./BostaService";

/**
 * Customer status emails, sent through Resend's HTTP API.
 * Needs two environment variables on the server:
 *   RESEND_API_KEY  - API key from resend.com
 *   EMAIL_FROM      - e.g. "FITTEZ <orders@fittez.com>" (a domain verified in Resend)
 * If either is missing, emails are skipped (logged) and nothing else breaks.
 * An email failure NEVER blocks an approval or a shipment update.
 */

function esc(v: unknown): string {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export interface EmailAttachment {
  filename: string;
  content: string; // base64
  content_id?: string;
}

export async function sendEmail(
  to: string | null | undefined,
  subject: string,
  html: string,
  attachments?: EmailAttachment[]
): Promise<boolean> {
  const key = process.env.RESEND_API_KEY;
  const from = process.env.EMAIL_FROM;
  if (!to) {
    logger.info("email_skipped_no_recipient");
    return false;
  }
  if (!key || !from) {
    logger.warn("email_skipped_not_configured");
    return false;
  }
  try {
    await axios.post(
      "https://api.resend.com/emails",
      {
        from,
        to: [to],
        reply_to: process.env.EMAIL_REPLY_TO || "support@fittez.com",
        subject,
        html,
        ...(attachments && attachments.length ? { attachments } : {}),
      },
      { headers: { Authorization: `Bearer ${key}` }, timeout: 15000 }
    );
    return true;
  } catch (err: any) {
    logger.error({ status: err?.response?.status, detail: err?.response?.data }, "email_send_failed");
    return false;
  }
}

// Same look as fittez.com and the return form: black page, Barlow Condensed
// headings, white square buttons, thin dividers instead of boxes.
const HEAD = "'Barlow Condensed','Arial Narrow',Arial,Helvetica,sans-serif";
const LOGO_URL = "https://fittez.com/cdn/shop/files/Photoroom_20260319_51906_PM.png?width=600&height=300&crop=center";
const BODY = "Inter,Arial,Helvetica,sans-serif";
const MUTED = "#b3b3b3";
const LINE = "#404040";

function button(label: string, url: string): string {
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:28px 0 0"><tr><td bgcolor="#ffffff" style="background:#ffffff"><a href="${esc(url)}" style="display:inline-block;color:#000000;padding:15px 28px;text-decoration:none;font-family:${HEAD};font-weight:600;font-size:16px;line-height:1.2;text-transform:uppercase">${esc(label)}</a></td></tr></table>`;
}

function navLink(label: string, url: string): string {
  return `<a href="${url}" style="color:${MUTED};text-decoration:none;font-family:${HEAD};font-weight:600;font-size:16px;text-transform:uppercase;padding:0 9px;white-space:nowrap">${label}</a>`;
}

// English-only emails. The Arabic arguments are kept in the signature but are intentionally not rendered.
function layout(titleEn: string, _titleAr: string, bodyEn: string, _bodyAr: string, trackingNumber?: string | null, cta?: { label: string; url: string } | null): string {
  const track = trackingNumber
    ? `${button("Track your shipment", bostaTrackingUrl(trackingNumber))}
       <p style="color:${MUTED};font-size:13px;margin:14px 0 0">Tracking number: <b style="color:#ffffff">${esc(trackingNumber)}</b></p>`
    : "";
  const ctaHtml = cta ? button(cta.label, cta.url) : "";
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark"><style>@import url('https://fonts.googleapis.com/css2?family=Barlow+Condensed:wght@600&family=Inter:wght@400;600&display=swap');</style></head><body style="margin:0;padding:0;background:#000000;font-family:${BODY};color:#ffffff">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#000000" style="background:#000000"><tr><td align="center">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;text-align:left">
    <tr><td align="center" style="padding:14px 20px 0;font-family:${HEAD};font-weight:600;font-size:16px;letter-spacing:.5px;text-transform:uppercase;color:#ffffff">3-day return or swap</td></tr>
    <tr><td align="center" style="padding:6px 20px 0"><a href="https://fittez.com" style="text-decoration:none;color:#ffffff"><img src="${LOGO_URL}" width="200" height="100" alt="FITTEZ" style="display:block;margin:0 auto;border:0;outline:none;color:#ffffff;font-family:${HEAD};font-size:30px;font-weight:600"></a></td></tr>
    <tr><td align="center" style="padding:4px 12px 20px">${navLink("Home", "https://fittez.com")}${navLink("Shop", "https://fittez.com/collections/all")}${navLink("Contact", "https://www.instagram.com/fittez.store")}</td></tr>
    <tr><td style="padding:16px 20px 40px">
      <h1 style="margin:0 0 16px;font-family:${HEAD};font-size:34px;line-height:1.05;font-weight:600;text-transform:uppercase;color:#ffffff">${esc(titleEn)}</h1>
      <div style="font-size:15px;line-height:1.55;color:#ffffff">${bodyEn}</div>
      ${track}${ctaHtml}
    </td></tr>
    <tr><td style="padding:0 20px"><div style="border-top:1px solid #ffffff;padding:18px 0 28px;font-size:12px;line-height:1.6;color:${MUTED}">Questions? Reply to this email.<br>&copy; <a href="https://fittez.com" style="color:${MUTED};text-decoration:none">Fittez Store</a> &nbsp;&middot;&nbsp; <a href="https://instagram.com/fittez.store" style="color:${MUTED};text-decoration:none">Instagram</a> &nbsp;&middot;&nbsp; <a href="https://tiktok.com/@fittez.store" style="color:${MUTED};text-decoration:none">TikTok</a></div></td></tr>
  </table></td></tr></table></body></html>`;
}

export interface ExchangeEmailData {
  customerEmail: string | null;
  customerName: string | null;
  orderName: string;
  trackingNumber?: string | null;
  /** Old item(s) and new item(s) shown as product cards in the approval email. */
  pairs?: ExchangeEmailPair[];
  /** Money summary (all in EGP). */
  money?: ExchangeEmailMoney;
}

export interface ExchangeEmailMoney {
  returnedTotal: number;
  replacementTotal: number;
  fee: number;
  /** Amount the customer pays the courier on delivery (0 = nothing to pay). */
  cod: number;
  /** Amount we send back to the customer (0 = none). */
  credit: number;
  refundMethod?: string | null;
  refundMobile?: string | null;
}

export interface ExchangeEmailPair {
  oldTitle: string;
  oldVariant: string;
  oldQty: number;
  oldImage: string | null;
  newTitle: string;
  newVariant: string;
  newQty: number;
  newImage: string | null;
}

function egp(n: number): string {
  // Same price format as the store.
  return `${n < 0 ? "- " : ""}LE ${Math.abs(n).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",")} EGP`;
}

function methodLabel(m?: string | null): string {
  return m === "INSTAPAY" ? "InstaPay" : m === "E_WALLET" ? "e-wallet" : "";
}

function moneyBox(rows: Array<[string, string]>, highlight?: [string, string] | null): string {
  const lines = rows
    .map(([k, v]) => `<tr><td style="padding:5px 0;color:${MUTED}">${esc(k)}</td><td align="right" style="padding:5px 0;color:#ffffff;white-space:nowrap">${esc(v)}</td></tr>`)
    .join("");
  const hiStyle = `padding:14px 0 0;font-family:${HEAD};font-weight:600;font-size:22px;line-height:1.2;color:#ffffff`;
  const hi = highlight
    ? `<tr><td style="${hiStyle}">${esc(highlight[0])}</td><td align="right" style="${hiStyle};white-space:nowrap">${esc(highlight[1])}</td></tr>`
    : "";
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:20px 0 0;font-size:14px;border-top:1px solid ${LINE};border-bottom:1px solid ${LINE}"><tr><td style="padding:14px 0 16px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-size:14px">${lines}${hi}</table></td></tr></table>`;
}

function exchangeMoney(m?: ExchangeEmailMoney): string {
  if (!m) return "";
  const rows: Array<[string, string]> = [
    ["Returned item(s)", egp(m.returnedTotal)],
    ["New item(s)", egp(m.replacementTotal)],
    ["Exchange fee", egp(m.fee)],
  ];
  let hi: [string, string] | null = null;
  let note = "";
  if (m.credit > 0) {
    hi = ["We will send you back", egp(m.credit)];
    const how = methodLabel(m.refundMethod);
    note = `<p style="margin:8px 0 0;font-size:13px;color:${MUTED}">Sent to your ${how ? esc(how) : "wallet"}${m.refundMobile ? ` number ${esc(m.refundMobile)}` : ""} after your new item is delivered.</p>`;
  } else if (m.cod > 0) {
    hi = ["To pay on delivery", egp(m.cod)];
  } else {
    hi = ["To pay on delivery", egp(0)];
  }
  return moneyBox(rows, hi) + note;
}

/** One product line: white photo, uppercase name, variant, and the price when there is one. */
function itemRow(title: string, variant: string, qty: number, imageUrl: string | null, price?: number): string {
  const img = imageUrl
    ? `<td width="84" style="padding:0 14px 0 0"><img src="${esc(imageUrl)}" width="84" height="84" style="display:block;background:#ffffff;object-fit:cover" alt=""></td>`
    : "";
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:14px 0 0"><tr>${img}
      <td style="font-size:14px;line-height:1.4;color:#ffffff"><span style="font-family:${HEAD};font-weight:600;font-size:18px;line-height:1.2;text-transform:uppercase">${esc(title)}</span><br><span style="color:${MUTED}">${esc(variant)} &times; ${qty}</span>${price === undefined ? "" : `<br>${egp(price)}`}</td>
    </tr></table>`;
}

function productCard(label: string, title: string, variant: string, qty: number, imageUrl: string | null): string {
  return `<p style="margin:22px 0 0;font-size:13px;color:${MUTED}">${esc(label)}</p>${itemRow(title, variant, qty, imageUrl)}`;
}

function hello(d: ExchangeEmailData, ar = false): string {
  const n = d.customerName ? esc(d.customerName) : "";
  return ar ? `أهلاً ${n}،` : `Hi ${n},`;
}

/** Sent right after the customer submits an exchange request. */
export function sendExchangeRequested(d: ExchangeEmailData) {
  const cards = (d.pairs ?? [])
    .map(
      (p) =>
        productCard("Returning (old item)", p.oldTitle, p.oldVariant, p.oldQty, p.oldImage) +
        productCard("Your new item", p.newTitle, p.newVariant, p.newQty, p.newImage)
    )
    .join("");
  return sendEmail(
    d.customerEmail,
    `We received your exchange request for order ${d.orderName}`,
    layout(
      "Exchange request received",
      "",
      `${hello(d)}<br>We received your exchange request for order <b>${esc(d.orderName)}</b>. Our team is reviewing it and we will email you as soon as it is approved.${cards}${exchangeMoney(d.money)}`,
      ""
    )
  );
}

export interface RefundRequestedEmailData {
  customerEmail: string | null;
  customerName: string | null;
  orderName: string;
  items: Array<{ title: string; variant: string; quantity: number; lineTotal: number }>;
  subtotal: number;
  fee: number;
  finalAmount: number;
  refundMethod?: string | null;
  refundMobile?: string | null;
}

/** Sent right after the customer submits a refund request. */
export function sendRefundRequested(d: RefundRequestedEmailData) {
  const items = d.items.map((i) => itemRow(i.title, i.variant, i.quantity, null, i.lineTotal)).join("");
  const how = methodLabel(d.refundMethod);
  const note = `<p style="margin:8px 0 0;font-size:13px;color:${MUTED}">Sent to your ${how ? esc(how) : "wallet"}${d.refundMobile ? ` number ${esc(d.refundMobile)}` : ""} once your refund is processed.</p>`;
  const name = d.customerName ? esc(d.customerName) : "";
  return sendEmail(
    d.customerEmail,
    `We received your refund request for order ${d.orderName}`,
    layout(
      "Refund request received",
      "",
      `Hi ${name},<br>We received your refund request for order <b>${esc(d.orderName)}</b>. Our team is reviewing it and we will email you as soon as it is approved.${items}${moneyBox(
        [
          ["Items", egp(d.subtotal)],
          ["Refund fee", egp(-d.fee)],
        ],
        ["You will receive", egp(d.finalAmount)]
      )}${note}`,
      ""
    )
  );
}

/** Email 1 - the exchange was approved. Shows the old and the new product. No tracking yet. */
export function sendExchangeApproved(d: ExchangeEmailData) {
  const cards = (d.pairs ?? [])
    .map(
      (p) =>
        productCard("Returning (old item)", p.oldTitle, p.oldVariant, p.oldQty, p.oldImage) +
        productCard("Your new item", p.newTitle, p.newVariant, p.newQty, p.newImage)
    )
    .join("");
  return sendEmail(
    d.customerEmail,
    `Your exchange for order ${d.orderName} is approved`,
    layout(
      "Exchange approved",
      "",
      `${hello(d)}<br>Your exchange request for order <b>${esc(d.orderName)}</b> has been <b>approved</b>. Your new item will be shipped as soon as possible, and we will email you the tracking link once it is on its way.${cards}${exchangeMoney(d.money)}`,
      ""
    )
  );
}

function exchangeCardsHtml(d: ExchangeEmailData): string {
  return (d.pairs ?? [])
    .map(
      (p) =>
        productCard("Returning (old item)", p.oldTitle, p.oldVariant, p.oldQty, p.oldImage) +
        productCard("Your new item", p.newTitle, p.newVariant, p.newQty, p.newImage)
    )
    .join("");
}

/** Email 2 - sent when the tracking number is added: out for delivery, expected within 2 days. */
export function sendExchangeOutForDelivery(d: ExchangeEmailData) {
  return sendEmail(
    d.customerEmail,
    `Your exchange for order ${d.orderName} is out for delivery`,
    layout(
      "Out for delivery",
      "",
      `${hello(d)}<br>Your new item for order <b>${esc(d.orderName)}</b> is <b>out for delivery</b>. Expected to be delivered <b>within 2 days</b>.<br>Please keep the old item ready for the courier. You can follow your shipment with the tracking link below.${exchangeCardsHtml(d)}${exchangeMoney(d.money)}`,
      "",
      d.trackingNumber
    )
  );
}

/** Email 3 - delivered (sent automatically when Bosta shows the shipment as delivered). */
export function sendExchangeDelivered(d: ExchangeEmailData) {
  const wa = (process.env.WHATSAPP_NUMBER || "").replace(/[^0-9]/g, "");
  return sendEmail(
    d.customerEmail,
    `Your exchange for order ${d.orderName} was delivered`,
    layout(
      "Your order is delivered",
      "",
      `${hello(d)}<br>Your exchange for order <b>${esc(d.orderName)}</b> has been delivered. Thank you for shopping with FITTEZ, we hope your experience with us was great!<br><br>We would love to hear what you think. Leave us a review or send us your feedback on WhatsApp${wa ? "" : " (just reply to this email)"}.`,
      "",
      null,
      wa ? { label: "Message us on WhatsApp", url: `https://wa.me/${wa}` } : null
    )
  );
}

export function sendExchangeRejected(d: ExchangeEmailData, reason?: string | null) {
  const extraEn = reason ? `<br>Reason: ${esc(reason)}` : "";
  const extraAr = reason ? `<br>السبب: ${esc(reason)}` : "";
  return sendEmail(
    d.customerEmail,
    `Your exchange request for order ${d.orderName}`,
    layout(
      "Exchange request not approved",
      "لم تتم الموافقة على طلب الاستبدال",
      `${hello(d)}<br>Unfortunately we could not approve your exchange request for order <b>${esc(d.orderName)}</b>.${extraEn}<br>Please contact FITTEZ if you have questions.`,
      `${hello(d, true)}<br>للأسف مقدرناش نوافق على طلب الاستبدال الخاص بالأوردر <b>${esc(d.orderName)}</b>.${extraAr}<br>تواصل مع FITTEZ لو عندك أي استفسار.`
    )
  );
}


export interface RefundEmailItem {
  title: string;
  variant: string;
  quantity: number;
  lineTotal: number;
  imageUrl: string | null;
}

export interface RefundEmailData {
  customerEmail: string | null;
  customerName: string | null;
  orderName: string;
  items: RefundEmailItem[];
  subtotal: number;
  fee: number;
  finalAmount: number;
  proofImageDataUrl?: string | null;
}

/** Sent when the refund has been paid out. Includes the payout screenshot (if uploaded) and product cards. */
export function sendRefundFinalized(d: RefundEmailData) {
  const cards = d.items.map((i) => itemRow(i.title, i.variant, i.quantity, i.imageUrl, i.lineTotal)).join("");
  const attachments: EmailAttachment[] = [];
  let proof = "";
  const m = d.proofImageDataUrl ? /^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/.exec(d.proofImageDataUrl) : null;
  if (m) {
    const ext = m[1] === "jpeg" ? "jpg" : m[1];
    attachments.push({ filename: `refund-proof.${ext}`, content: m[2], content_id: "refundproof" });
    proof = `<p style="margin:26px 0 10px;text-align:center;font-family:${HEAD};font-weight:600;font-size:20px;text-transform:uppercase">Transfer receipt</p><img src="cid:refundproof" style="display:block;margin:0 auto;max-width:100%" alt="Refund receipt">`;
  }
  const money = moneyBox(
    [
      ["Items", egp(d.subtotal)],
      ["Refund fee", egp(-d.fee)],
    ],
    ["Refunded", egp(d.finalAmount)]
  );
  const body = `${cards}${money}${proof}`;
  const name = esc(d.customerName ?? "");
  const html = layout(
    "Your refund has been sent",
    "تم تحويل المبلغ المسترد",
    `Hi ${name}, your refund for order ${esc(d.orderName)} is complete.${body}`,
    `أهلاً ${name}، تم تحويل مبلغ الاسترجاع لطلب ${esc(d.orderName)}.`
  );
  return sendEmail(d.customerEmail, `FITTEZ - Refund sent for ${d.orderName}`, html, attachments);
}
