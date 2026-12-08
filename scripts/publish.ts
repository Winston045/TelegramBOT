/**
 * Этап 7 - публикатор. Крон каждые 15 минут.
 *
 * Если сегодня прошло больше слотов publish.times, чем уже опубликовано, -
 * публикуем верхний пост очереди: сообщение в канал, channel_msg_id в базу,
 * хэш в seen_hashes, подтверждение со ссылкой в чат редакторов.
 * При короткой очереди - предупреждение.
 */
import { loadConfig } from "../src/config.js";
import { getDb, loadKnownHashes } from "../src/db.js";
import { env } from "../src/env.js";
import { channelSlug } from "../src/tme.js";
import { loadTopicIndex, NO_TOPICS, type TopicIndex } from "../src/topic-index.js";
import { countPublishedToday, shouldPublishNow, slotsPassed } from "../src/schedule.js";
import { loadBoolSetting, loadPublishTimes, loadSetting } from "../src/settings.js";
import { HOME_NATION, eventKeys } from "../src/plan.js";
import {
  TASTE_DAYS,
  feedHistory,
  feedLabel,
  feedOf,
  normalizeFeedMode,
  planGrid,
  tasteKeys,
  tasteMap,
  tastePenalty,
  type FeedPost,
  type GridReason,
} from "../src/feed.js";

/** Вкус редакции по её удалениям за TASTE_DAYS дней (src/feed.ts: tasteMap). */
async function loadTaste(db: ReturnType<typeof getDb>): Promise<Map<string, number>> {
  const since = new Date(Date.now() - TASTE_DAYS * 86_400_000).toISOString();
  const { data, error } = await db
    .from("candidates")
    .select("status, caption_html, tags, attribution, source")
    .in("status", ["rejected", "published"])
    .not("caption_html", "is", null)
    .gte("created_at", since)
    .limit(2000);
  if (error) {
    console.warn(`вкус редакции не прочитан: ${error.message}`);
    return new Map();
  }
  return tasteMap(data ?? [], (r) => tasteKeys(r, archiveKey(r.attribution) || (r.source ?? "")));
}
import { isDuplicate } from "../src/dhash.js";
import {
  approvedPriority,
  EVENT_MEMORY_DAYS,
  LONG_QUOTE,
  HISTORY_WINDOW,
  RECENT_WINDOW,
  RESERVE_TTL_DAYS,
  archiveKey,
  planAuto,
  postNation,
  quoteLength,
  recentEvents,
  weekShares,
  type PlanTags,
} from "../src/plan.js";
import { escapeHtml, isPermanentSendError, sendMessageHtml, sendPhotoHtml } from "../src/telegram.js";
import { cleanupChat, rememberEphemeral } from "../src/tidy.js";
import { heartbeatError, heartbeatOk } from "../src/heartbeat.js";

/**
 * Чем жила лента последнее время: темы, эпохи, архивы, доля статики и
 * изюминок. Нужен и автопостингу, и очереди одобренных - порядок в ленте
 * решается одинаково, кто бы ни выбрал сам кадр.
 */
