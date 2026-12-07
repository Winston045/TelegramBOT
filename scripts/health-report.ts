/**
 * Проверка здоровья бота одним отчётом (редакция 02.12): расписание и
 * настройки, выполнены ли слоты публикации за две недели, запас резерва по
 * рубрикам, выход сбора, сверка, удаления редакции, пульс заданий.
 * Только чтение.
 *
 *   npx tsx scripts/health-report.ts [дней, по умолчанию 14]
 */
import { getDb } from "../src/db.js";
import { loadConfig } from "../src/config.js";
import { loadBoolSetting, loadPublishTimes, loadSetting } from "../src/settings.js";
import { feedOf, FEED_RUBRICS } from "../src/feed.js";
import { postNation } from "../src/plan.js";

type Row = {
  id: number;
  status: string;
  source: string;
  attribution: string | null;
  created_at: string;
  published_at: string | null;
  tags: Record<string, unknown> | null;
};

async function main() {
  const days = Number(process.argv[2]) || 14;
  const cfg = loadConfig();
  const db = getDb();
  const tz = cfg.publish.timezone;
  const day = (iso: string) => new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date(iso));
  const now = new Date();
  const since = new Date(now.getTime() - days * 86_400_000).toISOString();

  // 1. настройки
  const times = await loadPublishTimes(cfg.publish.times);
  console.log("НАСТРОЙКИ");
  console.log(`  расписание: ${times.join(", ")} (${times.length} в день, ${tz})`);
  console.log(`  автопостинг: ${(await loadBoolSetting("auto_publish", cfg.publish.auto_publish)) ? "включён" : "ВЫКЛЮЧЕН"}`);
  for (const k of ["feed_mode", "chat_ttl_hours", "publish_paused"]) console.log(`  ${k}: ${JSON.stringify(await loadSetting(k))}`);

  // 2. пульс заданий
  const { data: hb } = await db.from("heartbeats").select("*");
  console.log("\nПУЛЬС");
  for (const h of hb ?? []) console.log(`  ${h.job}: последний успех ${h.last_ok ?? "-"}${h.last_error ? `; ОШИБКА: ${String(h.last_error).slice(0, 200)}` : ""}`);

  // 3. публикации по дням
  const pageAll = async (build: (from: number) => any): Promise<Row[]> => {
    const out: Row[] = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await build(from);
      if (error) throw new Error(error.message);
      out.push(...((data ?? []) as Row[]));
      if (!data || data.length < 1000) break;
    }
    return out;
  };
  const pub = await pageAll((from) =>
    db.from("candidates").select("id, status, source, attribution, created_at, published_at, tags, caption_html")
      .eq("status", "published").gte("published_at", since).order("published_at").range(from, from + 999),
  );
  const perDay = new Map<string, number>();
  for (const r of pub) perDay.set(day(r.published_at!), (perDay.get(day(r.published_at!)) ?? 0) + 1);
  console.log(`\nПУБЛИКАЦИИ за ${days} дн. (норма ${times.length} в день)`);
  const today = day(now.toISOString());
  let short = 0;
  for (let i = days - 1; i >= 0; i--) {
    const d = day(new Date(now.getTime() - i * 86_400_000).toISOString());
    const n = perDay.get(d) ?? 0;
    const mark = d === today ? " (сегодня, идёт)" : n < times.length ? " <- НЕДОБОР" : n > times.length ? " <- больше нормы" : "";
    if (d !== today && n < times.length) short++;
    console.log(`  ${d}: ${n}${mark}`);
  }
  console.log(`  дней с недобором: ${short}`);
  const byArchive = new Map<string, number>();
  for (const r of pub) {
    const a = (r.attribution ?? r.source).split(" / ")[0]!.trim();
    byArchive.set(a, (byArchive.get(a) ?? 0) + 1);
  }
  console.log(`  архивы в ленте: ${[...byArchive].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([a, n]) => `${a} ${n}`).join(", ")}`);
  const nations = (rows: Row[]) => {
    const m = new Map<string, number>();
    for (const r of rows) {
      const n = postNation(r as never) || "?";
      m.set(n, (m.get(n) ?? 0) + 1);
    }
    return [...m].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n} (${Math.round((100 * n) / rows.length)}%)`).join(", ");
  };
  console.log(`  страны в ленте: ${nations(pub)}`);
  const byFeed = new Map<string, number>();
  for (const r of pub) byFeed.set(feedOf(r), (byFeed.get(feedOf(r)) ?? 0) + 1);
  console.log(`  рубрики в ленте: ${[...byFeed].sort((a, b) => b[1] - a[1]).map(([a, n]) => `${a} ${n}`).join(", ")}`);

  // 4. резерв
  const reserve = await pageAll((from) =>
    db.from("candidates").select("id, status, source, attribution, created_at, published_at, tags, caption_html")
      .in("status", ["new", "shown", "approved"]).not("caption_html", "is", null).range(from, from + 999),
  );
  const stock = new Map<string, number>();
  for (const r of reserve) stock.set(feedOf(r), (stock.get(feedOf(r)) ?? 0) + 1);
  const verified = reserve.filter((r) => r.tags?.verified).length;
  console.log(`\nРЕЗЕРВ: ${reserve.length} постов = ${(reserve.length / times.length).toFixed(1)} дн. ленты; сверено ${verified}, не сверено ${reserve.length - verified}`);
  console.log(`  по статусам: ${["new", "shown", "approved"].map((s) => `${s} ${reserve.filter((r) => r.status === s).length}`).join(", ")}`);
  console.log(`  страны в резерве: ${nations(reserve)}`);
  console.log(`  по рубрикам: ${FEED_RUBRICS.map((f) => `${f.key} ${stock.get(f.key) ?? 0}`).join(", ")}`);
  const oldest = reserve.map((r) => r.created_at).sort()[0];
  if (oldest) console.log(`  самый старый в резерве: ${oldest.slice(0, 10)}`);

  // 5. сбор
  const made = await pageAll((from) =>
    db.from("candidates").select("id, status, source, attribution, created_at, published_at, tags")
      .gte("created_at", new Date(now.getTime() - 7 * 86_400_000).toISOString()).range(from, from + 999),
  );
  console.log("\nСБОР за 7 дн. (новые строки: годные / отсеяно / брак)");
  const byDay = new Map<string, Row[]>();
  for (const r of made) byDay.set(day(r.created_at), [...(byDay.get(day(r.created_at)) ?? []), r]);
  for (const [d, rows] of [...byDay].sort()) {
    const ok = rows.filter((r) => r.status !== "rejected" && r.status !== "failed").length;
    const rej = rows.filter((r) => r.status === "rejected").length;
    const fail = rows.filter((r) => r.status === "failed").length;
    console.log(`  ${d}: ${ok} / ${rej} / ${fail}`);
  }
  const gates = new Map<string, number>();
  for (const r of made.filter((x) => x.status === "rejected")) {
    const g = String(r.tags?.gate ?? (r.tags?.editor ? `редакция:${r.tags.editor}` : "?"));
    gates.set(g, (gates.get(g) ?? 0) + 1);
  }
  console.log(`  причины отсева: ${[...gates].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([g, n]) => `${g} ${n}`).join(", ")}`);
  console.log(`  сверка при сборе: снято ${gates.get("unverified") ?? 0}`);

  // 6. удаления редакции
  const { data: ed } = await db
    .from("candidates")
    .select("id, tags")
    .eq("status", "rejected")
    .gte("tags->>editor_at", since);
  const how = new Map<string, number>();
  for (const r of ed ?? []) how.set(String((r.tags as Record<string, unknown>)?.editor), (how.get(String((r.tags as Record<string, unknown>)?.editor)) ?? 0) + 1);
  console.log(`\nУДАЛЕНИЯ РЕДАКЦИИ за ${days} дн.: ${(ed ?? []).length}${how.size ? ` (${[...how].map(([k, n]) => `${k} ${n}`).join(", ")})` : ""}`);
}

main().catch((err) => {
  console.error("отчёт упал:", err);
  process.exit(1);
});
