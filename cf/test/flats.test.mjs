// Offline tests for the flat search: reading the three sites, the rules, the
// card's numbers, a tick from results page to card, the buttons and /flats.
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

const SRC = new URL("../src/", import.meta.url).pathname;
const SCHEMA = readFileSync(new URL("../schema.sql", import.meta.url), "utf8").replace(/-- bike alerts[\s\S]*$/, "");
class Stmt {
  constructor(db, sql) { this.db = db; this.sql = sql; this.args = []; }
  bind(...a) { this.args = a.map((x) => (x === undefined ? null : typeof x === "boolean" ? Number(x) : x)); return this; }
  async first() { return this.db.prepare(this.sql).get(...this.args) ?? null; }
  async all() { return { results: this.db.prepare(this.sql).all(...this.args) }; }
  async run() { const r = this.db.prepare(this.sql).run(...this.args); return { meta: { changes: r.changes } }; }
}
const makeDB = () => { const db = new DatabaseSync(":memory:"); db.exec(SCHEMA); return { prepare: (s) => new Stmt(db, s), raw: db }; };

// ---------------------------------------------------------------- pages, cut down to what is read
const kaCard = (a) => `<article class="x" data-adid="${a.n}" data-href="/s-anzeige/f/${a.n}-203-1"><script type="application/ld+json">${JSON.stringify({ title: a.title, description: a.snippet ?? "", contentUrl: a.image ?? "" })}</script>
  <svg></svg><span>${a.place ?? "04109 Leipzig"}</span><span class="d">(${a.km ?? 2} km)</span><a class="t" href="/s-anzeige/f/${a.n}-203-1">${a.title}</a><p>${a.size} m² · ${a.rooms} Zi.</p><p class="x text-title3 y">${a.cold} €</p></article>`;
const kaAd = (a) => `<html><p id="viewad-description-text">${a.text ?? "Schöne Wohnung.<br/>Mit Balkon."}</p><ul>${Object.entries({ Wohnfläche: `${a.size} m²`, Zimmer: a.rooms, ...(a.warm ? { Warmmiete: `${a.warm} €` } : {}), "Verfügbar ab": "März 2027", "Kaution / Genoss.-Anteile": "1.500 €", ...(a.fields ?? {}) })
  .map(([k, v]) => `<li class="addetailslist--detail">\n${k}<span class="v">\n${v}\n</span></li>`).join("")}</ul></html>`;
const wgCard = (a) => `<div id="liste-details-ad-${a.n}" class="c" data-id="${a.n}"><a href="/wohnungen-in-Leipzig-Mitte.${a.n}.html" aria-label="${a.title}"></a><img data-src="https://img.wg-gesucht.de/media/${a.n}.small.jpg">
  <div id="card-${a.n}-price">${a.warm} &euro;</div><span>${a.size} m&sup2;</span><div class="card-details-text x" title="${a.rooms}-Zimmer-Wohnung Leipzig Leipzig Mitte   Hauptweg 1"></div>
  <div id="card-${a.n}-dates"><span class="material-symbols-rounded">event</span> ${a.from}${a.until ? ` - ${a.until}` : ""}</div><div id="card-${a.n}-advertiser">x</div></div>`;
const wgAd = (a) => `<html><div><div id="ad_description_text"><p>${a.text ?? "Ruhige Lage."}</p></div></div>${[["Miete", `${a.cold}€`], ["Kaution", "900€"], ["frei ab", a.from]].map(([k, v]) => `<span class="section_panel_detail">${k}:</span> <span class="section_panel_value">${v}</span>`).join("")}</html>`;
const omCard = (a) => `<a href="/immobilie/${a.n}/" data-om-id="${a.n}" data-om-type="${a.type ?? "RENT"}"><img src="https://om.example/${a.n}.jpg"><h4 class="h">${a.title}</h4><div><svg d="M12345 678"></svg><span> ${a.place ?? "04103 Leipzig"} </span></div>${a.km ? `<span>${a.km} km von Leipzig</span>` : ""}
  <div title="Wohnfläche"><i></i>${a.size} m²</div><div title="Zimmer"><i></i>${a.rooms}</div><b> ${a.cold} €</b></a>`;
