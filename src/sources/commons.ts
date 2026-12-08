/**
 * Wikimedia Commons — не только Бундесархив: там лежат оцифровки военных
 * архивов разных стран (Имперский военный музей Британии, РИА Новости,
 * Национальный архив США, Австралийский военный мемориал...). Один адаптер
 * ходит по пулу категорий из config, давая каналу разные страны и фронты.
 *
 * У большинства архивов (кроме Бундесархива) места в заголовке файла нет —
 * такие записи пропускаем дальше только с содержательным описанием,
 * из которого модель возьмёт контекст.
 */
import type { SourceConfig } from "../config.js";
import type { RawItem, SourceAdapter } from "./types.js";
import type { CursorStore } from "../cursors.js";
import { mapCommonsPage, type CommonsPage } from "./bundesarchiv.js";
import { WIKIMEDIA_UA, wikiIntro } from "../wiki.js";
import { isBlocked, noteOk, noteRateLimit } from "../hostguard.js";

const API = "https://commons.wikimedia.org/w/api.php";

/** Сколько тем файла пробуем как справку о событии. */
const MAX_EVENT_TOPICS = 2;

/** Без места нужен хотя бы такой длины текст описания — иначе брак. */
const MIN_DESC_WITHOUT_PLACE = 60;

/** Викисклад отказал серией 429 - до конца прогона его не трогаем. */
export class CommonsBlockedError extends Error {}

/** Пауза между запросами к API, чтобы не собирать 429 на ровном месте. */
export const POLITE_GAP_MS = 1_200;
/** Бюджет времени на весь источник: медленный архив не должен съесть прогон. */
const COMMONS_TIME_BUDGET_MS = 6 * 60_000;
/** Ожидания перед повторами при 429 - лимит Викимедиа держится минутами. */
const RETRY_DELAYS_MS = [3_000, 12_000, 30_000];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Один запрос к API Commons. Экспортирован ради проверки источников:
 * scripts/sources-check.ts опрашивает каждый архив отдельно, чтобы было
 * видно, кто из них жив, а кто сменил имя категории.
 */
export async function searchCategory(
  category: string,
  term: string,
  limit: number,
  offset: number,
  deep = false,
): Promise<CommonsPage[]> {
  const url = new URL(API);
  url.searchParams.set("action", "query");
  url.searchParams.set("format", "json");
  url.searchParams.set("formatversion", "2");
  url.searchParams.set("generator", "search");
  // incategory видит только файлы, лежащие в категории напрямую; у
  // тематических категорий («Gulf War») файлы разложены по подкатегориям,
  // и тогда нужен deepcat - поиск по дереву подкатегорий
  url.searchParams.set("gsrsearch", `${deep ? "deepcat" : "incategory"}:"${category}" ${term}`.trim());
  url.searchParams.set("gsrnamespace", "6"); // File:
  url.searchParams.set("gsrlimit", String(Math.min(limit, 50)));
  url.searchParams.set("gsroffset", String(offset));
  url.searchParams.set("prop", "imageinfo");
  url.searchParams.set("iiprop", "url|size|extmetadata");
  // рендер вместо оригинала: у NARA и IWM оригиналы - гигантские .tif,
  // которые Телеграм не примет; thumburl всегда jpeg разумного размера
  url.searchParams.set("iiurlwidth", "1600");
  url.searchParams.set(
    "iiextmetadatafilter",
    "ImageDescription|DateTimeOriginal|LicenseShortName|Artist|Credit",
  );

  // Викимедиа режет датацентровые адреса (GitHub Actions) кодом 429 и
  // требует контакт в User-Agent. Живой прогон 14.08: девять запросов
  // подряд за три секунды - все девять архивов получили 429, и партия
  // осталась без Commons целиком. Поэтому вежливый темп и ретраи.
  for (let attempt = 0; ; attempt++) {
    if (isBlocked(url)) throw new CommonsBlockedError(`commons: ${category} - Викисклад отдыхает после 429`);
    const res = await fetch(url, {
      headers: {
        "user-agent": WIKIMEDIA_UA,
        accept: "application/json",
      },
      signal: AbortSignal.timeout(30_000),
    });
    if (res.ok) {
      noteOk(url);
      const body = (await res.json()) as { query?: { pages?: CommonsPage[] } };
      return body.query?.pages ?? [];
    }
    const delay = RETRY_DELAYS_MS[attempt];
    if (res.status === 429 && delay === undefined) {
      // три ожидания (3, 12, 30 с) не помогли - бан всерьёз: Викисклад
      // до конца прогона не трогаем, иначе следующие архивы его продлят
      noteRateLimit(url, { now: true });
      throw new CommonsBlockedError(`commons: ${category} → HTTP 429`);
    }
    if (res.status !== 429 || delay === undefined) {
      throw new Error(`commons: ${category} → HTTP ${res.status}`);
    }
    // Retry-After в секундах, если сервер его прислал
    const after = Number(res.headers.get("retry-after"));
    await sleep(Number.isFinite(after) && after > 0 ? Math.min(after * 1000, 30_000) : delay);
  }
}