async function recentContext(db: ReturnType<typeof getDb>, now: Date, topics: TopicIndex = NO_TOPICS) {
  const { data: lastPosts } = await db
    .from("candidates")
    .select("tags, caption_html, attribution, source")
    .eq("status", "published")
    .order("published_at", { ascending: false })
    .limit(HISTORY_WINDOW);
  // архивы и страны помним на HISTORY_WINDOW постов, остальное - на ближних
  const history = lastPosts ?? [];
  const posts = history.slice(0, RECENT_WINDOW);

  // доли архивов за неделю: лента не должна быть «в среднем немецкой»,
  // даже если соседние посты честно чередуются
  // посты за две недели: доли считаем по последней неделе, а события
  // помним все две (EVENT_MEMORY_DAYS)
  const weekAgo = new Date(now.getTime() - 7 * 24 * 3600 * 1000).toISOString();
  const memoryStart = new Date(now.getTime() - EVENT_MEMORY_DAYS * 24 * 3600 * 1000).toISOString();
  const { data: memoryPosts } = await db
    .from("candidates")
    .select("attribution, source, tags, caption_html, published_at")
    .eq("status", "published")
    .gte("published_at", memoryStart);
  const rows = (memoryPosts ?? []) as Array<{
    attribution?: string | null;
    source?: string | null;
    tags?: PlanTags;
    caption_html?: string | null;
    published_at?: string | null;
  }>;
  // доли эпох (замер 24.08: ВМВ 70% и девятки подряд) и тем (замер
  // 15.09: infantry 30% и тройка подряд) считаются тем же счётчиком
  const shares = {
    ...weekShares(rows.filter((r) => (r.published_at ?? "") >= weekAgo)),
    weekEvents: recentEvents(rows),
  };

  // сетка рубрик (src/feed.ts) помнит две недели: рубрики, метки, события
  // темы (src/topics.ts) - вместе с событиями: одна тема не чаще раза в
  // две недели (FEED_MEMORY_DAYS), редакция 08.12 - «не подряд»
  const feedPosts: FeedPost[] = feedHistory(
    rows,
    (r) => postNation(r),
    (r) => [...eventKeys(r), ...topics.of(r)],
    (r) => archiveKey(r.attribution) || (r.source ?? ""),
  );

  return {
    feedPosts,
    subjects: posts
      .map((p) => (p.tags as { subject?: string } | null)?.subject)
      .filter((s): s is string => Boolean(s)),
    periods: posts.map((p) => (p.tags as { period?: string } | null)?.period ?? ""),
    civilian: posts.some((p) => (p.tags as { military?: boolean } | null)?.military === false),
    statics: posts.filter((p) => (p.tags as { action?: boolean } | null)?.action === false).length,
    longs: posts.filter(
      (p) => quoteLength((p as { caption_html?: string | null }).caption_html ?? null) >= LONG_QUOTE,
    ).length,
    archives: history.map(
      (p) =>
        archiveKey((p as { attribution?: string | null }).attribution) ||
        ((p as { source?: string | null }).source ?? ""),
    ),
    rubrics: posts.map((p) => (p.tags as { rubric?: string } | null)?.rubric ?? ""),
    // типы сюжетов - для сетки ленты («будни армии» раз в три поста)
    stories: history.map((p) => (p.tags as { story?: string } | null)?.story ?? ""),
    // страна поста - по тому, о ком подпись, а не по архиву
    nations: history.map((p) =>
      postNation(p as { caption_html?: string | null; attribution?: string | null; source?: string | null }),
    ),
    ...shares,
  };
}

