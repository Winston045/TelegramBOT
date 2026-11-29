/**
 * Последние вышедшие посты с исходными метаданными архива - для проверки
 * достоверности: что написано в посте и что было в источнике.
 *   npx tsx scripts/last-posts.ts [сколько, по умолчанию 1]
 */
import { getDb } from "../src/db.js";

async function main() {
  const n = Number(process.argv[2]) || 1;
  const { data, error } = await getDb()
    .from("candidates")
    .select("id, source, source_id, source_url, image_url, raw_title, raw_desc, raw_lang, year, place, license, attribution, caption_html, published_at, channel_msg_id, tags")
    .eq("status", "published")
    .order("published_at", { ascending: false })
    .limit(n);
  if (error) throw new Error(error.message);
  for (const r of data ?? []) {
    const t = (r.tags ?? {}) as Record<string, unknown>;
    console.log("═".repeat(72));
    console.log(`#${r.id} пост ${r.channel_msg_id} вышел ${r.published_at}`);
    console.log(`источник: ${r.source} ${r.source_id}\n  ${r.source_url}\n  картинка: ${r.image_url}`);
    console.log(`заголовок архива: ${r.raw_title}`);
    console.log(`описание архива (${r.raw_lang}): ${r.raw_desc}`);
    console.log(`год: ${r.year}; место: ${r.place}; лицензия: ${r.license}; автор: ${r.attribution}`);
    console.log(`справки: предмет «${t.subject_wiki ?? "-"}», событие «${t.event_wiki ?? "-"}»`);
    console.log(`ПОСТ:\n${r.caption_html}`);
  }
}

main().catch((err) => {
  console.error("отчёт упал:", err);
  process.exit(1);
});
