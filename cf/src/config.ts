// The whole setup in one place: where you're moving, what the bot looks for
// and for whom. It's written in neustart.yaml (see neustart.example.yaml),
// stored in D1 as kv "config" by `npm run config`, and read here.
//
// normalize() fills in the defaults and checks it. A module whose part of the
// config doesn't add up is switched off with a reason, so a typo in the jobs
// section can't stop the room search.

import type { Profile } from "./settings.ts";
import type { Store } from "./store.ts";

export type ModuleKey = "rooms" | "finds" | "jobs" | "casual_jobs" | "events" | "flats";
export const MODULES: ModuleKey[] = ["rooms", "finds", "jobs", "casual_jobs", "events", "flats"];
// off unless the config asks for them (flats: on once there's a flats: section)
const OPTIONAL_MODULES: ModuleKey[] = ["events", "flats"];
export type ItemKey = "bike" | "bed" | "kommode" | "carpet" | "washer" | "chair" | "free";
export const ITEM_KEYS: ItemKey[] = ["bike", "bed", "kommode", "carpet", "washer", "chair", "free"];
export type FixedTopic = "rooms" | ItemKey | "jobs" | "casual_jobs" | "culture_events" | "career_events" | "sport_events";
/**
 * Where each kind of post goes: one forum topic per module and per find, one
 * per flat search, and one for each person whose jobs are searched on their own.
 */
export type TopicKey = FixedTopic | `jobs:${string}` | `flats:${string}`;
export const TOPIC_KEYS: FixedTopic[] = ["rooms", ...ITEM_KEYS, "jobs", "casual_jobs", "culture_events", "career_events", "sport_events"];

/** Where someone's jobs are searched, and under which rules. */
export interface Area {
  cities: City[];
  near: string[];
  remote: boolean;
  student_permit: boolean;
  situation: string;
  workingstudentjobs: boolean;
}

export interface Person {
  id: string;             // what commands and buttons use: /skills diba
  name: string;           // on cards: "For Diba"
  full_name: string;      // signs the cover letters
  icon: string;
  field: string;          // "not data work"
  wants: string;          // for the AI: which roles fit
  searches: string[];     // Jobbörse keyword searches
  title_words: string[];  // a title has to contain one of these (regex fragments)
  summary: string;        // for the AI: who they are
  skills: string[];
  cv: string;
  availability: string;   // the cover letter's availability sentence
  active: boolean;
  german_max: string;     // the most German they can work in: A2…C2, "none" (only jobs without German); "" = no limit. /german changes it
  contact: string[];      // the cover letter's letterhead: address, email, phone (each a line; private)
  languages: string[];    // what they speak; a job needing another language is left out (German and English always count)
  city: string;           // the letter's place and date line
  /** Other cities to say for jobs in or near them: a job in one of the towns gets that city on its CV and letter. */
  local: { place: string; towns: string[] }[];
  /** Their Telegram account: the numeric user id or @username, so what they ask for shows their own (/waitinglist). */
  telegram: string;
  /** Full-time jobs too, even with student_permit (someone not bound to the student rules). */
  full_time: boolean;
  /** Anywhere in Germany: any city, on-site too - not only their cities and remote jobs. */
  anywhere: boolean;
  /** For full-time jobs: something every such cover letter says once, near the end (e.g. how their work permit works). */
  full_time_note: string;
  /** Which full-time jobs they take, if not all they want (e.g. "frontend / mobile only, no data roles"). */
  full_time_wants: string;
  /** Internships abroad (an Erasmus+ traineeship): which ones they want; "" = none. */
  erasmus: string;
  /** Senior and lead roles too (left out by default). */
  senior: boolean;
  /**
   * Searched on their own: their own cities, remote or not, permit… (any of
   * cities, near, remote, student_permit, situation, topic set on the person).
   * null = together with the others, in the jobs section's cities.
   */
  area: Area | null;
  /** With an area: their cards go to a topic of their own (else the shared jobs topic). */
  own_topic: boolean;
}