/**
 * Фабрика: тот же обход категорий Commons под своим именем и со СВОИМИ
 * курсорами. Нужна источнику «events» (знаковые события) - если бы он
 * делил с commons курсор ротации архивов, два источника сбивали бы друг
 * другу очередь обхода.
 */
export function commonsAdapter(name: string): SourceAdapter {
  return {
  name,

  async fetch(limit, cfg: SourceConfig, cursors: CursorStore): Promise<RawItem[]> {
    const archives = cfg.archives ?? [];
    if (!archives.length) {
      console.warn(`  ${name}: пул архивов в config пуст`);
      return [];
    }
    const sharedTerms = cfg.categories?.length ? cfg.categories : [""];
    const perArchive = Math.max(5, Math.ceil(limit / archives.length));
    // выдачу каждого архива держим отдельно: в конце сливаем по кругу,
    // иначе первый архив списка (Бундесархив) занимал весь лимит, а
    // дописанные в конец (Anefo, Signal Corps) не доходили никогда
    const byArchive: RawItem[][] = [];
    // стартовый архив сдвигается каждый прогон - при малом лимите очередь
    // обходит весь пул за несколько заходов, а не долбит одни и те же
    const startIdx = await cursors.get(name, "archive-start");
    const rotated = archives.map(
      (_, i) => archives[(i + startIdx) % archives.length]!,
    );

    let requests = 0;
    const deadline = Date.now() + COMMONS_TIME_BUDGET_MS;
    for (const archive of rotated) {
      if (Date.now() > deadline) {
        console.warn(`  ${name}: бюджет времени исчерпан, архивов пройдено ${requests}`);
        break;
      }
      const items: RawItem[] = [];
      // у архива могут быть свои слова: у РИА Новости в названиях файлов
      // нет годов, ей нужен пустой фильтр — просто листаем категорию
      const terms = archive.terms?.length ? archive.terms : sharedTerms;
      // ротация поисковых слов и смещение внутри слова — как в других
      // источниках, чтобы каждый день приходила новая страница выдачи
      // один архив может стоять в пуле дважды - для ядра и для рубрики
      // (Anefo: военное и культура). Курсоры у них свои, иначе записи
      // сбивали бы друг другу очередь слов. У записей ядра ключ прежний,
      // чтобы не откатить накопленные позиции
      const cursorId = archive.rubric ? `${archive.category}#${archive.rubric}` : archive.category;
      const termIdx = await cursors.get(name, `term:${cursorId}`);
      const term = terms[termIdx % terms.length] ?? "";
      const offKey = `off:${cursorId}:${term}`;
      const offset = await cursors.get(name, offKey);

      let pages: CommonsPage[];
      try {
        // пауза перед каждым следующим архивом: девять запросов подряд
        // Викимедиа считает наплывом и отбивает все разом
        if (requests++) await sleep(POLITE_GAP_MS);
        pages = await searchCategory(archive.category, term, perArchive, offset, archive.deep);
      } catch (err) {
        console.warn(`  ${name}: ${archive.attribution} — ${(err as Error).message}`);
        // Викисклад отказал всерьёз - остальные архивы того же сервера
        // только продлят бан; собранное до этого остаётся
        if (err instanceof CommonsBlockedError) break;
        continue;
      }
      if (pages.length === 0 && offset === 0) {
        console.warn(
          `  ${name}: категория "${archive.category}" по "${term}" пуста — проверьте имя`,
        );
      }

      for (const page of pages) {
        const item = mapCommonsPage(page, {
          lang: archive.lang,
          attributionPrefix: archive.attribution,
        });
        if (!item) continue;
        if (archive.rubric) item.rubric = archive.rubric;
        // свой стоп-фильтр архива: Fortepan по военным словам всё равно
        // приносил Будапешт-1956, который редакция удаляла (разбор 22.11)
        if (archive.exclude && new RegExp(archive.exclude, "i").test(`${item.title ?? ""} ${item.description ?? ""}`)) continue;
        // без места пропускаем только записи с содержательным описанием
        if (!item.place && (item.description?.length ?? 0) < MIN_DESC_WITHOUT_PLACE) continue;
        items.push(item);
      }

      // смещение внутри слова: когда очередь снова дойдёт до этого года,
      // продолжим с того же места (или с начала, если выдача кончилась)
      await cursors.set(name, offKey, pages.length < perArchive ? 0 : offset + pages.length);
      // год меняется КАЖДЫЙ запуск. Раньше - только по исчерпанию выдачи,
      // и на гигантских категориях бот неделями сидел в первом годе списка:
      // живая лента превратилась в сплошную ПМВ
      await cursors.set(name, `term:${cursorId}`, termIdx + 1);
      if (items.length) byArchive.push(items);
    }

    await cursors.set(name, "archive-start", (startIdx + 1) % archives.length);
    // слияние по кругу: первый кадр каждого архива, потом второй и так
    // далее - срез любой длины остаётся представительным
    const merged: RawItem[] = [];
    for (let row = 0; merged.length < limit; row++) {
      const before = merged.length;
      for (const list of byArchive) {
        const item = list[row];
        if (item) merged.push(item);
        if (merged.length >= limit) break;
      }
      if (merged.length === before) break; // все списки исчерпаны
    }
    return merged;
  },

  /**
   * Подписи архивов вроде «Frankreich, Lorettohöhe, Artilleriebeschuss» -
   * это одна строка, из которой познавательную цитату не сделать. Зато у
   * файла есть тематические категории (люди, сражения, корабли), и по ним
   * находится статья Википедии - её вступление и даёт материал для
   * развёрнутой справки. Факты остаются документальными, не выдуманными.
   */
  async details(item: RawItem): Promise<string | undefined> {
    try {
      const topics = await fileTopics(item.sourceId, item.title);
      if (!topics.length) return undefined;
      // не больше двух статей о событии: лимит Википедии нужнее справке о
      // предмете в кадре (subject_wiki), а перебор восьми тем на кадр его
      // выжигал (полный сбор 22.10 - десятки 429 подряд)
      for (const topic of topics.slice(0, MAX_EVENT_TOPICS)) {
        const intro = (await wikiIntro("ru", topic)) ?? (await wikiIntro("en", topic));
        if (intro && intro.length >= 200) {
          // справка о СОБЫТИИ или месте - фон, а не изюминка: из неё
          // модель лепила штабные сводки («целью сражения за Пашендаль был
          // захват высот...»). Это сказано ей прямо
          // (08.11) фон может дать и ставки - одну-две фразы о том, что
          // это было и чем кончилось, - но не ход операции
          return `Справка из Википедии о событии или теме снимка («${topic}») - это ФОН: брать из неё только то, что прямо объясняет происходящее на фото, или одну-две фразы ставок (что это было и чем кончилось для людей в кадре); ход операций и цели наступлений - брак:\n${intro}`;
        }
      }
      return undefined;
    } catch {
      return undefined;
    }
  },
  };
}

