/**
 * Недостоверный пост - из канала, семейные вклады - из резерва.
 *
 * Пост 7292 (29.11): семейное фото из Europeana 1914-1918 с припиской
 * родственника вышло как «семейный портрет немецкого солдата... младенец
 * будет раздавлен танком» - ничего из этого архив не сообщал. Пост
 * удаляется из канала и помечается удалённым редакцией (вкус учится на
 * таких удалениях), из резерва снимаются все такие же частные вклады.
 * Освободившийся слот публикатор заполнит сам: он сверяет число вышедших
 * за день с расписанием.
 *
 *   npx tsx scripts/fact-cleanup.ts --msg 7292 [--apply]
 */
import { getDb } from "../src/db.js";
import { env } from "../src/env.js";
import { getTelegram } from "../src/telegram.js";
import { isPrivateContribution } from "../src/sources/europeana.js";

const RESERVE = ["new", "shown", "approved"];

async function main() {
  const apply = process.argv.includes("--apply");
  const msg = Number(process.argv[process.argv.indexOf("--msg") + 1]);
  const db = getDb();

  if (Number.isFinite(msg) && msg > 0) {
    const { data } = await db
      .from("candidates")
      .select("id, status, caption_html, tags")
      .eq("channel_msg_id", msg)
      .maybeSingle();
    if (!data) console.log(`пост ${msg}: в базе не найден`);
    else if (data.status !== "published") console.log(`пост ${msg} (#${data.id}): статус ${data.status} - не трогаю`);
    else {
      console.log(`пост ${msg} (#${data.id}):\n${data.caption_html}`);
      if (apply) {
        await getTelegram().deleteMessage(env.channelId, msg);
        console.log("  удалён из канала");
        const { error } = await db
          .from("candidates")
          .update({
            status: "rejected",
            tags: { ...(data.tags ?? {}), editor: "delete_published", editor_at: new Date().toISOString(), editor_why: "недостоверно" },
          })
          .eq("id", data.id)
          .eq("status", "published");
        console.log(error ? `  ! база: ${error.message}` : "  в базе - удалён редакцией; слот заполнит публикатор");
      }
    }
  }

  const { data: rows, error } = await db
    .from("candidates")
    .select("id, status, source_id, attribution, caption_html, channel_msg_id, tags")
    .eq("source", "europeana")
    .in("status", [...RESERVE, "published"]);
  if (error) throw new Error(error.message);
  const provider = (a: string | null) => (a ?? "").split(" / ")[0] ?? "";
  const priv = (rows ?? []).filter((r) => isPrivateContribution(r.source_id, provider(r.attribution)));
  const reserve = priv.filter((r) => RESERVE.includes(r.status));
  const published = priv.filter((r) => r.status === "published");
  console.log(`\nчастные вклады Europeana 1914-1918: в резерве ${reserve.length}, вышло ${published.length}`);
  for (const r of published) console.log(`  вышел: пост ${r.channel_msg_id} (#${r.id}) ${(r.caption_html ?? "").split("\n")[0]}`);
  for (const r of reserve) {
    console.log(`  резерв #${r.id}: ${(r.caption_html ?? "").split("\n")[0]}`);
    if (!apply) continue;
    const { error: upErr } = await db
      .from("candidates")
      .update({ status: "rejected", tags: { ...(r.tags ?? {}), gate: "private_contrib" } })
      .eq("id", r.id)
      .in("status", RESERVE);
    console.log(upErr ? `    ! ${upErr.message}` : "    снят");
  }
}

main().catch((err) => {
  console.error("сбой:", err);
  process.exit(1);
});
