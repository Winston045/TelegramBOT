/**
 * Сбор кандидатов: источники → префильтр → дедуп по dHash →
 * анализ (оценка + подпись одним запросом) → валидация → запись в candidates.
 *
 * npm run collect -- --dry       — только источники + префильтр, без Gemini и базы.
 * npm run collect -- --keep 6    — маленькая партия: 6 фото на анализ.
 *
 * Один запрос Gemini на фото (оценка + подпись сразу); все прошедшие порог
 * пишутся в резерв (status=new), откуда send-candidates раздаёт карточки.
 */
import { loadConfig } from "../src/config.js";
import { dbCursorStore, memoryCursorStore } from "../src/cursors.js";
import {
  ADAPTERS,
  collectRaw,
  interleaveBySource,
  lastSourceCounts,
  type CollectedItem,
} from "../src/sources/index.js";
import { reportHealth } from "../src/health.js";
import { minWidthFor, prefilter } from "../src/prefilter.js";
import sharp from "sharp";
import { byPromise, isHome, promise } from "../src/promise.js";
import { buildAnalysisQueue, seriesKey } from "../src/queue.js";
import { TOPIC_RESERVE_CAP } from "../src/topics.js";
import { hasStory } from "../src/feed.js";
import { RESERVE_TTL_DAYS } from "../src/plan.js";
import { loadTopicIndex, NO_TOPICS } from "../src/topic-index.js";
import { WIKIMEDIA_UA } from "../src/wiki.js";
import { loadArchiveWeights, YIELD_DAYS } from "../src/yield.js";
import { loadPublishTimes } from "../src/settings.js";
import { hiResLocUrl } from "../src/sources/loc.js";
import { dhash, isDuplicate } from "../src/dhash.js";
import { isStereoPair } from "../src/stereo.js";
import { getDb, loadKnownHashes, selectAll } from "../src/db.js";
import { GeminiBusyError, GeminiQuotaError, isLiteModel, lastUsedModel, quotaTripped } from "../src/gemini.js";
import { analyzeImage } from "../src/analyze.js";
import { passesGate } from "../src/scoring.js";
import type { GeneratedCaption } from "../src/caption.js";
import { evidenceDetails, finishCaption } from "../src/pipeline.js";
import {
  hostFamily,
  isBlocked,
  noteOk,
  noteRateLimit,
  retryAfterMs,
  WIKIMEDIA_MEDIA_FAMILY,
} from "../src/hostguard.js";
import { rubricOf } from "../src/rubrics.js";
import { heartbeatError, heartbeatOk } from "../src/heartbeat.js";
import { env } from "../src/env.js";
import { sendMessageHtml } from "../src/telegram.js";
import { VERIFY_MARK, verifyPost } from "../src/verify.js";
import { validateCaption } from "../src/validate.js";

/** Квота кончилась - молчать нельзя, редакторы должны знать, почему нет карточек. */
let quotaNotified = false;

async function notifyQuotaExhausted() {
  if (quotaNotified) return;
  quotaNotified = true;
  try {
    await sendMessageHtml(
      env.editorsChatId,
      "Дневная квота Gemini исчерпана - сбор остановлен, карточек не будет. " +
        "Квота сбрасывается в полночь по Калифорнии: 10:00 МСК летом, 11:00 зимой.",
    );
  } catch {
    // чата может не быть в dry-запусках или при неполных секретах
  }
}

const dry = process.argv.includes("--dry");

/**
 * Общий бюджет прогона. У воркфлоу таймаут 30 минут, и когда сбор в него
 * упирался, job убивали на полпути: 18 и 19.08 два ежедневных прогона
 * подряд отменены, карточки не пришли, heartbeat замолчал на 50 часов.
 * Теперь анализ останавливается сам, не доходя до потолка, - партия
 * выходит неполной, зато прогон завершается штатно: пишет воронку,
 * ставит отметку и отдаёт то, что успел.
 *
 * 19 минут, а не 22: бюджет проверяется перед кадром, а один кадр - это
 * два вызова Gemini по 150 с плюс справка. Начатый на 21-й минуте кадр
 * вместе с подготовкой job, карточками и сводкой выводил за 30 минут, и
 * job убивали уже после сбора, на рассылке.
 */
const RUN_BUDGET_MS = (numArg("--budget-min") ?? 19) * 60_000;
const runStartedAt = Date.now();
/**
 * Долгий бережный сбор (редакция 15.11: «дать больше времени, чтобы
 * работа была тонкой, а не на беглую руку»). Главный утренний сбор идёт
 * полтора часа, и в нём перегрузку полноценных моделей пережидают, а не
 * спускаются на облегчённую: добор 15.11 из 17 минут около десяти ждал
 * перегруженные модели и часть кадров разобрал на бегу. Облегчённая -
 * только когда суточная квота полноценных кончилась совсем.
 */
const careful = process.argv.includes("--careful");
/**
 * Только полноценные модели (ночной сбор, 09.12): к ночи их квоту съедают
 * дневные прогоны, и ночь подписывала облегчённой - 13 из 20 кадров, а
 * сверка, которой нужна полноценная, откладывалась. Посты слабой модели
 * уходили в резерв несверенными. С флагом сбор при кончившихся
 * полноценных останавливается.
 */
const fullOnlyRun = process.argv.includes("--full-only");
class FullModelsGone extends Error {}
/** Пост без изюминки со слабым крючком берём только от этой оценки. */
const NO_STORY_MIN_SCORE = 85;
/** Дольше этого ночной сбор полноценную модель не ждёт - останавливается. */
const FULL_ONLY_MAX_WAIT_MS = 120_000;
/** Ночной сбор остановлен по плану (полноценных нет) - это не сбой. */
let plannedStop = false;
/** Сколько раз редактор цитаты ждёт полноценную модель. */
const REVIEW_WAITS = careful ? 10 : 3;

