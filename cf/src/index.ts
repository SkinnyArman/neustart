import {
  Blocked, Gone, get, parseListing, parseAdText, parseSeeking, flatmates,
  type Ad, type CookieJar,
} from "./scraper.ts";
import {
  KA_PREFIX, parseListing as kaParseListing, parseAd as kaParseAd,
} from "./kleinanzeigen.ts";
import { check, looksFemaleOnly } from "./filters.ts";
import { Store, type AdRow } from "./store.ts";
import {
  SITE, SOURCES, behaviourSummary, blocks, clearBlock, filtersSummary, fmtLeft,
  loadSettings, pause, pauseState, resume, setSetting, startBlock,
  dueOutageNotice, endOutage, noteBlock, outageHours,
  type Profile, type Settings, type Source,
} from "./settings.ts";
import { compose } from "./writer.ts";
import { Telegram, esc, inTopic, type Button } from "./telegram.ts";
import { aiFailed, aiWorked, checkKey } from "./aikey.ts";
import { loadConfig, NO_CONFIG, type Config } from "./config.ts";
import { introduce, topicOf } from "./topics.ts";
import { noteOk, problems, watchdog } from "./watch.ts";
import { setupActive, setupAnswer, setupButton, setupCommand } from "./wizard.ts";
import { CASUAL_CRON, casualLine, casualSettings, casualStep, setCasual } from "./casual.ts";
import { EVENTS_CRON, eventsCard, eventsLine, eventsStep, setEvents } from "./events.ts";
import { nudgeCard, setNudge } from "./nudge.ts";
import { FLATS_MINUTE, flatsButton, flatsCommand, flatsLine, flatsStep } from "./flats.ts";
import { JOBS_CRON, jobLink, pastePart, personOfUser, scopeOf, scopeOfMessage, germanCard, ingestJobs, cvCommand, jobButton, jobsBoard, jobsLine, jobsStep, sendTracker, sendTrackerCsv, sendWaitingList, setGerman, skillsCommand, weeklyReport } from "./jobs.ts";
import {
  FINDS_CRON, findsKeyboard, findsLine, findsStatus, findsStep, loadFindSettings,
  parseItem, setFindKm, setFindSetting, setItemOn, ITEMS, type ItemKey,
} from "./finds.ts";

export interface Env {
  DB: D1Database;
  OPENAI_API_KEY: string;
  OPENAI_MODEL: string;
  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_CHAT_ID: string;
  TELEGRAM_OWNER_ID: string;
  WEBHOOK_SECRET: string;
  FINDS_MODEL?: string;
  INGEST_SECRET?: string;   // for jobs handed in from outside (scripts/linkedin.mjs)
}

/** The room search's topic. */
const wgTopic = async (cfg: Config, store: Store, tg: Telegram) => inTopic(await topicOf(cfg, store, tg, "rooms"));
/** Answer in the topic the command or button came from. */
const sameTopic = (msg: any) => inTopic(msg?.is_topic_message ? msg.message_thread_id : null);

const sourceOfUrl = (url: string): Source => (url.includes("kleinanzeigen.de") ? "ka" : "wg");
const sourceOfId = (id: string): Source => (id.startsWith(KA_PREFIX) ? "ka" : "wg");

/**
 * Session cookies persisted in D1 so we look like a returning visitor.
 * One jar per site - their sessions have nothing to do with each other.
 */
function cookieJar(store: Store, src: Source): CookieJar {
  const key = src === "wg" ? "cookies" : "cookies_ka";
  return { read: () => store.kvGet(key), write: (c: string) => store.kvSet(key, c) };
}

/** A site answered normally again: its outage, and its backoff streak, are over. */
const clearOutage = (store: Store, src: Source) => endOutage(store, src);

// ---------------------------------------------------------------- one step
/**
 * A single cron tick does ONE small thing, so no invocation comes near the
 * free plan's 10ms CPU budget:
 *   - if an ad is queued, fetch its description, draft it, send it
 *   - otherwise refresh the next search's listing
 * A site that is backing off is simply skipped; the other keeps working.
 */
async function step(env: Env, tg: Telegram, force = false): Promise<string> {
  const store = new Store(env.DB);
  const cfg = await loadConfig(store);
  if (!cfg) return NO_CONFIG;
  if (!cfg.modules.rooms) return "rooms: off";
  const profile = cfg.rooms;

  const [paused] = await pauseState(store);
  if (paused) return "paused";
  await introduce(cfg, store, tg, "rooms",
    `🏠 <b>New WG rooms</b> from your ${profile.searches.length} searches will be posted here, each with a Draft reply button.\n\n` +
    `/filters - rent and filters · /settings - how often · /pause - stop`);

  const b = await blocks(store);
  if (SOURCES.every((x) => b[x] > 0))
    return `blocked (${SOURCES.map((x) => `${SITE[x]} ${fmtLeft(b[x])}`).join(", ")})`;

  const s = await loadSettings(store, profile);

  try {
    const queued = await store.nextQueued({ wg: b.wg > 0, ka: b.ka > 0 });
    if (queued) {
      // /more deliberately overrides the hourly cap
      if (!force) {
        const budget = s.max_per_hour - (await store.pushedSince(3600));
        if (budget <= 0) return "hourly cap reached";
      }
      return await draftOne(env, tg, store, cfg, queued, s);
    }
    return await refreshOneSearch(store, profile, s, b);
  } catch (e) {
    if (e instanceof Blocked) {
      // Wait longer each time it refuses again (45, 90, 180… up to 6 h):
      // knocking every 45 minutes is what keeps a block going.
      const o = await noteBlock(store, e.source);
      const mins = Math.min(s.block_backoff_min * 2 ** (o.streak - 1), 360);
      await startBlock(store, mins, e.source);
      // A flagged session is what keeps a block going, so start the retry
      // with a clean one.
      await store.kvSet(e.source === "wg" ? "cookies" : "cookies_ka", "");
      // Routine bot checks stay out of the group; /status has the countdown.
      // Only an outage that drags on gets a message, and only one.
      if (await dueOutageNotice(store, e.source, o)) {
        const other = SITE[e.source === "wg" ? "ka" : "wg"];
        await tg.send(
          `⏳ <b>${SITE[e.source]} has been blocking the room search for ` +
          `${outageHours(o)} hours</b>\n\n` +
          `It keeps retrying by itself, waiting longer each time (next try in ` +
          `${mins} min). Nothing is lost, and ${other} isn't affected. ` +
          `Nothing to do unless this goes on for days.\n\nDetails: /status`, await wgTopic(cfg, store, tg));
      }
      return `${SITE[e.source]} blocked, retry in ${mins} min`;
    }
    throw e;
  }
}

