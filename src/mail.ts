// Every email the platform sends, through one door.
//
// Mail used to leave from six places, each with its own fetch to Resend and
// none of them asking whether the person reading it wanted it. A person who
// was tired of "credits low" had one remedy — a filter — and a filter that
// bins the low-balance warning bins the payment failure beside it.
//
// Now each send names a CATEGORY, and the category decides two things:
//
//   · whether the person may turn it off. Security, billing failures,
//     invites and account notices may not: a password reset nobody receives
//     is a locked-out person, and a payment failure nobody reads is an
//     account that stops working with no warning. Everything else — run
//     alerts, approval requests, low-balance warnings, product news — is the
//     reader's to refuse, per workspace where the mail is about one.
//
//   · whether it carries a one-click unsubscribe (RFC 8058): a
//     `List-Unsubscribe` URL with a signed token and `List-Unsubscribe-Post:
//     List-Unsubscribe=One-Click`, so the mail client's own "Unsubscribe"
//     turns that category off without a login. Gmail and Yahoo require it
//     of bulk senders; a person deserves it from anyone.
//
// The preference is asked at send time, here, through platform.mailPreference
// — the platform keeps them as records. A laptop has no preferences store and
// sends everything, which is what it always did.

import { opsError } from "./ops-log.ts";
import crypto from "node:crypto";
import { platform, type MailFace } from "./platform.ts";
import { installKey, publicUrl } from "./webhook.ts";
import { contentFromText, mailLangOf, renderMail, type MailBlock, type MailBrand, type MailLang, type RenderedMail } from "./mail-layout.ts";

export type MailCategory =
  | "security"
  | "invites"
  | "billing"
  | "account"
  | "run-alerts"
  | "approvals"
  | "low-balance"
  | "texts"
  | "product-updates";

export interface MailCategoryInfo {
  id: MailCategory;
  label: string;
  /** Required mail cannot be turned off — see `why`. */
  required: boolean;
  /** Can be turned off for one workspace while the rest still send. */
  perWorkspace: boolean;
  /** What it is, for the settings page and `foldrun notifications`. */
  description: string;
  /** For a required category: why it cannot be refused. */
  why?: string;
}

export const MAIL_CATEGORIES: readonly MailCategoryInfo[] = [
  {
    id: "security",
    label: "Security",
    required: true,
    perWorkspace: false,
    description: "Password resets, email confirmations, changes to your sign-in email, and new profile setup.",
    why: "These help you recover access to your profile and tell you if someone else tried to sign in.",
  },
  {
    id: "invites",
    label: "Invites",
    required: true,
    perWorkspace: false,
    description: "An invitation to join an organization. Sent once, to an address someone typed.",
    why: "an invite is a one-off message someone asked to send you, not a subscription",
  },
  {
    id: "billing",
    label: "Billing",
    required: true,
    perWorkspace: false,
    description: "Payment receipts, renewal and expiry notices, and work stopped because credits ran out.",
    why: "You need to know when money moves or work stops.",
  },
  {
    id: "account",
    label: "Organization notices",
    required: true,
    perWorkspace: false,
    description: "Something about the organization stopped working on its own, or is about to — a notification webhook switched off after days of failures, a close request, an API route it still calls being switched off.",
    why: "each one is the only message saying a thing you rely on has stopped",
  },
  {
    id: "run-alerts",
    label: "Run alerts",
    required: false,
    perWorkspace: true,
    description: "A run failed, finished, or was blocked; a flow was quarantined, a run passed its SLA, a budget is nearly spent — mail from a project's notify: email, or to a flow's owner when the project has no notify:.",
  },
  {
    id: "approvals",
    label: "Approval requests",
    required: false,
    perWorkspace: true,
    description: "A run is waiting for a person, with approve and reject links. Off means you decide from the dashboard.",
  },
  {
    id: "low-balance",
    label: "Low-balance warnings",
    required: false,
    perWorkspace: false,
    description: "Credits are below the warning level. Runs still stop at $0 whether or not you are told.",
  },
  {
    id: "texts",
    label: "Text messages",
    required: false,
    perWorkspace: false,
    description: "Optional account, low-balance and run alerts by text where available. Security, billing and sign-in codes are unaffected.",
  },
  {
    id: "product-updates",
    label: "Product updates",
    required: false,
    perWorkspace: false,
    description: "What changed in foldrun. Rare.",
  },
];

