// npm run linkedin - one search, now
//
// LinkedIn jobs, fetched from this computer: LinkedIn refuses requests from
// Cloudflare, but answers a home connection. Run when you want it (nothing is
// scheduled, nothing keeps running): this searches LinkedIn's public guest
// pages - no login, no cookies, no account involved - and after each search
// hands the new jobs to the Worker (POST /ingest/jobs), which matches and
// posts them like the rest.
//
// Gentle on purpose: at most 14 LinkedIn requests a run, 60-90 s apart -
// the searches, then the pages of jobs the bot has no description for yet
// (the German they ask for is on them; the bot holds new LinkedIn jobs back
// up to 30 minutes for it). If
// LinkedIn says no (429, 999, a login wall), the run stops at once.
//
// npm run erasmus - internships abroad instead, for an Erasmus+ traineeship:
// LinkedIn's internship filter, country by country (every Erasmus+ programme
// country but Germany, in turn across runs; its own place in ~/.neustart),
// for whoever has `erasmus:` set. The bot matches them with its own rules
// (paid, at least 2 months, on-site abroad) and posts them as
// "Erasmus+ internship abroad", with the country, the pay and how long.
//
// neustart.yaml, optional:
//   jobs:
//     linkedin:
//       searches: ["Werkstudent Data", "Data Analyst"]   # default: the people's own searches
//     erasmus:
//       countries: [Netherlands, Spain]   # default: all Erasmus+ programme countries but Germany
//       searches: ["data intern", "machine learning intern"]   # default: data intern, software intern
//   people:
//     - name: …
//       erasmus: "data science, data engineering or software internships"   # or true
// .env: NEUSTART_URL (the Worker's address) and INGEST_SECRET (also a Worker secret).
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { CF, check, readConfigFile, readEnv } from "./lib.mjs";

const { jobRejectReason } = await import(resolve(CF, "src/jobs.ts"));
const { unescapeHtml } = await import(resolve(CF, "src/scraper.ts"));

const MAX_REQUESTS = 14;          // searches first, then job pages with what's left
const GAP_MS = [60_000, 90_000];
const TERMS_PER_QUERY = 4;
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36";
const STATE = join(homedir(), ".neustart", "linkedin.json");
const ERASMUS_STATE = join(homedir(), ".neustart", "linkedin-erasmus.json");
const LOG = join(homedir(), "Library", "Logs", "neustart-linkedin.log");

// ---------------------------------------------------------------- LinkedIn's pages
const text = (html) => unescapeHtml(html.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();

/** Search results: [{id, title, company, place}] */
export function parseSearch(html) {
  return html.split('data-entity-urn="urn:li:jobPosting:').slice(1).map((blk) => ({
    id: /^(\d+)/.exec(blk)?.[1] ?? "",
    title: text(/base-search-card__title[^>]*>([\s\S]*?)<\/h3>/.exec(blk)?.[1] ?? ""),
    company: text(/base-search-card__subtitle[^>]*>([\s\S]*?)<\/h4>/.exec(blk)?.[1] ?? ""),
    place: text(/job-search-card__location[^>]*>([\s\S]*?)<\/span>/.exec(blk)?.[1] ?? ""),
  })).filter((j) => j.id && j.title);
}

/** A job page: the description as plain text, and the employment type ("Teilzeit", "Full-time"). */
export function parseJob(html) {
  const body = /show-more-less-html__markup[^>]*>([\s\S]*?)<\/div>/.exec(html)?.[1] ?? "";
  const lines = unescapeHtml(body.replace(/<li[^>]*>/gi, "\n• ").replace(/<\/(li|p|ul|ol|h\d|strong)>|<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, " "))
    .split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean);
  const item = [...html.matchAll(/job-criteria-subheader[^>]*>([\s\S]*?)<\/h3>\s*<span[^>]*>([\s\S]*?)<\/span>/g)]
    .find((m) => /beschäftigungsverhältnis|employment type/i.test(text(m[1])));
  return { text: lines.join("\n").slice(0, 6000), kind: item ? text(item[2]) : "" };
}

