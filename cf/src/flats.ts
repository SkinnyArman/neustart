// The flat search: whole flats to rent, for each search in the config's
// flats: section, posted to a topic of its own.
//
// One results page per tick, every search's sites in turn (Kleinanzeigen,
// WG-Gesucht, ohne-makler - flatsites.ts reads them), then the ads that pass
// are opened, checked again on the full text, and posted, best value first.
//
// All rules, no AI: rent, size, rooms and distance; no WG rooms, sublets,
// swaps, WBS flats, senior or student housing (each can be allowed). Every
// card says how the cold rent per m² compares with the flats seen there
// lately, so "cheap" and "spacious" are numbers, not the ad's own words, and
// warns about what scam ads have in common. AI only writes the message to
// the landlord, on tap; nothing is ever sent to one.

import { aiFailed, aiWorked } from "./aikey.ts";
import { loadConfig, NO_CONFIG, type Config, type FlatHunt, type FlatKind, type FlatSource } from "./config.ts";
import { amount, flatPage, parseFlatAd, parseFlats, searchPage, SITE_NAME, sourcesOf, type Flat } from "./flatsites.ts";
import { Blocked, Gone, type CookieJar } from "./scraper.ts";
import { blockSecondsLeft, fmtLeft } from "./settings.ts";
import type { Store } from "./store.ts";
import { esc, inTopic, type Button, type Telegram } from "./telegram.ts";
import { introduce, knownTopic, topicOf } from "./topics.ts";
import { noteError, noteOk, type Source as WatchSource } from "./watch.ts";

/** Ticks at :09, :19, … (on the casual jobs' trigger). */
export const FLATS_MINUTE = 9;
const POST_PER_TICK = 3;
const MAX_ATTEMPTS = 3;
const LOCK_SECONDS = 240;
const RECHECK_AFTER = 2 * 86400;
const BLOCK_SECONDS = 3600, MAX_BLOCK = 6 * 3600;
/** The usual rent is learned from this many flats, seen in this many days. */
const LEARN_FROM = 10, LEARN_DAYS = 90;
/** Costs and heating per m² and month, when an ad only gives the cold rent (about the German average). */
const COSTS_M2 = 3;

export interface FlatsEnv { DB: D1Database; OPENAI_API_KEY: string; OPENAI_MODEL: string }
const now = () => Math.floor(Date.now() / 1000);

// ---------------------------------------------------------------- storage
const COLUMNS: Record<string, string> = {
  id: "TEXT PRIMARY KEY",        // <source>-<number>@<hunt>
  hunt: "TEXT NOT NULL", dkey: "TEXT", source: "TEXT", url: "TEXT", title: "TEXT",
  size: "REAL", rooms: "REAL", km: "REAL", cold: "REAL", warm: "REAL",
  rate: "REAL",                  // cold rent per m²; null when it isn't a whole flat for long
  data: "TEXT",                  // the rest of the Flat, as JSON
  status: "TEXT NOT NULL",       // new → posted → saved | contacted | skipped | gone; left (a rule left it out)
  why: "TEXT", was: "TEXT",      // was: the status before the last button (↩️ Undo)
  attempts: "INTEGER NOT NULL DEFAULT 0",
  first_seen: "INTEGER NOT NULL", posted_at: "INTEGER", checked_at: "INTEGER",
  msg_id: "INTEGER", photo: "INTEGER NOT NULL DEFAULT 0",
};
const ready = new WeakSet<D1Database>();
async function ensureTable(db: D1Database): Promise<void> {
  if (ready.has(db)) return;
  await db.prepare(`CREATE TABLE IF NOT EXISTS flats (${Object.entries(COLUMNS).map(([k, t]) => `${k} ${t}`).join(", ")})`).run();
  await db.prepare("CREATE INDEX IF NOT EXISTS flats_status ON flats(hunt, status)").run();
  ready.add(db);
}
export interface FlatRow {
  id: string; hunt: string; dkey: string; source: FlatSource; url: string; title: string;
  size: number | null; rooms: number | null; km: number | null; cold: number | null; warm: number | null; rate: number | null;
  data: string; status: string; why: string | null; was: string | null; attempts: number;
  first_seen: number; posted_at: number | null; checked_at: number | null; msg_id: number | null; photo: number;
}
const setFlat = (db: D1Database, id: string, f: Record<string, unknown>) =>
  db.prepare(`UPDATE flats SET ${Object.keys(f).map((k) => `${k}=?`).join(", ")} WHERE id=?`).bind(...Object.values(f).map((v) => v ?? null), id).run();
const flatOf = (r: FlatRow): Flat => ({ ...JSON.parse(r.data), id: r.id, source: r.source, url: r.url, title: r.title, size: r.size, rooms: r.rooms, km: r.km, cold: r.cold, warm: r.warm });
/** The columns a flat's facts go to. */
function columnsOf(f: Flat, kind: string | null) {
  const { id: _i, source, url, title, size, rooms, km, cold, warm, ...rest } = f;
  return { source, url, title, size, rooms, km, cold, warm, rate: kind ? null : rateOf(f), data: JSON.stringify({ ...rest, text: rest.text?.slice(0, 6000) }) };
}

// ---------------------------------------------------------------- the searches as they are now
/** What /flats changes, over the config. */
type Change = Partial<Pick<FlatHunt, "max_rent" | "min_size" | "min_rooms" | "radius_km" | "active">>;
export async function huntsOf(store: Store, cfg: Config): Promise<FlatHunt[]> {
  const out: FlatHunt[] = [];
  for (const h of cfg.flats) {
    const c: Change = JSON.parse((await store.kvGet(`flats_set:${h.id}`)) ?? "{}");
    out.push({ ...h, ...c });
  }
  return out;
}

