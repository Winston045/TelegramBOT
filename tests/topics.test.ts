import { describe, expect, it } from "vitest";
import { properStems, stemFrequency, topicRepeats } from "../src/topics.js";

describe("темы постов (08.12: «очень много Биафры»)", () => {
  const biafra = [
    { id: 1, score: 78, caption_html: "Ребёнок-беженец из Биафры смотрит в объектив.\n<blockquote>Нидерланды, 1968 год.</blockquote>" },
    { id: 2, score: 75, caption_html: "Стюардесса несёт на руках ребёнка, эвакуированного из Биафры.\n<blockquote>Схипхол, 1968 год.</blockquote>" },
    { id: 3, score: 70, caption_html: "Дети из Биафры в машине скорой помощи." },
  ];
  const common = Array.from({ length: 200 }, (_, i) => `Советские солдаты в СССР под Москвой, пост ${i}.`);

  it("имя в начале предложения - не тема, склонения сводятся", () => {
    expect(properStems("Стюардесса несёт ребёнка из Биафры. Дети в Биафре.")).toEqual(["биафр"]);
    expect(properStems("«Битлз» на пресс-конференции")).toEqual(["битлз"]);
  });

  it("из трёх постов о Биафре остаётся лучший; общие слова темой не считаются", () => {
    const corpus = [...common, ...biafra.map((b) => b.caption_html)];
    const df = stemFrequency(corpus);
    const out = topicRepeats(biafra, [], df, corpus.length);
    expect(out.map((r) => r.id).sort()).toEqual([2, 3]);
    const soviet = [
      { id: 10, score: 70, caption_html: "Расчёт ведёт огонь под Москвой." },
      { id: 11, score: 60, caption_html: "Танкисты отдыхают под Москвой." },
    ];
    expect(topicRepeats(soviet, [], df, corpus.length)).toHaveLength(0);
  });

  it("тема, вышедшая за месяц, не пускает новый пост", () => {
    const corpus = [...common, ...biafra.map((b) => b.caption_html)];
    const df = stemFrequency(corpus);
    expect(topicRepeats([biafra[0]!], [biafra[2]!.caption_html], df, corpus.length)).toHaveLength(1);
  });
});
