import { describe, expect, it } from "vitest";
import { buildAnalysisQueue, seriesKey } from "../src/queue.js";

type Item = {
  source: string;
  sourceId: string;
  title?: string;
  year?: number;
  attribution?: string;
  imageUrl: string;
  sourceUrl: string;
  license: string;
  lang: string;
};

let seq = 0;
const make = (over: Partial<Item>): Item => ({
  source: "commons",
  sourceId: `id-${seq++}`,
  title: `frame ${seq}`,
  year: 1916,
  attribution: "IWM",
  imageUrl: "u",
  sourceUrl: "s",
  license: "pd",
  lang: "en",
  ...over,
});

describe("buildAnalysisQueue", () => {
  it("дубль названия слота не получает", () => {
    // живая очередь 31.08: «Citation winners...» занял три слота из тридцати
    const items = [
      make({ title: "Citation winners in the war production drive" }),
      make({ title: "Citation winners in the war production drive" }),
      make({ title: "Citation Winners in the War Production Drive!" }), // регистр и знаки не спасают
      make({ title: "другой кадр" }),
    ];
    const { queue, cuts } = buildAnalysisQueue(items, 10);
    expect(queue).toHaveLength(2);
    expect(cuts.duplicates).toBe(2);
  });

  it("кадры без названия не считаются дублями друг друга", () => {
    const items = [make({ title: undefined }), make({ title: "" }), make({ title: undefined })];
    const { queue, cuts } = buildAnalysisQueue(items, 10);
    expect(queue).toHaveLength(3);
    expect(cuts.duplicates).toBe(0);
  });

  it("один архив не занимает больше своей доли, его лишнее уступает другим", () => {
    // LOC брал 7 мест из 30 при трети сырья - другие архивы ждали в хвосте
    // (архив без страны - у американских теперь своя, более тесная планка)
    const loc = Array.from({ length: 10 }, (_, i) =>
      make({ attribution: "Big Archive", title: `loc ${i}` }),
    );
    const others = Array.from({ length: 10 }, (_, i) =>
      make({ attribution: `archive-${i}`, title: `other ${i}` }),
    );
    const { queue } = buildAnalysisQueue([...loc, ...others], 12);
    const locCount = queue.filter((i) => i.attribution === "Big Archive").length;
    expect(locCount).toBe(2); // ceil(12/6)
    expect(queue).toHaveLength(12);
  });

  it("США - восьмая часть очереди, и добор её не раздувает (редакция 27.10)", () => {
    const us = ["Library of Congress", "NARA", "US Army Signal Corps", "NHHC", "USAF"].flatMap((a, j) =>
      Array.from({ length: 4 }, (_, i) => make({ attribution: a, title: `us ${j}-${i}` })),
    );
    const others = Array.from({ length: 10 }, (_, i) =>
      make({ attribution: `archive-${i}`, title: `other ${i}` }),
    );
    const { queue } = buildAnalysisQueue([...us, ...others], 24);
    const usCount = queue.filter((i) => !i.attribution?.startsWith("archive-")).length;
    expect(usCount).toBe(3); // floor(24/8)
  });

  it("ВМВ не занимает больше половины очереди, пока есть другие эпохи", () => {
    // резерв 31.08: десять постов ВМВ подряд в плане - монокультура
    // начинается в очереди анализа, а не в планировщике
    const ww2 = Array.from({ length: 8 }, (_, i) =>
      make({ year: 1943, attribution: `w-${i}`, title: `ww2 ${i}` }),
    );
    const ww1 = Array.from({ length: 8 }, (_, i) =>
      make({ year: 1916, attribution: `o-${i}`, title: `ww1 ${i}` }),
    );
    const { queue } = buildAnalysisQueue([...ww2, ...ww1], 8);
    const ww2Count = queue.filter((i) => i.year === 1943).length;
    expect(ww2Count).toBe(4);
    expect(queue).toHaveLength(8);
  });

  it("потолки мягкие: без другого материала очередь добирается придержанными", () => {
    const ww2 = Array.from({ length: 6 }, (_, i) =>
      make({ year: 1944, attribution: `a-${i}`, title: `only ww2 ${i}` }),
    );
    const { queue, cuts } = buildAnalysisQueue(ww2, 6);
    expect(queue).toHaveLength(6); // лучше полная партия ВМВ, чем пустые слоты
    expect(cuts.ww2Capped).toBeGreaterThan(0);
  });

  it("порядок перемешивания сохраняется у прошедших", () => {
    const items = [
      make({ title: "первый", attribution: "A" }),
      make({ title: "второй", attribution: "B" }),
      make({ title: "третий", attribution: "C" }),
    ];
    const { queue } = buildAnalysisQueue(items, 3);
    expect(queue.map((i) => i.title)).toEqual(["первый", "второй", "третий"]);
  });
});

describe("фотосерии (08.12)", () => {
  const it2 = (id: string, title: string) => ({ source: "postwar", sourceId: id, title, imageUrl: "x", attribution: "Anefo, X / CC0" }) as never;
  it("из одного репортажа - один кадр, и не тот, что уже в резерве", () => {
    const items = [
      it2("1", "Aankomst van 5 kinderen uit Biafra op Schiphol twee kinderen in de ambulance, Bestanddeelnr 922-1"),
      it2("2", "Aankomst van 5 kinderen uit Biafra op Schiphol een stewardes draagt een kind, Bestanddeelnr 922-2"),
      it2("3", "Aankomst Rolling Stones op Schiphol Mick Jagger, Bestanddeelnr 1"),
      it2("4", "Bundesarchiv Bild 183-L22981, Polen, Ghetto Krakau"),
    ];
    expect(buildAnalysisQueue(items, 10).queue).toHaveLength(3);
    const known = new Set([seriesKey("Aankomst Rolling Stones op Schiphol, persconferentie")]);
    expect(buildAnalysisQueue(items, 10, known).queue).toHaveLength(2);
    expect(seriesKey("Tank")).toBe("");
    // номер кадра - различие: разные снимки Бундесархива не серия
    expect(seriesKey("Bundesarchiv Bild 183-1987-0313-500, Berlin, Demonstration")).not.toBe(
      seriesKey("Bundesarchiv Bild 183-1989-1104-001, Berlin, Demonstration"),
    );
  });
});