async function refreshOneSearch(
  store: Store, profile: Profile, s: Settings, b: Record<Source, number>,
): Promise<string> {
  const searches = profile.searches ?? [];
  if (!searches.length) return "no searches configured";

  // Weighted checking. Each search keeps its own "last checked" time; busy
  // ones (hot: true) are due every hot_minutes, quiet ones every
  // poll_minutes. A tick fetches at most one listing - the most overdue - so
  // the cron's 2-minute rate stays the ceiling, not the crawl rate. Keyed by
  // URL, so reordering the searches in the profile doesn't reset anything.
  const nowTs = Math.floor(Date.now() / 1000);
  const checked = await store.kvPrefix("checked:");
  let pick = -1, mostOverdue = -1, soonest = Infinity;
  searches.forEach((sr, i) => {
    if (b[sourceOfUrl(sr.url)] > 0) return;                 // site backing off
    const every = (sr.hot ? s.hot_minutes : s.poll_minutes) * 60;
    const due = Number(checked["checked:" + sr.url] ?? 0) + every;
    if (due <= nowTs && nowTs - due > mostOverdue) { mostOverdue = nowTs - due; pick = i; }
    soonest = Math.min(soonest, due);
  });
  if (pick < 0) {
    if (soonest === Infinity) return "every search is backing off";
    return `idle (next check in ${Math.max(1, Math.ceil((soonest - nowTs) / 60))} min)`;
  }
  const search = searches[pick];
  const src = sourceOfUrl(search.url);
  await store.kvSet("checked:" + search.url, String(nowTs));

  const html = await get(search.url, cookieJar(store, src));
  await clearOutage(store, src);
  const ads: Ad[] = src === "ka" ? kaParseListing(html) : parseListing(html);
  await noteOk(store, src === "ka" ? "rooms_ka" : "rooms_wg", ads.length);
  const seen = await store.seenMany(ads.map((a) => a.ad_id));

  let queued = 0;
  for (const ad of ads) {
    if (seen.has(ad.ad_id)) continue;
    const [ok, why] = check(ad, s);
    if (!ok) { await store.markFiltered(ad, why); continue; }
    await store.queue(ad, flatmates(ad));
    queued++;
  }
  return `${search.name}: ${ads.length} ads, ${queued} queued`;
}

async function draftOne(
  env: Env, tg: Telegram, store: Store, cfg: Config, row: AdRow, s: Settings,
): Promise<string> {
  const src = sourceOfId(row.ad_id);
  let html: string;
  try { html = await get(row.url, cookieJar(store, src)); }
  catch (e) {
    // taken down since it was listed: this one ad is over, the site isn't blocking anything
    if (!(e instanceof Gone)) throw e;
    await store.setStatus(row.ad_id, "filtered");
    return `${row.ad_id}: taken down already, skipped`;
  }
  await clearOutage(store, src);

  let text: string;
  let details: Record<string, string> = {};
  if (src === "ka") [text, details] = kaParseAd(html);
  else {
    text = parseAdText(html);
    // the listing card stopped saying who the WG wants; the ad page does
    if (s.skip_female_only && parseSeeking(html) === "female") {
      await store.setStatus(row.ad_id, "filtered");
      return `${row.ad_id}: WG wants a woman, skipped`;
    }
  }

  // The title passed, but the full description can still say women only.
  // Catch it here, before paying for a draft.
  const fem = looksFemaleOnly(text);
  if (fem) {
    await store.setStatus(row.ad_id, "filtered");
    return `${row.ad_id}: women only ('${fem}'), skipped`;
  }
  if (text.trim().length < 80) {
    await store.noteFailure(row.ad_id);
    return `${row.ad_id}: no usable ad text, requeued`;
  }

  // Kleinanzeigen only reveals the flatmate count on the detail page.
  const n = details["Anzahl Mitbewohner"] ?? "";
  const flat = /^\d+$/.test(n) ? `WG · ${n} Mitbewohner` : row.flatmates;
  const ready: AdRow = { ...row, flatmates: flat };

  // No draft yet: most rooms get skipped at a glance, so the (pricier) draft
  // is only written when you tap "Draft reply". The card goes out first;
  // the ad text and listing facts are kept for the draft.
  try {
    await pushCard(tg, ready, await wgTopic(cfg, store, tg));
  } catch (e: any) {
    await store.noteFailure(row.ad_id);
    console.error(`delivery failed for ${row.ad_id}:`, e?.message ?? e);
    throw new Error(`Telegram delivery failed: ${e?.message ?? e}`);
  }
  await store.saveDraft(row.ad_id, "", text, "", flat);
  if (Object.keys(details).length) await store.kvSet(`details:${row.ad_id}`, JSON.stringify(details));
  return `sent ${row.ad_id}`;
}

/** Write the reply for one room, on request; returns false if OpenAI failed. */
async function draftFor(
  env: Env, tg: Telegram, store: Store, cfg: Config, row: AdRow, retryNote = "",
): Promise<boolean> {
  const raw = await store.kvGet(`details:${row.ad_id}`);
  let draft;
  try {
    draft = await compose(env.OPENAI_API_KEY, env.OPENAI_MODEL, cfg.rooms, {
      title: row.title, rent: row.rent, size: row.size, district: row.district,
      text: row.ad_text, flatmates: row.flatmates, details: raw ? JSON.parse(raw) : undefined,
    }, retryNote, cfg.city);
  } catch (e) {
    await aiFailed(store, tg, e);
    console.error(`draft failed for ${row.ad_id}:`, (e as any)?.message ?? e);
    return false;
  }
  await aiWorked(store);
  await store.saveDraft(row.ad_id, draft.language, row.ad_text ?? "", draft.message);
  await tg.send(`<pre>${esc(draft.message)}</pre>`, { ...tg.keyboard(adKeyboard(row.ad_id)), ...(await wgTopic(cfg, store, tg)) });
  return true;
}

/** One screen that answers "is this thing working?" */
export async function statusReport(env: Env, store: Store, cfg: Config): Promise<string> {
  const on = cfg.modules;
  const others = [
    ...(on.finds ? [await findsLine(store)] : []),
    ...(on.jobs ? [await jobsLine(store, env.DB)] : []),
    ...(on.casual_jobs ? [await casualLine(store, env.DB)] : []),
    ...(on.events ? [await eventsLine(store, env.DB, cfg)] : []),
    ...(on.flats ? [await flatsLine(store, env.DB)] : []),
    ...cfg.problems.map((p) => `⚠️ config: ${p}`),
    ...(await problems(cfg, store)).map((p) => `⚠️ ${p}`),
  ];
  if (!on.rooms) return [`🏠 Room search: off`, "", ...others].join("\n");
  const profile = cfg.rooms;
  const s = await loadSettings(store, profile);
  const [paused, pstate] = await pauseState(store);
  const b = await blocks(store);
  const stats = await store.stats();
  const queued = await store.countQueued();
  const sentHour = await store.pushedSince(3600);
  const last = await store.lastPushed();

  const down = SOURCES.filter((x) => b[x] > 0);
  let head: string;
  if (paused) head = `⏸ <b>WG search paused</b> — ${pstate.replace(/^paused,? ?/, "")}. Jobs, finds and events keep running. /start brings the WG search back.`;
  else if (down.length === SOURCES.length)
    head = `⏳ <b>Waiting out bot checks</b> — nothing for you to do.`;
  else {
    const all = profile.searches ?? [];
    const hot = all.filter((x) => x.hot).length;
    const quiet = all.length - hot;
    const hrs = (m: number) => (m % 60 === 0 && m >= 60 ? `${m / 60} h` : `${m} min`);
    head = `✅ <b>Running</b> — ` + [
      hot ? `${hot} busy search${hot > 1 ? "es" : ""} every ${hrs(s.hot_minutes)}` : "",
      quiet ? `${quiet} quiet one${quiet > 1 ? "s" : ""} every ${hrs(s.poll_minutes)}` : "",
    ].filter(Boolean).join(", ") + ".";
  }

  // one line per site, so a block on one is visible without hiding the other
  const siteLines = SOURCES.map((x) =>
    `${SITE[x].padEnd(14)} ${b[x] > 0 ? `⏳ back in ${fmtLeft(b[x])}` : "✅ ok"}`);

  const ago = last
    ? `${fmtLeft(Math.max(0, Math.floor(Date.now() / 1000) - last))} ago`
    : "nothing sent yet";
  const seen = Object.entries(stats).map(([k, v]) => `${k} ${v}`).join(", ") || "nothing yet";

  return [
    head,
    "",
    ...siteLines,
    "",
    `Sent this hour:  ${sentHour} of ${s.max_per_hour}`,
    `Waiting to draft: ${queued}`,
    `Last ad sent:    ${ago}`,
    `Searches:        ${(profile.searches ?? []).length}`,
    ...(stats.pending ? [`Waiting on you:  ${stats.pending}  → /review`] : []),
    ...others,
    "",
    `Seen so far: ${seen}`,
  ].join("\n");
}


