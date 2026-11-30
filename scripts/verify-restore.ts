/**
 * Откат первой сверки резерва 29.11: модель вычёркивала лишнее -
 * «советские» у снимка РИА Новости из Сталинграда, 1991 год у «Бури в
 * пустыне» (поле года у Commons - год загрузки), подлежащее, без которого
 * фраза разваливалась («С помощью трафарета наносит на борт звезду...»).
 * Подписи возвращаются из лога прогона (БЫЛО) в формате канала, метка
 * сверки снимается - их сверит исправленная проверка.
 *
 *   npx tsx scripts/verify-restore.ts [--apply]
 */
import { getDb } from "../src/db.js";
import { env } from "../src/env.js";
import { getTelegram } from "../src/telegram.js";

const BEFORE: Record<number, string> = {
  "846": "Разбитые грузовики и застрявший танк Шерман на побережье Омаха-Бич в день высадки в Нормандии.\n<blockquote expandable>Танк на переднем плане оснащен специальными коробами для преодоления глубокого брода, позволявшими двигателю работать при частичном погружении машины в воду. В ходе высадки на этом участке многие танки затонули или заглохли в полосе прибоя, не успев поддержать пехоту огнем.</blockquote>\n<blockquote>Нормандия, Франция, 6 июня 1944 года.</blockquote>\n\n<a href=\"https://t.me/Story_Teams\">STORY | TEAM</a>",
  "893": "Американские истребители F-15C Eagle и саудовский F-5E Tiger II патрулируют воздушное пространство над пустыней.\n<blockquote expandable>Этот тяжелый истребитель создавался специально для завоевания превосходства в воздухе. В ходе «телевизионной войны» в Персидском заливе такие машины обеспечили коалиции господство в небе, используя высокоточное оружие. Модификацию F-15C Eagle планируют оставить в строю до 2025 года - спустя почти полвека после начала службы.</blockquote>\n<blockquote>Саудовская Аравия, 1991 год.</blockquote>\n\n<a href=\"https://t.me/Story_Teams\">STORY | TEAM</a>",
  "766": "Советские бойцы в зимних маскировочных халатах проходят по разрушенному центру Сталинграда.\n<blockquote expandable>Сталинград, 1943 год.</blockquote>\n\n<a href=\"https://t.me/Story_Teams\">STORY | TEAM</a>",
  "874": "Бойцы Красной Армии осматривают трофейное немецкое штурмовое орудие Штурмгешютц-III на площади Севастополя.\n<blockquote expandable>Севастополь, 1941 год.</blockquote>\n\n<a href=\"https://t.me/Story_Teams\">STORY | TEAM</a>",
  "852": "Техник с помощью трафарета наносит на борт истребителя звезду в честь очередной воздушной победы.\n<blockquote expandable>Юго-Западный фронт, 1942 год.</blockquote>\n\n<a href=\"https://t.me/Story_Teams\">STORY | TEAM</a>",
  "912": "Артиллерийский расчёт Красной армии ведёт огонь по позициям противника.\n<blockquote expandable>Все разрывные и зажигательные снаряды изначально называли гранатами. Это название произошло от французского слова, обозначающего плод граната. Его многочисленные зёрна казались похожими на пороховую начинку и осколки.</blockquote>\n<blockquote>СССР, 1941-1942 годы.</blockquote>\n\n<a href=\"https://t.me/Story_Teams\">STORY | TEAM</a>",
  "787": "Истребитель F-15 Eagle ВВС США совершает патрульный полёт над пустыней после завершения операции «Буря в пустыне».\n<blockquote expandable>Ближний Восток, 1991 год.</blockquote>\n\n<a href=\"https://t.me/Story_Teams\">STORY | TEAM</a>",
  "733": "Штурман советского бомбардировщика в кабине у бомбового прицела.\n<blockquote expandable>Севастополь, май 1944 года.</blockquote>\n\n<a href=\"https://t.me/Story_Teams\">STORY | TEAM</a>",
  "895": "Брошенные немецкие самоходные гаубицы Wespe на заснеженном поле под Житомиром.\n<blockquote expandable>Район Житомира, СССР. Январь 1944 года.</blockquote>\n\n<a href=\"https://t.me/Story_Teams\">STORY | TEAM</a>",
  "899": "Жители Сталинграда налаживают быт среди руин после освобождения города.\n<blockquote expandable>К моменту окончания боев Сталинград был практически полностью стерт с лица земли, а из полумиллиона довоенных жителей в нем осталось лишь несколько тысяч человек. Город восстанавливали буквально из пепла, используя сохранившиеся подвалы и кирпичи разрушенных домов для временного жилья.</blockquote>\n<blockquote>Сталинград, 1944 год.</blockquote>\n\n<a href=\"https://t.me/Story_Teams\">STORY | TEAM</a>",
  "850": "Рабочие подземного спецкомбината №1 собирают минометные мины в цехе, расположенном в штольнях.\n<blockquote expandable>В Троицкой балке наладили выпуск минометов и 50-мм и 82-мм боеприпасов к ним. Оружие стреляло по высокой дуге, позволяя поражать противника в глубоких укрытиях. Предприятие снабжало защитников города до последних дней своей работы.</blockquote>\n<blockquote>Севастополь, СССР, 1942 год.</blockquote>\n\n<a href=\"https://t.me/Story_Teams\">STORY | TEAM</a>",
  "798": "Трофейное 85-мм зенитное орудие советского производства, захваченное у северокорейских войск в деревне Чучхонни.\n<blockquote expandable>Корея, 1950-1953 годы.</blockquote>\n\n<a href=\"https://t.me/Story_Teams\">STORY | TEAM</a>"
};

async function main() {
  const apply = process.argv.includes("--apply");
  const db = getDb();
  const { data, error } = await db
    .from("candidates")
    .select("id, status, caption_html, tags, channel_msg_id")
    .in("id", Object.keys(BEFORE).map(Number));
  if (error) throw new Error(error.message);
  for (const r of data ?? []) {
    const html = BEFORE[r.id]!;
    // #874 успел выйти с поломанной подписью - правим и в канале
    if (r.status === "published" && r.channel_msg_id) {
      if (r.caption_html === html) {
        console.log(`#${r.id}: в канале уже прежняя подпись`);
        continue;
      }
      console.log(`#${r.id} (пост ${r.channel_msg_id})\n  сейчас: ${r.caption_html}\n  вернуть: ${html}`);
      if (!apply) continue;
      await getTelegram().editMessageCaption(env.channelId, r.channel_msg_id, { caption: html, parse_mode: "HTML" });
      const { error: e } = await db.from("candidates").update({ caption_html: html }).eq("id", r.id);
      console.log(e ? `  ! ${e.message}` : "  возвращено в канале");
      continue;
    }
    if (!["new", "shown", "approved"].includes(r.status)) {
      console.log(`#${r.id}: ${r.status} - не трогаю`);
      continue;
    }
    console.log(`#${r.id}\n  сейчас: ${r.caption_html}\n  вернуть: ${html}`);
    if (!apply) continue;
    const tags = { ...((r.tags ?? {}) as Record<string, unknown>) };
    delete tags.verified;
    delete tags.verify_removed;
    const { error: e } = await db
      .from("candidates")
      .update({ caption_html: html, tags })
      .eq("id", r.id)
      .in("status", ["new", "shown", "approved"]);
    console.log(e ? `  ! ${e.message}` : "  возвращено");
  }
}

main().catch((err) => {
  console.error("откат упал:", err);
  process.exit(1);
});