/**
 * The searches: each active person's, a few terms per query, in each of the
 * config's cities (their own, for someone with an area) - and, with remote on,
 * once in all of Germany for remote and hybrid jobs (the bot keeps the ones
 * that need presence rarely, or in a city close by).
 */
export function queriesFor(cfg, active, opts = {}) {
  // someone who takes jobs anywhere: the Germany-wide search with every job, not only remote and hybrid ones
  const list = (p) => ({ terms: p.searches, anywhere: !!p.anywhere, at: p.area ?? cfg.jobs, ...(p.area ? { scope: p.id } : {}) });
  const people = cfg.jobs.people.filter((p) => active.includes(p.id));
  // jobs.linkedin.searches stands in for those searched together; someone with their own area keeps theirs
  const lists = opts.searches?.length
    ? [...(people.some((p) => !p.area) || !people.length ? [{ terms: opts.searches, anywhere: false, at: cfg.jobs }] : []), ...people.filter((p) => p.area).map(list)]
    : people.map(list);
  const perPerson = lists.map(({ terms, anywhere, at, scope }) => {
    const groups = [];
    for (let i = 0; i < terms.length; i += TERMS_PER_QUERY)
      groups.push(terms.slice(i, i + TERMS_PER_QUERY).map((t) => `"${t}"`).join(" OR "));
    return groups.flatMap((keywords) => [...at.cities.map((c) => ({ keywords, location: c.name })),
      ...(anywhere ? [{ keywords, location: "Germany", anywhere: true }] : at.remote ? [{ keywords, location: "Germany", remote: true }] : [])])
      .map((q) => (scope ? { ...q, scope } : q));      // whose own search it is: the bot keeps their jobs apart
  });
  // taking turns: one person's searches don't all come before the next one's
  // (LinkedIn often stops a run after a few requests)
  const out = [];
  for (let i = 0; i < Math.max(0, ...perPerson.map((q) => q.length)); i++)
    for (const q of perPerson) if (q[i]) out.push(q[i]);
  return out;
}

/**
 * Internships abroad: each Erasmus search as typed ("data intern" - LinkedIn
 * matches the words loosely, so it finds "Data Analytics Intern" too; its
 * internship filter alone lets regular jobs through) in each country, one
 * country after the other - only when someone searching has erasmus set.
 */
export function erasmusQueries(cfg, active) {
  if (!cfg.jobs.people.some((p) => active.includes(p.id) && p.erasmus)) return [];
  return cfg.jobs.erasmus.countries.filter((c) => !/^(germany|deutschland)$/i.test(c))
    .flatMap((location) => cfg.jobs.erasmus.searches.map((keywords) => ({ keywords, location, abroad: true })));
}

/** The queries from where the last run stopped, so a run cut short doesn't start over from the same ones. */
export const fromNext = (queries, next = 0) => {
  const k = queries.length ? ((next % queries.length) + queries.length) % queries.length : 0;
  return [...queries.slice(k), ...queries.slice(0, k)];
};

// posted since: the seconds back to the last run, at least a day, at most a week
// abroad: internships only (f_JT=I), posted in the last 30 days - a country comes round again only every few runs
export const searchUrl = (q, since = 86400) => "https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search?" +
  new URLSearchParams({ keywords: q.keywords, location: q.location, f_TPR: `r${q.abroad ? 30 * 86400 : since}`,
    ...(q.remote ? { f_WT: "2,3" } : {}), ...(q.abroad ? { f_JT: "I" } : {}) });   // f_WT 2 remote, 3 hybrid
export const lookBack = (lastRun, t) => Math.min(7 * 86400, Math.max(86400, Math.ceil((t - (lastRun ?? 0)) / 1000) + 3600));
const jobUrl = (id) => `https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/${id}`;

// ---------------------------------------------------------------- one run
class Limited extends Error {}
const readState = (p) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return {}; } };
const saveState = (p, s) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, JSON.stringify(s, null, 1)); };