// ------------------------------------------------------------- review
// /review walks through ads that were sent but never approved or skipped.

function sentAgo(ts: number | null): string {
  if (!ts) return "";
  const m = Math.max(0, Math.floor((Date.now() / 1000 - ts) / 60));
  if (m < 60) return ` · sent ${m} min ago`;
  const h = Math.floor(m / 60);
  return h < 48 ? ` · sent ${h}h ago` : ` · sent ${Math.floor(h / 24)} days ago`;
}

/** The ad and its draft as one message (the draft stays tap-to-copy). */
function adBlock(row: AdRow): string {
  const draft = (row.message || "(no draft yet — tap Draft reply on the room's card)").slice(0, 3200);  // 4096 cap
  return (
    `<b>${esc(row.title || "Untitled")}</b>\n` +
    `${esc(row.rent || "?")} · ${esc(row.size || "?")} · ${esc(row.district || "?")}\n` +
    (row.flatmates ? `${esc(row.flatmates)}\n` : "") +
    `via ${SITE[sourceOfId(row.ad_id)]} · <a href="${esc(row.url)}">open the Anzeige</a>\n\n` +
    `<pre>${esc(draft)}</pre>`
  );
}

async function reviewCard(store: Store, row: AdRow): Promise<string> {
  const pos = await store.pendingPosition(row.ad_id);
  const total = await store.countPending();
  return `🗂 <b>Review ${pos} of ${total}</b>${sentAgo(row.pushed_at)}\n\n` + adBlock(row);
}

const reviewKeyboard = (id: string): Button[][] => [
  [{ text: "Approve ✅", callback_data: `rv:ok:${id}` },
   { text: "Skip ⏭", callback_data: `rv:no:${id}` }],
  [{ text: "Later ⏸", callback_data: `rv:later:${id}` },
   { text: "Stop", callback_data: `rv:stop:${id}` }],
];

const reviewDone = (left: number) => left
  ? `Done for now — ${left} you put off with Later are still waiting. /review to go through them again.`
  : "✅ All caught up — nothing left to decide.";

const cardKeyboard = (id: string): Button[][] => [[
  { text: "✍️ Draft reply", callback_data: `dr:${id}` },
  { text: "Skip", callback_data: `no:${id}` },
]];

const adKeyboard = (id: string): Button[][] => [[
  { text: "Approve", callback_data: `ok:${id}` },
  { text: "Rewrite", callback_data: `re:${id}` },
  { text: "Skip", callback_data: `no:${id}` },
]];

/** The room on its own, with "Draft reply" / "Skip". */
async function pushCard(tg: Telegram, row: AdRow, topic: Record<string, unknown> = {}) {
  const head =
    `<b>${esc(row.title || "Untitled")}</b>\n` +
    `${esc(row.rent || "?")} · ${esc(row.size || "?")} · ${esc(row.district || "?")}\n` +
    (row.flatmates ? `${esc(row.flatmates)}\n` : "") +
    `via ${SITE[sourceOfId(row.ad_id)]} · <a href="${esc(row.url)}">open the Anzeige</a>`;
  const kb = { ...tg.keyboard(cardKeyboard(row.ad_id)), ...topic };
  if (row.image) {
    try { await tg.sendPhoto(row.image, head, undefined, kb); return; }
    catch { /* fall through to text */ }
  }
  await tg.send(head, kb);
}

// ------------------------------------------------------------- webhook
function parseDuration(t: string): number | null {
  const s = (t || "").trim().toLowerCase();
  if (!s) return null;
  if (s === "tomorrow") return 12 * 3600;
  const m = /^(\d+)\s*([mhd]?)$/.exec(s);
  if (!m) return null;
  const mult = { m: 60, h: 3600, d: 86400 }[m[2] || "m"]!;
  return Number(m[1]) * mult;
}

const settingsKeyboard = (s: Settings, paused: boolean): Button[][] => [
  [{ text: paused ? "Resume searching" : "Pause searching",
     callback_data: paused ? "set:resume" : "set:pause" }],
  [{ text: "-5 min", callback_data: "set:hot_minutes:-5" },
   { text: `busy every ${s.hot_minutes} min`, callback_data: "set:noop" },
   { text: "+5 min", callback_data: "set:hot_minutes:+5" }],
  [{ text: "-30 min", callback_data: "set:poll_minutes:-30" },
   { text: `quiet every ${s.poll_minutes} min`, callback_data: "set:noop" },
   { text: "+30 min", callback_data: "set:poll_minutes:+30" }],
  [{ text: "-1", callback_data: "set:max_per_hour:-1" },
   { text: `${s.max_per_hour} ads/hour`, callback_data: "set:noop" },
   { text: "+1", callback_data: "set:max_per_hour:+1" }],
];

const filtersKeyboard = (s: Settings): Button[][] => [
  [{ text: `[${s.skip_female_only ? "ON " : "OFF"}] skip women-only`,
     callback_data: "flt:skip_female_only" }],
  [{ text: `[${s.skip_pendler ? "ON " : "OFF"}] skip Pendler rooms`,
     callback_data: "flt:skip_pendler" }],
  [{ text: `max rent ${s.max_rent} (-50)`, callback_data: "flt:max_rent:-50" },
   { text: "(+50)", callback_data: "flt:max_rent:+50" }],
];