export function mailCategory(id: string): MailCategoryInfo | null {
  return MAIL_CATEGORIES.find((c) => c.id === id) ?? null;
}

export function isRequiredCategory(id: string): boolean {
  return mailCategory(id)?.required ?? false;
}

// ------------------------------------------------------------ unsubscribe

/** How long a token in a mail keeps working. Long: a person unsubscribes
 *  from a mail they kept, often months later, and an unsubscribe link that
 *  has died is the one that sends them to the spam button instead. */
export const UNSUBSCRIBE_TTL_MS = (Number(process.env.FOLDRUN_UNSUBSCRIBE_TTL_DAYS) || 180) * 86400_000;

export interface UnsubscribeClaim {
  tenant: string;
  email: string;
  category: MailCategory;
  /** The workspace the mail was about, when its category is per workspace. */
  workspace: string | null;
  /** Epoch ms. */
  expiresAt: number;
}

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64url");
const sign = (payload: string) => crypto.createHmac("sha256", installKey()).update(`unsubscribe:${payload}`).digest("base64url").slice(0, 32);

/**
 * `<payload>.<signature>`: the payload is base64url JSON of who, what and
 * until when; the signature is an HMAC under the install key, so the token
 * is derived, never stored, and a key rotation kills every old one.
 */
export function unsubscribeToken(c: Omit<UnsubscribeClaim, "expiresAt"> & { expiresAt?: number }, now = Date.now()): string {
  const claim = {
    t: c.tenant,
    e: c.email.trim().toLowerCase(),
    c: c.category,
    w: c.workspace ?? null,
    x: Math.floor(c.expiresAt ?? now + UNSUBSCRIBE_TTL_MS),
  };
  const payload = b64(JSON.stringify(claim));
  return `${payload}.${sign(payload)}`;
}

/** What a presented token says, or why it says nothing. */
export function readUnsubscribeToken(
  token: string | null | undefined,
  now = Date.now(),
): { claim: UnsubscribeClaim } | { error: string; status: 400 | 401 | 410 } {
  if (!token || typeof token !== "string") return { error: "no token", status: 400 };
  const [payload, sig, extra] = token.split(".");
  if (!payload || !sig || extra !== undefined) return { error: "invalid token", status: 401 };
  const want = sign(payload);
  // Only base64url reaches the compare: a multibyte character would make the
  // byte buffers differ in length, and timingSafeEqual throws on that.
  if (!/^[A-Za-z0-9_-]+$/.test(sig) || sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) {
    return { error: "invalid token", status: 401 };
  }
  let raw: { t?: unknown; e?: unknown; c?: unknown; w?: unknown; x?: unknown };
  try {
    raw = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return { error: "invalid token", status: 401 };
  }
  if (typeof raw.t !== "string" || typeof raw.e !== "string" || typeof raw.c !== "string" || typeof raw.x !== "number") {
    return { error: "invalid token", status: 401 };
  }
  const cat = mailCategory(raw.c);
  if (!cat) return { error: "invalid token", status: 401 };
  if (raw.x < now) return { error: "this unsubscribe link has expired — change what you receive from Profile → Notifications", status: 410 };
  return {
    claim: { tenant: raw.t, email: raw.e, category: cat.id, workspace: typeof raw.w === "string" ? raw.w : null, expiresAt: raw.x },
  };
}

/** The page a person opens, and the URL a mail client POSTs to. Null when
 *  the install does not know its own address — then there is no link. */
export function unsubscribeLinks(claim: Omit<UnsubscribeClaim, "expiresAt">, now = Date.now(), origin: string | null = null): { page: string; oneClick: string } | null {
  const base = origin ?? publicUrl();
  if (!base) return null;
  const token = encodeURIComponent(unsubscribeToken(claim, now));
  return { page: `${base}/unsubscribe?token=${token}`, oneClick: `${base}/v1/unsubscribe?token=${token}` };
}

