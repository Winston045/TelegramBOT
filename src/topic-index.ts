/**
 * Частоты тем (src/topics.ts) по постам за 120 дней - общий корпус для
 * сбора, подрезки резерва, сетки публикации и карточек.
 */
import type { getDb } from "./db.js";
import { stemFrequency, topicsOf } from "./topics.js";

export type TopicIndex = {
  df: Map<string, number>;
  size: number;
  of: (r: { caption_html?: string | null; tags?: unknown }) => string[];
};

export const TOPIC_CORPUS_DAYS = 120;

export async function loadTopicIndex(db: ReturnType<typeof getDb>): Promise<TopicIndex> {
  const { data, error } = await db
    .from("candidates")
    .select("caption_html, tags")
    .in("status", ["new", "shown", "approved", "published"])
    .not("caption_html", "is", null)
    .gte("created_at", new Date(Date.now() - TOPIC_CORPUS_DAYS * 86_400_000).toISOString())
    .limit(3000);
  if (error) throw new Error(`корпус тем: ${error.message}`);
  const rows = (data ?? []) as Array<{ caption_html: string; tags: Record<string, unknown> | null }>;
  const df = stemFrequency(rows);
  const size = rows.length;
  return {
    df,
    size,
    of: (r) => topicsOf({ caption_html: r.caption_html, tags: r.tags as Record<string, unknown> | null }, df, size),
  };
}

/** Пустой индекс - когда база недоступна: тем нет, правила не мешают. */
export const NO_TOPICS: TopicIndex = { df: new Map(), size: 0, of: () => [] };
