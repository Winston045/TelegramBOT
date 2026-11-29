import { describe, expect, it } from "vitest";
import { applyVerdict, buildVerifyPrompt, joinPost, onlyDeletes, splitPost } from "../src/verify.js";

const POST_7292 =
  "Семейный портрет немецкого солдата, сделанный в начале Первой мировой войны.\n" +
  "<blockquote expandable>Младенец на руках матери погибнет спустя некоторое время после этой съемки. Ребенок будет раздавлен танком.</blockquote>\n" +
  "<blockquote>Европа, 1914 год.</blockquote>\n\n" +
  '<a href="https://t.me/Story_Teams">STORY | TEAM</a>';

describe("сверка поста с источником (29.11)", () => {
  it("пост раскладывается на текст, цитаты и футер и собирается обратно", () => {
    const p = splitPost(POST_7292);
    expect(p.body).toBe("Семейный портрет немецкого солдата, сделанный в начале Первой мировой войны.");
    expect(p.quotes).toHaveLength(2);
    expect(p.quotes[1]!.text).toBe("Европа, 1914 год.");
    expect(p.footer).toContain("STORY | TEAM");
    expect(joinPost(p, p.body, p.quotes.map((q) => q.text))).toBe(POST_7292);
  });

  it("только вычёркивание: новые слова - ответ не годится", () => {
    expect(onlyDeletes("Семейный портрет немецкого солдата.", "Семейный портрет солдата.")).toBe(true);
    expect(onlyDeletes("Семейный портрет солдата.", "Семейный портрет французского пехотинца из Вердена.")).toBe(false);
  });

  it("вычеркнутое применяется, пустая цитата снимается", () => {
    const p = splitPost(POST_7292);
    const v = applyVerdict(POST_7292, p, {
      body: "Семейный портрет военного времени.",
      quotes: ["", ""],
      removed: ["немецкого солдата - нет в метаданных", "судьба младенца - приписка родственника", "Европа, 1914 - заглушка"],
      core_broken: false,
    });
    // «военного времени» - новые слова: сверка не дописывает
    expect(v.verdict).toBe("unsure");
    // от текста остался обломок - правку не применяем, пост уходит человеку
    expect(applyVerdict(POST_7292, p, { body: "Семейный портрет.", quotes: ["", ""], removed: ["x"] }).verdict).toBe("unsure");
    const ok = applyVerdict(POST_7292, p, {
      body: "Семейный портрет солдата, сделанный в начале Первой мировой войны.",
      quotes: ["", ""],
      removed: ["x"],
    });
    expect(ok.verdict).toBe("fixed");
    expect(ok.html).toBe('Семейный портрет солдата, сделанный в начале Первой мировой войны.\n\n<a href="https://t.me/Story_Teams">STORY | TEAM</a>');
  });

  it("суть не подтверждена - пост не выходит; всё подтверждено - как было", () => {
    const p = splitPost(POST_7292);
    expect(applyVerdict(POST_7292, p, { core_broken: true, why: "страна и судьба не из источника" }).verdict).toBe("block");
    const same = applyVerdict(POST_7292, p, { body: p.body, quotes: p.quotes.map((q) => q.text), removed: [] });
    expect(same.verdict).toBe("ok");
    expect(same.html).toBe(POST_7292);
  });

  it("неполный ответ - пост не трогаем", () => {
    const p = splitPost(POST_7292);
    expect(applyVerdict(POST_7292, p, { body: p.body, quotes: ["одна"] }).verdict).toBe("unsure");
  });

  it("в промпте - правила 7292 и сам пост", () => {
    const p = splitPost(POST_7292);
    const prompt = buildVerifyPrompt({ sourceId: "1", sourceUrl: "u", imageUrl: "i", lang: "en", license: "PD", title: "Photographie de famille" }, p);
    expect(prompt).toContain("по форме на снимке не угадывать");
    expect(prompt).toContain("char");
    expect(prompt).toContain("Цитата 2: Европа, 1914 год.");
    expect(prompt).toContain("Photographie de famille");
  });
});

describe("сверка не ломает текст (откат 29.11)", () => {
  const post = (body: string) => `${body}\n<blockquote expandable>Юго-Западный фронт, 1942 год.</blockquote>\n\n<a href="x">STORY | TEAM</a>`;
  it("подлежащее вычеркнуто - правка не принимается", () => {
    const html = post("Техник с помощью трафарета наносит на борт истребителя звезду в честь очередной воздушной победы.");
    const p = splitPost(html);
    const v = applyVerdict(html, p, { body: "С помощью трафарета наносит на борт звезду в честь очередной воздушной победы.", quotes: [p.quotes[0]!.text] });
    expect(v.verdict).toBe("unsure");
  });
  it("предложение без подлежащего - правка не принимается", () => {
    const html = post("Бойцы Красной Армии осматривают трофейное немецкое штурмовое орудие Штурмгешютц-III на площади Севастополя.");
    const p = splitPost(html);
    expect(applyVerdict(html, p, { body: "Осматривают немецкое штурмовое орудие Штурмгешютц-III на площади Севастополя.", quotes: [p.quotes[0]!.text] }).verdict).toBe("unsure");
    // а уточнение при подлежащем вычеркнуть можно
    expect(applyVerdict(html, p, { body: "Бойцы осматривают трофейное немецкое штурмовое орудие Штурмгешютц-III на площади Севастополя.", quotes: [p.quotes[0]!.text] }).verdict).toBe("fixed");
  });
  it("в промпте - выводы из метаданных и год загрузки", async () => {
    const p = splitPost(post("Советские бойцы в Сталинграде."));
    const prompt = buildVerifyPrompt({ sourceId: "1", sourceUrl: "u", imageUrl: "i", lang: "en", license: "PD" }, p);
    expect(prompt).toContain("РИА Новости");
    expect(prompt).toContain("годом оцифровки или загрузки");
    expect(prompt).toContain("с подлежащим");
  });
});
