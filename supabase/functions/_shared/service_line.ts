/**
 * Служебная строка в карточке кандидата у редакторов:
 * «#123 · Bundesarchiv · техника на земле».
 * По ней же вебхук находит кандидата, на которого ответили правкой.
 *
 * Редакция 2.0: вместо внутренних ключей («loc · observation») - имя
 * архива из атрибуции и рубрика ленты человеческим словом.
 */

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Имя архива - первая часть атрибуции до запятой или слэша. */
export function archiveName(attribution: string | null | undefined): string {
  const head = (attribution ?? "").split(/[,/]/)[0]?.trim() ?? "";
  return head.length <= 40 ? head : `${head.slice(0, 39).trim()}…`;
}

export function buildServiceLine(
  c: {
    id: number;
    source: string;
    attribution?: string | null;
  },
  /** рубрика ленты: «звёзды эпохи», «авиация» */
  label?: string,
): string {
  const parts = [archiveName(c.attribution) || c.source];
  if (label) parts.push(label);
  return `<i>#${c.id} · ${esc(parts.join(" · "))}</i>`;
}

/** Достаёт id кандидата из текста/подписи карточки ("#123 · Bundesarchiv · …"). */
export function parseCandidateId(text: string | undefined): number | undefined {
  const m = text?.match(/#(\d+) · /);
  return m ? Number(m[1]) : undefined;
}
