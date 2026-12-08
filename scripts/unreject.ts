/**
 * Вернуть в резерв посты, снятые автоматикой по ошибке (status rejected
 * с tags.gate) - например, подрезкой 08.12, которая склеила темы по
 * именам (Луи и Нил Армстронги, два разных Василия).
 *
 *   npx tsx scripts/unreject.ts --ids 846,1035
 */
import { getDb } from "../src/db.js";

async function main() {
  const ids = (process.argv[process.argv.indexOf("--ids") + 1] ?? "")
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
  const db = getDb();
  const { data, error } = await db.from("candidates").select("id, status, tags").in("id", ids);
  if (error) throw new Error(error.message);
  for (const r of data ?? []) {
    const tags = { ...((r.tags ?? {}) as Record<string, unknown>) };
    if (r.status !== "rejected" || !tags.gate) {
      console.log(`#${r.id}: статус ${r.status}, gate ${String(tags.gate)} - не трогаю`);
      continue;
    }
    delete tags.gate;
    const { error: e } = await db.from("candidates").update({ status: "new", tags }).eq("id", r.id);
    console.log(e ? `#${r.id}: ${e.message}` : `#${r.id}: возвращён в резерв`);
  }
}

main().catch((err) => {
  console.error("возврат упал:", err);
  process.exit(1);
});