async function handleUpdate(update: any, env: Env, tg: Telegram, wait?: (p: Promise<unknown>) => void): Promise<void> {
  const store = new Store(env.DB);

  // a caption counts too: a PDF sent with "/cv diba" under it
  const text: string = update.message?.text ?? update.message?.caption ?? "";
  const isCommand = text.startsWith("/");

  const from = update.message?.from ?? update.callback_query?.from;
  const owner = String(env.TELEGRAM_OWNER_ID || env.TELEGRAM_CHAT_ID);
  const isOwner = !!from && String(from.id) === owner;

  // A setup going on in a private chat with the owner: their plain messages
  // there are its answers (and only there, only then).
  if (!update.callback_query && !isCommand && isOwner && update.message?.chat?.type === "private"
      && (await setupActive(store, String(update.message.chat.id))))
    return setupAnswer(store, tg, update.message);

  // A job ad pasted as a reply to a job card (or to the bot asking for it):
  // the one kind of plain message the bot reads, and only replies to its own.
  // Telegram splits a long paste into several messages: the reply, then plain ones right after.
  const ours = isOwner || String(update.message?.chat?.id) === String(env.TELEGRAM_CHAT_ID);
  // In a forum topic Telegram makes every message a "reply" to the topic's first message: that's no reply to anything.
  const m = update.message;
  const replyTo = m?.reply_to_message && !m.reply_to_message.forum_topic_created && m.reply_to_message.message_id !== m.message_thread_id
    ? m.reply_to_message : null;
  if (!update.callback_query && !isCommand && replyTo?.from?.is_bot && ours
      && (await pastePart(env, store, tg, update.message, wait, false))) return;
  if (!update.callback_query && !isCommand && update.message?.text && !replyTo && ours
      && (await pastePart(env, store, tg, update.message, wait, true))) return;
  // A job's link in the jobs topic (or privately, or /addjob <link>): read the ad, post it as a card.
  if (!update.callback_query && update.message?.text && !replyTo && ours
      && (!isCommand || /^\/addjob(@\S+)?(\s|$)/i.test(text))
      && (await jobLink(env, store, tg, update.message, wait))) return;

  // Ordinary group chatter is none of our business. Only commands and button
  // presses are even considered - otherwise the bot would answer every
  // message anyone sends in the group.
  if (!update.callback_query && !isCommand) return;

  // The finds (bikes, furniture, free stuff) belong to the whole group: anyone in it
  // may run /finds (or /bikes) and press its buttons.
  // Everything else stays the owner's.
  const chatId = String(update.message?.chat?.id ?? update.callback_query?.message?.chat?.id ?? "");
  const inGroup = chatId === String(env.TELEGRAM_CHAT_ID);
  const cfg = await loadConfig(store);
  const bikeCmd = /^\/(bikes|finds)(@\w+)?(\s|$)/i.test(text.trim());
  const bikeBtn = String(update.callback_query?.data ?? "").startsWith("bk:");
  if ((bikeCmd || bikeBtn) && (isOwner || inGroup))
    return handleFinds(update, env, tg, store);
  // the jobs belong to everyone searching: open to the group too
  // /waiting-list can't be a Telegram command (no "-" allowed): /waitinglist, /waiting_list and /waitlist work too
  const jobCmd = /^\/(jobs|skills|jobreport|cv|tracker|waiting[-_]?list|waitlist|german|nudge)(@\w+)?(\s|$)/i.exec(text.trim());
  const jobBtn = String(update.callback_query?.data ?? "").startsWith("jb:");
  if ((jobCmd || jobBtn) && (isOwner || inGroup)) {
    if (jobBtn) return jobButton(env, store, tg, update.callback_query);
    const [, ...a] = text.trim().split(/\s+/);
    // whose: someone searched on their own, in their own topic or asking elsewhere ("" = the others together)
    const mine = cfg?.modules.jobs ? await scopeOfMessage(cfg, store, update.message) : "";
    // a name after the command says whose: /jobs sam, /tracker sam
    const named = cfg?.jobs.people.find((p) => p.id === (a[0] ?? "").toLowerCase())?.id ?? null;
    const whose = named ?? (mine || null);
    if (/^cv$/i.test(jobCmd![1])) return cvCommand(store, tg, update.message, a, sameTopic(update.message), mine);
    if (/^nudge$/i.test(jobCmd![1])) {
      const cfg = await loadConfig(store);
      if (!cfg?.modules.jobs) { await tg.send(cfg ? "💼 Jobs are switched off in the config." : NO_CONFIG, sameTopic(update.message), chatId); return; }
      // one person: /nudge 9:30 works without the name
      const one = mine || (cfg.jobs.people.length === 1 ? cfg.jobs.people[0].id : "");
      const solo = !!one && a.length === 1 && !cfg.jobs.people.some((p) => p.id === a[0].toLowerCase());
      if (a.length) await tg.send(await setNudge(env.DB, store, tg, cfg, solo ? one : a[0], solo ? a[0] : a.slice(1).join(" ")), sameTopic(update.message), chatId);
      if (!/^now$/i.test(a.at(-1) ?? "")) { const [t, kb] = await nudgeCard(store, cfg, named ? scopeOf(cfg.jobs, named) : mine); await tg.send(t, { ...sameTopic(update.message), ...(kb.length ? tg.keyboard(kb) : {}) }, chatId); }
      return;
    }
    if (/^german$/i.test(jobCmd![1])) {
      const cfg = await loadConfig(store);
      if (!cfg?.modules.jobs) { await tg.send(cfg ? "💼 Jobs are switched off in the config." : NO_CONFIG, sameTopic(update.message), chatId); return; }
      const one = mine || (cfg.jobs.people.length === 1 ? cfg.jobs.people[0].id : "");
      const solo = !!one && a.length === 1 && !named;      // one person: /german b2
      if (a.length && !(named && a.length === 1)) await tg.send(await setGerman(store, cfg, solo ? one : a[0], solo ? a[0] : a[1] ?? ""), sameTopic(update.message), chatId);
      const [t, kb] = await germanCard(store, cfg, named ? scopeOf(cfg.jobs, named) : mine);
      await tg.send(t, { ...sameTopic(update.message), ...tg.keyboard(kb) }, chatId);
      return;
    }
    if (/^(tracker|waiting[-_]?list|waitlist)$/i.test(jobCmd![1])) {
      const cfg = await loadConfig(store);
      if (!cfg?.modules.jobs) { await tg.send(cfg ? "💼 Jobs are switched off in the config." : NO_CONFIG, sameTopic(update.message), chatId); return; }
      if (/tracker/i.test(jobCmd![1]) && a.some((x) => /^(csv|excel|xlsx)$/i.test(x))) await sendTrackerCsv(env.DB, store, tg, cfg, scopeOf(cfg.jobs, whose));
      else if (/tracker/i.test(jobCmd![1])) await sendTracker(env.DB, store, tg, cfg, whose);
      // whoever asks gets their own list (when the config knows their Telegram account), with a button for everyone's
      else {
        const me = personOfUser(cfg.jobs, update.message?.from);
        await sendWaitingList(env.DB, store, tg, cfg, 0, undefined, whose ?? (scopeOf(cfg.jobs, me) ? null : me));
      }
      return;
    }
    if (/^jobs$/i.test(jobCmd![1])) {
      const [t, kb] = await jobsBoard(env.DB, store, whose);
      await tg.send(t, { ...sameTopic(update.message), ...(kb.length ? tg.keyboard(kb) : {}) }, String(update.message.chat.id));
      return;
    }
    const body = /skills/i.test(jobCmd![1]) ? await skillsCommand(store, a, mine) : await weeklyReport(env.DB, store, cfg ? scopeOf(cfg.jobs, whose) : "");
    await tg.send(body, sameTopic(update.message), String(update.message.chat.id));
    return;
  }

  // where the Minijobs are looked for: open to the group too
  const casualCmd = /^\/casual(@\w+)?(\s|$)/i.test(text.trim());
  const casualBtn = String(update.callback_query?.data ?? "").startsWith("cj:");
  if ((casualCmd || casualBtn) && (isOwner || inGroup)) return handleCasual(update, env, tg, store, cfg);
  // the events' budget and on/off: open to the group too
  const eventsCmd = /^\/events(@\w+)?(\s|$)/i.test(text.trim());
  const eventsBtn = String(update.callback_query?.data ?? "").startsWith("ev:");
  if ((eventsCmd || eventsBtn) && (isOwner || inGroup)) return handleEvents(update, tg, store, cfg);

  // the flat searches: open to the group too, whoever they're for
  const flatsCmd = /^\/flats?(@\w+)?(\s|$)/i.test(text.trim());
  if (String(update.callback_query?.data ?? "").startsWith("fl:") && (isOwner || inGroup)) return flatsButton(env, store, tg, cfg, update.callback_query);
  if (flatsCmd && (isOwner || inGroup)) return flatsCommand(env, store, tg, cfg, update.message, sameTopic(update.message));

  const name = (cfg?.rooms.about as any)?.name ?? "its owner";
  if (!isOwner) {
    const deny = `Sorry, this bot was built for ${name}'s own flat search and only answers to them.` +
      (inGroup && cfg?.modules.finds ? " The bike and furniture alerts are open to everyone here: /finds" : "");
    if (update.callback_query) {
      await tg.answerCallback(update.callback_query.id, deny, true);
    } else {
      // someone else typed a command at it - say so once, in that chat
      await tg.send(deny, sameTopic(update.message), String(update.message.chat.id));
    }
    return;
  }

  // /setup and its buttons work before there's a config, too
  if (/^\/setup(@\w+)?(\s|$)/i.test(text.trim())) return setupCommand(store, tg, update.message, text.trim().split(/\s+/).slice(1));
  if (String(update.callback_query?.data ?? "").startsWith("su:")) return setupButton(store, tg, update.callback_query);

  const chat = String(update.message?.chat?.id ?? update.callback_query?.message?.chat?.id);
  const reply = (t: string, o: Record<string, unknown> = {}) =>
    tg.send(t, { ...sameTopic(update.message), ...o }, chat);
  if (!cfg) {
    if (update.callback_query) await tg.answerCallback(update.callback_query.id, NO_CONFIG, true);
    else await reply(NO_CONFIG);
    return;
  }
  const profile = cfg.rooms;

  if (update.callback_query) return handleButton(update.callback_query, env, tg, store, cfg);

  const [cmdRaw, ...args] = text.trim().split(/\s+/);
  const cmd = cmdRaw.split("@")[0];
  const help = helpLines(cfg);
  // the room search's own commands, when it's switched off
  if (!cfg.modules.rooms && !["/start", "/resume", "/status", "/help"].includes(cmd)) {
    await reply("🏠 The room search is switched off in the config. /help");
    return;
  }

  switch (cmd) {
    case "/start":
    case "/resume": {
      const [wasPaused] = await pauseState(store);
      if (wasPaused) await resume(store);
      const note = wasPaused ? "Started.\n\n" : "";
      await reply(note + (await statusReport(env, store, cfg)) + "\n\n" + help.start);
      return;
    }

    case "/review": {
      const first = await store.nextPending();
      if (!first) {
        await reply("Nothing waiting on you — every ad you were sent is approved or skipped.");
        return;
      }
      await reply(await reviewCard(store, first), tg.keyboard(reviewKeyboard(first.ad_id)));
      return;
    }

    case "/status":
      await reply(await statusReport(env, store, cfg));
      return;

    case "/help":
      await reply(help.help);
      return;

    case "/stats": {
      const st = await store.stats();
      const body = Object.entries(st).map(([k, v]) => `${k}: ${v}`).join("\n");
      await reply(body || "Nothing seen yet.");
      return;
    }

    case "/settings": {
      if (args.length >= 2) {
        const { ok, msg } = await setSetting(store, profile, args[0], args[1]);
        await reply(msg);
        if (!ok) return;
      }
      const s = await loadSettings(store, profile);
      const [p] = await pauseState(store);
      await reply(await behaviourSummary(store, profile),
        tg.keyboard(settingsKeyboard(s, p)));
      return;
    }

    case "/filters": {
      if (args.length >= 2) {
        const { ok, msg } = await setSetting(store, profile, args[0], args[1]);
        await reply(msg);
        if (!ok) return;
      }
      const s = await loadSettings(store, profile);
      await reply(await filtersSummary(store, profile),
        tg.keyboard(filtersKeyboard(s)));
      return;
    }

    case "/pause": {
      const secs = args[0] ? parseDuration(args[0]) : null;
      if (args[0] && secs === null) {
        await reply("Try /pause, /pause 30m, /pause 2h, /pause 1d");
        return;
      }
      const msg = await pause(store, secs);
      await reply(`⏸ WG search: ${msg.toLowerCase()}. Nothing is lost — queued ads stay queued, and jobs, finds and events keep running. /start brings it back.`);
      return;
    }

    case "/scan": {
      const b = await blocks(store);
      if (SOURCES.every((x) => b[x] > 0)) {
        await reply("Both sites are backing off:\n" + SOURCES.map((x) =>
          `${SITE[x]} — trying again in ${fmtLeft(b[x])}`).join("\n"));
        return;
      }
      const r = await step(env, tg);
      await reply(`Checked: ${r}`);
      return;
    }

    case "/more": {
      const n = Math.min(Math.max(Number(args[0] ?? 3) || 3, 1), 10);
      await reply(`Sending up to ${n} now, ignoring the hourly cap…`);
      let sent = 0;
      const notes: string[] = [];
      for (let i = 0; i < n; i++) {
        const r = await step(env, tg, true);          // force past the cap
        if (r.startsWith("sent ")) sent++;
        else { notes.push(r); break; }                // queue empty, blocked, paused
      }
      const tail = notes.length ? `\n${notes[0]}` : "";
      await reply(`Sent ${sent} ad${sent === 1 ? "" : "s"}.${tail}`);
      return;
    }

    case "/retry": {
      const n = await store.retryFailed();
      for (const x of SOURCES) { await clearBlock(store, x); await endOutage(store, x); }
      await reply(`Cleared ${n} failed ad(s).`);
      return;
    }

    default:
      await reply("Unknown command. /help");
      return;
  }
}

