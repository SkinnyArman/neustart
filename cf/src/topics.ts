// Where each kind of post goes. In a group with forum topics, each module
// (and each kind of find) gets its own topic: the ones named in the config's
// `topics:` are used as they are, the rest are created the first time
// something is posted there, if the bot may manage topics. Without that right,
// or in a group without topics, posts go to the main chat, and creating it is
// tried again every few hours.

import type { Config, FixedTopic, TopicKey } from "./config.ts";
import type { Store } from "./store.ts";
import type { Telegram } from "./telegram.ts";

export const TOPIC_NAMES: Record<FixedTopic, string> = {
  rooms: "🏠 Rooms", bike: "🚲 Bikes", bed: "🛏 Bed", kommode: "🗄 Kommode", carpet: "🧶 Carpet",
  washer: "🧼 Washing machine", chair: "🪑 Desk chair", free: "🎁 Free stuff", jobs: "💼 Jobs", casual_jobs: "🧺 Casual jobs",
  culture_events: "🎭 Cultural events", career_events: "🎤 Career events", sport_events: "🏟 Sport events",
};
const RETRY_AFTER = 6 * 3600;

/** What a new topic is called: "💼 Jobs", "💼 Jobs · Sam", "🏡 Flats · Sam". */
export function topicName(cfg: Config, key: TopicKey): string {
  const [kind, id] = key.split(":");
  if (id === undefined) return TOPIC_NAMES[key as FixedTopic];
  const name = (kind === "jobs" ? cfg.jobs.people : cfg.flats).find((x) => x.id === id)?.name ?? id;
  return `${kind === "jobs" ? "💼 Jobs" : "🏡 Flats"} · ${name}`.slice(0, 128);
}

/** The topic's thread id if it has one already: nothing is created for asking. */
export async function knownTopic(cfg: Config, store: Store, key: TopicKey): Promise<number | null> {
  if (cfg.topics[key]) return cfg.topics[key]!;
  const saved = cfg.topics_mode === "none" ? null : await store.kvGet(`topic:${key}`);
  return saved && !saved.startsWith("0@") ? Number(saved) || null : null;
}

/**
 * Once per topic, before its first post: what will come here and how to
 * change it. Only in a topic of its own - in the main chat it would just be
 * noise. kv intro:<key> remembers it was said.
 */
export async function introduce(cfg: Config, store: Store, tg: Telegram, key: TopicKey, text: string, said?: Record<string, string>): Promise<void> {
  if ((said ? said[`intro:${key}`] : await store.kvGet(`intro:${key}`))) return;
  const topic = await topicOf(cfg, store, tg, key);
  if (!topic) return;
  try {
    await tg.send(text, { message_thread_id: topic });
    await store.kvSet(`intro:${key}`, "1");
  } catch (e: any) {
    console.error(`hello in ${key} failed:`, e?.message ?? e);
  }
}

/** The topic's thread id, or null for the main chat. */
export async function topicOf(cfg: Config, store: Store, tg: Telegram, key: TopicKey): Promise<number | null> {
  if (cfg.topics[key]) return cfg.topics[key]!;
  if (cfg.topics_mode === "none") return null;
  // "<id>" once created; "0@<time>" when it couldn't be, to try again later
  const saved = await store.kvGet(`topic:${key}`);
  const now = Math.floor(Date.now() / 1000);
  if (saved && !saved.startsWith("0@")) return Number(saved) || null;
  if (saved && now - Number(saved.slice(2)) < RETRY_AFTER) return null;
  try {
    const r = await tg.createForumTopic(topicName(cfg, key));
    const id = Number(r?.result?.message_thread_id);
    if (id > 0) { await store.kvSet(`topic:${key}`, String(id)); return id; }
  } catch (e: any) {
    console.error(`no topic for ${key} (posting to the main chat):`, e?.message ?? e);
  }
  await store.kvSet(`topic:${key}`, `0@${now}`);
  return null;
}