export async function run(cfg, { fetch, sleep, now, state = STATE, env, log = () => {}, progress = () => {}, opts = {} }) {
  const st = readState(state);
  let next = st.next ?? 0;     // where in the queries the next run starts
  const done = (status, extra = {}) => { saveState(state, { lastRun: now(), lastResult: status, next, ...extra }); return { status, ...extra }; };
  if (!cfg.modules.jobs) return { status: "off" };
  if (!env.INGEST_SECRET || !env.NEUSTART_URL) return { status: "no secret" };
  const active = cfg.jobs.people.filter((p) => p.active).map((p) => p.id);
  if (!active.length) active.push(cfg.jobs.people[0].id);
  const bot = async (body) => {
    const r = await fetch(`${env.NEUSTART_URL.replace(/\/$/, "")}/ingest/jobs`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-Ingest-Secret": env.INGEST_SECRET }, body: JSON.stringify(body),
    });
    if (!r.ok) throw new Error(`the bot answered ${r.status}: ${(await r.text()).slice(0, 200)}`);
    return r.json();
  };

  const all = opts.erasmus ? erasmusQueries(cfg, active) : queriesFor(cfg, active, opts);
  if (!all.length) return done(opts.erasmus ? "nobody has erasmus set" : "no searches");
  const queries = fromNext(all, next).slice(0, MAX_REQUESTS);
  const start = next;
  let asked = 0;
  const wait = async (p) => { if (asked++) await sleep(GAP_MS[0] + Math.random() * (GAP_MS[1] - GAP_MS[0]), p); };
  const linkedin = async (url) => {
    const r = await fetch(url, { headers: { "User-Agent": UA, "Accept-Language": "de-DE,de;q=0.9,en;q=0.8" }, redirect: "manual" });
    if (r.status !== 200) throw new Limited(`LinkedIn answered ${r.status}`);
    const html = await r.text();
    if (/authwall|uas\/login/.test(html.slice(0, 3000))) throw new Limited("LinkedIn wants a login");
    return html;
  };
  const since = lookBack(st.lastRun, now());
  const p = { done: 0, total: queries.length, found: 0, handed: 0, pages: 0, saved: 0 };
  progress(p);
  const seen = new Set();
  try {
    for (const q of queries) {
      await wait(p);
      log(`search ${p.done + 1}/${p.total}: ${q.keywords.slice(0, 70)} in ${q.location}${q.remote ? " (remote/hybrid)" : q.abroad ? " (internships)" : ""}`);
      const html = await linkedin(searchUrl(q, since));
      p.done++;
      next = (start + p.done) % all.length;
      // handed to the bot at once: a refusal later loses nothing
      const mine = (id) => `${q.scope ?? ""}:${id}`;
      const jobs = parseSearch(html).filter((c) => !seen.has(mine(c.id))).map((c) => {
        seen.add(mine(c.id));
        return { id: `li:${c.id}`, source: "LinkedIn", title: c.title, company: c.company, place: c.place,
          url: `https://www.linkedin.com/jobs/view/${c.id}`, remote: /remote/i.test(c.place), kind: q.abroad ? "Internship" : "",
          wide: !!(q.remote || q.anywhere), ...(q.abroad ? { abroad: true } : {}) };
      });
      p.found += jobs.length;
      if (jobs.length) {
        const unknown = new Set((await bot({ op: "known", jobs, ...(q.scope ? { scope: q.scope } : {}) })).unknown);
        const fresh = jobs.filter((j) => unknown.has(j.id));
        if (fresh.length) await bot({ op: "add", jobs: fresh, ...(q.scope ? { scope: q.scope } : {}) });
        p.handed += fresh.length;
        log(`  ${jobs.length} found, ${fresh.length} new → handed to the bot`);
      } else log("  nothing found");
      progress(p);
    }
    // then the job pages the bot still needs (the German they ask for is on them), with what's left
    const need = (await bot({ op: "needtext", jobs: [] })).ids ?? [];
    const pages = need.slice(0, MAX_REQUESTS - asked);
    p.total += pages.length;
    if (pages.length) log(`reading ${pages.length} job page${pages.length > 1 ? "s" : ""} (of ${need.length} without a description)`);
    for (const id of pages) {
      await wait(p);
      const html = await linkedin(jobUrl(id.slice(3)));
      p.done++; p.pages++;
      const d = parseJob(html);
      // the bot says how many it really saved: a page read but not saved shows up in the log
      if (d.text) p.saved += (await bot({ op: "text", jobs: [{ id, text: d.text, kind: d.kind }] }))?.saved ?? 0;
      else log(`  ${id}: the page has no description (taken down, or LinkedIn showed something else)`);
      progress(p);
    }
    return done("done", { found: p.found, new: p.handed, pages: p.pages, saved: p.saved });
  } catch (e) {
    if (!(e instanceof Limited)) throw e;
    progress(p);
    log(`${e.message} - stopping here; the ${p.handed} new job(s) found so far are with the bot`);
    return done("limited", { found: p.found, new: p.handed, pages: p.pages, saved: p.saved });
  }
}