function numArg(name: string): number | undefined {
  const i = process.argv.findIndex((a) => a === name || a.startsWith(`${name}=`));
  if (i === -1) return undefined;
  const raw = process.argv[i]!.includes("=")
    ? process.argv[i]!.split("=")[1]
    : process.argv[i + 1];
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

type HashedItem = CollectedItem & { imageHash: string; imageBuffer: Buffer };

/** Меньше этого после паузы ждать Gemini незачем: кадр уже не успеть разобрать. */
const MIN_ANALYSIS_LEFT_MS = 3 * 60_000;
/** Ниже - явный брак, второе мнение по нему не спрашиваем. */
const SECOND_OPINION_MIN = 40;
/** Неудач подряд, после которых второе мнение в прогоне выключается. */
const SECOND_OPINION_MAX_MISSES = 2;

/** Осталось ли время прогона: и на скачивание, и на анализ. */
function timeLeftMs(): number {
  return RUN_BUDGET_MS - (Date.now() - runStartedAt);
}

/**
 * Сбой Gemini, который лечится повтором: перегрузка, таймаут, обрыв сети.
 * Пустой ответ (кадр завернула защита), 400 или ошибка базы на повторе
 * не пройдут - второй подход тратил бы на них квоту впустую.
 */
function isTransientFailure(message: string): boolean {
  return /HTTP 5\d\d|таймаут|timeout|aborted|не уложился|перегружен|fetch failed|ECONNRESET|socket/i.test(
    message,
  );
}

/**
 * Скачивание картинки. Викимедиа лимитирует запросы с датацентровых IP
 * (GitHub Actions) кодом 429, и бан держится минутами - короткие ретраи
 * его не пересиживают (живой прогон 03.08: 17 из 24 файлов подряд).
 * Поэтому: вежливый темп, длинное ожидание на первый 429 и быстрый отказ,
 * когда хост забанил нас всерьёз - лучше меньше партия, чем мёртвый прогон.
 */
const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Редактор цитат работает только на полноценных моделях. Все на скамейке -
 * ждём их, пока бюджет позволяет: невычитанная изюминка облегчённой
 * модели хуже, чем пара минут паузы. Не дождались - цитата первого захода,
 * её всё равно проверят страховки чисел и списывания.
 */
async function reviewWithWait<T extends { caption: GeneratedCaption; rewritten: boolean }>(
  review: () => Promise<T>,
  generated: GeneratedCaption,
): Promise<T | { caption: GeneratedCaption; rewritten: false }> {
  for (let attempt = 0; attempt < REVIEW_WAITS; attempt++) {
    try {
      return await review();
    } catch (err) {
      if (!(err instanceof GeminiBusyError)) throw err;
      const pauseMs = err.waitMs + 1000;
      if (timeLeftMs() - pauseMs <= MIN_ANALYSIS_LEFT_MS) break;
      console.log(`  редактор цитаты ждёт полноценную модель ${Math.round(pauseMs / 1000)} с`);
      await sleepMs(pauseMs);
    }
  }
  console.warn("  редактор цитаты пропущен: полноценные модели заняты, бюджет на исходе");
  return { caption: generated, rewritten: false };
}
let politeDelayMs = 800; // после первого 429 темп снижается
let consecutive429 = 0;
/**
 * Раздача файлов Викимедиа режет частые скачивания: сбор 15.11 качал
 * превью подряд с паузой 0.8 с и получил 429 на третьей минуте. Между
 * запросами к ней - не меньше трёх секунд, после отказа - шесть.
 */
const MEDIA_GAP_MS = 3_000;
let mediaGapMs = MEDIA_GAP_MS;
let lastMediaAt = 0;
/** Сколько раз ждём по Retry-After, прежде чем записать отказ хосту. */
const MAX_429_WAITS = 2;

async function fetchImage(url: string): Promise<Response | null> {
  // хост, отказавший серией 429, до конца прогона не трогаем: каждый
  // следующий запрос только продлевает бан (src/hostguard.ts)
  if (isBlocked(url)) {
    console.warn(`  пропуск (хост отдыхает после 429): ${url}`);
    return null;
  }
  const media = hostFamily(url) === WIKIMEDIA_MEDIA_FAMILY;
  // после серии банов не тратим время на ретраи - одна попытка и дальше
  const delays = consecutive429 >= 3 ? [] : [2_000, 20_000, 45_000];
  let waits429 = 0;
  for (let attempt = 0; ; attempt++) {
    if (media) {
      const gap = lastMediaAt + mediaGapMs - Date.now();
      if (gap > 0) await sleepMs(gap);
      lastMediaAt = Date.now();
    }
    const res = await fetch(url, {
      signal: AbortSignal.timeout(60_000),
      headers: {
        "user-agent": WIKIMEDIA_UA,
        accept: "image/*",
      },
    });
    if (res.ok) {
      consecutive429 = 0;
      noteOk(url);
      return res;
    }
    if (res.status === 429) {
      politeDelayMs = 3_000;
      if (media) mediaGapMs = MEDIA_GAP_MS * 2;
      // сервер сам говорит, сколько ждать: ждём и пробуем снова, пока
      // позволяет бюджет прогона, - и только потом записываем отказ.
      // Раньше второй же 429 закрывал хост, и кадр терялся
      const wait = retryAfterMs(res.headers.get("retry-after"));
      if (waits429 < MAX_429_WAITS && timeLeftMs() - wait > 10 * 60_000) {
        waits429++;
        console.log(`  429 от ${hostFamily(url)}: жду ${Math.round(wait / 1000)} с и повторяю`);
        await sleepMs(wait);
        continue;
      }
      consecutive429++;
      if (noteRateLimit(url)) {
        console.warn(`  пропуск (HTTP 429, хост отдыхает): ${url}`);
        return null;
      }
    }
    const retriable = res.status === 429 || res.status >= 500;
    const delay = delays[attempt];
    if (!retriable || delay === undefined) {
      console.warn(`  пропуск (HTTP ${res.status}): ${url}`);
      return null;
    }
    await sleepMs(delay);
  }
}

/**
 * Сколько запасных кадров держим за очередью анализа. Сбор 14.11: из
 * десяти кадров очереди четыре потерялись на скачивании (Викимедиа
 * ответила 429 и закрылась до конца прогона), и на анализ ушло шесть -
 * в резерв попали два поста. Выпавший кадр теперь замещается запасным.
 */
const DEDUP_SPARE = 10;

async function hashAndDedup(
  items: CollectedItem[],
  known: string[],
  cfg: ReturnType<typeof loadConfig>,
  /** сколько уникальных нужно: дальше списка не идём (остальное - запас) */
  target = items.length,
): Promise<HashedItem[]> {
  const out: HashedItem[] = [];
  const batchHashes: string[] = [];
  for (const item of items) {
    if (out.length >= target) break;
    // скачивание тоже ест бюджет прогона: архив с ретраями 2+20+45 с на
    // файл мог оставить на анализ меньше, чем стоит один кадр
    if (timeLeftMs() < 8 * 60_000) {
      console.warn(`  скачивание остановлено бюджетом: обработано ${out.length} из ${items.length}`);
      break;
    }
    try {
      // у LOC сначала пробуем крупный рендер: поиск отдаёт служебную копию
      // ~1024, и в ленте она заметно мылит рядом с коммонсовскими 1600
      const hiRes = item.source === "loc" ? hiResLocUrl(item.imageUrl) : undefined;
      let imageUrl = item.imageUrl;
      // сбой крупного рендера (IIIF не успел за 60 с) - не повод терять
      // кадр: обычная копия обычно на месте
      let res = hiRes ? await fetchImage(hiRes).catch(() => null) : null;
      if (res && hiRes) imageUrl = hiRes;
      // IIIF может не знать этот файл - тогда работаем по-старому
      if (!res) res = await fetchImage(item.imageUrl);
      if (!res) continue;
      // пауза между скачиваниями: вежливо к архивам, дешевле, чем ретраи
      await sleepMs(politeDelayMs);
      const imageBuffer = Buffer.from(await res.arrayBuffer());
      // ширину знают не все источники (Europeana её не сообщает), и до
      // скачивания порог к таким кадрам не применялся: превью в 512 px
      // ушло бы на анализ, а потом мылом в канал. Меряем сам файл; не
      // картинка вовсе (страница вместо файла) - sharp бросит, кадр мимо
      if (item.imageWidth === undefined) {
        const { width } = await sharp(imageBuffer).metadata();
        const min = minWidthFor(item, cfg);
        if (!width || width < min) {
          console.log(`  мелкая после скачивания (${width ?? "?"} px < ${min}): [${item.source}] ${item.sourceId}`);
          continue;
        }
      }
      // метаданные молчат, а кадр всё равно стереопара - ловим по картинке
      if (await isStereoPair(imageBuffer)) {
        console.log(`  стереопара: [${item.source}] ${item.sourceId}`);
        continue;
      }
      const imageHash = await dhash(imageBuffer);
      if ([...known, ...batchHashes].some((h) => isDuplicate(h, imageHash))) {
        console.log(`  дубликат: [${item.source}] ${item.sourceId}`);
        continue;
      }
      batchHashes.push(imageHash);
      out.push({ ...item, imageUrl, imageHash, imageBuffer });
    } catch (err) {
      console.warn(`  пропуск (${(err as Error).message}): ${item.imageUrl}`);
    }
  }
  return out;
}

async function main() {
  const cfg = loadConfig();

  // dry живёт без базы — курсоры в памяти (каждый раз первая страница);
  // --only <источник> — прогнать один источник, игнорируя enabled
  const onlyIdx = process.argv.indexOf("--only");
  const only = onlyIdx !== -1 ? process.argv[onlyIdx + 1] : undefined;
  const cursors = dry ? memoryCursorStore() : dbCursorStore();
  // долгому сбору нужно больше сырья: партия до шестидесяти кадров
  const raw = await collectRaw(cfg, numArg("--raw") ?? cfg.collect.raw_limit, cursors, only);
  console.log(`сырых записей: ${raw.length}`);

  const { kept, rejected } = prefilter(raw, cfg);
  for (const [reason, count] of rejected) {
    console.log(`префильтр: ${reason} × ${count}`);
  }

  const keepLimit = numArg("--keep") ?? cfg.collect.prefilter_keep;
  // сначала сортируем по «обещанию» (метаданные, без ИИ), потом мешаем по
  // архивам. Перемешивание держит порядок внутри архива, поэтому от
  // каждого первым берётся самый перспективный кадр, а не случайный.
  // Последним словом - очередь с потолками: дубли названий и монокультура
  // ВМВ/одного архива режутся ДО траты квоты
  //
  // Уже разобранные кадры отсекаем ДО очереди: раньше они занимали в ней
  // места и выбывали только потом, и партия мельчала, хотя в запасе
  // ждали новые кадры. Ключи читаются целиком, постранично
  const db = dry ? undefined : getDb();
  const existingKeys = db
    ? new Set(
        (
          await selectAll<{ source: string; source_id: string }>((from, to) =>
            db.from("candidates").select("source, source_id").order("id").range(from, to),
          )
        ).map((r) => `${r.source}:${r.source_id}`),
      )
    : new Set<string>();
  const unseen = kept.filter((i) => !existingKeys.has(`${i.source}:${i.sourceId}`));
  // фотосерии (queue.ts: seriesKey), которые уже лежат в резерве или
  // вышли за месяц: второй кадр того же репортажа не берём
  const knownSeries = new Set<string>();
  // темы (src/topics.ts): в резерве не больше TOPIC_RESERVE_CAP постов
  // одной темы - пятый ребёнок Биафры в резерв не идёт
  const topicIndex = db ? await loadTopicIndex(db).catch(() => NO_TOPICS) : NO_TOPICS;
  const heldTopics = new Map<string, number>();
  if (db) {
    const { data: held } = await db
      .from("candidates")
      .select("caption_html, tags")
      .in("status", ["new", "shown", "approved"])
      .not("caption_html", "is", null)
      // просроченное публикатор не возьмёт - тему оно не держит
      .gte("created_at", new Date(Date.now() - RESERVE_TTL_DAYS * 86_400_000).toISOString());
    for (const r of held ?? []) for (const t of topicIndex.of(r)) heldTopics.set(t, (heldTopics.get(t) ?? 0) + 1);
  }
  if (db) {
    const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
    const { data: recentRows } = await db
      .from("candidates")
      .select("raw_title")
      .in("status", ["new", "shown", "approved", "published"])
      .gte("created_at", since);
    for (const r of recentRows ?? []) {
      const k = seriesKey((r as { raw_title?: string | null }).raw_title ?? undefined);
      if (k) knownSeries.add(k);
    }
  }
  if (unseen.length < kept.length) {
    console.log(`уже разобраны раньше: ${kept.length - unseen.length}`);
  }
  const ranked = byPromise(unseen);
  // квота Gemini кончается на первых 6-15 кадрах очереди: вперёд - архивы,
  // чьи кадры реально проходят сито (src/yield.ts)
  // сбор под заказ: архивы, кормящие голодные рубрики сетки, - вперёд
  const postsPerWeek = (await loadPublishTimes(cfg.publish.times)).length * 7;
  const weights = db ? await loadArchiveWeights(db, postsPerWeek, (l) => console.log(l)) : new Map<string, number>();
  if (weights.size) {
    const shown = [...weights.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([k, w]) => `${k} ${w}`)
      .join(", ");
    console.log(`вес архивов по выходу за ${YIELD_DAYS} дн.: ${shown}`);
  }
  const { queue: survivors, cuts } = buildAnalysisQueue(interleaveBySource(ranked, weights), keepLimit, knownSeries);
  // запас за очередью - тем же порядком из оставшихся: заменит кадр,
  // выпавший на скачивании или дедупе
  const queued = new Set(survivors);
  const { queue: spares } = buildAnalysisQueue(
    interleaveBySource(
      ranked.filter((it) => !queued.has(it)),
      weights,
    ),
    DEDUP_SPARE,
    new Set([...knownSeries, ...survivors.map((it) => seriesKey(it.title)).filter(Boolean)]),
  );
  const avg = survivors.length
    ? survivors.reduce((s, it) => s + promise(it), 0) / survivors.length
    : 0;
  const inQueue = new Set(survivors);
  const rest = ranked.filter((it) => !inQueue.has(it));
  const avgRest = rest.length ? rest.reduce((s, it) => s + promise(it), 0) / rest.length : 0;
  console.log(
    `выжило после префильтра: ${survivors.length} (лимит ${keepLimit}), ` +
      `обещание очереди ${avg.toFixed(1)}` +
      (rest.length ? ` против ${avgRest.toFixed(1)} у отложенных` : ""),
  );
  if (cuts.duplicates || cuts.archiveCapped || cuts.ww2Capped || cuts.rubricCapped || cuts.nationCapped) {
    console.log(
      `потолки очереди: дублей названий ${cuts.duplicates}, ` +
        `придержано потолком архива ${cuts.archiveCapped}, потолком ВМВ ${cuts.ww2Capped}, ` +
        `рубрик сверх потолка ${cuts.rubricCapped}, потолком страны ${cuts.nationCapped}`,
    );
  }
  const queuedRubrics = survivors.filter((i) => i.rubric).map((i) => i.rubric);
  if (queuedRubrics.length) console.log(`рубрики в очереди: ${queuedRubrics.join(", ")}`);

  if (dry) {
    for (const item of survivors) {
      const title = (item.title ?? "(без заголовка)").slice(0, 80);
      console.log(
        `[${item.source}] ${item.year} · ${item.place} · ${title}\n` +
          `  ${item.sourceUrl}\n  ${item.imageUrl}`,
      );
    }
    console.log("(dry run, база не тронута)");
    return;
  }

  if (!db) return;
  const fresh = survivors;

  console.log("дедуп по dHash...");
  // вся история канала и все кандидаты, постранично: одним запросом
  // Supabase отдавал лишь первую тысячу хэшей
  const known = await loadKnownHashes(db, { candidates: true });
  const hashed = await hashAndDedup([...fresh, ...spares], known, cfg, fresh.length);
  // хэшированный кадр - новый объект, поэтому сверяем по ключу источника
  const mainKeys = new Set(fresh.map((i) => `${i.source}:${i.sourceId}`));
  const fromSpare = hashed.filter((h) => !mainKeys.has(`${h.source}:${h.sourceId}`)).length;
  console.log(`уникальных: ${hashed.length}` + (fromSpare ? ` (из них запасных: ${fromSpare})` : ""));

  // один запрос Gemini на фото: оценка + подпись сразу. Все прошедшие
  // порог кандидаты пишутся в базу со статусом new — это резерв, из
  // которого /more шлёт карточки вообще без обращения к Gemini
  // сколько ключей в пуле - видно сразу: добавленный секрет либо
  // подхватился, либо нет, и гадать по отказам 429 не приходится
  console.log(
    `анализ (оценка + подпись одним запросом), ключей Gemini: ${env.geminiApiKeys.length}...`,
  );
  const minScore = cfg.collect.min_score ?? 45;
  const hooklessMinScore = cfg.collect.hookless_min_score ?? 85;
  const homeHooklessMinScore = cfg.collect.home_hookless_min_score ?? 70;
  let written = 0;
  let failed = 0;
  let quotaFailed = 0;
  let skippedDull = 0;
  let skippedHookless = 0;
  let rewritten = 0;
  // тело длиннее одного предложения: не брак, а сигнал, что промпт
  // недожимает. Живой случай - вьетнамский пост 502-го полка, где во
  // второе предложение уехали и справка, и второй раз названное место
  let longBody = 0;
  // сбои сети и перегрузка Gemini (503, таймауты): это не брак подписи и
  // не квота. Утро 25.08: два таких сбоя ушли в сводку как «брак подписи»
  let netFailed = 0;
  // кадры рубрик, чья подпись не дотянула до рубрики (нет изюминки, не
  // назван жанр) - отдельный счётчик, чтобы видеть, как рубрика приживается
  let rubricFlawed = 0;
  // второе мнение полноценной модели по отказам облегчённой
  const secondOpinion = cfg.collect.second_opinion !== false;
  let secondOpinions = 0;
  let rescuedBySecond = 0;
  let secondOpinionMisses = 0;

  /**
   * Отсеянный на анализе кадр запоминается в базе статусом rejected, без
   * подписи. Раньше он не оставлял следа: когда выдача архива шла по
   * второму кругу, тот же скучный кадр снова получал слот и снова жёг
   * запрос к Gemini. Теперь его ключ отсекается до очереди, а хэш ловит
   * его копии в других архивах.
   */
  const rememberRejected = async (
    item: HashedItem,
    a: { score: number; tags: Record<string, unknown>; score_why?: string },
    gate: string,
    model: string | undefined,
  ) => {
    const { error } = await db.from("candidates").upsert(
      {
        source: item.source,
        source_id: item.sourceId,
        source_url: item.sourceUrl,
        image_url: item.imageUrl,
        image_hash: item.imageHash,
        raw_title: item.title ?? null,
        raw_desc: item.description ?? null,
        raw_lang: item.lang,
        year: item.year ?? null,
        place: item.place ?? null,
        // модель - чтобы отказы облегчённой можно было перепроверить
        tags: {
          ...a.tags,
          gate,
          ...(a.score_why ? { why: a.score_why } : {}),
          ...(model ? { model } : {}),
        },
        score: a.score,
        license: item.license,
        attribution: item.attribution ?? null,
        status: "rejected",
      },
      { onConflict: "source,source_id", ignoreDuplicates: true },
    );
    // не записался - не беда для прогона: худшее, что будет, - повторный анализ
    if (error) console.warn(`  не запомнил отсев [${item.source}] ${item.sourceId}: ${error.message}`);
  };

  // бережный режим: полноценная модель, перегрузку пережидает общий
  // механизм ожидания ниже (GeminiBusyError); кончилась суточная квота
  // полноценных - дальше по-старому, с облегчённой и вторым мнением
  let carefulFull = careful;
  const analyzeCareful = async (item: HashedItem, extraContext?: string) => {
    if (!carefulFull) return analyzeImage(item, cfg, item.imageBuffer, extraContext);
    try {
      return await analyzeImage(item, cfg, item.imageBuffer, extraContext, { fullOnly: true });
    } catch (err) {
      // ночью «все заняты, ждать 8-10 минут» - это не перегрузка, а
      // кончившаяся дневная квота полноценных (10.12: три ожидания по
      // 8-10 минут, бюджет кончился, а в чат ушла тревога). Ждать нечего
      if (fullOnlyRun && err instanceof GeminiBusyError && err.waitMs > FULL_ONLY_MAX_WAIT_MS) {
        throw new FullModelsGone("полноценные модели заняты надолго");
      }
      if (!/нет доступной полноценной модели/.test((err as Error).message)) throw err;
      if (fullOnlyRun) throw new FullModelsGone("полноценные модели кончились");
      carefulFull = false;
      console.warn("  квота полноценных моделей кончилась - дальше с облегчённой и вторым мнением");
      return analyzeImage(item, cfg, item.imageBuffer, extraContext);
    }
  };

  let outOfTime = false;
  let analyzed = 0;
  // спасённые вторым подходом: 503 и таймаут - это состояние сервиса, а не
  // свойство снимка, и терять из-за них кадр насовсем незачем. Утро 15.10:
  // четыре кадра из шести умерли так, и партия пришла пустой при живой
  // квоте. Теперь сорванный кадр встаёт в КОНЕЦ очереди и получает второй
  // подход - к тому времени перегруженная модель уже вычеркнута, и разбор
  // обычно проходит. Второй раз подряд не пробуем: упрямый кадр дороже
  // остальной партии.
  let recovered = 0;
  const queue = [...hashed];
  const secondTry = new Set<HashedItem>();
  let resuming = false;
  for (let qi = 0; qi < queue.length; qi++) {
    const item = queue[qi]!;
    if (Date.now() - runStartedAt > RUN_BUDGET_MS) {
      outOfTime = true;
      console.warn(
        `бюджет прогона исчерпан: проанализировано ${analyzed} из ${hashed.length}, остальные ждут следующего раза`,
      );
      break;
    }
    // повторный подход тем же кадром заново «разобранным» не считаем, а
    // сбой первого подхода снимаем: дальше кадр получит РОВНО один исход -
    // запись, отсев или новый сбой. Иначе кадр, спасённый от 503 и потом
    // честно отсеянный как скучный, числился и сбоем, и мусором (живой
    // случай 15.10: воронка показала «сбоев 1», а настоящих было ноль)
    const retrying = secondTry.has(item);
    // после ожидания свободной модели тот же кадр идёт заново, но исход у
    // него по-прежнему один - счётчики второй раз не трогаем
    if (resuming) resuming = false;
    else if (retrying) netFailed--;
    else analyzed++;
    // умные цитаты: полное описание со страницы архива как доп. контекст
    let extraContext: string | undefined;
    try {
      extraContext = await ADAPTERS[item.source]?.details?.(item);
    } catch {
      extraContext = undefined;
    }

    try {
      let a = await analyzeCareful(item, extraContext);
      // какая модель оценила и подписала кадр - при перегрузке это может
      // быть облегчённая; храним рядом с тегами, чтобы потом сверить её
      // посты с остальными по живым данным, а не по догадкам
      let model = lastUsedModel();
      // спасён - значит, Gemini наконец ответила; дальше кадр судят по
      // существу, как любой другой
      if (retrying) {
        recovered++;
        console.log(`  спасён вторым подходом: [${item.source}] ${item.sourceId}`);
      }
      // цензуры нет: unsafe — только пометка в логе, решают редакторы
      if (a.unsafe) console.log(`  пометка unsafe: [${item.source}] ${item.sourceId}`);
      // рубрику, тему и «мирность» кадра рубрики ставит источник, а не
      // модель: плакат с солдатами она пометила бы infantry, и правило
      // чередования тем путало бы его с пехотой ядра
      const rubric = rubricOf(item.rubric);
      const tagRubric = (x: typeof a) => {
        if (!rubric) return;
        x.tags = {
          ...x.tags,
          rubric: item.rubric,
          ...(rubric.subject ? { subject: rubric.subject } : {}),
          ...(rubric.military !== undefined ? { military: rubric.military } : {}),
        };
      };
      tagRubric(a);
      const gateMin = rubric?.minScore ?? minScore;
      // своё (СССР, Россия) интересно русскоязычному читателю само по
      // себе - узнаваемость и есть крючок. Сбор 26.10: «встреча
      // освободителей» с оценкой 72 ушла в отсев как «без крючка»
      const gateHookless = Math.min(
        rubric?.hooklessMinScore ?? hooklessMinScore,
        isHome(item) ? homeHooklessMinScore : Infinity,
      );
      let verdict = passesGate(a, { minScore: gateMin, hooklessMinScore: gateHookless });
      // Второе мнение: отказ облегчённой модели перепроверяет полноценная.
      // Аудит 22.10 (scripts/gate-audit.ts): облегчённая ставила «45, без
      // крючка» почти любому кадру; полноценная из 16 таких отказов три
      // подняла до 62-72 (плакат, марш, портрет), остальные подтвердила
      // близкими оценками - теряет годное модель, а не порог. Явный брак (стереопара, репродукция - ниже
      // SECOND_OPINION_MIN) не перепроверяем: там модели согласны
      if (
        !verdict.pass &&
        verdict.reason !== "civilian" &&
        verdict.reason !== "reshoot" &&
        secondOpinion &&
        isLiteModel(model) &&
        a.score >= SECOND_OPINION_MIN &&
        secondOpinionMisses < SECOND_OPINION_MAX_MISSES &&
        timeLeftMs() > MIN_ANALYSIS_LEFT_MS
      ) {
        try {
          const second = await analyzeImage(item, cfg, item.imageBuffer, extraContext, { fullOnly: true });
          tagRubric(second);
          const secondModel = lastUsedModel();
          const secondVerdict = passesGate(second, { minScore: gateMin, hooklessMinScore: gateHookless });
          secondOpinions++;
          secondOpinionMisses = 0;
          console.log(
            `  второе мнение (${secondModel}): ${a.score} [${a.tags.hook ?? "none"}] → ${second.score} [${second.tags.hook ?? "none"}]` +
              `${secondVerdict.pass ? " - проходит" : ""}: [${item.source}] ${item.sourceId}`,
          );
          if (secondVerdict.pass) rescuedBySecond++;
          a = second;
          model = secondModel;
          verdict = secondVerdict;
        } catch (err) {
          // полноценные заняты или кончились - остаётся вердикт облегчённой.
          // Облегчённая работает именно тогда, когда полноценные лежат, и
          // каждая попытка может ждать до 150 с: после двух неудач подряд
          // второе мнение в этом прогоне больше не спрашиваем
          secondOpinionMisses++;
          console.log(`  второе мнение не получено (${(err as Error).message}): [${item.source}] ${item.sourceId}`);
        }
      }
      const hook = a.tags.hook ?? "none";
      if (!verdict.pass) {
        const why = a.score_why ? ` - ${a.score_why}` : "";
        const tag = item.rubric ? ` {${item.rubric}}` : "";
        if (verdict.reason === "reshoot") {
          skippedDull++;
          console.log(`  снимок снимка: [${item.source}] ${item.sourceId}${tag}${why}`);
        } else if (verdict.reason === "civilian") {
          skippedDull++;
          console.log(`  мирный сюжет: [${item.source}] ${item.sourceId}${tag}${why}`);
        } else if (verdict.reason === "dull") {
          skippedDull++;
          console.log(`  скучное (score ${a.score} < ${gateMin}): [${item.source}] ${item.sourceId}${tag}${why}`);
        } else {
          skippedHookless++;
          console.log(
            `  без крючка (score ${a.score} < ${gateHookless}): [${item.source}] ${item.sourceId}${tag}${why}`,
          );
        }
        await rememberRejected(item, a, verdict.reason, model);
        continue;
      }
      // обоснование балла видно в логе сбора: по нему ловим завышения
      if (a.score_why) console.log(`  score ${a.score} [${hook}] (${model ?? "?"}): ${a.score_why}`);

      const row = {
        source: item.source,
        source_id: item.sourceId,
        source_url: item.sourceUrl,
        image_url: item.imageUrl,
        image_hash: item.imageHash,
        raw_title: item.title ?? null,
        raw_desc: item.description ?? null,
        raw_lang: item.lang,
        year: item.year ?? null,
        place: item.place ?? null,
        // обоснование храним рядом с тегами: отдельной колонки ради одной
        // строки заводить не стоит, а в отчёте по подписям оно нужно
        tags: {
          ...a.tags,
          ...(a.score_why ? { why: a.score_why } : {}),
          ...(model ? { model } : {}),
          // о чём справка: по нему видно, откуда в изюминке факт
          ...(a.subject_wiki ? { subject_wiki: a.subject_wiki } : {}),
          // о каком событии кадр: по нему планировщик не ставит одно
          // событие чаще раза в неделю (три Будапешта-1956 за 7 дней)
          ...(a.event_wiki ? { event_wiki: a.event_wiki } : {}),
        },
        score: a.score,
        license: item.license,
        attribution: item.attribution ?? null,
      };

      // доводка подписи - общий конвейер со справками, редактором и
      // страховками (src/pipeline.ts); тот же, что у предпросмотра. На
      // исходе бюджета - без справок и редактора: кадр с цитатой как есть
      // лучше, чем job, убитый таймаутом воркфлоу посреди записи
      const done = await finishCaption({
        item,
        cfg,
        analysis: a,
        extraContext,
        rubric,
        full: timeLeftMs() > 3 * 60_000,
        review: reviewWithWait,
        log: (m) => console.log(m),
      });
      if (done.rewritten) rewritten++;
      if (done.rubricFlaw) {
        rubricFlawed++;
        console.log(`  рубрика ${item.rubric}: ${done.rubricFlaw} - [${item.source}] ${item.sourceId}`);
        await rememberRejected(item, a, `rubric:${item.rubric}`, model);
        continue;
      }
      if (done.sentences > 1) {
        longBody++;
        console.warn(
          `  тело в ${done.sentences} предложения: [${item.source}] ${item.sourceId} - «${done.caption.caption.replace(/\n/g, " ")}»`,
        );
      }
      let captionHtml = done.html;
      const check = done.check;
      // без изюминки, со слабым крючком и средней оценкой - не в резерв
      // (редакция 12.12: половина ленты была «пушка ведёт огонь. Курская
      // дуга, 1943»). Сильный кадр без истории остаётся - сетка поставит
      // его после постов с историей
      const weakHook = ["action", "none"].includes(a.tags.hook ?? "none");
      if (check.ok && !hasStory(captionHtml) && weakHook && a.score < NO_STORY_MIN_SCORE) {
        skippedHookless++;
        console.log(`  без изюминки (score ${a.score} < ${NO_STORY_MIN_SCORE}): [${item.source}] ${item.sourceId}`);
        await rememberRejected(item, a, "nostory", model);
        continue;
      }
      const topics = topicIndex.of({ caption_html: captionHtml, tags: row.tags });
      const repeat = topics.find((t) => (heldTopics.get(t) ?? 0) >= TOPIC_RESERVE_CAP);
      if (repeat) {
        skippedDull++;
        console.log(`  повтор темы «${repeat}»: [${item.source}] ${item.sourceId}`);
        await rememberRejected(item, a, "topic", model);
        continue;
      }
      // сверка готового поста с источником и снимком (29.11, пост 7292):
      // неподтверждённое вычёркивается, пост с неподтверждённой сутью в
      // резерв не идёт. Нет времени или модели - кадр ляжет несверенным,
      // его досверит ночной прогон (scripts/verify-reserve.ts)
      let verified = false;
      if (check.ok && done.checked && timeLeftMs() > 3 * 60_000) {
        try {
          const details = await evidenceDetails(row.tags as { subject_wiki?: string; event_wiki?: string }, item, captionHtml);
          const context =
            [extraContext, done.references.subject, done.references.event, ...details].filter(Boolean).join("\n\n") || undefined;
          const v = await verifyPost(item, captionHtml, cfg, context, item.imageBuffer);
          if (v.removed.length) console.log(`  сверка вычеркнула: ${v.removed.join("; ")} - [${item.source}] ${item.sourceId}`);
          if (v.verdict === "block") {
            console.log(`  сверка: суть не подтверждена (${v.why}) - в резерв не идёт: [${item.source}] ${item.sourceId}`);
            await rememberRejected(item, a, "unverified", model);
            continue;
          }
          if (v.verdict === "fixed" && validateCaption(v.html, { ...item, context }).ok) captionHtml = v.html;
          verified = v.verdict === "ok" || captionHtml === v.html;
        } catch (err) {
          console.log(`  сверка отложена: ${(err as Error).message} - [${item.source}] ${item.sourceId}`);
        }
      }
      if (verified) (row.tags as Record<string, unknown>).verified = VERIFY_MARK;
      const reviewed = { caption: done.caption };
      const { error } = await db.from("candidates").upsert(
        check.ok
          ? {
              ...row,
              caption_html: captionHtml,
              // у короткого поста цитаты нет - маркер вида цитаты не нужен
              quote_kind: reviewed.caption.quote ? reviewed.caption.quote_kind : null,
              status: "new",
            }
          : { ...row, status: "failed" },
        { onConflict: "source,source_id", ignoreDuplicates: true },
      );
      if (error) throw new Error(error.message);

      if (check.ok) {
        written++;
        for (const t of topics) heldTopics.set(t, (heldTopics.get(t) ?? 0) + 1);
      } else {
        failed++;
        console.warn(`  брак подписи: [${item.source}] ${item.sourceId} — ${check.reason}`);
      }
    } catch (err) {
      // все модели на скамейке - кадр не виноват. Есть время дождаться -
      // ждём и берём тот же кадр снова; нет - останавливаемся честно:
      // неразобранные кадры не помечены и достанутся следующему сбору
      if (err instanceof FullModelsGone) {
        if (retrying) netFailed++;
        else analyzed--;
        plannedStop = true;
        console.warn(
          `полноценные модели кончились: проанализировано ${analyzed} из ${hashed.length} - облегчённой не пишем, остальные ждут утра`,
        );
        break;
      }
      if (err instanceof GeminiBusyError) {
        const pauseMs = err.waitMs + 1000;
        if (timeLeftMs() - pauseMs > MIN_ANALYSIS_LEFT_MS) {
          console.warn(`  Gemini занята: жду ${Math.ceil(pauseMs / 1000)} с и продолжаю с того же кадра`);
          await sleepMs(pauseMs);
          resuming = true;
          qi--;
          continue;
        }
        if (retrying) netFailed++;
        else analyzed--;
        outOfTime = true;
        console.warn(
          `Gemini занята до конца бюджета: проанализировано ${analyzed} из ${hashed.length}, остальные ждут следующего сбора`,
        );
        break;
      }
      // сорванный лимитом кадр - не брак подписи: подписи у него не было
      // вовсе. Считаем отдельно, иначе диагноз врёт («брака подписи 4»
      // при четырёх отказах по квоте - живой случай 13.08)
      if (err instanceof GeminiQuotaError) {
        quotaFailed++;
      } else {
        netFailed++;
        // перегрузка и таймаут лечатся повтором, брак кадра - нет:
        // в конец очереди кадр уходит ровно один раз
        if (!retrying && isTransientFailure((err as Error).message)) {
          secondTry.add(item);
          queue.push(item);
        }
      }
      console.warn(`  анализ упал: [${item.source}] ${item.sourceId} — ${(err as Error).message}`);
      if (err instanceof GeminiQuotaError && quotaTripped()) {
        console.error("❌ дневная квота Gemini исчерпана — прекращаю до следующего запуска");
        if (written === 0) await notifyQuotaExhausted();
        break;
      }
    }
  }

  // сквозная воронка: сразу видно, на каком сите теряется контент
  console.log(
    "воронка: " +
      [
        `сырых ${raw.length}`,
        `префильтр ${kept.length}`,
        `на анализ ${survivors.length}`,
        `новых ${fresh.length}`,
        `уникальных ${hashed.length}`,
        `разобрано ${analyzed}`,
        `в резерв ${written}`,
      ].join(" → ") + (outOfTime ? " (прогон оборван бюджетом времени)" : ""),
  );
  console.log(
    `отсев на анализе: мусора ${skippedDull} (score < ${minScore}), без крючка ${skippedHookless} (слабее ${hooklessMinScore}), ` +
      `брака подписи ${failed}, сорвано квотой ${quotaFailed}, сбоев сети/сервиса ${netFailed}, ` +
      `цитат переписано ${rewritten}, тело длиннее предложения ${longBody}` +
      (recovered ? `, спасено вторым подходом ${recovered}` : "") +
      (rubricFlawed ? `, не дотянули до рубрики ${rubricFlawed}` : "") +
      (secondOpinions ? `, второе мнение ${secondOpinions} (спасено ${rescuedBySecond})` : ""),
  );

  // та же воронка в базу: по ней бот сам замечает, что что-то сломалось
  const { error: runErr } = await db.from("collect_runs").insert({
    raw: raw.length,
    prefiltered: kept.length,
    analyzed,
    written,
    junk: skippedDull,
    broken: failed,
    quota_failed: quotaFailed,
    hookless: skippedHookless,
    out_of_time: outOfTime,
    net_failed: netFailed,
    // реальная очередь анализа: prefiltered - это ВСЕ прошедшие фильтр,
    // а сюда попало не больше лимита партии (сводка считала недождавшихся
    // от 64 вместо 30 - живой случай 25.08)
    queued: hashed.length,
    sources: lastSourceCounts,
  });
  if (runErr) console.warn(`запись прогона в историю: ${runErr.message}`);

  // плановая остановка ночного сбора (полноценные модели кончились) - не
  // повод для замечаний в чат: неразобранное возьмёт утренний сбор
  if (plannedStop) console.log("ночной сбор остановлен по плану: полноценных моделей нет - замечаний не шлём");
  else await reportHealth(db, cfg);
  await heartbeatOk("collector");
}

main().catch(async (err) => {
  console.error("сбор упал:", err);
  if (!dry) {
    try {
      await heartbeatError("collector", String(err));
    } catch {
      // база недоступна — heartbeat проверит это по устаревшему last_ok
    }
  }
  process.exit(1);
});
