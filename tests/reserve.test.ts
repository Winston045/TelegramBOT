import { describe, expect, it } from "vitest";
import { DAYS_OF_BUFFER, MIN_BATCH, MIN_TARGET, REFRESH_BATCH, RESERVE_CEILING, planFromCounts, quotaDay } from "../src/reserve.js";

const PREFILTER_KEEP = 30;
const plan = (available: number, slots = 5) =>
  planFromCounts(available, slots, PREFILTER_KEEP);
/** Запас, который считает сам планировщик - чтобы тесты не врали о числах. */
const target = (slots = 5) => Math.max(MIN_BATCH, slots * DAYS_OF_BUFFER);

describe("planFromCounts", () => {
  it("держит запас на несколько дней публикаций", () => {
    expect(plan(0).target).toBe(5 * DAYS_OF_BUFFER);
    expect(plan(0, 2).target).toBe(2 * DAYS_OF_BUFFER);
  });

  it("резерв полон - освежающая партия (2.0), выше потолка - сбор не нужен", () => {
    expect(plan(target()).keep).toBe(REFRESH_BATCH);
    expect(plan(target() * RESERVE_CEILING - 1).keep).toBe(REFRESH_BATCH);
    expect(plan(target() * RESERVE_CEILING).keep).toBe(0);
  });

  it("резерв пуст - берём партию с запасом на выбраковку", () => {
    // до резерва доходит около трети партии - упираемся в потолок префильтра
    expect(plan(0).keep).toBe(30);
  });

  it("мелкий недобор всё равно даёт партию не меньше минимальной", () => {
    expect(plan(target() - 1).keep).toBe(MIN_BATCH);
    expect(plan(target() - 2).keep).toBe(MIN_BATCH);
  });

  it("партия не превышает лимит префильтра", () => {
    expect(planFromCounts(0, 12, PREFILTER_KEEP).keep).toBe(PREFILTER_KEEP);
  });

  it("редкое расписание не опускает запас ниже минимального", () => {
    expect(plan(0, 1).target).toBe(MIN_TARGET);
  });
});

describe("quotaDay", () => {
  it("до 10:00 МСК - ещё вчерашнее квотное окно", () => {
    // 05.08 03:46 МСК = 05.08 00:46 UTC
    expect(quotaDay(new Date("2026-08-05T00:46:00Z"))).toBe("2026-08-04");
    // 05.08 09:59 МСК
    expect(quotaDay(new Date("2026-08-05T06:59:00Z"))).toBe("2026-08-04");
  });

  it("зимой окно сдвигается на 11:00 МСК вместе с тихоокеанским временем", () => {
    // 05.11 10:30 МСК = 07:30 UTC: в Калифорнии ещё 04.11 23:30 (PST)
    expect(quotaDay(new Date("2026-11-05T07:30:00Z"))).toBe("2026-11-04");
    // 05.11 11:00 МСК = 08:00 UTC: полночь в Калифорнии, свежая квота
    expect(quotaDay(new Date("2026-11-05T08:00:00Z"))).toBe("2026-11-05");
  });

  it("с 10:00 МСК начинается свежее окно", () => {
    // 05.08 10:00 МСК ровно
    expect(quotaDay(new Date("2026-08-05T07:00:00Z"))).toBe("2026-08-05");
    // 05.08 23:30 МСК - всё ещё то же окно
    expect(quotaDay(new Date("2026-08-05T20:30:00Z"))).toBe("2026-08-05");
  });
});

describe("добор покрывает суточный расход", () => {
  // измеренный выход сита: до резерва доходит примерно треть партии
  const YIELD = 1 / 3;

  it("при трёх слотах партия закрывает дневной расход, а не половину его", () => {
    const slots = 3;
    const norm = slots * DAYS_OF_BUFFER;
    // резерв просел на дневной расход
    const available = norm - slots;
    const { target: want, keep } = planFromCounts(available, slots, PREFILTER_KEEP);
    expect(want).toBe(norm);
    // просим столько, чтобы дошедших хватило закрыть недостачу
    expect(Math.round(keep * YIELD)).toBeGreaterThanOrEqual(want - available);
  });

  it("минимальная партия не мельче порога окупаемости", () => {
    // не хватает одного поста - партию мельче минимальной не собираем
    expect(planFromCounts(3 * DAYS_OF_BUFFER - 1, 3, PREFILTER_KEEP).keep).toBe(MIN_BATCH);
  });
});

describe("голодные рубрики и лишнее в резерве (08.12)", () => {
  it("недобор рубрик добирает партию сверх полного резерва", () => {
    expect(planFromCounts(80, 4, 80).keep).toBe(0);
    expect(planFromCounts(60, 4, 80, 8).keep).toBe(32);
    // выше потолка - только освежающей партией, а не полной
    expect(planFromCounts(80, 4, 80, 8).keep).toBe(REFRESH_BATCH);
    expect(planFromCounts(45, 4, 50, 20).keep).toBe(50);
  });
  it("сверх трёх недельных норм рубрики - слабейшие уходят", async () => {
    const { overstock } = await import("../scripts/trim-reserve.js");
    const city = Array.from({ length: 14 }, (_, i) => ({ id: i + 1, score: 50 + i, tags: { feed: "city" } }));
    const cut = overstock(city, 28);
    expect(cut).toHaveLength(11);
    expect(cut.map((c) => c.id)).not.toContain(14);
  });
});
