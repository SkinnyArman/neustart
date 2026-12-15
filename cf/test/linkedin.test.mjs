// Offline tests for scripts/linkedin.mjs: reading LinkedIn's guest pages,
// the gentle request budget, stopping when LinkedIn says no, handing the
// jobs to the Worker, and the macOS schedule. No network.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG } from "./fixtures/config.mjs";

const L = await import(new URL("../scripts/linkedin.mjs", import.meta.url).href);
const { normalize } = await import(new URL("../src/config.ts", import.meta.url).pathname);
let pass = 0;
const ok = async (name, fn) => { await fn(); pass++; console.log("  ✓", name); };

// ---------------------------------------------------------------- LinkedIn's markup
const card = (id, title, company, place) => `<li><div class="base-card relative w-full" data-entity-urn="urn:li:jobPosting:${id}">
  <a class="base-card__full-link" href="https://de.linkedin.com/jobs/view/x-${id}?trk=public_jobs"></a>
  <div class="base-search-card__info"><h3 class="base-search-card__title">
            ${title}
          </h3><h4 class="base-search-card__subtitle">
            <a class="hidden-nested-link" href="https://de.linkedin.com/company/c">
            ${company}
            </a></h4>
  <div class="base-search-card__metadata"><span class="job-search-card__location">
            ${place}
          </span></div></div></div></li>`;
const SEARCH = [card(101, "Werkstudent Data Analyst (m/w/d)", "Thales", "Berlin, Berlin, Deutschland"),
  card(102, "Senior Data Scientist", "Big &amp; Co", "Berlin, Berlin, Deutschland"),
  card(103, "Working Student Analytics", "Acme", "Cottbus, Brandenburg, Deutschland"),
  card(104, "Werkstudent Marketing", "Shop", "Berlin")].join("\n");
const JOB = `<div class="description__text"><section class="show-more-less-html"><div class="show-more-less-html__markup">
  <strong>Deine Aufgaben</strong><ul><li>SQL &amp; Python</li><li>Dashboards</li></ul><p>20 Stunden/Woche</p>
  </div></section></div><ul class="description__job-criteria-list">
  <li class="description__job-criteria-item"><h3 class="description__job-criteria-subheader">Beschäftigungsverhältnis</h3>
  <span class="description__job-criteria-text description__job-criteria-text--criteria">
          Teilzeit
        </span></li></ul>`;

console.log("\n1. reading LinkedIn's pages");
await ok("search results: id, title, company, place", () => {
  const r = L.parseSearch(SEARCH);
  assert.equal(r.length, 4);
  assert.deepEqual(r[0], { id: "101", title: "Werkstudent Data Analyst (m/w/d)", company: "Thales", place: "Berlin, Berlin, Deutschland" });
  assert.equal(r[1].company, "Big & Co");
});
await ok("a job page: the description as text, and the employment type", () => {
  const j = L.parseJob(JOB);
  assert.match(j.text, /Deine Aufgaben\n• SQL & Python\n• Dashboards\n20 Stunden\/Woche/);
  assert.equal(j.kind, "Teilzeit");
});
await ok("--erasmus: internships abroad, country by country, only when someone has erasmus set", () => {
  const plain = normalize(CONFIG);
  assert.deepEqual(L.erasmusQueries(plain, ["diba", "arman"]), [], "nobody has erasmus");
  const cfg = normalize({ ...CONFIG, jobs: { ...CONFIG.jobs, erasmus: { countries: ["Netherlands", "Germany", "Spain"] },
    people: CONFIG.jobs.people.map((p) => p.id === "arman" ? { ...p, erasmus: true } : p) } });
  const q = L.erasmusQueries(cfg, ["diba", "arman"]);
  assert.deepEqual(q.map((x) => x.location), ["Netherlands", "Netherlands", "Spain", "Spain"], "never Germany");
  assert.deepEqual(q.slice(0, 2).map((x) => x.keywords), ["data intern", "software intern"], "as typed, one a query");
  assert.ok(q.every((x) => x.abroad));
  assert.deepEqual(L.erasmusQueries(cfg, ["diba"]), [], "Arman isn't searching");
  const u = new URL(L.searchUrl(q[0], 86400));
  assert.equal(u.searchParams.get("f_JT"), "I");
  assert.equal(u.searchParams.get("f_TPR"), "r2592000");
  assert.equal(u.searchParams.get("location"), "Netherlands");
  assert.equal(new URL(L.searchUrl({ keywords: "x", location: "Berlin" }, 86400)).searchParams.get("f_JT"), null, "the usual searches: unchanged");
});
await ok("searches: each active person's, a few terms per query, in each city", () => {
  const cfg = normalize(CONFIG);
  const q = L.queriesFor(cfg, ["diba"]);
  assert.equal(q.length, 6);                         // 8 searches in 2 queries x Berlin, Cottbus, Germany (remote/hybrid)
  assert.equal(q[0].location, "Berlin");
  assert.deepEqual(q.filter((x) => x.remote).map((x) => x.location), ["Germany", "Germany"]);
  assert.equal(L.queriesFor({ ...cfg, jobs: { ...cfg.jobs, remote: false } }, ["diba"]).length, 4, "remote off: the cities only");
  assert.equal(q[0].keywords, '"Werkstudent Data" OR "Werkstudent Data Analyst" OR "Werkstudent Data Science" OR "Werkstudent Business Intelligence"');
  assert.deepEqual(L.queriesFor(cfg, ["diba"], { searches: ["Data Analyst"] }).map((x) => x.keywords), ['"Data Analyst"', '"Data Analyst"', '"Data Analyst"']);
});

