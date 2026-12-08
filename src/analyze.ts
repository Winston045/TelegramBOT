/**
 * Объединённый анализ снимка: оценка + теги + готовая подпись ОДНИМ
 * запросом к Gemini. Раньше на карточку уходило два запроса (скоринг,
 * потом подпись) — при дневной квоте бесплатного тарифа это роскошь.
 * Бонус: подпись есть у каждого оценённого фото, хорошие кандидаты
 * копятся в резерв, и /more может слать их вообще без Gemini.
 */
import type { AppConfig } from "./config.js";
import type { RawItem } from "./sources/types.js";
import { geminiJson, imagePart } from "./gemini.js";
import { FEW_SHOT, captionRules, metadataBlock } from "./caption.js";
import { SCORE_FIELDS_SCHEMA, SCORING_CRITERIA } from "./scoring.js";
import { normalizeStory, storyGuide } from "./story.js";
import { feedGuide, normalizeFeed, normalizeMarks } from "./feed.js";
import type { GeneratedCaption } from "./caption.js";
import type { VisionScore } from "./scoring.js";
import { rubricOf } from "./rubrics.js";

export type Analysis = VisionScore &
  GeneratedCaption & {
    /**
     * Английское название статьи Википедии о главном предмете кадра
     * («Observation balloon», «HMS Campbeltown (I42)»). По нему сборщик
     * достаёт справку, и редактор цитат строит изюминку о самом предмете,
     * а не о событии вокруг.
     */
    subject_wiki?: string;
    /**
     * Люди, названные в тексте поста по имени. По нему редактор цитат
     * проверяет, объяснено ли читателю, кто это (правило 10 подписи).
     */
    people?: string[];
    /** Английское название статьи о знаковом событии, частью которого был кадр. */
    event_wiki?: string;
  };

/**
 * Война целиком, кампания и театр - не событие кадра: их справка - учебник,
 * из которого выходят прописные истины. Предпросмотр 08.11: по «Mesopotamian
 * campaign» редактор написал к кадру с пушкой обзор кампании («взяли
 * Багдад и заняли почти всю Месопотамию») - ход операций, а не ставки.
 */
export const GENERIC_EVENT =
  /^(world war (i|ii|one|two)|(first|second) world war|cold war|(eastern|western) front( \(world war (i|ii)\))?)$|\bcampaign\b|\bthea(tre|ter)\b|^(the )?[\w-]+( [\w-]+)? war$/i;

export function buildAnalysisPrompt(
  item: RawItem,
  glossary: Record<string, string>,
  extraContext?: string,
): string {
  // кадр рубрики судится по её правилам: без этого модель честно ставила
  // бы плакату и современной съёмке «0-24, не по теме канала»
  const rubric = rubricOf(item.rubric);
  const rubricBlock = rubric
    ? `\n${rubric.brief}\nЭти правила рубрики ВАЖНЕЕ общих критериев ниже там, где они расходятся.\n`
    : "";
  return `Ты отбираешь исторические фотографии для русскоязычного телеграм-канала
об ИСТОРИИ 1890-1999 годов и готовишь к ним подписи. Сделай обе задачи за один раз.
Канал - живая история без прикрас: то, что останавливает палец в ленте.
География - весь мир: Европа, Азия, Африка, Латинская Америка, Ближний
Восток. Мексиканская революция, японская армия 1904, Эфиопия 1935 ничем
не хуже Сталинграда - редкая страна в ленте только плюс.
Половина ленты - войны (Первая и Вторая мировые и все войны после 1945:
Корея, Вьетнам, Ближний Восток, Фолкленды, Афганистан, Конго, Персидский
залив, Босния, Приднестровье). Другая половина - всё, что людям интересно:
- мировые знаменитости (Мэрилин Монро, Элвис, Чаплин, Эйнштейн, Али,
  Гагарин) - feed "celebrity";
- нравы эпохи, которые сегодня шокируют: детский труд, сегрегация,
  наказания, гетто, беженцы - feed "society";
- криминал: банды, аресты, облавы, сухой закон - feed "crime";
- диковины и судьбы: курьёзы, изобретения, необычные люди - "oddity",
  "person".
Рядовой быт, стройки, виды городов, местная эстрада - мимо: у них нет
истории, ставь честный hook "none".

${metadataBlock(item, extraContext)}${rubricBlock}
${SCORING_CRITERIA}

${captionRules(glossary)}

${FEW_SHOT}

subject_wiki - точное название статьи АНГЛИЙСКОЙ Википедии о ГЛАВНОМ
ПРЕДМЕТЕ кадра, про который интересно рассказать: тип техники, корабль,
самолёт, оружие, явление («Observation balloon», «Tiger I», «HMS
Campbeltown (I42)», «Higgins boat», «Suomi KP/-31», «PPSh-41»). Если ты
назвал в caption модель оружия или техники - статья именно о ней: о чём
пост, о том и цитата (финны с автоматом «Суоми» у сгоревшего танка -
статья об автомате, а не о битве за Выборг).
ОБЯЗАТЕЛЬНО: если в метаданных названа модель оружия или техники
(«Suomi KP/-31», «Panzerfaust», «T-34/85», «Bf 109G»), назови её в
caption по-русски точно, а не общим словом («с автоматами «Суоми»», а
не «с оружием»), и дай статью о ней в subject_wiki. Названо несколько -
бери ту, о которой интереснее рассказать читателю, обычно ту, что в руках
или в центре кадра. Только если предмет назван в
метаданных или однозначно узнаётся; общие сцены (солдаты, улица,
построение) и сомнения - пустая строка. По этому названию редакция
достанет справку: выдуманное название даст чужую статью.
Если главное в кадре - человек, названный в метаданных (генерал,
лётчик, артист), subject_wiki - статья о нём («George S. Patton»):
по ней редакция объяснит читателю, кто это и чем он интересен.

event_wiki - статья АНГЛИЙСКОЙ Википедии о ЗНАКОВОМ СОБЫТИИ, частью
которого был кадр, если оно названо в метаданных или однозначно следует
из них: «Warsaw Pact invasion of Czechoslovakia», «Terra Nova
Expedition», «Battle of Stalingrad», «Hungarian Revolution of 1956».
Война целиком, кампания и театр военных действий («World War II»,
«Winter War», «Mesopotamian campaign», «Pacific War») - не событие:
их справка даёт учебный обзор, а не ставки. Событие - одно и обозримое:
битва, осада, вторжение, восстание, экспедиция, катастрофа. Иначе -
пустая строка. Как
и с subject_wiki, выдуманное название даст чужую статью - сомневаешься,
оставь пустым.

people - имена людей, которых ты назвал в caption (как написано в
caption: «Джордж Паттон»); никого не назвал - пустой список.

tags.story - тип сюжета ГОТОВОГО поста (подписи и изюминки вместе), то
есть про что пост для читателя, а не что за техника в кадре. Ровно один:
${storyGuide()}
Обычные солдаты, техника и учения без отдельной истории - честно
"service", даже если кадр хороший: по этому типу редакция видит, сколько
в ленте «просто армии».

${feedGuide()}
Рубрика решает, в какой день и рядом с чем пост выйдет; метка тяжёлой
темы ограничивает, как часто такие посты выходят. Ставь честно: пленные
под конвоем - рубрика по сцене ("combat") плюс метка "pow".

Верни строго JSON без обёрток и без markdown:
{${SCORE_FIELDS_SCHEMA}, "subject_wiki": "<название статьи или пустая строка>", "people": ["<имя из caption>"], "event_wiki": "<название статьи о событии или пустая строка>", "caption": "...", "quote": "<обычный пост: место и год короткой строкой; изюминка: факт-справка>", "quote_place": "<у изюминки место и дата ВСЕГДА здесь - отдельной второй цитатой после факта; у обычного поста пустая строка>", "quote_kind": "observation" | "context"}`;
}

