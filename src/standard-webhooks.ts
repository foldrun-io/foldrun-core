// Standard Webhooks (https://www.standardwebhooks.com), the open signing
// spec Svix, Resend, Clerk, Supabase and others send with — foldrun signs
// every notify: webhook with it and verifies it on a flow that says
// `signature: standard`. Nothing vendor-specific: it is a published spec,
// and any receiver's off-the-shelf `standardwebhooks` library checks it.
//
//   webhook-id         the delivery's id, the same on every retry
//   webhook-timestamp  Unix seconds
//   webhook-signature  "v1,<base64 HMAC-SHA256 of `${id}.${timestamp}.${body}`>",
//                      space-separated when there is more than one
//
// The key: a secret written `whsec_<base64>` (the spec's own form, what the
// libraries take) is those decoded bytes; any other value is its UTF-8
// bytes, so a receiver's library is handed `whsec_` + base64(value).

import crypto from "node:crypto";

/** Seconds a timestamp may be from now, either way, before it is refused. */
export const STANDARD_TOLERANCE_SEC = 300;

/** The HMAC key a vault secret's value stands for. */
export function standardKey(secret: string): Buffer {
  if (secret.startsWith("whsec_")) {
    const raw = secret.slice(6);
    if (/^[A-Za-z0-9+/]+={0,2}$/.test(raw) && raw.length % 4 === 0) return Buffer.from(raw, "base64");
  }
  return Buffer.from(secret, "utf8");
}

/** `v1,<base64>` for one delivery. */
export function standardSignature(secret: string, id: string, timestamp: string | number, body: string): string {
  return "v1," + crypto.createHmac("sha256", standardKey(secret)).update(`${id}.${timestamp}.${body}`).digest("base64");
}

/** The three headers, lower case. */
export function standardHeaders(secret: string, id: string, body: string, now = Date.now()): Record<string, string> {
  const timestamp = String(Math.floor(now / 1000));
  return { "webhook-id": id, "webhook-timestamp": timestamp, "webhook-signature": standardSignature(secret, id, timestamp, body) };
}

/** Check a delivery signed to the spec. Any one `v1,` signature matching is
 *  enough (a sender rotating its key sends both). */
export function verifyStandard(
  secret: string,
  header: (name: string) => string | null,
  body: string,
  now = Date.now(),
): { ok: boolean; reason: string } {
  const id = header("webhook-id") ?? header("svix-id");
  const ts = header("webhook-timestamp") ?? header("svix-timestamp");
  const sigs = header("webhook-signature") ?? header("svix-signature");
  if (!id || !ts || !sigs) return { ok: false, reason: "webhook-id, webhook-timestamp or webhook-signature is missing" };
  const t = Number(ts);
  if (!/^\d+$/.test(ts) || !(Math.abs(now / 1000 - t) <= STANDARD_TOLERANCE_SEC)) return { ok: false, reason: "webhook-timestamp is outside the 5-minute window" };
  const want = Buffer.from(standardSignature(secret, id, ts, body).slice(3));
  for (const s of sigs.split(" ")) {
    const [version, value] = s.split(",", 2);
    if (version !== "v1" || !value) continue;
    const got = Buffer.from(value);
    if (got.length === want.length && crypto.timingSafeEqual(got, want)) return { ok: true, reason: "standard webhook signature verified" };
  }
  return { ok: false, reason: "webhook-signature did not match" };
}
