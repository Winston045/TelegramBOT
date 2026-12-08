/**
 * Размер резерва и размер следующей партии.
 *
 * Сбор приносит больше, чем расходуют слоты, поэтому без тормоза резерв
 * растёт бесконечно: лишняя квота Gemini и стареющие ссылки на фото.
 * Держим запас на несколько дней вперёд и берём ровно столько, сколько
 * нужно до этого запаса.
 */
import type { AppConfig } from "./config.js";
import { getDb } from "./db.js";
import { loadPublishTimes } from "./settings.js";
import { LIMITED_NATIONS, postNation, RESERVE_TTL_DAYS } from "./plan.js";
import { feedDeficits, type FeedTags } from "./feed.js";

/**
 * На сколько дней публикаций держим готовые посты.
 *
 * Было 3, то есть при трёх слотах в день запас ровно 9 - и лента жила
 * впритык: один сорванный сбор съедал треть буфера, а партия каждый день
 * выходила минимальной (MIN_BATCH). Утро 15.10: сбор дал ноль кадров, и
 * резерв сел на 8 при запасе 9. Четыре дня дают партии поменьше нервов и
 * оставались внутри тогдашнего срока годности ссылок (10 дней).
 *
 * Стало 7 (разбор 15.11). Бот на автопилоте: редакция не одобряет и не
 * заходит, планировщик сам выбирает из резерва. При запасе на четыре дня
 * (12 постов) резерв жил впритык - приток около трёх годных в день при
 * расходе три в день, и в симуляции все восемь постов недели встали
 * аварийным добором: выбирать было не из чего, лента повторяла то, что
 * сбор принёс сегодня («Венгрия, нидерландские солдаты, всё по кругу»).
 * Неделя запаса (21 пост) - это выбор для правил ленты; срок годности
 * резерва поднят до 14 дней, чтобы запас не сгорал раньше очереди.
 */
export const DAYS_OF_BUFFER = 10;
/**
 * 2.0 (07.12), редакция: «не стоит экономить квоту - больше половины
 * сгорает к 11:00». Полный резерв больше не повод простаивать: сбор берёт
 * освежающую партию - она приносит рубрики и страны, которых не хватает
 * (сбор под заказ, yield.ts), и сетке есть из чего выбирать. Потолок -
 * двойной запас: выше резерв только стареет.
 */
export const REFRESH_BATCH = 15;
export const RESERVE_CEILING = 2;
/**
 * Меньше этого партию собирать не стоит. Было 6, но при выходе 25-35%
 * такая партия - лотерея: утро 08.11 дало 1 кадр из 5, потому что все
 * шесть слотов достались случайно слабому материалу (пляжный семейный
 * снимок, пустой стенд выставки, разворот альбома). Десяти слотам
 * хватает, чтобы один неудачный архив не обнулял день.
 */
export const MIN_BATCH = 10;
/**
 * Запас не ниже этого даже при редком расписании (один слот в день).
 * Было 6; при недельном запасе (15.11) и одном слоте в день цель была бы
 * 7 постов - этого мало для выбора, правила ленты снова работали бы
 * добором. Десять кадров - минимальный выбор на автопилоте.
 */
export const MIN_TARGET = 10;
/**
 * Запас на выбраковку: сколько кадров отдать на анализ на каждый
 * недостающий пост.
 *
 * Было 2 - расчёт на то, что порог оценки отсеивает половину партии. С
 * появлением сита по крючку (12.08) выход упал: живые прогоны 14-15.08
 * дали 3 из 10 и 2 из 5, то есть 30-40%, а не 50%. При множителе 2 добор
 * приносил меньше, чем лента съедает за сутки, и запас медленно таял.
 * Тройка возвращает баланс: на три недостающих поста просим девять
 * кадров, из них доходят примерно три.
 */
const OVERSHOOT = 3;

export type ReservePlan = {
  available: number; // готовые к публикации: резерв + одобренная очередь
  target: number; // сколько хотим иметь
  keep: number; // сколько фото отдать на анализ (0 - сбор не нужен)
};

/**
 * Чистая часть решения - без базы, чтобы её можно было проверить тестами.
 */
