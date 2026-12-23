// Jobs for the people in the config's jobs section, posted to the Jobs topic
// as cards that double as an application tracker.
//
// Sources, both public and meant to be read by programs:
//   - Bundesagentur für Arbeit, Jobbörse: each person's keyword searches
//     around each of the config's cities, two per tick in rotation
//   - Arbeitnow: a free feed of German (often English-speaking) tech jobs,
//     every two hours; in those cities or remote
//
// Rules drop the obvious misses for free (senior/lead roles, Ausbildung,
// titles without any of a person's title words). One cheap AI call per
// remaining job decides who it's for, why, what's missing, the German level,
// hours, start, deadline. With student_permit, full-time roles are dropped:
// a student residence permit can't cover them. Cover letters are only written
// on request, with the better model.
//
// Personal data (profiles, CV text, skills) lives in D1 (kv config, and
// jobs_skills:<id> once changed with /skills), never in this public repo.

import { aiFailed, aiWorked, keyRejected } from "./aikey.ts";
import { ERASMUS_DEFAULT, loadConfig, NO_CONFIG, slugify, type Config, type Person, type TopicKey } from "./config.ts";
import { fmtLeft } from "./settings.ts";
import type { Store } from "./store.ts";
import { esc, inTopic, type Button, type Telegram } from "./telegram.ts";
import { xlsx } from "./xlsx.ts";
import { nudgeCard, nudgeStep, setNudge } from "./nudge.ts";
import { additions, check, cvText, fit, gapUser, GAP_SYSTEM, parseGaps, pickVersion, skillKey, tailorSystem, tailorUser, type Checked, type KnownSkills, type Level, type Mode } from "./cv.ts";
import { cvPdf, type CvBase } from "./cvpdf.ts";
import { unescapeHtml } from "./scraper.ts";
import { adjustLetter, adPage, adText, learn, letterIssues, letterSystem, letterText, letterUser, parseLetter, placeDate, styleOf, type AdPage, type Letter } from "./letter.ts";
import { letterPdf } from "./pdf.ts";
import { introduce, knownTopic, topicOf } from "./topics.ts";
import { noteError, noteOk } from "./watch.ts";

export const JOBS_CRON = "3,13,23,33,43,53 * * * *";
const QUERIES_PER_TICK = 2;
const ASSESS_PER_TICK = 3;
const POST_PER_TICK = 4;
const MAX_ATTEMPTS = 3;
const FOLLOW_UP_DAYS = 10;
const ARBEITNOW_EVERY = 2 * 3600;
const LOCK_SECONDS = 300;

type Jobs = Config["jobs"];
const ids = (j: Jobs) => j.people.map((p) => p.id);
const byId = (j: Jobs, id: string | null | undefined) => j.people.find((p) => p.id === id);
const nameOf = (j: Jobs, id: string) => byId(j, id)?.name ?? id;

/**
 * Who is searching right now: the people not marked `active: false`, or, when
 * set, kv jobs_active ("diba" or "diba,arman"). Only they get searches,
 * matches, board lines and reports.
 */
export async function activePeople(store: Store, j: Jobs): Promise<string[]> {
  const raw = await store.kvGet("jobs_active");
  const a = raw === null ? j.people.filter((p) => p.active).map((p) => p.id)
    : raw.split(",").map((x) => x.trim().toLowerCase()).filter((x) => ids(j).includes(x));
  return a.length ? a : ids(j).slice(0, 1);
}

// The AI says a job is for one person, or for everyone ("both" when there are
// two, "all" otherwise); a card for some of several is stored as "a,b".
const everyone = (j: Jobs) => (j.people.length === 2 ? "both" : "all");
/** Those searched together, in the jobs section's cities (the others have an area of their own). */
const together = (j: Jobs) => j.people.filter((p) => !p.area);
/** The people a stored `person` names ("both"/"all": everyone searched together). */
export const peopleOf = (j: Jobs, person: string | null): string[] =>
  !person ? [] : person === "both" || person === "all" ? together(j).map((p) => p.id) : person.split(",").filter((x) => ids(j).includes(x));
/** One known person, or null. */
const single = (j: Jobs, person: string | null) => (person && byId(j, person) ? person : null);

// ---------------------------------------------------------------- scopes
// Most people are searched together: the same cities, one card for whoever a
// job fits. Someone with an area of their own (other cities, other rules, a
// topic of their own) is a scope by themselves: the same steps run on a view
// of the config with only them in it, and their jobs are rows of their own
// (jobs.scope, and "@<id>" at the end of the id), so a job left out for one
// scope can still be right for another.
interface Scope { id: string; j: Jobs; active: string[] }   // id: "" for those searched together
/** The jobs config as one scope sees it. */
export function viewOf(j: Jobs, scope: string | null | undefined): Jobs {
  const p = scope ? byId(j, scope) : null;
  if (p?.area) return { ...j, ...p.area, people: [p] };
  return j.people.some((x) => x.area) ? { ...j, people: together(j) } : j;
}
/** The scope a person is in: their own id, or "" with the others. */
export const scopeOf = (j: Jobs, who: string | null | undefined): string => (who && byId(j, who)?.area ? who : "");
/** Every scope with someone searching right now. */
async function scopesOf(store: Store, j: Jobs): Promise<Scope[]> {
  const on = await activePeople(store, j);
  return ["", ...j.people.filter((p) => p.area).map((p) => p.id)]
    .map((id) => { const v = viewOf(j, id); return { id, j: v, active: on.filter((x) => ids(v).includes(x)) }; })
    .filter((x) => x.active.length);
}
const inScope = (scope: string, s: string) => (scope ? `${s}@${scope}` : s);
/** A job's id as its source knows it. */
const sourceId = (r: Pick<JobRow, "id" | "scope">) => (r.scope && r.id.endsWith(`@${r.scope}`) ? r.id.slice(0, -r.scope.length - 1) : r.id);
/** Where a scope's cards go. */
export const topicKey = (j: Jobs, scope: string | null | undefined): TopicKey => {
  const p = scope ? byId(j, scope) : null;
  return p?.area && p.own_topic ? `jobs:${p.id}` : "jobs";
};
/**
 * Whose jobs a message is about when it names nobody: in someone's own topic
 * theirs; elsewhere the sender's, if they're searched on their own (not in the
 * shared jobs topic); "" = those searched together (if there are any).
 */
export async function scopeOfMessage(cfg: Config, store: Store, msg: any, from?: any): Promise<string> {
  const j = cfg.jobs, thread = Number(msg?.message_thread_id) || 0;
  if (thread) for (const p of j.people)
    if (p.area && p.own_topic && (await knownTopic(cfg, store, `jobs:${p.id}`)) === thread) return p.id;
  const rest = together(j).length ? "" : ids(j)[0] ?? "";
  const me = scopeOf(j, personOfUser(j, from ?? msg?.from));
  if (!me) return rest;
  return byId(j, me)!.own_topic && thread && (await knownTopic(cfg, store, "jobs")) === thread ? rest : me;
}

export interface JobsEnv {
  DB: D1Database;
  OPENAI_API_KEY: string;
  OPENAI_MODEL: string;      // cover letters
  FINDS_MODEL?: string;      // matching (the budget model)
  ADZUNA_APP_ID?: string;    // internships abroad from Adzuna's API (free key: developer.adzuna.com)
  ADZUNA_APP_KEY?: string;
}

const now = () => Math.floor(Date.now() / 1000);
const day = (ts: number) => new Date(ts * 1000).toISOString().slice(0, 10).split("-").reverse().slice(0, 2).join(".");

// ---------------------------------------------------------------- searches
/** Each active person's keywords × each city, in config order. */
// each search in each city; with remote on, also once for all of Germany, keeping home-office jobs only
// (anywhere: every job in Germany, not only home-office ones)
export const searchesFor = (j: Jobs, active: string[]): { q: string; wo: string; r: number; any?: boolean }[] =>
  j.people.filter((p) => active.includes(p.id))
    .flatMap((p) => p.searches.flatMap((q) => [...j.cities.map((c) => ({ q, wo: c.name, r: c.radius_km })),
      ...(p.anywhere ? [{ q, wo: "", r: 0, any: true }] : j.remote ? [{ q, wo: "", r: 0 }] : [])]));

const BA = "https://rest.arbeitsagentur.de/jobboerse/jobsuche-service";
const BA_KEY = { "X-API-Key": "jobboerse-jobsuche" };   // the Jobbörse's public client key

// ---------------------------------------------------------------- rules
const SENIOR = /\b(senior|sr\.|lead|leitung|leiter|head of|principal|staff|director|chief|vp)\b|teamleit|abteilungsleit|bereichsleit/;
const NOT_A_JOB = /\b(ausbildung|azubi|auszubildende|duales studium|dual(er|es)? student|umschulung|minijob|freelance|freiberuf|selbstständig|ehrenamt)\b/;
// the title has to be about the work someone searching does at all
const onTopic = new WeakMap<Person, RegExp>();
const topicRx = (p: Person) => {
  let rx = onTopic.get(p);
  if (!rx) { rx = new RegExp(p.title_words.map((w) => w.toLowerCase()).join("|")); onTopic.set(p, rx); }
  return rx;
};

// a full-time listing is still fine when the title says it's for students or part-time
const STUDENT = /werkstudent|working student|studentische|student job|praktik|intern|thesis|abschlussarbeit|masterarbeit|teilzeit|part[- ]?time/;
const FULL_TIME = /full[- ]?time|vollzeit/;

/** Why a job is clearly not for anyone searching, by title and listed hours, or null. */
export function jobRejectReason(title: string, j: Jobs, active: string[] = ids(j), kind = ""): string | null {
  const t = title.toLowerCase();
  const who = j.people.filter((p) => active.includes(p.id));
  if (SENIOR.test(t) && !who.some((p) => p.senior)) return "senior or lead role";
  if (NOT_A_JOB.test(t)) return "apprenticeship, freelance or similar";
  if (j.student_permit && (FULL_TIME.test(kind.toLowerCase()) || FULL_TIME.test(t)) && !STUDENT.test(t) && !who.some((p) => p.full_time)) return "full-time";
  if (!who.some((p) => topicRx(p).test(t))) return `not ${who.map((p) => p.field).join(" or ")} work`;
  // a language in the title that nobody searching speaks: "(Spanish Speaker)", "Working Student with Thai"
  const langs = who.map((p) => otherLanguages(title, "", p.languages ?? ["german", "english"]));
  if (langs.length && langs.every((l) => l.length)) return `needs ${langs[0].map((l) => l[0].toUpperCase() + l.slice(1)).join(" or ")}`;
  return null;
}

// ---------------------------------------------------------------- internships abroad (Erasmus+)
/** Who takes internships abroad, of the people searching. */
export const abroadPeople = (j: Jobs, active: string[] = ids(j)) => j.people.filter((p) => active.includes(p.id) && p.erasmus);
const IN_GERMANY = /\b(germany|deutschland)\b/i;
/**
 * Why an internship found abroad is clearly not one: nobody searching takes
 * internships abroad, it's in Germany after all (an Erasmus+ traineeship has
 * to be outside it), or the title is senior, an apprenticeship or freelance.
 */
export function abroadRejectReason(title: string, place: string, j: Jobs, active: string[] = ids(j)): string | null {
  const t = title.toLowerCase();
  if (!abroadPeople(j, active).length) return "nobody searching takes internships abroad";
  if (IN_GERMANY.test(place)) return "in Germany (Erasmus+ is abroad)";
  if (SENIOR.test(t)) return "senior or lead role";
  if (/\b(ausbildung|apprentice(ship)?|freelance|volunteer|unpaid)\b/.test(t)) return "apprenticeship, freelance or unpaid";
  return null;
}

/** Same job from another source: company + title, without legal forms and (m/w/d). */
export const dedupeKey = (company: string, title: string) =>
  (company.toLowerCase().replace(/\b(gmbh|ag|se|kg|co|mbh|ug|e\.v|inc|ltd)\b|[^\p{L}\d]+/gu, "") + "|" +
   title.toLowerCase().replace(/\((m|w|d|f|x|div)[^)]*\)/g, "").replace(/[^\p{L}\d]+/gu, "")).slice(0, 160);

