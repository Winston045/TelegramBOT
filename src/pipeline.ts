/**
 * Доводка подписи после анализа - ОДИН конвейер для сбора и предпросмотра.
 *
 * Раньше шаги жили копиями в scripts/collect.ts и scripts/caption-preview.ts,
 * и предпросмотр мог показать не то, что потом уйдёт в канал: справка о
 * людях и правка текста поста попали в сбор раньше, чем в предпросмотр.
 * Теперь порядок один:
 * 1. справки из Википедии: о предмете (технике, человеке) и о событии;
 * 2. редактор цитаты (critic.ts) - видит обе справки и людей в тексте;
 * 3. страховки по очереди: числа из источников, копия примера, штампы;
 * 4. проверка рубрики;
 * 5. валидатор, а при браке года в изюминке - пост без изюминки.
 */
import type { AppConfig } from "./config.js";
import type { Analysis } from "./analyze.js";
import { assembleCaptionHtml, descriptiveSentences, type GeneratedCaption } from "./caption.js";
import { reviewQuote } from "./critic.js";
import { guardBanal, guardLore, guardCliches, guardCopies, guardNumbers, withoutQuote, type NumbersVerdict } from "./factcheck.js";
import { rubricCaptionFlaw, type Rubric } from "./rubrics.js";
import type { RawItem } from "./sources/types.js";
import { validateCaption, type ValidationResult } from "./validate.js";
import { articleEvidence, eventReference, subjectReference } from "./wiki.js";

/** checked - редактор действительно ответил (не сбой, не пропуск) */
export type Reviewed = { caption: GeneratedCaption; rewritten: boolean; checked?: boolean };

export type FinishOptions = {
  item: RawItem & { source?: string };
  cfg: AppConfig;
  analysis: Analysis;
  /** описание с карточки архива и справка о событии из категорий Commons */
  extraContext?: string;
  rubric?: Rubric;
  /** false - на исходе бюджета: без справок и редактора, как есть */
  full: boolean;
  /**
   * Как звать редактора. Сбор оборачивает вызов ожиданием занятых
   * моделей (reviewWithWait), предпросмотр зовёт напрямую.
   */
  review: (call: () => Promise<Reviewed>, generated: GeneratedCaption) => Promise<Reviewed>;
  log: (message: string) => void;
};

export type FinishResult = {
  caption: GeneratedCaption;
  html: string;
  check: ValidationResult;
  rewritten: boolean;
  /** редактор посмотрел цитату: без этого перепись ничего не пишет */
  checked: boolean;
  /** кадр рубрики не дотянул до рубрики - в резерв не идёт */
  rubricFlaw?: string;
  /** сколько предложений в теле (норма - одно) */
  sentences: number;
  references: { subject?: string; event?: string };
};

/** Справки к кадру: о предмете и о событии; одна статья дважды не нужна. */
export async function fetchReferences(
  analysis: Pick<Analysis, "subject_wiki" | "event_wiki">,
): Promise<{ subject?: string; event?: string }> {
  const subject = analysis.subject_wiki ? await subjectReference(analysis.subject_wiki) : undefined;
  const sameArticle =
    analysis.event_wiki &&
    analysis.subject_wiki &&
    analysis.event_wiki.trim().toLowerCase() === analysis.subject_wiki.trim().toLowerCase();
  const event = analysis.event_wiki && !sameArticle ? await eventReference(analysis.event_wiki) : undefined;
  return { subject, event };
}

const STOP = new Set("with from that this were their have which during after before photograph photo image original finding described about collection series release status public camera operator scene base country".split(" "));

/**
 * Контекст сверки (src/verify.ts): описание со страницы архива, вступления
 * справок и подробности из полных английских статей о предмете и событии
 * (wiki.ts: articleEvidence) - по числам поста и словам описания архива.
 */
export async function evidenceDetails(
  tags: { subject_wiki?: string; event_wiki?: string },
  item: { title?: string; description?: string },
  html: string,
): Promise<string[]> {
  const plainText = html.replace(/<[^>]+>/g, " ");
  const numbers = [...new Set(plainText.match(/\d[\d\s.,]*\d|\d{2,}/g) ?? [])]
    .map((n) => n.replace(/[\s.,]/g, ""))
    .filter((n) => n.length >= 2);
  const words = [
    ...new Set(
      `${item.title ?? ""} ${(item.description ?? "").slice(0, 600)}`
        .toLowerCase()
        .match(/[a-z][a-z-]{3,}/g) ?? [],
    ),
  ].filter((w) => !STOP.has(w)).slice(0, 30);
  const titles = [...new Set([tags.subject_wiki, tags.event_wiki].filter((t): t is string => Boolean(t && t.trim() && t !== "-")))];
  const details: string[] = [];
  for (const t of titles) {
    const ev = await articleEvidence(t, { numbers, words });
    if (ev) details.push(`ПОДРОБНОСТИ ИЗ АНГЛИЙСКОЙ ВИКИПЕДИИ («${t}»):\n${ev}`);
  }
  return details;
}

