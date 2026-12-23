// WG-Gesucht parsing with regexes. No DOM: a 344KB listing page costs
// ~1.5ms this way instead of ~54ms with a real parser.

import { isBlocked as kaIsBlocked } from "./kleinanzeigen.ts";

export const BASE = "https://www.wg-gesucht.de";

const HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
    "(KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "de-DE,de;q=0.9,en;q=0.8",
};

export interface Ad {
  ad_id: string;
  url: string;
  title: string;
  rent: string;
  size: string;
  rooms?: string;            // "2,5" (Kleinanzeigen flats)
  district: string;
  image: string;
  seeking: "" | "any" | "female" | "male";
  wg_size: number;
  women: number;
  men: number;
  diverse: number;
  snippet?: string;          // listing teaser, used by the filters
  source: "wg" | "ka";       // wg-gesucht | Kleinanzeigen
  text?: string;
}

/** A site served a bot check. Carries which one, so only that source backs off. */
export class Blocked extends Error {
  source: "wg" | "ka";
  constructor(message: string, source: "wg" | "ka") {
    super(message);
    this.source = source;
  }
}

/**
 * The page isn't there any more (404, 410): the ad was taken down, the site
 * isn't refusing us. Still a Blocked for callers that only look at a search
 * page, where a missing page is a reason to wait too.
 */
export class Gone extends Blocked {}

/**
 * wg-gesucht serves an "Überprüfung" page when it wants a captcha.
 *
 * Match on the TITLE only. Every normal page mentions "captcha" - their
 * cookie-consent config lists recaptcha.net, and the contact form has a
 * data-input="captcha" field - so searching the body for that word flags
 * every ad page as a challenge.
 */
export function isCaptcha(html: string): boolean {
  // real content present => definitely a normal page
  if (html.includes("liste-details-ad-") || html.includes('id="ad_description_text"'))
    return false;
  const m = /<title>([^<]*)<\/title>/i.exec(html);
  const title = (m?.[1] ?? "").toLowerCase();
  return title.includes("überprüfung") || title.includes("uberprufung");
}

export interface CookieJar {
  read(): Promise<string | null>;
  write(cookie: string): Promise<void>;
}

/** Keep only the name=value pairs, joined for a Cookie header. */
/**
 * Akamai Bot Manager cookies. A browser keeps re-validating these with
 * JavaScript; we can't, so once Akamai flags the session every request
 * carrying them is refused (seen on Kleinanzeigen: 403 "IP-Bereich
 * vorübergehend gesperrt" with them, 200 without). Never keep or send them.
 *
 * And __ka_vip-astro-v1, with which Kleinanzeigen (December 2026) serves its
 * new ad page: 2-3 MB instead of 0.2, too much for a free Worker's CPU time.
 */
const BOT_COOKIE = /^(_abck|bm_[a-z]+|ak_bmsc|__ka_vip-astro[\w-]*)$/i;

