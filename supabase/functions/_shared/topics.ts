/**
 * Темы постов (08.12). Редакция: «очень много Биафры... я не хочу
 * повторения одного и того же. Никогда так не делай». Пять детей Биафры
 * пришли из разных репортажей Anefo с разными названиями - ни дубль
 * названия, ни фотосерия (queue.ts: seriesKey), ни событие (plan.ts:
 * eventKeys - город и год у них разные) их не поймали.
 *
 * Тема - статья о предмете или событии кадра (анализ называет её сам) и
 * имя собственное в теле поста, если они редкие: не чаще 2% (имена -
 * 1,5%) постов за 120 дней и не меньше шести. «World War II», «СССР»,
 * «Сталинград» общие и темой не считаются. Два поста с общей темой -
 * повтор: в резерве остаётся лучший, а тема, вышедшая в канал за месяц,
 * новый пост не пускает. Первая версия брала имена по одному слову и
 * склеила Луи и Нила Армстронгов, двух разных Василиев - сняла 22 поста
 * из 40; ошибочно снятые возвращены (scripts/unreject.ts).
 */

type Row = { caption_html?: string | null; tags?: Record<string, unknown> | null };

/** Тело поста без цитат, места-года и подписи канала. */
const body = (html: string | null | undefined) =>
  (html ?? "")
    .split(/<blockquote/i)[0]!
    .replace(/<a [^>]*>[\s\S]*?<\/a>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&[a-z]+;/g, " ");

const stem = (w: string) => w.toLowerCase().replace(/ё/g, "е").slice(0, 5);

/**
 * Имена собственные тела поста: подряд идущие слова с заглавной - одно
 * имя («Луи Армстронг» и «Нил Армстронг» - разные). Первое слово
 * предложения - не имя, кроме названия в кавычках («Битлз»).
 */
export function properStems(html: string | null | undefined): string[] {
  const out = new Set<string>();
  for (const sentence of body(html).split(/(?<=[.!?…])\s+|\n+/)) {
    const words = sentence.trim().split(/\s+/);
    let run: string[] = [];
    let fromStart = false;
    const flush = () => {
      // «Трубач Луи Армстронг» - первое слово предложения в длинной цепочке
      // скорее роль, чем имя: остаётся «луи армст»
      if (fromStart && run.length >= 3) run = run.slice(1);
      if (run.length) out.add(run.join(" "));
      run = [];
      fromStart = false;
    };
    const capital = (raw: string | undefined) =>
      raw?.replace(/^[«"(]+/, "").match(/^[A-ZА-ЯЁ][a-zа-яё]{2,}/u)?.[0];
    words.forEach((raw, i) => {
      const w = capital(raw);
      // первое слово предложения - имя, если в кавычках или если за ним
      // ещё одно имя: «Нил Армстронг идёт...», а не «Стюардесса несёт...»
      const opensName = i === 0 && !/[,;:»")]$/.test(raw) && Boolean(capital(words[1]));
      const name = w && (i > 0 || raw.startsWith("«") || opensName);
      if (name) {
        if (i === 0 && !raw.startsWith("«")) fromStart = true;
        run.push(stem(w));
      }
      else flush();
      if (/[,;:»")]$/.test(raw)) flush();
    });
    flush();
  }
  return [...out];
}

/**
 * Ключи темы поста: статьи Википедии о предмете и событии кадра (их
 * называет анализ: «Nigerian Civil War», «The Rolling Stones», «Battle
 * of the Somme») и имена из тела поста - имена только в своей рубрике
 * (Одесса в «городе» и Одесса в «судьбе» - не повтор).
 */
export function topicKeys(r: Row): string[] {
  const keys: string[] = [];
  const feed = typeof r.tags?.feed === "string" ? r.tags.feed : "";
  const wiki = (f: string) => {
    const v = r.tags?.[f];
    return typeof v === "string" && v.trim() && v.trim() !== "-" ? v.trim().toLowerCase() : "";
  };
  // предмет - везде: второй F-15 или вторые «Роллинг Стоунз» - повтор;
  // событие - в своей рубрике: сбитый над Сталинградом разведчик и
  // сталинградские руины - разные посты, а пять детей Биафры - нет
  if (wiki("subject_wiki")) keys.push(`w:${wiki("subject_wiki")}`);
  if (wiki("event_wiki")) keys.push(`w:${feed}:${wiki("event_wiki")}`);
  for (const n of properStems(r.caption_html)) keys.push(`n:${feed}:${n}`);
  return keys;
}

/** Сколько постов несут каждый ключ. */
export function stemFrequency(corpus: Row[]): Map<string, number> {
  const df = new Map<string, number>();
  for (const r of corpus) for (const k of new Set(topicKeys(r))) df.set(k, (df.get(k) ?? 0) + 1);
  return df;
}

/** Редкие ключи поста - его темы. Частые («World War II», «СССР») - не темы. */
export function topicsOf(r: Row, df: Map<string, number>, corpusSize: number): string[] {
  // Биафра 08.12 - в пяти постах; Сталинград и Москва - в десятках
  const wikiLimit = Math.max(6, Math.floor(corpusSize * 0.02));
  const nameLimit = Math.max(6, Math.floor(corpusSize * 0.015));
  return topicKeys(r).filter((k) => (df.get(k) ?? 0) <= (k.startsWith("w:") ? wikiLimit : nameLimit));
}

/** Постов одной темы в резерве - не больше (лучшие по оценке). */
export const TOPIC_RESERVE_CAP = 2;

/**
 * Схема повторов (08.12, редакция: «пусть тема выходит и дальше, но не
 * подряд, не через день»):
 * 1. один кадр и одна фотосерия - никогда дважды (seen_hashes, queue.ts:
 *    seriesKey);
 * 2. тема в резерве - не больше TOPIC_RESERVE_CAP лучших постов: запас на
 *    будущее без потопа (здесь и в сборе);
 * 3. тема в канале - не чаще раза в FEED_MEMORY_DAYS (две недели): ключи
 *    темы идут в сетку вместе с ключами события (scripts/publish.ts);
 * 4. карточки в чате - тема не дважды за партию (send-candidates.ts).
 *
 * Повторы тем в резерве: идём от лучшего поста к худшему, пост, чья тема
 * уже занята TOPIC_RESERVE_CAP лучшими, - лишний.
 */
export function topicRepeats<T extends Row & { id: number; score?: number | null }>(
  reserve: T[],
  df: Map<string, number>,
  corpusSize: number,
  cap = TOPIC_RESERVE_CAP,
): Array<T & { topic: string }> {
  const held = new Map<string, number>();
  const out: Array<T & { topic: string }> = [];
  const ranked = [...reserve].sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || b.id - a.id);
  for (const r of ranked) {
    const topics = topicsOf(r, df, corpusSize);
    const full = topics.find((t) => (held.get(t) ?? 0) >= cap);
    if (full) {
      out.push({ ...r, topic: full.replace(/^[wn]:([a-z]*:)?/, "") });
      continue;
    }
    for (const t of topics) held.set(t, (held.get(t) ?? 0) + 1);
  }
  return out;
}