export const commons = commonsAdapter("commons");

/**
 * Знаковые события вне войны: та же механика Commons, но пул - точечные
 * категории конкретных событий, а не архивы-поставщики. Урок PastVu:
 * мирное нельзя брать «по местам и годам» - листание городов приносило
 * соборы и колонны без крючка. Событийный кадр («Гинденбург» горит,
 * монтажник на балке Эмпайр-стейт) сам несёт момент, редкость или
 * человеческую историю. Долю мирного в ленте держит планировщик.
 */
export const events = commonsAdapter("events");
/** Звёзды эпохи (2.0): мировые знаменитости - свой пул, свои курсоры и свой вес. */
export const stars = commonsAdapter("stars");
/** 2.0 (07.12): нравы и криминал по эталону редакции - commons-механика. */
export const society = commonsAdapter("society");
/** 2.0 (07.12): войны второй половины века - commons-механика. */
export const postwar = commonsAdapter("postwar");
/** 2.0 (08.12): весь мир - Азия, Африка, Латинская Америка, Испания. */
export const world = commonsAdapter("world");

// служебные категории Викисклада, из которых темы не выйдет
const SERVICE_CATEGORY =
  /images? from|photographs? from|files? from|media (from|needing)|cc-|pd-|licen|scan|uploaded|wikimedia|self-published|extracted|retouched|flickr|taken (on|with)|\bde\b-|german federal archive/i;

