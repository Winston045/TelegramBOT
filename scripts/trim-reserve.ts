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

async function main() {
  const apply = process.argv.includes("--apply");
  const cfg = loadConfig();
  const db = getDb();
  const times = await loadPublishTimes(cfg.publish.times);
  const freshSince = new Date(Date.now() - RESERVE_TTL_DAYS * 86_400_000).toISOString();
  const { data, error } = await db
    .from("candidates")
    .select("id, status, score, tags, caption_html, scheduled_at")
    .in("status", ["new", "shown"])
    .not("caption_html", "is", null)
    .is("scheduled_at", null)
    .gte("created_at", freshSince);
  if (error) throw new Error(error.message);
  const rows = (data ?? []) as Array<{ id: number; status: string; score: number | null; tags: FeedTags & Record<string, unknown>; caption_html: string }>;
  const cut = overstock(rows, times.length * 7);
  const label = (k: string) => FEED_RUBRICS.find((r) => r.key === k)?.label ?? k;
  console.log(`резерв: ${rows.length}, лишних: ${cut.length}${apply ? "" : " (пробный прогон)"}`);
  for (const r of cut) {
    const title = r.caption_html.replace(/<[^>]+>/g, "").split("\n")[0]!.slice(0, 70);
    console.log(`  #${r.id} [${label(feedOf(r))}, ${r.score}] ${title}`);
    if (apply) {
      const { error: e } = await db
        .from("candidates")
        .update({ status: "rejected", tags: { ...(r.tags ?? {}), gate: "overstock" } })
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