export async function analyzeImage(
  item: RawItem,
  cfg: AppConfig,
  image: Buffer,
  extraContext?: string,
  /** только полноценные модели - для второго мнения по отказам */
  opts: { fullOnly?: boolean } = {},
): Promise<Analysis> {
  const img = await imagePart(image);
  const result = await geminiJson<Analysis>(
    [{ text: buildAnalysisPrompt(item, cfg.glossary, extraContext) }, img],
    { fullOnly: opts.fullOnly },
  );
  // слабая модель может вернуть «"score": "high"» или забыть подпись: NaN
  // проходил порог оценки (NaN < 40 - ложь), а пустая подпись давала
  // пост из одной цитаты и ссылки. Такой ответ - брак, а не кандидат
  const score = Number(result.score);
  if (!Number.isFinite(score)) {
    throw new Error(`gemini: оценка не число (${JSON.stringify(result.score)})`);
  }
  if (!result.caption?.trim()) throw new Error("gemini: нет подписи в ответе");
  return {
    score: Math.max(0, Math.min(100, Math.round(score))),
    score_why: result.score_why?.trim().slice(0, 120) || undefined,
    // тип сюжета - только из списка (src/story.ts); незнакомое не храним
    tags: (() => {
      const tags = { ...(result.tags ?? {}) };
      const story = normalizeStory(tags.story);
      if (story) tags.story = story;
      else delete tags.story;
      // рубрика ленты и метки - только из списков (src/feed.ts)
      const feed = normalizeFeed(tags.feed);
      if (feed) tags.feed = feed;
      else delete tags.feed;
      const marks = normalizeMarks(tags.marks);
      if (marks.length) tags.marks = marks;
      else delete tags.marks;
      return tags;
    })(),
    unsafe: Boolean(result.unsafe),
    caption: result.caption ?? "",
    quote: result.quote ?? "",
    quote_place: result.quote_place?.trim() || undefined,
    quote_kind: result.quote_kind === "observation" ? "observation" : "context",
    subject_wiki: typeof result.subject_wiki === "string" ? result.subject_wiki.trim().slice(0, 120) || undefined : undefined,
    event_wiki:
      typeof result.event_wiki === "string" && !GENERIC_EVENT.test(result.event_wiki.trim())
        ? result.event_wiki.trim().slice(0, 120) || undefined
        : undefined,
    people: Array.isArray(result.people)
      ? result.people.filter((p): p is string => typeof p === "string" && p.trim().length > 0).slice(0, 6)
      : undefined,
  };
}
