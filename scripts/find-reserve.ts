/**
 * Поиск по резерву: посты, в подписи которых есть слово.
 *   npx tsx scripts/find-reserve.ts Биафр
 */
import { getDb } from "../src/db.js";

async function main() {
  const q = process.argv[2] ?? "";
  const db = getDb();
  const { data, error } = await db
    .from("candidates")
    .select("id, status, score, caption_html, created_at, tags")
    .in("status", ["new", "shown", "approved"])
    .not("caption_html", "is", null)
    .ilike("caption_html", `%${q}%`)
    .order("id");
  if (error) throw new Error(error.message);
  console.log(`в резерве с «${q}»: ${data?.length ?? 0}`);
  for (const r of data ?? []) {
    const t = r.tags as { feed?: string; event_wiki?: string; subject_wiki?: string } | null;
    console.log(`  #${r.id} [${r.status}, ${r.score}, ${t?.feed ?? "-"}; ${t?.event_wiki ?? "-"}; ${t?.subject_wiki ?? "-"}] ${(r.caption_html ?? "").replace(/<[^>]+>/g, "").split("\n")[0]!.slice(0, 110)}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