/** What a flat search leaves out unless it's allowed. */
export type FlatKind = "shared" | "temporary" | "swap" | "wbs" | "senior" | "students";
export const FLAT_KINDS: FlatKind[] = ["shared", "temporary", "swap", "wbs", "senior", "students"];
export type FlatSource = "kleinanzeigen" | "wg_gesucht" | "ohne_makler";
/** One flat search: whose, where, how much, how big. */
export interface FlatHunt {
  id: string;             // what commands use: /flats sam rent 900
  name: string;           // whose search it is
  icon: string;
  city: string;
  ka: { slug: string; id: string } | null;
  /** The sites' own search pages, pasted from the browser ("" = not searched). */
  wg_gesucht: string;
  ohne_makler: string;
  radius_km: number;      // around the city (WG-Gesucht: the city itself)
  max_rent: number;       // a month, warm (all in)
  min_size: number;       // m²
  min_rooms: number;
  spacious: number;       // from this many m² the card says so
  typical_m2: number;     // the usual cold rent per m² there; 0 = learned from the ads seen
  allow: FlatKind[];
  skip: string[];         // title words that leave an ad out
  about: string;          // who's moving in, for the message to the landlord ("" = no message button)
  full_name: string;      // signs it
  telegram: string;
  active: boolean;
}

export interface City { name: string; radius_km: number }
/** Minijobs and part-time jobs from the Jobbörse, Nebenjobs from Kleinanzeigen */
export type CasualSource = "minijobs" | "part_time" | "kleinanzeigen";
const CASUAL_SOURCES: CasualSource[] = ["minijobs", "part_time", "kleinanzeigen"];

export interface Config {
  city: string;
  /** Kleinanzeigen's name and id for the city: /s-cottbus/l7743 */
  ka: { slug: string; id: string } | null;
  modules: Record<ModuleKey, boolean>;
  /** Why a module is off when the config wanted it on. */
  problems: string[];
  /** Fixed topic ids; the rest are created on first use ("auto"), or none at all. */
  topics: Partial<Record<TopicKey, number>>;
  topics_mode: "auto" | "none";
  rooms: Profile;
  finds: {
    radius_km: number;
    for_whom: string;
    // radius_km: 0 = the finds radius
    items: Record<ItemKey, { on: boolean; max_price: number; min_rating: number; width_cm: number; room_m2: number; radius_km: number }>;
  };
  jobs: {
    student_permit: boolean;
    situation: string;
    cities: City[];
    near: string[];         // cities where a hybrid job is fine too (on-site now and then): Dresden, Leipzig…
    remote: boolean;
    arbeitnow: boolean;
    workingstudentjobs: boolean;   // workingstudentjobs.de: Werkstudent jobs and internships, with the German the employer asks for
    xing: boolean;                 // XING's job search: each person's searches, one a tick (traditional German employers post there)
    /** Internships abroad (Erasmus+): where and what to search, for whoever has erasmus set. */
    erasmus: { countries: string[]; searches: string[]; university: string };
    people: Person[];     // everyone, also those searched on their own (area)
    // daily nudges to apply to one career-centered job (nudge.ts), one per person who has one; /nudge changes them
    nudges: { person: string; mention: string; at: string }[];
  };
  casual_jobs: { radius_km: number; only_city: boolean; sources: CasualSource[]; worth_it: boolean; ages: number[] };   // ages: who's looking (an ad for other ages is left out)
  flats: FlatHunt[];
  events: {
    culture: boolean; career: boolean;   // the topics; sport only when asked for
    sport: boolean;
    max_price: number;                   // cultural and sport events over this are left out
    culture_days: number; career_days: number; sport_days: number;   // how far ahead they're posted
    football: { team: string; league: string; tickets: string };   // a club's home games (OpenLigaDB names)
    sources: string[];                   // readers in events.ts
    meetup_groups: string[];             // meetup.com group names
  };
}

// a washing machine and a desk chair are off unless asked for
const ITEM_DEFAULTS: Record<ItemKey, { max_price: number; min_rating: number; on: boolean }> = {
  bike: { max_price: 30, min_rating: 0, on: true }, bed: { max_price: 100, min_rating: 0, on: true }, kommode: { max_price: 35, min_rating: 0, on: true },
  carpet: { max_price: 30, min_rating: 0, on: true }, washer: { max_price: 50, min_rating: 0, on: false },
  chair: { max_price: 30, min_rating: 0, on: false }, free: { max_price: 0, min_rating: 6, on: true },
};
/**
 * Where an Erasmus+ traineeship from a German university can be: the
 * programme countries other than Germany (EU, Iceland, Liechtenstein,
 * Norway, North Macedonia, Serbia, Türkiye), the likeliest for English-
 * speaking data and software internships first. Named as LinkedIn names them.
 */
