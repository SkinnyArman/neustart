// The flat search's sites: where each one's results are, and reading a
// results page and an ad's own page into the same shape. Regexes only, like
// the other readers (a real HTML parser would blow the CPU budget).
//
//   Kleinanzeigen   the rent is the cold rent; the ad page adds the warm rent
//   WG-Gesucht      the rent is the warm rent; the ad page splits it
//   ohne-makler     private landlords, no agent's fee; cold rent, costs on the ad page
//
// Not here on purpose: ImmoScout24 and immowelt put a bot check in front of
// their ads. Both send their own e-mail alerts, which is the way to use them.

import type { FlatHunt, FlatSource } from "./config.ts";
import { KA_BASE, parseAd as kaAd, parseListing as kaListing } from "./kleinanzeigen.ts";
import { BASE as WG_BASE, Gone, get, parseAdText, unescapeHtml, type CookieJar } from "./scraper.ts";

/** A flat as far as it's known: from the results page, then filled in from the ad. null = not stated. */
export interface Flat {
  id: string;             // ka-123, wg-123, om-123
  source: FlatSource;
  url: string;
  title: string;
  place: string;
  km: number | null;      // from the city, when the site says
  image: string;
  snippet: string;
  size: number | null;    // m²
  rooms: number | null;
  cold: number | null;    // a month, without costs
  warm: number | null;    // a month, all in
  from?: string;          // when it's free
  until?: string;         // only until: a temporary let
  deposit?: string;
  text?: string;          // the ad's description
  notes?: string[];       // what the ad's own fields say: "Tausch: Nur Tausch"
}

export const SITE_NAME: Record<FlatSource, string> = { kleinanzeigen: "Kleinanzeigen", wg_gesucht: "WG-Gesucht", ohne_makler: "ohne-makler.net" };
const OM = "https://www.ohne-makler.net";

/** "1.183,50 €" → 1183.5, "82,72 m²" → 82.72, "2,5" → 2.5; null when there's no number. */
export function amount(s: string | undefined | null): number | null {
  const m = /\d{1,3}(?:\.\d{3})+(?:,\d+)?|\d+(?:[.,]\d+)?/.exec(s ?? "");
  if (!m) return null;
  const n = Number(/\.\d{3}(\D|$)/.test(m[0]) ? m[0].replace(/\./g, "").replace(",", ".") : m[0].replace(",", "."));
  return Number.isFinite(n) && n > 0 ? n : null;
}
const text = (h: string) => unescapeHtml(h.replace(/<[^>]+>/g, " ")).replace(/\u00ad/g, "").replace(/\s+/g, " ").trim();
const one = (rx: RegExp, s: string) => rx.exec(s)?.[1] ?? "";

// ---------------------------------------------------------------- where to look
const KA_RADII = [5, 10, 20, 30, 50, 100, 150, 200];
/** The search page for one site. Wider than the limits on purpose: what's left out still teaches the usual rent there. */
export function searchPage(h: FlatHunt, source: FlatSource): string {
  if (source === "wg_gesucht") return h.wg_gesucht;
  if (source === "ohne_makler") return h.ohne_makler;
  const r = h.radius_km > 0 ? `r${KA_RADII.find((x) => x >= h.radius_km) ?? 200}` : "";
  return `${KA_BASE}/s-wohnung-mieten/${h.ka!.slug}/anzeige:angebote/preis::${Math.round(h.max_rent * 1.3)}/c203l${h.ka!.id}${r}` +
    (h.min_size ? `+wohnung_mieten.qm_d:${Math.floor(h.min_size * 0.8)}%2C` : "");
}
export const sourcesOf = (h: FlatHunt): FlatSource[] =>
  [...(h.ka ? ["kleinanzeigen" as const] : []), ...(h.wg_gesucht ? ["wg_gesucht" as const] : []), ...(h.ohne_makler ? ["ohne_makler" as const] : [])];

// ---------------------------------------------------------------- results pages
function kleinanzeigen(html: string): Flat[] {
  return kaListing(html).map((a) => {
    const [place, km] = a.district.split(" · ");
    return { id: a.ad_id, source: "kleinanzeigen", url: a.url, title: a.title, place, km: amount(km), image: a.image, snippet: a.snippet ?? "",
      size: amount(a.size), rooms: amount(a.rooms), cold: amount(a.rent), warm: null };
  });
}

/** WG-Gesucht's flats. The photo slider comes first and can be long, so each card is read from its price on. */
function wgGesucht(html: string): Flat[] {
  const out: Flat[] = [];
  for (const card of html.split(/<(?:div|a)\s+id="liste-details-ad-\d+"/).slice(1)) {
    const head = card.slice(0, 2500);
    const id = one(/data-id="(\d+)"/, head), href = one(/href="(\/[^"]+\.html)"/, head);
    const at = card.search(/id="card-\d+-price"/);
    if (!id || !href || at < 0) continue;
    const c = card.slice(at, at + 5000);
    const details = unescapeHtml(one(/card-details-text[^"]*"\s+title="([^"]*)"/, c)).replace(/\s+/g, " ").trim();
    const dates = text(c.slice(Math.max(0, c.search(/id="card-\d+-dates"/)), c.search(/id="card-\d+-advertiser"/)).replace(/<span[^>]*material-symbols[^>]*>[^<]*<\/span>/g, ""));
    const [from, until] = [...dates.matchAll(/\d{2}\.\d{2}\.\d{4}/g)].map((m) => m[0]);
    out.push({ id: `wg-${id}`, source: "wg_gesucht", url: WG_BASE + href,
      title: unescapeHtml(one(/aria-label="([^"]*)"/, head) || one(/title="Anzeige ansehen:\s*([^"]*)"/, c)).trim(),
      place: details.replace(/^\d+(?:,\d+)?-Zimmer-Wohnung\s*/, "").replace(/^(.+?) \1\b/, "$1"), km: null,
      image: one(/data-src="(https:\/\/img\.wg-gesucht\.de\/[^"]+)"/, head).replace(/\.(small|thumb)\./, ".sized."), snippet: "",
      size: amount(one(/([\d.,]+)\s*m(?:²|&sup2;)/, c)), rooms: amount(one(/(\d+(?:,\d+)?)-Zimmer/, details)),
      cold: null, warm: amount(one(/([\d.,]+)\s*(?:€|&euro;)/, c)), from, until });
  }
  return out;
}

