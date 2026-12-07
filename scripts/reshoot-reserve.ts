/**
 * Чистка резерва от «снимков снимков» (src/reshoot.ts), редакция 07.12:
 * «никаких фотографий фотографий».
 *
 * Каждый неопубликованный пост с подписью смотрит модель: если фотография
 * в кадре видна как предмет (отпечаток в руке, альбом, рамка, витрина,
 * экран, карточка на подложке) - пост снимается из резерва
 * (status rejected, tags.gate = reshoot). Проверенный кадр получает
 * tags.reshoot_checked и при следующем прогоне пропускается. Сбой
 * Gemini или недоступная картинка - кадр ждёт следующего раза.
 *
 *   npx tsx scripts/reshoot-reserve.ts [--apply] [--limit 200]
 */
import { getDb } from "../src/db.js";
import { retryAfterMs } from "../src/hostguard.js";
import { isReshoot } from "../src/reshoot.js";
import { WIKIMEDIA_UA } from "../src/wiki.js";

const RESERVE = ["new", "shown", "approved"];

async function fetchImage(url: string): Promise<Buffer | undefined> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(url, {
      headers: { "user-agent": WIKIMEDIA_UA, accept: "image/*" },
      signal: AbortSignal.timeout(60_000),
    }).catch(() => undefined);
    if (res?.ok) return Buffer.from(await res.arrayBuffer());
    if (res?.status !== 429) return undefined;
    await new Promise((ok) => setTimeout(ok, Math.min(retryAfterMs(res.headers.get("retry-after")), 120_000)));
  }
  return undefined;
}

async function main() {
  const apply = process.argv.includes("--apply");
  const li = process.argv.indexOf("--limit");
  const limit = li >= 0 ? Number(process.argv[li + 1]) || 200 : 200;
  const db = getDb();
  const { data, error } = await db
    .from("candidates")
    .select("id, status, image_url, caption_html, tags, scheduled_at, score")
    .in("status", RESERVE)
    .not("caption_html", "is", null)
    .limit(1000);
  if (error) throw new Error(error.message);
  // ближайшие к выходу - первыми
  const rank = (r: { status: string; scheduled_at: string | null }) =>
    (r.status === "approved" ? 0 : 2) + (r.scheduled_at ? 0 : 1);
  const todo = (data ?? [])
    .filter((r) => !(r.tags as Record<string, unknown> | null)?.reshoot_checked)
    .sort((a, b) => rank(a) - rank(b) || (b.score ?? 0) - (a.score ?? 0))
    .slice(0, limit);
  console.log(`резерв: ${data?.length ?? 0}, к проверке: ${todo.length}${apply ? "" : " (пробный прогон)"}`);

  let dropped = 0;
  let kept = 0;
  let failed = 0;
  for (const r of todo) {
    const image = r.image_url ? await fetchImage(r.image_url) : undefined;
    if (!image) {
      failed++;
      console.log(`  #${r.id}: картинка недоступна`);
      continue;
    }
    let verdict: { reshoot: boolean; why: string };
    try {
      verdict = await isReshoot(image);
    } catch (err) {
      failed++;
      console.log(`  #${r.id}: модель не ответила (${(err as Error).message.slice(0, 120)})`);
      if (/квота|quota/i.test((err as Error).message)) break;
      continue;
    }
    const tags = (r.tags ?? {}) as Record<string, unknown>;
    const title = (r.caption_html ?? "").replace(/<[^>]+>/g, "").split("\n")[0]!.slice(0, 70);
    if (verdict.reshoot) {
      dropped++;
      console.log(`  СНЯТ #${r.id} (${verdict.why}): ${title}`);
      if (apply) {
        const { error: e } = await db
          .from("candidates")
          .update({ status: "rejected", tags: { ...tags, gate: "reshoot", reshoot_why: verdict.why, reshoot_checked: true } })
          .eq("id", r.id);
        if (e) console.log(`  #${r.id}: запись не удалась: ${e.message}`);
      }
    } else {
      kept++;
      if (apply) {
        await db.from("candidates").update({ tags: { ...tags, reshoot_checked: true } }).eq("id", r.id);
      }
    }
  }
  console.log(`итог: снято ${dropped}, оставлено ${kept}, не проверено ${failed}`);
}

main().catch((err) => {
  console.error("проверка снимков снимков упала:", err);
  process.exit(1);
});
