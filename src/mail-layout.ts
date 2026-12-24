// The mail layout (FOL-536): one look for every mail a person gets from any
// platform of the family: a white card, the platform's mark and name from its
// brand, Vazirmatn (Tahoma and the system fonts behind it), Persian right to
// left or English, at most one button, and a plain-text copy beside it.
//
// This is a port of the family's shared layout, kept output-identical to it:
// tests/mail-layout.test.ts compares the HTML and the text with what the
// shared one renders (tests/fixtures/mail-layout-golden.json, made by
// scripts/mail-golden.mjs). Change the look there first, then here. One
// difference: the logo picture has no alt words (markHtml). Its additions
// change nothing the shared one renders: the `links` block, line
// breaks in a note, `nameOnly`, a `support` that is a page, and text as blocks.
//
// No dependency and no import: any project can take this one file.

export type MailLang = "en" | "fa";

// ---- the brand ----

/** The brand config as a mail needs it: the name, domain and colours of brand/config.ts, and the mail's own addresses. */
export type MailBrand = {
  name: string;
  domain: string;
  ink: string;          // text and the button
  paper: string;        // the page behind the card
  accent: string;       // links (mono by default)
  logoUrl: string;      // an image instead of the drawn mark (PNG; mail clients drop SVG)
  nameOnly?: boolean;   // no mark at all: a brand whose mark is not the drawn one, and no image to show
  fontUrl: string;      // a stylesheet or woff2 with Vazirmatn; empty: the font stack only
  dashboard: string;    // the app's address (links)
  console: string;      // the staff console's address (staff links)
  support: string;      // the support address shown in the footer, or a page (https://…)
};

/** A mail brand from the brand config (name, domain, ink, paper, accent) and the addresses only a mail needs. */
export function mailBrand(b: { name: string; domain: string; ink: string; paper: string; accent: string },
  o: { dashboard: string; console?: string; logoUrl?: string; fontUrl?: string; support?: string }): MailBrand {
  return {
    name: b.name, domain: b.domain, ink: b.ink, paper: b.paper, accent: b.accent,
    logoUrl: o.logoUrl ?? "", fontUrl: o.fontUrl ?? "", dashboard: o.dashboard, console: o.console ?? o.dashboard,
    support: o.support ?? `support@${b.domain}`,
  };
}

// The layout's own words. A message's words are its sender's.
const WORDS: Record<MailLang, { manage: string; unsubscribe: string }> = {
  en: { manage: "Notification settings", unsubscribe: "Unsubscribe from this email" },
  fa: { manage: "تنظیم اعلان‌ها", unsubscribe: "لغو اشتراک این ایمیل" },
};

// ---- the blocks a message is made of ----

export type MailBlock =
  | { p: string }                                   // a paragraph
  | { code: string }                                // a one-time code, large, left to right
  | { button: { label: string; url: string } }      // the one button
  | { facts: [string, string][] }                   // label and value rows
  | { list: string[] }                              // short monospace lines (addresses)
  | { note: string }                                // small grey text
  | { links: { label: string; url: string }[] };    // further links, small (the one button is the main one)

export type MailContent = {
  subject: string;
  preheader: string;     // the line mail clients show after the subject
  heading: string;
  blocks: MailBlock[];
  reason: string;        // why this person got it (the footer)
  unsubscribe?: string;  // the unsubscribe link (notification emails only)
  oneClick?: string;     // where a mail app's one-click unsubscribe posts, when not the link itself (the status page's)
  unsubscribeLabel?: string; // its words (default: unsubscribe from this email)
  manage?: string;       // where to change what is sent
  manageLabel?: string;  // its words (default: notification settings)
};