export const strip = (html: string) =>
  html.replace(/<(br|\/p|\/li|\/h\d)[^>]*>/gi, "\n").replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&")
    // numeric codes ("&#160;", "&#8211;"), often double-escaped as "&amp;#160;"
    .replace(/&#(\d+);/g, (_, d) => (d === "160" ? " " : String.fromCodePoint(Number(d))))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/[ \t]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{2,}/g, "\n").trim();

// ---------------------------------------------------------------- storage
const COLUMNS: Record<string, string> = {
  id: "TEXT PRIMARY KEY",        // ba:<refnr> | an:<slug>
  dkey: "TEXT",                  // dedupeKey across sources
  source: "TEXT", title: "TEXT", company: "TEXT", place: "TEXT", url: "TEXT",
  remote: "INTEGER", kind: "TEXT", text: "TEXT",
  status: "TEXT NOT NULL",       // new → ready → posted → (approved: waiting list →) applied|already → interview → offer → accepted|declined | rejected; skipped
  why: "TEXT", person: "TEXT",   // a person's id, "both"/"all", or "a,b"; who applied, once applied
  facts: "TEXT",                 // JSON from the AI: why, gaps, german, hours, start, deadline, lang, skills
  attempts: "INTEGER NOT NULL DEFAULT 0",
  first_seen: "INTEGER NOT NULL", posted_at: "INTEGER", applied_at: "INTEGER",
  replied_at: "INTEGER", reminded: "INTEGER NOT NULL DEFAULT 0", msg_id: "INTEGER",
  checked_at: "INTEGER",         // when a posted job was last looked up again
  approved_at: "INTEGER",        // put on the waiting list (🔖 Apply later)
  wide: "INTEGER",               // found by an all-of-Germany search (remote ones): its place gets checked
  was: "TEXT",                   // JSON {status, person} before the last button: what ↩️ Undo goes back to
  scope: "TEXT",                 // whose own search it's from (someone with an area); null: those searched together
  abroad: "INTEGER",             // an internship outside Germany, for an Erasmus+ traineeship (scripts/linkedin.mjs --erasmus)
};
const ready = new WeakSet<D1Database>();
async function ensureTable(db: D1Database) {
  if (ready.has(db)) return;
  await db.prepare(`CREATE TABLE IF NOT EXISTS jobs (${Object.entries(COLUMNS).map(([k, t]) => `${k} ${t}`).join(", ")})`).run();
  const { results } = await db.prepare("PRAGMA table_info(jobs)").all<{ name: string }>();
  const have = new Set((results ?? []).map((r) => r.name));
  for (const [k, t] of Object.entries(COLUMNS))
    if (!have.has(k)) await db.prepare(`ALTER TABLE jobs ADD COLUMN ${k} ${t.replace(" NOT NULL", "")}`).run();
  await db.prepare("CREATE INDEX IF NOT EXISTS jobs_status ON jobs(status)").run();
  await db.prepare("CREATE INDEX IF NOT EXISTS jobs_dkey ON jobs(dkey)").run();
  ready.add(db);
}

export interface JobRow {
  id: string; dkey: string; source: string; title: string; company: string; place: string;
  url: string; remote: number; kind: string | null; text: string | null; status: string;
  why: string | null; person: string | null; facts: string | null; attempts: number;
  first_seen: number; posted_at: number | null; applied_at: number | null;
  replied_at: number | null; reminded: number; msg_id: number | null; approved_at?: number | null; was?: string | null; wide?: number | null; abroad?: number | null; scope?: string | null;
}
interface Facts {
  for: string;   // a person's id, everyone ("both"/"all"), some ("a,b"), or "none"
  reason?: string; kind: string; why: string;
  gaps: string[]; german: string; hours: string; start: string; deadline: string; onsite?: string;
  lang: string; skills: string[];
  seen?: number;   // how many characters of the ad the matcher read
  // internships abroad only
  country?: string; pay?: string; duration?: string;
}

const setJob = (db: D1Database, id: string, f: Record<string, unknown>) => {
  const keys = Object.keys(f);
  return db.prepare(`UPDATE jobs SET ${keys.map((k) => `${k}=?`).join(", ")} WHERE id=?`)
    .bind(...keys.map((k) => f[k]), id).run();
};

async function takeLock(db: D1Database): Promise<boolean> {
  const t = now();
  const r = await db.prepare(
    `INSERT INTO kv (k, v) VALUES ('jobs_lock', ?)
     ON CONFLICT(k) DO UPDATE SET v = excluded.v WHERE CAST(kv.v AS INTEGER) < ?`)
    .bind(String(t), t - LOCK_SECONDS).run();
  return (r.meta.changes ?? 0) > 0;
}

// ---------------------------------------------------------------- fetching
interface Found { id: string; source: string; title: string; company: string; place: string; url: string; remote: boolean; kind: string; text?: string; wide?: boolean; abroad?: boolean }

// ---------------------------------------------------------------- workingstudentjobs.de
// A public JSON feed of Werkstudent jobs and internships: the newest 100 per
// city and type, each with its field, working mode and the German the
// employer asks for. One page per tick, in turn: the cities (everything),
// the cities close by (hybrid and remote only), all of Germany in tech
// (remote only).
const WSJ = "https://www.workingstudentjobs.de/api/v1/jobs";
export function wsjPages(j: Jobs): { q: string; keep: "all" | "hybrid" | "remote" }[] {
  const city = (c: string) => slugify(c);
  const types = ["working_student", "internship"];
  return [
    ...j.cities.flatMap((c) => types.map((t) => ({ q: `city=${city(c.name)}&type=${t}`, keep: "all" as const }))),
    ...(j.remote ? j.near.map((c) => ({ q: `city=${city(c)}&type=working_student`, keep: "hybrid" as const })) : []),
    ...(j.remote ? types.map((t) => ({ q: `type=${t}&field=tech`, keep: "remote" as const })) : []),
  ];
}
/** The employer's German as words the German reader understands, and the rest as a short text for the matcher. */
export function wsjText(x: any): string {
  const d = x.details ?? {}, g = d.german_level ?? {}, need = x.languages?.german;
  const german = need === "not_required" ? "German is not required."
    : need === "optional" ? "German is a plus."
      : g.cefr ? `Deutschkenntnisse auf ${g.cefr}-Niveau.`
        : g.level === "native" ? "Deutsch auf Muttersprachniveau."
          : g.level === "fluent" ? "Fließende Deutschkenntnisse."
            : g.level === "good" ? "Gute Deutschkenntnisse."
              : g.level === "basic" ? "Grundkenntnisse in Deutsch." : need === "required" ? "Deutschkenntnisse erforderlich." : "";
  const hours = d.hours_per_week?.max ? `${d.hours_per_week.min ?? ""}${d.hours_per_week.min ? "-" : ""}${d.hours_per_week.max} hours a week.` : "";
  const mode = x.working_mode === "remote" ? "Fully remote." : x.working_mode === "hybrid" ? `Hybrid${d.remote_days_max ? `, up to ${d.remote_days_max} days a week remote` : ""}.` : "On-site.";
  return [x.title, [x.field, x.sub_field].filter(Boolean).join(" / "), x.skills?.length ? `Skills: ${x.skills.join(", ")}.` : "",
    german, x.languages?.english === "required" ? "English required." : "", hours, mode,
    d.start?.asap ? "Start: as soon as possible." : d.start?.date ? `Start: ${d.start.date}.` : ""].filter(Boolean).join("\n");
}
export function parseWsj(json: any, keep: "all" | "hybrid" | "remote"): Found[] {
  const wide = keep === "remote";
  return (Array.isArray(json?.data) ? json.data : [])
    .filter((x: any) => keep === "all" || x.working_mode === "remote" || (keep === "hybrid" && x.working_mode === "hybrid"))
    .map((x: any) => ({
      id: `ws:${x.id}`, source: "workingstudentjobs.de", title: String(x.title ?? ""), company: String(x.company?.name ?? ""),
      place: [x.location?.city, x.working_mode === "onsite" ? "" : x.working_mode].filter(Boolean).join(" · "),
      // the employer's own page: where she applies, and where the full ad is (the listing's page needs a browser)
      url: String(x.apply_url || x.url || ""), remote: x.working_mode === "remote",
      kind: (x.types ?? []).includes("internship") ? "internship" : "werkstudent", text: wsjText(x), wide,
    }));
}
async function fetchWsj(store: Store, scopes: Scope[]): Promise<[string, Found[], string]> {
  const pages = scopes.filter((x) => x.j.workingstudentjobs).flatMap((x) => wsjPages(x.j).map((p) => ({ ...p, scope: x.id })));
  const i = Number((await store.kvGet("jobs_wsj_page")) ?? 0) % pages.length;
  await store.kvSet("jobs_wsj_page", String((i + 1) % pages.length));
  const r = await fetch(`${WSJ}?${pages[i].q}&ref=neustart`, { headers: { "User-Agent": "neustart job bot" } });
  if (!r.ok) throw new Error(`workingstudentjobs.de ${r.status}`);
  return [pages[i].q, parseWsj(await r.json(), pages[i].keep), pages[i].scope];
}

async function fetchBA(q: { q: string; wo: string; r: number; any?: boolean }): Promise<Found[]> {
  const u = new URL(`${BA}/pc/v6/jobs`);
  // no city: all of Germany (the Jobbörse's own home-office filter finds nothing; its flag on each job works)
  for (const [k, v] of Object.entries({ was: q.q, ...(q.wo ? { wo: q.wo, umkreis: String(q.r) } : {}), veroeffentlichtseit: "7", size: "50" }))
    u.searchParams.set(k, v);
  const r = await fetch(u, { headers: BA_KEY });
  if (!r.ok) throw new Error(`Jobbörse ${r.status}`);
  const d = (await r.json()) as any;
  return (d.ergebnisliste ?? [])
    .filter((j: any) => !["AUSBILDUNG", "SELBSTAENDIGKEIT"].includes(j.stellenangebotsart) && (q.wo || q.any || j.homeofficemoeglich))
    .map((j: any) => ({ ...j, _wide: !q.wo }))
    .map((j: any) => {
      const loc = j.stellenlokationen?.[0]?.adresse ?? {};
      return {
        id: "ba:" + j.referenznummer, source: "Jobbörse", title: j.stellenangebotsTitel ?? "",
        company: j.firma ?? "", place: [loc.ort, j.homeofficemoeglich ? "home office possible" : ""].filter(Boolean).join(" · "),
        url: `https://www.arbeitsagentur.de/jobsuche/jobdetail/${encodeURIComponent(j.referenznummer)}`,
        remote: !!j.homeofficemoeglich,
        kind: j.stellenangebotsart === "PRAKTIKUM_TRAINEE" ? "student/intern" : j.arbeitszeitVollzeit ? "full-time" : "",
        wide: !!j._wide,
      };
    });
}

async function detailsBA(id: string): Promise<string> {
  const ref = id.slice(3);
  const b64 = btoa(String.fromCharCode(...new TextEncoder().encode(ref)));
  const r = await fetch(`${BA}/pc/v4/jobdetails/${b64}`, { headers: BA_KEY });
  if (!r.ok) throw new Error(`Jobbörse details ${r.status}`);
  const d = (await r.json()) as any;
  return [d.stellenangebotsBeschreibung ?? "", d.externeURL ? `\nApply: ${d.externeURL}` : ""].join("");
}

const escRx = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

async function fetchArbeitnow(): Promise<any> {
  const r = await fetch("https://www.arbeitnow.com/api/job-board-api");
  if (!r.ok) throw new Error(`Arbeitnow ${r.status}`);
  return r.json();
}
/** The feed's jobs in these cities, close by or remote. */
function parseArbeitnow(d: any, jobs: Jobs): Found[] {
  const here = new RegExp(jobs.cities.map((c) => escRx(c.name.toLowerCase())).join("|"), "i");
  const near = jobs.near.length ? new RegExp(jobs.near.map((c) => escRx(c.toLowerCase())).join("|"), "i") : null;
  const hybrid = /hybrid|home ?office|homeoffice|remote|mobile[sn]? arbeiten/i;
  return (d.data ?? [])
    // in the cities; remote from anywhere; hybrid in a city close by
    .filter((j: any) => (jobs.remote && j.remote) || here.test(j.location ?? "")
      || (jobs.remote && near?.test(j.location ?? "") && hybrid.test(String(j.description ?? ""))))
    .map((j: any) => ({
      wide: !here.test(j.location ?? "") && !near?.test(j.location ?? ""),
      id: "an:" + j.slug, source: "Arbeitnow", title: j.title ?? "", company: j.company_name ?? "",
      place: [j.location, j.remote ? "remote" : ""].filter(Boolean).join(" · "), url: j.url,
      remote: !!j.remote, kind: (j.job_types ?? []).join(", "), text: strip(j.description ?? ""),
    }));
}

// ---------------------------------------------------------------- the AI
/** The people with their skills as they are now: /skills changes win over the config. */
async function people(store: Store, j: Jobs): Promise<Record<string, Person>> {
  const out: Record<string, Person> = {};
  for (const p of j.people) {
    const s = await store.kvGet(`jobs_skills:${p.id}`);
    out[p.id] = s ? { ...p, skills: JSON.parse(s) } : p;
  }
  return out;
}

const COUNT = ["no", "one", "two", "three", "four", "five", "six"];
/** Where they can work: in their cities, from home, and now and then in the cities close by. */
const whereRule = (j: Jobs) => {
  const live = j.cities.map((c) => c.name).join(" or ");
  const near = [...j.cities.map((c) => c.name), ...j.near].join(", ");
  const anywhere = j.people.filter((p) => p.anywhere).map((p) => p.name.toUpperCase());
  return `They live in ${live} and can work there on-site, or remotely from home. A job elsewhere in Germany fits only if it's fully remote or asks for presence rarely (a few days a month at most), or if it's hybrid in ${near}. Answer "none" with reason "on-site in <city>" if it needs regular presence anywhere else.` +
    (anywhere.length ? ` Except ${anywhere.join(" and ")}: they take jobs anywhere in Germany, on-site, hybrid or remote - for them any city fits.` : "");
};
/**
 * A town a city's own search found (Teltow for Berlin, Erlangen for Nürnberg)
 * is within the radius they set, though the matcher only knows the cities'
 * names: said next to the place, or it calls it "on-site in Teltow".
 */
const inRadius = (row: JobRow, j: Jobs): boolean => {
  const town = fold((row.place ?? "").split(/[,·(|]/)[0].trim());
  return row.wide === 0 && /^(ba|li):/.test(row.id) && !!town && !/^(germany|deutschland|remote|bundesweit)$/.test(town)
    && ![...j.cities.map((c) => c.name), ...j.near].some((c) => town.includes(fold(c)));
};
export const matchPrompt = (j: Jobs, active: string[] = ids(j)) => MATCH(j, active);
const MATCH = (j: Jobs, active: string[] = ids(j)) => {
  const n = j.people.length;
  const q = (s: string) => JSON.stringify(s);
  const fors = [...ids(j), ...(n > 1 ? [everyone(j)] : []), "none"].map(q).join("|");
  // who's matched right now: when they all take full-time jobs, the student rule isn't in the prompt at all (it only confuses)
  const searching = j.people.filter((p) => active.includes(p.id));
  const ft = searching.filter((p) => p.full_time).map((p) => p.name.toUpperCase());
  const senior = searching.filter((p) => p.senior).map((p) => p.name.toUpperCase());
  const seniors = !senior.length ? "senior roles, " : senior.length === searching.length ? "" : `senior roles (except for ${senior.join(" and ")}), `;
  const allFullTime = searching.length > 0 && ft.length === searching.length;
  const none = j.student_permit && !allFullTime
    ? (ft.length ? `${ft.join(" and ")} also take${ft.length === 1 ? "s" : ""} full-time jobs (kind "full-time"): a full-time job goes to them only, never to the others. ` : "") + `"none" for ${seniors}unrelated work, roles needing far more experience than they have, roles requiring native German, and full-time jobs - including a regular job whose ad never says it's for students, part-time or an internship (in Germany those are full-time). Keep Werkstudent jobs, internships, thesis positions and jobs that say part-time is possible. If "none", give reason (max 8 words, "full-time" for full-time jobs) and leave the rest empty.`
    : `"none" for ${seniors}unrelated work, roles needing far more experience than they have, and roles requiring native German. If "none", give reason (max 8 words) and leave the rest empty.`;
  return `You match German job ads to ${COUNT[n] ?? n} job seeker${n === 1 ? "" : "s"}.${j.situation ? ` ${j.situation}` : ""}

${j.people.map((p) => `${p.name.toUpperCase()} wants: ${p.wants}${p.full_time ? (p.full_time_wants ? ` Also full-time jobs, but only these: ${p.full_time_wants}. Any other full-time job is "none" for them.` : " Also full-time jobs.") : ""}${p.anywhere ? " Anywhere in Germany." : ""}`).join("\n")}

Return JSON only:
{"for": ${fors}, "reason": string, "kind": "werkstudent"|"internship"|"thesis"|"part-time"|"full-time"|"other", "why": string, "gaps": [string], "german": string, "hours": string, "start": string, "deadline": string, "onsite": string, "lang": "de"|"en", "skills": [string]}

for: who should apply, from the profiles below. ${none}${j.remote ? ` ${whereRule(j)}` : ""}
why: one line, under 110 characters, why it fits that person - name the concrete overlap.
gaps: 0-3 short things the ad asks for that the profile doesn't show, each with a hint how to cover it if there is one (e.g. "dbt - mention the SQL reporting pipelines from the last job").
german: the German level the ad needs, short ("C1 / fluent", "basic", "not needed"). hours: hours a week if stated, else "". start/deadline: as stated, else "". lang: the ad's language.
onsite: where the work happens and how often in person, short: "fully remote", "remote, on-site 1 day/month in Munich", "hybrid, 2 days/week in Leipzig", "on-site in Berlin"; "" if the ad doesn't say.
skills: up to 8 concrete skills/tools the ad asks for, short canonical names ("Power BI", "dbt", "TypeScript").
Never invent facts about the people.`;
};

async function ai(apiKey: string, model: string, system: string, user: string, json = true): Promise<string> {
  const r = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model, ...(json ? { response_format: { type: "json_object" } } : {}),
      messages: [{ role: "system", content: system }, { role: "user", content: user }],
    }),
  });
  if (!r.ok) throw new Error(`OpenAI ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const d = (await r.json()) as any;
  return d?.choices?.[0]?.message?.content ?? "";
}

async function match(env: JobsEnv, j: Jobs, p: Record<string, Person>, row: JobRow, text: string, active: string[]): Promise<Facts> {
  const user =
    `Searching right now: ${active.map((w) => p[w].name.toUpperCase()).join(" and ")} only - never return anyone else.\n\n` +
    active.map((w) => `${p[w].name.toUpperCase()}: ${p[w].summary}\nSkills: ${p[w].skills.join(", ")}\n\n`).join("") +
    `=== JOB ===\nTitle: ${row.title}\nCompany: ${row.company}\nPlace: ${row.place}${inRadius(row, j) ? " (inside the area they commute in: on-site there is fine)" : ""}\nType: ${row.kind || "?"}\n\n` +
    text.slice(0, MATCH_CHARS);
  const d = JSON.parse(await ai(env.OPENAI_API_KEY, env.FINDS_MODEL || "gpt-5.6-luna", MATCH(j, active), user) || "{}");
  // "none, full-time" for someone who takes full-time jobs: the old student rule talking - it's theirs, as a full-time job
  const takesFullTime = active.filter((id) => byId(j, id)?.full_time);
  if (d.for === "none" && /full[- ]?time|vollzeit/i.test(String(d.reason ?? "")) && takesFullTime.length) {
    // asked again about only them, where the student rule isn't in the prompt at all
    if (takesFullTime.length < active.length) return match(env, j, p, row, text, takesFullTime);
    // asked about only them already: with full_time_wants a "none" can mean it isn't their kind of full-time job - keep it
    if (!takesFullTime.some((id) => byId(j, id)?.full_time_wants)) d.for = takesFullTime.length === 1 ? takesFullTime[0] : takesFullTime.length === j.people.length && j.people.length > 1 ? everyone(j) : takesFullTime.join(",");
    if (d.for !== "none") { d.kind = "full-time"; d.reason = ""; }
  }
  const arr = (x: unknown, n: number) => (Array.isArray(x) ? x.map(String).filter(Boolean).slice(0, n) : []);
  // keep the answer to the people actually searching
  const all = everyone(j);
  let who: string = typeof d.for === "string" && (ids(j).includes(d.for) || (d.for === all && j.people.length > 1)) ? d.for : "none";
  if (who === all) who = active.length === 1 ? active[0] : active.length < j.people.length ? active.join(",") : all;
  if (single(j, who) && !active.includes(who)) who = "none";
  // full-time: only for whoever takes full-time jobs (the rest are bound to the student rules)
  if (j.student_permit && d.kind === "full-time" && who !== "none") {
    const all = peopleOf(j, who), ok = all.filter((id) => byId(j, id)?.full_time);
    if (!ok.length) { who = "none"; d.reason = "full-time"; }
    else if (ok.length < all.length) {
      // it was for someone else too: ask again about only them, so it's judged against what they want, not handed over
      const again = active.filter((id) => ok.includes(id));
      if (again.length < active.length) return match(env, j, p, row, text, again);
      who = ok.length === 1 ? ok[0] : ok.join(",");
    }
  }
  return {
    for: who,
    reason: String(d.reason ?? "").slice(0, 80), kind: String(d.kind ?? "other"),
    why: String(d.why ?? "").slice(0, 140), gaps: arr(d.gaps, 3).map((g) => g.slice(0, 110)),
    german: String(d.german ?? ""), hours: String(d.hours ?? ""), start: String(d.start ?? ""),
    deadline: String(d.deadline ?? ""), onsite: String(d.onsite ?? "").slice(0, 80), lang: d.lang === "en" ? "en" : "de", skills: arr(d.skills, 8),
    seen: Math.min(text.length, MATCH_CHARS),
  };
}

/**
 * The matcher for internships abroad: one an Erasmus+ traineeship can be.
 * Their own rules, not the German ones: full-time is the point (a traineeship
 * is full-time, at least 2 months), the place is outside Germany, and pay
 * matters - unpaid ones are left out, unknown pay is kept and says so.
 */
export const abroadPrompt = (j: Jobs, active: string[] = ids(j)) => {
  const who = abroadPeople(j, active);
  const fors = [...who.map((p) => p.id), "none"].map((x) => JSON.stringify(x)).join("|");
  return `You match internship ads from across Europe to ${COUNT[who.length] ?? who.length} student${who.length === 1 ? "" : "s"} at a German university${j.erasmus.university ? ` (${j.erasmus.university})` : ""} who want a paid internship abroad, funded as an Erasmus+ traineeship: full-time on-site work in another country for at least 2 months (usually 3-6).

${who.map((p) => `${p.name.toUpperCase()} wants: ${p.erasmus === ERASMUS_DEFAULT ? `${p.erasmus}. Their field: ${p.wants}` : p.erasmus}`).join("\n")}

Return JSON only:
{"for": ${fors}, "reason": string, "why": string, "gaps": [string], "german": string, "start": string, "deadline": string, "onsite": string, "lang": "de"|"en", "skills": [string], "country": string, "pay": string, "duration": string}

for: who should apply. "none" if it isn't an internship or traineeship a student can do (a regular job, a graduate programme for those who already finished, a thesis-only position), if it's unpaid or pays only expenses, if it's shorter than 2 months, if it's in Germany, if it's fully remote (Erasmus+ needs them there in person), if it's senior or needs far more experience, if it's unrelated to what they want, or if it needs a language they don't speak (they speak English${who.some((p) => p.languages.length > 2) ? " and German, plus: " + [...new Set(who.flatMap((p) => p.languages.slice(2)))].join(", ") : " and German"}). Also "none" if it's only for students of one country's own universities or only for EU citizens. If "none", give reason (max 8 words) and leave the rest empty.
why: one line, under 110 characters, why it fits that person - name the concrete overlap.
gaps: 0-3 short things the ad asks for that the profile doesn't show, each with a hint how to cover it if there is one.
german: the German level the ad needs, short ("not needed" if it doesn't ask). start/deadline: as stated, else "". lang: the ad's language ("en" for English).
onsite: where the work happens, short: "on-site in Amsterdam", "hybrid, Dublin". country: the country, in English ("Netherlands").
pay: what it pays as the ad says it, short ("€1,600/month", "paid, amount not stated"); "not stated" if the ad doesn't say.
duration: how long, as stated ("6 months", "3-6 months"); "" if not stated.
skills: up to 8 concrete skills/tools the ad asks for, short canonical names.
Never invent facts about the people or the job.`;
};

async function matchAbroad(env: JobsEnv, j: Jobs, p: Record<string, Person>, row: JobRow, text: string, active: string[]): Promise<Facts> {
  const who = abroadPeople(j, active).map((x) => x.id);
  if (!who.length) return { for: "none", reason: "nobody searching takes internships abroad", kind: "internship", why: "", gaps: [], german: "", hours: "", start: "", deadline: "", lang: "en", skills: [] };
  const user =
    `Searching right now: ${who.map((w) => p[w].name.toUpperCase()).join(" and ")} only - never return anyone else.\n\n` +
    who.map((w) => `${p[w].name.toUpperCase()}: ${p[w].summary}\nSkills: ${p[w].skills.join(", ")}\n\n`).join("") +
    `=== INTERNSHIP ===\nTitle: ${row.title}\nCompany: ${row.company}\nPlace: ${row.place}\nType: ${row.kind || "?"}\n\n` +
    (text ? text.slice(0, MATCH_CHARS) : "(only the title, company and place so far - judge on those; pay and duration are then \"not stated\")");
  const d = JSON.parse(await ai(env.OPENAI_API_KEY, env.FINDS_MODEL || "gpt-5.6-luna", abroadPrompt(j, active), user) || "{}");
  const arr = (x: unknown, n: number) => (Array.isArray(x) ? x.map(String).filter(Boolean).slice(0, n) : []);
  const s = (x: unknown, n: number) => String(x ?? "").slice(0, n);
  let to = typeof d.for === "string" && who.includes(d.for) ? d.for : "none";
  // the place says Germany after all: never an Erasmus+ traineeship
  if (to !== "none" && IN_GERMANY.test(`${row.place} ${d.country ?? ""}`)) { to = "none"; d.reason = "in Germany (Erasmus+ is abroad)"; }
  if (to !== "none" && /^unpaid\b/i.test(s(d.pay, 60).trim())) { to = "none"; d.reason = "unpaid"; }
  return {
    for: to, reason: s(d.reason, 80), kind: "internship",
    why: s(d.why, 140), gaps: arr(d.gaps, 3).map((g) => g.slice(0, 110)),
    german: s(d.german, 40), hours: "", start: s(d.start, 60), deadline: s(d.deadline, 60), onsite: s(d.onsite, 80),
    lang: d.lang === "de" ? "de" : "en", skills: arr(d.skills, 8),
    country: s(d.country, 40), pay: s(d.pay, 60) || "not stated", duration: s(d.duration, 40),
    seen: Math.min(text.length, MATCH_CHARS),
  };
}

// The requirements are often far down an ad: the matcher reads this much of it.
const MATCH_CHARS = 5000, REGAP_PER_TICK = 2;
/**
 * A job matched on a short text (a feed's snippet, a LinkedIn job before its
 * page was read) whose full ad came in later, from LinkedIn or pasted in:
 * matched again on the full ad, for its gaps, German, hours and deadline.
 * Who it's for stays; a posted card shows the new gaps.
 */
async function regap(env: JobsEnv, store: Store, tg: Telegram, j: Jobs): Promise<number> {
  const { results } = await env.DB.prepare(
    // jobs matched before "seen" was kept read 1500 characters
    `SELECT * FROM jobs WHERE status IN ('ready','posted','approved') AND facts IS NOT NULL
     AND MIN(LENGTH(text), ?) > COALESCE(json_extract(facts, '$.seen'), 1500) + 300
     ORDER BY CASE status WHEN 'posted' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, first_seen DESC LIMIT ?`)
    .bind(MATCH_CHARS, REGAP_PER_TICK).all<JobRow>();
  if (!results?.length) return 0;
  const p = await people(store, j);
  const on = await activePeople(store, j);
  let n = 0;
  for (const row of results) {
    const was: Facts = JSON.parse(row.facts!);
    const v = viewOf(j, row.scope);
    const mine = on.filter((x) => ids(v).includes(x)), active = mine.length ? mine : ids(v);
    let f: Facts;
    try { f = row.abroad ? await matchAbroad(env, v, p, row, row.text!, active) : await match(env, v, p, row, row.text!, active); await aiWorked(store); }
    catch (e: any) {
      if (/OpenAI/.test(String(e?.message))) await aiFailed(store, tg, e);
      console.error(`regap failed for ${row.id}:`, e?.message ?? e);
      // don't try this one every tick: counted as read
      await setJob(env.DB, row.id, { facts: JSON.stringify({ ...was, seen: Math.min(row.text!.length, MATCH_CHARS) }) });
      continue;
    }
    // an internship abroad first judged on its title alone: the full ad can show it's unpaid, too short or not one at all
    if (row.abroad && f.for === "none" && row.status !== "approved") {
      if (row.msg_id) try { await tg.deleteMessage(row.msg_id); } catch { /* gone, or older than 48 h */ }
      await setJob(env.DB, row.id, { status: "skipped", why: `ai: ${f.reason || "not a fit"}`, msg_id: null });
      n++;
      continue;
    }
    const facts = { ...f, for: was.for, reason: was.reason, kind: was.kind || f.kind, why: was.why || f.why };
    const updated = { ...row, facts: JSON.stringify(facts) };
    await setJob(env.DB, row.id, { facts: updated.facts });
    if (row.status === "posted" && row.msg_id)
      try { await tg.editText(tg.chat, row.msg_id, card(updated, j), jobKeyboard(updated, j)); } catch { /* unchanged, or gone */ }
    n++;
  }
  return n;
}

// ---------------------------------------------------------------- one tick
export async function jobsStep(env: JobsEnv, store: Store, tg: Telegram): Promise<string> {
  const db = env.DB;
  const cfg = await loadConfig(store);
  if (!cfg) return `jobs: ${NO_CONFIG}`;
  if (!cfg.modules.jobs) return "jobs: off";
  if ((await store.kvGet("jobs_on")) === "0") return "jobs: paused";
  if (!(await takeLock(db))) return "jobs: another run is still going";
  try {
    await ensureTable(db);
    // hello in each topic, once: the shared one, and each person's own
    for (const { id, j, active } of await scopesOf(store, cfg.jobs)) {
      const names = active.map((w) => nameOf(j, w)).join(" & ");
      await introduce(cfg, store, tg, topicKey(cfg.jobs, id),
        `💼 <b>Jobs for ${esc(names)}</b> will be posted here: ${j.student_permit ? "Werkstudent jobs, internships and thesis positions" : "jobs"} ` +
        `in ${esc(where(j))}, each with who it fits, the gaps, and buttons to track the application.\n\n` +
        `/jobs - the board · /skills ${ids(j)[0]} - what it matches against · /cv - the CVs`);
    }
    const did: string[] = [];
    did.push(await collect(db, store, cfg.jobs, env));
    did.push(await assess(env, store, tg, cfg.jobs));
    const regapped = await regap(env, store, tg, cfg.jobs);
    if (regapped) did.push(`${regapped} re-read in full`);
    const redone = await repost(db, store, tg, cfg.jobs);
    if (redone) did.push(`${redone} taken down to re-post`);
    const posted = await post(env, store, tg, cfg);
    if (posted) did.push(`${posted} posted`);
    const gone = await recheck(env, store, tg, cfg);
    if (gone) did.push(`${gone} no longer listed`);
    const due = await remind(env, store, tg, cfg);
    if (due) did.push(`${due} reminders`);
    if (await weekly(env, store, tg, cfg)) did.push("weekly report");
    const ruled = await enforceGerman(db, store, tg, cfg);
    if (ruled) did.push(`${ruled} taken down for their German`);
    did.push(await nudgeStep(db, store, tg, cfg));
    return `jobs: ${did.filter(Boolean).join(", ")}`;
  } finally {
    await store.kvSet("jobs_lock", "0");
  }
}

async function collect(db: D1Database, store: Store, j: Jobs, env: Partial<JobsEnv> = {}): Promise<string> {
  const scopes = await scopesOf(store, j);
  const found = new Map<string, Found[]>(scopes.map((x) => [x.id, []]));
  const out: string[] = [];
  // everyone's searches in one rotation
  const searches = scopes.flatMap((x) => searchesFor(x.j, x.active).map((q) => ({ ...q, scope: x.id })));
  const i = Number((await store.kvGet("jobs_query")) ?? 0) % searches.length;
  for (let k = 0; k < QUERIES_PER_TICK; k++) {
    const q = searches[(i + k) % searches.length];
    try { const f = await fetchBA(q); found.get(q.scope)!.push(...f); out.push(`"${q.q}" ${q.wo}`); await noteOk(store, "jobs_ba", f.length); }
    catch (e: any) { out.push(`${q.q}: ${e?.message ?? e}`); await noteError(store, "jobs_ba", e); }
  }
  await store.kvSet("jobs_query", String((i + QUERIES_PER_TICK) % searches.length));
  // one feed for everyone: each scope takes what's in its cities
  if (j.arbeitnow && now() - Number((await store.kvGet("jobs_arbeitnow_at")) ?? 0) >= ARBEITNOW_EVERY) {
    try {
      const feed = await fetchArbeitnow();
      let n = 0;
      for (const x of scopes) { const f = parseArbeitnow(feed, x.j); n += f.length; found.get(x.id)!.push(...f); }
      out.push("Arbeitnow");
      await store.kvSet("jobs_arbeitnow_at", String(now())); await noteOk(store, "jobs_arbeitnow", n);
    } catch (e: any) { out.push(`Arbeitnow: ${e?.message ?? e}`); await noteError(store, "jobs_arbeitnow", e); }
  }
  if (scopes.some((x) => x.j.workingstudentjobs)) {
    try { const [q, f, scope] = await fetchWsj(store, scopes); found.get(scope)!.push(...f); out.push(`workingstudentjobs ${q}`); await noteOk(store, "jobs_wsj", f.length); }
    catch (e: any) { out.push(`workingstudentjobs: ${e?.message ?? e}`); await noteError(store, "jobs_wsj", e); }
  }
  if (j.xing) {
    try { const [q, f, scope] = await fetchXing(store, scopes); found.get(scope)?.push(...f); out.push(`XING ${q}`); await noteOk(store, "jobs_xing", f.length); }
    catch (e: any) { out.push(`XING: ${e?.message ?? e}`); await noteError(store, "jobs_xing", e); }
  }
  // internships abroad from Adzuna: one search an hour, for whoever takes them
  const abroad = scopes.filter((x) => abroadPeople(x.j, x.active).length);
  if (env.ADZUNA_APP_ID && env.ADZUNA_APP_KEY && abroad.length
      && now() - Number((await store.kvGet("jobs_adzuna_at")) ?? 0) >= ADZUNA_EVERY) {
    try {
      const [q, f] = await fetchAdzuna(store, j, env.ADZUNA_APP_ID, env.ADZUNA_APP_KEY);
      for (const x of abroad) found.get(x.id)!.push(...f);
      out.push(`Adzuna ${q}`);
      await store.kvSet("jobs_adzuna_at", String(now())); await noteOk(store, "jobs_adzuna", f.length);
    } catch (e: any) { out.push(`Adzuna: ${e?.message ?? e}`); await noteError(store, "jobs_adzuna", e); }
  }
  let total = 0, fresh = 0, keep = 0;
  for (const x of scopes) {
    const f = found.get(x.id)!;
    if (!f.length) continue;
    const r = await saveFound(db, x, f);
    total += f.length; fresh += r.fresh; keep += r.keep;
  }
  if (!total) return out.join(" + ") + ": nothing";
  return `${out.join(" + ")}: ${total} found, ${fresh} new, ${keep} to match`;
}

// ---------------------------------------------------------------- Adzuna (internships abroad)
// Adzuna's official job search API (a free app id and key), for internships
// abroad: the Erasmus searches in the EU countries Adzuna covers, one search
// an hour in turn, posted in the last 30 days. Its listings carry a salary
// when the employer gave one, and a short description; the matcher reads them
// with the abroad rules.
const ADZUNA_EVERY = 3600;
/** The EU countries Adzuna has, by the names the config uses. */
export const ADZUNA_COUNTRIES: Record<string, string> = {
  austria: "at", belgium: "be", spain: "es", france: "fr", italy: "it", netherlands: "nl", poland: "pl",
};
/** Each Erasmus search in each configured country Adzuna covers. */
export const adzunaQueries = (j: Jobs) => j.erasmus.countries
  .map((c) => [c, ADZUNA_COUNTRIES[c.toLowerCase()]] as const).filter(([, cc]) => cc)
  .flatMap(([name, cc]) => j.erasmus.searches.map((what) => ({ what, cc, name })));
const money = (n: number) => `€${Math.round(n).toLocaleString("en-US")}`;
/** Adzuna's results as found jobs, abroad. */
export function parseAdzuna(json: any, country: string): Found[] {
  return (json?.results ?? []).filter((x: any) => x?.id && x?.title).map((x: any) => {
    const lo = Number(x.salary_min) || 0, hi = Number(x.salary_max) || 0;
    // an internship's salary is often a month's, or a year's; said as Adzuna gives it
    const pay = lo || hi ? `Salary (Adzuna${x.salary_is_predicted === "1" ? ", estimated" : ""}): ${lo && hi && lo !== hi ? `${money(lo)}-${money(hi)}` : money(lo || hi)}` : "";
    const place = [x.location?.display_name, country].filter(Boolean).join(", ").replace(new RegExp(`, ${country}, ${country}$`), `, ${country}`);
    return {
      id: `az:${x.id}`, source: "Adzuna", title: strip(String(x.title)).slice(0, 300), company: strip(String(x.company?.display_name ?? "?")).slice(0, 200),
      place: place.slice(0, 200), url: String(x.redirect_url ?? ""), remote: false,
      kind: [x.contract_type, x.contract_time].filter(Boolean).join(", ").replace(/_/g, "-"),
      // the salary only when it's the employer's, not Adzuna's guess
      text: [strip(String(x.description ?? "")), x.salary_is_predicted === "1" ? "" : pay].filter(Boolean).join("\n"), abroad: true,
    };
  });
}
async function fetchAdzuna(store: Store, j: Jobs, id: string, key: string): Promise<[string, Found[]]> {
  const qs = adzunaQueries(j);
  if (!qs.length) return ["(no country Adzuna covers)", []];
  const i = Number((await store.kvGet("jobs_adzuna_q")) ?? 0) % qs.length;
  await store.kvSet("jobs_adzuna_q", String((i + 1) % qs.length));
  const q = qs[i];
  const url = `https://api.adzuna.com/v1/api/jobs/${q.cc}/search/1?` + new URLSearchParams({
    app_id: id, app_key: key, what: q.what, results_per_page: "50", max_days_old: "30", sort_by: "date", "content-type": "application/json" });
  const r = await fetch(url, { headers: { Accept: "application/json" } });
  if (!r.ok) throw new Error(`Adzuna ${r.status}: ${(await r.text()).slice(0, 120)}`);
  return [`"${q.what}" ${q.name}`, parseAdzuna(await r.json(), q.name)];
}

