/**
 * Сверка уже вышедших постов (src/verify.ts) - по снимку, метаданным и
 * справкам, как резерв. Без --apply только показывает; с --apply
 * вычёркивает неподтверждённое и правит пост в канале. Пост с
 * неподтверждённой сутью не трогается - он печатается для человека.
 *
 *   npx tsx scripts/verify-published.ts --msg 7363,7364 [--apply]
 *   npx tsx scripts/verify-published.ts --last 10 [--apply]
 *   npx tsx scripts/verify-published.ts --msg 7359 --inject "ложная фраза"
 *     (проверка строгости: фраза подмешивается в первую цитату, правок нет)
 */
import { loadConfig } from "../src/config.js";
import { getDb } from "../src/db.js";
import { env } from "../src/env.js";
import { retryAfterMs } from "../src/hostguard.js";
import { verifyContext } from "../src/pipeline.js";
import type { RawItem } from "../src/sources/types.js";
import { getTelegram } from "../src/telegram.js";
import { validateCaption } from "../src/validate.js";
import { verifyPost } from "../src/verify.js";
import { WIKIMEDIA_UA } from "../src/wiki.js";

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

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

async function main() {
  const inject = arg("--inject");
  // подмешанная выдумка - только для проверки строгости, в канал не пишем
  const apply = process.argv.includes("--apply") && !inject;
  const msgs = (arg("--msg") ?? "").split(",").map(Number).filter((n) => n > 0);
  const last = Number(arg("--last") ?? 0);
  const cfg = loadConfig();
  const db = getDb();
  const base = db
    .from("candidates")
    .select("id, source, source_id, source_url, image_url, raw_title, raw_desc, raw_lang, year, place, license, attribution, caption_html, tags, channel_msg_id")
    .eq("status", "published")
    .not("channel_msg_id", "is", null);
  const { data, error } = msgs.length
    ? await base.in("channel_msg_id", msgs)
    : await base.order("published_at", { ascending: false }).limit(last || 5);
  if (error) throw new Error(error.message);
  const tally = { ok: 0, fixed: 0, block: 0, unsure: 0 };
  for (const r of data ?? []) {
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
    if (inject) r.caption_html = (r.caption_html ?? "").replace("</blockquote>", ` ${inject}</blockquote>`);
    console.log("═".repeat(72));
    console.log(`пост ${r.channel_msg_id} (#${r.id})\n  ${plain(r.caption_html ?? "")}`);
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
      if (v.verdict === "block") {
        console.log(`  СУТЬ НЕ ПОДТВЕРЖДЕНА: ${v.why} - нужен человек`);
        continue;
      }
      if (v.verdict === "unsure") {
        console.log("  ответ сверки не годится - пост как был");
        continue;
      }
      if (v.verdict === "ok") {
        console.log("  подтверждено");
        continue;
      }
      if (!validateCaption(v.html, { ...item, context }).ok) {
        console.log("  после вычёркивания подпись не проходит проверку - пост как был");
        continue;
      }
      console.log(`  СТАЛО:\n  ${plain(v.html)}`);
      if (apply) {
        await getTelegram().editMessageCaption(env.channelId, r.channel_msg_id!, { caption: v.html, parse_mode: "HTML" });
        await db
          .from("candidates")
          .update({ caption_html: v.html, tags: { ...tags, verify_removed: v.removed, verify_before: r.caption_html } })
          .eq("id", r.id);
        console.log("  исправлено в канале");
      }
    } catch (err) {
      console.log(`  сверка не прошла: ${(err as Error).message.slice(0, 160)}`);
    }
  }
  console.log(`итог: подтверждено ${tally.ok}, исправлено ${tally.fixed}, суть под вопросом ${tally.block}, не годится ${tally.unsure}`);
}

main().catch((err) => {
  console.error("сверка вышедших упала:", err);
  process.exit(1);
});