/**
 * /finds (and the older /bikes) and the card's buttons - for anyone in the
 * group. /finds bed 80 · /finds kommode off · /finds min 5 · /finds now;
 * /bikes keeps its old meaning: /bikes price 30, /bikes off.
 */
async function handleFinds(update: any, env: Env, tg: Telegram, store: Store): Promise<void> {
  const cfg = await loadConfig(store);
  if (!cfg?.modules.finds) {
    const no = cfg ? "🔎 Finds are switched off in the config." : NO_CONFIG;
    if (update.callback_query) await tg.answerCallback(update.callback_query.id, no);
    else await tg.send(no, sameTopic(update.message), String(update.message.chat.id));
    return;
  }
  const card = async () => [await findsStatus(env.DB, store), findsKeyboard(await loadFindSettings(store, cfg))] as const;
  const checkNow = async () => (await findsStep(env, store, tg, true)).replace(/^finds: /, "Checked: ");

  const cq = update.callback_query;
  if (cq) {
    // bk:price:<item>:<±n> · bk:on|off:<item> · bk:min:<±n> · bk:now
    // (cards posted before beds existed say bk:price:<±n>, bk:on - bikes)
    const [, act, a, b] = String(cq.data).split(":");
    const s = await loadFindSettings(store, cfg);
    const item: ItemKey = (parseItem(a ?? "") ?? "bike");
    let toast = "";
    if (act === "price") {
      // free stuff has no price: its +/− moves the rating it needs instead
      const delta = Number(b ?? a);
      const priced = ITEMS.find((i) => i.key === item)!.priced;
      toast = await setFindSetting(store, item, (priced ? s.items[item].max : s.items[item].floor) + delta, cfg);
    } else if (act === "min") toast = await setFindSetting(store, "min", s.min_score + Number(a), cfg);
    else if (act === "on" || act === "off") toast = await setItemOn(store, item, act === "on", cfg);
    else if (act === "now") toast = await checkNow();
    await tg.answerCallback(cq.id, toast);
    try {
      const [text, kb] = await card();
      await tg.editText(cq.message.chat.id, cq.message.message_id, text, kb);
    } catch { /* unchanged */ }
    return;
  }

  const chat = String(update.message.chat.id);
  const reply = (t: string, o: Record<string, unknown> = {}) =>
    tg.send(t, { ...sameTopic(update.message), ...o }, chat);
  const [cmdRaw, sub = "", val = "", more = ""] = update.message.text.trim().split(/\s+/);
  // how far: /finds chair 4km · /finds chair 4 km · /finds chair km 4 (0 = like the others)
  const km = /^(\d+)km$/i.exec(val)?.[1] ?? (/^km$/i.test(more) && /^\d+$/.test(val) ? val
    : /^km$/i.test(val) && /^\d+$/.test(more) ? more : null);
  const isBikes = /^\/bikes/i.test(cmdRaw);
  const usage = "Try /finds, /finds bed 80, /finds kommode 40, /finds carpet 30, /finds washer 60, /finds chair 40, /finds chair 4km (how far; 0km = like the others), /finds free 7 (min rating), /finds bike off, /finds min 5, /finds now";
  const lsub = sub.toLowerCase();
  const item = parseItem(lsub);

  if (lsub === "now") await reply(await checkNow());
  else if (lsub === "min") {
    if (!Number.isFinite(Number(val)) || !val) return void (await reply("Try /finds min 5 (0 = post everything)"));
    await reply(await setFindSetting(store, "min", Number(val), cfg));
  } else if (lsub === "on" || lsub === "off") {
    // /bikes off → bikes only; /finds off → everything
    for (const i of isBikes ? ["bike" as ItemKey] : ITEMS.map((x) => x.key))
      await setItemOn(store, i, lsub === "on", cfg);
  } else if (lsub === "price" && isBikes) {
    if (!Number.isFinite(Number(val)) || !val) return void (await reply("Try /bikes price 30"));
    await reply(await setFindSetting(store, "bike", Number(val), cfg));
  } else if (item) {
    if (km !== null) await reply(await setFindKm(store, item, Number(km), cfg));
    else if (val === "on" || val === "off") await reply(await setItemOn(store, item, val === "on", cfg));
    else if (val && Number.isFinite(Number(val))) await reply(await setFindSetting(store, item, Number(val), cfg));
    else if (val) return void (await reply(usage));
  } else if (lsub) return void (await reply(usage));

  const [text, kb] = await card();
  await reply(text, tg.keyboard(kb));
}