export const ERASMUS_COUNTRIES = ["Netherlands", "Ireland", "Spain", "Portugal", "Poland", "Austria", "Sweden", "Denmark",
  "Finland", "Belgium", "France", "Italy", "Czechia", "Estonia", "Lithuania", "Latvia", "Luxembourg", "Norway", "Greece",
  "Hungary", "Romania", "Bulgaria", "Croatia", "Slovenia", "Slovakia", "Malta", "Cyprus", "Iceland", "Liechtenstein",
  "Serbia", "North Macedonia", "Türkiye"];
/**
 * LinkedIn searches for internships abroad, one per query, as typed (no quotes):
 * LinkedIn's internship filter alone lets regular jobs through, so the word
 * "intern" is in each.
 */
export const ERASMUS_SEARCHES = ["data intern", "software intern"];
/** erasmus: true - the matcher then also reads what they want in general, for their field. */
export const ERASMUS_DEFAULT = "paid internships in their field";

/** Any of these on a person: their jobs are searched on their own. */
const AREA_KEYS = ["cities", "near", "remote", "student_permit", "situation", "topic"];

const ICONS = ["🧑‍💻", "👩‍💻", "👨‍💻", "🧑‍🔬", "🧑‍🎓"];
// words in a search that say nothing about the work itself
const GENERIC = new Set(["werkstudent", "werkstudentin", "working", "student", "junior", "praktikum", "praktikant",
  "intern", "internship", "trainee", "m/w/d", "mwd", "und", "and", "für", "for", "in", "im"]);

const str = (x: unknown, d = "") => (typeof x === "string" ? x.trim() : typeof x === "number" ? String(x) : d);
const num = (x: unknown, d: number) => (x === undefined || x === null || x === "" || !Number.isFinite(Number(x)) ? d : Number(x));
const bool = (x: unknown, d: boolean) => (typeof x === "boolean" ? x : x === undefined || x === null ? d : !/^(false|no|off|0)$/i.test(String(x)));
const list = (x: unknown): string[] => (Array.isArray(x) ? x.map((v) => str(v)).filter(Boolean) : typeof x === "string" && x.trim() ? [x.trim()] : []);
export const slugify = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "")
  .replace(/ß/g, "ss").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

/**
 * Kleinanzeigen's place for the city, from any of: a search URL for it
 * ("https://www.kleinanzeigen.de/s-cottbus/l7743", or a category search like
 * ".../s-fahrraeder/cottbus/c217l7743"), "cottbus/l7743", or {slug, id}.
 */