function mergeCookies(existing: string, setCookie: string[]): string {
  const jar = new Map<string, string>();
  const put = (pair: string) => {
    const [k, ...v] = pair.trim().split("=");
    if (k && v.length && !BOT_COOKIE.test(k)) jar.set(k, v.join("="));
  };
  for (const pair of existing.split(";")) put(pair);
  for (const raw of setCookie) put(raw.split(";")[0]);
  return [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
}

/**
 * Fetch a page, carrying a session cookie between calls.
 *
 * Without this every request looks like a brand-new visitor, which is a
 * strong bot signal - a real browser picks up a session on first contact and
 * keeps using it. The jar lives in D1 so it survives across invocations.
 */
export async function get(url: string, jar?: CookieJar): Promise<string> {
  // re-filter on the way out too, for jars saved before the filter existed
  const cookie = jar ? mergeCookies((await jar.read()) ?? "", []) : null;
  const headers: Record<string, string> = { ...HEADERS, Referer: `${BASE}/` };
  if (cookie) headers["Cookie"] = cookie;

  const r = await fetch(url, { headers });

  if (jar) {
    // Workers expose multiple Set-Cookie headers via getSetCookie()
    const set = typeof (r.headers as any).getSetCookie === "function"
      ? (r.headers as any).getSetCookie() as string[]
      : (r.headers.get("set-cookie") ? [r.headers.get("set-cookie") as string] : []);
    if (set.length) await jar.write(mergeCookies(cookie ?? "", set));
  }

  const ka = url.includes("kleinanzeigen.de");
  const site = ka ? "Kleinanzeigen" : "wg-gesucht";
  if (r.status === 404 || r.status === 410) throw new Gone(`HTTP ${r.status} from ${site}`, ka ? "ka" : "wg");
  if (r.status !== 200) throw new Blocked(`HTTP ${r.status} from ${site}`, ka ? "ka" : "wg");
  const html = await r.text();
  if (ka ? kaIsBlocked(html) : isCaptcha(html))
    throw new Blocked(`${site} is showing a bot check`, ka ? "ka" : "wg");
  return html;
}

// a card was a <div> until November 2026, now it's an <a>; both are read
const CARD_SPLIT = /<(?:div|a)\s+id="liste-details-ad-\d+"/;
const RX = {
  id: /data-id="(\d+)"/,
  url: /href="(\/[a-z-]*wg-zimmer[^"]+\.html)"/,
  title: /title="Anzeige ansehen:\s*([^"]*)"/,
  rent: /(\d[\d.]*)\s*(?:€|&euro;)/,
  size: /(\d+)\s*m(?:²|&sup2;)/,
  wg: /title="(\d+)er WG \((\d+)w,(\d+)m,(\d+)d,(\d+)n\)"/,
  img: /src="(https:\/\/img\.wg-gesucht\.de\/[^"]+)"/,
  seek: /\/img\/wg(eg|wg|mg)\.gif/,
  loc: /<div class="col-xs-11[^"]*">\s*<span\s*>([\s\S]*?)<\/span>/,
  // the November 2026 card: "10er WG · Cottbus Spremberger Vorstadt · Parzellenstraße 79"
  details: /class="[^"]*card-details-text[^"]*" title="([^"]*)"/,
  flatmates: /id="flatmates-\d+"[\s\S]*?<\/div>\s*<\/div>/,
};
/** "2 Frauen", "1 Mann", "2 Divers" in the new card's flatmates popover */
const count = (blk: string, rx: RegExp) => Number(rx.exec(blk)?.[1] ?? 0);
const TAGS = /<[^>]+>/g;
const WS = /\s+/g;
const SEEK: Record<string, Ad["seeking"]> = { eg: "any", wg: "female", mg: "male" };

const ENT: Record<string, string> = {
  "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#039;": "'",
  "&apos;": "'", "&euro;": "€", "&sup2;": "²", "&nbsp;": " ", "&szlig;": "ß",
  "&auml;": "ä", "&ouml;": "ö", "&uuml;": "ü",
  "&Auml;": "Ä", "&Ouml;": "Ö", "&Uuml;": "Ü",
};
export function unescapeHtml(s: string): string {
  return s
    .replace(/&[a-zA-Z#0-9]+;/g, (m) => ENT[m] ?? m)
    // numeric codes, decimal and hex: &#47; and &#x2F; are both "/"
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)));
}

function one(rx: RegExp, blk: string, grp = 1): string {
  const m = rx.exec(blk);
  return m ? m[grp] ?? "" : "";
}