/**
 * /casual and its card's buttons - for anyone in the group. /casual 10 ·
 * /casual city Spremberg · /casual only on · /casual off · /casual now
 */
async function handleCasual(update: any, env: Env, tg: Telegram, store: Store, cfg: Config | null): Promise<void> {
  const cq = update.callback_query;
  const chat = String(update.message?.chat?.id ?? cq?.message?.chat?.id);
  const no = !cfg ? NO_CONFIG : !cfg.modules.casual_jobs ? "🧺 Minijobs are switched off in the config." : "";
  if (no) {
    if (cq) await tg.answerCallback(cq.id, no);
    else await tg.send(no, sameTopic(update.message), chat);
    return;
  }
  const checkNow = async () => {
    await store.kvSet("casual_searched_at", "0");
    return (await casualStep(env, store, tg)).replace(/^casual: /, "Checked: ");
  };
  if (cq) {
    // cj:radius:<±n> · cj:only:on|off · cj:on · cj:off · cj:now · cj:noop
    const [, act, val = ""] = String(cq.data).split(":");
    const toast = act === "now" ? await checkNow()
      : ["radius", "only", "on", "off"].includes(act) ? await setCasual(env.DB, store, tg, cfg!, act, val) : "";
    await tg.answerCallback(cq.id, toast);
    try {
      const [t, kb] = await casualSettings(store, cfg!);
      await tg.editText(chat, cq.message.message_id, t, kb);
    } catch { /* unchanged */ }
    return;
  }
  const reply = (t: string, o: Record<string, unknown> = {}) => tg.send(t, { ...sameTopic(update.message), ...o }, chat);
  const [, sub = "", ...rest] = String(update.message.text ?? "").trim().split(/\s+/);
  const l = sub.toLowerCase(), v = (rest[0] ?? "").toLowerCase();
  const usage = "Try /casual, /casual 10 (km), /casual city Spremberg, /casual only on, /casual off, /casual now";
  if (/^\d+$/.test(l)) await reply(await setCasual(env.DB, store, tg, cfg!, "radius", l));
  else if (l === "radius" && /^\d+$/.test(v)) await reply(await setCasual(env.DB, store, tg, cfg!, "radius", v));
  else if (l === "city" && rest.length) await reply(await setCasual(env.DB, store, tg, cfg!, "city", rest.join(" ")));
  else if (l === "only" && (v === "on" || v === "off")) await reply(await setCasual(env.DB, store, tg, cfg!, "only", v));
  else if (l === "on" || l === "off") await reply(await setCasual(env.DB, store, tg, cfg!, l));
  else if (l === "now") await reply(await checkNow());
  else if (l) return void (await reply(usage));
  const [t, kb] = await casualSettings(store, cfg!);
  await reply(t, tg.keyboard(kb));
}

/** /events and its card's buttons - for anyone in the group. */
async function handleEvents(update: any, tg: Telegram, store: Store, cfg: Config | null): Promise<void> {
  const cq = update.callback_query;
  const chat = String(update.message?.chat?.id ?? cq?.message?.chat?.id);
  const no = !cfg ? NO_CONFIG : !cfg.modules.events ? "🎭 Events are switched off in the config." : "";
  if (no) { if (cq) await tg.answerCallback(cq.id, no); else await tg.send(no, sameTopic(update.message), chat); return; }
  if (cq) {
    // ev:budget:<±n> · ev:culture|career|sport:on|off · ev:noop
    const [, what, val = ""] = String(cq.data).split(":");
    await tg.answerCallback(cq.id, what === "noop" ? "" : await setEvents(store, cfg!, what, val));
    try { const [t, kb] = await eventsCard(store, cfg!); await tg.editText(chat, cq.message.message_id, t, kb); } catch { /* unchanged */ }
    return;
  }
  const reply = (t: string, o: Record<string, unknown> = {}) => tg.send(t, { ...sameTopic(update.message), ...o }, chat);
  const [, sub = "", val = ""] = String(update.message.text ?? "").trim().split(/\s+/);
  if (sub) await reply(await setEvents(store, cfg!, sub.toLowerCase(), val.toLowerCase()));
  const [t, kb] = await eventsCard(store, cfg!);
  await reply(t, tg.keyboard(kb));
}

