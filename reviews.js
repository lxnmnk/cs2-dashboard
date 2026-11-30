// Відгуки клієнтів про угоди і живу стрічку продажів на головній.
//
// Відгук залишає тільки той, хто реально продав: угода його, і обмін
// прийнято (Skinbux: hold чи completed). Один відгук на угоду — його можна
// переписати, але не додати другий. Публікується одразу: стрічка показує
// відгуки як є, і погані теж — інакше це вже не відгуки. Власник може
// сховати відгук, якщо там образи чи спам (не за те, що він поганий).
//
// Стрічка — останні прийняті угоди: що продали, за скільки і коли, з ніком
// наполовину замаскованим. Усі угоди через сайт, разом з нашими акаунтами й
// TARHUN — так вирішив власник; не потрапляють лише скасовані й відкати.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const skinbuxSales = require("./skinbuxSales");
const trades = require("./trades");
const { boughtFromClient } = require("./skinbuxAccount");

const FILE = path.join(__dirname, "reviews.json");
// Бонус за відгук: +1.5% до наступного продажу, один раз на клієнта — за його
// перший відгук. Хто вже лишав відгук, запрошення з бонусом більше не бачить,
// але писати відгуки на інші угоди може. Дається за будь-який відгук, і за
// одну зірку теж: платимо за те, що написав, а не за похвалу. З промокодами
// не складається (discountFor у server.js): діє більший, невикористаний бонус
// лишається.
const BONUS_FILE = path.join(__dirname, "reviewBonuses.json");
const REVIEW_BONUS_PERCENT = 1.5;
const ACCEPTED = new Set(["hold", "completed"]);
const TEXT_MAX = 500;

function load() {
  try {
    return JSON.parse(fs.readFileSync(FILE, "utf8"));
  } catch {
    return [];
  }
}

function save(list) {
  fs.writeFileSync(FILE, JSON.stringify(list, null, 2));
}

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// Нік у стрічці — наполовину: людям видно, що це жива людина, але чужий
// Steam-нік повністю ми нікому не показуємо.
function maskName(name) {
  const s = String(name || "").trim();
  if (!s) return "***";
  if (s.length <= 3) return `${s.slice(0, 1)}***`;
  return `${s.slice(0, 2)}***${s.slice(-2)}`;
}

/**
 * Залишити або переписати відгук на свою угоду.
 * Повертає збережений відгук або кидає помилку з кодом.
 */
function upsert(steamId, { saleId, rating, text, displayName }) {
  const sale = skinbuxSales.loadAll().find((s) => String(s.id) === String(saleId));
  if (!sale || String(sale.steamId) !== String(steamId)) throw new Error("SALE_NOT_FOUND");
  if (!ACCEPTED.has(sale.status)) throw new Error("SALE_NOT_ACCEPTED");

  const stars = Math.round(Number(rating));
  if (!(stars >= 1 && stars <= 5)) throw new Error("RATING_RANGE");
  const body = String(text || "").replace(/\s+/g, " ").trim().slice(0, TEXT_MAX);

  const list = load();
  const now = new Date().toISOString();
  let review = list.find((r) => String(r.saleId) === String(saleId));
  if (review) {
    Object.assign(review, { rating: stars, text: body, updatedAt: now });
  } else {
    review = {
      id: crypto.randomUUID(),
      saleId: String(saleId),
      steamId: String(steamId),
      name: displayName || sale.customerName || "",
      rating: stars,
      text: body,
      hidden: false,
      createdAt: now,
      updatedAt: now,
    };
    const firstReview = !list.some((r) => r.steamId === String(steamId));
    list.push(review);
    if (firstReview) grantBonus(steamId, saleId);
  }
  save(list);
  return review;
}

// ---- Бонус за відгук ----
function loadBonuses() {
  try {
    return JSON.parse(fs.readFileSync(BONUS_FILE, "utf8"));
  } catch {
    return [];
  }
}

function saveBonuses(list) {
  fs.writeFileSync(BONUS_FILE, JSON.stringify(list, null, 2));
}

