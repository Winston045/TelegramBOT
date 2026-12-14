import { describe, expect, it } from "vitest";
import { civilianWelcome, passesGate } from "../src/scoring.js";
import { FEED_RUBRICS, feedOf, weeklyTargets } from "../src/feed.js";

const limits = { minScore: 40, hooklessMinScore: 85 };
const a = (score: number, tags: Record<string, unknown>) => ({ score, tags: tags as never });

describe("2.0: звёзды эпохи и диковины", () => {
  it("мировая звезда проходит, хоть кадр и мирный и без крючка", () => {
    expect(passesGate(a(70, { military: false, feed: "celebrity", subject: "celebrity", hook: "none" }), limits)).toEqual({ pass: true });
  });
  it("мирный быт и кадры без истории - по-прежнему мимо", () => {
    expect(passesGate(a(80, { military: false, feed: "person", subject: "culture", hook: "none" }), limits)).toEqual({ pass: false, reason: "civilian" });
    expect(passesGate(a(80, { military: false, feed: "rear", subject: "street", hook: "moment" }), limits)).toEqual({ pass: false, reason: "civilian" });
    expect(passesGate(a(80, { military: false, feed: "society", subject: "street", hook: "action" }), limits)).toEqual({ pass: false, reason: "civilian" });
  });
  it("нравы, криминал и судьбы с острой историей проходят", () => {
    expect(passesGate(a(70, { military: false, feed: "society", subject: "homefront", hook: "human" }), limits)).toEqual({ pass: true });
    expect(passesGate(a(70, { military: false, feed: "crime", subject: "street", hook: "moment" }), limits)).toEqual({ pass: true });
    expect(passesGate(a(70, { military: false, feed: "person", subject: "portrait", hook: "rare" }), limits)).toEqual({ pass: true });
    expect(weeklyTargets(28).get("society")!).toBeCloseTo(4);
    expect(weeklyTargets(28).get("coldwar")!).toBeCloseTo(5);
  });
  it("мирная диковина - только с честным крючком", () => {
    expect(civilianWelcome({ feed: "oddity", hook: "oddity" })).toBe(true);
    expect(civilianWelcome({ feed: "oddity", hook: "none" })).toBe(false);
  });
  it("рубрика звёзд в сетке и по тегам", () => {
    expect(FEED_RUBRICS[0]!.key).toBe("celebrity");
    expect(feedOf({ tags: { subject: "celebrity" } })).toBe("celebrity");
    expect(weeklyTargets(28).get("celebrity")!).toBeCloseTo(2);
  });
});

describe("снимок снимка", () => {
  it("не проходит ни при какой оценке, даже звезда", () => {
    expect(passesGate(a(95, { military: true, hook: "trophy", reshoot: true }), limits)).toEqual({ pass: false, reason: "reshoot" });
    expect(passesGate(a(95, { military: false, feed: "celebrity", subject: "celebrity", reshoot: true }), limits)).toEqual({ pass: false, reason: "reshoot" });
    expect(passesGate(a(70, { military: true, hook: "trophy", reshoot: false }), limits)).toEqual({ pass: true });
  });
});

describe("мирная странность в любой рубрике (14.12)", () => {
  it("«советская вывеска поверх немецкой» в рубрике «город» проходит", () => {
    expect(passesGate(a(70, { military: false, feed: "city", subject: "street", hook: "oddity" }), limits)).toEqual({ pass: true });
    expect(passesGate(a(70, { military: false, feed: "rear", subject: "street", hook: "human" }), limits)).toEqual({ pass: false, reason: "civilian" });
  });
});