async function main() {
  const cfg = loadConfig();
  const db = getDb();
  const now = new Date();
  // заодно подчищаем созревшие служебные сообщения (/tidy в боте)
  const cleaned = await cleanupChat(db);
  if (cleaned) console.log(`автоочистка чата: удалено ${cleaned}`);
  const tz = cfg.publish.timezone;
  // расписание, выставленное редакторами в боте, перекрывает config.yaml
  const times = await loadPublishTimes(cfg.publish.times);

  // опубликованное за последние 48 часов достаточно, чтобы посчитать «сегодня»
  const twoDaysAgo = new Date(now.getTime() - 48 * 3600 * 1000).toISOString();
  const { data: recent, error: recErr } = await db
    .from("candidates")
    .select("published_at")
    .eq("status", "published")
    .gte("published_at", twoDaysAgo);
  if (recErr) throw new Error(`чтение публикаций: ${recErr.message}`);

  const publishedToday = countPublishedToday(
    recent.map((r) => r.published_at),
    now,
    tz,
  );

  // запланированные на конкретное время публикуются, как только оно наступило,
  // вне зависимости от слотов
  const { data: due, error: dueErr } = await db
    .from("candidates")
    .select("id, image_url, image_hash, caption_html, status")
    .eq("status", "approved")
    .not("caption_html", "is", null)
    .not("scheduled_at", "is", null)
    .lte("scheduled_at", now.toISOString())
    .order("scheduled_at", { ascending: true })
    .limit(1);
  if (dueErr) throw new Error(`чтение запланированных: ${dueErr.message}`);

  let queue = due;
  const autoPublish = await loadBoolSetting("auto_publish", cfg.publish.auto_publish);
  let autoPicked = false;

  if (!queue?.length) {
    if (!shouldPublishNow(now, times, tz, publishedToday)) {
      console.log(`слот не наступил (сегодня опубликовано: ${publishedToday})`);
      await heartbeatOk("publisher");
      return;
    }

    // одобренные без своего времени. Порядок внутри очереди решает
    // планировщик, а не номер карточки: редактор говорит, ЧТО достойно
    // канала, а чередование архивов, эпох и тем - забота ленты. До 13.08
    // здесь стоял простой order by id, и все правила разнообразия
    // работали только в автопостинге (живой случай 12.08: два кадра
    // Бундесархива подряд, хотя в очереди ждал британский)
    const res = await db
      .from("candidates")
      .select("id, image_url, image_hash, caption_html, score, tags, attribution, source, status, created_at")
      .eq("status", "approved")
      .not("caption_html", "is", null)
      .is("scheduled_at", null)
      // модель 15.11: одобрять не нужно, всё неудалённое уже в очереди;
      // «следующим» без времени стареет как весь резерв. Раньше старые
      // одобренные (сентябрьские плакаты США) жили вечно и выходили добором
      .gte("created_at", new Date(now.getTime() - RESERVE_TTL_DAYS * 24 * 3600 * 1000).toISOString())
      .order("id", { ascending: true })
      .limit(20);
    if (res.error) throw new Error(`чтение очереди: ${res.error.message}`);

    // хэш сверяем ещё раз прямо перед публикацией - и у резерва, и у
    // одобренных: одно фото приходит из двух источников (Commons и LOC),
    // а общий пул пускает резервную копию раньше одобренной. Сверка - по
    // ВСЕЙ таблице: одним запросом Supabase отдавал лишь первую тысячу
    // хэшей из ~4400 истории канала
    const seenHashes = await loadKnownHashes(db);
    const dropDuplicates = async <T extends { id: number; image_hash: string }>(
      rows: T[],
      kind: string,
    ): Promise<T[]> => {
      const alive: T[] = [];
      for (const cand of rows) {
        if (seenHashes.some((h) => isDuplicate(h, cand.image_hash))) {
          await db.from("candidates").update({ status: "rejected" }).eq("id", cand.id);
          console.log(`${kind}: #${cand.id} - дубликат уже вышедшего, отклонён`);
          continue;
        }
        alive.push(cand);
      }
      return alive;
    };
    const approved = await dropDuplicates(res.data ?? [], "очередь одобренных");

    // полная автоматизация (тумблер /auto в боте): резерв собранных без
    // аппрува кадров. Раньше он рассматривался, только когда одобренная
    // очередь пуста, - и правила разнообразия работали на пуле из
    // нескольких одобренных (см. APPROVED_PRIORITY). Теперь пул общий:
    // одобренный выходит первым, пока не даёт повтора
    let reserve: typeof approved = [];
    if (autoPublish) {
      const rres = await db
        .from("candidates")
        .select("id, image_url, image_hash, caption_html, score, tags, attribution, source, status, created_at")
        .in("status", ["new", "shown"])
        .not("caption_html", "is", null)
        // срок годности резерва: у старых кадров чаще мертвеет ссылка
        // архива, а оформление отстаёт от текущих правил
        .gte("created_at", new Date(now.getTime() - RESERVE_TTL_DAYS * 24 * 3600 * 1000).toISOString())
        .order("score", { ascending: false })
        // с запасом: правила событий и стран отсекают часть верхушки, и
        // при двадцати лучших слот оставался пустым при живом резерве ниже
        .limit(60);
      if (rres.error) throw new Error(`чтение кандидатов автопостинга: ${rres.error.message}`);
      // дубли выкидываем до планировщика: он решает только «что интереснее»
      reserve = await dropDuplicates(rres.data ?? [], "автопостинг");
    }

    if (approved.length || reserve.length) {
      // темы последних постов: три парома «Зибель» подряд формально разные
      // кадры, а в ленте выглядят одним и тем же - такие темы придерживаем
      const topics = await loadTopicIndex(db).catch(() => NO_TOPICS);
      const recent = await recentContext(db, now, topics);
      const approvedIds = new Set(approved.map((c) => c.id));
      const pool = [
        ...approved.map((c) => ({ ...c, priority: approvedPriority(c.created_at, now) })),
        ...reserve,
      ];
      // тот же планировщик, что показывает /queue - предпросмотр не врёт
      let fallback = false;
      // сетка рубрик (16.11): on - выбирает она, shadow - выбирает старый
      // планировщик, а сетка пишет в лог, что взяла бы (два дня сравнения)
      const feedMode = normalizeFeedMode(await loadSetting("feed_mode"));
      const gridReasons: GridReason[] = [];
      const taste = feedMode === "off" ? new Map<string, number>() : await loadTaste(db);
      if (taste.size) {
        console.log(
          `вкус редакции (штрафы по удалениям): ${[...taste].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} -${v}`).join(", ")}`,
        );
      }
      let gridFallback = false;
      const gridWith = (withTopics: boolean) =>
        planGrid(
          pool,
          recent.feedPosts,
          1,
          {
            now,
            nationOf: (c) => postNation(c),
            eventsOf: (c) => (withTopics ? [...eventKeys(c), ...topics.of(c)] : eventKeys(c)),
            homeNation: HOME_NATION,
            postsPerWeek: times.length * 7,
            onFallback: () => (gridFallback = true),
            tasteOf: (c) => tastePenalty(taste, tasteKeys(c, archiveKey(c.attribution) || (c.source ?? ""))),
            archiveOf: (c) => archiveKey(c.attribution) || (c.source ?? ""),
          },
          gridReasons,
        );
      // темы - жёсткое правило, но пустой слот хуже повтора темы: если
      // под темы не подошёл никто, выбираем без них (события остаются)
      let [gridPick] = feedMode === "off" ? [] : gridWith(true);
      if (!gridPick && feedMode !== "off" && pool.length) {
        [gridPick] = gridWith(false);
        if (gridPick) console.log("сетка: под правило тем не подошёл никто - тема повторится раньше двух недель");
      }
      const [oldPick] = feedMode === "on" ? [] : planAuto(pool, recent, 1, () => (fallback = true));
      const pick = feedMode === "on" ? gridPick : oldPick;
      if (feedMode !== "off") {
        const why = gridReasons[0]?.why ?? "под жёсткие лимиты не подошёл никто";
        console.log(
          `сетка (${feedMode === "on" ? "выбирает" : "тень"}): ` +
            (gridPick ? `#${gridPick.id} [${feedLabel(feedOf(gridPick))}] - ${why}` : `пусто - ${why}`) +
            (gridFallback ? " (мягкие правила сняты)" : ""),
        );
        if (feedMode === "shadow" && oldPick) {
          console.log(
            `старый планировщик: #${oldPick.id} [${feedLabel(feedOf(oldPick))}]` +
              (gridPick && gridPick.id === oldPick.id ? " - совпали" : " - сетка выбрала бы другой"),
          );
        }
      }
      if (fallback) {
        console.log(
          `аварийный добор: под все правила не подошёл ни один из ${pool.length} - взят лучший из допустимых`,
        );
      }
      const chosen = pick ? [...approved, ...reserve].find((c) => c.id === pick.id) : undefined;
      queue = chosen ? [chosen] : [];
      if (chosen) {
        autoPicked = !approvedIds.has(chosen.id);
        console.log(
          autoPicked
            ? `автопостинг: выбран #${chosen.id} (тема "${chosen.tags?.subject ?? "-"}")` +
                (approved.length ? ` - одобренные дали бы повтор, их ${approved.length}` : "")
            : `очередь одобренных: выбран #${chosen.id} из ${approved.length}`,
        );
      }
    } else {
      queue = [];
    }
  }

  const post = queue?.[0];
  if (!post) {
    // если очередь ждёт поста, назначенного на ближайшие сутки, - это не
    // пустая очередь. Пост на следующую пятницу молчать до пятницы не
    // разрешает: раньше любой запланированный глушил предупреждение
    const { count: future } = await db
      .from("candidates")
      .select("id", { count: "exact", head: true })
      .eq("status", "approved")
      .not("caption_html", "is", null)
      .gt("scheduled_at", now.toISOString())
      .lte("scheduled_at", new Date(now.getTime() + 24 * 3600 * 1000).toISOString());
    if (future && future > 0) {
      console.log(`слот наступил, но все ${future} в очереди ждут своего времени`);
      await heartbeatOk("publisher");
      return;
    }
    // предупреждаем один раз на слот: крон ходит каждые 15 минут, и без
    // этой защиты пустая очередь превращается в спам (живой прогон)
    const ymd = new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(now);
    const slotKey = `${ymd}:${slotsPassed(now, times, tz)}`;
    const { data: warned } = await db
      .from("settings")
      .select("value")
      .eq("key", "empty_queue_warned")
      .maybeSingle();
    if (warned?.value === slotKey) {
      console.log(`слот наступил, очередь пуста — уже предупреждали (${slotKey})`);
      await heartbeatOk("publisher");
      return;
    }
    console.log("слот наступил, но очередь пуста");
    await sendMessageHtml(
      env.editorsChatId,
      autoPublish
        ? "Слот публикации пропущен: готовых кандидатов нет совсем. Автодобор возьмётся за это сам в ближайшие часы; ускорить - /more."
        : "Слот публикации пропущен: очередь пуста. Одобрите кандидатов.",
    );
    await db.from("settings").upsert({
      key: "empty_queue_warned",
      value: slotKey,
      updated_at: new Date().toISOString(),
    });
    await heartbeatOk("publisher");
    return;
  }

  // Строку ЗАХВАТЫВАЕМ до отправки: условное обновление в published из
  // того статуса, в каком мы её прочитали. Раньше фото уходило первым, а
  // пометка - потом, и сбой базы между ними (такой был 15.10: «Project not
  // specified.») оставлял пост в очереди: через 15 минут он выходил
  // второй раз. Кнопка «Сейчас» в боте захватывает так же, поэтому и
  // гонка «бот и публикатор в одну секунду» даёт один пост, а не два
  const { data: claimed, error: claimErr } = await db
    .from("candidates")
    .update({ status: "published", published_at: new Date().toISOString() })
    .eq("id", post.id)
    .eq("status", post.status)
    .select("id");
  if (claimErr) throw new Error(`захват #${post.id}: ${claimErr.message}`);
  if (!claimed?.length) {
    console.log(`#${post.id} забрал кто-то раньше (бот или другой заход) - этот слот пропускаю`);
    await heartbeatOk("publisher");
    return;
  }

  let msgId: number;
  try {
    msgId = await sendPhotoHtml(env.channelId, post.image_url, post.caption_html);
  } catch (err) {
    const msg = (err as Error).message;
    if (!isPermanentSendError(err)) {
      // временная беда Телеграма или сети - возвращаем пост в очередь как
      // был, следующий заход попробует снова
      await db
        .from("candidates")
        .update({ status: post.status, published_at: null })
        .eq("id", post.id)
        .eq("status", "published")
        .is("channel_msg_id", null);
      throw err;
    }
    // этот пост не уйдёт и на повторе (мёртвая ссылка, фото не
    // обработалось, подпись не разобралась) - брак, очередь едет дальше
    await db
      .from("candidates")
      .update({ status: "failed", published_at: null })
      .eq("id", post.id)
      .eq("status", "published")
      .is("channel_msg_id", null);
    await sendMessageHtml(
      env.editorsChatId,
      `Пост #${post.id} не отправился и помечен браком, очередь едет дальше. Телеграм ответил: ${escapeHtml(msg.slice(0, 200))}`,
    );
    console.warn(`брак при отправке #${post.id}: ${msg}`);
    await heartbeatOk("publisher");
    return;
  }

  // пост уже в канале: номер сообщения обязан дойти до базы, иначе /undo
  // и «Удалить из канала» его не найдут. Сбой сети - повторяем
  for (let attempt = 1; ; attempt++) {
    const { error: updErr } = await db
      .from("candidates")
      .update({ channel_msg_id: msgId })
      .eq("id", post.id);
    if (!updErr) break;
    if (attempt >= 3) {
      await sendMessageHtml(
        env.editorsChatId,
        `Пост #${post.id} вышел в канал (сообщение ${msgId}), но номер не записался в базу - /undo его не найдёт.`,
      ).catch(() => undefined);
      throw new Error(`номер сообщения #${post.id}: ${updErr.message}`);
    }
    await new Promise((r) => setTimeout(r, 2000 * attempt));
  }

  const { error: hashErr } = await db
    .from("seen_hashes")
    .upsert(
      { image_hash: post.image_hash, origin: "published" },
      { onConflict: "image_hash", ignoreDuplicates: true },
    );
  // пост уже вышел и помечен - падать из-за хэша незачем, но знать надо
  if (hashErr) console.warn(`запись seen_hashes для #${post.id}: ${hashErr.message}`);

  // ссылка - на канал, куда реально публикуем (env), а не из config:
  // в тестовом режиме это разные каналы
  const target = env.channelId.startsWith("@") ? env.channelId : cfg.channel.id;
  const postUrl = `https://t.me/${channelSlug(target)}/${msgId}`;
  // редакция 2.0: одобрять не нужно - в подтверждении только ссылка и
  // запас, без «очередь короче N - стоит одобрить ещё»
  const { count } = await db
    .from("candidates")
    .select("id", { count: "exact", head: true })
    .in("status", ["new", "shown", "approved"])
    .not("caption_html", "is", null)
    .gte("created_at", new Date(Date.now() - RESERVE_TTL_DAYS * 24 * 3600 * 1000).toISOString());
  const left = count ?? 0;
  const days = Math.floor(left / Math.max(1, times.length));
  const lines = [
    `Вышел <a href="${postUrl}">пост #${post.id}</a>${autoPicked ? " − автопостинг" : ""}`,
    `Готово к выходу: ${left}, запас ${days} дн.`,
  ];
  if (left < Math.max(cfg.publish.min_queue_warning, times.length * 2)) {
    lines.push("Запас на исходе − нужен сбор");
  }
  const confirmation = lines.join("\n");
  const confirmId = await sendMessageHtml(env.editorsChatId, confirmation);
  await rememberEphemeral(db, env.editorsChatId, confirmId);

  console.log(`опубликован #${post.id} → ${postUrl}`);
  await heartbeatOk("publisher");
}

main().catch(async (err) => {
  console.error("публикатор упал:", err);
  try {
    await heartbeatError("publisher", String(err));
  } catch {
    // база недоступна - heartbeat-проверка увидит устаревший last_ok
  }
  process.exit(1);
});