const omAd = (a) => `<html><table><tr><td><div> Kaltmiete </div></td> <td>${a.cold} €</td></tr><tr><td><div>Summe Nebenkosten/Heizkosten</div></td><td>${a.costs} €</td></tr><tr><td><div>Mietsicherheit</div></td><td>2.000 €</td></tr></table><div class="prose x">Text der Anzeige</div></html>`;

const site = { ka: [], wg: [], om: [], ads: {}, refuse: {}, asked: [] };
const tgLog = [], ai = [];
let msgId = 10, photoFails = false;
const PAD = `<!--${"x".repeat(4000)}-->`;
const html = (s) => new Response(s + PAD, { headers: { "content-type": "text/html" } });
globalThis.fetch = async (url, init = {}) => {
  url = String(url);
  if (url.includes("api.telegram.org")) {
    const method = url.split("/").pop(), body = JSON.parse(init.body);
    for (const b of (body.reply_markup?.inline_keyboard ?? []).flat()) assert.ok(new TextEncoder().encode(b.callback_data).length <= 64, b.callback_data);
    if (method === "sendPhoto" && photoFails) return Response.json({ ok: false, description: "wrong file" }, { status: 400 });
    tgLog.push({ method, body });
    return Response.json({ ok: true, result: method === "createForumTopic" ? { message_thread_id: 800 + tgLog.length } : { message_id: ++msgId } });
  }
  if (url.includes("api.openai.com")) { ai.push(JSON.parse(init.body)); return Response.json({ choices: [{ message: { content: "Guten Tag, <gern> besichtigen." } }] }); }
  site.asked.push(url);
  const key = url.includes("kleinanzeigen.de") ? "ka" : url.includes("wg-gesucht.de") ? "wg" : url.includes("ohne-makler.net") ? "om" : "";
  if (!key) throw new Error("unexpected fetch " + url);
  if (site.refuse[key]) return new Response("Access Denied", { status: 403 });
  const n = /\/s-anzeige\/f\/(\d+)-|\.(\d+)\.html$|\/immobilie\/(\d+)\//.exec(url)?.slice(1).find(Boolean);
  if (n && !/\.0\.html$/.test(url)) { const ad = site.ads[n]; return ad === undefined || ad === 404 ? new Response("", { status: 404 }) : html(ad); }
  return html(key === "ka" ? site.ka.map(kaCard).join("") : key === "wg" ? site.wg.map(wgCard).join("") : site.om.map(omCard).join(""));
};
console.error = () => {};

const F = await import(SRC + "flats.ts");
const S = await import(SRC + "flatsites.ts");
const { normalize } = await import(SRC + "config.ts");
const { Store } = await import(SRC + "store.ts");
const { Telegram } = await import(SRC + "telegram.ts");
const worker = (await import(SRC + "index.ts")).default;
let pass = 0;
const ok = async (name, fn) => { await fn(); pass++; console.log("  ✓", name); };

const HUNT = { name: "Sam", city: "Leipzig", kleinanzeigen: "leipzig/l4233", wg_gesucht: "https://www.wg-gesucht.de/wohnungen-in-Leipzig.77.2.1.0.html",
  ohne_makler: "https://www.ohne-makler.net/immobilien/wohnung-mieten/sachsen/leipzig/", max_rent: 900, min_size: 50, min_rooms: 2, radius_km: 10, telegram: "@samlee", topic: 60 };
const CONFIG = { city: "Berlin", modules: { rooms: false, finds: false, jobs: false, casual_jobs: false }, flats: [HUNT] };
const h = normalize(CONFIG).flats[0];
const flat = (o = {}) => ({ id: "ka-1", source: "kleinanzeigen", url: "https://x", title: "2-Zimmer-Wohnung mit Balkon", place: "04109 Leipzig", km: 2, image: "", snippet: "", size: 60, rooms: 2, cold: 600, warm: null, ...o });