// ---------------------------------------------------------------- rules
const n2 = (n: number) => n.toLocaleString("de-DE", { maximumFractionDigits: 2 });
const eur = (n: number) => `${Math.round(n).toLocaleString("de-DE")} €`;
/** The warm rent: stated, or estimated from the cold one. */
export const warmOf = (f: Pick<Flat, "warm" | "cold" | "size">): { warm: number | null; estimated: boolean } =>
  f.warm ? { warm: f.warm, estimated: false } : f.cold && f.size ? { warm: Math.round(f.cold + COSTS_M2 * f.size), estimated: true } : { warm: null, estimated: true };
/** The cold rent per m²: stated, or the warm rent less the usual costs. */
export function rateOf(f: Pick<Flat, "warm" | "cold" | "size">): number | null {
  if (!f.size) return null;
  const cold = f.cold ?? (f.warm ? f.warm - COSTS_M2 * f.size : 0);
  return cold > 0 ? Math.round((cold / f.size) * 100) / 100 : null;
}

const KIND_NAME: Record<FlatKind | "wanted", string> = {
  shared: "a room in a shared flat", temporary: "only for a while", swap: "a flat swap", wbs: "needs a WBS",
  senior: "housing for older people", students: "for students only", wanted: "someone looking for a flat",
};
// "3 Zimmer", "Drei-Zimmer", "2 Zi.": how big the flat is, not a room in it
const ROOM_COUNT = /(?:\d+(?:[.,]\d+)?|\d\s*1\/2|ein|zwei|drei|vier|fünf)[\s-]*(?:zimmer|zi\b\.?|räume?|raum)/g;
const YEAR = 365 * 86400_000;
const dateOf = (d?: string) => { const m = /(\d{2})\.(\d{2})\.(\d{4})/.exec(d ?? ""); return m ? Date.UTC(+m[3], +m[2] - 1, +m[1]) : null; };

/** What kind of ad it is when it isn't a whole flat for the long run, or null. */
export function kindOf(f: Pick<Flat, "title" | "snippet" | "text" | "from" | "until" | "notes">): FlatKind | "wanted" | null {
  const t = f.title.toLowerCase().replace(ROOM_COUNT, " "), all = `${f.title}\n${f.snippet}\n${f.text ?? ""}`.toLowerCase();
  if (/^\W*(ich |wir |paar |familie )?(suchen?|gesucht)\b|\bgesuch\b|\bwohnung gesucht\b/.test(t)) return "wanted";
  if ((/(?<!keine[- ])\bwg\b(?![- ]?(geeignet|tauglich|fähig|möglich))|\bwg-?zimmer|mitbewohner|untermieter/.test(t))
    || (/\bzimmer\b|\broom\b/.test(t) && !/wohnung|ap+artment|whg|studio|flat|maisonette/.test(t) && !/\d[\s-]*zi/.test(f.title.toLowerCase()))) return "shared";
  // a let of a year or more counts as a normal one, even with an end
  const until = dateOf(f.until);
  if (until && until - (dateOf(f.from) ?? Date.now()) < YEAR) return "temporary";
  if (!until && (/zwischenmiet|\bbefristet|auf zeit\b|zur untermiete|untervermiet|monteur|ferienwohnung|kurzzeit|sublet|temporary|boardinghouse|für \d+ (mon|woche)/.test(t)
    || /(mietvertrag|mietverhältnis|vermietung|miete)[^.\n]{0,40}(?<!nicht )\bbefristet|\bbefristeter mietvertrag|nur (zur )?zwischenmiete/.test(all))) return "temporary";
  if (f.notes?.some((n) => n.startsWith("Tausch")) || /(?<!kein )(?<!kein wohnungs)(?<!aus)tausch(wohnung)?\b|\bswap\b/.test(t)) return "swap";
  if (/\bwbs\b|wohnberechtigungsschein/.test(all) && !/(kein|ohne)e?n?\s+(wbs|wohnberechtigungsschein)|(wbs|wohnberechtigungsschein)[^.\n]{0,20}(nicht|keiner) (erforderlich|nötig|notwendig|benötigt)/.test(all)) return "wbs";
  if (/senioren(?!freundlich|gerecht)|betreutes? wohnen|service-?wohnen/.test(t) || /betreutes wohnen|(ab|mindestens) (55|60|65) jahren?/.test(all)) return "senior";
  if (/student(en|innen)?[- ]?(wohn(heim|ung|anlage)|apartment|zimmer)/.test(t) || /(nur|ausschließlich) (an|für) (student|studierende|azubi)/.test(all)) return "students";
  return null;
}

/** The words a limit's reason starts with: ads left out for one of these get another look when the limits change. */
const LIMIT = /^(rent|size|rooms|distance): /;
/** Why a flat isn't one for this search, or null. An estimated warm rent gets 10% leeway. */
export function flatReject(f: Flat, h: FlatHunt): string | null {
  const kind = kindOf(f);
  if (kind === "wanted" || (kind && !h.allow.includes(kind))) return `kind: ${KIND_NAME[kind]}`;
  const word = h.skip.find((w) => f.title.toLowerCase().includes(w));
  if (word) return `word: "${word}" in the title`;
  if (f.size && f.size < h.min_size) return `size: ${n2(f.size)} m², under ${h.min_size}`;
  if (f.rooms && f.rooms < h.min_rooms) return `rooms: ${n2(f.rooms)}, under ${n2(h.min_rooms)}`;
  // sites round the distance
  if (f.km !== null && f.km > h.radius_km + 0.5) return `distance: ${n2(f.km)} km, over ${h.radius_km}`;
  const { warm, estimated } = warmOf(f);
  if ((f.cold && f.cold > h.max_rent) || (warm && warm > h.max_rent * (estimated ? 1.1 : 1)))
    return `rent: ${estimated ? "about " : ""}${eur(warm ?? f.cold!)} warm, over ${h.max_rent}`;
  return null;
}

