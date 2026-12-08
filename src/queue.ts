/**
 * Очередь анализа - последний рубеж перед тратой квоты Gemini: тридцать
 * слотов, и каждый стоит 1-2 запроса. Перемешивание по архивам делает
 * очередь представительной, но не защищает от двух бед (живой прогон
 * 31.08):
 *
 * - дубли названий: «Citation winners in the war production drive» занял
 *   ТРИ слота - дедуп по картинке ловит такое только после скачивания,
 *   когда слот уже потрачен;
 * - монокультура: ВМВ - ядро каждого архива, и резерв стал сплошной ВМВ
 *   (план публикаций 31.08 - десять постов ВМВ подряд). Планировщик
 *   чередует только то, что есть в резерве: лечить надо здесь, до анализа.
 *
 * Потолки МЯГКИЕ: если другого материала не хватило, свободные слоты
 * добираются придержанными кадрами - неполная очередь хуже перекошенной.
 */
import type { RawItem } from "./sources/types.js";
import { archiveKey, archiveNation, HOME_NATION } from "./plan.js";

/** Доля очереди, больше которой один архив не занимает (LOC брал 7 из 30). */
export const MAX_ARCHIVE_SHARE = 1 / 6;
/**
 * Доля очереди для одной страны архива. Потолок архива (1/6) страну не
 * держит: у США пять поставщиков (LOC дважды, NARA, Signal Corps, флот),
 * и вместе они брали треть очереди - а потом треть ленты (разбор 22.10:
 * американцы в 29% постов). Четверть - и сырья хватает, и перекоса нет.
 */
export const MAX_NATION_SHARE = 1 / 4;
/** Своей стране - половина очереди (решение редакции 26.10). */
export const MAX_HOME_SHARE = 1 / 2;
/** США - восьмая часть очереди (редакция 27.10: «очень много США»). */
export const MAX_USA_SHARE = 1 / 8;

/** Доля очереди для кадров ВМВ: половина - как мягкая доля эпохи в ленте. */
export const MAX_WW2_SHARE = 1 / 2;

/**
 * Рубрики вне военного ядра (src/rubrics.ts): все вместе - не больше
 * четверти очереди, каждая - не больше пятнадцатой части (2 из 30).
 * Квота Gemini - общий котёл, и ядро канала не должно голодать из-за
 * плакатов и концертов. Публикует рубрики всё равно планировщик, по
 * недельным потолкам; здесь - только сколько сырья им анализировать.
 */
export const MAX_RUBRICS_SHARE = 1 / 4;
export const MAX_ONE_RUBRIC_SHARE = 1 / 15;

/** Годы, по которым кадр до анализа считается ВМВ (тег эпохи ставит Gemini позже). */
const WW2_FROM = 1939;
const WW2_TO = 1945;

export type QueueCuts = {
  /** повторы названия: выброшены совсем, слот им не достанется */
  duplicates: number;
  /** придержаны потолком архива (могут вернуться добором) */
  archiveCapped: number;
  /** придержаны потолком ВМВ (могут вернуться добором) */
  ww2Capped: number;
  /** придержаны потолками рубрик (могут вернуться добором) */
  rubricCapped: number;
  /** придержаны потолком страны архива (могут вернуться добором) */
  nationCapped: number;
};