// ---------------------------------------------------------------- XING
// XING's public job search (no login): a page of up to 20 result cards a
// search; each card has the title, company, place and the kind of job. The
// description comes later, from the job's own page (a schema.org JobPosting),
// when the job is matched.
const XING = "https://www.xing.com";
const XING_KIND = /^(vollzeit|teilzeit|werkstudent|praktikum|minijob|freelance|freiberuf|ausbildung|duales studium|befristet|unbefristet|festanstellung|full[- ]?time|part[- ]?time|internship)/i;

/** The jobs on a XING search page. wide: a search in all of Germany. */
export function parseXing(html: string, wide = false): Found[] {
  const out: Found[] = [];
  for (const card of html.split('data-testid="job-search-result"').slice(1)) {
    const c = card.slice(0, 15000);
    const link = /href="(\/jobs\/[a-z0-9-]+-(\d{6,}))"/.exec(c);
    if (!link) continue;
    const title = unescapeHtml(/href="\/jobs\/[^"]+"[^>]*aria-label="([^"]+)"/.exec(c)?.[1] ?? "").trim();
    if (!title) continue;
    const texts = [...c.matchAll(/>([^<>]{2,160})</g)].map((m) => unescapeHtml(m[1]).replace(/\s+/g, " ").trim()).filter(Boolean);
    const at = texts.indexOf(title);
    const company = unescapeHtml(/<img alt="" aria-label="([^"]+)"/.exec(c)?.[1] ?? "").trim() || (at >= 0 ? texts[at + 1] ?? "" : "");
    const after = at >= 0 ? texts.slice(at + 1) : texts;
    const place = after.find((t) => t !== company && !XING_KIND.test(t) && !/€|^\+ \d|vor \d|^job merken|bewerben/i.test(t)) ?? "";
    const kind = after.find((t) => XING_KIND.test(t)) ?? "";
    out.push({ id: `xi:${link[2]}`, source: "XING", title: title.slice(0, 300), company: company.slice(0, 200), place: place.slice(0, 200),
      url: `${XING}${link[1]}`, remote: /remote|homeoffice|home office/i.test(c), kind: kind.slice(0, 100), wide });
  }
  return out;
}