// what scam ads for flats have in common: the owner abroad, keys by post, money before a viewing
const SCAM: [RegExp, string][] = [
  [/airbnb|booking\.com|tripadvisor/i, "wants to handle it through Airbnb or Booking"],
  [/schlüssel[^.\n]{0,60}(per post|zusenden|zuschicken|schicke|versand|kurier|dhl|ups)|keys?[^.\n]{0,40}(by post|by mail|courier|dhl|ups)/i, "sends the keys by post"],
  [/(bin|lebe|wohne|arbeite|befinde mich)[^.\n]{0,40}(im ausland|in (england|spanien|london|den usa|norwegen|schweden|irland|portugal))|(i am|i'm|currently)[^.\n]{0,30}(abroad|out of the country)/i, "the owner is abroad"],
  [/(kaution|miete)[^.\n]{0,50}(vor (der )?besichtigung|im voraus überweisen|vorab überweisen)|deposit[^.\n]{0,40}(before|prior to) (the )?viewing/i, "asks for money before a viewing"],
  [/western union|moneygram|paysafe|bitcoin|gift ?card/i, "wants an untraceable payment"],
];
export const scamSigns = (f: Flat, usual: number | null): string[] => {
  const t = `${f.title}\n${f.snippet}\n${f.text ?? ""}`, rate = rateOf(f);
  return [...SCAM.filter(([rx]) => rx.test(t)).map(([, w]) => w),
    ...(usual && rate && rate < usual * 0.5 ? ["costs less than half the usual rent"] : [])];
};

/** The usual cold rent per m² for a search: the config's, else the median of the flats seen lately within its distance (a site's results can reach the next city, with other rents); null until enough were. */
export async function usualRate(db: D1Database, h: FlatHunt): Promise<number | null> {
  if (h.typical_m2 > 0) return h.typical_m2;
  const { results } = await db.prepare("SELECT rate FROM flats WHERE hunt=? AND rate IS NOT NULL AND first_seen > ? AND (km IS NULL OR km <= ?) ORDER BY rate")
    .bind(h.id, now() - LEARN_DAYS * 86400, h.radius_km + 0.5).all<{ rate: number }>();
  const r = (results ?? []).map((x) => x.rate);
  return r.length < LEARN_FROM ? null : Math.round(((r[(r.length - 1) >> 1] + r[r.length >> 1]) / 2) * 100) / 100;
}

// ---------------------------------------------------------------- the card
const HAS: [RegExp, string][] = [
  [/(?<!ohne |keine )(einbauküche|\bebk\b|küche (ist )?(vorhanden|inklusive)|mit küche)/i, "🍳 fitted kitchen"], [/balkon|loggia/i, "🌤 balcony"], [/terrasse/i, "🌤 terrace"],
  [/garten(?!stadt|str)/i, "🌿 garden"], [/aufzug|fahrstuhl|\blift\b/i, "🛗 lift"], [/keller(?!geschoss|wohnung)/i, "📦 cellar"], [/stellplatz|garage|carport/i, "🚗 parking"],
  [/(?<!un)möbliert/i, "🛋 furnished"], [/erstbezug|neubau/i, "✨ new"], [/(haustiere?|tierhaltung)[^.\n]{0,25}(erlaubt|möglich|willkommen|gestattet|ok\b)/i, "🐈 pets ok"],
];
const STATUS: Record<string, string> = { saved: "⭐ Saved", contacted: "📨 Written to", skipped: "⏭ Skipped", gone: "🚫 No longer listed" };

export function flatCard(row: FlatRow, h: FlatHunt, usual: number | null): string {
  const f = flatOf(row), rate = rateOf(f), { warm, estimated } = warmOf(f);
  const t = `${f.title}\n${f.snippet}\n${f.text ?? ""}`;
  const off = rate && usual ? Math.round((rate / usual - 1) * 100) : null;
  const value = rate === null ? "" : `⚖️ ${n2(rate)} €/m² cold` + (off === null ? "" : ` · ${off === 0 ? "the usual" : `${Math.abs(off)}% ${off < 0 ? "under" : "over"} the usual ${n2(usual!)} €`}`);
  const labels = [off !== null && off <= -12 ? "💚 Cheap for its size" : off !== null && off >= 15 ? "💸 Pricey for its size" : "", f.size && f.size >= h.spacious ? "📐 Spacious" : ""].filter(Boolean);
  const rent = f.cold && warm ? `💶 <b>${eur(f.cold)} cold</b> · ${estimated ? `about ${eur(warm)} warm (estimated)` : `${eur(warm)} warm`}`
    : warm ? `💶 <b>${eur(warm)} warm</b>` : f.cold ? `💶 <b>${eur(f.cold)} cold</b>` : "💶 Rent not stated";
  // "leider ohne Balkon", "kein Aufzug": what the ad says it doesn't have
  const there = t.replace(/\b(ohne|keine?[nrms]?)\s+(eigene[nrms]?\s+)?[\p{L}-]+((\s+(und|oder)\s+|\/)[\p{Lu}][\p{L}-]+)*/gu, " ");
  const has = HAS.filter(([rx]) => rx.test(there)).map(([, w]) => w);
  const warn = scamSigns(f, usual);
  const body = (f.text || f.snippet || "").replace(/\s*\n\s*/g, " ").trim();
  return [
    [`🏡 <b>${esc(f.title.slice(0, 160))}</b>`, `📍 ${[esc(f.place), f.km !== null ? `${n2(f.km)} km from ${esc(h.city)}` : "", `via ${SITE_NAME[f.source]}`].filter(Boolean).join(" · ")}`].join("\n"),
    labels.length ? `<b>${labels.join(" · ")}</b>` : "",
    [rent, `📏 ${[f.size ? `${n2(f.size)} m²` : "size not stated", f.rooms ? `${n2(f.rooms)} room${f.rooms === 1 ? "" : "s"}` : ""].filter(Boolean).join(" · ")}`, value,
      f.from ? `📅 From ${esc(f.from)}${f.until ? ` to ${esc(f.until)}` : ""}` : "", f.deposit ? `🔐 Deposit ${esc(f.deposit)}` : "", ...(f.notes ?? []).map((n) => `ℹ️ ${esc(n)}`)].filter(Boolean).join("\n"),
    has.length ? has.slice(0, 7).join(" · ") : "",
    warn.length ? `⚠️ <b>Could be a scam:</b> ${esc(warn.join(", "))}. Never pay anything before you've seen the flat.` : "",
    body ? `<i>${esc(body.slice(0, 260))}${body.length > 260 ? "…" : ""}</i>` : "",
    `🔗 <a href="${esc(f.url)}">Open the ad</a>`,
    STATUS[row.status] ? `<b>${STATUS[row.status]}</b>` : "",
  ].filter(Boolean).join("\n\n");
}

export function flatKeyboard(row: Pick<FlatRow, "id" | "status">, h: FlatHunt): Button[][] {
  const b = (text: string, act: string) => ({ text, callback_data: `fl:${act}:${row.id}` });
  if (row.status === "gone") return [];
  if (row.status === "skipped") return [[b("↩️ Undo", "undo")]];
  const write = h.about ? [b("✍️ Message", "msg")] : [];
  if (row.status === "contacted") return [[...write, b("⏭ Skip", "skip")]];
  return [[...write, b("📨 I wrote to them", "wrote")], [...(row.status === "saved" ? [] : [b("⭐ Save", "save")]), b("⏭ Skip", "skip")]];
}

const topicFor = async (cfg: Config, store: Store, tg: Telegram, h: FlatHunt) => inTopic(await topicOf(cfg, store, tg, `flats:${h.id}`));
/** The card in place: a photo's text is its caption. */
async function redraw(tg: Telegram, chat: number | string, msg: number, photo: boolean, text: string, kb: Button[][]): Promise<void> {
  try { if (photo) await tg.editCaption(chat, msg, text, kb); else await tg.editText(chat, msg, text, kb); } catch { /* unchanged, or gone */ }
}

// ---------------------------------------------------------------- one tick
async function takeLock(db: D1Database): Promise<boolean> {
  const t = now();
  const r = await db.prepare(`INSERT INTO kv (k, v) VALUES ('flats_lock', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v WHERE CAST(kv.v AS INTEGER) < ?`)
    .bind(String(t), t - LOCK_SECONDS).run();
  return (r.meta.changes ?? 0) > 0;
}
const jar = (store: Store, src: FlatSource): CookieJar => ({
  read: () => store.kvGet(`cookies_flats_${src}`), write: (c: string) => store.kvSet(`cookies_flats_${src}`, c),
});
export const WATCH: Record<FlatSource, WatchSource> = { kleinanzeigen: "flats_ka", wg_gesucht: "flats_wg", ohne_makler: "flats_om" };

/** Seconds until a site may be asked again: its own backoff here, or the room search's for the same site. */
async function waitFor(store: Store, src: FlatSource): Promise<number> {
  const own = Number((JSON.parse((await store.kvGet(`flats_blocked:${src}`)) || "null") as any)?.until ?? 0) - now();
  const rooms = src === "ohne_makler" ? 0 : await blockSecondsLeft(store, src === "kleinanzeigen" ? "ka" : "wg");
  return Math.max(0, own, rooms);
}
/** A page, noting a refusal: an hour's wait, doubling to six. */
async function ask(store: Store, src: FlatSource, url: string): Promise<string> {
  const key = `flats_blocked:${src}`;
  try {
    const html = await flatPage(src, url, jar(store, src));
    if (await store.kvGet(key)) await store.kvSet(key, "");
    return html;
  } catch (e) {
    if (!(e instanceof Blocked) || e instanceof Gone) throw e;
    const was = JSON.parse((await store.kvGet(key)) || "null") as { until: number; wait: number } | null;
    const wait = Math.min(was ? was.wait * 2 : BLOCK_SECONDS, MAX_BLOCK);
    await store.kvSet(key, JSON.stringify({ until: now() + wait, wait }));
    await store.kvSet(`cookies_flats_${src}`, "");
    throw e;
  }
}

/** One step: the next results page, then up to three flats posted, then one posted ad looked up again. force: also when paused (/flats now). */
export async function flatsStep(env: FlatsEnv, store: Store, tg: Telegram, force = false, only?: string): Promise<string> {
  const cfg = await loadConfig(store);
  if (!cfg) return `flats: ${NO_CONFIG}`;
  if (!cfg.modules.flats) return "flats: off";
  const hunts = (await huntsOf(store, cfg)).filter((h) => (only ? h.id === only : true) && (h.active || (force && only)));
  if (!hunts.length) return "flats: paused";
  const db = env.DB;
  await ensureTable(db);
  if (!(await takeLock(db))) return "flats: another run is still going";
  try {
    for (const h of hunts) await introduce(cfg, store, tg, `flats:${h.id}`, hello(h));
    const did = [await search(db, store, hunts)];
    const posted = await post(db, store, tg, cfg, hunts);
    if (posted) did.push(posted);
    const gone = await recheck(db, store, tg, hunts);
    if (gone) did.push(gone);
    return `flats: ${did.join(", ")}`;
  } finally {
    await store.kvSet("flats_lock", "0");
  }
}
const hello = (h: FlatHunt) =>
  `🏡 <b>Flats in ${esc(h.city)}</b>${h.name !== h.city ? ` for ${esc(h.name)}` : ""} will be posted here: ${limits(h)}.\n\n` +
  `Each card says how its rent per m² compares with the others there. /flats changes the limits, for example /flats rent ${h.max_rent + 100} or /flats size ${h.min_size || 50}.`;
const limits = (h: FlatHunt) => [`up to ${eur(h.max_rent)} warm`, h.min_size ? `from ${h.min_size} m²` : "", h.min_rooms ? `from ${n2(h.min_rooms)} room${h.min_rooms === 1 ? "" : "s"}` : "",
  h.radius_km ? `within ${h.radius_km} km` : "in the city"].filter(Boolean).join(", ");

async function search(db: D1Database, store: Store, hunts: FlatHunt[]): Promise<string> {
  const pages = hunts.flatMap((h) => sourcesOf(h).map((src) => ({ h, src })));
  const start = Number((await store.kvGet("flats_page")) ?? 0) % pages.length;
  for (let k = 0; k < pages.length; k++) {
    const i = (start + k) % pages.length, { h, src } = pages[i];
    if (await waitFor(store, src)) continue;                       // refusing us: the next one
    await store.kvSet("flats_page", String((i + 1) % pages.length));
    let found: Flat[];
    try { found = parseFlats(src, await ask(store, src, searchPage(h, src))); }
    catch (e: any) {
      if (!(e instanceof Blocked)) await noteError(store, WATCH[src], e);
      return `${SITE_NAME[src]}: ${e?.message ?? e}`;
    }
    await noteOk(store, WATCH[src], found.length);
    const fresh = await save(db, h, found);
    return `${h.name} on ${SITE_NAME[src]}: ${found.length} found, ${fresh} new to look at`;
  }
  return "every site is backing off";
}

/** The same flat on another site, or posted again: size and rent, else the title. */
export const flatKey = (f: Flat): string => (f.size && (f.cold || f.warm) ? `${Math.round(f.size)}m ${Math.round(f.cold ?? f.warm!)}${f.cold ? "c" : "w"}`
  : f.title.toLowerCase().replace(/[^\p{L}\d]+/gu, "").slice(0, 80));

async function save(db: D1Database, h: FlatHunt, found: Flat[]): Promise<number> {
  if (!found.length) return 0;
  const ids = found.map((f) => `${f.id}@${h.id}`), keys = found.map(flatKey);
  const known = new Set<string>();
  for (let s = 0; s < ids.length; s += 40) {
    const a = ids.slice(s, s + 40), b = keys.slice(s, s + 40), q = (x: string[]) => x.map(() => "?").join(",");
    const { results } = await db.prepare(`SELECT id, dkey FROM flats WHERE id IN (${q(a)}) OR (hunt=? AND first_seen > ? AND dkey IN (${q(b)}))`)
      .bind(...a, h.id, now() - 45 * 86400, ...b).all<{ id: string; dkey: string }>();
    for (const r of results ?? []) { known.add(r.id); known.add(r.dkey); }
  }
  let fresh = 0;
  for (const [i, f] of found.entries()) {
    if (known.has(ids[i]) || known.has(keys[i])) continue;
    known.add(ids[i]); known.add(keys[i]);
    const why = flatReject(f, h);
    if (!why) fresh++;
    const c = { id: ids[i], hunt: h.id, dkey: keys[i], ...columnsOf(f, kindOf(f)), status: why ? "left" : "new", why, first_seen: now() };
    await db.prepare(`INSERT OR IGNORE INTO flats (${Object.keys(c).join(",")}) VALUES (${Object.keys(c).map(() => "?").join(",")})`)
      .bind(...Object.values(c).map((v) => v ?? null)).run();
  }
  return fresh;
}

/** Open the next flats' ads, check them on the full text, post the ones that still fit. */
async function post(db: D1Database, store: Store, tg: Telegram, cfg: Config, hunts: FlatHunt[]): Promise<string> {
  let sent = 0, left = 0;
  const waiting: { row: FlatRow; h: FlatHunt }[] = [];
  // cheapest per m² first, the searches taking turns
  for (const h of hunts) {
    const { results } = await db.prepare("SELECT * FROM flats WHERE hunt=? AND status='new' ORDER BY rate IS NULL, rate, first_seen LIMIT ?").bind(h.id, POST_PER_TICK).all<FlatRow>();
    (results ?? []).forEach((row, i) => waiting.splice(Math.min(waiting.length, i * hunts.length), 0, { row, h }));
  }
  for (const { row, h } of waiting.slice(0, POST_PER_TICK)) {
    if (await waitFor(store, row.source)) continue;
    const again = async (why: string) => { const n = row.attempts + 1; await setFlat(db, row.id, n >= MAX_ATTEMPTS ? { attempts: n, status: "left", why: `failed: ${why.slice(0, 80)}` } : { attempts: n }); };
    let f = flatOf(row);
    try {
      const more = parseFlatAd(row.source, await ask(store, row.source, row.url));
      if (!more) { await setFlat(db, row.id, { status: "gone", why: "taken down" }); left++; continue; }
      // what the ad's page doesn't say stays as the results page had it
      f = { ...f, ...Object.fromEntries(Object.entries(more).filter(([, v]) => v !== null && v !== undefined && v !== "")) };
    } catch (e: any) {
      if (e instanceof Gone) { await setFlat(db, row.id, { status: "gone", why: "taken down" }); left++; continue; }
      if (e instanceof Blocked) continue;                          // later, when the site answers again
      await again(String(e?.message ?? e)); continue;
    }
    const kind = kindOf(f), why = flatReject(f, h), cols = columnsOf(f, kind);
    if (why) { await setFlat(db, row.id, { ...cols, status: "left", why }); left++; continue; }
    const shown = { ...row, ...cols, status: "posted" } as FlatRow;
    const text = flatCard(shown, h, await usualRate(db, h)), extra = { ...tg.keyboard(flatKeyboard(shown, h)), ...(await topicFor(cfg, store, tg, h)) };
    let r: any = null, photo = 0;
    // a photo's caption holds 1024 characters as shown: a longer card goes out as text
    if (f.image && text.replace(/<[^>]+>/g, "").length <= 1000) try { r = await tg.sendPhoto(f.image, text, undefined, extra); photo = 1; } catch { /* no photo, then */ }
    try { r ??= await tg.send(text, extra); }
    catch (e: any) { if (String(e?.message).includes(" 429")) break; await again(String(e?.message ?? e)); continue; }
    await setFlat(db, row.id, { ...cols, status: "posted", posted_at: now(), msg_id: r?.result?.message_id, photo });
    sent++;
  }
  return [sent ? `${sent} posted` : "", left ? `${left} left out after reading the ad` : ""].filter(Boolean).join(", ");
}

/** One posted or saved flat a tick, every two days each: taken down, its card says so. */
async function recheck(db: D1Database, store: Store, tg: Telegram, hunts: FlatHunt[]): Promise<string> {
  const t = now();
  const row = await db.prepare(
    `SELECT * FROM flats WHERE status IN ('posted','saved','contacted') AND hunt IN (${hunts.map(() => "?").join(",")}) AND COALESCE(checked_at, posted_at) < ?
     ORDER BY COALESCE(checked_at, posted_at) LIMIT 1`).bind(...hunts.map((h) => h.id), t - RECHECK_AFTER).first<FlatRow>();
  if (!row || (await waitFor(store, row.source))) return "";
  let there = true;
  try { there = !!parseFlatAd(row.source, await ask(store, row.source, row.url)); }
  catch (e) { if (e instanceof Gone) there = false; else return ""; }
  if (there) { await setFlat(db, row.id, { checked_at: t }); return ""; }
  await setFlat(db, row.id, { status: "gone", why: "taken down", checked_at: t });
  const h = hunts.find((x) => x.id === row.hunt)!;
  if (row.msg_id) await redraw(tg, tg.chat, row.msg_id, !!row.photo, flatCard({ ...row, status: "gone" }, h, await usualRate(db, h)), []);
  return "1 no longer listed";
}

// ---------------------------------------------------------------- /flats
/** Which search a message is about: the one named, the one whose topic it's in, the sender's, else the only one; null = all. */
async function huntOf(cfg: Config, store: Store, hunts: FlatHunt[], msg: any, from: any, name = ""): Promise<FlatHunt | null> {
  const named = hunts.find((h) => h.id === name.toLowerCase());
  if (named) return named;
  const thread = Number(msg?.message_thread_id) || 0;
  if (thread) for (const h of hunts) if ((await knownTopic(cfg, store, `flats:${h.id}`)) === thread) return h;
  const user = String(from?.username ?? "").toLowerCase();
  return hunts.find((h) => h.telegram && (h.telegram === String(from?.id) || (!!user && h.telegram.replace(/^@/, "").toLowerCase() === user)))
    ?? (hunts.length === 1 ? hunts[0] : null);
}

async function boardOf(db: D1Database, h: FlatHunt, store: Store): Promise<[string, Button[][]]> {
  await ensureTable(db);
  const { results } = await db.prepare("SELECT status, COUNT(*) n FROM flats WHERE hunt=? GROUP BY status").bind(h.id).all<{ status: string; n: number }>();
  const c = Object.fromEntries((results ?? []).map((r) => [r.status, r.n]));
  const { results: left } = await db.prepare("SELECT substr(why, 1, instr(why, ':') - 1) k, COUNT(*) n FROM flats WHERE hunt=? AND status='left' AND first_seen > ? GROUP BY k ORDER BY n DESC")
    .bind(h.id, now() - 7 * 86400).all<{ k: string; n: number }>();
  const usual = await usualRate(db, h);
  const wait = (await Promise.all(sourcesOf(h).map(async (s) => [s, await waitFor(store, s)] as const))).filter(([, w]) => w);
  const text = [
    `${h.icon} <b>Flats in ${esc(h.city)}</b>${h.name !== h.city ? ` · ${esc(h.name)}` : ""}${h.active ? "" : " · ⏸ paused"}`,
    `${limits(h)}\nfrom ${sourcesOf(h).map((s) => SITE_NAME[s]).join(", ")}`,
    usual ? `Usual rent there: <b>${n2(usual)} €/m² cold</b>${h.typical_m2 ? "" : " (the middle of the flats seen lately)"}` : "Usual rent there: still learning it from the ads",
    `🆕 ${c.posted ?? 0} posted · ⭐ ${c.saved ?? 0} saved · 📨 ${c.contacted ?? 0} written to`,
    left?.length ? `<i>Left out this week: ${left.map((l) => `${l.n} ${({ rent: "too expensive", size: "too small", rooms: "too few rooms", distance: "too far", kind: "not a normal flat (WG room, sublet…)", word: "your skip words" } as Record<string, string>)[l.k] ?? "couldn't be read"}`).join(", ")}</i>` : "",
    wait.map(([s, w]) => `⏳ ${SITE_NAME[s]} is refusing requests, trying again in ${fmtLeft(w)}`).join("\n"),
    `<i>/flats rent 950 · /flats size 60 · /flats rooms 2 · /flats km 15 · /flats saved · /flats now</i>`,
  ].filter(Boolean).join("\n\n");
  const step = (what: string, d: number, label: string): Button => ({ text: label, callback_data: `fl:set:${h.id}:${what}:${d > 0 ? "+" : ""}${d}` });
  return [text, [
    [step("rent", -50, "−50 €"), { text: `${h.max_rent} €`, callback_data: "fl:noop" }, step("rent", 50, "+50 €")],
    [step("size", -5, "−5 m²"), { text: `${h.min_size} m²`, callback_data: "fl:noop" }, step("size", 5, "+5 m²")],
    [step("km", -5, "−5 km"), { text: `${h.radius_km} km`, callback_data: "fl:noop" }, step("km", 5, "+5 km")],
    [{ text: h.active ? "⏸ Pause" : "▶️ Start", callback_data: `fl:set:${h.id}:${h.active ? "off" : "on"}` }, { text: "⭐ Saved", callback_data: `fl:saved:${h.id}` }, { text: "🔄 Check now", callback_data: `fl:now:${h.id}` }],
  ]];
}

const SETS: Record<string, [keyof Change & ("max_rent" | "min_size" | "min_rooms" | "radius_km"), number, number, (n: number) => string]> = {
  rent: ["max_rent", 100, 10000, (n) => `up to ${eur(n)} warm`], size: ["min_size", 0, 500, (n) => `from ${n2(n)} m²`],
  rooms: ["min_rooms", 0, 10, (n) => `from ${n2(n)} rooms`], km: ["radius_km", 0, 200, (n) => `within ${n2(n)} km`],
};
/** rent|size|rooms|km with a number or ±n, on, off. Ads left out by a limit in the last two weeks are looked at again. */
export async function setHunt(db: D1Database, store: Store, h: FlatHunt, what: string, value = ""): Promise<string> {
  const saved: Change = JSON.parse((await store.kvGet(`flats_set:${h.id}`)) ?? "{}");
  const keep = (c: Change) => store.kvSet(`flats_set:${h.id}`, JSON.stringify({ ...saved, ...c }));
  if (what === "on" || what === "off") { await keep({ active: what === "on" }); return what === "on" ? `▶️ Looking for flats in ${h.city}` : `⏸ The flat search in ${h.city} is paused`; }
  const s = SETS[({ max: "rent", price: "rent", m2: "size", "m²": "size", radius: "km", room: "rooms" } as Record<string, string>)[what] ?? what];
  const n = amount(value.replace(/^[+-]/, ""));
  if (!s || (n === null && !/^[+-]?0+$/.test(value))) return "Try /flats rent 950, /flats size 60, /flats rooms 2, /flats km 15, /flats on, /flats off, /flats saved or /flats now";
  const [key, min, max, say] = s;
  const v = Math.min(max, Math.max(min, value.startsWith("+") ? h[key] + (n ?? 0) : value.startsWith("-") ? h[key] - (n ?? 0) : n ?? 0));
  await keep({ [key]: v });
  await ensureTable(db);
  const changed = { ...h, [key]: v };
  const { results } = await db.prepare("SELECT * FROM flats WHERE hunt=? AND status IN ('left','new') AND first_seen > ?").bind(h.id, now() - 14 * 86400).all<FlatRow>();
  let back = 0;
  for (const r of results ?? []) {
    if (r.status === "left" && !LIMIT.test(r.why ?? "")) continue;
    const why = flatReject(flatOf(r), changed);
    if (r.status === "left" && !why) { await setFlat(db, r.id, { status: "new", why: null, attempts: 0 }); back++; }
    else if (r.status === "new" && why) await setFlat(db, r.id, { status: "left", why });
  }
  return `Flats in ${h.city}: ${say(v)}${back ? `. ${back} seen earlier fit${back === 1 ? "s" : ""} now, coming up` : ""}`;
}

async function sendSaved(db: D1Database, store: Store, tg: Telegram, cfg: Config, h: FlatHunt): Promise<void> {
  await ensureTable(db);
  const { results } = await db.prepare("SELECT * FROM flats WHERE hunt=? AND status IN ('saved','contacted') ORDER BY status DESC, posted_at DESC LIMIT 20").bind(h.id).all<FlatRow>();
  const line = (r: FlatRow) => { const f = flatOf(r), w = warmOf(f); return `${r.status === "saved" ? "⭐" : "📨"} <a href="${esc(r.url)}">${esc(r.title.slice(0, 90))}</a>\n      ` +
    [f.size ? `${n2(f.size)} m²` : "", f.rooms ? `${n2(f.rooms)} rooms` : "", w.warm ? `${w.estimated ? "about " : ""}${eur(w.warm)} warm` : "", esc(f.place)].filter(Boolean).join(" · "); };
  await tg.send(results?.length ? `⭐ <b>Saved flats</b> and the ones written to\n\n${results.map(line).join("\n\n")}` : "⭐ Nothing saved yet. ⭐ Save on a flat's card puts it here.", await topicFor(cfg, store, tg, h));
}

/** /flats [name] [what] [value] - for anyone in the group. */
export async function flatsCommand(env: FlatsEnv, store: Store, tg: Telegram, cfg: Config | null, msg: any, where: Record<string, unknown>): Promise<void> {
  const say = (t: string, o: Record<string, unknown> = {}) => tg.send(t, { ...where, ...o }, String(msg.chat.id));
  if (!cfg?.modules.flats) { await say(cfg ? "🏡 There's no flat search in the config (flats: in neustart.yaml)." : NO_CONFIG); return; }
  const hunts = await huntsOf(store, cfg);
  let args = String(msg.text ?? "").trim().split(/\s+/).slice(1);
  let h = await huntOf(cfg, store, hunts, msg, msg.from, args[0]);
  if (h && args[0]?.toLowerCase() === h.id) args = args.slice(1);
  if (args.length && !h) { await say(`Which one? ${hunts.map((x) => `/flats ${x.id} ${args.join(" ")}`).join(" or ")}`.replace(/[<>&]/g, "")); return; }
  const what = (args[0] ?? "").toLowerCase();
  if (h && what === "saved") return sendSaved(env.DB, store, tg, cfg, h);
  if (h && what === "now") await say((await flatsStep(env, store, tg, true, h.id)).replace(/^flats: /, "Checked: "));
  else if (h && what) await say(esc(await setHunt(env.DB, store, h, what, args[1] ?? "")));
  const after = await huntsOf(store, cfg);
  for (const x of h ? after.filter((y) => y.id === h!.id) : after) { const [t, kb] = await boardOf(env.DB, x, store); await say(t, tg.keyboard(kb)); }
}

/** fl:<action>:<id> - pressed by anyone in the group. */
export async function flatsButton(env: FlatsEnv, store: Store, tg: Telegram, cfg: Config | null, cq: any): Promise<void> {
  const db = env.DB, chat = cq.message?.chat?.id, msg = cq.message?.message_id;
  if (!cfg?.modules.flats) { await tg.answerCallback(cq.id, cfg ? "The flat search is switched off" : NO_CONFIG); return; }
  const [, act, id = "", what = "", value = ""] = String(cq.data).split(":");
  const hunts = await huntsOf(store, cfg);
  if (act === "set" || act === "now" || act === "saved") {
    const h = hunts.find((x) => x.id === id);
    if (!h) { await tg.answerCallback(cq.id, "That search isn't in the config any more"); return; }
    if (act === "saved") { await tg.answerCallback(cq.id); return sendSaved(db, store, tg, cfg, h); }
    if (act === "now") await tg.answerCallback(cq.id, "Checking…");
    else await tg.answerCallback(cq.id, await setHunt(db, store, h, what, value));
    if (act === "now") await flatsStep(env, store, tg, true, h.id);
    const x = (await huntsOf(store, cfg)).find((y) => y.id === id)!, [t, kb] = await boardOf(db, x, store);
    try { await tg.editText(chat, msg, t, kb); } catch { /* unchanged */ }
    return;
  }
  await ensureTable(db);
  const row = act === "noop" ? null : await db.prepare("SELECT * FROM flats WHERE id=?").bind(id).first<FlatRow>();
  const h = hunts.find((x) => x.id === row?.hunt);
  if (!row || !h) { await tg.answerCallback(cq.id, act === "noop" ? "" : "Unknown flat"); return; }
  if (act === "msg") { await tg.answerCallback(cq.id, "Writing the message…"); return message(env, store, tg, cfg, h, row, msg); }
  const to = ({ save: "saved", wrote: "contacted", skip: "skipped", undo: row.was && row.was !== "skipped" ? row.was : "posted" } as Record<string, string>)[act];
  if (!to) { await tg.answerCallback(cq.id); return; }
  await setFlat(db, row.id, { status: to, was: row.status });
  await tg.answerCallback(cq.id, act === "undo" ? "↩️ Undone" : STATUS[to]);
  const shown = { ...row, status: to };
  const text = to === "skipped" ? `⏭ Skipped: <a href="${esc(row.url)}">${esc(row.title.slice(0, 120))}</a>` : flatCard(shown, h, await usualRate(db, h));
  // pressed under the written message: that one only loses its button, the flat's card changes
  const card = !msg || (act === "wrote" && row.msg_id && msg !== row.msg_id) ? row.msg_id : msg;
  if (msg && card !== msg) try { await tg.clearKeyboard(chat, msg); } catch { /* gone */ }
  if (card) await redraw(tg, chat, card, card === msg ? !!cq.message?.photo : !!row.photo, text, flatKeyboard(shown, h));
}

// ---------------------------------------------------------------- the message to the landlord
export const messagePrompt = (h: FlatHunt) => `You write the first message to a landlord or letting agent about a flat, for the person described below.

ABOUT THEM (the only facts you may use):
${h.about}

Rules:
- In the ad's language (German: formal "Sie"). 90 to 140 words, plain paragraphs, no bullet points, no emojis, no subject line.
- Open with the flat itself: one concrete detail from the ad that suits them. Then who is moving in, how the rent is paid, from when, and that documents (such as SCHUFA and proof of income) can be brought along - only what the facts support.
- Answer what the ad asks applicants to say, if the facts cover it. If they don't, leave it out.
- Ask for a viewing appointment.
- Use the contact's name if the ad gives one, else "Guten Tag,".
- Never invent facts, numbers, jobs or dates. No flattery, no clichés.
- Sign with: ${h.full_name || h.name}
Reply with the message only.`;

async function message(env: FlatsEnv, store: Store, tg: Telegram, cfg: Config, h: FlatHunt, row: FlatRow, under?: number): Promise<void> {
  const f = flatOf(row), where = await topicFor(cfg, store, tg, h);
  try {
    const r = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST", headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: env.OPENAI_MODEL, messages: [{ role: "system", content: messagePrompt(h) },
        { role: "user", content: [`Title: ${f.title}`, `Place: ${f.place}`, f.size ? `Size: ${n2(f.size)} m²` : "", f.rooms ? `Rooms: ${n2(f.rooms)}` : "", f.from ? `Free from: ${f.from}` : "", "", (f.text || f.snippet).slice(0, 5000)].join("\n") }] }),
    });
    if (!r.ok) throw new Error(`OpenAI ${r.status}: ${(await r.text()).slice(0, 200)}`);
    const text = String(((await r.json()) as any)?.choices?.[0]?.message?.content ?? "").trim();
    if (!text) throw new Error("OpenAI gave no text");
    await aiWorked(store);
    await tg.send(`✍️ <b>Message for ${esc(row.title.slice(0, 100))}</b> <i>(tap it to copy, send it yourself)</i>\n\n<pre>${esc(text.slice(0, 3500))}</pre>`,
      { ...where, ...(under ? { reply_to_message_id: under } : {}), ...tg.keyboard([[{ text: "📨 I wrote to them", callback_data: `fl:wrote:${row.id}` }]]) });
  } catch (e: any) {
    await aiFailed(store, tg, e);
    console.error(`flat message failed for ${row.id}:`, e?.message ?? e);
    await tg.send("Couldn't write it right now - try the button again in a bit.", where);
  }
}

/** One line for /status. */
export async function flatsLine(store: Store, db: D1Database): Promise<string> {
  await ensureTable(db);
  const cfg = await loadConfig(store);
  const on = cfg ? (await huntsOf(store, cfg)).filter((h) => h.active) : [];
  if (!on.length) return "Flats:           ⏸ paused";
  const r = await db.prepare("SELECT SUM(status='posted') open, SUM(status='saved') saved, MAX(posted_at) t FROM flats").first<{ open: number | null; saved: number | null; t: number | null }>();
  return `Flats:           ✅ ${r?.open ?? 0} posted, ${r?.saved ?? 0} saved` + (r?.t ? `, last one ${fmtLeft(Math.max(0, now() - r.t))} ago` : "");
}