export type RenderedMail = {
  subject: string; html: string; text: string;
  headers: Record<string, string>;
};

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
// a URL in an href: only http(s), escaped
const href = (u: string) => (/^https?:\/\//i.test(u) ? esc(u) : "#");

// ---- the layout ----

const FONT = "Vazirmatn, Tahoma, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";
const MONO = "ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace";
const GREY = "#666666", LINE = "#EAEAEA", SOFT = "#F4F4F4";

function fontHead(b: MailBrand): string {
  if (!b.fontUrl) return "";
  if (/\.css(\?|$)/.test(b.fontUrl)) return `<link rel="stylesheet" href="${href(b.fontUrl)}">`;
  return `<style>@font-face{font-family:Vazirmatn;font-style:normal;font-weight:100 900;font-display:swap;src:url(${href(b.fontUrl)}) format("woff2")}</style>`;
}

// The mark (brand/README.md): a bar and a dot in one colour, drawn with
// table cells so it shows without images; or the configured logo image.
function markHtml(b: MailBrand): string {
  // No alt words: the name stands beside the mark, and a mail app that blocks
  // pictures would show them cut off in a 28 px box.
  if (b.logoUrl)
    return `<img src="${href(b.logoUrl)}" width="28" height="28" alt="" style="display:block;border:0;outline:none;width:28px;height:28px">`;
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" dir="ltr" style="border-collapse:separate"><tr>` +
    `<td width="7" height="28" style="width:7px;height:28px;background:${esc(b.ink)};border-radius:4px;font-size:0;line-height:0">&nbsp;</td>` +
    `<td width="6" style="width:6px;font-size:0;line-height:0">&nbsp;</td>` +
    `<td width="10" valign="middle" style="width:10px"><div style="width:10px;height:10px;background:${esc(b.ink)};border-radius:5px;font-size:0;line-height:0">&nbsp;</div></td>` +
    `</tr></table>`;
}

function blockHtml(x: MailBlock, b: MailBrand, rtl: boolean): string {
  const align = rtl ? "right" : "left";
  if ("p" in x) return `<p style="margin:0 0 16px;font-size:14px;line-height:24px;color:#333333">${esc(x.p).replace(/\n/g, "<br>")}</p>`;
  if ("note" in x) return `<p style="margin:0 0 16px;font-size:12px;line-height:20px;color:${GREY}">${esc(x.note).replace(/\n/g, "<br>")}</p>`;
  if ("code" in x)
    return `<div dir="ltr" style="margin:0 0 20px;padding:16px 0;background:${SOFT};border:1px solid ${LINE};border-radius:8px;text-align:center;font-family:${MONO};font-size:30px;font-weight:600;letter-spacing:8px;color:${esc(b.ink)}">${esc(x.code)}</div>`;
  if ("button" in x)
    return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:4px 0 20px"><tr>` +
      `<td style="background:${esc(b.ink)};border-radius:6px"><a href="${href(x.button.url)}" target="_blank" rel="noopener" style="display:inline-block;padding:10px 20px;font-family:${FONT};font-size:14px;font-weight:600;line-height:20px;color:#FFFFFF;text-decoration:none;border-radius:6px">${esc(x.button.label)}</a></td>` +
      `</tr></table>`;
  if ("facts" in x)
    return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 20px;border:1px solid ${LINE};border-radius:8px;border-collapse:separate">` +
      x.facts.map(([k, v], i) =>
        `<tr><td style="padding:10px 14px;font-size:13px;line-height:20px;color:${GREY};text-align:${align};${i ? `border-top:1px solid ${LINE};` : ""}">${esc(k)}</td>` +
        `<td dir="auto" style="padding:10px 14px;font-size:13px;line-height:20px;color:#111111;font-weight:600;text-align:${rtl ? "left" : "right"};${i ? `border-top:1px solid ${LINE};` : ""}">${esc(v)}</td></tr>`).join("") +
      `</table>`;
  if ("list" in x)
    return `<div dir="ltr" style="margin:0 0 20px;padding:12px 14px;background:${SOFT};border-radius:8px;font-family:${MONO};font-size:13px;line-height:22px;color:#111111;text-align:left">${x.list.map(esc).join("<br>")}</div>`;
  if ("links" in x)
    return `<p style="margin:0 0 16px;font-size:13px;line-height:22px;color:${GREY}">${x.links.map((l) => `<a href="${href(l.url)}" style="color:${esc(b.accent)};text-decoration:underline">${esc(l.label)}</a>`).join(" &nbsp;·&nbsp; ")}</p>`;
  return "";
}

/** The footer's way to a person: an address, or a brand's support page. */
const supportHtml = (s: string) => /^https?:\/\//i.test(s)
  ? `<a href="${href(s)}" style="color:${GREY};text-decoration:none">${esc(s.replace(/^https?:\/\//i, "").replace(/\/$/, ""))}</a>`
  : `<a href="mailto:${esc(s)}" style="color:${GREY};text-decoration:none">${esc(s)}</a>`;

export function layoutHtml(m: MailContent, lang: MailLang, b: MailBrand): string {
  const rtl = lang === "fa";
  const dir = rtl ? "rtl" : "ltr", align = rtl ? "right" : "left";
  const t = WORDS[lang];
  const footer = [
    `<p style="margin:0 0 8px">${esc(m.reason)}</p>`,
    m.unsubscribe || m.manage
      ? `<p style="margin:0 0 8px">${[
          m.manage ? `<a href="${href(m.manage)}" style="color:${GREY};text-decoration:underline">${esc(m.manageLabel ?? t.manage)}</a>` : "",
          m.unsubscribe ? `<a href="${href(m.unsubscribe)}" style="color:${GREY};text-decoration:underline">${esc(m.unsubscribeLabel ?? t.unsubscribe)}</a>` : "",
        ].filter(Boolean).join(" &nbsp;·&nbsp; ")}</p>` : "",
    `<p style="margin:0">${esc(b.name)} · <a href="https://${esc(b.domain)}" style="color:${GREY};text-decoration:none">${esc(b.domain)}</a> · ${supportHtml(b.support)}</p>`,
  ].join("");
  return `<!doctype html>
<html lang="${lang}" dir="${dir}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${esc(m.subject)}</title>
${fontHead(b)}
</head>
<body dir="${dir}" style="margin:0;padding:0;background:${esc(b.paper)};font-family:${FONT};-webkit-text-size-adjust:100%">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent">${esc(m.preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${esc(b.paper)}">
<tr><td align="center" style="padding:32px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" dir="${dir}" style="max-width:520px">
<tr><td style="padding:0 4px 20px;text-align:${align}">
<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
${b.nameOnly ? "" : `<td valign="middle">${markHtml(b)}</td>
`}<td valign="middle" style="${b.nameOnly ? "" : `padding-${rtl ? "right" : "left"}:10px;`}font-family:${FONT};font-size:16px;font-weight:700;color:${esc(b.ink)}">${esc(b.name)}</td>
</tr></table>
</td></tr>
<tr><td style="background:#FFFFFF;border:1px solid ${LINE};border-radius:12px;padding:32px 28px;text-align:${align};font-family:${FONT}">
<h1 style="margin:0 0 16px;font-family:${FONT};font-size:20px;line-height:30px;font-weight:700;color:#111111">${esc(m.heading)}</h1>
${m.blocks.map((x) => blockHtml(x, b, rtl)).join("\n")}
</td></tr>
<tr><td style="padding:20px 4px 0;text-align:${align};font-family:${FONT};font-size:12px;line-height:20px;color:${GREY}">${footer}</td></tr>
</table>
</td></tr>
</table>
</body>
</html>
`;
}

// The plain-text alternative: the same words, in the same order.
export function layoutText(m: MailContent, lang: MailLang, b: MailBrand): string {
  const t = WORDS[lang];
  const out: string[] = [m.heading, ""];
  for (const x of m.blocks) {
    if ("p" in x) out.push(x.p, "");
    else if ("note" in x) out.push(x.note, "");
    else if ("code" in x) out.push(x.code, "");
    else if ("button" in x) out.push(`${x.button.label}:`, x.button.url, "");
    else if ("facts" in x) out.push(...x.facts.map(([k, v]) => `${k}: ${v}`), "");
    else if ("list" in x) out.push(...x.list, "");
    else if ("links" in x) out.push(...x.links.map((l) => `${l.label}: ${l.url}`), "");
  }
  out.push("--", m.reason);
  if (m.manage) out.push(`${m.manageLabel ?? t.manage}: ${m.manage}`);
  if (m.unsubscribe) out.push(`${m.unsubscribeLabel ?? t.unsubscribe}: ${m.unsubscribe}`);
  out.push(`${b.name} · ${b.domain} · ${b.support}`);
  return out.join("\n") + "\n";
}

export function renderMail(m: MailContent, lang: MailLang, b: MailBrand): RenderedMail {
  const headers: Record<string, string> = {};
  if (m.unsubscribe) {
    const u = String(m.oneClick ?? m.unsubscribe).replace(/[\s<>]/g, "");  // no line break or bracket can end the header value
    headers["List-Unsubscribe"] = `<${/^https?:\/\//i.test(u) ? u : ""}>`;
    headers["List-Unsubscribe-Post"] = "List-Unsubscribe=One-Click";
  }
  // a name with a line break never reaches a mail header
  return { subject: m.subject.replace(/[\r\n\u2028\u2029]+/g, " "), html: layoutHtml(m, lang, b), text: layoutText(m, lang, b), headers };
}


/** What plain text becomes in the layout. */
export interface TextMailOptions {
  /** A six-digit code on a line of its own, or after its label, is shown large. */
  codes?: boolean;
  /** Words after the code or the button are the small print. */
  notes?: boolean;
  /** The words hold text the platform did not write (an agent's result, a
   *  question, a customer's note): an address stays in them, in full, and
   *  never becomes a link or a button under words of its writer's choosing. */
  plainLinks?: boolean;
}

/** A name or description someone typed, as one line: it cannot start a line of its own in a mail's text. */
export const oneLine = (s: string): string => s.replace(/[\s\u0000-\u001f\u0085]+/g, " ").trim();

const URL_ONLY = /^https?:\/\/\S+$/i;
const LABELLED_URL = /^(.{1,60}?):\s+(https?:\/\/\S+)$/i;
const FACT = /^([^:\n]{1,30}):\s+(\S.*)$/;
const CODE = /^(?:(.{1,80}?)(?::| is)\s*)?(\d{6})$/;

/**
 * Plain text as a mail's blocks, so a message written as text (a run alert
 * in the words of the person who wrote the flow) still goes out in the
 * layout. Paragraphs stay paragraphs, and:
 *   - an address on its own line, or after its label, is a link; the only
 *     one of a mail is its button. A short line before it that ends in a
 *     colon is its label;
 *   - two or more `Name: value` lines together are the facts table;
 *   - lines indented by two spaces are the monospace list.
 */
export function blocksFromText(text: string, lang: MailLang, o: TextMailOptions = {}): MailBlock[] {
  const open = lang === "fa" ? "باز کردن" : "Open";
  const urls: { label: string; url: string }[] = [];
  const out: (MailBlock | { at: number })[] = [];
  for (const para of text.replace(/\r\n?/g, "\n").split(/\n[ \t]*\n/)) {
    const lines = para.split("\n").filter((l) => l.trim());
    let words: string[] = [];
    const flush = () => { if (words.length) out.push({ p: words.join("\n") }); words = []; };
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i].trim();
      const named = o.plainLinks ? null : LABELLED_URL.exec(l);
      if (named || (!o.plainLinks && URL_ONLY.test(l))) {
        let label = named?.[1].trim() ?? open;
        const before = words[words.length - 1];
        if (!named && before && before.length <= 40 && /:$/.test(before)) label = words.pop()!.slice(0, -1).trim();
        flush();
        urls.push({ label, url: named?.[2] ?? l });
        out.push({ at: urls.length - 1 });
        continue;
      }
      const code = o.codes ? CODE.exec(l) : null;
      if (code) {
        if (code[1]) words.push(`${code[1].trim()}:`);
        flush();
        out.push({ code: code[2] });
        continue;
      }
      const run = (test: (x: string) => boolean) => { let n = i; while (n < lines.length && test(lines[n])) n++; return lines.slice(i, n); };
      const listed = run((x) => /^ {2,}\S/.test(x) && !URL_ONLY.test(x.trim()) && !LABELLED_URL.test(x.trim()));
      if (listed.length) {
        flush();
        out.push({ list: listed.map((x) => x.trim()) });
        i += listed.length - 1;
        continue;
      }
      const facts = run((x) => FACT.test(x.trim()) && !/https?:\/\//i.test(x));
      if (facts.length > 1) {
        flush();
        out.push({ facts: facts.map((x) => { const m = FACT.exec(x.trim())!; return [m[1].trim(), m[2].trim()] as [string, string]; }) });
        i += facts.length - 1;
        continue;
      }
      words.push(l);
    }
    flush();
  }
  let acted = false;
  return out.map((x): MailBlock => {
    if ("at" in x) { acted = true; return urls.length === 1 ? { button: urls[0] } : { links: [urls[x.at]] }; }
    if ("code" in x) acted = true;
    return o.notes && acted && "p" in x ? { note: x.p } : x;
  });
}