export async function verifyContext(
  tags: { subject_wiki?: string; event_wiki?: string },
  item: { title?: string; description?: string },
  html: string,
  extraContext?: string,
): Promise<string | undefined> {
  const refs = await fetchReferences(tags);
  const details = await evidenceDetails(tags, item, html);
  return [extraContext, refs.subject, refs.event, ...details].filter(Boolean).join("\n\n") || undefined;
}

export async function finishCaption(o: FinishOptions): Promise<FinishResult> {
  const { item, cfg, analysis: a, extraContext, rubric, log } = o;
  const tag = `[${item.source ?? "?"}] ${item.sourceId}`;

  const references = o.full ? await fetchReferences(a) : {};
  if (references.subject) log(`  справка о предмете: «${a.subject_wiki}» ${tag}`);
  if (references.event) log(`  справка о событии: «${a.event_wiki}» ${tag}`);
  // для редактора и проверок справки - одно поле контекста
  // справка о предмете - тема изюминки, о событии при ней - только фон
  // (редакция 23.11: автомат назван в тексте, а цитата о битве за Выборг)
  const eventRef =
    references.event && references.subject
      ? `ФОН, НЕ ТЕМА ЦИТАТЫ: в посте есть предмет со справкой выше - изюминка о нём, отсюда разве что одна деталь.\n${references.event}`
      : references.event;
  const refs = [references.subject, eventRef].filter(Boolean).join("\n\n") || undefined;

  const reviewed: Reviewed = o.full
    ? await o.review(
        () => reviewQuote(item, cfg, a, extraContext, refs, { throwBusy: true, people: a.people }),
        a,
      )
    : { caption: a, rewritten: false };
  if (reviewed.rewritten) log(`  цитата переписана редактором: ${tag}`);

  // числа изюминки должны быть в источниках (src/factcheck.ts)
  const sources = [item.title, item.description, item.place, extraContext, refs].filter(Boolean).join("\n");
  // страховки по очереди: каждая видит итог предыдущей
  const guards: Array<(r: Reviewed) => NumbersVerdict> = [
    (r) => guardNumbers(r, a, sources),
    (r) => guardCopies(r, a),
    (r) => guardCliches(r, a),
    (r) => guardBanal(r, a),
    (r) => guardLore(r, a),
  ];
  for (const guard of guards) {
    const check = guard(reviewed);
    if (check.outcome === "ok") continue;
    const what = check.outcome === "editor_rejected" ? "правка редактора отклонена" : "изюминка снята";
    log(`  ${check.bad.join(", ")} - ${what}: ${tag}`);
    reviewed.caption = check.caption;
  }

  // кадр рубрики обязан быть видимо рубрикой: повседневность - только
  // изюминкой, плакат - названным плакатом
  const rubricFlaw = rubric ? rubricCaptionFlaw(rubric, reviewed.caption) : undefined;
  const sentences = descriptiveSentences(reviewed.caption.caption);

  let html = assembleCaptionHtml(reviewed.caption, item, cfg.channel);
  // контекст (описание с карточки, справки) - легальный источник фактов,
  // его годы валидатор тоже должен знать
  const context = [extraContext, refs].filter(Boolean).join("\n");
  const meta = { ...item, context: context || undefined };
  let check = validateCaption(html, meta);
  // год не из источников в изюминке - снимаем изюминку, а не весь кадр
  if (!check.ok && !rubricFlaw) {
    for (const alt of withoutQuote(reviewed.caption)) {
      if (rubric && rubricCaptionFlaw(rubric, alt)) break;
      const altHtml = assembleCaptionHtml(alt, item, cfg.channel);
      if (!validateCaption(altHtml, meta).ok) continue;
      log(`  ${check.reason} - изюминка снята: ${tag}`);
      reviewed.caption = alt;
      html = altHtml;
      check = { ok: true };
      break;
    }
  }

  return {
    caption: reviewed.caption,
    html,
    check,
    rewritten: reviewed.rewritten,
    checked: reviewed.checked === true,
    rubricFlaw,
    sentences,
    references,
  };
}
