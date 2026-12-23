// Offline tests for people whose jobs are searched on their own (cities,
// rules or a topic of their own on a person): their searches, their rules,
// their rows, their topic - and nothing changed for the others.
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

// ---------------------------------------------------------------- the setup
const CONFIG = {
  city: "Leipzig", modules: { rooms: false, finds: false, casual_jobs: false },
  topics: { jobs: 10 },
  jobs: {
    student_permit: true, cities: [{ name: "Leipzig", radius_km: 30 }], near: ["Halle"], workingstudentjobs: true,
    people: [
      { name: "Alex", searches: ["Werkstudent Data"], title_words: ["data", "daten"], summary: "Data student" },
      { name: "Robin", searches: ["Werkstudent Frontend"], title_words: ["frontend"], summary: "Frontend student" },
      { name: "Sam Lee", id: "sam-lee", searches: ["Marketing", "Data Marketing"], title_words: ["marketing", "data"], summary: "Marketing manager",
        cities: [{ name: "Bamberg", radius_km: 20 }, { name: "Nürnberg", radius_km: 20 }], student_permit: false, telegram: "@samlee", icon: "🦊" },
    ],
  },
};
const ba = (ref, title, firma, ort, o = {}) => ({ referenznummer: ref, stellenangebotsTitel: title, firma, stellenangebotsart: "ARBEIT",
  arbeitszeitVollzeit: !!o.full, homeofficemoeglich: !!o.home, stellenlokationen: [{ adresse: { ort } }] });
const BY_CITY = {
  Leipzig: [ba("L1", "Werkstudent Data (m/w/d)", "Alpha GmbH", "Leipzig")],
  Bamberg: [ba("B1", "Marketing Manager (m/w/d)", "Beta GmbH", "Hallstadt", { full: true }), ba("B2", "Marketing Assistenz Teilzeit (m/w/d)", "Gamma GmbH", "Bamberg"),
    ba("B3", "Senior Marketing Manager", "Delta GmbH", "Bamberg")],
  "Nürnberg": [ba("N1", "Data Marketing Analyst (m/w/d)", "Epsilon GmbH", "Erlangen")],
  "": [ba("G1", "Data Marketing Manager (m/w/d)", "Remote GmbH", "Hamburg", { home: true }), ba("G2", "Werkstudent Data Marketing", "Shared GmbH", "Köln", { home: true })],
};
const net = { ba: [], ai: [], tg: [], topics: [], wsj: [], li: [] };
let msgId = 100;
globalThis.fetch = async (url, init = {}) => {
  url = String(url);
  if (url.includes("/pc/v6/jobs")) { const u = new URL(url), wo = u.searchParams.get("wo") ?? ""; net.ba.push([u.searchParams.get("was"), wo]); return Response.json({ ergebnisliste: BY_CITY[wo] ?? [] }); }
  if (url.includes("/jobdetails/")) { net.details = (net.details ?? []).concat(atob(url.split("/").pop())); return net.detailsGone ? new Response("", { status: 404 }) : Response.json({ stellenangebotsBeschreibung: "Aufgaben: Kampagnen und Auswertung. ".repeat(40) }); }
  if (url.includes("arbeitnow.com")) return Response.json({ data: [
    { slug: "x-marketing-9", company_name: "Feed GmbH", title: "Marketing Specialist", description: "x", remote: false, url: "https://a.example/9", location: "Bamberg", job_types: [] },
    { slug: "x-data-8", company_name: "Feed2 GmbH", title: "Working Student Data", description: "x", remote: false, url: "https://a.example/8", location: "Leipzig", job_types: [] }] });
  if (url.includes("workingstudentjobs.de")) { net.wsj.push(url); return Response.json({ data: [] }); }
  if (url.includes("api.openai.com")) {
    const b = JSON.parse(init.body), sys = b.messages[0].content, user = b.messages[1].content;
    net.ai.push({ sys, user, title: /Title: (.*)/.exec(user)?.[1] });
    const forId = /SAM LEE/.test(user) ? "sam-lee" : /Frontend/.test(user.split("=== JOB ===")[1]) ? "robin" : "alex";
    const remote = /Hamburg|Köln/.test(user);
    return Response.json({ choices: [{ message: { content: JSON.stringify({ for: forId, kind: /Teilzeit/.test(user) ? "part-time" : /Werkstudent|Working/.test(user) ? "werkstudent" : "full-time",
      why: "fits", gaps: [], german: "", hours: "", start: "", deadline: "", onsite: remote ? "fully remote" : "on-site", lang: "de", skills: ["Excel"] }) } }] });
  }
  if (url.includes("api.telegram.org")) {
    const method = url.split("/").pop(), body = JSON.parse(init.body);
    for (const b of (body.reply_markup?.inline_keyboard ?? []).flat()) assert.ok(new TextEncoder().encode(b.callback_data).length <= 64, b.callback_data);
    net.tg.push({ method, body });
    if (method === "createForumTopic") { net.topics.push(body.name); return Response.json({ ok: true, result: { message_thread_id: 700 + net.topics.length } }); }
    return Response.json({ ok: true, result: { message_id: ++msgId } });
  }
  throw new Error("unexpected fetch " + url);
};
console.error = () => {};

