import { describe, expect, it } from "vitest";
import { properStems, stemFrequency, topicRepeats } from "../src/topics.js";

const row = (id: number, score: number, caption_html: string, tags: Record<string, unknown> = {}) => ({ id, score, caption_html, tags });
const filler = Array.from({ length: 200 }, (_, i) => row(1000 + i, 50, `Советские солдаты в СССР под Москвой, пост ${i}.`, { feed: "combat", event_wiki: "World War II" }));

describe("темы постов (08.12: «очень много Биафры»)", () => {
  it("имя - подряд идущие слова с заглавной, начало предложения не имя", () => {
    expect(properStems("Стюардесса несёт ребёнка из Биафры. Дети в Биафре.")).toEqual(["биафр"]);
    expect(properStems("Трубач Луи Армстронг с букетом.")).toEqual(["луи армст"]);
    expect(properStems("«Битлз» на пресс-конференции")).toEqual(["битлз"]);
    expect(properStems("Текст.<blockquote>Нидерланды, 1968 год.</blockquote>")).toEqual([]);
  });

  it("Биафра: по событию и по имени в рубрике остаётся лучший пост", () => {
    const biafra = [
      row(1, 78, "Ребёнок-беженец из Биафры смотрит в объектив.", { feed: "society", event_wiki: "Nigerian Civil War" }),
      row(2, 75, "Стюардесса несёт ребёнка, эвакуированного из Биафры.", { feed: "society" }),
      row(3, 70, "Американка с двумя усыновлёнными детьми из Биафры.", { feed: "society", event_wiki: "Nigerian Civil War" }),
    ];
    const corpus = [...filler, ...biafra];
    const out = topicRepeats(biafra, [], stemFrequency(corpus), corpus.length);
    expect(out.map((r) => r.id).sort()).toEqual([2, 3]);
  });

  it("разные Армстронги, общая война и город в разных рубриках - не повтор", () => {
    const rows = [
      row(1, 75, "Трубач Луи Армстронг с букетом цветов.", { feed: "celebrity", subject_wiki: "Louis Armstrong" }),
      row(2, 90, "Экипаж: Нил Армстронг идёт к кораблю.", { feed: "event", subject_wiki: "Apollo 11" }),
      row(3, 70, "Жительница освобождённой Одессы сбивает табличку.", { feed: "city", event_wiki: "World War II" }),
      row(4, 60, "Портрет снайпера из Одессы.", { feed: "person", event_wiki: "World War II" }),
    ];
    const corpus = [...filler, ...rows];
    expect(topicRepeats(rows, [], stemFrequency(corpus), corpus.length)).toHaveLength(0);
  });

  it("тема, вышедшая за месяц, не пускает новый пост", () => {
    const stones = row(5, 75, "Участники группы прибывают в аэропорт.", { feed: "celebrity", subject_wiki: "The Rolling Stones" });
    const published = row(6, 80, "Группа на пресс-конференции.", { feed: "celebrity", subject_wiki: "The Rolling Stones" });
    const corpus = [...filler, stones, published];
    expect(topicRepeats([stones], [published], stemFrequency(corpus), corpus.length)).toHaveLength(1);
  });
});
