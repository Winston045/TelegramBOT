/**
 * Этап 5 - раз в сутки отдать свежих кандидатов редакторам.
 *
 * Берёт из candidates status='new' по убыванию score, прогоняет через
 * балансир тегов, шлёт карточки в групповой чат и помечает shown.
 */
import { loadConfig } from "../src/config.js";
import { getDb } from "../src/db.js";
import { env } from "../src/env.js";
import { pickBalanced } from "../src/balance.js";
import { rank, type PlanCandidate } from "../src/plan.js";
import { buildServiceLine } from "../src/service_line.js";
import { FEED_RUBRICS } from "../src/feed.js";
import { loadTopicIndex, NO_TOPICS } from "../src/topic-index.js";
import { rubricOf } from "../src/rubrics.js";
import { isDeadImageError, sendMessageHtml, sendPhotoHtml } from "../src/telegram.js";
import { visibleLength, CAPTION_LIMIT } from "../src/validate.js";
import { heartbeatError, heartbeatOk } from "../src/heartbeat.js";
import { rememberEphemeral } from "../src/tidy.js";

/** Подсказка под карточкой: что будет без действий. */
const CARD_HINT = "<i>В очереди автопостинга</i>";

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

/** --limit 3 - переопределить число карточек (по умолчанию daily_candidates). */
function limitArg(): number | undefined {
  const i = process.argv.indexOf("--limit");
  if (i === -1) return undefined;
  const n = Number(process.argv[i + 1]);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

async function recentSubjectCounts(): Promise<Map<string, number>> {
  const weekAgo = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
  const { data, error } = await getDb()
    .from("candidates")
    .select("tags")
    .gte("shown_at", weekAgo);
  if (error) throw new Error(`чтение недавних тегов: ${error.message}`);

  const counts = new Map<string, number>();
  for (const row of data) {
    const subject = (row.tags as { subject?: string } | null)?.subject;
    if (subject) counts.set(subject, (counts.get(subject) ?? 0) + 1);
  }
  return counts;
}

async function main() {
  const cfg = loadConfig();
  const db = getDb();

  const { data: fresh, error } = await db
    .from("candidates")
    .select("id, source, image_url, caption_html, quote_kind, tags, score, attribution")
    .eq("status", "new")
    .not("caption_html", "is", null)
    .order("score", { ascending: false });
  if (error) throw new Error(`чтение кандидатов: ${error.message}`);

  // карточки сортируем тем же рангом, что и очередь публикации: скидка
  // старым эпохам и статике, фора цвету - иначе чат видит другой отбор
  const ordered = [...fresh].sort(
    (a, b) => rank(b as PlanCandidate) - rank(a as PlanCandidate),
  );
  // тема - не дважды за партию (src/topics.ts): 08.12 в чат пришли пять
  // карточек детей Биафры подряд. Отсеиваем до балансира - партия
  // добирается из остальных кандидатов
  const topicIndex = await loadTopicIndex(db).catch(() => NO_TOPICS);
  const batchTopics = new Set<string>();
  const distinct = ordered.filter((c) => {
    const t = topicIndex.of(c);
    if (t.some((k) => batchTopics.has(k))) return false;
    for (const k of t) batchTopics.add(k);
    return true;
  });
  const picked = pickBalanced(
    distinct,
    await recentSubjectCounts(),
    limitArg() ?? cfg.collect.daily_candidates,
    cfg.balance.max_same_tag_per_week,
  );
  console.log(`кандидатов new: ${fresh.length}, после балансира: ${picked.length}`);

  let sent = 0;
  for (const c of picked) {
    const tags = c.tags as { rubric?: string; feed?: string } | null;
    const serviceLine = buildServiceLine(
      c,
      FEED_RUBRICS.find((r) => r.key === tags?.feed)?.label ?? rubricOf(tags?.rubric)?.title,
    );
    // модель 15.11: одобрять не нужно - карточка уже в очереди и выйдет
    // сама; человек только удаляет лишнее или выпускает раньше
    const withService = `${c.caption_html}\n\n${serviceLine}\n${CARD_HINT}`;
    const buttons = {
      inline_keyboard: [
        [
          { text: "Опубликовать сейчас", callback_data: `now:${c.id}` },
          { text: "На время", callback_data: `re:${c.id}` },
        ],
        [
          { text: "Следующим", callback_data: `ok:${c.id}` },
          { text: "Удалить", callback_data: `skip:${c.id}` },
        ],
      ],
    };

    try {
      // служебная строка едет в той же подписи; если вдруг не влезает -
      // отдельным ответом на карточку
      const sentIds: number[] = [];
      if (visibleLength(withService) <= CAPTION_LIMIT) {
        sentIds.push(await sendPhotoHtml(env.editorsChatId, c.image_url, withService, buttons));
      } else {
        sentIds.push(await sendPhotoHtml(env.editorsChatId, c.image_url, c.caption_html, buttons));
        sentIds.push(await sendMessageHtml(env.editorsChatId, serviceLine));
      }
      // редакция 02.12: карточки копились в чате - теперь они живут по той
      // же настройке автоочистки, что меню (/tidy: 1, 6 или 24 часа; выкл -
      // остаются). Пост при этом остаётся в резерве и выйдет как обычно
      for (const id of sentIds) await rememberEphemeral(db, env.editorsChatId, id).catch(() => undefined);
    } catch (err) {
      const msg = (err as Error).message;
      // мёртвая ссылка у архива - бракуем сразу, иначе карточка будет
      // занимать место в каждой партии и никогда не отправится
      if (isDeadImageError(msg)) {
        await db.from("candidates").update({ status: "failed" }).eq("id", c.id);
        console.warn(`  карточка #${c.id}: архив не отдаёт фото, помечена браком - ${msg}`);
        console.warn(`    ссылка: ${c.image_url}`);
      } else {
        console.warn(`  карточка #${c.id} не отправилась: ${msg}`);
      }
      continue;
    }

    // только из new: пока карточка отправлялась (до 45 с на фото), этот же
    // кадр мог уйти в канал автопостингом - без условия пометка вернула
    // бы опубликованный пост в резерв, и он вышел бы второй раз
    const { error: updErr } = await db
      .from("candidates")
      .update({ status: "shown", shown_at: new Date().toISOString() })
      .eq("id", c.id)
      .eq("status", "new");
    if (updErr) throw new Error(`пометка shown #${c.id}: ${updErr.message}`);

    sent++;
    await sleep(1500); // бережём лимиты бота
  }

  console.log(`отправлено карточек: ${sent}`);
  await heartbeatOk("collector");
}

main().catch(async (err) => {
  console.error("отправка редакторам упала:", err);
  try {
    await heartbeatError("collector", String(err));
  } catch {
    // база недоступна - heartbeat-проверка увидит устаревший last_ok
  }
  process.exit(1);
});
