/**
 * Лишнее в резерве (2.0, 08.12): рубрика, у которой запас больше трёх
 * недельных норм, держит места, которые сетка всё равно не выберет до
 * срока годности (RESERVE_TTL_DAYS - три недели). Резерв 08.12: «город и
 * разрушения» 14 при норме 1 в неделю, и планировщик сбора считал резерв
 * полным - новые рубрики не добирались. Сверх трёх норм снимаются
 * слабейшие по оценке (status rejected, tags.gate = overstock); пост на
 * время и одобренный не трогаются.
 *
 *   npx tsx scripts/trim-reserve.ts [--apply]
 */
import { loadConfig } from "../src/config.js";
import { getDb } from "../src/db.js";
import { FEED_RUBRICS, feedOf, weeklyTargets, type FeedTags } from "../src/feed.js";
import { RESERVE_TTL_DAYS } from "../src/plan.js";
import { loadPublishTimes } from "../src/settings.js";
import { seriesKey } from "../src/queue.js";
import { stemFrequency, topicRepeats } from "../src/topics.js";

/** Сколько недельных норм рубрики держать в резерве. */
export const STOCK_WEEKS = 3;
/** Даже у редкой рубрики - не меньше стольких постов. */
export const STOCK_MIN = 2;

export function overstock<T extends { id: number; score?: number | null; tags?: FeedTags }>(
  rows: T[],
  postsPerWeek: number,
): T[] {
  const targets = weeklyTargets(postsPerWeek);
  const byFeed = new Map<string, T[]>();
  for (const r of rows) {
    const f = feedOf(r);
    byFeed.set(f, [...(byFeed.get(f) ?? []), r]);
  }
  const out: T[] = [];
  for (const [feed, list] of byFeed) {
    const cap = Math.max(STOCK_MIN, Math.ceil((targets.get(feed) ?? 0) * STOCK_WEEKS));
    if (list.length <= cap) continue;
    const ranked = [...list].sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || b.id - a.id);
    out.push(...ranked.slice(cap));
  }
  return out;
}

/**
 * Повторы фотосерии (queue.ts: seriesKey) - лучший кадр серии остаётся,
 * прочие уходят: 08.12 в резерве лежали четыре «Роллинг Стоунз» и пять
 * детей Биафры из одних репортажей.
 */
export function seriesRepeats<T extends { id: number; score?: number | null; raw_title?: string | null }>(rows: T[]): T[] {
  const best = new Map<string, T>();
  const out: T[] = [];
  const ranked = [...rows].sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || b.id - a.id);
  for (const r of ranked) {
    const k = seriesKey(r.raw_title ?? undefined);
    if (!k) continue;
    if (best.has(k)) out.push(r);
    else best.set(k, r);
  }
  return out;
}

async function main() {
  const apply = process.argv.includes("--apply");
  const cfg = loadConfig();
  const db = getDb();
  const times = await loadPublishTimes(cfg.publish.times);
  const freshSince = new Date(Date.now() - RESERVE_TTL_DAYS * 86_400_000).toISOString();
  const { data, error } = await db
    .from("candidates")
    .select("id, status, score, tags, caption_html, scheduled_at, raw_title")
    .in("status", ["new", "shown"])
    .not("caption_html", "is", null)
    .is("scheduled_at", null)
    .gte("created_at", freshSince);
  if (error) throw new Error(error.message);
  const all = (data ?? []) as Array<{ id: number; status: string; score: number | null; tags: FeedTags & Record<string, unknown>; caption_html: string; raw_title: string | null }>;
  // темы (src/topics.ts): корпус - посты за 120 дней, занятые темы -
  // вышедшие за месяц и лучшие посты резерва
  const { data: corpusRows } = await db
    .from("candidates")
    .select("status, caption_html, published_at")
    .in("status", ["new", "shown", "approved", "published"])
    .not("caption_html", "is", null)
    .gte("created_at", new Date(Date.now() - 120 * 86_400_000).toISOString())
    .limit(2000);
  const corpus = (corpusRows ?? []) as Array<{ status: string; caption_html: string; published_at: string | null }>;
  const df = stemFrequency(corpus.map((r) => r.caption_html));
  const since30 = Date.now() - 30 * 86_400_000;
  const recent = corpus
    .filter((r) => r.status === "published" && Date.parse(r.published_at ?? "") >= since30)
    .map((r) => r.caption_html);
  const series = seriesRepeats(all);
  const seriesIds = new Set(series.map((r) => r.id));
  const topical = topicRepeats(all.filter((r) => !seriesIds.has(r.id)), recent, df, corpus.length);
  const repeats = [...series, ...topical];
  const gone = new Set(repeats.map((r) => r.id));
  const rows = all.filter((r) => !gone.has(r.id));
  const cut = [
    ...series.map((r) => ({ ...r, why: "серия" })),
    ...topical.map((r) => ({ ...r, why: `тема «${r.topic}»` })), ...overstock(rows, times.length * 7).map((r) => ({ ...r, why: "лишнее" }))];
  const label = (k: string) => FEED_RUBRICS.find((r) => r.key === k)?.label ?? k;
  console.log(`резерв: ${all.length}, снять: ${cut.length} (повторы серий ${repeats.length})${apply ? "" : " (пробный прогон)"}`);
  for (const r of cut) {
    const title = r.caption_html.replace(/<[^>]+>/g, "").split("\n")[0]!.slice(0, 70);
    console.log(`  #${r.id} [${r.why}: ${label(feedOf(r))}, ${r.score}] ${title}`);
    if (apply) {
      const { error: e } = await db
        .from("candidates")
        .update({ status: "rejected", tags: { ...(r.tags ?? {}), gate: r.why === "серия" ? "series" : r.why.startsWith("тема") ? "topic" : "overstock" } })
        .eq("id", r.id);
      if (e) console.log(`    запись не удалась: ${e.message}`);
    }
  }
}

if (process.argv[1]?.endsWith("trim-reserve.ts")) {
  main().catch((err) => {
    console.error("подрезка резерва упала:", err);
    process.exit(1);
  });
}