const J = await import(SRC + "jobs.ts");
const { normalize } = await import(SRC + "config.ts");
const { Store } = await import(SRC + "store.ts");
const { Telegram } = await import(SRC + "telegram.ts");
const { topicName } = await import(SRC + "topics.ts");
const worker = (await import(SRC + "index.ts")).default;
const L = await import(new URL("../scripts/linkedin.mjs", import.meta.url).href);
const { summary } = await import(new URL("../scripts/lib.mjs", import.meta.url).href);
let pass = 0;
const ok = async (name, fn) => { await fn(); pass++; console.log("  ✓", name); };
const tg = new Telegram("T", "-100");
const make = async (config = CONFIG) => { const DB = makeDB(), st = new Store(DB); await st.kvSet("config", JSON.stringify(config));
  return { DB, st, E: { DB, OPENAI_API_KEY: "k", OPENAI_MODEL: "m", FINDS_MODEL: "c", TELEGRAM_BOT_TOKEN: "T", TELEGRAM_CHAT_ID: "-100", TELEGRAM_OWNER_ID: "1", WEBHOOK_SECRET: "s" },
    rows: (w = "1=1") => DB.raw.prepare(`SELECT * FROM jobs WHERE ${w} ORDER BY id`).all() }; };
const c = normalize(CONFIG), j = c.jobs;

console.log("\n1. the config");
await ok("a person with cities of their own gets an area; what they don't set is the shared one", () => {
  const [alex, , sam] = j.people;
  assert.equal(alex.area, null); assert.equal(alex.own_topic, false); assert.equal(alex.city, "Leipzig");
  assert.deepEqual(sam.area, { cities: [{ name: "Bamberg", radius_km: 20 }, { name: "Nürnberg", radius_km: 20 }], near: [], remote: true, student_permit: false, situation: "", workingstudentjobs: false });
  assert.equal(sam.own_topic, true); assert.equal(sam.city, "Bamberg"); assert.equal(sam.availability, "based in Bamberg");
  assert.match(j.situation, /^They are students in Leipzig/, "the shared situation is about those searched together");
});
await ok("topic: own, an id, or shared; the topic is named after them", () => {
  const at = (topic) => normalize({ ...CONFIG, jobs: { ...CONFIG.jobs, people: [{ name: "Kim", searches: ["x"], topic }] } });
  assert.equal(at("own").jobs.people[0].own_topic, true);
  assert.equal(at(44).topics["jobs:kim"], 44); assert.equal(at(44).jobs.people[0].own_topic, true);
  assert.equal(at("shared").jobs.people[0].own_topic, false); assert.ok(at("shared").jobs.people[0].area);
  assert.equal(topicName(c, "jobs:sam-lee"), "💼 Jobs · Sam Lee"); assert.equal(topicName(c, "jobs"), "💼 Jobs");
});
await ok("the views: the shared one without them, theirs with only them; nobody with an area: the config itself", () => {
  assert.deepEqual(J.viewOf(j, "").people.map((p) => p.id), ["alex", "robin"]);
  const v = J.viewOf(j, "sam-lee");
  assert.deepEqual(v.people.map((p) => p.id), ["sam-lee"]); assert.equal(v.student_permit, false); assert.equal(v.cities[0].name, "Bamberg");
  const plain = normalize({ ...CONFIG, jobs: { ...CONFIG.jobs, people: CONFIG.jobs.people.slice(0, 2) } }).jobs;
  assert.equal(J.viewOf(plain, ""), plain);
});
await ok("\"both\" on a card means those searched together, not a third person added later", () => {
  assert.deepEqual(J.peopleOf(j, "both"), ["alex", "robin"]); assert.deepEqual(J.peopleOf(j, "sam-lee"), ["sam-lee"]);
});
await ok("full-time is fine without a student permit; senior roles only with senior: true", () => {
  const v = J.viewOf(j, "sam-lee");
  assert.equal(J.jobRejectReason("Marketing Manager", v, undefined, "full-time"), null);
  assert.equal(J.jobRejectReason("Data Manager", J.viewOf(j, ""), undefined, "full-time"), "full-time");
  assert.equal(J.jobRejectReason("Senior Marketing Manager", v), "senior or lead role");
  assert.match(J.matchPrompt(v), /"none" for senior roles/);
  const s = J.viewOf({ ...j, people: j.people.map((p) => ({ ...p, senior: true })) }, "sam-lee");
  assert.equal(J.jobRejectReason("Senior Marketing Manager", s), null);
  assert.doesNotMatch(J.matchPrompt(s), /senior roles/);
});
await ok("npm run config's summary says who is searched where", () =>
  assert.match(summary(c), /in Leipzig \(30 km\), remote; student permit[\s\S]*Sam Lee on their own: in Bamberg \(20 km\), Nürnberg \(20 km\), remote; own topic/));