/** The RFC 8058 pair, for a mail whose category may be turned off. */
export function unsubscribeHeaders(claim: Omit<UnsubscribeClaim, "expiresAt">, now = Date.now(), origin: string | null = null): Record<string, string> {
  const links = unsubscribeLinks(claim, now, origin);
  if (!links) return {};
  return { "List-Unsubscribe": `<${links.oneClick}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" };
}

// ------------------------------------------------------------------- send

export interface MailMessage {
  tenant: string;
  /** The Resend key and sender — platformMail(), accountMail() or notifyMail(). */
  mail: { key: string; from: string };
  to: string | string[];
  subject: string;
  /** The words. Always sent in the shared layout (mail-layout.ts): as HTML,
   *  and as the plain-text copy made from the same blocks. */
  text: string;
  /** The body's blocks, when the message has a shape its text cannot say
   *  (contentFromText reads the rest from `text`). */
  blocks?: MailBlock[];
  /** The heading, inbox preview line and footer reason, when a template sets
   *  its own; otherwise from the subject, the text and the category. */
  heading?: string;
  preheader?: string;
  reason?: string;
  /** The text holds words the platform did not write: no address in it
   *  becomes a link or a button (TextMailOptions.plainLinks). */
  plainLinks?: boolean;
  /** @deprecated ignored since FOL-536: every mail goes out in the layout. */
  html?: string;
  /** Reuse both values from the same durable event when retrying. */
  idempotency?: { key: string; createdAt: number };
  /** Use the separate move-notice allowance for this sending organization. */
  platformAllowance?: "project-moves";
  category: MailCategory;
  /** The workspace the mail is about, for per-workspace preferences. */
  workspace?: string | null;
  /** The team's mail face (platform.mailFace) when the caller already read
   *  it to write the text: the mail then wears the same one its text was
   *  written for. Absent: read here. */
  face?: MailFace | null;
}

export interface MailResult {
  /** True when every recipient who wanted it was handed to the provider —
   *  and when nobody wanted it, which is not a failure. */
  ok: boolean;
  /** The HTTP status of the last send, when one was made. */
  status?: number;
  /** The provider's own words on a refusal, trimmed. */
  error?: string;
  sent: string[];
  /** Recipients who turned this category off. */
  suppressed: string[];
  /** The sender the mail went from (after the team's face), when one was picked. */
  from?: string;
}

/** The team's mail face, read once (platform.mailFace): `{ face }`, or null
 *  when it could not be read — thrown or rejected alike. */
export async function readMailFace(tenant: string): Promise<{ face: MailFace | null } | null> {
  try {
    return { face: (await platform.mailFace?.(tenant)) ?? null };
  } catch (err) {
    opsError("mail.face_unreadable", err, { tenant, outcome: "not_sent" });
    return null;
  }
}

const recipients = (to: string | string[]) =>
  (Array.isArray(to) ? to : to.split(","))
    .map((s) => s.trim())
    .filter(Boolean);

/** Does this person take this category of mail? Required mail: always. */
export async function mailWanted(tenant: string, email: string, category: MailCategory, workspace: string | null = null): Promise<boolean> {
  if (isRequiredCategory(category)) return true;
  try {
    return await platform.mailPreference(tenant, email.trim().toLowerCase(), category, workspace);
  } catch (err) {
    // A preferences store that cannot be read sends: a missed alert is
    // worse than one unwanted mail, and the next send asks again.
    opsError("mail.preference_unreadable", err, { tenant, kind: category, outcome: "sent" }, "warn");
    return true;
  }
}

/**
 * Send one message, honouring each recipient's preference for its
 * category. Optional mail is sent one recipient at a time so each copy
 * carries that reader's own unsubscribe token; required mail goes as one.
 * Never throws: a mail that fails is an `ok: false` with the reason.
 */
// The platform's own sender is shared by every account, so its reputation
// is everyone's. Mail an account can make the platform send to addresses it
// typed (invites, notify:, approvals, low balance) is capped per account per
// day on the platform's key; mail about the account's own sign-in, billing
// and health is not. An account sending on its own key is its own business.
// Counted in this process — a brake, not a ledger (29 Oct 2026: open signup
// on dev let anyone send ~86k invites a day from hello@foldrun.io).
const UNCAPPED = new Set<string>(["security", "billing", "account"]);
const PLATFORM_MAX_RECIPIENTS = 10;
const platformDayCap = (category: string) =>
  Number(platform.setting(category === "invites" ? "FOLDRUN_PLATFORM_INVITES_PER_DAY" : "FOLDRUN_PLATFORM_MAIL_PER_DAY")) ||
  (category === "invites" ? 25 : 200);
const allowanceBucket = (category: string) =>
  category === "invites" || category === "project-moves" ? category : "other";
const platformSent = new Map<string, number>();

/** The install's own mail credentials: its key, and CloudAgent's own key
 *  (FOLDRUN_CLOUDAGENT_RESEND_API_KEY, FOL-539) — both the platform's, both capped. */
export function platformMailKeys(): Set<string> {
  return new Set([process.env.FOLDRUN_RESEND_API_KEY, process.env.FOLDRUN_CLOUDAGENT_RESEND_API_KEY].map((k) => k?.trim()).filter((k): k is string => Boolean(k)));
}

/** Recipients this account may still send to today on the platform's key. */
export function platformMailAllowance(tenant: string, category: string, key: string, now = new Date()): number {
  if (!platformMailKeys().has(key.trim()) || UNCAPPED.has(category)) return Infinity;
  const used = platformSent.get(`${now.toISOString().slice(0, 10)}|${tenant}|${allowanceBucket(category)}`) ?? 0;
  return Math.max(0, platformDayCap(category) - used);
}

function notePlatformSent(tenant: string, category: string, n: number, now = new Date()): void {
  const day = now.toISOString().slice(0, 10);
  for (const k of platformSent.keys()) if (!k.startsWith(day)) platformSent.delete(k);
  const k = `${day}|${tenant}|${allowanceBucket(category)}`;
  platformSent.set(k, (platformSent.get(k) ?? 0) + n);
}

/** Why this person got the mail: the footer's first line. */
const REASON: Record<MailLang, Record<MailCategory, (brand: string) => string>> = {
  en: {
    security: (b) => `You got this email because this address is used on ${b}.`,
    invites: (b) => `You got this email because of an invitation on ${b}.`,
    billing: (b) => `You got this email because you handle billing for an organization on ${b}.`,
    account: (b) => `You got this email because it is about your organization on ${b}.`,
    "run-alerts": () => "You got this email because a project sends its run alerts to this address.",
    approvals: () => "You got this email because a project sends its approval requests to this address.",
    "low-balance": (b) => `You got this email because you handle billing for an organization on ${b}.`,
    texts: () => "",
    "product-updates": (b) => `You got this email because you follow news about ${b}.`,
  },
  fa: {
    security: (b) => `این ایمیل را گرفتید چون این نشانی در ${b} استفاده شده است.`,
    invites: (b) => `این ایمیل برای دعوتی در ${b} برای شما فرستاده شد.`,
    billing: (b) => `این ایمیل را گرفتید چون امور مالی سازمانی در ${b} با شماست.`,
    account: (b) => `این ایمیل دربارهٔ سازمان شما در ${b} است و برای همین برای شما فرستاده شد.`,
    "run-alerts": () => "این ایمیل را گرفتید چون اعلان اجراهای یک پروژه به این نشانی فرستاده می‌شود.",
    approvals: () => "این ایمیل را گرفتید چون درخواست‌های تأیید یک پروژه به این نشانی فرستاده می‌شود.",
    "low-balance": (b) => `این ایمیل را گرفتید چون امور مالی سازمانی در ${b} با شماست.`,
    texts: () => "",
    "product-updates": (b) => `این ایمیل را گرفتید چون خبرهای ${b} را دنبال می‌کنید.`,
  },
};

/** foldrun's own brand for a mail, on this install. Its mark is a picture the
 *  dashboard serves, so an install that does not know its address shows the name. */
export function foldrunMailBrand(): MailBrand {
  const base = publicUrl();
  const logoUrl = base && /^https?:\/\//i.test(base) ? `${base}/mail/foldrun.png` : "";
  return {
    name: "foldrun", domain: "foldrun.io", ink: "#0A0A0A", paper: "#FAFAFA", accent: "#0A0A0A", logoUrl, ...(logoUrl ? {} : { nameOnly: true }),
    fontUrl: "", dashboard: base ?? "https://foldrun.io", console: "", support: "hello@foldrun.io",
  };
}

/** The brand of a face that names none: what its sender and address say, never foldrun's. */
function brandOfSender(from: string, origin: string | null): MailBrand {
  const address = (/<([^<>]+)>\s*$/.exec(from)?.[1] ?? from).trim();
  const name = from.replace(/<[^<>]*>\s*$/, "").trim().replace(/^"|"$/g, "") || address;
  let domain = address.split("@")[1] ?? "";
  try { if (origin) domain = new URL(origin).hostname; } catch { /* the address's own */ }
  return { ...foldrunMailBrand(), name, domain, logoUrl: "", nameOnly: true, dashboard: origin ?? "", support: address };
}

/** One message in the shared layout: what sendMail posts, and what a preview shows. */
export function mailLayout(
  m: Pick<MailMessage, "subject" | "text" | "blocks" | "heading" | "preheader" | "reason" | "plainLinks" | "category">,
  face: Pick<MailFace, "brand" | "lang"> | null = null,
  links: { page: string; oneClick: string; manage: string; workspace?: string | null } | null = null,
): RenderedMail {
  const brand = face?.brand ?? foldrunMailBrand();
  const lang = mailLangOf(`${m.subject}\n${m.text}`, face?.lang ?? "en");
  const required = isRequiredCategory(m.category);
  const content = contentFromText(m.subject, m.text, lang, { codes: m.category === "security", notes: required, plainLinks: m.plainLinks });
  return renderMail({
    subject: m.subject, ...content, ...(m.blocks ? { blocks: m.blocks } : {}),
    ...(m.heading !== undefined ? { heading: m.heading } : {}), ...(m.preheader !== undefined ? { preheader: m.preheader } : {}),
    reason: m.reason ?? REASON[lang][m.category](brand.name),
    ...(links ? { unsubscribe: links.page, oneClick: links.oneClick, manage: links.manage } : {}),
    // Off for one project only: the link says so.
    ...(links?.workspace ? { unsubscribeLabel: lang === "fa" ? `لغو این ایمیل‌ها برای پروژهٔ ${links.workspace}` : `Stop ${mailCategory(m.category)?.label.toLowerCase()} from ${links.workspace}` } : {}),
  }, lang, brand);
}

export async function sendMail(message: MailMessage): Promise<MailResult> {
  if (message.category === "texts") return { ok: false, error: "texts is a notification preference only", sent: [], suppressed: [] };
  // The team's own face (platform.mailFace: CloudAgent's sender and address
  // for a CloudAgent team): its sender, and where its unsubscribe links go.
  // The credential as the caller picked it, before the face may change it.
  const ownKey = message.mail.key;
  let m: MailMessage;
  let origin: string | null;
  let face: MailFace | null;
  try {
    face = message.face !== undefined ? message.face : ((await platform.mailFace?.(message.tenant)) ?? null);
    // The face picks the From, and the key only for the install's own mail (a brand with a mail account of
    // its own: CloudAgent's key goes with CloudAgent's From, or its sends are refused). An account's own key
    // is never swapped. The caps follow the key the caller chose: every platform key is capped alike.
    const worn = face ? face.sender({ ...message.mail }) : null;
    const platformKey = platformMailKeys().has(message.mail.key.trim());
    m = worn ? { ...message, mail: { key: platformKey && platformMailKeys().has(worn.key.trim()) ? worn.key : message.mail.key, from: worn.from } } : message;
    if (face && !face.brand) face = { ...face, brand: brandOfSender(m.mail.from, face.origin) };
    origin = face?.origin ? face.origin.replace(/\/+$/, "") : null;
  } catch (err) {
    opsError("mail.face_unreadable", err, { tenant: message.tenant, kind: message.category, outcome: "not_sent" });
    return { ok: false, error: "the organization's brand could not be read; not sent", sent: [], suppressed: [] };
  }
  const allowanceCategory = m.platformAllowance ?? m.category;
  const capOf = () => platformMailAllowance(m.tenant, allowanceCategory, ownKey);
  const allowance = capOf();
  if (allowance !== Infinity) {
    const n = recipients(m.to).length;
    if (n > PLATFORM_MAX_RECIPIENTS) {
      return { ok: false, error: `more than ${PLATFORM_MAX_RECIPIENTS} recipients on the platform's sender — set the organization's own RESEND_API_KEY and EMAIL_FROM to send more`, sent: [], suppressed: [] };
    }
  }
  const capped = allowance !== Infinity;
  const overCap = `this organization reached today's limit for ${allowanceCategory} mail on the platform's sender — set its own RESEND_API_KEY and EMAIL_FROM, or try tomorrow`;
  const all = recipients(m.to);
  const required = isRequiredCategory(m.category);
  const workspace = m.workspace ?? null;
  const sent: string[] = [];
  const suppressed: string[] = [];
  let status: number | undefined;
  let error: string | undefined;

  const post = async (to: string[], mail: RenderedMail, headers: Record<string, string>, key?: string, tries = 3): Promise<boolean> => {
    try {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          authorization: `Bearer ${m.mail.key}`, "content-type": "application/json",
          ...(key ? { "idempotency-key": key } : {}),
        },
        body: JSON.stringify({
          from: m.mail.from,
          to: to.length === 1 ? to[0] : to,
          subject: mail.subject,
          text: mail.text,
          html: mail.html,
          ...(Object.keys(headers).length ? { headers } : {}),
        }),
        signal: AbortSignal.timeout(8000),
      });
      status = res.status;
      if (!res.ok) {
        const reason = (await res.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 300) || `HTTP ${res.status}`;
        // Too many in one second: nothing was sent, so asking again cannot send
        // it twice. A used-up day or month is not a wait. (27 Dec 2026: 10 of 20
        // invitations sent in one go were refused here and never went out.)
        const wait = Number(res.headers.get("retry-after") ?? 1);
        if (res.status === 429 && tries > 1 && !/quota/i.test(reason) && wait >= 0 && wait <= 5) {
          await new Promise((done) => setTimeout(done, wait * 1000 + Math.random() * 250));
          // The answer reported is the last try's, never this one's.
          status = undefined;
          return post(to, mail, headers, key, tries - 1);
        }
        error = reason;
        return false;
      }
      sent.push(...to);
      return true;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      return false;
    }
  };

  if (required) {
    if (capped && all.length > allowance) return { ok: false, error: overCap, sent: [], suppressed: [] };
    if (capped) notePlatformSent(m.tenant, allowanceCategory, all.length);
    if (all.length) await post(all, mailLayout(m, face), {}, m.idempotency?.key);
    return { ok: all.length > 0 && sent.length === all.length, status, error, sent, suppressed, from: m.mail.from };
  }

  for (const to of all) {
    if (!(await mailWanted(m.tenant, to, m.category, workspace))) {
      suppressed.push(to);
      continue;
    }
    // Counted only for someone who takes this mail: an opted-out recipient
    // must not use up the day's allowance for the ones who want it.
    if (capped) {
      if (capOf() < 1) {
        error = overCap;
        continue;
      }
      notePlatformSent(m.tenant, allowanceCategory, 1);
    }
    const claim = { tenant: m.tenant, email: to, category: m.category, workspace: mailCategory(m.category)?.perWorkspace ? workspace : null };
    const issuedAt = m.idempotency?.createdAt ?? Date.now();
    const links = unsubscribeLinks(claim, issuedAt, origin);
    const mail = mailLayout(m, face, links && { ...links, manage: `${origin ?? publicUrl()}/dashboard/profile?tab=notifications`, workspace: claim.workspace });
    const key = m.idempotency && crypto.createHash("sha256")
      .update(JSON.stringify([m.idempotency.key, to])).digest("hex");
    await post([to], mail, unsubscribeHeaders(claim, issuedAt, origin), key);
  }
  const wanted = all.length - suppressed.length;
  return { ok: sent.length === wanted, status, error, sent, suppressed, from: m.mail.from };
}
