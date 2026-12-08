/**
 * Темы постов (08.12). Редакция: «очень много Биафры... я не хочу
 * повторения одного и того же. Никогда так не делай». Пять детей Биафры
 * пришли из разных репортажей Anefo с разными названиями - ни дубль
 * названия, ни фотосерия (queue.ts: seriesKey), ни событие (plan.ts:
 * eventKeys - город и год у них разные) их не поймали.
 *
 * Тема - редкое имя собственное в тексте поста: «Биафра», «Схипхол»,
 * «Роллинг Стоунз», «Хуэ». Редкое - встречается не больше чем в 2%
 * постов за последние месяцы (и не чаще трёх раз): «СССР», «Германия»,
 * «Сталинград» общие и темой не считаются. Два поста с общей редкой
 * темой - повтор: в резерве остаётся лучший, а тема, вышедшая в канал
 * за месяц, новый пост не пускает.
 */

const plain = (html: string | null | undefined) =>
  (html ?? "")
    .replace(/<a [^>]*>[\s\S]*?<\/a>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&[a-z]+;/g, " ");

/** Основы имён собственных: слово с заглавной не в начале предложения. */
export function properStems(html: string | null | undefined): string[] {
  const out = new Set<string>();
  for (const sentence of plain(html).split(/(?<=[.!?…])\s+|\n+/)) {
    const words = sentence.trim().split(/\s+/);
    words.forEach((raw, i) => {
      // начало предложения - не имя («Стюардесса держит...»), кроме
      // названия в кавычках («Битлз» на пресс-конференции)
      if (i === 0 && !raw.startsWith("«")) return;
      const w = raw.replace(/^[«"(]+/, "").match(/^[A-ZА-ЯЁ][a-zа-яё]{3,}/u)?.[0];
      if (w) out.add(w.toLowerCase().replace(/ё/g, "е").slice(0, 5));
    });
  }
  return [...out];
}

/** Сколько постов упоминают каждую основу. */
export function stemFrequency(corpus: Array<string | null | undefined>): Map<string, number> {
  const df = new Map<string, number>();
  for (const html of corpus) for (const s of properStems(html)) df.set(s, (df.get(s) ?? 0) + 1);
  return df;
}

/** Редкие основы поста - его темы. */
export function topicsOf(html: string | null | undefined, df: Map<string, number>, corpusSize: number): string[] {
  const limit = Math.max(3, Math.floor(corpusSize * 0.02));
  return properStems(html).filter((s) => (df.get(s) ?? 0) <= limit);
}

/**
 * Повторы тем в резерве: идём от лучшего поста к худшему, пост с темой,
 * уже занятой лучшим постом резерва или вышедшей недавно, - повтор.
 */
export function topicRepeats<T extends { id: number; score?: number | null; caption_html?: string | null }>(
  reserve: T[],
  recentPublished: Array<string | null | undefined>,
  df: Map<string, number>,
  corpusSize: number,
): Array<T & { topic: string }> {
  const taken = new Set<string>();
  for (const html of recentPublished) for (const t of topicsOf(html, df, corpusSize)) taken.add(t);
  const out: Array<T & { topic: string }> = [];
  const ranked = [...reserve].sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || b.id - a.id);
  for (const r of ranked) {
    const topics = topicsOf(r.caption_html, df, corpusSize);
    const hit = topics.find((t) => taken.has(t));
    if (hit) {
      out.push({ ...r, topic: hit });
      continue;
    }
    for (const t of topics) taken.add(t);
  }
  return out;
}