export function parseListing(html: string): Ad[] {
  const out: Ad[] = [];
  const blocks = html.split(CARD_SPLIT).slice(1);
  for (let blk of blocks) {
    blk = blk.slice(0, 9000);
    const adId = one(RX.id, blk);
    const href = one(RX.url, blk);
    if (!adId || !href) continue;

    let wg: (string | number)[] | null = RX.wg.exec(blk);
    const details = unescapeHtml(one(RX.details, blk)).replace(WS, " ").trim();
    if (!wg && details) {
      const size = /(\d+)er WG/.exec(details)?.[1];
      const pop = RX.flatmates.exec(blk)?.[0] ?? "";
      if (size) wg = ["", size, count(pop, /(\d+) Frau/), count(pop, /(\d+) M(?:a|ä|&auml;)nn/), count(pop, /(\d+) Divers/)];
    }
    const rent = one(RX.rent, blk);
    const size = one(RX.size, blk);

    let district = "";
    const loc = RX.loc.exec(blk);
    if (loc) {
      const parts = loc[1]
        .replace(TAGS, " ")
        .replace(WS, " ")
        .split("|")
        .map((x) => x.trim())
        .filter(Boolean);
      district = parts.slice(1, 3).join(" · ");
    } else if (details) {
      district = details.split("·").map((x) => x.trim()).filter(Boolean).slice(1, 3).join(" · ");
    }

    let image = one(RX.img, blk);
    if (image.includes("placeholder") || image.includes("dummy")) image = "";

    out.push({
      ad_id: adId,
      url: href.startsWith("http") ? href : `${BASE}/${href.replace(/^\//, "")}`,
      title: unescapeHtml(one(RX.title, blk)),
      rent: rent ? `${rent} €` : "",
      size: size ? `${size} m²` : "",
      district: unescapeHtml(district),
      image: image ? image.replace(/\.(small|thumb)\./, ".sized.") : "",
      seeking: SEEK[one(RX.seek, blk)] ?? "",
      wg_size: wg ? Number(wg[1]) : 0,
      women: wg ? Number(wg[2]) : 0,
      men: wg ? Number(wg[3]) : 0,
      diverse: wg ? Number(wg[4]) : 0,
      source: "wg",
    });
  }
  return out;
}

/** The ad page's "Gesucht wird:" - the listing card no longer says it. */
export function parseSeeking(html: string): Ad["seeking"] {
  const i = html.indexOf("Gesucht wird");
  if (i < 0) return "";
  const t = unescapeHtml(html.slice(i, i + 1500).replace(TAGS, " ")).replace(WS, " ");
  const m = /Gesucht wird:?\s*(Geschlecht egal|Frau(?:en)?|M(?:ä|a)nn(?:er)?)\b/.exec(t);
  if (!m) return "";
  return m[1] === "Geschlecht egal" ? "any" : m[1].startsWith("Frau") ? "female" : "male";
}

const DESC = /<div id="ad_description_text">([\s\S]*?)<\/div>\s*<\/div>/;
const SCRIPTY = /<(script|style)\b[\s\S]*?<\/\1>/gi;

export function parseAdText(html: string): string {
  const m = DESC.exec(html);
  if (!m) return "";
  const body = m[1]
    .replace(SCRIPTY, " ")
    .replace(/<br\s*\/?>|<\/p>|<\/div>/gi, "\n");
  return unescapeHtml(body.replace(TAGS, ""))
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .join("\n")
    .trim();
}

/** "5er WG · 👩×2 👨×2 — wants a woman" */
export function flatmates(ad: Ad): string {
  if (!ad.wg_size) return "";
  const head = `${ad.wg_size}er WG`;
  const bits: string[] = [];
  if (ad.women) bits.push(`👩×${ad.women}`);
  if (ad.men) bits.push(`👨×${ad.men}`);
  if (ad.diverse) bits.push(`🧑×${ad.diverse}`);
  const want =
    ad.seeking === "female" ? " — wants a woman"
    : ad.seeking === "male" ? " — wants a man" : "";
  return (bits.length ? `${head} · ${bits.join(" ")}` : `${head} (no info)`) + want;
}

export function rentEur(ad: Ad): number | null {
  const m = /(\d[\d.]*)/.exec(ad.rent.replace("€", "").trim());
  if (!m) return null;
  const n = Number(m[1].replace(/\./g, ""));
  return Number.isFinite(n) ? n : null;
}
