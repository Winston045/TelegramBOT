/**
 * Утренняя сводка в чат редакторов: сегодня, неделя, сбор.
 * Запускается в конце ежедневного воркфлоу, после отправки карточек.
 */
import { loadConfig } from "../src/config.js";
import { getDb } from "../src/db.js";
import { env } from "../src/env.js";
import { sendMessageHtml } from "../src/telegram.js";
import { countPublishedToday, slotsPassed } from "../src/schedule.js";
import { loadBoolSetting, loadPublishTimes, loadSetting } from "../src/settings.js";
import { nationLabel, postNation, RESERVE_TTL_DAYS } from "../src/plan.js";
import { plural } from "../src/menu.js";
import { FEED_RUBRICS, feedDeficits, feedOf, normalizeFeedMode, weeklyTargets } from "../src/feed.js";
import { readFileSync } from "node:fs";

/** Версия из package.json - чтобы подпись в сводке не рассинхронилась. */
function botVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    return typeof pkg.version === "string" ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function moscow(iso: string | null): string {
  if (!iso) return "давно";
  return new Intl.DateTimeFormat("ru-RU", {
    timeZone: "Europe/Moscow",
    day: "numeric",
    month: "long",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(iso));
}

async function main() {
  const cfg = loadConfig();
  const db = getDb();
  const now = new Date();
  const tz = cfg.publish.timezone;

  // модель 15.11: одобрять не нужно - всё неудалённое уже в очереди.
  // Считаем только то, что публикатор реально возьмёт: не старше срока
  // годности или с назначенным временем
  const freshSince = new Date(now.getTime() - RESERVE_TTL_DAYS * 24 * 3600 * 1000).toISOString();
  const { count: newCards } = await db
    .from("candidates")
    .select("id", { count: "exact", head: true })
    .eq("status", "new")
    .not("caption_html", "is", null);
  const { count: scheduledCount } = await db
    .from("candidates")
    .select("id", { count: "exact", head: true })
    .eq("status", "approved")
    .not("scheduled_at", "is", null);
  const queued = scheduledCount ?? 0;

  const twoDaysAgo = new Date(now.getTime() - 48 * 3600 * 1000).toISOString();
  const { data: recent } = await db
    .from("candidates")
    .select("published_at")
    .eq("status", "published")
    .gte("published_at", twoDaysAgo);
  const publishedToday = countPublishedToday(
    (recent ?? []).map((r) => r.published_at),
    now,
    tz,
  );

  const { data: hb } = await db
    .from("heartbeats")
    .select("last_ok, last_error")
    .eq("job", "collector")
    .maybeSingle();

  // какие слоты сегодня ещё впереди (расписание из бота важнее config.yaml)
  const times = await loadPublishTimes(cfg.publish.times);
  const passed = slotsPassed(now, times, tz);
  const slotsLeft = times.slice(passed);
  // при включённом автопостинге слоты закрывает и резерв, а не только
  // одобренное - иначе сводка пугает «нечего публиковать» на полном резерве
  const autoPublish = await loadBoolSetting("auto_publish", cfg.publish.auto_publish);
  const { count: reserve } = await db
    .from("candidates")
    .select("id", { count: "exact", head: true })
    .in("status", ["new", "shown", "approved"])
    .is("scheduled_at", null)
    .not("caption_html", "is", null)
    .gte("created_at", freshSince);
  const available = queued + (autoPublish ? (reserve ?? 0) : 0);
  const willGo = Math.min(available, slotsLeft.length);

  // неделя: страны и рубрики против нормы. Редакция 2.0 («отчёты
  // слишком мусорные»): без внутренних ключей архивов и эпох, только то,
  // по чему видно перекос, и только человеческими словами
  const weekAgo = new Date(now.getTime() - 7 * 24 * 3600 * 1000).toISOString();
  const { data: week } = await db
    .from("candidates")
    .select("attribution, source, tags, caption_html")
    .eq("status", "published")
    .gte("published_at", weekAgo);
  const weekRows = week ?? [];
  const nationCounts = new Map<string, number>();
  for (const r of weekRows) {
    const n = postNation(r as { caption_html?: string | null; attribution?: string | null; source?: string | null });
    if (n) nationCounts.set(n, (nationCounts.get(n) ?? 0) + 1);
  }
  const nationsLine = [...nationCounts.entries()]
    .sort((x, y) => y[1] - x[1])
    .slice(0, 5)
    .map(([k, n]) => `${nationLabel(k)} ${n}`)
    .join(", ");

  const feedMode = normalizeFeedMode(await loadSetting("feed_mode"));
  const { data: reserveRows } = await db
    .from("candidates")
    .select("tags")
    .in("status", ["new", "shown"])
    .not("caption_html", "is", null)
    .gte("created_at", freshSince);
  const perWeek = times.length * 7;
  const targets = weeklyTargets(perWeek);
  const weekFeeds = new Map<string, number>();
  for (const r of weekRows) {
    const f = feedOf(r as { tags?: { feed?: string } | null });
    weekFeeds.set(f, (weekFeeds.get(f) ?? 0) + 1);
  }
  // недобор - рубрики, которых вышло меньше нормы хотя бы на один пост
  const behind = FEED_RUBRICS.filter((r) => (targets.get(r.key) ?? 0) - (weekFeeds.get(r.key) ?? 0) >= 1).map(
    (r) => `${r.label} ${weekFeeds.get(r.key) ?? 0}/${Math.round(targets.get(r.key) ?? 0)}`,
  );
  const stock = feedDeficits((reserveRows ?? []) as Array<{ tags?: { feed?: string } | null }>, perWeek);
  const hungry = stock.filter((s) => s.stock === 0 && s.need >= 1).map((s) => s.label);
  const verified = (reserveRows ?? []).filter(
    (r) => (r.tags as { verified?: string } | null)?.verified,
  ).length;

  const days = Math.floor(available / Math.max(1, times.length));
  const today = new Intl.DateTimeFormat("ru-RU", { timeZone: tz, day: "numeric", month: "long" }).format(now);
  const lines: string[] = [`<b>Утро, ${today}</b>`, ""];

  lines.push("<b>Сегодня</b>");
  if (willGo > 0) {
    lines.push(`Выйдут: ${slotsLeft.slice(0, willGo).join(", ")}`);
  } else if (available === 0) {
    lines.push("Выйдут: нечего − нужен сбор");
  } else {
    lines.push(`Выйдут: завтра с ${times[0]}`);
  }
  if (publishedToday) lines.push(`Уже вышло: ${publishedToday}`);
  lines.push(`Готово к выходу: ${available}, запас ${days} дн.`);
  if (!autoPublish) lines.push("Автопостинг: выкл");
  if (newCards) lines.push(`Новых карточек: ${newCards}`);

  lines.push("", `<b>Неделя</b> − ${weekRows.length} ${plural(weekRows.length, "пост", "поста", "постов")}`);
  if (weekRows.length) {
    if (nationsLine) lines.push(`Страны: ${nationsLine}`);
    if (feedMode === "off") {
      lines.push("Сетка рубрик: выкл");
    } else {
      lines.push(behind.length ? `Недобор: ${behind.join(", ")}` : "Рубрики: норма выполнена");
    }
  }
  if (hungry.length) lines.push(`Нет в резерве: ${hungry.join(", ")}`);

  lines.push("", "<b>Сбор</b>");
  lines.push(`Последний: ${moscow(hb?.last_ok ?? null)}${hb?.last_error ? ", с ошибкой" : ""}`);
  lines.push(`Сверка фактов: ${verified} из ${(reserveRows ?? []).length}`);

  lines.push("", `<i>Бот ${botVersion()}</i>`);

  await sendMessageHtml(env.editorsChatId, lines.join("\n"));
  console.log("сводка отправлена");
}

main().catch((err) => {
  console.error("сводка упала:", err);
  process.exit(1);
});