function ohneMakler(html: string): Flat[] {
  const out: Flat[] = [];
  for (const c of html.split(/href="(?=\/immobilie\/[^"]+"[^>]*data-om-id=)/).slice(1)) {
    if (!/^[^>]*data-om-type="RENT"/.test(c)) continue;
    const card = c.slice(0, 14000);
    const zip = one(/>\s*(\d{5} [^<]{2,80})</, card);
    out.push({ id: `om-${one(/data-om-id="(\d+)"/, card)}`, source: "ohne_makler", url: OM + card.slice(0, card.indexOf('"')),
      title: text(one(/<h4[^>]*>([\s\S]*?)<\/h4>/, card)), place: text(zip), km: amount(one(/([\d.,]+) km von/, card)),
      image: unescapeHtml(one(/<img[^>]*src="(https:\/\/[^"]+)"/, card)), snippet: "",
      size: amount(text(one(/title="Wohnfläche">([\s\S]*?)<\/div>/, card))), rooms: amount(text(one(/title="Zimmer">([\s\S]*?)<\/div>/, card))),
      cold: amount(one(/>\s*([\d.,]+)\s*€/, card)), warm: null });
  }
  return out;
}

/** Typing mistakes in the form ("1 m²", "15,5 rooms") count as not stated. */
const sane = <T extends Partial<Flat>>(f: T): T => ({ ...f, ...(f.size && f.size < 8 ? { size: null } : {}), ...(f.rooms && f.rooms > 12 ? { rooms: null } : {}) });
/** The flats on a results page. */
export const parseFlats = (source: FlatSource, html: string): Flat[] =>
  (source === "kleinanzeigen" ? kleinanzeigen : source === "wg_gesucht" ? wgGesucht : ohneMakler)(html)
    // sponsored ads come twice
    .filter((f, i, all) => f.title && all.findIndex((x) => x.id === f.id) === i)
    .map(sane);

// ---------------------------------------------------------------- an ad's page
/** What the ad's own page adds, or null when the ad isn't there any more. */
export function parseFlatAd(source: FlatSource, html: string): Partial<Flat> | null {
  if (source === "kleinanzeigen") {
    // a deleted ad leads back to the results
    if (!html.includes('id="viewad-description-text"')) return null;
    const [t, d] = kaAd(html);
    const extra = amount(d.Nebenkosten), heat = amount(d.Heizkosten);
    return sane({ text: t, warm: amount(d.Warmmiete), from: d["Verfügbar ab"], deposit: d["Kaution / Genoss.-Anteile"],
      ...(d.Wohnfläche ? { size: amount(d.Wohnfläche) } : {}), ...(d.Zimmer ? { rooms: amount(d.Zimmer) } : {}),
      notes: [d.Tauschangebot && !/^kein/i.test(d.Tauschangebot) ? `Tausch: ${d.Tauschangebot}` : "",
        d.Warmmiete ? "" : [extra ? `Nebenkosten ${extra} €` : "", heat ? `Heizkosten ${heat} €` : ""].filter(Boolean).join(", ")].filter(Boolean) });
  }
  if (source === "wg_gesucht") {
    if (!html.includes("section_panel_detail")) return null;
    const field = (name: string) => text(one(new RegExp(`section_panel_detail">\\s*${name}:?\\s*</span>[\\s\\S]{0,3500}?section_panel_value">([\\s\\S]*?)</span>`), html));
    return { text: parseAdText(html), cold: amount(field("Miete")), from: field("frei ab") || undefined, until: field("frei bis") || undefined, deposit: field("Kaution") || undefined };
  }
  const at = html.indexOf('class="prose');
  if (at < 0) return null;
  const cell = (name: string) => text(one(new RegExp(`>\\s*${name}\\s*</div>\\s*</td>\\s*<td[^>]*>([\\s\\S]*?)</td>`), html));
  const cold = amount(cell("Kaltmiete")), costs = amount(cell("Summe Nebenkosten/Heizkosten"));
  const prose = [...html.matchAll(/class="prose[^"]*">([\s\S]*?)<\/div>/g)].slice(0, 3)
    .map((m) => m[1].replace(/<br\s*\/?>|<\/p>|<\/li>/gi, "\n").split("\n").map(text).filter(Boolean).join("\n"));
  return { text: [...prose, cell("Ausstattung")].filter(Boolean).join("\n"), ...(cold ? { cold } : {}), warm: cold && costs ? cold + costs : null,
    from: cell("Übernahme ab") || undefined, deposit: cell("Mietsicherheit") || undefined };
}

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";
/** One page, with the site's session cookies where it needs them. Throws Gone, or Blocked / an error when refused. */
export async function flatPage(source: FlatSource, url: string, jar: CookieJar): Promise<string> {
  if (source !== "ohne_makler") return get(url, jar);
  const r = await fetch(url, { headers: { "User-Agent": UA, "Accept-Language": "de-DE,de;q=0.9" } });
  if (r.status === 404 || r.status === 410) throw new Gone(`HTTP ${r.status} from ohne-makler.net`, "wg");
  if (!r.ok) throw new Error(`ohne-makler.net ${r.status}`);
  return r.text();
}
