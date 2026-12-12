/**
 * Снять из резерва все посты архива (по подстроке атрибуции) и показать
 * вышедшие посты этого архива в канале - удаление из канала необратимо,
 * его решает человек.
 *
 *   npx tsx scripts/purge-archive.ts --attr "Anefo,Нацархив Нидерландов,Nationaal Archief" [--apply] [--channel]
 *   --channel - удалить и вышедшие посты из канала (только с --apply)
 */
import { getDb } from "../src/db.js";
import { env } from "../src/env.js";
import { getTelegram } from "../src/telegram.js";

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

async function main() {
  const apply = process.argv.includes("--apply");
  const channel = process.argv.includes("--channel");
  const pats = (arg("--attr") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!pats.length) throw new Error("нужен --attr");
  const db = getDb();
  const or = pats.map((p) => `attribution.ilike.%${p}%`).join(",");
  const { data, error } = await db
    .from("candidates")
    .select("id, status, attribution, caption_html, channel_msg_id, published_at, tags")
    .or(or)
    .in("status", ["new", "shown", "approved", "published"])
    .order("id");
  if (error) throw new Error(error.message);
  const title = (h: string | null) => (h ?? "").replace(/<[^>]+>/g, "").split("\n")[0]!.slice(0, 90);
  const reserve = (data ?? []).filter((r) => r.status !== "published");
  const published = (data ?? []).filter((r) => r.status === "published");
  console.log(`резерв: ${reserve.length}${apply ? " - снимаю" : ""}`);
  for (const r of reserve) {
    console.log(`  #${r.id} [${r.status}] ${title(r.caption_html)}`);
    if (apply) {
      const tags = { ...((r.tags ?? {}) as Record<string, unknown>), gate: "archive_off" };
      await db.from("candidates").update({ status: "rejected", tags }).eq("id", r.id);
    }
  }
  console.log(`вышло в канал: ${published.length}${apply && channel ? " - удаляю из канала" : ""}`);
  for (const r of published) {
    console.log(`  пост ${r.channel_msg_id} (#${r.id}, ${String(r.published_at).slice(0, 10)}) ${title(r.caption_html)}`);
    if (apply && channel && r.channel_msg_id) {
      try {
        await getTelegram().deleteMessage(env.channelId, r.channel_msg_id);
        const tags = { ...((r.tags ?? {}) as Record<string, unknown>), editor: "delete_published", gate: "archive_off" };
        await db.from("candidates").update({ status: "rejected", tags }).eq("id", r.id);
        console.log("    удалён");
      } catch (err) {
        console.log(`    не удалён: ${(err as Error).message.slice(0, 120)}`);
      }
      await new Promise((ok) => setTimeout(ok, 1200));
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