/** A number, amount or date in Persian digits. */
export const faNum = (x: string | number): string => String(x).replace(/\d/g, (d) => "۰۱۲۳۴۵۶۷۸۹"[Number(d)]);
/** Dollars in Persian words: ۳٫۲۰ دلار. */
export const faUsd = (usd: number, places = 2): string => `${faNum(usd.toFixed(places)).replace(".", "٫")} دلار`;
/** A moment in the Persian calendar, in Tehran time and saying so; the day alone without `time`. */
export const faWhen = (at: string | number | Date, time = true): string =>
  new Intl.DateTimeFormat("fa-IR-u-ca-persian", { dateStyle: "long", ...(time ? { timeStyle: "short" as const } : {}), timeZone: "Asia/Tehran" }).format(new Date(at)) + (time ? " به وقت تهران" : "");

const RTL = /[\u0600-\u06FF]/;
/** The language the words are in, for a brand that writes in `lang`: English words in a Persian brand's mail are still
 *  set left to right. */
export const mailLangOf = (text: string, lang: MailLang): MailLang => (lang === "fa" && !RTL.test(text) ? "en" : lang);

/**
 * A subject and its plain text as the whole message. The heading is the
 * subject, or the text's own first line when the subject begins with it.
 */
export function contentFromText(subject: string, text: string, lang: MailLang, o: TextMailOptions = {}): Omit<MailContent, "subject" | "reason"> {
  const body = text.trim(), first = body.split("\n", 1)[0].trim();
  const own = first.length > 2 && subject.startsWith(first.replace(/[.:]$/, ""));
  const blocks = blocksFromText(own ? body.slice(body.indexOf("\n") < 0 ? body.length : body.indexOf("\n")) : body, lang, o);
  // "Your sign-in code:" above the code says the heading again.
  const top = blocks[0];
  if (top && "p" in top && blocks[1] && "code" in blocks[1] && subject.startsWith(top.p.replace(/(?: is)?:$/, ""))) blocks.shift();
  const lead = blocks.map((b) => ("p" in b ? b.p : "note" in b ? b.note : "")).find(Boolean) ?? "";
  return { heading: own ? first : subject, preheader: lead.replace(/\s+/g, " ").slice(0, 140), blocks };
}