function titleKey(title?: string): string {
  return (title ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/**
 * Ключ фотосерии: первые пять слов названия. Репортаж Anefo -
 * это десятки кадров «Aankomst van 5 kinderen uit Biafra op Schiphol...»,
 * «Aankomst Rolling Stones op Schiphol...» с разными хвостами: точный
 * дубль названия их не ловит, и в резерв 07-08.12 легли четыре почти
 * одинаковых «Роллинг Стоунз» и пять детей Биафры. Из серии - один кадр.
 * Короткие названия (меньше трёх слов) в серию не сводим.
 */
export function seriesKey(title?: string): string {
  // числа остаются: в «Bundesarchiv Bild 183-1987-0313-500, Berlin» номер
  // и есть различие кадров, без него разные снимки сливались в серию
  const words = titleKey(title).split(" ").filter(Boolean);
  return words.length >= 3 ? words.slice(0, 5).join(" ") : "";
}

function isWw2(item: RawItem): boolean {
  return item.year !== undefined && item.year >= WW2_FROM && item.year <= WW2_TO;
}

/**
 * Собирает очередь анализа из перемешанного списка: порядок кандидатов
 * сохраняется, дубли названий выбрасываются, потолки архива и ВМВ
 * придерживают лишнее - с добором, если очередь не заполнилась.
 */
export function buildAnalysisQueue<T extends RawItem & { source: string }>(
  items: T[],
  limit: number,
  /** серии, уже лежащие в резерве или вышедшие недавно (seriesKey) */
  knownSeries: Set<string> = new Set(),
): { queue: T[]; cuts: QueueCuts } {
  const cuts: QueueCuts = { duplicates: 0, archiveCapped: 0, ww2Capped: 0, rubricCapped: 0, nationCapped: 0 };
  const nationCap = Math.max(2, Math.floor(limit * MAX_NATION_SHARE));
  const homeCap = Math.max(2, Math.floor(limit * MAX_HOME_SHARE));
  const usaCap = Math.max(1, Math.floor(limit * MAX_USA_SHARE));
  const capFor = (nation: string) =>
    nation === HOME_NATION ? homeCap : nation === "usa" ? usaCap : nationCap;
  const byNation = new Map<string, number>();
  const archiveCap = Math.max(2, Math.ceil(limit * MAX_ARCHIVE_SHARE));
  const ww2Cap = Math.max(2, Math.ceil(limit * MAX_WW2_SHARE));
  const rubricsCap = Math.max(1, Math.floor(limit * MAX_RUBRICS_SHARE));
  const oneRubricCap = Math.max(1, Math.ceil(limit * MAX_ONE_RUBRIC_SHARE));
  const byRubric = new Map<string, number>();
  let rubrics = 0;

  const seenTitles = new Set<string>();
  const seenSeries = new Set(knownSeries);
  const byArchive = new Map<string, number>();
  let ww2 = 0;
  const queue: T[] = [];
  const held: T[] = [];

  for (const item of items) {
    if (queue.length >= limit) break;
    const t = titleKey(item.title);
    if (t) {
      if (seenTitles.has(t)) {
        cuts.duplicates++;
        continue;
      }
      seenTitles.add(t);
    }
    const series = seriesKey(item.title);
    if (series) {
      if (seenSeries.has(series)) {
        cuts.duplicates++;
        continue;
      }
      seenSeries.add(series);
    }
    const archive = archiveKey(item.attribution) || item.source;
    if ((byArchive.get(archive) ?? 0) >= archiveCap) {
      cuts.archiveCapped++;
      held.push(item);
      continue;
    }
    if (isWw2(item) && ww2 >= ww2Cap) {
      cuts.ww2Capped++;
      held.push(item);
      continue;
    }
    const nation = archiveNation(item.attribution, item.source);
    if (nation && (byNation.get(nation) ?? 0) >= capFor(nation)) {
      cuts.nationCapped++;
      held.push(item);
      continue;
    }
    if (item.rubric && (rubrics >= rubricsCap || (byRubric.get(item.rubric) ?? 0) >= oneRubricCap)) {
      cuts.rubricCapped++;
      continue;
    }
    byArchive.set(archive, (byArchive.get(archive) ?? 0) + 1);
    if (nation) byNation.set(nation, (byNation.get(nation) ?? 0) + 1);
    if (isWw2(item)) ww2++;
    if (item.rubric) {
      rubrics++;
      byRubric.set(item.rubric, (byRubric.get(item.rubric) ?? 0) + 1);
    }
    queue.push(item);
  }

  // добор: материала других эпох и архивов не хватило - лучше заполнить
  // очередь придержанными, чем жечь день на неполной партии
  // Добор не возвращает США сверх их доли: иначе придержанные потолком
  // американские кадры возвращались в хвост и съедали недобор (27.10)
  for (const item of held) {
    if (queue.length >= limit) break;
    const nation = archiveNation(item.attribution, item.source);
    if (nation === "usa" && (byNation.get(nation) ?? 0) >= usaCap) continue;
    if (nation) byNation.set(nation, (byNation.get(nation) ?? 0) + 1);
    queue.push(item);
  }

  return { queue, cuts };
}
