/**
 * Точечный откат правок сверки (src/verify.ts) по tags.verify_before.
 *
 * 01.12: «Советские офицеры и шотландский военнослужащий в традиционном
 * килте» стало «Советский и шотландский военнослужащие в традиционном
 * килте» - вычёркивание «офицеры» поменяло смысл (килт у обоих). А у
 * Шермана на Омаха-Бич от цитаты остался обрубок «оснащен специальными
 * коробами.» - возвращается промежуточная версия с назначением коробов.
 * Вышедший пост правится и в канале. Метка сверки остаётся: повторно
 * эти посты сверка не трогает.
 *
 *   npx tsx scripts/verify-undo.ts [--apply]
 */
import { getDb } from "../src/db.js";
import { env } from "../src/env.js";
import { getTelegram } from "../src/telegram.js";

/** id → правка поверх текущей подписи; null - вернуть verify_before целиком */
const FIX: Record<number, null | [string, string]> = {
  897: null,
  846: ["оснащен специальными коробами.", "оснащен специальными коробами для преодоления глубокого брода."],
};

async function main() {
  const apply = process.argv.includes("--apply");
  const db = getDb();
  const { data, error } = await db
    .from("candidates")
    .select("id, status, caption_html, tags, channel_msg_id")
    .in("id", Object.keys(FIX).map(Number));
  if (error) throw new Error(error.message);
  for (const r of data ?? []) {
    const tags = { ...((r.tags ?? {}) as Record<string, unknown>) };
    const fix = FIX[r.id];
    let html: string | undefined;
    if (fix === null) html = typeof tags.verify_before === "string" ? tags.verify_before : undefined;
    else if (fix && r.caption_html?.includes(fix[0])) html = r.caption_html.replace(fix[0], fix[1]);
    if (!html || html === r.caption_html) {
      console.log(`#${r.id} (${r.status}): нечего возвращать`);
      continue;
    }
    console.log(`#${r.id} (${r.status})\n  сейчас:  ${r.caption_html}\n  вернуть: ${html}`);
    if (!apply) continue;
    if (r.status === "published" && r.channel_msg_id) {
      await getTelegram().editMessageCaption(env.channelId, r.channel_msg_id, { caption: html, parse_mode: "HTML" });
      console.log(`  в канале (пост ${r.channel_msg_id}) поправлено`);
    } else if (!["new", "shown", "approved"].includes(r.status)) {
      console.log("  не в резерве и не в канале - не трогаю");
      continue;
    }
    delete tags.verify_before;
    const { error: e } = await db.from("candidates").update({ caption_html: html, tags }).eq("id", r.id);
    console.log(e ? `  ! ${e.message}` : "  возвращено");
  }
}

main().catch((err) => {
  console.error("откат упал:", err);
  process.exit(1);
});
