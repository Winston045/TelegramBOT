/**
 * Сверка готового поста с источником перед резервом и публикацией.
 *
 * Редакция 29.11, после поста 7292 («семейный портрет немецкого солдата...
 * младенец будет раздавлен танком» - ничего из этого архив не сообщал):
 * правила промптов и страховки ловят известные виды выдумки, но никто не
 * сверял пост целиком. Здесь полноценная модель получает готовый текст,
 * метаданные архива, справки и сам снимок и вычёркивает каждое утверждение,
 * которого в источниках нет. Если неподтверждённой оказалась суть подписи
 * (кто, что, где), пост не идёт в канал.
 *
 * Модель здесь только ВЫЧЁРКИВАЕТ: ответ, в котором появились новые слова,
 * отбрасывается целиком (onlyDeletes) - проверка не должна сама выдумывать.
 */
import type { AppConfig } from "./config.js";
import { metadataBlock } from "./caption.js";
import { geminiJson, imagePart, type GeminiPart } from "./gemini.js";
import type { RawItem } from "./sources/types.js";

/** Метка сверки в tags: кадр с ней повторно не проверяется. */
export const VERIFY_MARK = "v1";

export type PostParts = {
  body: string;
  quotes: Array<{ open: string; text: string }>;
  footer: string;
};

const unescape = (t: string) =>
  t.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const escape = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** caption_html → текст поста, цитаты, футер (ссылка канала, хэштеги). */
export function splitPost(html: string): PostParts {
  const quotes: PostParts["quotes"] = [];
  for (const m of html.matchAll(/(<blockquote[^>]*>)([\s\S]*?)<\/blockquote>/g)) {
    quotes.push({ open: m[1] ?? "<blockquote>", text: unescape(m[2] ?? "").trim() });
  }
  const firstQuote = html.search(/\n?<blockquote/);
  const lastQuoteEnd = html.lastIndexOf("</blockquote>");
  let body: string;
  let footer: string;
  if (firstQuote >= 0) {
    body = html.slice(0, firstQuote);
    footer = html.slice(lastQuoteEnd + "</blockquote>".length);
  } else {
    const cut = html.search(/\n\n/);
    body = cut >= 0 ? html.slice(0, cut) : html;
    footer = cut >= 0 ? html.slice(cut) : "";
  }
  return { body: body.trim(), quotes, footer };
}

/**
 * Собрать пост обратно. Текст поста, если модель его не тронула, остаётся
 * прежним HTML (с жирным и курсивом); тронутый - простым текстом.
 */
export function joinPost(orig: PostParts, body: string, quotes: string[]): string {
  const sameBody = norm(unescape(orig.body)) === norm(body);
  let html = sameBody ? orig.body : escape(body.trim());
  quotes.forEach((q, i) => {
    const text = q.trim();
    if (!text) return;
    const was = orig.quotes[i];
    const open = was && norm(was.text) === norm(text) ? was.open : text.length > 200 ? "<blockquote expandable>" : "<blockquote>";
    html += `\n${open}${escape(text)}</blockquote>`;
  });
  return html + orig.footer;
}

const PREPOSITIONS = new Set(["с", "со", "в", "во", "на", "по", "у", "к", "из", "за", "под", "над", "для", "при", "о", "об", "от", "до", "через", "после"]);
const VERB_END = /(?:ют|ят|ет|ит|ут|ат|ёт|ется|ются|ится|ятся|утся|атся|ался|алась|ались|ал|ала|али|ил|ила|или)$/u;

/**
 * Начало текста поста вычеркнуто вместе с подлежащим: новое первое слово -
 * предлог или глагол («С помощью трафарета наносит...», «Осматривают
 * орудие...»), а прежде текст начинался с другого слова.
 */
export function lostSubject(before: string, after: string): boolean {
  const first = (t: string) => (t.toLowerCase().match(/[\p{L}\p{N}-]+/u)?.[0] ?? "");
  const a = first(after);
  if (!a || a === first(before)) return false;
  return PREPOSITIONS.has(a) || VERB_END.test(a);
}

/** Доля слов исходного текста, оставшихся после вычёркивания. */
export function keptShare(before: string, after: string): number {
  const b = words(before).length;
  return b ? words(after).length / b : 1;
}