/** Один бонус на клієнта — ні переписаний відгук, ні відгук на іншу угоду другого не дають. */
function grantBonus(steamId, saleId) {
  const list = loadBonuses();
  if (list.some((b) => b.steamId === String(steamId))) return;
  list.push({
    id: crypto.randomUUID(),
    steamId: String(steamId),
    saleId: String(saleId),
    percent: REVIEW_BONUS_PERCENT,
    createdAt: new Date().toISOString(),
    usedOnSaleId: null,
  });
  saveBonuses(list);
}

// Бонус витрачено, якщо його продаж не скасували: не прийняв обмін — бонус
// лишається, бо другого вже не буде.
function bonusSpent(bonus, sales) {
  if (!bonus.usedOnSaleId) return false;
  const sale = sales.find((s) => String(s.id) === String(bonus.usedOnSaleId));
  return !sale || !["cancelled", "reverted"].includes(sale.status);
}

// Бонус разовий на клієнта: у кого їх накопичилось кілька зі старих правил,
// після першого використаного решта не діє.
function currentBonus(list, steamId) {
  const mine = list.filter((b) => b.steamId === String(steamId));
  if (!mine.length) return null;
  const sales = skinbuxSales.loadAll();
  return mine.some((b) => bonusSpent(b, sales)) ? null : mine[0];
}

/** Бонус, який людина може використати зараз, або null. */
function availableBonus(steamId) {
  return currentBonus(loadBonuses(), steamId);
}

/** Чи може людина ще заробити бонус: відгуків і бонусів у неї не було. */
function canEarnBonus(steamId) {
  const id = String(steamId);
  return !load().some((r) => r.steamId === id) && !loadBonuses().some((b) => b.steamId === id);
}

/** Бонус пішов у продаж saleId — більше не діє. Повертає відсоток або 0. */
function useBonus(steamId, saleId) {
  const list = loadBonuses();
  const bonus = currentBonus(list, steamId);
  if (!bonus) return 0;
  bonus.usedOnSaleId = String(saleId);
  bonus.usedAt = new Date().toISOString();
  saveBonuses(list);
  return bonus.percent;
}

/**
 * Угода, на яку варто запросити відгук: гроші вже розморожені, а відгуку
 * ще немає. Найсвіжіша — щоб кошик міг сказати "залиш відгук про угоду #X".
 */
function reviewInvite(steamId) {
  if (!canEarnBonus(steamId)) return null;
  const reviewed = new Set(load().filter((r) => r.steamId === String(steamId)).map((r) => r.saleId));
  const sale = skinbuxSales
    .loadAll()
    .filter((s) => String(s.steamId) === String(steamId) && s.status === "completed" && !reviewed.has(String(s.id)))
    .sort((a, b) => new Date(b.completedAt || b.createdAt) - new Date(a.completedAt || a.createdAt))[0];
  return sale ? { saleId: String(sale.id) } : null;
}

/** Відгуки по номеру угоди — щоб показати людині її власні в "Моїх угодах". */
function bySaleIds(ids) {
  const wanted = new Set(ids.map(String));
  return new Map(load().filter((r) => wanted.has(r.saleId)).map((r) => [r.saleId, r]));
}

function setHidden(id, hidden) {
  const list = load();
  const review = list.find((r) => r.id === id);
  if (!review) throw new Error("Відгук не знайдено");
  review.hidden = !!hidden;
  save(list);
  return review;
}

/** Усі відгуки для панелі власника — разом зі схованими. */
function listAll() {
  return load().sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
}

const isClientSale = (s) => ACCEPTED.has(s.status);

/**
 * Ручні продажі через сайт: клієнт продав нам скін напряму, а власник завів
 * угоду в My Trades з Bought On = gaben.market (skinbuxAccount.boughtFromClient).
 * Для людей це така сама угода на gaben.market, тому і в стрічці вона є.
 * Ніка в трекері немає — у стрічці замість нього маска. steamId у кожної свій,
 * щоб чергування продавців (alternateSellers) не склеїло їх в одного.
 */
function manualClientSales() {
  return trades
    .listAllRawTrades()
    .filter(boughtFromClient)
    .map((t) => ({
      id: `manual-${t.id}`,
      steamId: `manual:${t.id}`,
      customerName: t.clientName || null,
      kind: "sell",
      status: "hold",
      totalPrice: Number(t.buyPrice) || 0,
      items: [{ name: t.marketHashName, float: t.floatValue ?? null }],
      createdAt: t.buyDate,
    }));
}