// ---------------------------------------------------------------- the command
async function main() {
  const raw = existsSync(resolve(CF, "..", "neustart.yaml")) ? readConfigFile() : {};
  mkdirSync(dirname(LOG), { recursive: true });
  // keep the log small: its last 300 lines
  if (existsSync(LOG)) { const l = readFileSync(LOG, "utf8").split("\n"); if (l.length > 400) writeFileSync(LOG, l.slice(-300).join("\n")); }
  const log = (m) => { const line = `${new Date().toISOString()} ${m}`; console.log(line); appendFileSync(LOG, line + "\n"); };
  const erasmus = process.argv.includes("--erasmus");
  console.log(erasmus
    ? "Searching LinkedIn once for internships abroad (Erasmus+): country by country, then job pages for the pay and the details - up to 14 requests, 60-90 s apart (about 15-20 minutes)."
    : "Searching LinkedIn once: the searches, then job pages for their German - up to 14 requests, 60-90 s apart (about 15-20 minutes).");
  // the progress bar, on its own line, redrawn in place (only in a terminal)
  const tty = process.stdout.isTTY;
  let last = { done: 0, total: 0, found: 0, handed: 0, pages: 0 }, wait = "";
  const bar = () => {
    if (!tty || !last.total) return;
    const w = 20, f = Math.round((last.done / last.total) * w);
    const line = `[${"█".repeat(f)}${"░".repeat(w - f)}] ${last.done}/${last.total} requests · ${last.found} found · ${last.handed} to the bot · ${last.pages ?? 0} pages read${wait}`;
    // cut to the terminal's width: a line that wraps can't be redrawn in place (\r only goes back to its last row)
    const cols = (process.stdout.columns || 80) - 1;
    process.stdout.write(`\r\x1b[2K${line.length > cols ? line.slice(0, cols - 1) + "…" : line}`);
  };
  const say = (m) => { if (tty) process.stdout.write("\r\x1b[2K"); log(m); bar(); };
  const sleep = async (ms) => {
    for (let left = Math.ceil(ms / 1000); left > 0; left--) { wait = ` · next in ${left}s`; bar(); await new Promise((ok) => setTimeout(ok, 1000)); }
    wait = "";
  };
  let r;
  try {
    r = await run(await check(raw), {
      fetch, sleep, now: Date.now, env: readEnv(), log: say, progress: (p) => { last = { ...p }; bar(); },
      ...(erasmus ? { state: ERASMUS_STATE, opts: { erasmus: true } } : { opts: raw.jobs?.linkedin ?? {} }),
    });
    if (tty) process.stdout.write("\n");
  } catch (e) {
    if (tty) process.stdout.write("\n");
    log(`failed: ${e?.cause?.message ?? e?.message ?? e}`);
    process.exitCode = 1;
    return;
  }
  if (r.status !== "done") log(`run: ${r.status}`);
  else if (!r.found) log("nothing found");
  else log(`done - ${r.new} new job(s) went to the bot, ${r.pages ?? 0} job page(s) read, ${r.saved ?? 0} description(s) saved by the bot; the ones that fit show up in the jobs topic within the next half hour`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