console.log("\n2. ticks");
const { DB, st, E, rows } = await make();
for (let i = 0; i < 14; i++) await J.jobsStep(E, st, tg);
await ok("each person's searches run in their own cities", () => {
  const seen = new Set(net.ba.map(([q, wo]) => `${q}@${wo}`));
  for (const s of ["Werkstudent Data@Leipzig", "Marketing@Bamberg", "Marketing@Nürnberg", "Data Marketing@", "Marketing@"]) assert.ok(seen.has(s), s);
  for (const s of ["Marketing@Leipzig", "Werkstudent Data@Bamberg"]) assert.ok(!seen.has(s), s);
  assert.ok(net.wsj.length && net.wsj.every((u) => !/bamberg|nuernberg|nurnberg/i.test(u)), "no Werkstudent portal for someone who isn't a student");
});
await ok("their jobs are rows of their own; the same job can be kept for one scope and left out for the other", () => {
  const g2 = rows("id LIKE 'ba:G2%'").map((r) => [r.id, r.scope]);
  assert.deepEqual(g2, [["ba:G2", null], ["ba:G2@sam-lee", "sam-lee"]]);
  assert.equal(rows("id='ba:G1'")[0].why, "ai: full-time");                   // not for people on a student permit
  assert.equal(rows("id='ba:G1@sam-lee'")[0].status, "posted");
  assert.equal(rows("id='ba:B3@sam-lee'")[0].why, "senior or lead role");
  assert.equal(rows("id='ba:B1@sam-lee'")[0].status, "posted", "full-time is fine for them");
});
await ok("the job's own number is what the Jobbörse is asked for", () => {
  assert.ok(net.details.includes("B1") && net.details.includes("N1"));
  assert.ok(net.details.every((d) => !d.includes("@")));
});
await ok("each feed is read once and shared out by city", () => {
  assert.equal(rows("id='an:x-marketing-9@sam-lee'").length, 1); assert.equal(rows("id='an:x-marketing-9'").length, 0);
  assert.equal(rows("id='an:x-data-8'").length, 1);
});
await ok("a matcher that sees only them, their cities, and that Erlangen is inside the radius", () => {
  const erl = net.ai.find((a) => /Erlangen/.test(a.user));
  assert.match(erl.user, /Place: Erlangen \(inside the area they commute in: on-site there is fine\)/);
  assert.match(erl.sys, /1 job seeker|one job seeker/i); assert.match(erl.sys, /They live in Bamberg or Nürnberg/);
  assert.doesNotMatch(erl.sys, /ALEX|ROBIN|residence permit/);
  assert.doesNotMatch(net.ai.find((a) => /Place: Bamberg/.test(a.user)).user, /inside the area/);
});
const cards = (thread) => net.tg.filter((x) => x.method === "sendMessage" && x.body.message_thread_id === thread).map((x) => x.body.text);
await ok("cards go to their own topic, created once and named after them, with one hello", () => {
  assert.deepEqual(net.topics, ["💼 Jobs · Sam Lee"]);
  assert.ok(cards(701).some((t) => /Marketing Manager[\s\S]*🦊 For Sam Lee/.test(t)));
  assert.equal(cards(701).filter((t) => /will be posted here/.test(t)).length, 1);
  assert.match(cards(701)[0], /Jobs for Sam Lee<\/b> will be posted here: jobs in Bamberg, Nürnberg, remote/);
  assert.ok(cards(10).some((t) => /Werkstudent Data/.test(t)) && cards(10).every((t) => !/Sam Lee/.test(t)));
});