async function handleButton(
  cq: any, env: Env, tg: Telegram, store: Store, cfg: Config,
): Promise<void> {
  const profile = cfg.rooms;
  const data: string = cq.data ?? "";
  const chat = cq.message?.chat?.id;
  const msgId = cq.message?.message_id;

  if (data.startsWith("set:") || data.startsWith("flt:")) {
    const parts = data.split(":");
    const isSettings = parts[0] === "set";
    if (parts[1] === "noop") {
      await tg.answerCallback(cq.id);
      return;
    }
    if (parts[1] === "pause") { await pause(store, null); await tg.answerCallback(cq.id, "Paused"); }
    else if (parts[1] === "resume") { await resume(store); await tg.answerCallback(cq.id, "Running again"); }
    else {
      const cur = await loadSettings(store, profile);
      const key = parts[1] as keyof Settings;
      const val = parts.length === 3
        ? Number(cur[key]) + Number(parts[2])
        : !cur[key];
      const { msg } = await setSetting(store, profile, key, val as never);
      await tg.answerCallback(cq.id, msg);
    }
    const s = await loadSettings(store, profile);
    const [p] = await pauseState(store);
    const body = isSettings
      ? await behaviourSummary(store, profile)
      : await filtersSummary(store, profile);
    const kb = isSettings ? settingsKeyboard(s, p) : filtersKeyboard(s);
    try { await tg.editText(chat, msgId, body, kb); } catch { /* unchanged */ }
    return;
  }

  if (data.startsWith("rv:")) {
    // ad ids never contain ":" (wg-gesucht digits, Kleinanzeigen "ka-" + digits)
    const [, act, adId] = data.split(":");
    if (act === "stop") {
      await tg.answerCallback(cq.id, "Review stopped");
      await tg.editText(chat, msgId,
        `Review stopped — ${await store.countPending()} still waiting on you. /review to continue.`, []);
      return;
    }
    const row = await store.get(adId);
    if (!row) {
      await tg.answerCallback(cq.id, "Unknown ad.");
      return;
    }
    if (act === "ok") await store.setStatus(adId, "approved");
    if (act === "no") await store.setStatus(adId, "skipped");

    const next = await store.nextPending(adId);
    const toast = act === "ok" ? "Approved ✅" : act === "no" ? "Skipped" : "Later";
    await tg.answerCallback(cq.id, next ? toast : `${toast} — that was the last one`);

    if (act === "ok") {
      // Keep the approved draft right here to copy; the next ad gets its own card.
      await tg.editText(chat, msgId, adBlock(row) + "\n\n<b>Approved ✅</b>", []);
      if (next)
        await tg.send(await reviewCard(store, next),
          { ...tg.keyboard(reviewKeyboard(next.ad_id)), ...sameTopic(cq.message) }, String(chat));
      return;
    }
    // Skip / Later: turn this same message into the next ad - nothing new posted.
    if (next) await tg.editText(chat, msgId, await reviewCard(store, next), reviewKeyboard(next.ad_id));
    else await tg.editText(chat, msgId, reviewDone(await store.countPending()), []);
    return;
  }

  const [action, adId] = data.split(":");
  const row = await store.get(adId);
  if (!row) {
    await tg.answerCallback(cq.id, "Unknown ad.");
    return;
  }

  if (action === "no") {
    await store.setStatus(adId, "skipped");
    await tg.answerCallback(cq.id, "Skipped");
    await tg.clearKeyboard(chat, msgId);
    return;
  }

  if (action === "ok") {
    await store.setStatus(adId, "approved");
    await tg.answerCallback(cq.id, "Approved ✅");
    // Stamp the draft in place rather than posting anything new: it is
    // already a tap-to-copy block, and the ad link is in the card above.
    // Prefer the text as shown; Telegram omits it on messages it considers
    // inaccessible (very old ones), so fall back to the stored draft.
    const shown: string = cq.message?.text ?? row.message ?? "";
    try {
      // an empty keyboard removes the buttons in the same call
      await tg.editText(chat, msgId, `<pre>${esc(shown)}</pre>\n\n<b>Approved ✅</b>`, []);
    } catch (e: any) {
      console.error(`approve edit failed for ${adId}:`, e?.message ?? e);
    }
    return;
  }

  if (action === "dr") {
    await tg.answerCallback(cq.id, "Drafting…");
    // the card keeps only Skip while the draft is written
    try { await tg.editMarkup(chat, msgId, [[{ text: "Skip", callback_data: `no:${adId}` }]]); } catch { /* old card */ }
    if (!(await draftFor(env, tg, store, cfg, row)))
      await tg.send("Couldn't write the draft right now — tap Draft reply again in a bit.", await wgTopic(cfg, store, tg));
    return;
  }

  if (action === "re") {
    await tg.answerCallback(cq.id, "Rewriting…");
    await tg.clearKeyboard(chat, msgId);
    await draftFor(env, tg, store, cfg, row,
      "The previous draft was rejected. Take a noticeably different angle, " +
      "open with a different detail, and vary the rhythm.");
  }
}

// ------------------------------------------------------------- the "/" menu
// What Telegram suggests when someone types "/", for the modules that are on.
// Everyone in the group sees the shared commands; the owner (in the group and
// in private) sees all. Sent again whenever this list changes.
function commandMenus(cfg: Config) {
  const on = cfg.modules;
  const first = cfg.jobs.people[0]?.id ?? "name";
  const group = [
    ...(on.jobs ? [
      { command: "jobs", description: "Job stats per person" },
      { command: "waitinglist", description: "Ads saved to apply later" },
      { command: "tracker", description: "Applications and their status" },
      { command: "addjob", description: "Add a job from its link (or just post the link)" },
      { command: "german", description: "The most German a job may ask for" },
      { command: "nudge", description: "The daily nudge: who, when, on/off" },
      { command: "cv", description: "Send the CVs" },
      { command: "jobreport", description: "Jobs report: matches, answers, what to learn" },
      { command: "skills", description: `Skills list, e.g. /skills ${first} + Power BI` },
    ] : []),
    ...(on.finds ? [{ command: "finds", description: "Bike, bed, Kommode, carpet & free stuff alerts" }] : []),
    ...(on.casual_jobs ? [{ command: "casual", description: "Minijobs: which town, how far around it" }] : []),
    ...(on.events ? [{ command: "events", description: "Events: budget, pause" }] : []),
    ...(on.flats ? [{ command: "flats", description: "Flat search: rent, size, how far, saved ones" }] : []),
  ];
  const owner = [
    { command: "status", description: "Is it running" },
    ...(on.rooms ? [
      { command: "review", description: "Decide on WG ads you haven't answered" },
      { command: "scan", description: "Check for WG ads now" },
      { command: "more", description: "Send more WG ads now" },
      { command: "pause", description: "Stop the WG search, e.g. /pause 2h" },
    ] : []),
    { command: "start", description: "Start (also un-pauses)" },
    ...(on.rooms ? [
      { command: "filters", description: "Which WG ads qualify" },
      { command: "settings", description: "Timing" },
      { command: "stats", description: "Totals" },
      { command: "retry", description: "Re-draft failed replies" },
    ] : []),
    ...group,
    { command: "help", description: "All commands" },
  ];
  return { group, owner };
}