/** One XING search a tick, in turn: each person's searches in their cities (and all of Germany for whoever takes jobs anywhere). */
async function fetchXing(store: Store, scopes: Scope[]): Promise<[string, Found[], string]> {
  const searches = scopes.flatMap((x) => searchesFor(x.j, x.active).filter((q) => q.wo || q.any).map((q) => ({ ...q, scope: x.id })));
  if (!searches.length) return ["", [], ""];
  const i = Number((await store.kvGet("jobs_xing_q")) ?? 0) % searches.length;
  const q = searches[i];
  await store.kvSet("jobs_xing_q", String((i + 1) % searches.length));
  const u = new URL(`${XING}/jobs/search`);
  u.searchParams.set("keywords", q.q);
  if (q.wo) u.searchParams.set("location", q.wo);
  const r = await fetch(u.toString(), { headers: { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36", "Accept-Language": "de-DE,de;q=0.9" } });
  if (!r.ok) throw new Error(`XING ${r.status}`);
  return [`"${q.q}" ${q.wo || "Germany"}`, parseXing(await r.text(), !q.wo), q.scope];
}

/** The ids and same-job keys among these that a scope has already (as stored: with its "@<id>"). */
async function knownOf(db: D1Database, scope: string, found: { id: string; company: string; title: string }[]): Promise<Set<string>> {
  const ids = [...new Set(found.map((f) => inScope(scope, f.id)))];
  const keys = [...new Set(found.map((f) => inScope(scope, dedupeKey(f.company, f.title))))];
  const known = new Set<string>();
  for (let s = 0; s < Math.max(ids.length, keys.length); s += 50) {
    const a = ids.slice(s, s + 50), b = keys.slice(s, s + 50);
    const { results } = await db.prepare(
      `SELECT id, dkey FROM jobs WHERE id IN (${a.map(() => "?").join(",") || "''"}) OR dkey IN (${b.map(() => "?").join(",") || "''"})`)
      .bind(...a, ...b).all<{ id: string; dkey: string }>();
    for (const r of results ?? []) { known.add(r.id); known.add(r.dkey); }
  }
  return known;
}

/** Store the jobs not seen before: "new" to be matched, or "skipped" with the rule that left it out. */
async function saveFound(db: D1Database, { id: scope, j, active }: Scope, found: Found[]): Promise<{ fresh: number; keep: number }> {
  const known = await knownOf(db, scope, found);
  let fresh = 0, keep = 0;
  // left out as too far when the all-of-Germany search came across it first, and now found by a city's own
  // search: it's within the radius after all (Hallstadt next to Bamberg), so it gets its turn
  const near = [...new Set(found.filter((f) => !f.wide && f.id.startsWith("ba:")).map((f) => inScope(scope, f.id)))].filter((id) => known.has(id)).slice(0, 90);
  if (near.length) keep += (await db.prepare(
    `UPDATE jobs SET status='new', why=NULL, wide=0, attempts=0 WHERE id IN (${near.map(() => "?").join(",")})
     AND wide=1 AND status='skipped' AND (why LIKE 'on-site in %' OR why LIKE 'ai: on-site in %')`).bind(...near).run()).meta?.changes ?? 0;
  for (const f of found) {
    const id = inScope(scope, f.id), dkey = inScope(scope, dedupeKey(f.company, f.title));
    if (known.has(id) || known.has(dkey)) continue;
    known.add(id); known.add(dkey);
    fresh++;
    const why = f.abroad ? abroadRejectReason(f.title, f.place, j, active) : jobRejectReason(f.title, j, active, f.kind);
    if (!why) keep++;
    await db.prepare(
      `INSERT OR IGNORE INTO jobs (id,dkey,source,title,company,place,url,remote,kind,text,status,why,first_seen,wide,abroad,scope)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .bind(id, dkey, f.source, f.title, f.company, f.place, f.url, f.remote ? 1 : 0, f.kind,
            f.text ? f.text.slice(0, 6000) : null, why ? "skipped" : "new", why, now(), f.wide ? 1 : 0, f.abroad ? 1 : 0, scope || null).run();
  }
  return { fresh, keep };
}

// ---------------------------------------------------------------- jobs from outside
/**
 * Jobs found somewhere the Worker can't fetch itself - LinkedIn refuses
 * Cloudflare, so a script on a home computer searches it
 * (scripts/linkedin.mjs) and hands the jobs in here:
 *   {op: "known", jobs: [{id, company, title}]}  -> {unknown: [id]}
 *   {op: "add", jobs: [Found]}                    -> {fresh, keep}
 * Added jobs go through the same rules, matching and cards as the rest.
 * scope (known, add): whose own search found them, for someone with an area.
 */
export async function ingestJobs(db: D1Database, store: Store, body: any): Promise<{ status: number; json: unknown }> {
  const cfg = await loadConfig(store);
  if (!cfg?.modules.jobs) return { status: 409, json: { error: "jobs are switched off" } };
  // which LinkedIn jobs still need their page read (waiting list and posted first), and their text
  if (body?.op === "needtext") {
    await ensureTable(db);
    const { results } = await db.prepare(
      `SELECT id, scope FROM jobs WHERE id LIKE 'li:%' AND COALESCE(text, '') = '' AND status IN ('new','ready','posted','approved')
       ORDER BY CASE status WHEN 'approved' THEN 0 WHEN 'posted' THEN 1 ELSE 2 END, first_seen DESC LIMIT 20`).all<{ id: string; scope: string | null }>();
    // LinkedIn's own ids: one page serves everyone the job was found for
    return { status: 200, json: { ids: [...new Set((results ?? []).map(sourceId))] } };
  }
  if (body?.op === "text") {
    await ensureTable(db);
    const items = Array.isArray(body.jobs) ? body.jobs.filter((f: any) => typeof f?.id === "string" && /^li:\d+$/.test(f.id) && typeof f.text === "string").slice(0, 50) : null;
    if (!items) return { status: 400, json: { error: "expected {op: text, jobs: [{id, text}]}" } };
    // only a job without a description yet ("" counts as none); the answer says how many really were
    let saved = 0;
    for (const f of items) saved += (await db.prepare("UPDATE jobs SET text=?, kind=COALESCE(NULLIF(kind,''), ?) WHERE (id=? OR id LIKE ?) AND COALESCE(text, '') = ''")
      .bind(String(f.text).slice(0, 6000), String(f.kind ?? "").slice(0, 100), f.id, `${f.id}@%`).run()).meta?.changes ?? 0;
    return { status: 200, json: { saved } };
  }
  const list = Array.isArray(body?.jobs) ? body.jobs : null;
  const str = (x: unknown) => typeof x === "string";
  const ok = list && list.length <= 200 && list.every((f: any) => str(f?.id) && /^[a-z]{2}:/.test(f.id) && str(f.title) && str(f.company));
  if (!ok || !["known", "add"].includes(body?.op)) return { status: 400, json: { error: "expected {op: known|add, jobs: [{id, title, company, …}]}" } };
  await ensureTable(db);
  // for whom: the scope named, else whoever takes internships abroad (for those), else those searched together
  const scopes = await scopesOf(store, cfg.jobs);
  const named = str(body.scope) && scopeOf(cfg.jobs, body.scope);
  const abroad = list.some((f: any) => f.abroad === true) ? scopes.filter((x) => abroadPeople(x.j, x.active).length) : [];
  const to = named ? scopes.filter((x) => x.id === named) : abroad.length ? abroad : scopes.filter((x) => !x.id);
  if (body.op === "known") {
    const unknown = new Set<string>();
    for (const x of to) {
      const known = await knownOf(db, x.id, list);
      for (const f of list) if (!known.has(inScope(x.id, f.id)) && !known.has(inScope(x.id, dedupeKey(f.company, f.title)))) unknown.add(f.id);
    }
    return { status: 200, json: { unknown: list.map((f: any) => f.id).filter((id: string) => unknown.has(id)) } };
  }
  const found: Found[] = list.map((f: any) => ({
    id: f.id, source: String(f.source ?? "outside").slice(0, 30), title: f.title.slice(0, 300), company: f.company.slice(0, 200),
    place: String(f.place ?? "").slice(0, 200), url: String(f.url ?? "").slice(0, 500), remote: !!f.remote,
    kind: String(f.kind ?? "").slice(0, 100), text: f.text ? String(f.text).slice(0, 6000) : undefined, wide: f.wide === true,
    abroad: f.abroad === true,
  }));
  const sum = { fresh: 0, keep: 0 };
  for (const x of to) { const r = await saveFound(db, x, found); sum.fresh += r.fresh; sum.keep += r.keep; }
  return { status: 200, json: sum };
}

async function assess(env: JobsEnv, store: Store, tg: Telegram, all: Jobs): Promise<string> {
  const db = env.DB;
  const scopes = await scopesOf(store, all);
  // each scope gets its share of a tick: one person's flood of new jobs doesn't hold up the others'
  const share = scopes.length > 1 ? Math.max(2, Math.floor((2 * ASSESS_PER_TICK) / scopes.length)) : ASSESS_PER_TICK;
  const todo: { row: JobRow; x: Scope }[] = [];
  for (const x of scopes) {
    const { results } = await db.prepare(
      // a LinkedIn job waits up to 30 minutes for its page (the German it asks for is on it)
      `SELECT * FROM jobs WHERE status='new' AND COALESCE(scope,'')=? AND NOT (id LIKE 'li:%' AND text IS NULL AND first_seen > ?)
       ORDER BY first_seen, rowid LIMIT ?`).bind(x.id, now() - 1800, share).all<JobRow>();
    todo.push(...(results ?? []).map((row) => ({ row, x })));
  }
  if (!todo.length) return "";
  const limits = await germanLimits(store, all);
  const p = await people(store, all);
  let ok = 0, none = 0;
  for (const { row, x: { j, active } } of todo) {
    try {
      const text = row.text ?? (row.id.startsWith("ba:") ? await detailsBA(sourceId(row)) : row.id.startsWith("xi:") ? (await adPage(row.url))?.text ?? "" : "");
      const f = row.abroad ? await matchAbroad(env, j, p, row, text, active) : await match(env, j, p, row, text, active);
      await aiWorked(store);
      if (f.for === "none") { none++; await setJob(db, row.id, { status: "skipped", why: `ai: ${f.reason || "not a fit"}`, text: text ? text.slice(0, 6000) : null }); continue; }
      // in a city too far away and not fully remote: left out (the matcher sometimes lets these through)
      let far = j.remote || j.people.some((p) => p.anywhere) ? tooFar(row, f, j) : null;
      if (far) {
        const ok = peopleOf(j, f.for).filter((id) => byId(j, id)?.anywhere);
        if (ok.length) { f.for = ok.length === 1 ? ok[0] : ok.join(","); far = null; }
      }
      if (far) { none++; await setJob(db, row.id, { status: "skipped", why: far, person: f.for, kind: f.kind, facts: JSON.stringify(f), text: text.slice(0, 6000) }); continue; }
      // more German than anyone it's for can work in: left out
      const g = fitsGerman({ person: f.for, facts: JSON.stringify(f), text, title: row.title }, j, limits);
      if (!g.keep.length) { none++; await setJob(db, row.id, { status: "skipped", why: g.why, person: f.for, kind: f.kind, facts: JSON.stringify(f), text: text ? text.slice(0, 6000) : null }); continue; }
      ok++;
      await setJob(db, row.id, { status: "ready", person: personOf(j, g.keep, f.for), kind: f.kind, facts: JSON.stringify(f), text: text ? text.slice(0, 6000) : null });
    } catch (e: any) {
      if (/OpenAI/.test(String(e?.message))) await aiFailed(store, tg, e);
      // a rejected key or no credit isn't this job's fault: all of them wait until it's fixed
      if (keyRejected(String(e?.message))) return "waiting for a working OpenAI key";
      const tries = row.attempts + 1;
      await setJob(db, row.id, tries >= MAX_ATTEMPTS ? { attempts: tries, status: "skipped", why: `failed: ${String(e?.message ?? e).slice(0, 60)}` } : { attempts: tries });
      console.error(`job match failed for ${row.id}:`, e?.message ?? e);
    }
  }
  return `matched ${ok}, not a fit ${none}`;
}

// ---------------------------------------------------------------- the card
const KIND: Record<string, string> = {
  werkstudent: "🎓 Werkstudent", internship: "📝 Internship", thesis: "📚 Thesis",
  "part-time": "⏱ Part-time", "full-time": "💼 Full-time", junior: "💼 Junior", other: "💼 Job",
};
/** An internship abroad: the kind line on its card. */
const ABROAD_KIND = "🇪🇺 Erasmus+ internship abroad";
const STATUS: Record<string, string> = {
  posted: "", approved: "🔖 On the waiting list", applied: "⏳ Waiting for an answer", already: "⏳ Waiting for an answer",
  interview: "🗓 Interview set", rejected: "❌ Rejected", offer: "🎉 Offer received", declined: "🙅 Offer declined",
  accepted: "🤝 Offer accepted", skipped: "⏭ Skipped", expired: "🚫 No longer listed",
};
/** The tracker's statuses, in order, with the button that sets each. */
const TRACK: [string, string, string][] = [
  ["wait", "applied", "⏳ Waiting"], ["rej", "rejected", "❌ Rejected"], ["int", "interview", "🗓 Interview set"],
  ["off", "offer", "🎉 Offer received"], ["dec", "declined", "🙅 Offer declined"], ["acc", "accepted", "🤝 Offer accepted"],
];
const TRACKED = ["applied", "already", "interview", "rejected", "offer", "declined", "accepted"];
/** A table row in <pre>: the label padded by what's seen (an emoji is one), then the number. */
const rowOf = (label: string, n: number, width = 20) => `${label}${" ".repeat(Math.max(2, width - [...label].length))}${n}`;

const forWhom = (j: Jobs, person: string | null) => {
  const one = single(j, person);
  if (one) return `${byId(j, one)!.icon} For ${byId(j, one)!.name}`;
  const ps = peopleOf(j, person);
  return ps.length ? `👥 For ${ps.map((x) => nameOf(j, x)).join(" & ")}` : "";
};

/** Where the work happens: what the ad says, else remote / hybrid from the listing, else that it doesn't say. */
export function whereOf(row: Pick<JobRow, "remote" | "place" | "text" | "title">, f: Partial<Facts>): string {
  if (f.onsite) return f.onsite;
  const t = `${row.place ?? ""} ${row.title ?? ""} ${row.text ?? ""}`.toLowerCase();
  if (/hybrid|home ?office|homeoffice|mobiles? arbeit|teilweise remote|remote[- ]anteil|\d+ ?tage? (remote|home)/.test(t)) return "hybrid (from the listing)";
  if (row.remote || /\bremote\b|100 ?% remote|fully remote|vollständig remote/.test(t)) return "remote (from the listing)";
  return "not stated - probably on-site";
}

export function card(row: JobRow, j: Jobs): string {
  const f: Partial<Facts> = row.facts ? JSON.parse(row.facts) : {};
  const st = STATUS[row.status] ?? "";
  const by = single(j, row.person) && (row.applied_at || row.approved_at) && row.status !== "posted" ? ` by ${nameOf(j, row.person!)}` : "";
  const when = row.replied_at ?? row.applied_at ?? row.approved_at;
  // one section per thing, a blank line between: what and where, who it's
  // for, why, the requirements (one per line), the gaps, the link, the status
  const abroad = !!row.abroad;
  const sections = [
    [`💼 <b>${esc(row.title)}</b>`, `🏢 ${esc(row.company)}`, `📍 ${[row.place ? esc(row.place) : "", `via ${esc(row.source)}`].filter(Boolean).join(" · ")}`].join("\n"),
    [forWhom(j, row.person), abroad ? ABROAD_KIND : KIND[f.kind ?? "other"] ?? KIND.other].filter(Boolean).join(" · "),
    f.why ? `<i>${esc(f.why)}</i>` : "",
    (abroad
      ? [`🌍 Country: ${esc(f.country || row.place || "not stated")}${f.onsite ? ` · ${esc(f.onsite)}` : ""}`, `💶 Pay: ${esc(f.pay || "not stated")}`,
         f.duration ? `🗓 Duration: ${esc(f.duration)}` : "", `🗣 German: ${germanLabel(germanRank(f.german, row.text ?? ""))}`,
         f.start ? `📅 Start: ${esc(f.start)}` : "", f.deadline ? `⏳ Apply by: ${esc(f.deadline)}` : ""]
      : [`🏠 Where: ${esc(whereOf(row, f))}`, `🗣 German: ${germanLabel(germanRank(f.german, row.text ?? ""))}`, f.hours ? `⏱ Hours: ${esc(f.hours)}` : "",
      f.start ? `📅 Start: ${esc(f.start)}` : "", f.deadline ? `⏳ Apply by: ${esc(f.deadline)}` : ""]).filter(Boolean).join("\n"),
    f.gaps?.length ? `⚠️ <b>Gaps</b>\n${f.gaps.map((g) => `• ${esc(g)}`).join("\n")}` : "",
    `🔗 <a href="${esc(row.url)}">Open the job</a>`,
    st ? `<b>${st}${by}${when ? ` · ${day(when)}` : ""}</b>` : "",
  ];
  return sections.filter(Boolean).join("\n\n");
}

// Telegram allows 64 bytes of data on a button, and Arbeitnow's ids can be
// longer. Such a job goes by the end of its id ("~…-283450", which is what
// makes it unique), and jobButton looks it up that way.
const BUTTON_BYTES = 64;
const buttonData = (act: string, who: string | null, id: string) => {
  const head = `jb:${act}:${who}:`;
  const room = BUTTON_BYTES - new TextEncoder().encode(head).length;
  return id.length <= room ? head + id : `${head}~${id.slice(-(room - 1))}`;
};

/** The buttons for where the application is now. */
export function jobKeyboard(row: JobRow, j: Jobs): Button[][] {
  const id = row.id;
  // a card for several people gets one button each
  const many = single(j, row.person) ? [] : peopleOf(j, row.person);
  const each = (a: string, label: string) => many.length
    ? many.map((w) => ({ text: `${label} (${nameOf(j, w)})`, callback_data: buttonData(a, w, id) }))
    : [{ text: label, callback_data: buttonData(a, row.person, id) }];
  const skip = { text: "⏭ Skip", callback_data: buttonData("skip", "-", id) };
  // the employer stopped taking applications, while the site still lists it
  const closed = { text: "🚫 Closed", callback_data: buttonData("closed", "-", id) };
  // ✍️ and 📄 side by side; one row each when there are several people
  const write = many.length ? [each("letter", "✍️ Cover letter"), each("cv", "📄 CV")] : [[...each("letter", "✍️ Cover letter"), ...each("cv", "📄 CV")]];
  if (row.status === "posted")
    return [...write, [...each("applied", "✅ Applied"), ...each("already", "🔁 Already applied")],
      [...each("later", "🔖 Apply later"), skip, closed]];
  if (row.status === "approved")
    return [...write, [...each("applied", "✅ Applied"), ...each("already", "🔁 Already applied")], [skip, closed]];
  if (TRACKED.includes(row.status)) {
    const now = row.status === "already" ? "applied" : row.status;
    const b = TRACK.map(([code, st, label]) => ({ text: st === now ? `• ${label} •` : label, callback_data: buttonData(`t${code}`, "-", id) }));
    return [b.slice(0, 2), b.slice(2, 4), b.slice(4, 6)];
  }
  return [];
}

/** A job in the tracker: short, with its status and the buttons to change it. */
export function trackerCard(row: JobRow, j: Jobs, note = ""): string {
  const who = single(j, row.person) ? `${byId(j, row.person!)!.icon} ${nameOf(j, row.person!)}` : forWhom(j, row.person);
  return [
    note,
    [`📋 <b>${esc(row.title)}</b>`, `🏢 ${esc(row.company)}${row.place ? ` · 📍 ${esc(row.place)}` : ""}`].join("\n"),
    [who, row.applied_at ? `applied ${day(row.applied_at)}` : "", row.replied_at && row.status !== "applied" && row.status !== "already" ? `updated ${day(row.replied_at)}` : ""]
      .filter(Boolean).join(" · "),
    `Status: <b>${STATUS[row.status] ?? row.status}</b>`,
    `🔗 <a href="${esc(row.url)}">Open the job</a>`,
  ].filter(Boolean).join("\n\n");
}

/** Where a scope's messages go: the shared jobs topic, or the person's own. */
const topic = async (cfg: Config, store: Store, tg: Telegram, scope: string | null = null) => inTopic(await topicOf(cfg, store, tg, topicKey(cfg.jobs, scope)));
/** As an answer to a message - only in the topic it's in (Telegram can't reply across topics). */
const replyTo = (msg: any, where: Record<string, unknown>): Record<string, unknown> =>
  msg.chat?.type === "private" || (msg.message_thread_id && where.message_thread_id && msg.message_thread_id !== where.message_thread_id) ? {} : { reply_to_message_id: msg.message_id };

async function post(env: JobsEnv, store: Store, tg: Telegram, cfg: Config): Promise<number> {
  const db = env.DB;
  const { results } = await db.prepare(
    "SELECT * FROM jobs WHERE status='ready' ORDER BY first_seen, rowid LIMIT ?").bind(POST_PER_TICK).all<JobRow>();
  let n = 0;
  for (const row of results ?? []) {
    const shown = { ...row, status: "posted" };
    try {
      const r = await tg.send(card(shown, cfg.jobs), { ...tg.keyboard(jobKeyboard(shown, cfg.jobs)), ...(await topic(cfg, store, tg, row.scope)) });
      await setJob(db, row.id, { status: "posted", posted_at: now(), msg_id: r?.result?.message_id ?? null });
      n++;
    } catch (e: any) {
      if (String(e?.message).includes(" 429")) break;
      const tries = row.attempts + 1;
      await setJob(db, row.id, tries >= MAX_ATTEMPTS
        ? { attempts: tries, status: "skipped", why: `could not post: ${String(e?.message ?? e).slice(0, 120)}` } : { attempts: tries });
      console.error(`job post failed for ${row.id}:`, e?.message ?? e);
    }
  }
  return n;
}

/**
 * kv jobs_repost=1: delete the cards nobody has pressed a button on yet and
 * post them again (in the current layout). jobs_repost=recheck: the same, but
 * they go through the rules and the AI again first (after a rule change).
 * Runs once, then clears the flag.
 */
async function repost(db: D1Database, store: Store, tg: Telegram, j: Jobs): Promise<number> {
  const mode = await store.kvGet("jobs_repost");
  if (mode !== "1" && mode !== "recheck" && mode !== "all") return 0;
  await store.kvSet("jobs_repost", "0");
  // all: every job message the bot knows of comes down (tracked ones stay
  // tracked, in /jobs); the open ones go out again in the current layout
  if (mode === "all") {
    const { results } = await db.prepare("SELECT id, status, msg_id FROM jobs WHERE msg_id IS NOT NULL").all<{ id: string; status: string; msg_id: number }>();
    let stuck = 0;
    for (const r of results ?? []) {
      try { await tg.deleteMessage(r.msg_id); } catch { stuck++; }
      await setJob(db, r.id, r.status === "posted" ? { status: "ready", msg_id: null } : { msg_id: null });
    }
    await store.kvSet("jobs_repost_stuck", String(stuck));
    return results?.length ?? 0;
  }
  const on = await activePeople(store, j);
  const { results } = await db.prepare("SELECT id, msg_id, title, kind, scope FROM jobs WHERE status='posted'")
    .all<{ id: string; msg_id: number | null; title: string; kind: string | null; scope: string | null }>();
  for (const r of results ?? []) {
    if (r.msg_id) try { await tg.deleteMessage(r.msg_id); } catch { /* already gone or too old */ }
    const v = viewOf(j, r.scope);
    const why = mode === "recheck" ? jobRejectReason(r.title, v, on.filter((x) => ids(v).includes(x)), r.kind ?? "") : null;
    await setJob(db, r.id, mode === "1" ? { status: "ready", msg_id: null }
      : why ? { status: "skipped", why, msg_id: null } : { status: "new", attempts: 0, msg_id: null });
  }
  return results?.length ?? 0;
}

/**
 * Without AI: a posted job nobody has acted on is looked up again 3 days
 * after it went out, then every 3 days, two per tick. Taken down at the
 * Jobbörse (404), Arbeitnow or workingstudentjobs.de (404 from its API; those
 * are looked up every day, since that site keeps old ads up): the card comes
 * down, and the job no longer counts as open. LinkedIn can't be reached from
 * here; those stay as they are (🚫 Closed on the card takes one down by hand).
 */
const RECHECK_AFTER = 3 * 86400, RECHECK_WSJ = 86400;
const recheckAfter = `(CASE WHEN id LIKE 'ws:%' THEN ${RECHECK_WSJ} ELSE ${RECHECK_AFTER} END)`;
async function recheck(env: JobsEnv, store: Store, tg: Telegram, cfg: Config): Promise<number> {
  const db = env.DB;
  const t = now();
  const { results } = await db.prepare(
    `SELECT * FROM jobs WHERE status IN ('posted','approved') AND (id LIKE 'ba:%' OR id LIKE 'an:%' OR id LIKE 'ws:%')
     AND posted_at < ? - ${recheckAfter} AND COALESCE(checked_at, 0) < ? - ${recheckAfter}
     ORDER BY COALESCE(checked_at, posted_at) LIMIT 2`).bind(t, t).all<JobRow>();
  let gone = 0;
  for (const row of results ?? []) {
    const [url, init]: [string, RequestInit] = row.id.startsWith("ba:")
      ? [`${BA}/pc/v4/jobdetails/${btoa(String.fromCharCode(...new TextEncoder().encode(sourceId(row).slice(3))))}`, { headers: BA_KEY }]
      : row.id.startsWith("ws:") ? [`${WSJ}/${sourceId(row).slice(3)}`, { headers: { "User-Agent": "neustart job bot" } }]
        : [row.url, { redirect: "manual" }];
    let status = 0;
    try { status = (await fetch(url, init)).status; } catch { /* try again later */ }
    if (status !== 404 && status !== 410) { if (status) await setJob(db, row.id, { checked_at: t }); continue; }
    const expired = { ...row, status: "expired" };
    await setJob(db, row.id, { status: "expired", why: "no longer listed", checked_at: t, msg_id: null });
    if (row.msg_id) try { await tg.deleteMessage(row.msg_id); }
    catch { try { await tg.editText(tg.chat, row.msg_id, card(expired, cfg.jobs), []); } catch { /* gone already */ } }
    gone++;
  }
  return gone;
}

async function remind(env: JobsEnv, store: Store, tg: Telegram, cfg: Config): Promise<number> {
  const db = env.DB;
  const { results } = await db.prepare(
    `SELECT * FROM jobs WHERE status IN ('applied','already') AND reminded=0 AND applied_at < ? LIMIT 3`)
    .bind(now() - FOLLOW_UP_DAYS * 86400).all<JobRow>();
  for (const row of results ?? []) {
    await tg.send(trackerCard(row, cfg.jobs, `⏰ <b>No answer after ${FOLLOW_UP_DAYS} days</b> - a short follow-up email often helps, or set the status below.`),
      { ...tg.keyboard(jobKeyboard(row, cfg.jobs)), ...(await topic(cfg, store, tg, row.scope)) });
    await setJob(db, row.id, { reminded: 1 });
  }
  return results?.length ?? 0;
}

// ---------------------------------------------------------------- buttons
/** jb:<action>:<who|->:<id> - pressed by anyone in the group. */
export async function jobButton(env: JobsEnv, store: Store, tg: Telegram, cq: any): Promise<void> {
  const db = env.DB;
  const cfg = await loadConfig(store);
  if (!cfg?.modules.jobs) { await tg.answerCallback(cq.id, cfg ? "Jobs are switched off" : NO_CONFIG); return; }
  const j = cfg.jobs;
  await ensureTable(db);
  const [, raw, who, ...rest] = String(cq.data).split(":");
  // buttons on cards from before the tracker still work
  const act = ({ interview: "tint", rejected: "trej", offer: "toff", approve: "later" } as Record<string, string>)[raw] ?? raw;
  const ref = rest.join(":");
  // jb:list:<waiting|tracker>:- - the board's buttons: the same as the commands
  // jb:nudge:<person>:<on|off|earlier|later|now> - the /nudge buttons
  if (act === "nudge") {
    const msg = await setNudge(db, store, tg, cfg, who, ref);
    await tg.answerCallback(cq.id, msg.replace(/<[^>]+>/g, ""));
    try { const [t, kb] = await nudgeCard(store, cfg, scopeOf(j, who)); await tg.editText(cq.message.chat.id, cq.message.message_id, t, kb); } catch { /* unchanged */ }
    return;
  }
  // jb:german:<person>:<level> - the /german buttons
  if (act === "german") {
    const msg = await setGerman(store, cfg, who, ref);
    await tg.answerCallback(cq.id, msg.replace(/<[^>]+>/g, ""));
    try { const [t, kb] = await germanCard(store, cfg, scopeOf(j, who)); await tg.editText(cq.message.chat.id, cq.message.message_id, t, kb); } catch { /* unchanged */ }
    return;
  }
  if (act === "csv") { await tg.answerCallback(cq.id, "Making the CSV…"); await sendTrackerCsv(db, store, tg, cfg, scopeOf(j, who)); return; }
  if (act === "list") {
    await tg.answerCallback(cq.id);
    if (who === "tracker") await sendTracker(db, store, tg, cfg, byId(j, ref) ? ref : null);
    else {
      // jb:list:waiting:<page>.<person|all> - a page of the list, in the same message; from the board: the presser's own
      const m = /^(\d+)(?:\.([\w-]+))?$/.exec(ref);
      const me = personOfUser(j, cq.from);
      const whose = m ? (m[2] && m[2] !== "all" && byId(j, m[2]) ? m[2] : null) : scopeOf(j, me) ? null : me;
      if (m && cq.message) await sendWaitingList(db, store, tg, cfg, Number(m[1]), { chat: cq.message.chat.id, msg: cq.message.message_id }, whose);
      else await sendWaitingList(db, store, tg, cfg, 0, undefined, whose);
    }
    return;
  }
  // "~…": the end of a long id (see buttonData)
  const row = ref.startsWith("~")
    ? await db.prepare("SELECT * FROM jobs WHERE substr(id, -?) = ?").bind(ref.length - 1, ref.slice(1)).first<JobRow>()
    : await db.prepare("SELECT * FROM jobs WHERE id=?").bind(ref).first<JobRow>();
  if (!row) { await tg.answerCallback(cq.id, "Unknown job"); return; }
  const id = row.id;

  // 🔖 a number on the waiting list: that ad's card, with its buttons
  if (act === "lshow") {
    if (row.status !== "approved") { await tg.answerCallback(cq.id, "Not on the waiting list any more"); return; }
    await tg.answerCallback(cq.id);
    const sent = await tg.send(card(row, j), { ...tg.keyboard(jobKeyboard(row, j)), ...(await topic(cfg, store, tg, row.scope)) });
    await setJob(db, id, { msg_id: sent?.result?.message_id ?? null });
    return;
  }

  // ✍️ a cover letter, and its buttons: shorter, more formal, more casual, the other language, a new one
  if (act === "letter" || /^w(short|long|formal|casual|de|en|redo|any|tell|edit|back|drop|sent)$/.test(act)) {
    await letterButton(env, store, tg, cfg, row, act, who, { answer: (t) => tg.answerCallback(cq.id, t), message: cq.message, from: cq.from?.id });
    return;
  }
  // 📄 a CV for this job, the questions about its gaps, and the two ways to write it
  if (act === "cv" || act === "cvh" || act === "cvx" || /^ck\d[nbu]$/.test(act)) {
    await cvButton(env, store, tg, cfg, row, act, who, { answer: (t) => tg.answerCallback(cq.id, t), message: cq.message, from: cq.from?.id });
    return;
  }

  const t = now();
  const chat = cq.message?.chat?.id, msg = cq.message?.message_id;
  const edit = async (text: string, kb: Button[][]) => { try { await tg.editText(chat, msg, text, kb); } catch { /* unchanged */ } };
  const undoBtn = [[{ text: "↩️ Undo", callback_data: buttonData("undo", "-", id) }]];
  const what = `ad for <b>${esc(row.title)}</b> at <b>${esc(row.company)}</b>`;

  // tracker statuses: the message changes in place
  const track = TRACK.find(([code]) => act === `t${code}`);
  if (track) {
    const st = track[1];
    await setJob(db, id, { status: st, replied_at: st === "applied" ? null : t });
    const updated = { ...row, status: st, replied_at: st === "applied" ? null : t } as JobRow;
    await tg.answerCallback(cq.id, STATUS[st]);
    await edit(trackerCard(updated, j), jobKeyboard(updated, j));
    return;
  }

  // ↩️ Undo: back to where it was, the full card again
  if (act === "undo") {
    const was: { status?: string; person?: string | null } = row.was ? JSON.parse(row.was) : {};
    if (!was.status) { await tg.answerCallback(cq.id, "Nothing to undo"); return; }
    const back = { status: was.status, person: was.person ?? row.person, was: null,
      ...(TRACKED.includes(row.status) && !TRACKED.includes(was.status) ? { applied_at: null } : {}),
      ...(row.status === "approved" && was.status !== "approved" ? { approved_at: null } : {}),
      ...(row.status === "skipped" || row.status === "expired" ? { why: null } : {}) };
    await setJob(db, id, back);
    const updated = { ...row, ...back } as JobRow;
    await tg.answerCallback(cq.id, "↩️ Undone");
    await edit(card(updated, j), jobKeyboard(updated, j));
    return;
  }

  // skip, applied, already applied, apply later: the card turns into one line with an Undo
  const moves: Record<string, [Record<string, unknown>, string]> = {
    skip: [{ status: "skipped", why: "skipped by you" }, `⏭ The ${what} skipped.`],
    applied: [{ status: "applied", applied_at: t, replied_at: null, person: who }, `✅ The ${what} moved to the tracker${byId(j, who) ? ` (applied by ${nameOf(j, who)})` : ""}.\n<i>/tracker - all of them</i>`],
    already: [{ status: "already", applied_at: t, replied_at: null, person: who }, `🔁 The ${what} moved to the tracker${byId(j, who) ? ` (${nameOf(j, who)} applied before)` : ""}.\n<i>/tracker - all of them</i>`],
    later: [{ status: "approved", approved_at: t, person: who }, `🔖 The ${what} moved to the waiting list${byId(j, who) ? ` (for ${nameOf(j, who)})` : ""}.\n<i>/waitinglist - all of them</i>`],
    closed: [{ status: "expired", why: "closed by the employer" }, `🚫 The ${what} marked as closed (no longer taking applications).`],
  };
  const m = moves[act];
  if (!m) { await tg.answerCallback(cq.id); return; }
  await setJob(db, id, { ...m[0], was: JSON.stringify({ status: row.status, person: row.person }) });
  await tg.answerCallback(cq.id, { skip: "⏭ Skipped", applied: "✅ Moved to the tracker", already: "🔁 Moved to the tracker", later: "🔖 Moved to the waiting list", closed: "🚫 Marked as closed" }[act]);
  await edit(m[1].replace("The ad for", "Ad for"), undoBtn);
}

const WAIT_PAGE = 10;
/** The person behind a Telegram account (their config's telegram: id or @username), or null. */
export function personOfUser(j: Jobs, from: { id?: number | string; username?: string } | undefined): string | null {
  if (!from) return null;
  const name = String(from.username ?? "").toLowerCase();
  return j.people.find((p) => p.telegram && (p.telegram === String(from.id) || (!!name && p.telegram.replace(/^@/, "").toLowerCase() === name)))?.id ?? null;
}

/**
 * The waiting list as one message: a numbered line per ad, a button per
 * number for its card, pages of ten. With who: only that person's ads (and a
 * button for everyone's); without: everyone's, each line saying whose.
 */
export function waitingListCard(all: JobRow[], j: Jobs, page = 0, who: string | null = null): [string, Button[][]] {
  const rows = who ? all.filter((r) => peopleOf(j, r.person).includes(who)) : all;
  const mine = (w: string) => all.filter((r) => peopleOf(j, r.person).includes(w)).length;
  const head = who ? `🔖 <b>${esc(nameOf(j, who))}'s waiting list</b>` : "🔖 <b>Waiting list</b>";
  const ref = (p: number, w: string | null = who) => `jb:list:waiting:${p}.${w ?? "all"}`;
  // whose list: everyone's from one person's, and each person's (who has ads) from everyone's
  const others: Button[] = who
    ? (all.length > rows.length ? [{ text: `👥 Everyone's (${all.length})`, callback_data: ref(0, null) }] : [])
    : j.people.filter((p) => mine(p.id) && mine(p.id) < all.length).map((p) => ({ text: `${p.icon} ${p.name} (${mine(p.id)})`, callback_data: ref(0, p.id) }));
  if (!rows.length) return [`${head}\n\nNothing on it. 🔖 Apply later on a job card puts it here.`, others.length ? [others] : []];
  const pages = Math.ceil(rows.length / WAIT_PAGE);
  page = Math.min(Math.max(0, page), pages - 1);
  const shown = rows.slice(page * WAIT_PAGE, (page + 1) * WAIT_PAGE);
  const lines = shown.map((r, i) => {
    const n = page * WAIT_PAGE + i + 1;
    const f: Partial<Facts> = r.facts ? JSON.parse(r.facts) : {};
    const whose = who ? "" : single(j, r.person) ? `${byId(j, r.person!)!.icon} ${esc(nameOf(j, r.person!))}` : `👥 ${esc(forWhom(j, r.person))}`;
    const bits = [whose, esc(r.company), r.place ? `📍 ${esc(r.place)}` : "", KIND[r.kind ?? ""] ?? "", f.german ? `🇩🇪 ${esc(f.german)}` : "",
      r.approved_at ? `saved ${day(r.approved_at)}` : ""].filter(Boolean);
    return `<b>${n}.</b> ${esc(r.title)}\n      ${bits.join(" · ")}`;
  });
  const text = `${head} · ${rows.length} ad${rows.length > 1 ? "s" : ""} to apply to` +
    (pages > 1 ? ` · page ${page + 1}/${pages}` : "") + `\n\n${lines.join("\n\n")}\n\n<i>Tap a number for that ad, with its buttons.</i>`;
  const nums = shown.map((r, i) => ({ text: String(page * WAIT_PAGE + i + 1), callback_data: buttonData("lshow", "-", r.id) }));
  const kb: Button[][] = [nums.slice(0, 5), nums.slice(5, 10)].filter((x) => x.length);
  if (pages > 1) kb.push([
    ...(page > 0 ? [{ text: "◀️ Back", callback_data: ref(page - 1) }] : []),
    ...(page < pages - 1 ? [{ text: "More ▶️", callback_data: ref(page + 1) }] : []),
  ]);
  if (others.length) kb.push(others);
  return [text, kb];
}

/** Rows of one scope: "" for those searched together. */
const SCOPE = "COALESCE(scope,'')=?";
/** /waitinglist: the ads on the waiting list, as one message (who: only theirs); each ad's card on tap. Turning a page edits that message. */
export async function sendWaitingList(db: D1Database, store: Store, tg: Telegram, cfg: Config, page = 0, edit?: { chat: number | string; msg: number }, who: string | null = null): Promise<void> {
  await ensureTable(db);
  const { results } = await db.prepare(`SELECT * FROM jobs WHERE status='approved' AND ${SCOPE} ORDER BY approved_at, rowid`).bind(scopeOf(cfg.jobs, who)).all<JobRow>();
  const [text, kb] = waitingListCard(results ?? [], cfg.jobs, page, who);
  if (edit) { try { await tg.editText(edit.chat, edit.msg, text, kb); } catch { /* unchanged */ } return; }
  await tg.send(text, { ...(kb.length ? tg.keyboard(kb) : {}), ...(await topic(cfg, store, tg, scopeOf(cfg.jobs, who))) });
}

// ---------------------------------------------------------------- the tracker as a spreadsheet
/** "remote", "hybrid" or "on-site", from the listing's remote flag, its place and text. */
export function workMode(row: Pick<JobRow, "remote" | "place" | "text" | "title">): string {
  const t = `${row.place ?? ""} ${row.title ?? ""} ${row.text ?? ""}`.toLowerCase();
  if (/hybrid|home ?office|homeoffice|mobiles? arbeit|teilweise remote|remote[- ]anteil|\d+ ?tage? (remote|home)/.test(t)) return "hybrid";
  if (row.remote || /\bremote\b|100 ?% remote|fully remote|vollständig remote/.test(t)) return "remote";
  return "on-site";
}
// ---------------------------------------------------------------- where
const fold = (s: string) => s.toLowerCase().replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue").replace(/ß/g, "ss");
/**
 * Too far: a job in another city that isn't fully remote. Their cities and
 * the ones close by are fine (hybrid too); elsewhere only a job the listing
 * or the ad calls fully remote. Checked in code - the matcher is told the
 * same, but doesn't always keep to it. Null when it fits.
 */
export function tooFar(r: Pick<JobRow, "place" | "remote" | "text"> & { title?: string; wide?: number | null }, f: Partial<Facts>, j: Jobs): string | null {
  // only jobs an all-of-Germany search found: a city search's suburbs (Schönefeld near Berlin) are fine
  if (!r.wide) return null;
  const place = (r.place ?? "").trim();
  const city = place.split(/[,·(|]/)[0].trim();
  if (!city || /^(germany|deutschland|remote|bundesweit|deutschlandweit)$/i.test(city)) return null;
  const ok = [...j.cities.map((c) => c.name), ...j.near].map(fold);
  if (ok.some((c) => fold(place).includes(c))) return null;
  const onsite = fold(f.onsite ?? "");
  // fully remote: the AI read it in the ad, or the listing says so (not just "home office possible")
  const remote = /fully remote|100 ?% remote|vollstaendig remote|komplett remote|ortsunabhaengig|^remote\b/.test(onsite)
    || (!onsite && (r.remote === 1 || /\bremote\b/i.test(place)) && /\bremote\b|ortsunabhängig|homeoffice|home office/i.test(`${place} ${r.text ?? ""}`) && !/hybrid/i.test(place));
  if (remote && !/hybrid|days?\/week|tage?\/woche|vor ort|on-site [0-9]|weekly/.test(onsite)) return null;
  return `on-site in ${city}`;
}

// ---------------------------------------------------------------- other languages
// a job that needs a language the person doesn't speak: "(Spanish Speaker)", "Working Student with Thai", "fluent French required"
export const LANGS: Record<string, RegExp> = {
  spanish: /spanish|spanisch/, french: /french|französisch|franzoesisch/, italian: /italian|italienisch/, dutch: /dutch|niederländisch|holländisch/,
  polish: /polish|polnisch/, czech: /czech|tschechisch/, slovak: /slovak|slowakisch/, hungarian: /hungarian|ungarisch/, romanian: /romanian|rumänisch/,
  bulgarian: /bulgarian|bulgarisch/, croatian: /croatian|kroatisch/, serbian: /serbian|serbisch/, greek: /greek|griechisch/, turkish: /turkish|türkisch/,
  arabic: /arabic|arabisch/, hebrew: /hebrew|hebräisch/, persian: /persian|farsi|persisch/, russian: /russian|russisch/, ukrainian: /ukrainian|ukrainisch/,
  portuguese: /portuguese|portugiesisch/, chinese: /chinese|mandarin|cantonese|chinesisch/, japanese: /japanese|japanisch/, korean: /korean|koreanisch/,
  thai: /\bthai\b/, vietnamese: /vietnamese|vietnamesisch/, hindi: /\bhindi\b/, swedish: /swedish|schwedisch/, danish: /danish|dänisch/,
  norwegian: /norwegian|norwegisch/, finnish: /finnish|finnisch/,
};
const LANG_NEED = /speaker|speaking|native|fluent|fluency|fließend|fliessend|verhandlungssicher|sehr gute|kenntnis|muttersprach|proficien|required|erforderlich|\bc1\b|\bc2\b|\bb2\b/i;
/** The languages a title or an ad asks for that someone who speaks `speaks` doesn't have. */
export function otherLanguages(title: string, text: string, speaks: string[]): string[] {
  const need = new Set<string>();
  const t = title.toLowerCase();
  for (const [lang, rx] of Object.entries(LANGS)) if (!speaks.includes(lang) && rx.test(t)) need.add(lang);
  const body = (text ?? "").replace(/&nbsp;/g, " ");
  const cuts = [...body.matchAll(CUT)].map((c) => c.index! + (c[0].startsWith(".") ? 1 : 0));
  for (const [lang, rx] of Object.entries(LANGS)) {
    if (speaks.includes(lang) || need.has(lang)) continue;
    for (const m of body.matchAll(new RegExp(rx.source, "gi"))) {
      const from = Math.max(0, ...cuts.filter((c) => c <= m.index!).map((c) => c + 1));
      const to = Math.min(body.length, ...cuts.filter((c) => c >= m.index! + m[0].length));
      const clause = body.slice(from, to);
      if (LANG_NEED.test(clause) && !OPTIONAL.test(clause) && !OR_ENGLISH.test(clause)) { need.add(lang); break; }
    }
  }
  return [...need];
}

// ---------------------------------------------------------------- German
const CHOICES: [string, string][] = [["none", "Not required"], ["b1", "B1"], ["b2", "B2"], ["c1", "C1"], ["any", "No limit"]];
/** /german: each person's limit, with buttons (scope: only the person searched on their own). */
export async function germanCard(store: Store, cfg: Config, scope = ""): Promise<[string, Button[][]]> {
  const j = cfg.jobs, limits = await germanLimits(store, j), active = (await activePeople(store, j)).filter((w) => scopeOf(j, w) === scope);
  const say = (r: number) => (r >= 6 ? "no limit" : r === 0 ? "only jobs that don't need German" : `up to ${LEVELS[r]}`);
  const text = [`🗣 <b>German</b>`, ...active.map((w) => `${byId(j, w)!.icon} ${nameOf(j, w)}: <b>${say(limits[w])}</b>`),
    `<i>Jobs asking for more aren't posted, and ones already posted or on the waiting list come down. A job that doesn't say goes through.</i>`].join("\n\n");
  const kb = active.map((w) => CHOICES.map(([v, label]) => {
    const r = v === "any" ? 6 : v === "none" ? 0 : LEVELS.indexOf(v.toUpperCase());
    return { text: `${r === limits[w] ? "• " : ""}${active.length > 1 ? `${byId(j, w)!.icon} ` : ""}${label}${r === limits[w] ? " •" : ""}`, callback_data: `jb:german:${w}:${v}` };
  }));
  return [text, kb];
}
/** /german diba b2 · /german diba none · /german diba any */
export async function setGerman(store: Store, cfg: Config, who: string, level: string): Promise<string> {
  const j = cfg.jobs, w = (who || "").toLowerCase(), v = (level || "").toLowerCase();
  if (!byId(j, w)) return `Try /german ${ids(j)[0]} b2 (or b1, c1, none, any)`;
  if (!/^(none|any|[abc][12])$/.test(v)) return `Try /german ${w} b2 (or b1, c1, none, any)`;
  await store.kvSet(`jobs_german:${w}`, v === "any" ? "c2" : v);
  return `🗣 ${nameOf(j, w)}: ${v === "any" ? "no German limit" : v === "none" ? "only jobs that don't need German" : `up to ${v.toUpperCase()}`}`;
}

/**
 * Jobs waiting to go out, posted or on the waiting list that ask for more
 * German than the people they're for can work in (a limit set later, or a
 * LinkedIn job whose page came in): skipped, and a posted card deleted.
 */
async function enforceGerman(db: D1Database, store: Store, tg: Telegram, cfg: Config): Promise<number> {
  const limits = await germanLimits(store, cfg.jobs);
  const { results } = await db.prepare("SELECT * FROM jobs WHERE status IN ('ready','posted','approved')").all<JobRow>();
  let n = 0;
  for (const r of results ?? []) {
    // far away: fine when everyone it's for takes jobs anywhere
    const v = viewOf(cfg.jobs, r.scope);
    const far = v.remote && !peopleOf(cfg.jobs, r.person).every((id) => byId(cfg.jobs, id)?.anywhere)
      ? tooFar(r, r.facts ? JSON.parse(r.facts) : {}, v) : null;
    if (far) {
      if (r.msg_id) try { await tg.deleteMessage(r.msg_id); } catch { /* gone, or older than 48 h */ }
      await setJob(db, r.id, { status: "skipped", why: far, msg_id: null });
      n++;
      continue;
    }
    const g = fitsGerman(r, cfg.jobs, limits);
    if (g.keep.length === peopleOf(cfg.jobs, r.person).length) continue;
    if (g.keep.length) { await setJob(db, r.id, { person: personOf(cfg.jobs, g.keep, r.person) }); continue; }
    if (r.msg_id) try { await tg.deleteMessage(r.msg_id); } catch { /* gone, or older than 48 h */ }
    await setJob(db, r.id, { status: "skipped", why: g.why, msg_id: null });
    n++;
  }
  return n;
}

/** CEFR as a number: none 0 · A1 1 · A2 2 · B1 3 · B2 4 · C1 5 · C2 6. */
export const LEVELS = ["none", "A1", "A2", "B1", "B2", "C1", "C2"];
const OPTIONAL = /von vorteil|wünschenswert|nice[- ]to[- ]have|\ba plus\b|ein plus|is a plus|\bplus\b|optional|advantage|vorteilhaft|bonus|not (required|needed|necessary)|nicht (erforderlich|notwendig|zwingend|nötig)|kein muss|no german|hilfreich|helpful|desirable/i;
const OR_ENGLISH = /\b(oder|or)\s+(englisch|english)|(englisch|english)\w*\s+(oder|or)\b/i;
// a mention of the language - not Germany, the German market, a Deutschlandticket or a German course on offer
const LANG = /deutschkenntnis\w*|deutsch-\s|\bdeutsch\b|deutsche sprache|\bgerman\b/gi;
// where a clause ends: a sentence end (not "min." or "mind."), a comma, a semicolon, a bullet, a dash, a line break
const CUT = /(?<!\b(?:min|mind|ca|bzw|inkl|z|b|d|h|u|a|etc|e\.g|i\.e))\.(?=\s)|[\n;•|·,]| - /gi;
const LANG_CUE = /\bplus\b|advantage|excellent|very good|command|mastery|vorteil|nice[- ]to[- ]have|optional|fluent|fluency|proficien|speak|spoken|written|language|skills|level|knowledge|native|\b[abc][12]\b|english|englisch|required|wort und schrift|kenntnis|niveau|sprache/i;
// "German" about Germany, not the language: German companies, the German market, German customers…
const GERMANY_NOUN = /^[\s-]+(compan|market|firm|employer|brand|start-?up|engineering|automotive|corporat|customer|client|cit(y|ies)|hospital|government|law|universit|subsidiar|headquarter|office|team|mittelstand)/i;
const NOT_LANG = /learning budget|lessons|course|kurs|unterricht|classes|we offer|bieten/i;
// C1 and C2 only when the ad says so: words alone ("sehr gut", "fließend",
// "very good", even "native") are B2 at most, so a job that doesn't name
// the level still reaches someone with B2
const wordRank = (s: string): number | null =>
  /\bc2\b/i.test(s) ? 6 : /\bc1\b/i.test(s) ? 5
    : /mutterspr|native|fließend|fliessend|verhandlungssicher|sehr gut|excellent|fluent|fluency|proficien|business|professional|very good|very strong|command|mastery|\bgut|good|well|solid|working knowledge/i.test(s) ? 4
      : /grundkenntnis|basic|some german|erste kenntnis|\ba2\b/i.test(s) ? 2 : null;

/**
 * The German an ad asks for, as a level number (0 = not required), or null
 * when it doesn't say. Read from the ad's own words, clause by clause: only
 * a mention of the language counts, "von Vorteil"/"a plus"/"oder Englisch"
 * mean not required, a CEFR level next to the word wins over words like
 * "fließend" (≈ C1) or "gute" (≈ B2). The AI's note is used when the ad's
 * text says nothing (a LinkedIn job has only its title until its page is read).
 */
export function germanRank(ai: string | undefined, text = ""): number | null {
  let best: number | null = null, optional = false;
  const t = text.replace(/&nbsp;|&#160;/g, " ");
  for (const m of t.matchAll(LANG)) {
    const at = m.index!, word = m[0];
    // the clause around it: between sentence ends, commas, bullets or line breaks
    const cuts = [...t.matchAll(CUT)].map((c) => c.index! + (c[0].startsWith(".") ? 1 : 0));
    const from = Math.max(0, ...cuts.filter((c) => c <= at).map((c) => c + 1));
    const to = Math.min(t.length, ...cuts.filter((c) => c >= at + word.length));
    const clause = t.slice(from, to).slice(0, 220);
    if (/^german$/i.test(word) && !LANG_CUE.test(clause.replace(word, ""))) continue;   // German companies, German hospitals…
    if (/^german$/i.test(word) && GERMANY_NOUN.test(t.slice(at + word.length, at + word.length + 25))) continue;   // "an excellent German company"
    if (NOT_LANG.test(clause)) continue;
    if (OPTIONAL.test(clause) || OR_ENGLISH.test(clause)) { optional = true; continue; }
    // a level written next to the word: "Deutsch auf C1/C2", "German (min. C2)", "C1-Deutschkenntnisse"
    const rel = at - from;
    const cefr = [...clause.matchAll(/\b([ABC][12])\b/gi)].map((c) => ({ lvl: LEVELS.indexOf(c[1].toUpperCase()), d: Math.abs(c.index! - rel) }))
      .filter((c) => c.d <= 40).sort((a, b) => a.d - b.d)[0];
    const r = cefr ? cefr.lvl : wordRank(clause) ?? 4;            // asked for without a level: about B2
    best = Math.max(best ?? 0, r);
  }
  if (best !== null) return best;
  if (optional) return 0;
  const g = (ai ?? "").trim();
  if (!g || /not (stated|mentioned)|unknown|unclear|n\/a/i.test(g)) return null;
  if (OPTIONAL.test(g) || /^(no|none|nein)\b/i.test(g) || /english only/i.test(g)) return 0;
  // the AI's note: C1/C2 from it count only when the ad itself names that level
  const c = /\b([ABC][12])\b/i.exec(g);
  const lvl = c ? LEVELS.indexOf(c[1].toUpperCase()) : wordRank(g) ?? 4;
  return lvl >= 5 && !/\bC[12]\b/i.test(t) ? 4 : lvl;
}
/** How the card and the spreadsheet show it. */
export const germanLabel = (r: number | null) =>
  r === null ? "not stated" : r === 0 ? "not required" : LEVELS[r];

/** [required?, level] for the spreadsheet. */
export function germanOf(german: string | undefined, text = ""): [string, string] {
  const r = germanRank(german, text);
  return r === null ? ["not stated", ""] : r === 0 ? ["no", ""] : ["yes", LEVELS[r]];
}

/** The most German each person can work in (/german), as a level number; 6 = no limit. */
export async function germanLimits(store: Store, j: Jobs): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const p of j.people) {
    const v = ((await store.kvGet(`jobs_german:${p.id}`)) ?? p.german_max ?? "").toUpperCase();
    out[p.id] = v === "NONE" ? 0 : LEVELS.includes(v) ? LEVELS.indexOf(v) : 6;
  }
  return out;
}
/** Who a job is still for once the German it asks for is weighed: the people whose limit it fits. */
function fitsGerman(r: Pick<JobRow, "person" | "facts" | "text"> & { title?: string }, j: Jobs, limits: Record<string, number>): { keep: string[]; need: number | null; why: string } {
  const f: Partial<Facts> = r.facts ? JSON.parse(r.facts) : {};
  const need = germanRank(f.german, r.text ?? "");
  const ps = peopleOf(j, r.person);
  // the German they can work in, and no language they don't speak
  const other: Record<string, string[]> = Object.fromEntries(ps.map((p) => [p, otherLanguages(r.title ?? "", r.text ?? "", byId(j, p)?.languages ?? ["german", "english"])]));
  const keep = ps.filter((p) => (need === null || need <= (limits[p] ?? 6)) && !other[p].length);
  const langs = [...new Set(ps.flatMap((p) => other[p]))];
  const why = keep.length ? "" : langs.length && ps.every((p) => other[p].length)
    ? `needs ${langs.map((l) => l[0].toUpperCase() + l.slice(1)).join(" or ")}` : `German ${germanLabel(need)}`;
  return { keep, need, why };
}
const personOf = (j: Jobs, keep: string[], was: string | null) =>
  keep.length === peopleOf(j, was).length ? was : keep.length === 1 ? keep[0] : keep.join(",");

/**
 * Every application in the tracker, one row each. "Career-centered": a role
 * in the person's own field that builds the career - Werkstudent, internship,
 * thesis or junior (the AI's kind) with an on-topic title; "general": a
 * part-time or other job on the side.
 */
/** A role in the person's own field that builds the career: Werkstudent, internship, thesis or junior, with an on-topic title. */
export function isCareer(r: Pick<JobRow, "person" | "title" | "facts" | "kind">, j: Jobs): boolean {
  const f: Partial<Facts> = r.facts ? JSON.parse(r.facts) : {};
  const ps = peopleOf(j, r.person).map((w) => byId(j, w)).filter(Boolean) as Person[];
  return ps.some((p) => topicRx(p).test(r.title.toLowerCase())) && ["werkstudent", "internship", "thesis", "junior"].includes(f.kind ?? r.kind ?? "");
}
export function trackerRows(rows: JobRow[], j: Jobs): string[][] {
  const field = (r: JobRow) => (isCareer(r, j) ? "career-centered" : "general");
  return rows.map((r) => {
    const f: Partial<Facts> = r.facts ? JSON.parse(r.facts) : {};
    const [need, lvl] = germanOf(f.german, r.text ?? "");
    const city = (r.place ?? "").split(/[,·(]/)[0].trim();
    return [r.title, r.company, city, workMode(r), (STATUS[r.status] ?? r.status).replace(/^\S+\s/, ""), field(r), need, lvl];
  });
}
const HEAD: { title: string; fill: string; width: number }[] = [
  { title: "Title", fill: "BFDBFE", width: 44 }, { title: "Company", fill: "C7D2FE", width: 26 },
  { title: "City", fill: "BBF7D0", width: 14 }, { title: "Remote / hybrid / on-site", fill: "A7F3D0", width: 22 },
  { title: "Status", fill: "FDE68A", width: 22 }, { title: "General or career-centered", fill: "FBCFE8", width: 24 },
  { title: "German required", fill: "FED7AA", width: 16 }, { title: "German level", fill: "FECACA", width: 16 },
];
/** Each status its own light colour, so the column reads at a glance. */
const STATUS_FILL: Record<string, string> = {
  "Waiting for an answer": "FEF9C3", "Interview set": "DBEAFE", "Offer received": "DCFCE7", "Offer accepted": "BBF7D0",
  "Offer declined": "F3F4F6", "Rejected": "FEE2E2",
};
export const trackerXlsx = (rows: JobRow[], j: Jobs) => xlsx({ name: "Tracker", head: HEAD, rows: trackerRows(rows, j),
  cellFill: (_r, c, v) => (c === 4 ? STATUS_FILL[v] : undefined) });
const csvCell = (v: string) => (/[",\n;]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
/** The same as plain CSV (no colours: a CSV can't hold them). */
export const trackerCsv = (rows: JobRow[], j: Jobs) =>
  "\ufeff" + [HEAD.map((h) => h.title), ...trackerRows(rows, j)].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
export async function sendTrackerCsv(db: D1Database, store: Store, tg: Telegram, cfg: Config, scope = ""): Promise<void> {
  await ensureTable(db);
  const { results } = await db.prepare(
    `SELECT * FROM jobs WHERE status IN (${TRACKED.map(() => "?").join(",")}) AND ${SCOPE} ORDER BY COALESCE(applied_at, posted_at)`).bind(...TRACKED, scope).all<JobRow>();
  const where = await topic(cfg, store, tg, scope);
  if (!results?.length) { await tg.send("📋 Nothing in the tracker yet - no CSV to make.", where); return; }
  await tg.sendFile(`tracker-${new Date(Date.now()).toISOString().slice(0, 10)}.xlsx`, trackerXlsx(results, cfg.jobs),
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    { ...where, caption: `📥 Tracker · ${results.length} application${results.length > 1 ? "s" : ""}` });
}

/** /tracker: the counts, then every application with its status and the buttons to change it (who: only theirs). */
export async function sendTracker(db: D1Database, store: Store, tg: Telegram, cfg: Config, who: string | null = null): Promise<void> {
  const scope = scopeOf(cfg.jobs, who);
  await ensureTable(db);
  const { results } = await db.prepare(
    `SELECT * FROM jobs WHERE status IN (${TRACKED.map(() => "?").join(",")}) AND ${SCOPE} ORDER BY COALESCE(replied_at, applied_at) DESC LIMIT 25`)
    .bind(...TRACKED, scope).all<JobRow>();
  const rows = (results ?? []).filter((r) => !who || peopleOf(cfg.jobs, r.person).includes(who));
  const where = await topic(cfg, store, tg, scope);
  if (!rows.length) { await tg.send("📋 <b>Tracker</b>\n\nNothing in it yet. ✅ Applied on a job card puts it here.", where); return; }
  const n = (st: string[]) => rows.filter((r) => st.includes(r.status)).length;
  await tg.send(`📋 <b>Tracker</b> · ${rows.length} application${rows.length > 1 ? "s" : ""}\n\n<pre>` + [
    ["⏳ Waiting", n(["applied", "already"])], ["🗓 Interview set", n(["interview"])], ["🎉 Offer received", n(["offer"])],
    ["🤝 Offer accepted", n(["accepted"])], ["🙅 Offer declined", n(["declined"])], ["❌ Rejected", n(["rejected"])],
  ].map(([l, c]) => rowOf(String(l), Number(c))).join("\n") + "</pre>",
    { ...where, ...tg.keyboard([[{ text: "📥 Download as Excel", callback_data: `jb:csv:${scope || "-"}:-` }]]) });
  for (const r of rows) await tg.send(trackerCard(r, cfg.jobs), { ...tg.keyboard(jobKeyboard(r, cfg.jobs)), ...where });
}

// ---------------------------------------------------------------- cover letters
const LETTER_ACTS: [string, string][][] = [[["wshort", "✂️ Shorter"], ["wlong", "📏 Longer"]], [["wformal", "🎩 More formal"], ["wcasual", "😊 More casual"]]];
/** Under a letter: sent it (into the tracker), change it, or never mind. */
const letterKeyboard = (_l: Letter, who: string, id: string): Button[][] => [
  [{ text: "✅ Fine, I sent it", callback_data: buttonData("wsent", who, id) }],
  [{ text: "✏️ Change the letter", callback_data: buttonData("wedit", who, id) }, { text: "🙅 Never mind", callback_data: buttonData("wdrop", who, id) }],
];
/** After ✏️ Change the letter: how. */
const letterEditKeyboard = (l: Letter, who: string, id: string): Button[][] => [
  ...LETTER_ACTS.map((row) => row.map(([a, label]) => ({ text: label, callback_data: buttonData(a, who, id) }))),
  [l.lang === "de" ? { text: "🇬🇧 English", callback_data: buttonData("wen", who, id) } : { text: "🇩🇪 Deutsch", callback_data: buttonData("wde", who, id) },
   { text: "🔄 New version", callback_data: buttonData("wredo", who, id) }],
  // in their own words: "say I did X", "drop Y", "add Z"
  [{ text: "✏️ Change something", callback_data: buttonData("wtell", who, id) }],
  [{ text: "⬅️ Back", callback_data: buttonData("wback", who, id) }],
];
const letterMessage = (l: Letter, p: Person, company: string) =>
  `✍️ <b>Cover letter for ${esc(p.name)}</b> · ${esc(company)}\n\n<b>Subject:</b> ${esc(l.subject)}\n\n<pre>${esc(letterText(l, p.full_name))}</pre>` +
  (l.why ? `\n\n💬 <b>Why us?</b> (for the application form)\n<pre>${esc(l.why)}</pre>` : "");

/** Under this many characters the ad is only its short version (a feed's title and skills): too little for a letter. */
export const THIN_AD = 800;
/** Where a letter was asked for: a button press, or a pasted ad (no button to answer). */
interface Press { answer: (text?: string) => Promise<unknown>; message?: { message_id: number; chat: { id: number | string } }; from?: number }

// ---------------------------------------------------------------- the city to say
/** The city a job's CV and letter say: a "local" one when the job is in one of its towns, else the person's own. */
export function placeFor(p: Pick<Person, "city" | "local">, row: Pick<JobRow, "place">): string {
  const where = fold(row.place ?? "");
  for (const l of p.local ?? [])
    if (l.towns.some((t) => new RegExp(`(^|[^\\p{L}])${fold(t).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\p{L}])`, "u").test(where))) return l.place;
  return p.city;
}
/** A person as their letters see them for a job in another of their cities: that city wherever their own one stood. */
export function asIn(p: Person, place: string): Person {
  if (!place || !p.city || place === p.city) return p;
  const own = new RegExp(`(?<![\\p{L}-])${p.city.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}-])`, "gu");
  const swap = (x: string) => x.replace(own, place);
  return { ...p, city: place, contact: p.contact.map(swap), availability: swap(p.availability), summary: swap(p.summary), cv: swap(p.cv) };
}

// ---------------------------------------------------------------- 📄 a CV for the job
/** A CV being made for a job: the gaps the ad showed, the CV's language, the ad, and the message with the questions. */
interface CvJob { gaps: string[]; lang: string; text: string; msg?: number | null }
const LEVEL: Record<Level, [string, string]> = { no: ["✗", "never used"], basic: ["◐", "basics"], used: ["✓", "used it"] };

function cvCard(row: JobRow, name: string, s: CvJob, known: KnownSkills, who: string): [string, Button[][]] {
  const lines = s.gaps.map((g) => {
    const k = known[skillKey(g)]?.level;
    return k ? `${LEVEL[k][0]} ${esc(g)} <i>(${LEVEL[k][1]})</i>` : `❔ ${esc(g)}`;
  });
  const open = s.gaps.map((g, i) => [g, i] as const).filter(([g]) => !known[skillKey(g)]);
  const text = [
    `📄 <b>CV for ${esc(row.title)}</b> at ${esc(row.company)}`,
    s.gaps.length ? `The ad asks for what ${esc(name)}'s CV doesn't show:\n${lines.join("\n")}` : "The CV already shows what the ad asks for.",
    open.length ? `<i>Tap what ${esc(name)} knows - asked once, remembered for every job after this.</i>` : "",
    `📄 <b>As is</b>: the real CV, in the ad's words and order${s.gaps.some((g) => ["basic", "used"].includes(known[skillKey(g)]?.level ?? "")) ? `, plus what ${esc(name)} knows from the list` : ""}` +
      (s.gaps.length ? `\n🚀 <b>With the ad's skills</b>: the same, plus every skill above in the skills list` : ""),
  ].filter(Boolean).join("\n\n");
  const kb: Button[][] = open.map(([g, i]) => [
    { text: `${g} · never`, callback_data: buttonData(`ck${i}n`, who, row.id) },
    { text: "basics", callback_data: buttonData(`ck${i}b`, who, row.id) },
    { text: "used it", callback_data: buttonData(`ck${i}u`, who, row.id) },
  ]);
  kb.push(s.gaps.length
    ? [{ text: "📄 As is", callback_data: buttonData("cvh", who, row.id) }, { text: "🚀 With the ad's skills", callback_data: buttonData("cvx", who, row.id) }]
    : [{ text: "📄 Make the CV", callback_data: buttonData("cvh", who, row.id) }]);
  return [text, kb];
}

async function cvButton(env: JobsEnv, store: Store, tg: Telegram, cfg: Config, row: JobRow, act: string, who: string, cq: Press): Promise<void> {
  const j = cfg.jobs;
  const w = byId(j, who) ? who : peopleOf(j, row.person)[0] ?? ids(j)[0];
  const name = nameOf(j, w);
  // the CV for this kind of job (cv/<id>.<kind>.json, e.g. full-time), else their base CV
  const kind = row.facts ? String(JSON.parse(row.facts).kind ?? "") : "";
  let base: CvBase | null = JSON.parse((kind && (await store.kvGet(`cv_content:${w}:${kind}`))) || (await store.kvGet(`cv_content:${w}`)) || "null");
  // a job near another of their cities: the CV's contact line says that city
  const person = byId(j, w);
  if (base?.contact && person) { const pl = placeFor(person, row); if (pl !== person.city) base = { ...base, contact: { ...base.contact, place: pl } }; }
  if (!base?.versions || !Object.keys(base.versions).length) {
    await cq.answer(`No base CV for ${name} yet: put cv/${w}.json in and run npm run cv`);
    return;
  }
  const key = `cvjob:${row.id}:${w}`;
  const known: KnownSkills = JSON.parse((await store.kvGet(`cv_skills:${w}`)) ?? "{}");
  let s: CvJob | null = JSON.parse((await store.kvGet(key)) ?? "null");
  const where = await topic(cfg, store, tg, row.scope);
  const chatId = cq.message?.chat?.id;
  const failed = async (e: any) => {
    if (/OpenAI/.test(String(e?.message))) await aiFailed(store, tg, e);
    await tg.send(`⚠️ Couldn't make the CV: ${esc(String(e?.message ?? e).slice(0, 200))}`, where);
  };

  // a gap answered: kept for every job after this one
  const m = /^ck(\d)([nbu])$/.exec(act);
  if (m) {
    const g = s?.gaps[Number(m[1])];
    if (!s || !g) { await cq.answer("An old message - tap 📄 CV on the job again"); return; }
    const level = ({ n: "no", b: "basic", u: "used" } as Record<string, Level>)[m[2]];
    known[skillKey(g)] = { name: g, level };
    await store.kvSet(`cv_skills:${w}`, JSON.stringify(known));
    await cq.answer(`${g}: ${LEVEL[level][1]} - remembered`);
    if (cq.message) try { const [t, kb] = cvCard(row, name, s, known, w); await tg.editText(chatId!, cq.message.message_id, t, kb); } catch { /* unchanged */ }
    return;
  }

  // 📄 CV: read the ad, find the gaps, ask about the new ones
  if (act === "cv") {
    await cq.answer("Reading the ad…");
    const f: Partial<Facts> = row.facts ? JSON.parse(row.facts) : {};
    const letter = JSON.parse((await store.kvGet(`letter:${row.id}:${w}`)) ?? "null");
    let text = [row.text ?? "", letter?.text ?? ""].sort((a, b) => b.length - a.length)[0];
    if (text.length < THIN_AD) { const more = await adText(row.url); if (more.length > text.length) text = more; }
    const [lang, v] = pickVersion(base, f.lang === "en" ? "en" : "de")!;
    try {
      const raw = await ai(env.OPENAI_API_KEY, env.FINDS_MODEL || "gpt-5.6-luna", GAP_SYSTEM, gapUser(cvText(base, v), `${row.title}\n${text}`), true);
      await aiWorked(store);
      s = { gaps: parseGaps(raw, cvText(base, v)), lang, text: `${row.title} - ${row.company}\n${text}`.slice(0, 6000) };
    } catch (e) { await failed(e); return; }
    const [t, kb] = cvCard(row, name, s, known, w);
    const sent = await tg.send(t, { ...where, ...tg.keyboard(kb), ...(cq.message ? { reply_to_message_id: cq.message.message_id } : {}) });
    s.msg = sent?.result?.message_id ?? null;
    await store.kvSet(key, JSON.stringify(s));
    return;
  }

  // 📄 As is / 🚀 With the ad's skills: write it, check it, send the PDF
  if (!s) { await cq.answer("Tap 📄 CV on the job first"); return; }
  const mode: Mode = act === "cvx" ? "skills" : "as-is";
  await cq.answer(mode === "skills" ? "🚀 Writing the CV with the ad's skills…" : "📄 Writing the CV…");
  const v = base.versions[s.lang] ?? pickVersion(base, s.lang)![1];
  const add = additions(s.gaps, known, mode, s.lang);
  let checked: Checked;
  try {
    const raw = await ai(env.OPENAI_API_KEY, env.OPENAI_MODEL, tailorSystem(s.lang), tailorUser(v, s.text, add), true);
    await aiWorked(store);
    checked = check(base, v, raw, add, s.gaps);
  } catch (e) { await failed(e); return; }
  const lang = s.lang;
  const tailored = fit(checked.v, (x) => cvPdf(base, x, lang, true).overflow > 0);
  const { pdf } = cvPdf(base, tailored, lang);
  const fresh = s.gaps.filter((g) => !["basic", "used"].includes(known[skillKey(g)]?.level ?? ""));
  const caption = [
    `${mode === "skills" ? "🚀" : "📄"} <b>${esc(name)}'s CV</b> for ${esc(row.title)} at ${esc(row.company)}${mode === "skills" ? ", with the ad's skills" : ", in the ad's words and order"}`,
    mode === "skills" && fresh.length ? `<b>Added to the skills:</b> ${esc(fresh.join(", "))}\n<i>Learn these before an interview.</i>` : "",
    add.length && mode === "as-is" ? `Added from what ${esc(name)} knows: ${esc(add.join(", "))}` : "",
    checked.kept.length ? `<i>Kept the base CV's wording for: ${checked.kept.join(", ")} (the rewrite changed a number or named a skill from the gaps).</i>` : "",
  ].filter(Boolean).join("\n\n");
  const file = `${lang === "de" ? "Lebenslauf" : "CV"}_${(base.file_name || base.name).replace(/\s+/g, "_")}_${row.company.replace(/[^\p{L}\p{N}]+/gu, "_").replace(/^_|_$/g, "").slice(0, 40)}.pdf`;
  await tg.sendFile(file, pdf, "application/pdf", { ...where, caption: caption.slice(0, 1024), parse_mode: "HTML", ...(s.msg ? { reply_to_message_id: s.msg } : {}) });
}

// an internship abroad: full-time, on-site there, as an Erasmus+ traineeship from their university (not Werkstudent hours)
const abroadAvailability = (university: string): string =>
  "available full-time and on-site for the internship's whole duration (from the start date the ad gives, else from a date that suits them), " +
  `as an Erasmus+ traineeship through their university${university ? `, ${university},` : ""} which supports interns abroad with a monthly grant. Say that once, briefly. ` +
  "Don't mention Werkstudent hours or a 20-hour limit";
const FULL_TIME_AVAILABILITY = "available immediately and long-term, full-time (say exactly that, e.g. \"ab sofort und langfristig in Vollzeit\"). " +
  "This is a full-time application: never mention studies, a master's, a degree in progress, being a student or student working hours anywhere in the letter";

/** What's kept of a person's letter for a job: the letter, its message and PDF, the ad it was written from, and what they asked for. */
interface SavedLetter { l: Letter; pdf?: number | null; msg?: number | null; text?: string; notes?: string[] }

async function letterButton(env: JobsEnv, store: Store, tg: Telegram, cfg: Config, row: JobRow, act: string, who: string, cq: Press, note = ""): Promise<void> {
  const j = cfg.jobs;
  const w = byId(j, who) ? who : peopleOf(j, row.person)[0] ?? ids(j)[0];
  // a job near another of their cities: the letter says that city, its letterhead and its place and date too
  const p0 = (await people(store, j))[w];
  const pl = asIn(p0, placeFor(p0, row));
  // a full-time job: the letter offers full-time work for the long run, and isn't a student's letter -
  // no studies, no degree in progress, no student hours (the degree is on the CV, at the bottom)
  // and what they want every full-time letter to say (their full_time_note), once, near the end
  const p = row.abroad ? { ...pl, availability: abroadAvailability(j.erasmus.university) }
    : row.facts && JSON.parse(row.facts).kind === "full-time"
    ? { ...pl, availability: FULL_TIME_AVAILABILITY + (pl.full_time_note ? `. Also say this once, in the letter's language, in the last paragraph: ${pl.full_time_note}` : "") }
    : pl;
  const key = `letter:${row.id}:${w}`;
  const saved: SavedLetter | null = JSON.parse((await store.kvGet(key)) ?? "null");
  const cheap = env.FINDS_MODEL || "gpt-5.6-luna";
  const call = (model: string, sys: string, user: string, json: boolean) => ai(env.OPENAI_API_KEY, model, sys, user, json);
  const where = await topic(cfg, store, tg, row.scope);
  const f: Partial<Facts> = row.facts ? JSON.parse(row.facts) : {};
  // ✍️ Cover letter, or ✍️ Write anyway after "only the short version": a new letter, its own message
  const fresh = act === "letter" || act === "wany";
  // what they asked for in their own words: the old letter and PDF come down, the new ones go out
  const resend = act === "wnote";
  if (!fresh && !saved) { await cq.answer("Tap ✍️ Cover letter on the job first"); return; }
  const notes = [...(saved?.notes ?? []), ...(resend && note ? [note.slice(0, 1000)] : [])].slice(-10);
  const chatId = cq.message?.chat?.id;
  // ✏️ Change the letter / ⬅️ Back: the same message, the other buttons
  if (act === "wedit" || act === "wback") {
    await cq.answer();
    if (cq.message) try { await tg.editText(chatId!, cq.message.message_id, letterMessage(saved!.l, p, row.company),
      act === "wedit" ? letterEditKeyboard(saved!.l, w, row.id) : letterKeyboard(saved!.l, w, row.id)); } catch { /* unchanged */ }
    return;
  }
  // 🙅 Never mind: the letter and its PDF come down; the job stays as it is
  if (act === "wdrop") {
    await cq.answer("🙅 Letter removed");
    for (const m of new Set([saved?.msg, saved?.pdf, cq.message?.message_id].filter(Boolean) as number[])) try { await tg.deleteMessage(m); } catch { /* gone */ }
    await store.kvSet(key, "null");
    return;
  }
  // ✅ Fine, I sent it: into the tracker as applied by them - the job's card turns into its one line with Undo
  if (act === "wsent") {
    const t = now();
    await setJob(env.DB, row.id, { status: "applied", applied_at: t, replied_at: null, person: w, was: JSON.stringify({ status: row.status, person: row.person }), msg_id: null });
    await cq.answer("✅ Moved to the tracker");
    if (row.msg_id) try {
      await tg.editText(chatId ?? tg.chat, row.msg_id, `✅ Ad for <b>${esc(row.title)}</b> at <b>${esc(row.company)}</b> moved to the tracker (applied by ${esc(p.name)}).\n<i>/tracker - all of them</i>`,
        [[{ text: "↩️ Undo", callback_data: buttonData("undo", "-", row.id) }]]);
    } catch { /* too old, or gone */ }
    if (cq.message) try { await tg.editText(chatId!, cq.message.message_id, `${letterMessage(saved!.l, p, row.company)}\n\n✅ <b>Sent</b> · it's in the /tracker`, []); } catch { /* unchanged */ }
    return;
  }
  // ✏️ Change something: ask what, as a reply
  if (act === "wtell") {
    await cq.answer();
    const asked = await tg.send(
      `✏️ <b>What should change?</b> Reply to this message in your own words, for example:\n` +
      `• mention that I built a churn model during my bachelor\n• leave out the Snappfood part\n• say I can start on 1 December\n\n` +
      `I'll rewrite the letter and send it again with a new PDF. Only a reply to this message from whoever tapped ✏️ counts.` +
      (notes.length ? `\n\n<i>Already taken into account:</i>\n${notes.map((n) => `• ${esc(n)}`).join("\n")}` : ""),
      { ...where, ...(cq.message ? { reply_to_message_id: cq.message.message_id } : {}) });
    const at = asked?.result?.message_id;
    if (at) await store.kvSet(`jobs_letterask:${at}`, JSON.stringify({ id: row.id, who: w, by: cq.from ?? null }));
    return;
  }
  // the longest text we have: a pasted ad comes after any earlier letter
  let l: Letter, text = [row.text ?? "", saved?.text ?? ""].sort((a, b) => b.length - a.length)[0];
  await cq.answer(act === "letter" && text.length < THIN_AD ? "Reading the ad…" : fresh || act === "wredo" ? "Writing the cover letter…" : "Reworking it…");
  const known = `${p.cv}\n${p.summary}\n${p.skills.join(", ")}\n${notes.join("\n")}`;
  if (fresh || act === "wredo") {
    // the ad's full text from the employer's own page when what we have is thin
    if (text.length < THIN_AD) { const more = await adText(row.url); if (more.length > text.length) text = more; }
    // still only the short version (and not an ad someone pasted): ask for the ad rather than write a generic letter
    if (act === "letter" && text.length < THIN_AD && !(await store.kvGet(`jobs_pasted:${row.id}`))) {
      const asked = await tg.send(
        `🔎 <b>I only have the short version of this ad</b> (${esc(row.title)} at ${esc(row.company)}, from ${esc(row.source)}): ` +
        `the title and a few keywords, so the letter would come out generic.\n\n` +
        `<b>Reply to this message with the ad's text</b> (copy it from the job page) and I'll write the letter from it.`,
        { ...where, ...tg.keyboard([[{ text: "✍️ Write anyway", callback_data: buttonData("wany", w, row.id) }]]),
          ...(cq.message ? { reply_to_message_id: cq.message.message_id } : {}) });
      const at = asked?.result?.message_id;
      if (at) await store.kvSet(`jobs_adask:${at}`, JSON.stringify({ id: row.id, who: w }));
      return;
    }
  }
  try {
    if (fresh || act === "wredo") {
      const style = await styleOf(store, w);
      l = parseLetter(await call(env.OPENAI_MODEL, letterSystem(p),
        letterUser({ title: row.title, company: row.company, place: row.place, ref: row.id.startsWith("ba:") ? sourceId(row).slice(3) : "", text }, style, notes), true));
      // a check that costs nothing; only a problem found costs a (cheap) fix
      const issues = letterIssues(l, known, text, f.skills ?? []);
      if (issues.length) l = await adjustLetter(call, cheap, l, `Fix these problems: ${issues.join("; ")}.`, p.cv, notes, p.availability);
    } else if (resend) {
      l = await adjustLetter(call, cheap, saved!.l, `Change the letter as the applicant asks: "${note.slice(0, 1000)}". Keep everything else as it is.`, p.cv, notes, p.availability);
    } else {
      const how = act.slice(1);
      l = await adjustLetter(call, cheap, saved!.l, how, p.cv, notes, p.availability);
      if (["short", "long", "formal", "casual"].includes(how)) await store.kvSet(`letter_style:${w}`, JSON.stringify(learn(await styleOf(store, w), how)));
    }
    await aiWorked(store);
  } catch (e: any) {
    await aiFailed(store, tg, e);
    await tg.send("Couldn't write it right now - try the button again in a bit.", where);
    return;
  }
  const body = letterMessage(l, p, row.company), kb = letterKeyboard(l, w, row.id);
  let msgId = cq.message?.message_id;
  if (resend) {
    // the old letter and its PDF come down; the new ones go out under what they asked
    for (const m of [saved?.msg, saved?.pdf]) if (m) try { await tg.deleteMessage(m); } catch { /* gone, or older than 48 h */ }
  }
  if (fresh || resend) {
    const r = await tg.send(body, { ...where, ...tg.keyboard(kb), ...(msgId ? { reply_to_message_id: msgId } : {}) });
    msgId = r?.result?.message_id;
  } else {
    if (cq.message) try { await tg.editText(cq.message.chat.id, cq.message.message_id, body, kb); } catch { /* unchanged */ }
    if (saved?.pdf) try { await tg.deleteMessage(saved.pdf); } catch { /* gone */ }
  }
  const pdf = letterPdf({ name: p.full_name, contact: p.contact, place_date: placeDate(p.city || j.cities[0]?.name || ""), subject: l.subject,
    salutation: l.salutation, body: l.body, closing: l.closing });
  const file = `Anschreiben_${row.company.replace(/[^\p{L}\d]+/gu, "_").replace(/^_|_$/g, "").slice(0, 40) || "Bewerbung"}.pdf`;
  const sentPdf = await tg.sendFile(file, pdf, "application/pdf", { ...where, ...(msgId ? { reply_to_message_id: msgId } : {}), caption: `📄 ${l.lang === "de" ? "Anschreiben" : "Cover letter"} as PDF` });
  if (fresh) {
    const cv = await store.kvGet(`jobs_cv:${w}`);
    if (cv) await tg.sendDocument(cv, { ...where, ...(msgId ? { reply_to_message_id: msgId } : {}), caption: `📎 ${nameOf(j, w)}'s CV` });
  }
  const kept: SavedLetter = { l, pdf: sentPdf?.result?.message_id ?? null, msg: msgId ?? null, text: text.slice(0, 6000), notes };
  await store.kvSet(key, JSON.stringify(kept));
}

/** A pasted ad under this many characters is a remark, not an ad. */
const PASTE_MIN = 300;
/**
 * A reply to a job card, or to "I only have the short version", with the
 * ad's text: saved as the job's description, checked against the German
 * limit and the languages right away, then the letter is written from it.
 * False when the reply isn't about a job (the caller ignores it then).
 */
// ---------------------------------------------------------------- a long paste, in parts
// Telegram splits a text longer than 4096 characters into several messages:
// the first is the reply, the rest come right after as plain messages. The
// parts are collected and handled once, a few seconds after the last one.
export const PASTE = { waitMs: 6000, windowS: 30, cut: 3500 };   // cut: shorter than this, the message wasn't split
interface PasteBuffer { first: any; parts: { id: number; text: string }[]; at: number; token: string }
const pasteKey = (msg: any) => `jobs_paste:${msg?.chat?.id}:${msg?.from?.id}`;
/** Is this reply one the bot is waiting for: an ad it asked for, a ✏️ change, or an ad pasted under a job card? */
async function wantsReply(env: JobsEnv, store: Store, to: number): Promise<boolean> {
  if (JSON.parse((await store.kvGet(`jobs_letterask:${to}`)) ?? "null")) return true;
  if (JSON.parse((await store.kvGet(`jobs_adask:${to}`)) ?? "null")) return true;
  if (JSON.parse((await store.kvGet(`jobs_linkask:${to}`)) ?? "null")) return true;
  await ensureTable(env.DB);
  return !!(await env.DB.prepare("SELECT 1 FROM jobs WHERE msg_id=?").bind(to).first());
}
/**
 * One part of what someone sends: the reply itself (more: false), or a plain
 * message right after it from the same person (more: true). Handled once,
 * PASTE.waitMs after the last part, with all parts joined in order. Without
 * a way to wait (waitUntil), the reply is handled at once.
 */
export async function pastePart(env: JobsEnv, store: Store, tg: Telegram, msg: any, wait: ((p: Promise<unknown>) => void) | undefined, more: boolean): Promise<boolean> {
  const text = String(msg?.text ?? "");
  if (!text) return false;
  const key = pasteKey(msg);
  let buf: PasteBuffer | null = JSON.parse((await store.kvGet(key)) ?? "null");
  if (more) {
    // only right after a reply the bot was waiting for, from the same person
    if (!buf || Date.now() / 1000 - buf.at > PASTE.windowS) return false;
  } else {
    const to = msg?.reply_to_message?.message_id;
    if (!to || !(await wantsReply(env, store, to))) return false;
    // only a message near Telegram's 4096 limit can have more parts coming
    if (!wait || text.length < PASTE.cut) return adReply(env, store, tg, msg);
    buf = { first: { message_id: msg.message_id, chat: msg.chat, from: msg.from, reply_to_message: { message_id: to } }, parts: [], at: 0, token: "" };
  }
  const token = crypto.randomUUID();
  buf!.parts.push({ id: msg.message_id, text });
  buf!.at = Date.now() / 1000;
  buf!.token = token;
  await store.kvSet(key, JSON.stringify(buf));
  wait!((async () => {
    await new Promise((r) => setTimeout(r, PASTE.waitMs));
    const now: PasteBuffer | null = JSON.parse((await store.kvGet(key)) ?? "null");
    if (!now || now.token !== token) return;                 // a later part came in: that one finishes it
    await store.kvSet(key, "null");
    const all = now.parts.sort((a, b) => a.id - b.id).map((p) => p.text).join("\n");
    await adReply(env, store, tg, { ...now.first, text: all });
  })().catch((e) => console.error("paste failed:", e?.message ?? e)));
  return true;
}

// ---------------------------------------------------------------- a job from its link
// A job's link posted in the jobs topic (or sent privately, or /addjob <link>):
// the bot reads the ad from the page and posts it as a card, matched like any
// other job - the search skipped, someone found it themselves. A name with the
// link ("arman https://…") says whose it is. Pages the Worker can't read
// (LinkedIn): it asks for the ad's text as a reply.
const LINK_SYSTEM = `You read the text of a web page that should be a job ad. Answer as JSON:
{"is_job": true|false, "title": "…", "company": "…", "place": "…", "remote": true|false}
title and company exactly as the ad writes them; place: the city, or "Remote"; remote: true only if the job is fully remote.`;
const ADD_JOB = /^\/addjob(@\S+)?(\s|$)/i;

/** "https://…", "arman https://…", "/addjob https://… diba": the link and who it's for; null for a message that only mentions a link. */
export function parseJobLink(text: string, j: Jobs, command = false): { url: string; who: string | null } | null {
  const m = /https?:\/\/[^\s<>]+/i.exec(text);
  if (!m) return null;
  const url = m[0].replace(/[).,;!?]+$/, "");
  const rest = text.replace(m[0], " ").replace(ADD_JOB, " ").split(/\s+/).map((w) => w.replace(/[:,.!]+$/, "").toLowerCase()).filter(Boolean);
  let who: string | null = null;
  for (const w0 of rest) {
    if (/^(for|für|fuer|to|an)$/.test(w0)) continue;            // "for arman https://…"
    const w = w0.replace(/['’]s$/, "");                          // "arman's"
    const p = j.people.find((x) => x.id.toLowerCase() === w || x.name.toLowerCase() === w);
    if (p && !who) who = p.id;
    else if (!command) return null;                 // other words: talk about a link, not a job to add
  }
  return { url, who };
}

/** A job's id from its link: a LinkedIn job's own (the same the LinkedIn search uses), else one from the address. */
export async function linkId(url: string): Promise<string> {
  const li = /linkedin\.com\/.*?(?:jobs\/view\/(?:[^/?#]*?-)?|currentJobId=)(\d{6,})/i.exec(url);
  if (li) return `li:${li[1]}`;
  const u = new URL(url);
  const key = `${u.host.replace(/^www\./, "")}${u.pathname}`.replace(/\/(apply|bewerben)\/?$/i, "").replace(/\/+$/, "").toLowerCase();
  const h = new Uint8Array(await crypto.subtle.digest("SHA-1", new TextEncoder().encode(key)));
  return `ln:${[...h.slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** A message with a job's link: handled (true), or not one (false). The work happens after the answer to Telegram when it can. */
export async function jobLink(env: JobsEnv, store: Store, tg: Telegram, msg: any, wait?: (p: Promise<unknown>) => void): Promise<boolean> {
  const cfg = await loadConfig(store);
  if (!cfg?.modules.jobs) return false;
  const text = String(msg?.text ?? "").trim();
  const command = ADD_JOB.test(text);
  // nothing else is looked up (or created, like the jobs topic) for a message without a link
  if (!command && !/https?:\/\//i.test(text)) return false;
  const link = parseJobLink(text, cfg.jobs, command);
  if (!link && !command) return false;
  // whose, when the message doesn't say: in someone's own topic theirs (or the sender's, if they're searched on their own)
  const mine = await scopeOfMessage(cfg, store, msg);
  if (link && !link.who && mine) link.who = mine;
  const where = await topic(cfg, store, tg, scopeOf(cfg.jobs, link?.who) || mine);
  if (!link) {
    if (command) await tg.send("Send it as <code>/addjob https://…</code> (a name after it says whose it is), or just post the job's link in the jobs topic.",
      { ...where, ...replyTo(msg, where) });
    return command;
  }
  // in the group only in a jobs topic (the shared one, or someone's own); privately always
  if (!command && msg.chat?.type !== "private") {
    const thread = Number(msg.message_thread_id) || 0;
    const own = cfg.jobs.people.filter((p) => p.area && p.own_topic).map((p) => `jobs:${p.id}` as TopicKey);
    // the shared topic is looked at even if nobody is searched together: links there still name someone
    const topics = [await topicOf(cfg, store, tg, "jobs"), ...(await Promise.all(own.map((k) => knownTopic(cfg, store, k))))].filter(Boolean);
    if (topics.length && !topics.includes(thread)) return false;
  }
  const work = addJobFromLink(env, store, tg, cfg, link, msg).catch(async (e: any) => {
    console.error("job from a link failed:", e?.message ?? e);
    if (/OpenAI/.test(String(e?.message))) await aiFailed(store, tg, e);
    try { await tg.send(`⚠️ Couldn't add that job: ${esc(String(e?.message ?? e).slice(0, 200))}`, where); } catch { /* nothing more to do */ }
  });
  if (wait) wait(work); else await work;
  return true;
}

async function addJobFromLink(env: JobsEnv, store: Store, tg: Telegram, cfg: Config, link: { url: string; who: string | null }, msg: any): Promise<void> {
  const db = env.DB, j = cfg.jobs;
  await ensureTable(db);
  // nobody is searched together: it's for someone with an area of their own
  link.who ??= together(j).length ? null : ids(j)[0];
  const scope = scopeOf(j, link.who);
  const where = await topic(cfg, store, tg, scope), reply = replyTo(msg, where);
  const id = inScope(scope, await linkId(link.url));
  // already here, and still current: its card again, nothing new
  const old = await db.prepare(`SELECT * FROM jobs WHERE (id=? OR url=?) AND ${SCOPE}`).bind(id, link.url, scope).first<JobRow>();
  // sent again with a name it isn't for yet, and nobody applied: added again for that one
  const forSomeoneElse = !!old && !!link.who && !peopleOf(j, old.person).includes(link.who) && !TRACKED.includes(old.status);
  if (old && !forSomeoneElse && !["new", "ready", "skipped", "expired"].includes(old.status)) {
    const sent = await tg.send(`📌 <i>Already in the bot (${esc(STATUS[old.status] ?? old.status)}):</i>\n\n${TRACKED.includes(old.status) ? trackerCard(old, j) : card(old, j)}`,
      { ...tg.keyboard(jobKeyboard(old, j)), ...where, ...reply });
    if (["posted", "approved"].includes(old.status)) await setJob(db, old.id, { msg_id: sent?.result?.message_id ?? null });
    return;
  }
  const page = await adPage(link.url);
  if (!page) {
    const host = new URL(link.url).host.replace(/^www\./, "");
    const asked = await tg.send(
      `🔗 <b>I can't read that page myself</b> (${esc(host)}${/linkedin/i.test(host) ? " doesn't let bots in" : " needs a browser"}).\n\n` +
      `<b>Reply to this message with the ad's text</b> (copy it from the page) and I'll add it as a job` +
      `${link.who ? ` for ${esc(nameOf(j, link.who))}` : ""}.`, { ...where, ...reply });
    const at = asked?.result?.message_id;
    if (at) await store.kvSet(`jobs_linkask:${at}`, JSON.stringify({ ...link, id }));
    return;
  }
  await addJobFromAd(env, store, tg, cfg, { ...link, id, page }, msg);
}

/** The ad as a job: its title and company (from the page, else the AI), matched, posted as a card - even where a rule would leave it out, with a note why. */
async function addJobFromAd(env: JobsEnv, store: Store, tg: Telegram, cfg: Config,
  ad: { url: string; who: string | null; id: string; page: AdPage }, msg: any): Promise<void> {
  const db = env.DB, scope = scopeOf(cfg.jobs, ad.who), j = viewOf(cfg.jobs, scope);
  const where = await topic(cfg, store, tg, scope), reply = replyTo(msg, where);
  let { title, company, place, remote } = ad.page;
  let text = ad.page.text;
  if (!title || !company) {
    const d = JSON.parse(await ai(env.OPENAI_API_KEY, env.FINDS_MODEL || "gpt-5.6-luna", LINK_SYSTEM, text.slice(0, 15000), true) || "{}");
    if (d.is_job === false) { await tg.send("🤷 That doesn't look like a job ad - nothing added.", { ...where, ...reply }); return; }
    title ||= String(d.title ?? "").trim().slice(0, 300);
    company ||= String(d.company ?? "").trim().slice(0, 200);
    place ||= String(d.place ?? "").trim().slice(0, 200);
    remote ??= d.remote === true;
  }
  if (!title) { await tg.send("🤷 Couldn't find the job's title in it - nothing added.", { ...where, ...reply }); return; }
  // a whole page: the ad starts where its title does (what comes before is menus and cookie notices)
  const at = text.indexOf(title);
  text = (at > 0 ? text.slice(at) : text).slice(0, 6000);
  const t = now();
  const host = new URL(ad.url).host.replace(/^www\./, "");
  const row: JobRow = {
    id: ad.id, dkey: inScope(scope, dedupeKey(company ?? "", title)), scope: scope || null, source: /linkedin/i.test(host) ? "LinkedIn" : host, title, company: company ?? "", place: place ?? "",
    url: ad.url, remote: remote ? 1 : 0, kind: "", text, status: "posted", why: null, person: null, facts: null, attempts: 0,
    first_seen: t, posted_at: t, applied_at: null, replied_at: null, reminded: 0, msg_id: null,
  };
  const p = await people(store, j);
  // whose: the one named, else whom the matcher picks (paused people too: someone sent it on purpose)
  const f = await match(env, j, p, row, text, ad.who ? [ad.who] : ids(j));
  await aiWorked(store);
  const notes: string[] = [];
  let person = ad.who ?? (f.for !== "none" ? f.for : null);
  if (!person) {
    person = (await activePeople(store, cfg.jobs)).find((x) => ids(j).includes(x)) ?? ids(j)[0];
    notes.push(`🤔 <i>The matcher doesn't see a fit${f.reason ? ` (${esc(f.reason)})` : ""} - posted for ${esc(nameOf(j, person))} anyway, since you sent it.</i>`);
  }
  const g = fitsGerman({ person, facts: JSON.stringify(f), text, title }, j, await germanLimits(store, j));
  if (g.why && g.keep.length < peopleOf(j, person).length)
    notes.push(`⚠️ <i>Asks for ${esc(g.why.replace(/^needs /, ""))} - more than the /german setting lets through; posted anyway, since you sent it.</i>`);
  const shown: JobRow = { ...row, person, kind: f.kind, facts: JSON.stringify(f) };
  await db.prepare(`INSERT OR REPLACE INTO jobs (id,dkey,source,title,company,place,url,remote,kind,text,status,why,person,facts,first_seen,posted_at,attempts,reminded,scope)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind(shown.id, shown.dkey, shown.source, shown.title, shown.company, shown.place, shown.url, shown.remote, shown.kind, text,
      "posted", null, person, shown.facts, t, t, 0, 0, scope || null).run();
  await store.kvSet(`jobs_pasted:${shown.id}`, "1");          // the full ad: no asking for it before a letter
  const sent = await tg.send(`${notes.length ? `${notes.join("\n")}\n\n` : ""}${card(shown, j)}`, { ...tg.keyboard(jobKeyboard(shown, j)), ...where, ...reply });
  await setJob(db, shown.id, { msg_id: sent?.result?.message_id ?? null });
}

export async function adReply(env: JobsEnv, store: Store, tg: Telegram, msg: any): Promise<boolean> {
  const to = msg?.reply_to_message?.message_id, text = String(msg?.text ?? "").trim();
  if (!to) return false;
  const cfg = await loadConfig(store);
  if (!cfg?.modules.jobs) return false;
  const db = env.DB, j = cfg.jobs;
  await ensureTable(db);
  // the ad's text for a link the bot couldn't read: it becomes the job
  const linkAsk: { url: string; who: string | null; id: string } | null = JSON.parse((await store.kvGet(`jobs_linkask:${to}`)) ?? "null");
  if (linkAsk) {
    if (text.length < PASTE_MIN) {
      await tg.send(`That's only ${text.length} characters. Paste the whole ad text (tasks, requirements, contact) as one reply.`,
        { ...(await topic(cfg, store, tg, scopeOf(j, linkAsk.who))), reply_to_message_id: msg.message_id });
      return true;
    }
    await store.kvSet(`jobs_linkask:${to}`, "null");
    await addJobFromAd(env, store, tg, cfg, { ...linkAsk, page: { text: text.slice(0, 6000) } }, msg);
    return true;
  }
  // a reply to ✏️'s question, from whoever tapped ✏️: what to change in the letter
  // (anyone else's reply, or a reply to the letter itself, is just a comment)
  const change: { id: string; who: string; by?: number | null } | null = JSON.parse((await store.kvGet(`jobs_letterask:${to}`)) ?? "null");
  if (change) {
    if (!change.by || String(msg.from?.id) !== String(change.by)) return false;
    const r = await db.prepare("SELECT * FROM jobs WHERE id=?").bind(change.id).first<JobRow>();
    if (!r) return false;
    if (text.length < 3) return true;
    await tg.send("✏️ Rewriting the letter with that…", { ...(await topic(cfg, store, tg, r.scope)), reply_to_message_id: msg.message_id });
    await letterButton(env, store, tg, cfg, r, "wnote", change.who, { answer: async () => undefined, message: { message_id: msg.message_id, chat: msg.chat } }, text);
    try { await tg.deleteMessage(to); } catch { /* gone */ }
    await store.kvSet(`jobs_letterask:${to}`, "null");       // answered: one change per ✏️
    return true;
  }
  const ask: { id: string; who: string } | null = JSON.parse((await store.kvGet(`jobs_adask:${to}`)) ?? "null");
  const row = ask ? await db.prepare("SELECT * FROM jobs WHERE id=?").bind(ask.id).first<JobRow>()
    : await db.prepare("SELECT * FROM jobs WHERE msg_id=?").bind(to).first<JobRow>();
  if (!row) return false;
  const where = { ...(await topic(cfg, store, tg, row.scope)), reply_to_message_id: msg.message_id };
  if (text.length < PASTE_MIN) {
    // a short remark under a card is just chatter; under the request it's a paste that went wrong
    if (ask) await tg.send(`That's only ${text.length} characters. Paste the whole ad text (tasks, requirements, contact) as one reply.`, where);
    return !!ask;
  }
  const withText = { ...row, text: text.slice(0, 6000) };
  await setJob(db, row.id, { text: withText.text });
  await store.kvSet(`jobs_pasted:${row.id}`, "1");          // the full ad, however short: no more asking for it
  // the full ad may ask for more German, or another language: then it comes down, like at any tick
  if (["ready", "posted", "approved"].includes(row.status)) {
    const g = fitsGerman(withText, j, await germanLimits(store, j));
    if (!g.keep.length) {
      if (row.msg_id) try { await tg.deleteMessage(row.msg_id); } catch { /* gone, or older than 48 h */ }
      await setJob(db, row.id, { status: "skipped", why: g.why, msg_id: null });
      await tg.send(`🚫 The full ad for <b>${esc(row.title)}</b> asks for ${esc(g.why.replace(/^needs /, ""))}, more than ${esc(peopleOf(j, row.person).map((w) => nameOf(j, w)).join(" or "))} can work in, so I took the card down.`, where);
      return true;
    }
  }
  await tg.send(`📥 Got the ad (${text.length} characters). Writing the letter from it…`, where);
  await letterButton(env, store, tg, cfg, withText, "wany", ask?.who ?? peopleOf(j, row.person)[0] ?? ids(j)[0],
    { answer: async () => undefined, message: { message_id: msg.message_id, chat: msg.chat } });
  return true;
}

// ---------------------------------------------------------------- /jobs, /skills
const DONE = TRACKED;
/** "Berlin, Cottbus, remote" */
const where = (j: Jobs) => [...j.cities.map((c) => c.name), ...(j.remote ? ["remote"] : [])].join(", ");

/**
 * /jobs: per person, where everything stands, as a table; then buttons for
 * the waiting list and the tracker (the same as /waitinglist and /tracker).
 */
export async function jobsBoard(db: D1Database, store: Store, who: string | null = null): Promise<[string, Button[][]]> {
  const cfg = await loadConfig(store);
  if (!cfg) return [NO_CONFIG, []];
  if (!cfg.modules.jobs) return ["💼 Jobs are switched off in the config.", []];
  // nobody named and nobody searched together: the first of those with their own
  const scope = scopeOf(cfg.jobs, who ?? (together(cfg.jobs).length ? null : ids(cfg.jobs)[0])), j = viewOf(cfg.jobs, scope);
  await ensureTable(db);
  const { results } = await db.prepare(
    `SELECT person, status, COUNT(*) n FROM jobs WHERE status IN ('posted','approved',${TRACKED.map((x) => `'${x}'`).join(",")}) AND ${SCOPE}
     GROUP BY person, status`).bind(scope).all<{ person: string; status: string; n: number }>();
  const by: Record<string, Record<string, number>> = {};
  const total: Record<string, number> = {};
  for (const r of results ?? []) {
    total[r.status] = (total[r.status] ?? 0) + r.n;
    for (const p of peopleOf(j, r.person)) (by[p] ??= {})[r.status] = (by[p][r.status] ?? 0) + r.n;
  }
  const table = (s: Record<string, number>) => {
    const c = (...k: string[]) => k.reduce((a, x) => a + (s[x] ?? 0), 0);
    const rows: [string, number][] = [
      ["🆕 New", c("posted")], ["🔖 Waiting list", c("approved")], ["📋 Tracker", c(...TRACKED)],
      ["   ⏳ Waiting", c("applied", "already")], ["   🗓 Interview set", c("interview")], ["   🎉 Offer received", c("offer")],
      ["   🤝 Accepted", c("accepted")], ["   🙅 Declined", c("declined")], ["   ❌ Rejected", c("rejected")],
    ];
    return `<pre>${rows.map(([l, n]) => rowOf(l, n, 22)).join("\n")}</pre>`;
  };
  const on = (await activePeople(store, cfg.jobs)).filter((w) => ids(j).includes(w)), active = on.length ? on : ids(j);
  // those searched on their own have a board of their own
  const others = scope ? [] : cfg.jobs.people.filter((p) => p.area && p.active);
  const text = [`💼 <b>Jobs</b>\n<i>${esc(where(j))}</i>`,
    ...active.map((w) => `${byId(j, w)!.icon} <b>${nameOf(j, w)}</b>\n${table(by[w] ?? {})}`),
    others.length ? others.map((p) => `${p.icon} ${esc(p.name)} has a search of their own: /jobs ${p.id}`).join("\n") : "",
    `<i>/waitinglist · /tracker · /cv · /skills ${active[0]}</i>`].filter(Boolean).join("\n\n");
  return [text, [[
    { text: `🔖 Waiting list (${total.approved ?? 0})`, callback_data: `jb:list:waiting:${scope ? `0.${scope}` : "-"}` },
    { text: `📋 Tracker (${TRACKED.reduce((a, x) => a + (total[x] ?? 0), 0)})`, callback_data: `jb:list:tracker:${scope || "-"}` },
  ]]];
}

/** /skills diba · /skills diba + Power BI · /skills arman - Vue */
export async function skillsCommand(store: Store, args: string[], mine = ""): Promise<string> {
  const cfg = await loadConfig(store);
  if (!cfg) return NO_CONFIG;
  if (!cfg.modules.jobs) return "💼 Jobs are switched off in the config.";
  const j = cfg.jobs;
  // in someone's own topic: /skills, /skills + Excel
  if (mine && (!args[0] || args[0] === "+" || args[0] === "-")) args = [mine, ...args];
  const w = (args[0] ?? "").toLowerCase();
  const [a, b = a] = ids(j);
  if (!ids(j).includes(w)) return `Try /skills ${a}, /skills ${a} + Power BI, /skills ${b} - Vue`;
  const p = await people(store, j);
  let list = p[w].skills;
  const op = args[1], skill = args.slice(2).join(" ").trim();
  if ((op === "+" || op === "-") && skill) {
    list = op === "+" ? [...list.filter((s) => s.toLowerCase() !== skill.toLowerCase()), skill]
      : list.filter((s) => s.toLowerCase() !== skill.toLowerCase());
    await store.kvSet(`jobs_skills:${w}`, JSON.stringify(list));
  }
  return `${p[w].icon} <b>${p[w].name}'s skills</b> (what jobs are matched against):\n${esc(list.join(", "))}`;
}

/**
 * /cv - send the saved CVs. To save one: send the PDF in the chat and answer
 * it with /cv diba (or send it with /cv diba as the caption).
 */
export async function cvCommand(store: Store, tg: Telegram, msg: any, args: string[], where: Record<string, unknown>, mine = ""): Promise<void> {
  const chat = String(msg.chat.id);
  const cfg = await loadConfig(store);
  if (!cfg?.modules.jobs) { await tg.send(cfg ? "💼 Jobs are switched off in the config." : NO_CONFIG, where, chat); return; }
  const j = cfg.jobs;
  const w = (args[0] ?? mine).toLowerCase();
  const doc = msg.document ?? msg.reply_to_message?.document;
  if (doc) {
    if (!ids(j).includes(w)) { await tg.send(`Whose CV is it? Answer the PDF with ${ids(j).map((x) => `/cv ${x}`).join(" or ")}.`, where, chat); return; }
    await store.kvSet(`jobs_cv:${w}`, doc.file_id);
    await tg.send(`📎 Saved as ${nameOf(j, w)}'s CV - /cv sends it, and it comes with every cover letter.`, where, chat);
    return;
  }
  const whom = ids(j).includes(w) ? [w] : (await activePeople(store, j)).filter((x) => !scopeOf(j, x) || !together(j).length);
  let sent = 0;
  for (const p of whom) {
    const id = await store.kvGet(`jobs_cv:${p}`);
    if (id) { await tg.sendDocument(id, { ...where, caption: `📎 ${nameOf(j, p)}'s CV` }, chat); sent++; }
  }
  if (!sent) await tg.send(`No CV saved yet. Send the PDF here, then answer it with /cv ${whom[0]}.`, where, chat);
}

// ---------------------------------------------------------------- weekly report
async function weekly(env: JobsEnv, store: Store, tg: Telegram, cfg: Config): Promise<boolean> {
  const d = new Date();
  if (d.getUTCDay() !== 1 || d.getUTCHours() < 7) return false;          // Mondays from 07:00 UTC
  const week = d.toISOString().slice(0, 10);
  if ((await store.kvGet("jobs_weekly")) === week) return false;
  await store.kvSet("jobs_weekly", week);
  for (const x of await scopesOf(store, cfg.jobs)) {
    const text = await weeklyReport(env.DB, store, x.id);
    if (text) await tg.send(text, await topic(cfg, store, tg, x.id));
  }
  return true;
}

export async function weeklyReport(db: D1Database, store: Store, scope = ""): Promise<string> {
  const cfg = await loadConfig(store);
  if (!cfg) return NO_CONFIG;
  if (!cfg.modules.jobs) return "💼 Jobs are switched off in the config.";
  const j = viewOf(cfg.jobs, scope);
  await ensureTable(db);
  const p = await people(store, j);
  const weekAgo = now() - 7 * 86400;
  const { results } = await db.prepare(
    `SELECT * FROM jobs WHERE person IS NOT NULL AND status NOT IN ('new','ready','skipped') AND ${SCOPE}`).bind(scope).all<JobRow>();
  const rows = results ?? [];
  const parts: string[] = ["📊 <b>Jobs - weekly report</b>"];
  for (const w of (await activePeople(store, cfg.jobs)).filter((x) => ids(j).includes(x))) {
    const mine = rows.filter((r) => peopleOf(j, r.person).includes(w));
    const fx = (r: JobRow): Partial<Facts> => (r.facts ? JSON.parse(r.facts) : {});
    const newThisWeek = mine.filter((r) => (r.posted_at ?? 0) > weekAgo);
    const applied = mine.filter((r) => DONE.includes(r.status) && r.person === w);
    const answered = (rs: JobRow[]) => rs.filter((r) => ["interview", "rejected", "offer"].includes(r.status)).length;
    const positive = (rs: JobRow[]) => rs.filter((r) => ["interview", "offer"].includes(r.status)).length;
    const lines: string[] = [];
    const city = (c: string) => newThisWeek.filter((r) => (c === "remote" ? r.remote : r.place.toLowerCase().includes(c))).length;
    const per = [...j.cities.map((c) => `${c.name} ${city(c.name.toLowerCase())}`), ...(j.remote ? [`remote ${city("remote")}`] : [])];
    lines.push(`New matches this week: ${newThisWeek.length} (${per.join(", ")})`);
    if (applied.length) {
      lines.push(`Applied so far: ${applied.length} · answers ${answered(applied)} · interviews or offers ${positive(applied)}`);
      // which kind of job gets answers
      const groups = new Map<string, JobRow[]>();
      for (const r of applied) {
        const k = `${fx(r).kind ?? "other"}, ${fx(r).lang === "en" ? "English" : "German"} ad, via ${r.source}`;
        groups.set(k, [...(groups.get(k) ?? []), r]);
      }
      for (const [k, rs] of [...groups].sort((a, b) => b[1].length - a[1].length).slice(0, 4))
        lines.push(`  ${k}: ${positive(rs)} interviews from ${rs.length}`);
    }
    // what's due
    const followUps = applied.filter((r) => ["applied", "already"].includes(r.status) && (r.applied_at ?? now()) < now() - FOLLOW_UP_DAYS * 86400);
    if (followUps.length) lines.push(`Follow up: ${followUps.map((r) => esc(r.company)).slice(0, 5).join(", ")}`);
    const open = mine.filter((r) => r.status === "posted" && fx(r).deadline);
    if (open.length) lines.push(`Open with a deadline: ${open.slice(0, 4).map((r) => `${esc(r.company)} (${esc(fx(r).deadline ?? "")})`).join(", ")}`);
    // companies hiring for this profile again and again
    const counts = new Map<string, number>();
    for (const r of mine.filter((r) => (r.posted_at ?? 0) > now() - 30 * 86400)) counts.set(r.company, (counts.get(r.company) ?? 0) + 1);
    const repeat = [...counts].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]).slice(0, 3);
    if (repeat.length) lines.push(`Hiring repeatedly: ${repeat.map(([c, n]) => `${esc(c)} (${n})`).join(", ")} - worth an unsolicited application`);
    // the one skill most asked for that isn't on the list
    const have = new Set(p[w].skills.map((s) => s.toLowerCase()));
    const asked = new Map<string, number>();
    for (const r of newThisWeek) for (const s of fx(r).skills ?? []) if (!have.has(s.toLowerCase())) asked.set(s, (asked.get(s) ?? 0) + 1);
    const top = [...asked].sort((a, b) => b[1] - a[1])[0];
    if (top && top[1] >= 2) lines.push(`Worth learning: <b>${esc(top[0])}</b> - asked in ${top[1]} of ${newThisWeek.length} new matches, not on the skills list`);
    parts.push(`\n${p[w].icon} <b>${p[w].name}</b>\n${lines.join("\n")}`);
  }
  return parts.join("\n");
}

/** One line for /status. */
export async function jobsLine(store: Store, db: D1Database): Promise<string> {
  if ((await store.kvGet("jobs_on")) === "0") return "Jobs:            ⏸ paused";
  await ensureTable(db);
  const r = await db.prepare("SELECT MAX(first_seen) t, SUM(status='posted') open, SUM(status='approved') saved FROM jobs").first<{ t: number | null; open: number | null; saved: number | null }>();
  return `Jobs:            ✅ ${r?.open ?? 0} new, ${r?.saved ?? 0} on the waiting list` + (r?.t ? `, last new one ${fmtLeft(Math.max(0, now() - r.t))} ago` : "");
}