export function parseKa(x: unknown): { slug: string; id: string } | null {
  if (x && typeof x === "object") {
    const o = x as Record<string, unknown>;
    const slug = str(o.slug), id = str(o.id).replace(/^l/, "");
    return slug && /^\d+$/.test(id) ? { slug, id } : null;
  }
  const s = str(x);
  if (!s) return null;
  const path = s.replace(/^https?:\/\/[^/]+/, "").replace(/[?#].*$/, "");
  // "c217l4233r20+fahrraeder.art_s:damen": the place code is the part before the "+"
  const parts = path.split("/").filter(Boolean).map((p) => p.split("+")[0]);
  const at = parts.findIndex((p) => /^(?:k0)?(?:c\d+)?l\d+(?:r\d+)?$/.test(p));
  if (at < 0) return null;
  const id = /l(\d+)/.exec(parts[at])![1];
  // the city is the path part just before the place code, or the "s-<city>" part
  const before = parts.slice(0, at).filter((p) => !p.includes(":") && !/^preis/.test(p));
  const last = before.at(-1) ?? "";
  const slug = before.length === 1 && last.startsWith("s-") ? last.slice(2) : last;
  return slug && !slug.startsWith("s-") ? { slug, id } : null;
}

export function normalize(raw: unknown): Config {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, any>;
  const problems: string[] = [];
  const city = str(r.city);
  const hunts = Array.isArray(r.flats) ? r.flats : r.flats && typeof r.flats === "object" ? [r.flats] : [];
  const want = (k: ModuleKey) => bool(r.modules?.[k], k === "flats" ? hunts.length > 0 : !OPTIONAL_MODULES.includes(k));
  const modules = Object.fromEntries(MODULES.map((k) => [k, want(k)])) as Record<ModuleKey, boolean>;
  const off = (k: ModuleKey, why: string) => { if (modules[k]) problems.push(`${k}: ${why}`); modules[k] = false; };
  if (!city) for (const k of MODULES) off(k, "no city set");

  // ---- topics
  const topics: Partial<Record<TopicKey, number>> = {};
  const t = r.topics;
  const topics_mode = t === "none" || t === false ? "none" : "auto";
  if (t && typeof t === "object")
    for (const k of TOPIC_KEYS) if (Number(t[k]) > 0) topics[k] = Number(t[k]);
  // "topic:" on a person or a flat search: its id, or "own" (created when first needed)
  const ownTopic = (key: TopicKey, x: unknown) => { if (Number(x) > 0) topics[key] = Number(x); };

  // ---- rooms
  const rooms = (r.rooms ?? {}) as Profile;
  if (modules.rooms) {
    if (!str(rooms.about?.name)) off("rooms", "rooms.about.name is missing");
    else if (!(rooms.searches ?? []).some((s) => str(s?.url))) off("rooms", "rooms.searches has no search");
  }

  // ---- finds
  const ka = parseKa(r.kleinanzeigen);
  if (modules.finds && !ka) off("finds", "kleinanzeigen is missing or not a Kleinanzeigen search URL for your city");
  const f = r.finds ?? {};
  const items = {} as Config["finds"]["items"];
  for (const k of ITEM_KEYS) {
    const it = f.items?.[k] ?? {};
    items[k] = {
      on: bool(it.on, ITEM_DEFAULTS[k].on),
      max_price: num(it.max_price, ITEM_DEFAULTS[k].max_price),
      min_rating: num(it.min_rating, ITEM_DEFAULTS[k].min_rating),
      width_cm: num(it.width_cm, 140),
      room_m2: num(it.room_m2, 25),
      radius_km: num(it.radius_km, 0),
    };
  }
  const finds = {
    radius_km: num(f.radius_km, 30),
    for_whom: str(f.for_whom, `someone who just moved to ${city || "the city"} and is setting up a room in a shared flat (WG)`),
    items,
  };

  // ---- jobs
  const j = r.jobs ?? {};
  const student_permit = bool(j.student_permit, false);
  const shared = str(j.availability, student_permit
    ? `student in ${city}, as a Werkstudent up to 20 hours a week during the semester` : `based in ${city}`);
  const citiesOf = (x: unknown): City[] => (Array.isArray(x) ? x : typeof x === "string" ? [x] : [])
    .map((c: any) => (typeof c === "string" ? { name: c.trim(), radius_km: 50 } : { name: str(c?.name), radius_km: num(c?.radius_km, 50) }))
    .filter((c: City) => c.name);
  const cities = citiesOf(j.cities).length ? citiesOf(j.cities) : [{ name: city, radius_km: 50 }];
  const near = list(j.near), remote = bool(j.remote, true), wsj = bool(j.workingstudentjobs, true);
  /** What the matcher is told about someone on a student permit. */
  const permitText = (who: string, one: boolean, at: string) => `${one ? `${who} is a student` : "They are students"} in ${at} on a student residence permit: ` +
    `they may work up to 20 hours a week during the semester (Werkstudent jobs and internships fit); a full-time job does not fit that permit.`;
  const people: Person[] = [];
  (Array.isArray(j.people) ? j.people : []).forEach((p: any, i: number) => {
    const name = str(p?.name);
    const id = slugify(str(p?.id) || name);
    const searches = list(p?.searches);
    if (!name || !id) return problems.push(`jobs: person ${i + 1} has no name`);
    if (!searches.length) return problems.push(`jobs: ${name} has no searches`);
    if (people.some((q) => q.id === id)) return problems.push(`jobs: two people are called ${id}`);
    const words = list(p?.title_words);
    const bad = words.find((w) => { try { new RegExp(w); return false; } catch { return true; } });
    if (bad !== undefined) return problems.push(`jobs: ${name}'s title word "${bad}" isn't a valid pattern`);
    // searched on their own once they have cities, rules or a topic of their own; what they don't set is the shared one
    const own = AREA_KEYS.some((k) => p[k] !== undefined && p[k] !== null);
    const home = str(p.city, own && citiesOf(p.cities).length ? citiesOf(p.cities)[0].name : city);
    const permit = own ? bool(p.student_permit, student_permit) : student_permit;
    const area: Area | null = !own ? null : {
      cities: citiesOf(p.cities).length ? citiesOf(p.cities) : cities,
      // the shared near-by cities belong to the shared cities
      near: p.near !== undefined ? list(p.near) : citiesOf(p.cities).length ? [] : near,
      remote: bool(p.remote, remote), student_permit: permit,
      situation: str(p.situation, permit ? permitText(name, true, home) : ""),
      workingstudentjobs: bool(p.workingstudentjobs, permit && wsj),
    };
    if (own) ownTopic(`jobs:${id}`, p.topic);
    people.push({
      id, name, full_name: str(p.full_name, name), icon: str(p.icon, ICONS[i % ICONS.length]),
      field: str(p.field, `${name}'s`), wants: str(p.wants, searches.join(", ")), searches,
      // by default: the words of the searches themselves ("Data Analyst" -> data, analyst)
      title_words: words.length ? words
        : [...new Set(searches.flatMap((s) => s.toLowerCase().split(/[^\p{L}\d+#.]+/u)).filter((w) => w.length > 1 && !GENERIC.has(w)))],
      summary: str(p.summary), skills: list(p.skills), cv: str(p.cv), availability: str(p.availability, !own ? shared : permit
        ? `student in ${home}, as a Werkstudent up to 20 hours a week during the semester` : `based in ${home}`),
      active: bool(p.active, true),
      german_max: /^(none|[abc][12])$/i.test(str(p.german_max)) ? str(p.german_max).toLowerCase() : "",
      contact: Array.isArray(p.contact) ? list(p.contact) : p.contact && typeof p.contact === "object" ? Object.values(p.contact).map((v) => str(v)).filter(Boolean) : list(p.contact),
      city: home,
      // local: { Cottbus: [Cottbus, Spremberg, …] } - the city to say, and the towns that count as it
      local: p.local && typeof p.local === "object" && !Array.isArray(p.local)
        ? Object.entries(p.local).map(([place, towns]) => ({ place: str(place), towns: [...new Set([str(place), ...list(towns)])].filter(Boolean) })).filter((l) => l.place)
        : [],
      telegram: str(p.telegram).trim(),
      full_time: bool(p.full_time, false),
      anywhere: bool(p.anywhere, false),
      full_time_note: str(p.full_time_note).trim(),
      full_time_wants: str(p.full_time_wants).trim(),
      // erasmus: true, or which internships abroad (a sentence for the matcher)
      erasmus: p.erasmus === true ? ERASMUS_DEFAULT : typeof p.erasmus === "string" ? p.erasmus.trim() : "",
      languages: [...new Set(["german", "english", ...list(p.languages).map((l) => l.toLowerCase())])],
      senior: bool(p.senior, false),
      area,
      own_topic: own && !/^(shared|jobs|none)$/i.test(str(p.topic, "own")),
    });
  });
  if (modules.jobs && !people.length) off("jobs", "jobs.people is empty");
  const together = people.filter((p) => !p.area);      // whom the shared situation is about
  const jobs = {
    student_permit,
    situation: str(j.situation, student_permit ? permitText(together[0]?.name ?? "", together.length === 1, city) : ""),
    cities, near, remote,
    arbeitnow: bool(j.arbeitnow, true),
    workingstudentjobs: wsj,
    xing: bool(j.xing, false),
    // internships abroad, for whoever has erasmus: on (searched by scripts/linkedin.mjs --erasmus)
    erasmus: {
      countries: list(j.erasmus?.countries).length ? list(j.erasmus.countries) : ERASMUS_COUNTRIES,
      searches: list(j.erasmus?.searches).length ? list(j.erasmus.searches) : ERASMUS_SEARCHES,
      // the university the traineeship goes through, named in letters ("" = just "their university")
      university: typeof j.erasmus?.university === "string" ? j.erasmus.university.trim() : "",
    },
    people,
    // jobs.nudge: {person, mention, at} (or a list of them), or nudge: {mention, at} on a person
    nudges: [...(Array.isArray(j.nudge) ? j.nudge : j.nudge ? [j.nudge] : []),
      ...(Array.isArray(j.people) ? j.people : []).filter((p: any) => p?.nudge).map((p: any) => ({ ...p.nudge, person: str(p.id) || str(p.name) }))]
      .map((n: any) => ({ person: slugify(str(n?.person)), mention: str(n?.mention), at: /^\d{1,2}:\d{2}$/.test(str(n?.at)) ? str(n.at).padStart(5, "0") : "10:00" }))
      .filter((n: any, i: number, all: any[]) => n.person && all.findIndex((m: any) => m.person === n.person) === i),
  };

  // ---- flats
  const flats: FlatHunt[] = [];
  hunts.forEach((h: any, i: number) => {
    const at = str(h?.city, city), name = str(h?.name) || at;
    const id = slugify(str(h?.id) || name).slice(0, 30);      // it goes on buttons, which hold little
    if (!id) return problems.push(`flats: search ${i + 1} has no name or city`);
    if (flats.some((q) => q.id === id)) return problems.push(`flats: two searches are called ${id}`);
    const place = parseKa(h.kleinanzeigen) ?? (h.kleinanzeigen === undefined && at === city ? ka : null);
    if (h.kleinanzeigen && h.kleinanzeigen !== "off" && h.kleinanzeigen !== false && !place) return problems.push(`flats: ${name}'s kleinanzeigen isn't a Kleinanzeigen search URL for ${at}`);
    const page = (key: "wg_gesucht" | "ohne_makler", host: string): string => {
      const u = str(h[key]);
      if (!u || /^(off|no|false)$/i.test(u)) return "";
      if (new RegExp(`^https://(www\\.)?${host.replace(".", "\\.")}/\\S+$`).test(u)) return u;
      problems.push(`flats: ${name}'s ${key} isn't a ${host} search address`);
      return "";
    };
    const hunt: FlatHunt = {
      id, name, icon: str(h.icon, "🏡"), city: at, ka: place,
      wg_gesucht: page("wg_gesucht", "wg-gesucht.de"), ohne_makler: page("ohne_makler", "ohne-makler.net"),
      radius_km: num(h.radius_km, 10), max_rent: num(h.max_rent, 1000), min_size: num(h.min_size, 0), min_rooms: num(h.min_rooms, 0),
      spacious: num(h.spacious, Math.round(num(h.min_size, 48) * 1.25)), typical_m2: num(h.typical_m2, 0),
      allow: list(h.allow).map((a) => a.toLowerCase()).filter((a): a is FlatKind => FLAT_KINDS.includes(a as FlatKind)),
      skip: list(h.skip).map((w) => w.toLowerCase()), about: str(h.about), full_name: str(h.full_name, str(h.name)),
      telegram: str(h.telegram), active: bool(h.active, true),
    };
    if (!hunt.ka && !hunt.wg_gesucht && !hunt.ohne_makler) return problems.push(`flats: ${name}'s search has nowhere to look (kleinanzeigen, wg_gesucht or ohne_makler)`);
    ownTopic(`flats:${id}`, h.topic);
    flats.push(hunt);
  });
  if (modules.flats && !flats.length) off("flats", hunts.length ? "no search in it works" : "there is no flats: section");

  const e = r.events ?? {};
  const events = {
    culture: bool(e.culture?.on ?? e.culture, true), career: bool(e.career?.on ?? e.career, true),
    sport: bool(e.sport?.on ?? e.sport, false),
    max_price: num(e.max_price, 10), culture_days: num(e.culture_days, 21), career_days: num(e.career_days, 60),
    sport_days: num(e.sport_days, 21),
    football: { team: str(e.football?.team), league: str(e.football?.league, "bl2"), tickets: str(e.football?.tickets) },
    sources: list(e.sources).length ? list(e.sources) : ["devpost"], meetup_groups: list(e.meetup_groups),
  };
  if (events.meetup_groups.length && !events.sources.includes("meetup")) events.sources.push("meetup");

  return {
    city, ka, modules, problems, topics, topics_mode, rooms, finds, jobs, flats, events,
    casual_jobs: {
      radius_km: num(r.casual_jobs?.radius_km, 25), only_city: bool(r.casual_jobs?.only_city, false),
      worth_it: bool(r.casual_jobs?.worth_it, false),
      ages: (Array.isArray(r.casual_jobs?.ages) ? r.casual_jobs.ages : []).map(Number).filter((n: number) => n >= 14 && n <= 99),
      sources: ((s) => (s.length ? s : ["minijobs" as CasualSource]))(list(r.casual_jobs?.sources).filter((x): x is CasualSource => CASUAL_SOURCES.includes(x as CasualSource))),
    },
  };
}

// Read on every invocation (one small D1 row), parsed only when it changed.
let cache: { raw: string; config: Config } | null = null;

/** The config, or null before `npm run config` has stored one. */
export async function loadConfig(store: Store): Promise<Config | null> {
  const raw = await store.kvGet("config");
  if (!raw) return null;
  if (cache?.raw !== raw) cache = { raw, config: normalize(JSON.parse(raw)) };
  return cache.config;
}

export const NO_CONFIG = "no config yet - fill in neustart.yaml, then run: npm run config (or send /setup to the bot in a private chat)";