/**
 * Один і той самий продавець не стоїть двічі поспіль. Коли хтось продає
 * багато (TARHUN), стрічка складалась з нього одного; а якщо його угоди
 * просто викидати, вона виглядала покинутою — "12 хвилин, 3 дні, 7 днів,
 * 24 дні". Тому чергуємо: беремо найсвіжішу угоду, потім найсвіжішу угоду
 * іншого продавця, і так далі. Свіжі угоди лишаються в стрічці, просто
 * перемежовані чужими; час біля кожної — справжній. Коли інших продавців
 * не лишилось, решта угод того самого продавця не показується.
 */
function alternateSellers(sales) {
  const queue = [...sales];
  const result = [];
  let last = null;
  while (queue.length) {
    const at = queue.findIndex((s) => String(s.steamId) !== last);
    if (at < 0) break;
    const [next] = queue.splice(at, 1);
    result.push(next);
    last = String(next.steamId);
  }
  return result;
}

/**
 * Стрічка для головної: останні прийняті угоди клієнтів і загальні цифри.
 * withReviews — тільки угоди з відгуком (вкладка "Відгуки").
 * imageOf(name) — картинка предмета (steamImages), передає сервер.
 */
async function feed({ limit = 12, offset = 0, withReviews = false, imageOf }) {
  const reviews = load().filter((r) => !r.hidden);
  const reviewBySale = new Map(reviews.map((r) => [r.saleId, r]));
  let sales = [...skinbuxSales.loadAll().filter(isClientSale), ...manualClientSales()]
    .sort((a, b) => new Date(b.heldAt || b.createdAt) - new Date(a.heldAt || a.createdAt));
  const dealsTotal = sales.length;
  // Сума всіх угод через сайт, $ — велика цифра на головній. Рахуємо з тих
  // самих угод, що й лічильник, тож одне з одним не розходиться.
  const volume = round2(sales.reduce((sum, s) => sum + (Number(s.totalPrice) || 0), 0));
  if (withReviews) sales = sales.filter((s) => reviewBySale.has(String(s.id)));
  sales = alternateSellers(sales);

  const page = sales.slice(offset, offset + limit);
  const items = await Promise.all(
    page.map(async (s) => {
      // Однакові предмети в угоді — одним рядком з кількістю.
      const counts = new Map();
      // Doppler: фаза — окремим полем; з нею в імені і картинка своєї фази
      // (steamImages), і підпис "Doppler · Phase 3" у стрічці.
      for (const it of s.items || []) {
        const name = it.phase && !String(it.name).endsWith(` - ${it.phase}`) ? `${it.name} - ${it.phase}` : it.name;
        const g = counts.get(name) || { qty: 0, float: it.float ?? null };
        g.qty += 1;
        counts.set(name, g);
      }
      const goods = await Promise.all(
        [...counts].map(async ([name, g]) => ({
          name,
          qty: g.qty,
          // Float показуємо лише для одиночного предмета: у трьох однакових
          // він у кожного свій.
          float: g.qty === 1 ? g.float : null,
          image: imageOf ? await imageOf(name) : null,
        }))
      );
      const review = reviewBySale.get(String(s.id));
      return {
        at: s.heldAt || s.createdAt,
        who: maskName(s.customerName),
        kind: s.kind === "trade" ? "trade" : "sell",
        total: round2(s.totalPrice),
        items: goods,
        review: review ? { rating: review.rating, text: review.text, at: review.createdAt } : null,
      };
    })
  );

  const ratings = reviews.map((r) => r.rating);
  return {
    stats: {
      deals: dealsTotal,
      volume,
      reviews: ratings.length,
      rating: ratings.length ? Math.round((ratings.reduce((a, b) => a + b, 0) / ratings.length) * 10) / 10 : null,
    },
    items,
    hasMore: offset + limit < sales.length,
  };
}

module.exports = {
  upsert,
  bySaleIds,
  setHidden,
  listAll,
  feed,
  maskName,
  availableBonus,
  canEarnBonus,
  useBonus,
  reviewInvite,
  REVIEW_BONUS_PERCENT,
  TEXT_MAX,
};