console.log("\n3. commands, buttons, links");
const hook = async (update) => { const n = net.tg.length; const w = []; await worker.fetch(new Request("https://x/", { method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": "s" }, body: JSON.stringify(update) }), E, { waitUntil: (p) => w.push(p) }); await Promise.all(w); return net.tg.slice(n); };
const say = (text, thread, from = { id: 5, username: "someone" }) => hook({ message: { message_id: ++msgId, text, from, chat: { id: -100, type: "supergroup" }, ...(thread ? { message_thread_id: thread, is_topic_message: true } : {}) } });
const press = (data, thread, from = { id: 5, username: "someone" }) => hook({ callback_query: { id: "q", data, from, message: { message_id: 50, chat: { id: -100 }, message_thread_id: thread } } });
const text = (r) => r.filter((x) => /sendMessage|editMessageText/.test(x.method)).map((x) => x.body.text).join("\n---\n");
await ok("/jobs: in their topic their board; in the shared one the others', saying where theirs is; /jobs <id> anywhere", async () => {
  const own = await say("/jobs", 701);
  assert.match(text(own), /🦊 <b>Sam Lee/); assert.doesNotMatch(text(own), /Alex/); assert.match(text(own), /Bamberg, Nürnberg, remote/);
  assert.deepEqual(own.at(-1).body.reply_markup.inline_keyboard[0].map((b) => b.callback_data), ["jb:list:waiting:0.sam-lee", "jb:list:tracker:sam-lee"]);
  const shared = await say("/jobs", 10);
  assert.match(text(shared), /Alex[\s\S]*Robin[\s\S]*Sam Lee has a search of their own: \/jobs sam-lee/); assert.doesNotMatch(text(shared), /<b>Sam Lee/);
  assert.match(text(await say("/jobs sam-lee", 10)), /🦊 <b>Sam Lee/);
  assert.match(text(await say("/jobs", 0, { id: 9, username: "SamLee" })), /🦊 <b>Sam Lee/, "they ask somewhere else: theirs");
  assert.match(text(await say("/jobs", 10, { id: 9, username: "SamLee" })), /<b>Alex/, "in the shared topic: the shared ones");
});
await ok("🔖 and ✅ on their cards end up on their own list and tracker, in their topic", async () => {
  const [a, b] = rows("scope='sam-lee' AND status='posted'");
  await press(`jb:later:sam-lee:${a.id}`, 701); await press(`jb:applied:sam-lee:${b.id}`, 701);
  const list = await say("/waitinglist", 701);
  assert.match(text(list), /Sam Lee's waiting list<\/b> · 1 ad/); assert.equal(list.at(-1).body.message_thread_id, 701);
  assert.match(text(await press("jb:list:waiting:0.sam-lee", 701)), /Sam Lee's waiting list/);
  assert.match(text(await say("/waitinglist", 10)), /Nothing on it/);
  const track = await say("/tracker", 701);
  assert.match(text(track), /Tracker<\/b> · 1 application/); assert.ok(track.every((x) => x.body.message_thread_id === 701));
  assert.match(JSON.stringify(track[0].body.reply_markup), /jb:csv:sam-lee:-/);
  assert.match(text(await say("/tracker", 10)), /Nothing in it yet/);
});
await ok("/german, /skills and /nudge in their topic are theirs, without the name", async () => {
  assert.match(text(await say("/german b2", 701)), /Sam Lee: up to B2[\s\S]*Sam Lee: <b>up to B2/);
  assert.doesNotMatch(text(await say("/german", 10)), /Sam Lee/);
  assert.match(text(await say("/skills + Canva", 701)), /Sam Lee's skills<\/b>[\s\S]*Canva/);
  assert.match(text(await say("/nudge @samlee", 701)), /Sam Lee's nudge: on/);
  assert.match(text(await press("jb:nudge:sam-lee:off", 701)), /Sam Lee<\/b>: off/);
});
await ok("a job's link in their topic is theirs, matched by their rules, and its card stays there", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async (u, i) => (String(u).startsWith("https://jobs.example/") ? new Response(`<html><script type="application/ld+json">${JSON.stringify({ "@type": "JobPosting", title: "Marketing Lead", hiringOrganization: { name: "Zeta" }, jobLocation: { address: { addressLocality: "Bamberg" } }, description: "Kampagnen. ".repeat(120) })}</script></html>`, { headers: { "content-type": "text/html" } }) : real(u, i));
  const r = await say("https://jobs.example/7", 701);
  assert.match(text(r), /Marketing Lead[\s\S]*For Sam Lee/); assert.equal(r.at(-1).body.message_thread_id, 701);
  const row = rows("source='jobs.example'")[0];
  assert.equal(row.scope, "sam-lee"); assert.match(row.id, /^ln:[0-9a-f]+@sam-lee$/);
  assert.match(text(await say("https://jobs.example/7", 701)), /Already in the bot/);
  // named in the shared topic: goes to theirs, not as a reply across topics
  const other = await say("sam-lee https://jobs.example/8", 10);
  assert.equal(other.at(-1).body.message_thread_id, 701); assert.equal(other.at(-1).body.reply_to_message_id, undefined);
  assert.equal((await say("https://jobs.example/9", 333)).length, 0, "not in some other topic");
  globalThis.fetch = real;
});
await ok("the weekly report: one per scope, each in its topic", async () => {
  const D = Date.now; const mon = Date.UTC(2027, 0, 4, 8, 3); Date.now = () => mon;
  const RD = Date; globalThis.Date = class extends RD { constructor(...a) { super(...(a.length ? a : [mon])); } static now() { return mon; } };
  const n = net.tg.length; await J.jobsStep(E, st, tg);
  globalThis.Date = RD; Date.now = D;
  const rep = net.tg.slice(n).filter((x) => /weekly report/.test(x.body.text ?? "")).map((x) => [x.body.message_thread_id, /Sam Lee/.test(x.body.text), /Alex/.test(x.body.text)]);
  assert.deepEqual(rep, [[10, false, true], [701, true, false]]);
});

console.log("\n4. found first by the wrong search");
await ok("a town left out as too far, then found by a city's own search, gets its turn", async () => {
  const x = await make(); await J.jobsStep(x.E, x.st, tg);
  x.DB.raw.prepare("DELETE FROM jobs").run();
  x.DB.raw.prepare("INSERT INTO jobs (id,dkey,scope,source,company,place,url,title,status,why,wide,first_seen,attempts,reminded) VALUES ('ba:B1@sam-lee','k@sam-lee','sam-lee','Jobbörse','Beta GmbH','Hallstadt','https://b.example','Marketing Manager (m/w/d)','skipped','on-site in Hallstadt',1,1,0,0)").run();
  x.DB.raw.prepare("INSERT INTO jobs (id,dkey,scope,title,status,why,wide,first_seen,attempts,reminded) VALUES ('ba:B2@sam-lee','k2@sam-lee','sam-lee','Marketing Assistenz','skipped','skipped by you',1,1,0,0)").run();
  for (let i = 0; i < 6; i++) await J.jobsStep(x.E, x.st, tg);
  assert.equal(x.rows("id='ba:B1@sam-lee'")[0].status, "posted"); assert.equal(x.rows("id='ba:B2@sam-lee'")[0].status, "skipped");
});

console.log("\n5. LinkedIn, from outside");
await ok("the queries carry whose search it is; the others' don't", () => {
  const q = L.queriesFor(c, ["alex", "robin", "sam-lee"]);
  assert.deepEqual([...new Set(q.filter((x) => x.scope).map((x) => x.location))], ["Bamberg", "Nürnberg", "Germany"]);
  assert.ok(q.filter((x) => !x.scope).every((x) => ["Leipzig", "Germany"].includes(x.location)));
  const o = L.queriesFor(c, ["alex", "sam-lee"], { searches: ["Only this"] });
  assert.ok(o.some((x) => !x.scope && /Only this/.test(x.keywords)) && o.some((x) => x.scope && /Marketing/.test(x.keywords)));
});
await ok("handed in for a scope: known, added and read per scope; one page serves everyone it was found for", async () => {
  const x = await make();
  const job = (scope) => ({ op: "add", ...(scope ? { scope } : {}), jobs: [{ id: "li:77", source: "LinkedIn", title: "Data Marketing", company: "Q", place: "Fürth", url: "u" }] });
  assert.equal((await J.ingestJobs(x.DB, x.st, job())).json.fresh, 1);
  assert.deepEqual((await J.ingestJobs(x.DB, x.st, { ...job("sam-lee"), op: "known" })).json.unknown, ["li:77"]);
  assert.equal((await J.ingestJobs(x.DB, x.st, job("sam-lee"))).json.fresh, 1);
  assert.deepEqual((await J.ingestJobs(x.DB, x.st, { ...job("sam-lee"), op: "known" })).json.unknown, []);
  assert.deepEqual((await J.ingestJobs(x.DB, x.st, { op: "needtext", jobs: [] })).json.ids, ["li:77"]);
  assert.equal((await J.ingestJobs(x.DB, x.st, { op: "text", jobs: [{ id: "li:77", text: "Volltext" }] })).json.saved, 2);
  assert.equal((await J.ingestJobs(x.DB, x.st, { ...job("nobody"), op: "known" })).json.unknown.length, 0, "an unknown scope is the shared one");
});

console.log("\n6. nobody searched together");
await ok("one person with an area and nobody else: everything is theirs, wherever it's asked", async () => {
  const x = await make({ ...CONFIG, topics: "auto", jobs: { people: [CONFIG.jobs.people[2]] } });
  const before = net.topics.length;
  for (let i = 0; i < 6; i++) await J.jobsStep(x.E, x.st, tg);
  assert.deepEqual(net.topics.slice(before), ["💼 Jobs · Sam Lee"], "no empty shared topic");
  assert.ok(x.rows("status='posted'").length); assert.ok(x.rows().every((r) => r.scope === "sam-lee"));
  assert.match((await J.jobsBoard(x.DB, x.st))[0], /Sam Lee/);
});
console.log("\n7. OpenAI rejects the key");
await ok("no job is lost to it: they wait, untried, and are matched once it works", async () => {
  const x = await make(), real = globalThis.fetch;
  globalThis.fetch = async (u, i) => (String(u).includes("api.openai.com") ? new Response('{"error":{"message":"Your API key is invalid"}}', { status: 401 }) : real(u, i));
  for (let i = 0; i < 8; i++) await J.jobsStep(x.E, x.st, tg);
  globalThis.fetch = real;
  assert.equal(x.rows("why LIKE 'failed%'").length, 0); assert.ok(x.rows("status='new'").length > 3); assert.ok(x.rows("status='new'").every((r) => r.attempts === 0));
  for (let i = 0; i < 8; i++) await J.jobsStep(x.E, x.st, tg);
  assert.equal(x.rows("status='new'").length, 0); assert.ok(x.rows("status='posted'").length > 3);
});
await ok("fixing or changing a letter keeps what it says about availability, whatever the CV says", async () => {
  const { adjustLetter } = await import(SRC + "letter.ts"); let seen = "";
  const l = { lang: "en", subject: "s", salutation: "Hi", body: "Full-time from now.", closing: "Bye", why: "w" };
  await adjustLetter(async (_m, _s, user) => { seen = user; return JSON.stringify(l); }, "m", l, "short", "CV: up to 20 h/week as a Werkstudent", [], "available full-time");
  assert.match(seen, /AVAILABILITY FOR THIS JOB \(wins over the CV[^\n]*\navailable full-time/);
  assert.match(readFileSync(SRC + "jobs.ts", "utf8"), /adjustLetter\((?:(?!adjustLetter)[\s\S])*p\.availability\)/);
});
console.log(`\nall ${pass} area checks passed`);