/** /start's and /help's list, for the modules that are on. */
function helpLines(cfg: Config) {
  const on = cfg.modules;
  const first = cfg.jobs.people[0]?.id ?? "name";
  const finds = on.finds ? "/finds — bikes, bed, Kommode, carpet & free stuff alerts" : "";
  // the jobs commands as the "/" menu lists them, so a new one can't be missing here
  const JOB_COMMANDS = ["jobs", "waitinglist", "tracker", "addjob", "german", "nudge", "cv", "jobreport", "skills"];
  const jobs = on.jobs ? commandMenus(cfg).owner.filter((c) => JOB_COMMANDS.includes(c.command))
    .map((c) => `/${c.command} — ${c.description.charAt(0).toLowerCase()}${c.description.slice(1)}`).join("\n") : "";
  const casual = [on.casual_jobs ? "/casual — Minijobs: which town, how far around it (anyone in the group)" : "",
    on.events ? "/events — cultural and career events: budget, pause (anyone in the group)" : "",
    on.flats ? "/flats — flat search: rent, size, how far, saved ones (anyone in the group)" : ""].filter(Boolean).join("\n");
  const start = on.rooms
    ? `/status — is it running\n/review — decide on ads you haven't answered\n` +
      `/pause [2h] — stop the WG search\n` +
      `/scan — check now\n/more [n] — send more now\n` +
      `/filters — which ads qualify\n/settings — timing\n/stats — totals` + (finds ? `\n${finds}` : "")
    : [`/status — is it running`, finds, jobs, casual].filter(Boolean).join("\n");
  const help = [
    ...(on.rooms ? [
      `/start — start it (also un-pauses)\n/status — is it running\n` +
      `/review — decide on ads you haven't answered\n` +
      `/pause [2h] — stop the WG search\n/scan — check now\n/more [n] — send more now\n` +
      `/filters — which ads qualify\n/settings — timing\n` +
      `/stats — totals\n/retry — re-draft failed`,
    ] : [`/status — is it running`]),
    ...(finds ? [`${finds} (anyone in the group)`] : []),
    ...(jobs ? [jobs] : []),
    ...(casual ? [casual] : []),
  ].join("\n");
  return { start, help };
}

async function syncCommands(env: Env, store: Store, tg: Telegram): Promise<void> {
  const cfg = await loadConfig(store);
  if (!cfg) return;
  const { group: GROUP_COMMANDS, owner: OWNER_COMMANDS } = commandMenus(cfg);
  const version = JSON.stringify([GROUP_COMMANDS, OWNER_COMMANDS]);
  if ((await store.kvGet("commands_sent")) === version) return;
  const group = env.TELEGRAM_CHAT_ID, owner = env.TELEGRAM_OWNER_ID || group;
  await tg.setMyCommands(GROUP_COMMANDS, { type: "chat", chat_id: group });
  if (owner !== group) {
    await tg.setMyCommands(OWNER_COMMANDS, { type: "chat_member", chat_id: group, user_id: Number(owner) });
    await tg.setMyCommands(OWNER_COMMANDS, { type: "chat", chat_id: owner });
  }
  await store.kvSet("commands_sent", version);
}

// ------------------------------------------------------------- entrypoints
export default {
  async scheduled(c: ScheduledController, env: Env, ctx: ExecutionContext) {
    const tg = new Telegram(env.TELEGRAM_BOT_TOKEN, env.TELEGRAM_CHAT_ID);
    // Two independent jobs on two triggers: a failure in the finds can't
    // touch the WG step, and neither shares the other's CPU budget. The WG
    // trigger only ever fires on even minutes, the finds one on odd minutes -
    // dispatching on that, not just the exact cron text, keeps working while
    // a changed trigger is still rolling out (that takes Cloudflare minutes).
    // The jobs trigger fires at :03, :13, …, the casual jobs one at :07, :17, …
    // and, for the flats, :09, :19, …; these are checked first, by their text or their minute.
    const minute = new Date(c.scheduledTime).getUTCMinutes();
    if (c.cron === EVENTS_CRON || minute % 10 === 1) {
      ctx.waitUntil(eventsStep(env, new Store(env.DB), tg).then(
        (r) => console.log("step:", r), (e) => console.error("events failed:", e?.message ?? e)));
      return;
    }
    // the flats share the casual jobs' trigger, two minutes later (the free plan has five triggers)
    if (minute % 10 === FLATS_MINUTE) {
      ctx.waitUntil(flatsStep(env, new Store(env.DB), tg).then(
        (r) => console.log("step:", r), (e) => console.error("flats failed:", e?.message ?? e)));
      return;
    }
    if (c.cron === CASUAL_CRON || minute % 10 === 7) {
      ctx.waitUntil(casualStep(env, new Store(env.DB), tg).then(
        (r) => console.log("step:", r), (e) => console.error("casual failed:", e?.message ?? e)));
      return;
    }
    if (c.cron === JOBS_CRON || minute % 10 === 3) {
      ctx.waitUntil(jobsStep(env, new Store(env.DB), tg).then(
        (r) => console.log("step:", r), (e) => console.error("jobs failed:", e?.message ?? e)));
      ctx.waitUntil(syncCommands(env, new Store(env.DB), tg).catch(
        (e) => console.error("commands failed:", e?.message ?? e)));
      // is every search still working? (hourly, inside; one message per problem)
      ctx.waitUntil((async () => {
        const store = new Store(env.DB);
        const cfg = await loadConfig(store);
        if (cfg) { const r = await watchdog(cfg, store, tg); if (r) console.log("watchdog:", r); }
      })().catch((e) => console.error("watchdog failed:", e?.message ?? e)));
      return;
    }
    const odd = minute % 2 === 1;
    const job = c.cron === FINDS_CRON || odd
      ? findsStep(env, new Store(env.DB), tg)
      : step(env, tg);
    ctx.waitUntil(job.then(
      (r) => console.log("step:", r),
      (e) => console.error("step failed:", e?.message ?? e)));
  },

  async fetch(req: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/health") {
      // /health?ai also asks OpenAI whether the deployed key works
      if (!url.searchParams.has("ai")) return new Response("ok");
      const ai = await checkKey(env.OPENAI_API_KEY, env.FINDS_MODEL || "gpt-5.6-luna");
      const store = new Store(env.DB);
      const cfg = await loadConfig(store);
      return Response.json({ ok: true, openai: ai, problems: cfg ? await problems(cfg, store) : ["no config"] });
    }
    if (req.method !== "POST") return new Response("wg-finder", { status: 200 });

    // jobs found where the Worker can't look (LinkedIn), handed in by a script
    if (url.pathname === "/ingest/jobs") {
      if (!env.INGEST_SECRET || req.headers.get("X-Ingest-Secret") !== env.INGEST_SECRET)
        return new Response("forbidden", { status: 403 });
      let body: unknown;
      try { body = await req.json(); } catch { return Response.json({ error: "not JSON" }, { status: 400 }); }
      const r = await ingestJobs(env.DB, new Store(env.DB), body);
      return Response.json(r.json, { status: r.status });
    }

    // Telegram signs every webhook call with the secret we registered.
    if (req.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET)
      return new Response("forbidden", { status: 403 });

    const tg = new Telegram(env.TELEGRAM_BOT_TOKEN, env.TELEGRAM_CHAT_ID);
    try {
      // the answer to Telegram doesn't wait for slow work (a long paste's parts are collected first)
      await handleUpdate(await req.json(), env, tg, ctx ? (p) => ctx.waitUntil(p) : undefined);
    } catch (e: any) {
      console.error("update failed:", e?.message ?? e);
    }
    return new Response("ok");   // always 200 so Telegram doesn't retry
  },
};
