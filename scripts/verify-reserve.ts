/**
 * Сверка резерва с источниками (src/verify.ts), редакция 29.11.
 *
 * Каждый неопубликованный пост сверяется с метаданными архива, справками и
 * самим снимком: неподтверждённое вычёркивается, пост с неподтверждённой
 * сутью снимается из резерва (status rejected, tags.gate = unverified).
 * Сверенный кадр получает tags.verified - повторный прогон его пропускает.
 * Сбой или занятость Gemini - кадр остаётся как был и ждёт следующего раза.
 *
 *   npx tsx scripts/verify-reserve.ts [--apply] [--limit 60]
 */
import { loadConfig } from "../src/config.js";
import { getDb } from "../src/db.js";
import { retryAfterMs } from "../src/hostguard.js";
import { verifyContext } from "../src/pipeline.js";
import type { RawItem } from "../src/sources/types.js";
import { validateCaption } from "../src/validate.js";
import { VERIFY_MARK, verifyPost } from "../src/verify.js";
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

const plain = (html: string) =>
  html.replace(/<blockquote[^>]*>/g, "\n  » ").replace(/<[^>]+>/g, "").replace(/\n{2,}[^\n]*$/, "").trim();

async function main() {
  const apply = process.argv.includes("--apply");
  const li = process.argv.indexOf("--limit");
  const limit = li >= 0 ? Number(process.argv[li + 1]) || 60 : 60;
  const cfg = loadConfig();
  const db = getDb();
  const { data, error } = await db
    .from("candidates")
    .select("id, status, source, source_id, source_url, image_url, raw_title, raw_desc, raw_lang, year, place, license, attribution, caption_html, tags, scheduled_at, score")
    .in("status", RESERVE)
    .not("caption_html", "is", null)
    .order("score", { ascending: false })
    .limit(400);
  if (error) throw new Error(error.message);
  // ближайшие к выходу - первыми: одобренные, с назначенным временем, потом по оценке
  const rank = (r: { status: string; scheduled_at: string | null }) =>
    (r.status === "approved" ? 0 : 2) + (r.scheduled_at ? 0 : 1);
  const todo = (data ?? [])
    .filter((r) => (r.tags as Record<string, unknown> | null)?.verified !== VERIFY_MARK)
    .sort((a, b) => rank(a) - rank(b) || String(a.scheduled_at ?? "").localeCompare(String(b.scheduled_at ?? "")));
  console.log(`резерв: ${data?.length ?? 0}, не сверено: ${todo.length}, сверяю до ${limit}`);

  const tally = { ok: 0, fixed: 0, block: 0, unsure: 0, failed: 0 };
  for (const r of todo.slice(0, limit)) {
    const tags = (r.tags ?? {}) as Record<string, unknown>;
    const item: RawItem = {
      sourceId: r.source_id,
      sourceUrl: r.source_url,
      imageUrl: r.image_url,
      title: r.raw_title ?? undefined,
      description: r.raw_desc ?? undefined,
      lang: r.raw_lang ?? "en",
      year: r.year ?? undefined,
      place: r.place ?? undefined,
      license: r.license ?? "PD",
      attribution: r.attribution ?? undefined,
    };
    console.log("═".repeat(72));
    console.log(`#${r.id} [${r.source}] ${r.status}${r.scheduled_at ? ` на ${r.scheduled_at}` : ""}`);
    console.log(`источник: ${(r.raw_title ?? "").slice(0, 120)}\n  ${(r.raw_desc ?? "").replace(/\s+/g, " ").slice(0, 400)}`);
    console.log(`БЫЛО:\n  ${plain(r.caption_html!)}`);
    try {
      // справки + подробности из полных статей (pipeline.ts: verifyContext)
      const context = await verifyContext(
        { subject_wiki: tags.subject_wiki as string | undefined, event_wiki: tags.event_wiki as string | undefined },
        item,
        r.caption_html!,
      );
      const image = await fetchImage(r.image_url);
      if (!image) console.log("  снимок не скачался - сверка только по тексту источников");
      const v = await verifyPost(item, r.caption_html!, cfg, context, image);
      tally[v.verdict]++;
      if (v.removed.length) console.log(`  вычеркнуто:\n    - ${v.removed.join("\n    - ")}`);
      if (v.verdict === "unsure") {
        console.log("  ответ сверки не годится (дописала своё) - пост как был, повторю позже");
        continue;
      }
      if (v.verdict === "block") {
        console.log(`  СУТЬ НЕ ПОДТВЕРЖДЕНА: ${v.why} - снимаю из резерва`);
        if (apply) {
          const { error: e } = await db
            .from("candidates")
            .update({ status: "rejected", tags: { ...tags, gate: "unverified", verify_why: v.why, verified: VERIFY_MARK } })
            .eq("id", r.id)
            .in("status", RESERVE);
          if (e) console.log(`  ! ${e.message}`);
        }
        continue;
      }
      let html = v.html;
      if (v.verdict === "fixed") {
        console.log(`СТАЛО:\n  ${plain(html)}`);
        const check = validateCaption(html, { ...item, context });
        if (!check.ok) {
          console.log(`  ! после вычёркивания не проходит проверку подписи (${check.reason}) - пост как был`);
          html = r.caption_html!;
          tally.fixed--;
          tally.unsure++;
          continue;
        }
      } else console.log("  подтверждено");
      if (apply) {
        const { error: e } = await db
          .from("candidates")
          .update({
            caption_html: html,
            tags: {
              ...tags,
              verified: VERIFY_MARK,
              // прежняя подпись - чтобы правку сверки можно было откатить
              ...(html !== r.caption_html ? { verify_removed: v.removed, verify_before: r.caption_html } : {}),
            },
          })
          .eq("id", r.id)
          .in("status", RESERVE);
        if (e) console.log(`  ! ${e.message}`);
      }
    } catch (err) {
      tally.failed++;
      console.log(`  сбой сверки: ${(err as Error).message} - пост как был`);
    }
    await new Promise((ok) => setTimeout(ok, 6000));
  }
  console.log(
    `\nитог: подтверждено ${tally.ok}, исправлено ${tally.fixed}, снято ${tally.block}, ` +
      `отложено ${tally.unsure + tally.failed}${apply ? "" : " (без записи)"}`,
  );
}

main().catch((err) => {
  console.error("сверка упала:", err);
  process.exit(1);
});
