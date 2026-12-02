// Файл цін для сайтів-порівнялок (типу csgoskins): скільки gaben.market
// платить за кожен предмет. GET /api/public/price-feed з ключем у заголовку
// X-Api-Key (або ?key=).
//
// У кожного сайту свій ключ: config.json priceFeed.partners = [{ id, promo }],
// сам ключ — у .env як PRICE_FEED_KEY_<ID> (PRICE_FEED_KEY_DEMONTV). Без ключа
// в .env партнер вимкнений. promo — код партнера: його сайт показує ціни з
// цим кодом, а посилання gaben.market/<код>?go=account кладе код у сесію, тож
// людина, що прийшла з порівнялки, отримує саме ту ціну, яку там бачила.
// Код береться з promoCodes.json наживо: змінив відсоток чи вимкнув код —
// файл перерахується сам (вимкнений код — звичайні ціни).
//
// Ціна — та сама, що в кабінеті продажу (sellQuoteFor у server.js): Skinbux
// bid мінус наша знижка, стеля youpin/buff, ручні ціни. Бонуси, які залежать
// від людини (WELCOME, відгук, реферальний), сюди не входять: з кодом вони
// не складаються, тож ціну з кодом людина отримає в будь-якому разі. Акції з
// умовами (лише на картку, один раз) сюди не беремо — для частини людей ціна
// була б неправдою.
//
// Ціни застаріли (Skinbux/прайс не оновлювався годину) — віддаємо помилку
// без предметів: краще порожньо, ніж старі ціни, за якими продаж не пройде.
const crypto = require("crypto");
const { stripPhaseSuffix } = require("./itemName");

const SITE = "https://gaben.market";
const STALE_MS = 60 * 60 * 1000;
const BUILD_TTL_MS = 5 * 60 * 1000;
const MAX_PER_HOUR = 60;
const ID_RE = /^[a-z0-9_]{2,30}$/;
const MIN_KEY_LENGTH = 24;

const sha256 = (s) => crypto.createHash("sha256").update(String(s)).digest();

/** Партнери з config.json, у яких є ключ у .env. */
function partners(config, env = process.env) {
  const feed = config.priceFeed;
  if (!feed?.enabled) return [];
  return (feed.partners || [])
    .filter((p) => p && ID_RE.test(p.id))
    .map((p) => ({ id: p.id, promo: p.promo || null, key: env[`PRICE_FEED_KEY_${p.id.toUpperCase()}`] || "" }))
    .filter((p) => p.key.length >= MIN_KEY_LENGTH);
}

function partnerByKey(list, key) {
  if (typeof key !== "string" || !key) return null;
  const h = sha256(key);
  return list.find((p) => crypto.timingSafeEqual(sha256(p.key), h)) || null;
}

/**
 * Знижка для партнера: наша знижка (частка, 0.06) мінус бонус його коду
 * (у відсотках). Як у discountFor: менше нуля не буває.
 */
function partnerDiscount(base, promo) {
  const bonus = promo && !promo.campaign ? Number(promo.bonusPercent) || 0 : 0;
  if (!(bonus > 0)) return { discount: base, promo: null };
  return { discount: Math.max(0, base - bonus / 100), promo: { code: promo.code, bonusPercent: bonus } };
}

/** Предмети з ціною виплати. Doppler-фаза — окремим полем, назва — справжній market_hash_name. */
function buildItems(rows, quote, discount) {
  const items = [];
  for (const row of rows) {
    const q = quote(row.marketHashName, row, { discount, cap: true });
    if (!q.ok || !(q.price > 0)) continue;
    const { base, phase } = stripPhaseSuffix(row.marketHashName);
    items.push(phase ? { name: base, phase, price: q.price } : { name: base, price: q.price });
  }
  return items;
}

const built = new Map(); // id -> { sig, at, body }
const hits = new Map(); // id -> [ts]

function overLimit(id, now) {
  const list = (hits.get(id) || []).filter((t) => now - t < 60 * 60 * 1000);
  if (list.length >= MAX_PER_HOUR) {
    hits.set(id, list);
    return true;
  }
  list.push(now);
  hits.set(id, list);
  return false;
}

/**
 * Відповідь на запит файлу: { status, body } (body — готовий JSON-рядок).
 * deps: { config, key, prices: { rows, updatedAt }, baseDiscount, findPromo, quote, now? }
 */
function respond({ config, key, prices, baseDiscount, findPromo, quote, env, now = Date.now() }) {
  const json = (status, obj) => ({ status, body: JSON.stringify(obj) });
  const list = partners(config, env);
  if (!list.length) return json(404, { ok: false, error: "NOT_ENABLED" });
  const partner = partnerByKey(list, key);
  if (!partner) return json(401, { ok: false, error: "BAD_KEY" });
  if (overLimit(partner.id, now)) return json(429, { ok: false, error: "TOO_MANY_REQUESTS", limitPerHour: MAX_PER_HOUR });

  const updatedAt = prices.updatedAt;
  if (!updatedAt || now - new Date(updatedAt).getTime() > STALE_MS || !prices.rows.length) {
    return json(503, { ok: false, error: "PRICES_STALE", updatedAt: updatedAt || null, items: [] });
  }

  const { discount, promo } = partnerDiscount(baseDiscount, partner.promo ? findPromo(partner.promo) : null);
  const sig = `${updatedAt}|${discount}|${promo?.code || ""}`;
  const prev = built.get(partner.id);
  if (prev && prev.sig === sig && now - prev.at < BUILD_TTL_MS) return { status: 200, body: prev.body };

  const items = buildItems(prices.rows, quote, discount);
  const body = JSON.stringify({
    ok: true,
    site: "gaben.market",
    type: "buy",
    description: "price = what gaben.market pays for the item, USD" + (promo ? `, with promo code ${promo.code.toUpperCase()}` : ""),
    currency: "USD",
    updatedAt,
    promo: promo ? { code: promo.code.toUpperCase(), bonusPercent: promo.bonusPercent, url: `${SITE}/${promo.code}?go=account` } : null,
    sellUrl: promo ? `${SITE}/${promo.code}?go=account` : `${SITE}/account`,
    count: items.length,
    items,
  });
  built.set(partner.id, { sig, at: now, body });
  return { status: 200, body };
}

module.exports = { respond, partners, partnerByKey, partnerDiscount, buildItems, STALE_MS, MAX_PER_HOUR, _reset: () => (built.clear(), hits.clear()) };
