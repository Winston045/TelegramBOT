/**
 * Ручная правка подписи поста - в базе и, если пост вышел, в канале.
 * Текст лежит файлом в репозитории (.github/captions/<id>.html), чтобы
 * правка была видна в истории.
 *
 *   npx tsx scripts/set-caption.ts --id 996 --file .github/captions/996.html
 */
import { readFileSync } from "node:fs";
import { getDb } from "../src/db.js";
import { env } from "../src/env.js";
import { getTelegram } from "../src/telegram.js";

async function main() {
  const arg = (name: string) => {
    const i = process.argv.indexOf(name);
    return i >= 0 ? process.argv[i + 1] : undefined;
  };
  const id = Number(arg("--id"));
  const file = arg("--file");
  if (!Number.isFinite(id) || id <= 0 || !file) throw new Error("нужны --id и --file");
  const html = readFileSync(file, "utf8").trim();
  if (!html || !/[а-яё]/i.test(html)) throw new Error(`${file}: пустой или не текст подписи`);
  const db = getDb();
  const { data, error } = await db
    .from("candidates")
    .select("id, status, caption_html, channel_msg_id")
    .eq("id", id)
    .maybeSingle();
  if (error || !data) throw new Error(`#${id}: ${error?.message ?? "не найден"}`);
  console.log(`#${id} [${data.status}] БЫЛО:\n${data.caption_html}\n\nСТАЛО:\n${html}`);
  if (data.status === "published" && data.channel_msg_id) {
    await getTelegram().editMessageCaption(env.channelId, data.channel_msg_id, { caption: html, parse_mode: "HTML" });
    console.log(`канал: пост ${data.channel_msg_id} исправлен`);
  }
  const { error: e } = await db.from("candidates").update({ caption_html: html }).eq("id", id);
  if (e) throw new Error(`база: ${e.message}`);
  console.log("база: записано");
}

main().catch((err) => {
  console.error("правка подписи упала:", err);
  process.exit(1);
});
