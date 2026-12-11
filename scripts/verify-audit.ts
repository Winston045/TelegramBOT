/**
 * Что вычёркивала сверка (src/verify.ts): все посты с tags.verify_removed
 * за N дней - чтобы видеть, режет ли она выдумки или правду.
 *   npx tsx scripts/verify-audit.ts [дней]
 */
import { getDb } from "../src/db.js";

async function main() {
  const days = Number(process.argv[2] ?? 30);
  const db = getDb();
  const { data, error } = await db
    .from("candidates")
    .select("id, status, tags, caption_html, created_at")
    .not("tags->verify_removed", "is", null)
    .gte("created_at", new Date(Date.now() - days * 86_400_000).toISOString())
    .order("id", { ascending: false })
    .limit(300);
  if (error) throw new Error(error.message);
  let items = 0;
  for (const r of data ?? []) {
    const t = (r.tags ?? {}) as { verify_removed?: string[]; subject_wiki?: string; event_wiki?: string };
    const removed = t.verify_removed ?? [];
    if (!removed.length) continue;
    items += removed.length;
    console.log(`#${r.id} [${r.status}] справки: ${t.subject_wiki ?? "-"} / ${t.event_wiki ?? "-"}`);
    for (const x of removed) console.log(`   - ${String(x).slice(0, 260)}`);
  }
  console.log(`постов с вычёркиваниями: ${(data ?? []).length}, вычеркнуто фрагментов: ${items}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