export function planFromCounts(
  available: number,
  slotsPerDay: number,
  prefilterKeep: number,
  /**
   * Недобор рубрик сетки на неделю вперёд, в постах (feedDeficits).
   * 08.12: резерв «полон» (13 дней), но нравов и криминала 0, войн после
   * 1945 - 1; сбор брал 15 кадров, и новое не доходило. Голодные рубрики
   * добирают партию сверх общего запаса - у них выход ниже, отсюда запас.
   */
  hunger = 0,
): ReservePlan {
  const target = Math.max(MIN_TARGET, slotsPerDay * DAYS_OF_BUFFER);
  const deficit = target - available;
  const base =
    available >= target * RESERVE_CEILING
      ? 0
      : deficit <= 0
        ? Math.min(prefilterKeep, REFRESH_BATCH)
        : Math.min(prefilterKeep, Math.max(MIN_BATCH, deficit * OVERSHOOT));
  // выше потолка резерва голод добирает только освежающей партией:
  // рубрика, которую источники кормят плохо (цвет, криминал), иначе
  // держала бы сбор на полной партии вечно
  const hungryCap = available >= target * RESERVE_CEILING ? Math.min(prefilterKeep, REFRESH_BATCH) : prefilterKeep;
  const hungry = hunger >= 1 ? Math.min(hungryCap, Math.ceil(hunger * HUNGER_OVERSHOOT)) : 0;
  return { available, target, keep: Math.max(base, hungry) };
}

/** Кадров на анализ на каждый недостающий пост голодной рубрики. */
export const HUNGER_OVERSHOOT = 4;

/**
 * Ключ квотного окна Gemini. Бесплатная квота сбрасывается в полночь по
 * Калифорнии, поэтому «сутки» для счётчика доборов начинаются в момент
 * сброса, а не в московскую полночь: заходы на выжатой квоте не должны съедать
 * лимит свежего окна (живой случай: два ночных добора впустую - и
 * предохранитель заблокировал первый сбор на свежей квоте).
 */
export function quotaDay(now: Date): string {
  // суточная квота Google сбрасывается в полночь по ТИХООКЕАНСКОМУ
  // времени: летом это 10:00 МСК, а с ноября, когда в США кончается
  // летнее время, - 11:00. Сдвиг «минус 10 часов от Москвы» был верен
  // только летом: зимой окно открывалось на час раньше настоящего сброса
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(now);
}

/**
 * Сколько готовых постов лежит в базе: свежий резерв плюс одобренная
 * очередь - ровно то, что публикатор реально может взять.
 *
 * Раньше в счёт шёл весь резерв, включая кадры старше RESERVE_TTL_DAYS,
 * которые публикатор уже не берёт. Дюжина таких «вечных» остатков
 * держала счётчик выше запаса: сбор решал, что всего хватает, а
 * публикатор видел два свежих кадра - и через два слота лента вставала.
 */
export async function countAvailable(now = new Date()): Promise<number> {
  return (await readReserve(now)).available;
}

/** Резерв: сколько выйдет и недобор рубрик на неделю. */
export async function readReserve(
  now = new Date(),
  postsPerWeek = 28,
): Promise<{ available: number; hunger: number }> {
  const db = getDb();
  const freshSince = new Date(now.getTime() - RESERVE_TTL_DAYS * 24 * 3600 * 1000).toISOString();
  // одобрение стареет вместе с резервом (approvedPriority): старые
  // одобренные выйдут, но запасом не считаются - иначе сторож не
  // собирал свежего, и лента жила остатками сентябрьской очереди
  const { data, error } = await db
    .from("candidates")
    .select("id, attribution, source, caption_html, tags")
    .in("status", ["new", "shown", "approved"])
    .not("caption_html", "is", null)
    .gte("created_at", freshSince);
  if (error) throw new Error(`чтение резерва: ${error.message}`);
  const rows = data ?? [];
  const hunger = feedDeficits(rows as Array<{ tags?: FeedTags }>, postsPerWeek).reduce((s, d) => s + d.deficit, 0);
  return { available: usableCount(rows), hunger: Math.round(hunger * 10) / 10 };
}

/**
 * Сколько постов резерва реально выйдет. Американский пост выходит не
 * чаще раза в пять (LIMITED_NATIONS), поэтому сверх четверти от прочих
 * он запасом не считается: резерв 27.10 - 8 из 15 США, и сторож не
 * собирал свежего, хотя выйти без перекоса могли только 9 постов.
 */
export function usableCount(
  rows: Array<{ attribution?: string | null; source?: string | null; caption_html?: string | null }>,
): number {
  let limited = 0;
  for (const r of rows) if (LIMITED_NATIONS[postNation(r)]) limited++;
  const others = rows.length - limited;
  return others + Math.min(limited, Math.ceil(others / 4));
}

export async function planReserve(cfg: AppConfig, cap?: number): Promise<ReservePlan> {
  const times = await loadPublishTimes(cfg.publish.times);
  const { available, hunger } = await readReserve(new Date(), times.length * 7);
  const plan = planFromCounts(available, times.length, cap ?? cfg.collect.prefilter_keep, hunger);
  if (hunger >= 1) console.log(`недобор рубрик на неделю: ${hunger} пост.`);
  return plan;
}