await ok("searches: two people take turns, and a run picks up where the last one stopped", () => {
  const cfg = normalize(CONFIG);
  const people = cfg.jobs.people.slice(0, 2);
  if (people.length < 2) return;
  const two = { ...cfg, jobs: { ...cfg.jobs, people: [
    { ...people[0], searches: ["A1", "A2"] }, { ...people[1], searches: ["B1", "B2"] }] } };
  const q = L.queriesFor(two, people.map((p) => p.id));
  const n = two.jobs.cities.length + (two.jobs.remote ? 1 : 0);
  assert.equal(q.length, 2 * n);
  assert.deepEqual(q.slice(0, 2).map((x) => x.keywords), ['"A1" OR "A2"', '"B1" OR "B2"'], "the second person's first search comes second, not last");
  assert.deepEqual(L.fromNext([1, 2, 3, 4], 3), [4, 1, 2, 3]);
  assert.deepEqual(L.fromNext([1, 2, 3, 4], 6), [3, 4, 1, 2]);
  assert.deepEqual(L.fromNext([], 2), []);
});

// ---------------------------------------------------------------- a run
console.log("\n2. a run");
const dir = mkdtempSync(join(tmpdir(), "neustart-li-"));
function harness({ limitAt = Infinity, unknown, needtext = [] } = {}) {
  const calls = [], posted = [], waits = [];
  let n = 0;
  const fetch = async (url, init = {}) => {
    url = String(url);
    if (url.includes("/ingest/jobs")) {
      const body = JSON.parse(init.body);
      assert.equal(init.headers["X-Ingest-Secret"], "sec");
      posted.push(body);
      if (body.op === "known") return Response.json({ unknown: unknown ?? body.jobs.map((j) => j.id) });
      if (body.op === "needtext") return Response.json({ ids: needtext });
      if (body.op === "text") return Response.json({ saved: body.jobs.length });
      return Response.json({ fresh: body.jobs.length, keep: 1 });
    }
    calls.push(url);
    if (++n >= limitAt) return new Response("", { status: 429 });
    return new Response(url.includes("/jobPosting/") ? JOB : SEARCH);
  };
  return { calls, posted, waits, deps: { fetch, sleep: async (ms) => { waits.push(ms); }, now: () => Date.UTC(2026, 10, 8, 9, 0),
    state: join(dir, `state-${Math.random()}.json`), env: { NEUSTART_URL: "https://bot.example", INGEST_SECRET: "sec" }, log: () => {} } };
}
const cfg = normalize(CONFIG);
{
  const h = harness();
  const prog = [];
  const r = await L.run(cfg, { ...h.deps, progress: (p) => prog.push({ ...p }) });
  await ok("the searches, and after each one the new jobs go straight to the bot", () => {
    const searches = h.calls.filter((u) => u.includes("seeMoreJobPostings"));
    assert.equal(searches.length, 6); assert.equal(h.calls.length, 6);              // no job pages needed
    assert.equal(searches.filter((u) => /location=Germany/.test(u) && /f_WT=2%2C3/.test(u)).length, 2);   // remote and hybrid, all of Germany
    assert.ok(!searches.some((u) => /location=(Berlin|Cottbus)/.test(u) && /f_WT/.test(u)));
    assert.ok(searches.every((u) => /f_TPR=r604800/.test(u) && !/cookie/i.test(u)));   // first run: the past week
    const add = h.posted.filter((p) => p.op === "add");
    assert.equal(add.length, 1, "the same jobs in later searches aren't handed in twice");
    assert.ok(add[0].jobs.every((j) => j.source === "LinkedIn" && /^li:\d+$/.test(j.id)));
    assert.equal(add[0].jobs.find((j) => j.id === "li:101").url, "https://www.linkedin.com/jobs/view/101");
    assert.equal(r.status, "done");
  });
  await ok("progress: requests done, found, handed to the bot, pages read", () => {
    assert.deepEqual(prog[0], { done: 0, total: 6, found: 0, handed: 0, pages: 0, saved: 0 });
    assert.equal(prog.at(-1).done, 6); assert.ok(prog.at(-1).handed >= 1);
  });
  await ok("gentle: 60-90 s between LinkedIn requests, at most 14 a run", () => {
    assert.equal(h.waits.length, h.calls.length - 1);
    assert.ok(h.waits.every((ms) => ms >= 60000 && ms <= 90000));
    assert.ok(h.calls.length <= 14);
  });
}
{
  const many = Array.from({ length: 20 }, (_, i) => `li:${900 + i}`);
  const h = harness({ needtext: many });
  const r = await L.run(cfg, h.deps);
  await ok("then the job pages the bot has no description for, with what's left of the 14 - each text sent at once", () => {
    const pages = h.calls.filter((u) => u.includes("/jobPosting/"));
    assert.equal(h.calls.length, 14); assert.equal(pages.length, 8);
    assert.equal(pages[0], "https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/900");
    const texts = h.posted.filter((p) => p.op === "text");
    assert.equal(texts.length, 8); assert.match(texts[0].jobs[0].text, /SQL & Python/); assert.equal(texts[0].jobs[0].kind, "Teilzeit");
    assert.equal(r.pages, 8); assert.equal(r.saved, 8);   // what the bot says it saved
  });
}
{
  const h = harness({ needtext: ["li:1", "li:2", "li:3"], limitAt: 8 });
  const r = await L.run(cfg, h.deps);
  await ok("LinkedIn says no while reading pages: stops; what was read is with the bot", () => {
    assert.equal(r.status, "limited"); assert.equal(h.posted.filter((p) => p.op === "text").length, 1);
  });
}
{
  const h = harness({ unknown: [] });
  await L.run(cfg, h.deps);
  await ok("nothing new: nothing handed in", () => assert.equal(h.posted.filter((p) => p.op === "add").length, 0));
}
{
  const h = harness({ limitAt: 2 });
  const r = await L.run(cfg, h.deps);
  await ok("LinkedIn says 'too many requests': stops at once, and what the first search found is with the bot already", () => {
    assert.equal(h.calls.length, 2);
    assert.equal(r.status, "limited");
    assert.equal(h.posted.filter((p) => p.op === "add").length, 1); assert.ok(r.new >= 1);
    assert.equal(JSON.parse(readFileSync(h.deps.state, "utf8")).lastResult, "limited");
  });
}
await ok("how far back: since the last run, at least a day, at most a week", () => {
  const t = Date.UTC(2026, 10, 12, 12);
  assert.equal(L.lookBack(undefined, t), 604800);
  assert.equal(L.lookBack(t - 3 * 3600_000, t), 86400);
  assert.equal(L.lookBack(t - 3 * 86400_000, t), 3 * 86400 + 3600);
  assert.equal(L.lookBack(t - 30 * 86400_000, t), 604800);
});
await ok("jobs switched off in the config, or no secret: nothing is fetched", async () => {
  const h = harness();
  assert.equal((await L.run(normalize({ ...CONFIG, modules: { ...CONFIG.modules, jobs: false } }), h.deps)).status, "off");
  assert.equal((await L.run(cfg, { ...h.deps, env: {} })).status, "no secret");
  assert.equal(h.calls.length, 0);
});


console.log(`\nall ${pass} linkedin checks passed`);