const norm = (t: string) => t.replace(/\s+/g, " ").replace(/[«»"“”]/g, '"').trim().toLowerCase();
const words = (t: string) => (t.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length > 2);

/**
 * Новый текст - только вычеркивание из старого: каждое слово длиннее двух
 * букв уже было. Допускаем одно-два новых слова на склонение после
 * вычёркивания («портрет немецкого солдата» → «портрет солдата»).
 */
export function onlyDeletes(before: string, after: string): boolean {
  const had = new Set(words(before));
  const stems = new Set([...had].map((w) => w.slice(0, 5)));
  const fresh = words(after).filter((w) => !had.has(w) && !stems.has(w.slice(0, 5)));
  return fresh.length <= 1;
}

type Answer = {
  body?: string;
  quotes?: string[];
  removed?: string[];
  core_broken?: boolean;
  why?: string;
};

export function buildVerifyPrompt(item: RawItem, parts: PostParts, context?: string): string {
  const quoteLines = parts.quotes.length
    ? parts.quotes.map((q, i) => `Цитата ${i + 1}: ${q.text}`).join("\n")
    : "Цитат нет.";
  return `Ты фактчекер исторического телеграм-канала. Читатели доверяют каналу,
и одна выдумка стоит доверия всей ленты. Сверь готовый пост с источниками
и вычеркни всё, чего в них нет.

${metadataBlock(item, context)}
Снимок приложен.

ПОСТ:
Текст: ${unescape(parts.body)}
${quoteLines}

Что считается подтверждённым:
- то, что прямо сказано в метаданных архива или в справках выше, включая
  «ПОДРОБНОСТИ ИЗ АНГЛИЙСКОЙ ВИКИПЕДИИ»: они на английском - сверяй по
  смыслу, числа и даты должны совпасть. Факт, который есть в английских
  подробностях, подтверждён, даже если русской справки нет или она короче
  (редакция 11.12: сверка вычёркивала «241 американца и 58 французов» про
  Бейрут, хотя это первые строки английской статьи);
- страна общеизвестного места из метаданных: Схипхол - Нидерланды,
  Сомма - Франция, Хоэнасперг - Германия, Севастополь - Крым. Это не
  догадка, а география;
- то, что однозначно следует из метаданных в целом: снимок РИА Новости или
  «Истории России в фотографиях» о Великой Отечественной, Красная армия,
  Герой Советского Союза - значит, люди советские; «Буря в пустыне» -
  1991 год; Сталинград после освобождения - 1943 год;
- то, что однозначно видно на снимке: предметы, техника и её тип
  (истребитель, танк), действие, погода.

Поле «год» в метаданных бывает годом оцифровки или загрузки (Commons:
2011 у снимка 1991 года): если описание ясно говорит о другой дате,
верна дата из описания.

НЕ подтверждено, даже если похоже на правду:
- страна, армия, род войск, звание человека, если их нет в метаданных
  (по форме на снимке не угадывать);
- судьба людей в кадре (погибнет, ранен, не вернётся), если её не
  сообщает архив; семейное предание и приписка частного лица - не документ;
- дата и место, если в метаданных их нет или там заглушка коллекции
  («Europe», один год у всей коллекции);
- перевод многозначного слова исходника, выбранный наугад (фр. char - и
  танк, и повозка);
- оценки и фразы для настроения («трогательный снимок», «пришла беда»);
- любой факт справки, приложенный не к тому предмету или событию.

Что сделать:
1. Найди в тексте и в каждой цитате неподтверждённые утверждения.
2. Вычеркни их минимально: слово, оборот или предложение. Подтверждённое
   оставь дословно. НЕ дописывай и не перефразируй - только вычёркивай,
   поправив разве что окончание соседнего слова.
   Предложение после вычёркивания должно остаться грамотным: с подлежащим
   и сказуемым. Нельзя оставлять «Осматривают немецкое орудие» или «С
   помощью трафарета наносит звезду». Если неподтверждённое слово - само
   подлежащее, вычеркни только уточнение при нём («Бойцы Красной армии» →
   «Бойцы»), а не всё подлежащее.
   Не меняй число и род слов: «Советские офицеры и шотландский военный в
   килте» нельзя превращать в «Советский и шотландский военнослужащие в
   килте» - смысл поменялся. Если уточнение не вычеркнуть без перестройки
   фразы, оставь фразу как есть. Звание и роль, видимые на снимке (погоны,
   форма офицера), - подтверждены снимком.
   Обрывок без смысла («Танк оснащён специальными коробами.») хуже
   исходной фразы: если от предложения не остаётся сообщения, вычеркни его
   целиком.
   Вычёркивай то, что может оказаться неправдой, а не всё, что не написано
   слово в слово: уточнение, видимое на снимке или очевидное из контекста,
   оставь. Пересказ справки своими словами - не выдумка: «в октябре»
   при справке «23 октября», «восьмиметровый» при «8 метров высотой»,
   «барабанщик» при «English drummer» - подтверждено.
3. Цитату, от которой не осталось смысла, верни пустой строкой.
4. core_broken = true, если неподтверждённой оказалась суть текста поста
   (что за люди или техника, где, когда) и после вычёркивания текст поста
   теряет смысл. Тогда пост не выйдет.

Верни строго JSON без обёрток:
{"body": "<текст поста после вычёркивания>", "quotes": ["<цитата 1>", ...],
 "removed": ["<что вычеркнуто - почему>", ...], "core_broken": false, "why": "<если core_broken - почему>"}
Число элементов quotes - столько же, сколько цитат в посте. Ничего не
вычеркнуто - верни текст и цитаты как есть и пустой removed.`;
}

export type VerifyResult = {
  verdict: "ok" | "fixed" | "block" | "unsure";
  html: string;
  removed: string[];
  why?: string;
};

/**
 * Сверить пост. Сбой модели - исключение наверх (вызывающий решает, ждать
 * или отложить). «unsure» - ответ модели не годится (дописала своё или не
 * та форма): пост остаётся как был, сверка повторится в следующий раз.
 */
export async function verifyPost(
  item: RawItem,
  html: string,
  _cfg: AppConfig,
  context?: string,
  image?: Buffer | string,
): Promise<VerifyResult> {
  const parts = splitPost(html);
  const prompt: GeminiPart[] = [{ text: buildVerifyPrompt(item, parts, context) }];
  if (image) prompt.push(await imagePart(image));
  const res = await geminiJson<Answer>(prompt, { fullOnly: true, temperature: 0 });
  return applyVerdict(html, parts, res);
}

/** Ответ модели → итог сверки; отдельно от вызова - для тестов. */
export function applyVerdict(html: string, parts: PostParts, res: Answer): VerifyResult {
  const removed = (res.removed ?? []).map((r) => String(r).trim()).filter(Boolean);
  if (res.core_broken) return { verdict: "block", html, removed, why: res.why?.trim() || removed.join("; ") };
  const body = typeof res.body === "string" ? res.body.trim() : "";
  const quotes = Array.isArray(res.quotes) ? res.quotes.map((q) => String(q ?? "")) : [];
  if (!body || quotes.length !== parts.quotes.length) return { verdict: "unsure", html, removed };
  const origBody = unescape(parts.body);
  if (!onlyDeletes(origBody, body)) return { verdict: "unsure", html, removed };
  // сверка 29.11 рубила текст поста до обломка («С помощью трафарета
  // наносит на борт звезду...»): вычеркнуть больше трети текста или
  // оставить меньше трёх слов - не правка, а поломка. Такой пост - человеку
  if (keptShare(origBody, body) < 0.65 || words(body).length < 3) return { verdict: "unsure", html, removed };
  if (!/^[\p{Lu}\d«"]/u.test(body) || lostSubject(origBody, body)) return { verdict: "unsure", html, removed };
  for (let i = 0; i < quotes.length; i++) {
    if (!onlyDeletes(parts.quotes[i]!.text, quotes[i]!)) return { verdict: "unsure", html, removed };
  }
  const next = joinPost(parts, body, quotes);
  const changed = norm(unescape(next)) !== norm(unescape(html));
  return changed ? { verdict: "fixed", html: next, removed } : { verdict: "ok", html, removed: [] };
}