/**
 * Категории-пересечения, которые есть только на Викискладе: «1944 in
 * Mulhouse», «Photographs by Horst Sturm», «Willys MB during World War
 * II», «Construction workers in Berlin (East) 1968». Статьи с таким
 * названием в Википедии нет, а запрос тратит её лимит - полный сбор 22.10
 * спросил по восемь таких тем на кадр, и все ушли в 429.
 */
export const COMMONS_ONLY_CATEGORY =
  /^\d{4}s? in |\b(photographs|pictures|portraits|images) (by|of)\b|black and white|\bin (\w+ )?service\b|during world war|\b(1[89]|20)\d{2}$|^people (of|in|with)|^(men|women|children|soldiers|groups?) (of|in|with)\b/i;

/** Тематические категории файла: сперва те, что перекликаются с заголовком. */
async function fileTopics(pageId: string, title?: string): Promise<string[]> {
  const url = new URL(API);
  url.searchParams.set("action", "query");
  url.searchParams.set("format", "json");
  url.searchParams.set("formatversion", "2");
  url.searchParams.set("pageids", pageId);
  url.searchParams.set("prop", "categories");
  url.searchParams.set("cllimit", "50");
  url.searchParams.set("clshow", "!hidden");

  if (isBlocked(url)) return [];
  const res = await fetch(url, {
    headers: { "user-agent": WIKIMEDIA_UA },
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status === 429) noteRateLimit(url);
  if (!res.ok) return [];
  noteOk(url);
  const body = (await res.json()) as {
    query?: { pages?: Array<{ categories?: Array<{ title: string }> }> };
  };
  // слова заголовка задают тему кадра: категория, которая с ними
  // пересекается, почти всегда и есть предмет съёмки
  const titleWords = new Set(
    (title ?? "")
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((w) => w.length > 3),
  );
  const relevance = (cat: string) =>
    cat
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((w) => titleWords.has(w)).length;

  return (body.query?.pages?.[0]?.categories ?? [])
    .map((c) => c.title.replace(/^Category:/, ""))
    .filter((t) => !SERVICE_CATEGORY.test(t) && !COMMONS_ONLY_CATEGORY.test(t) && !/^\d{4}$/.test(t))
    .sort((a, b) => relevance(b) - relevance(a) || a.length - b.length)
    .slice(0, 8);
}
