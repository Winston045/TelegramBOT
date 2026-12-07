import { describe, expect, it } from "vitest";
import { civilianWelcome, passesGate } from "../src/scoring.js";
import { FEED_RUBRICS, feedOf, weeklyTargets } from "../src/feed.js";

const limits = { minScore: 40, hooklessMinScore: 85 };
const a = (score: number, tags: Record<string, unknown>) => ({ score, tags: tags as never });

describe("2.0: звёзды эпохи и диковины", () => {
  it("мировая звезда проходит, хоть кадр и мирный и без крючка", () => {
    expect(passesGate(a(70, { military: false, feed: "celebrity", subject: "celebrity", hook: "none" }), limits)).toEqual({ pass: true });
  });
  it("местная эстрада и мирный быт - по-прежнему мимо", () => {
    expect(passesGate(a(80, { military: false, feed: "person", subject: "culture", hook: "human" }), limits)).toEqual({ pass: false, reason: "civilian" });
    expect(passesGate(a(80, { military: false, feed: "rear", subject: "street", hook: "moment" }), limits)).toEqual({ pass: false, reason: "civilian" });
  });
  it("мирная диковина - только с честным крючком", () => {
    expect(civilianWelcome({ feed: "oddity", hook: "oddity" })).toBe(true);
    expect(civilianWelcome({ feed: "oddity", hook: "none" })).toBe(false);
  });
  it("рубрика звёзд в сетке и по тегам", () => {
    expect(FEED_RUBRICS[0]!.key).toBe("celebrity");
    expect(feedOf({ tags: { subject: "celebrity" } })).toBe("celebrity");
    expect(weeklyTargets(28).get("celebrity")!).toBeGreaterThan(2);
  });
});
