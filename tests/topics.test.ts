import { describe, expect, it } from "vitest";
import { properStems, stemFrequency, topicRepeats, topicsOf } from "../src/topics.js";
import { planGrid, feedHistory } from "../src/feed.js";

const row = (id: number, score: number, caption_html: string, tags: Record<string, unknown> = {}) => ({ id, score, caption_html, tags });
const filler = Array.from({ length: 200 }, (_, i) => row(1000 + i, 50, `Советские солдаты в СССР под Москвой, пост ${i}.`, { feed: "combat", event_wiki: "World War II" }));

describe("темы постов (08.12: «очень много Биафры»)", () => {
  it("имя - подряд идущие слова с заглавной, начало предложения не имя", () => {
    expect(properStems("Стюардесса несёт ребёнка из Биафры. Дети в Биафре.")).toEqual(["биафр"]);
    expect(properStems("Трубач Луи Армстронг с букетом.")).toEqual(["луи армст"]);
    expect(properStems("Нил Армстронг идёт к кораблю.")).toEqual(["нил армст"]);
    expect(properStems("Луи Армстронг играет на трубе.")).toEqual(["луи армст"]);
    expect(properStems("«Битлз» на пресс-конференции")).toEqual(["битлз"]);
    expect(properStems("Текст.<blockquote>Нидерланды, 1968 год.</blockquote>")).toEqual([]);
  });

  it("Биафра: в резерве остаются два лучших поста темы, остальное - лишнее", () => {
    const biafra = [
      row(1, 78, "Ребёнок-беженец из Биафры смотрит в объектив.", { feed: "society", event_wiki: "Nigerian Civil War" }),
      row(2, 75, "Стюардесса несёт ребёнка, эвакуированного из Биафры.", { feed: "society" }),
      row(3, 70, "Американка с двумя усыновлёнными детьми из Биафры.", { feed: "society", event_wiki: "Nigerian Civil War" }),
    ];
    const corpus = [...filler, ...biafra];
    const out = topicRepeats(biafra, stemFrequency(corpus), corpus.length);
    expect(out.map((r) => r.id)).toEqual([3]);
    expect(topicRepeats(biafra, stemFrequency(corpus), corpus.length, 1).map((r) => r.id).sort()).toEqual([2, 3]);
  });

  it("разные Армстронги, общая война и город в разных рубриках - не повтор", () => {
    const rows = [
      row(1, 75, "Трубач Луи Армстронг с букетом цветов.", { feed: "celebrity", subject_wiki: "Louis Armstrong" }),
      row(2, 90, "Экипаж: Нил Армстронг идёт к кораблю.", { feed: "event", subject_wiki: "Apollo 11" }),
      row(3, 70, "Жительница освобождённой Одессы сбивает табличку.", { feed: "city", event_wiki: "World War II" }),
      row(4, 60, "Портрет снайпера из Одессы.", { feed: "person", event_wiki: "World War II" }),
    ];
    const corpus = [...filler, ...rows];
    expect(topicRepeats(rows, stemFrequency(corpus), corpus.length, 1)).toHaveLength(0);
  });

  it("в канале тема не чаще раза в две недели, потом - снова можно", () => {
    const now = new Date("2026-12-08T12:00:00Z");
    const stones = (id: number) => row(id, 80, "Группа на пресс-конференции.", { feed: "celebrity", subject_wiki: "The Rolling Stones" });
    const corpus = [...filler, stones(1), stones(2), stones(3)];
    const df = stemFrequency(corpus);
    const of = (r: { caption_html?: string | null; tags?: unknown }) => topicsOf(r as never, df, corpus.length);
    const pool = [{ ...stones(2), score: 90 }];
    const hist = (daysAgo: number) =>
      feedHistory(
        [{ ...stones(1), published_at: new Date(now.getTime() - daysAgo * 86_400_000).toISOString() }],
        () => "",
        (r) => of(r),
      );
    const pick = (daysAgo: number) =>
      planGrid(pool, hist(daysAgo), 1, { now, nationOf: () => "", eventsOf: (c) => of(c), postsPerWeek: 28 })[0]?.id;
    expect(pick(1)).toBeUndefined();
    expect(pick(13)).toBeUndefined();
    expect(pick(15)).toBe(2);
  });
});

describe("страны мира (08.12)", async () => {
  const { captionNation } = await import("../src/plan.js");
  it.each([
    ["Солдатская кухня немецкой дивизии.", "germany"],
    ["Беженцы из Ирана в лагере.", "iran"],
    ["Ираклий Тоидзе у плаката советской армии.", "ussr"],
    ["Буры в окопах под Ледисмитом.", "south_africa"],
    ["Бурный поток.", ""],
    ["Кубинские повстанцы.", "cuba"],
    ["Кубанские казаки.", ""],
  ])("%s → %s", (text, want) => {
    expect(captionNation(text)).toBe(want);
  });
});

describe("изюминка (12.12)", async () => {
  const { hasStory, planGrid } = await import("../src/feed.js");
  it("строка «место, год» - не изюминка", () => {
    expect(hasStory("Расчёт ведёт огонь.\n<blockquote>Курская дуга, 1943 год.</blockquote>")).toBe(false);
    expect(hasStory("Пушка.\n<blockquote expandable>Немецкие танкисты прозвали эту пушку «дверной колотушкой»: её снаряды отскакивали от брони Т-34.</blockquote><blockquote>СССР, 1941 год.</blockquote>")).toBe(true);
  });
  it("внутри рубрики пост с историей обходит пост без неё, даже чуть слабее оценкой", () => {
    const now = new Date("2026-12-12T12:00:00Z");
    const flat = { id: 1, score: 78, caption_html: "Колонна танков.\n<blockquote>Орёл, 1943 год.</blockquote>", tags: { feed: "ground", hook: "action" } };
    const story = { id: 2, score: 70, caption_html: "Трофейная «Пантера».\n<blockquote>Танк отбили у немцев под Балатоном и сразу же пустили в бой против прежних хозяев.</blockquote>", tags: { feed: "ground", hook: "trophy" } };
    const [pick] = planGrid([flat, story], [], 1, { now, nationOf: () => "", eventsOf: () => [], postsPerWeek: 28 });
    expect(pick!.id).toBe(2);
  });
});