console.log("\n1. the config");
await ok("a flats: section switches it on; one search or a list; broken ones say why", () => {
  assert.equal(normalize(CONFIG).modules.flats, true); assert.equal(normalize({ city: "Berlin" }).modules.flats, false);
  assert.equal(normalize({ ...CONFIG, modules: { flats: false } }).modules.flats, false);
  const one = normalize({ city: "Leipzig", kleinanzeigen: "leipzig/l4233", flats: { max_rent: 800 } });
  assert.equal(one.flats[0].id, "leipzig"); assert.equal(one.flats[0].ka.id, "4233"); assert.equal(one.topics["flats:leipzig"], undefined);
  assert.equal(h.spacious, 63); assert.equal(normalize(CONFIG).topics["flats:sam"], 60);
  const bad = normalize({ ...CONFIG, flats: [HUNT, HUNT, { name: "Kim", city: "Halle" }, { name: "Lou", city: "Halle", wg_gesucht: "https://evil.example/www.wg-gesucht.de/" }] });
  assert.equal(bad.flats.length, 1);
  assert.match(bad.problems.join("\n"), /two searches are called sam[\s\S]*Kim's search has nowhere to look[\s\S]*Lou's wg_gesucht isn't a wg-gesucht.de search address/);
});

console.log("\n2. the sites");
await ok("numbers as the ads write them", () =>
  assert.deepEqual(["1.183,50 €", "82,72 m²", "2,5", "1100€", "1.100", "VB", "", undefined].map(S.amount), [1183.5, 82.72, 2.5, 1100, 1100, null, null, null]));
await ok("Kleinanzeigen: cold rent, size, rooms, distance; the search is wider than the limits", () => {
  const [f] = S.parseFlats("kleinanzeigen", kaCard({ n: 11, title: "Helle Wohnung", size: "61,66", rooms: "2,5", cold: "1.040", km: 7 }));
  assert.deepEqual([f.id, f.place, f.km, f.size, f.rooms, f.cold, f.warm], ["ka-11", "04109 Leipzig", 7, 61.66, 2.5, 1040, null]);
  assert.equal(S.searchPage(h, "kleinanzeigen"), "https://www.kleinanzeigen.de/s-wohnung-mieten/leipzig/anzeige:angebote/preis::1170/c203l4233r10+wohnung_mieten.qm_d:40%2C");
  const ad = S.parseFlatAd("kleinanzeigen", kaAd({ size: 61, rooms: 2, warm: "1.200", fields: { Tauschangebot: "Nur Tausch" } }));
  assert.deepEqual([ad.warm, ad.from, ad.deposit, ad.notes], [1200, "März 2027", "1.500 €", ["Tausch: Nur Tausch"]]);
  assert.equal(S.parseFlatAd("kleinanzeigen", "<html>Ergebnisse</html>"), null, "a deleted ad leads to the results");
});
await ok("Kleinanzeigen's new ad page is read too, and its cookie is neither kept nor sent", async () => {
  const row = (k, v) => `<li class="flex justify-between x"><span>${k}</span><span class="y">${v}</span></li>`;
  const ad = S.parseFlatAd("kleinanzeigen", `<h2>Beschreibung</h2><div id="viewad-description-text" class="b" style="--x: url(/a.svg);">Hell.<br />Ruhig.</div></div><h2>Nachricht schreiben</h2><button>Nachricht senden</button><p>x</p><ul>${row("Wohnfläche", "90 m²")}${row("Zimmer", "2")}${row("Warmmiete", "1.225 €")}${row("Kaution / Genoss.-Anteile", "2.000 €")}</ul>`);
  assert.deepEqual([ad.text, ad.size, ad.rooms, ad.warm, ad.deposit], ["Hell.\nRuhig.", 90, 2, 1225, "2.000 €"]);
  const { get } = await import(SRC + "scraper.ts"), real = globalThis.fetch; let jar = "__ka_vip-astro-v1=enabled; a=1", sent;
  globalThis.fetch = async (_u, i) => { sent = i.headers.Cookie; return new Response(`<p id="viewad-description-text">x</p>`, { headers: [["set-cookie", "__ka_vip-astro-v1=enabled; Path=/"], ["set-cookie", "b=2; Path=/"]] }); };
  await get("https://www.kleinanzeigen.de/s-anzeige/x/1-203-1", { read: async () => jar, write: async (c) => { jar = c; } }); globalThis.fetch = real;
  assert.equal(sent, "a=1"); assert.equal(jar, "a=1; b=2");
});
await ok("WG-Gesucht: warm rent, dates, place once", () => {
  const [f] = S.parseFlats("wg_gesucht", wgCard({ n: 21, title: "Altbau", size: 74, rooms: 3, warm: 890, from: "01.02.2027", until: "30.07.2027" }));
  assert.deepEqual([f.id, f.place, f.size, f.rooms, f.cold, f.warm, f.from, f.until], ["wg-21", "Leipzig Mitte Hauptweg 1", 74, 3, null, 890, "01.02.2027", "30.07.2027"]);
  assert.match(f.image, /21\.sized\.jpg/);
  const ad = S.parseFlatAd("wg_gesucht", wgAd({ cold: 700, from: "01.02.2027" })); assert.deepEqual([ad.cold, ad.deposit, ad.text], [700, "900€", "Ruhige Lage."]);
});
await ok("ohne-makler: rentals only, the place isn't an icon's numbers, cold + costs = warm", () => {
  const [f, none] = S.parseFlats("ohne_makler", omCard({ n: 31, title: "Garten", size: "82,72", rooms: 3, cold: "1.198", km: "16,3" }) + omCard({ n: 32, title: "Haus", type: "BUY", size: 1, rooms: 1, cold: 1 }));
  assert.equal(none, undefined); assert.deepEqual([f.id, f.place, f.km, f.size, f.rooms, f.cold], ["om-31", "04103 Leipzig", 16.3, 82.72, 3, 1198]);
  const ad = S.parseFlatAd("ohne_makler", omAd({ cold: 825, costs: 170 })); assert.deepEqual([ad.cold, ad.warm, ad.deposit, ad.text], [825, 995, "2.000 €", "Text der Anzeige"]);
});
await ok("typing mistakes in an ad's form count as not stated", () =>
  assert.deepEqual(S.parseFlats("kleinanzeigen", kaCard({ n: 1, title: "x", size: 1, rooms: 25, cold: 500 })).map((f) => [f.size, f.rooms]), [[null, null]]));

console.log("\n3. the rules");
await ok("what isn't a whole flat for the long run", () => {
  const kind = (title, o = {}) => F.kindOf(flat({ title, ...o }));
  for (const [t, k] of [["1 Zimmer in einer 2er WG", "shared"], ["Möbliertes Zimmer frei", "shared"], ["Zwischenmiete: 2-Zimmer-Wohnung", "temporary"], ["Möblierte Wohnung für 6 Mon.", "temporary"],
    ["Tauschwohnung 3 Zimmer", "swap"], ["3-Zimmer-Seniorenwohnung", "senior"], ["Suche 2-Zimmer-Wohnung", "wanted"], ["Studentenapartment am Campus", "students"],
    ["2-Zimmer-Wohnung mit Balkon", null], ["2 Zimmer, WG geeignet", null], ["Wohnung, keine WG", null], ["Drei Zimmer, Küche, Bad", null], ["Familientraum! Wohnung sucht neue Familie", null]]) assert.equal(kind(t), k, t);
  assert.equal(kind("Wohnung", { from: "01.02.2027", until: "30.07.2027" }), "temporary"); assert.equal(kind("Wohnung", { from: "01.02.2027", until: "01.08.2028" }), null, "more than a year");
  assert.equal(kind("Wohnung", { text: "WBS erforderlich" }), "wbs"); assert.equal(kind("Wohnung", { text: "Kein WBS nötig" }), null);
  assert.equal(kind("Wohnung", { notes: ["Tausch: Nur Tausch"] }), "swap"); assert.equal(kind("Wohnung", { text: "Der Mietvertrag ist unbefristet." }), null);
});
await ok("the limits, with leeway for an estimated warm rent; allow and skip", () => {
  const why = (o, x = h) => F.flatReject(flat(o), x);
  assert.equal(why({}), null);
  assert.match(why({ size: 45 }), /^size: 45 m², under 50/); assert.match(why({ rooms: 1 }), /^rooms: /); assert.match(why({ km: 14 }), /^distance: /); assert.equal(why({ km: 10.4 }), null);
  assert.equal(why({ cold: 780 }), null, "about 960 warm: within the leeway"); assert.match(why({ cold: 780, warm: 960 }), /^rent: 960 € warm, over 900/); assert.match(why({ cold: 850 }), /^rent: about /);
  assert.match(why({ title: "WG-Zimmer" }), /^kind: a room in a shared flat/); assert.equal(why({ title: "WG-Zimmer" }, { ...h, allow: ["shared"] }), null);
  assert.match(why({ title: "Wohnung im Souterrain" }, { ...h, skip: ["souterrain"] }), /^word: /);
  assert.equal(why({ size: null, rooms: null, cold: null }), null, "nothing stated: a person decides");
});
await ok("scam signs, and only those", () => {
  assert.deepEqual(F.scamSigns(flat({ text: "Ich lebe im Ausland und schicke die Schlüssel per Post, Zahlung über Airbnb." }), null), ["wants to handle it through Airbnb or Booking", "sends the keys by post", "the owner is abroad"]);
  assert.deepEqual(F.scamSigns(flat({ cold: 200 }), 10), ["costs less than half the usual rent"]);
  assert.deepEqual(F.scamSigns(flat({ text: "Kaution 3 Monatsmieten. Schlüsselübergabe nach Absprache." }), 10), []);
});
await ok("the card: value for its size, spacious, estimated warm rent, nothing unescaped", () => {
  const row = { ...flat({ size: 80, cold: 600, title: "Wohnung <b>& mehr" }), data: JSON.stringify({ place: "04109 Leipzig", snippet: "Mit Balkon und EBK", image: "" }), status: "posted" };
  const t = F.flatCard(row, h, 10);
  assert.match(t, /Wohnung &lt;b&gt;&amp; mehr/); assert.match(t, /💚 Cheap for its size · 📐 Spacious/); assert.match(t, /600 € cold<\/b> · about 840 € warm \(estimated\)/);
  assert.match(t, /7,5 €\/m² cold · 25% under the usual 10 €/); assert.match(t, /🍳 fitted kitchen · 🌤 balcony/); assert.match(t, /2 km from Leipzig · via Kleinanzeigen/);
  assert.doesNotMatch(F.flatCard({ ...row, data: JSON.stringify({ place: "x", snippet: "Leider ohne Balkon, kein Aufzug, mit Keller" }) }, h, 10), /balcony|lift/);
  assert.match(F.flatCard({ ...row, cold: 1000 }, h, 10), /💸 Pricey/); assert.doesNotMatch(F.flatCard(row, h, null), /usual/);
});

console.log("\n4. ticks");
const make = async (config = CONFIG) => { const DB = makeDB(), st = new Store(DB); await st.kvSet("config", JSON.stringify(config));
  return { DB, st, E: { DB, OPENAI_API_KEY: "k", OPENAI_MODEL: "m", FINDS_MODEL: "c", TELEGRAM_BOT_TOKEN: "T", TELEGRAM_CHAT_ID: "-100", TELEGRAM_OWNER_ID: "1", WEBHOOK_SECRET: "s" },
    rows: (w = "1=1") => DB.raw.prepare(`SELECT * FROM flats WHERE ${w} ORDER BY id`).all() }; };
const tg = new Telegram("T", "-100");
const main = await make(), { DB, st, E, rows } = main;
const tick = () => F.flatsStep(E, st, tg);
site.ka = [{ n: 101, title: "2-Zimmer-Wohnung mit Balkon", size: 60, rooms: 2, cold: 600, image: "https://img.kleinanzeigen.de/1" }, { n: 102, title: "Große 3-Zimmer-Wohnung", size: 90, rooms: 3, cold: 630 },
  { n: 103, title: "WG-Zimmer", size: 60, rooms: 3, cold: 300 }, { n: 104, title: "2-Zimmer-Wohnung Nord", size: 55, rooms: 2, cold: 650 }, { n: 105, title: "Zu teuer", size: 80, rooms: 3, cold: 1100 }, { n: 106, title: "Zu klein", size: 41, rooms: 2, cold: 400 }];
site.wg = [{ n: 201, title: "Altbau", size: 74, rooms: 3, warm: 850, from: "01.02.2027" }];
site.om = [{ n: 301, title: "2-Zimmer-Wohnung, gleiche wie oben", size: "60,2", rooms: 2, cold: 600 }, { n: 302, title: "Weit weg", size: 70, rooms: 3, cold: 500, km: "22,1" }];
site.ads = { 101: kaAd({ size: 60, rooms: 2, warm: 780 }), 102: kaAd({ size: 90, rooms: 3, warm: 950 }), 104: kaAd({ size: 55, rooms: 2 }), 201: wgAd({ cold: 680, from: "01.02.2027" }) };
await ok("a results page: the ones that fit are opened, checked on the full ad, posted best value first", async () => {
  assert.match(await tick(), /Sam on Kleinanzeigen: 6 found, 3 new to look at, 2 posted, 1 left out after reading the ad/);
  assert.match(rows("id='ka-102@sam'")[0].why, /^rent: 950 € warm, over 900/, "the warm rent is only on the ad's page");
  assert.deepEqual(rows("status='left'").map((r) => r.id), ["ka-102@sam", "ka-103@sam", "ka-105@sam", "ka-106@sam"]);
  const hello = tgLog.filter((x) => /will be posted here/.test(x.body.text ?? "")); assert.equal(hello.length, 1);
  assert.match(hello[0].body.text, /Flats in Leipzig<\/b> for Sam will be posted here: up to 900 € warm, from 50 m², from 2 rooms, within 10 km/);
  const cards = tgLog.filter((x) => /🏡 <b>.*Wohnung/.test(x.body.text ?? x.body.caption ?? ""));
  assert.deepEqual(cards.map((x) => [x.method, x.body.message_thread_id]), [["sendPhoto", 60], ["sendMessage", 60]]);
  assert.match(cards[0].body.caption, /780 € warm[\s\S]*📅 From März 2027[\s\S]*🔐 Deposit 1\.500 €/);
});
await ok("the next sites in turn; the same flat on another site isn't posted twice", async () => {
  assert.match(await tick(), /WG-Gesucht: 1 found, 1 new to look at, 1 posted/);
  assert.match(await tick(), /ohne-makler\.net: 2 found, 0 new to look at/);
  assert.equal(rows("id='om-301@sam'").length, 0); assert.match(rows("id='om-302@sam'")[0].why, /^distance: 22,1 km/);
  assert.match(await tick(), /Kleinanzeigen: 6 found, 0 new to look at$/);
});
await ok("the usual rent: from ten flats on, without the far ones; the config's own wins", async () => {
  assert.equal(await F.usualRate(DB, h), null);
  const d = await make(); await F.flatsLine(d.st, d.DB);
  const add = (i, rate, km) => d.DB.raw.prepare("INSERT INTO flats (id,hunt,status,rate,km,first_seen) VALUES (?,?,?,?,?,?)").run(`x${i}`, "sam", "left", rate, km, Math.floor(Date.now() / 1000));
  for (let i = 0; i < 9; i++) add(i, 8 + i, 3); for (let i = 20; i < 40; i++) add(i, 30, 25);
  assert.equal(await F.usualRate(d.DB, h), null); add(10, 17, null); assert.equal(await F.usualRate(d.DB, h), 12.5);
  assert.equal(await F.usualRate(d.DB, { ...h, typical_m2: 11 }), 11);
});
await ok("a site that refuses is left alone for an hour, then two; the others go on", async () => {
  site.refuse.wg = true;
  const real = Date.now, base = real(); let plus = 0; Date.now = () => base + plus;
  const w = await make(); const go = () => F.flatsStep(w.E, w.st, tg); const wait = async () => JSON.parse(await w.st.kvGet("flats_blocked:wg_gesucht")).wait;
  site.asked.length = 0;
  for (let i = 0; i < 6; i++) await go();
  assert.equal(site.asked.filter((u) => u.includes("wg-gesucht")).length, 1); assert.equal(await wait(), 3600);
  plus = 3700_000; for (let i = 0; i < 3; i++) await go(); assert.equal(await wait(), 7200);
  site.refuse.wg = false; plus = 12000_000; for (let i = 0; i < 3; i++) await go(); assert.equal(await w.st.kvGet("flats_blocked:wg_gesucht"), "");
  Date.now = real;
});
await ok("an ad taken down before it's read isn't posted, and isn't a site refusing us", async () => {
  site.ka.push({ n: 107, title: "Schon weg, 2-Zimmer-Wohnung", size: 66, rooms: 2, cold: 610 });
  for (let i = 0; i < 3; i++) await tick();
  assert.equal(rows("id='ka-107@sam'")[0].status, "gone"); assert.ok(!(await st.kvGet("flats_blocked:kleinanzeigen")));
});
await ok("a photo Telegram won't take: the card goes out as text", async () => {
  photoFails = true; site.ka.push({ n: 108, title: "Neue 2-Zimmer-Wohnung", size: 67, rooms: 2, cold: 611, image: "https://img.kleinanzeigen.de/8" }); site.ads[108] = kaAd({ size: 67, rooms: 2, warm: 800 });
  for (let i = 0; i < 3; i++) await tick(); photoFails = false;
  assert.deepEqual([rows("id='ka-108@sam'")[0].status, rows("id='ka-108@sam'")[0].photo], ["posted", 0]);
});
await ok("a posted flat is looked up again after two days; taken down: its card says so", async () => {
  DB.raw.prepare("UPDATE flats SET posted_at = posted_at - 3*86400 WHERE id='ka-104@sam'").run(); site.ads[104] = 404;
  const n = tgLog.length; assert.match(await tick(), /1 no longer listed/);
  assert.equal(rows("id='ka-104@sam'")[0].status, "gone"); const e = tgLog.slice(n).find((x) => x.method === "editMessageText"); assert.match(e.body.text, /No longer listed/);
});

console.log("\n5. buttons and /flats");
const hook = async (update) => { const n = tgLog.length; const w = []; await worker.fetch(new Request("https://x/", { method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": "s" }, body: JSON.stringify(update) }), E, { waitUntil: (p) => w.push(p) }); await Promise.all(w); return tgLog.slice(n); };
const say = (text, thread = 60, from = { id: 5, username: "someone" }) => hook({ message: { message_id: ++msgId, text, from, chat: { id: -100, type: "supergroup" }, ...(thread ? { message_thread_id: thread } : {}) } });
const press = (data, m = {}, from = { id: 5, username: "someone" }) => hook({ callback_query: { id: "q", data, from, message: { message_id: 50, chat: { id: -100 }, message_thread_id: 60, ...m } } });
const said = (r) => r.map((x) => x.body.text ?? x.body.caption ?? "").join("\n---\n");
await ok("save, wrote, skip and undo, by anyone in the group; a photo card changes its caption", async () => {
  const id = "ka-101@sam", status = () => rows(`id='${id}'`)[0].status;
  const r = await press(`fl:save:${id}`, { photo: [{}] }); assert.equal(status(), "saved"); assert.match(r.find((x) => x.method === "editMessageCaption").body.caption, /⭐ Saved/);
  await press(`fl:skip:${id}`, { photo: [{}] }); assert.equal(status(), "skipped");
  await press(`fl:undo:${id}`, { photo: [{}] }); assert.equal(status(), "saved", "back to what it was");
  await press(`fl:wrote:${id}`, { photo: [{}] }); assert.equal(status(), "contacted");
  assert.match(said(await say("/flats saved")), /📨 <a[^>]*>2-Zimmer-Wohnung mit Balkon<\/a>\n\s+60 m² · 2 rooms · 780 € warm/);
});
await ok("someone outside the group can't", async () => {
  await hook({ callback_query: { id: "q", data: "fl:skip:wg-201@sam", from: { id: 5 }, message: { message_id: 50, chat: { id: 5, type: "private" } } } });
  assert.equal(rows("id='wg-201@sam'")[0].status, "posted");
});
await ok("/flats: the limits, what was left out and why, ± buttons", async () => {
  const r = await say("/flats"); assert.match(said(r), /Flats in Leipzig<\/b> · Sam\n\nup to 900 € warm[\s\S]*Left out this week: 2 too expensive, 1 [\s\S]*too/);
  assert.equal(r[0].body.reply_markup.inline_keyboard[0][2].callback_data, "fl:set:sam:rent:+50");
});
await ok("a changed limit brings back what it had left out, and lasts over the config", async () => {
  assert.match(said(await say("/flats rent 1000")), /up to 1\.000 € warm\. 1 seen earlier fits now/); assert.equal(rows("id='ka-102@sam'")[0].status, "new");
  await press("fl:set:sam:rent:-50"); assert.equal((await F.huntsOf(st, normalize(CONFIG)))[0].max_rent, 950);
  assert.match(said(await say("/flats size")), /Try \/flats rent/); assert.match(said(await say("/flats size 0")), /from 0 m²/); assert.match(said(await say("/flats sam km 15")), /within 15 km/);
});
await ok("paused: no ticks, but /flats now still looks", async () => {
  await say("/flats off"); assert.equal(await tick(), "flats: paused"); assert.match(said(await say("/flats now")), /Checked: Sam on /); await press("fl:set:sam:on"); assert.doesNotMatch(await tick(), /paused/);
});
await ok("several searches: by topic, by who asks, by name; else it asks which", async () => {
  await st.kvSet("config", JSON.stringify({ ...CONFIG, flats: [HUNT, { ...HUNT, name: "Kim", telegram: "", topic: 61 }] }));
  assert.match(said(await say("/flats", 61)), /· Kim/); assert.doesNotMatch(said(await say("/flats", 61)), /· Sam/);
  assert.match(said(await say("/flats", 99, { id: 7, username: "SamLee" })), /· Sam/);
  assert.match(said(await say("/flats rent 800", 99)), /Which one\? \/flats sam rent 800 or \/flats kim rent 800/);
  await st.kvSet("config", JSON.stringify(CONFIG));
});
await ok("✍️ Message only with about:, from its facts, as text to copy; nothing goes to a landlord", async () => {
  const id = "wg-201@sam", row = rows(`id='${id}'`)[0];
  assert.doesNotMatch(JSON.stringify(F.flatKeyboard(row, h)), /fl:msg/); assert.match(JSON.stringify(F.flatKeyboard(row, { ...h, about: "x" })), /fl:msg/);
  await st.kvSet("config", JSON.stringify({ ...CONFIG, flats: [{ ...HUNT, about: "One person, employed, no pets.", full_name: "Sam Example" }] }));
  const n = site.asked.length, r = await press(`fl:msg:${id}`);
  assert.match(ai[0].messages[0].content, /One person, employed, no pets\.[\s\S]*Sign with: Sam Example/); assert.match(ai[0].messages[1].content, /Title: Altbau[\s\S]*Ruhige Lage/);
  assert.match(said(r), /<pre>Guten Tag, &lt;gern&gt; besichtigen\.<\/pre>/); assert.equal(site.asked.length, n);
});
await ok("the cron: the flats at :09, the casual jobs at :07, on one trigger", async () => {
  const toml = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8"), { CASUAL_CRON } = await import(SRC + "casual.ts");
  assert.ok(toml.includes(`"${CASUAL_CRON}"`), "the trigger in wrangler.toml is the one the code knows");
  const run = async (min) => { const n = site.asked.length, w = []; await worker.scheduled({ cron: CASUAL_CRON, scheduledTime: Date.UTC(2027, 0, 5, 12, min) }, E, { waitUntil: (p) => w.push(p) }); await Promise.all(w); return site.asked.length - n; };
  assert.ok((await run(9)) > 0); assert.equal(await run(7), 0);
});
console.log(`\nall ${pass} flat checks passed`);
