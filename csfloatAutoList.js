// Автовыставление предметов владельца на CSFloat по цене Youpin.
//
// Раз в 4 часа (server.js):
//   1. берём инвентарь CSFloat-аккаунта (GET /me/inventory);
//   2. цена лота = Youpin ask этого предмета из таблицы (для доплеров — цена
//      своей фазы), но не ниже лучшего бай-ордера CSFloat под этот float;
//   3. если Skinbux выкупает за 99%+ от Youpin — на CSFloat не выставляем:
//      проще и быстрее сдать на Skinbux. Уже выставленный нами лот в таком
//      случае снимаем;
//   4. наши лоты переоцениваем, если Youpin поменялся.
//
// Отдельно, раз в goneCheckMinutes (delistGone): лоты предметов, которых на
// аккаунте уже нет (продан на Youpin, передан), снимаем — и свои, и ручные.
//
// Трогаем только лоты, которые выставили сами (csfloatAutoListings.json).
// Лоты, выставленные руками, не меняем (кроме режима adopt). Если наш лот
// сняли руками или поменяли ему цену — больше его не трогаем, человек так
// решил.
//
// Эндпоинты CSFloat взяты не из официальной документации (она недоступна), а
// из открытого клиента: POST /listings {asset_id, type, price}, PATCH
// /listings/:id {price}, DELETE /listings/:id, GET /listings/:id. Цены — в
// центах, как и везде в их API.
const fs = require("fs");
const path = require("path");
const { withPhase } = require("./csfloatPurchases");
const reserved = require("./csfloatReserved");

const BASE_URL = process.env.CSFLOAT_BASE_URL || "https://csfloat.com";
const STATE_FILE = path.join(__dirname, "csfloatAutoListings.json");

const DEFAULTS = {
  intervalHours: 4,
  // Skinbux bid >= столько % от Youpin ask — не выставляем.
  skinbuxSkipPercent: 99,
  // Дешевле — не выставляем: мелочь (граффити, кейсы, наклейки) не стоит лота.
  minPrice: 5,
  // Названия (подстрокой), которые не выставлять никогда.
  exclude: [],
  // Сувениры не выставляем вообще: средняя цена Youpin для них ничего не
  // значит — всё решают наклейки (так решил владелец).
  excludeSouvenir: true,
  // Цена лота не ниже лучшего бай-ордера CSFloat под этот предмет плюс
  // столько %. 0 — ровно по бай-ордеру.
  buyOrderMarkupPercent: 0,
  // Низкий флоат внутри своего износа (первые N% диапазона, напр. FT 0.150–0.173)
  // стоит дороже средней цены Youpin — такие не выставляем и чужие (ручные)
  // лоты с ними не трогаем: цену ставит человек. 0 — выключено.
  lowFloatSkipPercent: 10,
  // Как часто сверять стол CSFloat с инвентарём (delistGone). 0 — выключено.
  goneCheckMinutes: 5,
};

// Диапазоны флоата по износу.
const WEAR_RANGES = {
  "Factory New": [0, 0.07],
  "Minimal Wear": [0.07, 0.15],
  "Field-Tested": [0.15, 0.38],
  "Well-Worn": [0.38, 0.45],
  "Battle-Scarred": [0.45, 1],
};

/** Флоат в первых pct% своего износа — премиальный, цену ставит человек. */
function premiumFloat(item, pct) {
  if (!pct || !Number.isFinite(Number(item.float))) return false;
  const wear = /\((Factory New|Minimal Wear|Field-Tested|Well-Worn|Battle-Scarred)\)/.exec(item.name || item.rowKey || "");
  if (!wear) return false;
  const [lo, hi] = WEAR_RANGES[wear[1]];
  return Number(item.float) < lo + ((hi - lo) * pct) / 100;
}
const CALL_GAP_MS = 1500;

function settings(config) {
  return { ...DEFAULTS, ...(config.csfloatAutoList || {}) };
}

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch {
    return { listings: {}, skipAssets: {} };
  }
}

function saveState(state) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round2 = (n) => Math.round(n * 100) / 100;

async function api(apiKey, method, urlPath, body) {
  const res = await fetch(`${BASE_URL}/api/v1${urlPath}`, {
    method,
    headers: { Authorization: apiKey, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    // не JSON — ниже отдадим кусок текста в ошибке
  }
  if (!res.ok) {
    const err = new Error(`CSFloat ${res.status} ${method} ${urlPath}: ${data?.message || text.slice(0, 160)}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

// steam_id аккаунта ключа не меняется — /me спрашиваем один раз на процесс.
// Раньше сверка лотов дёргала /me каждые 5 минут и ловила 429 "Rate exceeded",
// когда общий лимит ключа съедал live-скан арб-бота (03.12.2026).
const steamIdByKey = new Map();
async function mySteamId(apiKey) {
  if (!steamIdByKey.has(apiKey)) {
    const me = await api(apiKey, "GET", "/me");
    const id = me?.user?.steam_id;
    if (!id) return null;
    steamIdByKey.set(apiKey, String(id));
  }
  return steamIdByKey.get(apiKey);
}

// ---- Инвентарь CSFloat (/me/inventory) — один общий читатель ----
// Вызов дорогой: CSFloat тянет инвентарь из Steam и частые запросы режет —
// 429 "too many requests" часами подряд, когда сверка лотов дёргала его раз в
// 5 минут (03.12.2026). Поэтому: свежий снимок переиспользуем, одновременные
// запросы склеиваем, после 429 не трогаем инвентарь INVENTORY_BACKOFF_MS
// (каждый следующий 429 подряд — дольше), успешный ответ сбрасывает паузу.
const INVENTORY_BACKOFF_MS = [30, 60, 120, 240].map((m) => m * 60 * 1000);
const inventoryCache = { items: null, at: 0, pending: null, blockedUntil: 0, strikes: 0 };
const INVENTORY_LIMITED = "CSFloat ограничил запросы инвентаря (429) — делаю паузу и пробую реже";

/**
 * Предметы /me/inventory и время снимка: { items, at }. Снимок не старше
 * maxAgeMs берётся из памяти. Пустой ответ не кэшируется (это сбой, а не
 * пустой инвентарь — решает вызывающий).
 */
function meInventory(apiKey, { maxAgeMs = 0, now = Date.now } = {}) {
  const c = inventoryCache;
  if (c.items && now() - c.at <= maxAgeMs) return Promise.resolve({ items: c.items, at: c.at });
  if (c.pending) return c.pending;
  if (now() < c.blockedUntil) {
    const err = new Error(INVENTORY_LIMITED);
    err.status = 429;
    return Promise.reject(err);
  }
  c.pending = api(apiKey, "GET", "/me/inventory")
    .then(
      (raw) => {
        const items = Array.isArray(raw) ? raw : raw?.data || raw?.items || [];
        const at = now();
        c.strikes = 0;
        c.blockedUntil = 0;
        if (items.length) Object.assign(c, { items, at });
        return { items, at };
      },
      (err) => {
        if (err.status !== 429) throw err;
        const wait = INVENTORY_BACKOFF_MS[Math.min(c.strikes, INVENTORY_BACKOFF_MS.length - 1)];
        c.strikes++;
        c.blockedUntil = now() + wait;
        console.warn(`[csfloat] /me/inventory: 429, следующая попытка через ${wait / 60000} мин`);
        const limited = new Error(INVENTORY_LIMITED);
        limited.status = 429;
        throw limited;
      }
    )
    .finally(() => {
      c.pending = null;
    });
  return c.pending;
}

/** Предмет инвентаря -> { assetId, rowKey, name, float, tradable }. */
function normalizeInventoryItem(it) {
  const name = it.market_hash_name || it.item?.market_hash_name || "";
  const raw = it.item ? it : { item: it };
  return {
    assetId: String(it.asset_id ?? it.item?.asset_id ?? ""),
    rowKey: withPhase(name, raw),
    name,
    float: it.float_value ?? it.item?.float_value ?? null,
    tradable: it.tradable ?? it.item?.tradable ?? null,
  };
}

/**
 * asset_id всех открытых лотов на нашем столе — чтобы не выставлять второй
 * раз то, что уже висит (выставлено руками). Не получилось прочитать стол —
 * пустое множество: тогда CSFloat сам откажет на повторный лот.
 */
async function stallListings(apiKey) {
  const byAsset = new Map();
  try {
    const steamId = await mySteamId(apiKey);
    if (!steamId) return byAsset;
    const stall = await api(apiKey, "GET", `/users/${steamId}/stall?limit=999`).catch(() =>
      api(apiKey, "GET", `/users/${steamId}/stall?limit=40`)
    );
    const list = Array.isArray(stall) ? stall : stall?.data || [];
    for (const l of list) {
      const assetId = String(l.item?.asset_id ?? "");
      if (assetId && l.id) byAsset.set(assetId, { listingId: String(l.id), price: Math.round(Number(l.price)) / 100 });
    }
  } catch (err) {
    console.warn("[csfloat-autolist] стол не прочитался:", err.message);
  }
  return byAsset;
}

/**
 * Всё, что CSFloat видит на аккаунте: инвентарь и выставленные лоты стола —
 * [{ marketHashName (с фазой доплера, как в трекере), float }]. Для сверки
 * трекера с инвентарём (tradeFloats.mergeInventories): Skinbux выставленные
 * на CSFloat предметы не показывает. Только чтение.
 */
async function ownedItems(apiKey) {
  const out = [];
  const add = (raw) => {
    const it = normalizeInventoryItem(raw);
    if (it.name && it.float != null) out.push({ marketHashName: it.rowKey, float: Number(it.float), source: "csfloat" });
  };
  // Сверка продаж: предмет мог уйти только что — снимок не старше минуты.
  const { items: inv } = await meInventory(apiKey, { maxAgeMs: 60 * 1000 });
  for (const raw of inv) add(raw);
  const steamId = await mySteamId(apiKey);
  if (steamId) {
    const stall = await api(apiKey, "GET", `/users/${steamId}/stall?limit=999`).catch(() =>
      api(apiKey, "GET", `/users/${steamId}/stall?limit=40`)
    );
    for (const l of Array.isArray(stall) ? stall : stall?.data || []) if (l.item) add(l.item);
  }
  return out;
}

/**
 * Самый дорогой бай-ордер CSFloat, под который подходит этот предмет (с учётом
 * float-диапазонов ордеров), в долларах; 0 — ордеров нет. Висит наш лот —
 * спрашиваем ордера этого лота; нет — similar-orders с float предмета (то, что
 * показывает CSFloat в «Create Buy Order»). Ошибка — пробрасываем: без пола
 * цены не выставляем.
 */
async function topBuyOrder(apiKey, item, listingId) {
  let orders;
  if (listingId) {
    orders = await api(apiKey, "GET", `/listings/${listingId}/buy-orders?limit=1`);
  } else {
    const body = { market_hash_name: item.name };
    // CSFloat требует min_float < max_float — берём крошечный диапазон вокруг float.
    if (Number.isFinite(item.float)) {
      body.hybrid_properties = { min_float: Math.max(0, item.float - 1e-6), max_float: Math.min(1, item.float + 1e-6) };
    }
    orders = await api(apiKey, "POST", "/buy-orders/similar-orders?limit=1", body);
  }
  const list = Array.isArray(orders) ? orders : orders?.data || [];
  const best = Math.max(0, ...list.map((o) => Number(o.price) || 0));
  return best / 100;
}

/** Причина не выставлять, которая не зависит от рынка CSFloat, или null. */
function precheck(item, row, cfg) {
  if (cfg.exclude.some((s) => item.rowKey.includes(s))) return { skip: "в списке исключений" };
  if (cfg.excludeSouvenir && item.rowKey.startsWith("Souvenir ")) return { skip: "сувениры не выставляем" };
  const youpin = row?.prices?.youpin?.ask;
  if (youpin == null) return { skip: "нет цены Youpin", keep: true };
  if (youpin < cfg.minPrice) return { skip: `дешевле $${cfg.minPrice}`, keep: true };
  return null;
}

/**
 * Решение по одному предмету: { price } — выставить/переоценить по этой цене,
 * { skip } — не выставлять (и снять, если наш лот висит), с причиной.
 * Цена = Youpin ask, но не ниже лучшего бай-ордера CSFloat (bid) + наценка:
 * продавать дешевле, чем за предмет уже готовы заплатить, — дарить разницу.
 */
function decide(item, row, cfg, bid = 0) {
  const pre = precheck(item, row, cfg);
  if (pre) return pre;
  const youpin = row.prices.youpin.ask;
  const floor = bid > 0 ? bid * (1 + cfg.buyOrderMarkupPercent / 100) : 0;
  const price = round2(Math.max(youpin, floor));
  const basis = floor > youpin ? `бай-ордер CSFloat $${bid.toFixed(2)}` : `Youpin $${youpin.toFixed(2)}`;
  const skinbux = row.prices.skinbux?.bid;
  if (skinbux != null && skinbux >= price * (cfg.skinbuxSkipPercent / 100)) {
    return {
      skip: `Skinbux $${skinbux.toFixed(2)} = ${Math.round((skinbux / price) * 1000) / 10}% от цены лота $${price.toFixed(2)} (${basis}) — лучше сдать на Skinbux`,
    };
  }
  return { price, basis };
}

// Проход автовыставления и сверка стола работают с одними лотами и одним
// файлом состояния — по очереди, не одновременно.
let chain = Promise.resolve();
function exclusive(fn) {
  const p = chain.then(fn, fn);
  chain = p.catch(() => {});
  return p;
}

function run(rows, config, opts) {
  return exclusive(() => runOnce(rows, config, opts));
}

/**
 * Один проход. apply=false — только план, на CSFloat ничего не меняется.
 * adopt=true — лоты, выставленные руками, тоже берём под себя: переоцениваем
 * по Youpin и снимаем по правилу Skinbux, как свои. Без него их только
 * показываем — с текущей ценой рядом с ценой Youpin.
 * Возвращает отчёт { at, apply, actions: [{ action, name, float, price, reason }] }.
 */
async function runOnce(rows, config, { apply = false, adopt = false } = {}) {
  const apiKey = process.env.CSFLOAT_API_KEY;
  if (!apiKey) throw new Error("CSFLOAT_API_KEY не задан в .env");
  if (!rows.length) throw new Error("цены ещё не загружены");

  const cfg = settings(config);
  const index = new Map(rows.map((r) => [r.marketHashName, r]));
  const state = loadState();
  const actions = [];
  const note = (action, item, extra = {}) =>
    actions.push({ action, name: item.rowKey || item.name, float: item.float ?? null, ...extra });

  // 0. Без adopt ручные лоты не наши: если раньше (в режиме all) бот взял
  //    такой лот под себя — отпускаем, цену больше не меняем и не снимаем.
  //    Дальше он виден как "уже выставлен руками".
  if (!adopt) {
    for (const [assetId, tracked] of Object.entries(state.listings)) {
      if (!tracked.adoptedAt) continue;
      note("forget", tracked, { price: tracked.price, reason: "выставлен руками — не трогаю" });
      delete state.listings[assetId];
    }
  }

  // 1. Наши лоты: что с ними стало с прошлого раза.
  for (const [assetId, tracked] of Object.entries(state.listings)) {
    let listing;
    try {
      listing = await api(apiKey, "GET", `/listings/${tracked.listingId}`);
    } catch (err) {
      if (err.status !== 404) throw err;
      listing = null;
    }
    if (!listing || listing.state !== "listed") {
      tracked.gone = listing?.state || "removed";
    } else if (Number.isFinite(Number(listing.price)) && Math.round(Number(listing.price)) !== Math.round(tracked.price * 100)) {
      // Цену поменяли руками — это решение человека: лот больше не наш,
      // не переоцениваем и не снимаем (и режим all второй раз его не возьмёт).
      const handPrice = Math.round(Number(listing.price)) / 100;
      state.skipAssets[assetId] = { name: tracked.name, at: new Date().toISOString(), why: `цену поменяли руками на $${handPrice}` };
      note("forget", tracked, { price: handPrice, was: tracked.price, reason: "цену поменяли руками — больше не трогаю" });
      delete state.listings[assetId];
    }
  }

  // 2. Инвентарь. Выставленные предметы в нём тоже бывают — их отличаем по
  //    нашему списку.
  const { items: inventoryRaw } = await meInventory(apiKey, { maxAgeMs: 5 * 60 * 1000 });
  const inventory = inventoryRaw
    .map(normalizeInventoryItem)
    .filter((it) => it.assetId && it.name);
  const inInventory = new Set(inventory.map((it) => it.assetId));
  const listedByHand = await stallListings(apiKey);

  for (const [assetId, tracked] of Object.entries(state.listings)) {
    if (!tracked.gone) continue;
    // Лот исчез не продажей (сняли руками, отменили продажу — refunded) —
    // это решение человека: больше не выставляем. Не важно, видно ли предмет
    // в инвентаре: его могли сразу перевыставить руками или он ещё в трейде.
    if (tracked.gone !== "sold") {
      const why = tracked.gone === "refunded" ? "продажу отменили" : "лот сняли руками";
      state.skipAssets[assetId] = { name: tracked.name, at: new Date().toISOString(), why };
      note("forget", tracked, { reason: `${why} — больше не выставляю` });
    } else {
      // Продан — но покупку ещё могут отменить (продавец отменил продажу,
      // покупатель не принял трейд). Тогда тот же asset_id вернётся в
      // инвентарь, а лота мы уже не отслеживаем и увидеть "refunded" не
      // сможем — без этой отметки бот выставлял бы его снова (так дважды
      // продались перчатки, и отмена стоила штраф 4%). После завершённого
      // трейда asset_id в инвентаре больше не встречается, отметка безвредна.
      state.skipAssets[assetId] = { name: tracked.name, at: new Date().toISOString(), why: "продан — если продажу отменили, заново не выставляю" };
      note("forget", tracked, { reason: "продан" });
    }
    if (apply) delete state.listings[assetId];
  }

  // 3. Каждый предмет: выставить, переоценить, снять или пропустить. Наши
  //    висящие лоты проверяем, даже если CSFloat не показывает их в инвентаре.
  const candidates = [...inventory];
  for (const [assetId, tracked] of Object.entries(state.listings)) {
    if (tracked.gone || inInventory.has(assetId)) continue;
    candidates.push({ assetId, rowKey: tracked.name, name: tracked.name, float: tracked.float ?? null, tradable: null });
  }
  for (const item of candidates) {
    let tracked = state.listings[item.assetId];
    let live = tracked && !tracked.gone;
    if (state.skipAssets[item.assetId]) {
      note("skip", item, { reason: state.skipAssets[item.assetId].why });
      continue;
    }
    // Уже продан в другом месте и ждёт отдачи (предпродажа Youpin) — не
    // выставляем и не переоцениваем; висящий лот снимет delistGone.
    const soldElsewhere = reserved.find(item.float);
    if (soldElsewhere) {
      note("skip", item, { reason: `уже продан (${soldElsewhere.note || "предпродажа Youpin"}) — не выставляю` });
      continue;
    }
    // Премиальный флоат: не выставляем, не берём под себя ручной лот и не
    // переоцениваем свой (средняя цена Youpin его недооценивает).
    if (premiumFloat(item, cfg.lowFloatSkipPercent)) {
      note("skip", item, { reason: `низкий флоат ${Number(item.float).toFixed(4)} — цену ставлю не я` });
      continue;
    }
    // Исключения владельца (config csfloatAutoList.exclude): не выставляем и
    // не берём под себя даже в режиме all — иначе ручной лот такого предмета
    // режим adopt снял бы как «исключённый». Наш собственный лот снимется
    // ниже, через precheck.
    if (!live && cfg.exclude.some((s) => item.rowKey.includes(s))) {
      note("skip", item, { reason: "в списке исключений — не трогаю" });
      continue;
    }
    const hand = !live && listedByHand.get(item.assetId);
    if (hand && !adopt) {
      const v = decide(item, index.get(item.rowKey), cfg);
      note("skip", item, { reason: "уже выставлен руками", listedPrice: hand.price, youpinPrice: v.price ?? null });
      continue;
    }
    if (hand) {
      // Берём под себя: дальше он живёт как наш лот (в плане — только в памяти).
      const now = new Date().toISOString();
      tracked = { listingId: hand.listingId, name: item.rowKey, float: item.float, price: hand.price, adoptedAt: now, updatedAt: now };
      state.listings[item.assetId] = tracked;
      live = true;
    }
    // У CSFloat tradable бывает и false, и 0.
    if (!live && item.tradable != null && !item.tradable) {
      note("skip", item, { reason: "под трейдлоком" });
      continue;
    }

    const row = index.get(item.rowKey);
    let verdict = precheck(item, row, cfg);
    if (!verdict) {
      let bid;
      try {
        bid = await topBuyOrder(apiKey, item, live ? tracked.listingId : null);
      } catch (err) {
        // Без пола цены не выставляем и не переоцениваем: лучше пропустить
        // проход, чем отдать дешевле бай-ордера.
        note("skip", item, { reason: "бай-ордера CSFloat не прочитались — не трогаю", error: err.message });
        await sleep(CALL_GAP_MS);
        continue;
      }
      await sleep(CALL_GAP_MS);
      verdict = decide(item, row, cfg, bid);
    }

    if (verdict.price != null) {
      if (live) {
        if (Math.abs(verdict.price - tracked.price) < 0.01) continue;
        note("reprice", item, { price: verdict.price, was: tracked.price, reason: verdict.basis });
        if (apply) {
          try {
            await api(apiKey, "PATCH", `/listings/${tracked.listingId}`, { price: Math.round(verdict.price * 100) });
            Object.assign(tracked, { price: verdict.price, updatedAt: new Date().toISOString() });
          } catch (err) {
            actions[actions.length - 1].error = err.message;
          }
          await sleep(CALL_GAP_MS);
        }
      } else {
        note("list", item, { price: verdict.price, reason: verdict.basis });
        if (apply) {
          try {
            const res = await api(apiKey, "POST", "/listings", {
              asset_id: item.assetId,
              type: "buy_now",
              price: Math.round(verdict.price * 100),
            });
            const listingId = res?.id ?? res?.listing?.id;
            if (!listingId) throw new Error("CSFloat не вернул id лота");
            state.listings[item.assetId] = {
              listingId: String(listingId),
              name: item.rowKey,
              float: item.float,
              price: verdict.price,
              listedAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            };
          } catch (err) {
            actions[actions.length - 1].error = err.message;
            // Предмет уже в трейде — значит, его купили (в т.ч. по лоту, который
            // мы перестали отслеживать). Если продажу отменят, не выставляем.
            if (/is being traded/i.test(err.message)) {
              state.skipAssets[item.assetId] = { name: item.rowKey, at: new Date().toISOString(), why: "был в трейде (продан) — заново не выставляю" };
            }
          }
          await sleep(CALL_GAP_MS);
        }
      }
    } else if (live && !verdict.keep) {
      note("delist", item, { price: tracked.price, reason: verdict.skip });
      if (apply) {
        try {
          await api(apiKey, "DELETE", `/listings/${tracked.listingId}`);
          delete state.listings[item.assetId];
        } catch (err) {
          actions[actions.length - 1].error = err.message;
        }
        await sleep(CALL_GAP_MS);
      }
    } else if (!live) {
      note("skip", item, { reason: verdict.skip });
    }
  }

  if (apply) saveState(state);
  return { at: new Date().toISOString(), apply, inventory: inventory.length, actions };
}

// ---- Лоты предметов, которых на аккаунте уже нет ----
// Предмет выставлен и на CSFloat, и, например, на Youpin. Продался на Youpin —
// лот на CSFloat висит дальше, CSFloat сам его не снимает. Купят его там —
// продажа сорвётся, а за отмену CSFloat берёт штраф. Поэтому сверяем стол с
// инвентарём и снимаем такие лоты — и свои, и выставленные руками.
//
// "Предмета нет" — только когда сходится всё:
//   - его нет в инвентаре CSFloat (/me/inventory, выставленные предметы там
//     есть — с listing_id). Публичный инвентарь Steam один не годится: свежие
//     предметы под защитой трейда Steam прячет (проверено 02.12.2026: видно
//     93 из 117, и 7 живых лотов выглядели бы "ушедшими");
//   - Steam его тоже не показывает (если инвентарь прочитался): показывает —
//     значит, точно на месте;
//   - так в двух разных снимках инвентаря CSFloat, снятых с промежутком не
//     меньше GONE_CONFIRM_MS: разовый кривой ответ лот не снимет.
// "Пропало" больше GONE_MASS_LIMIT лотов разом — скорее сбой ответа, чем
// продажи: ничего не снимаем, отчёт говорит владельцу проверить руками.
//
// Инвентарь CSFloat дорогой (см. meInventory): сначала дешёвый Steam — все
// лоты там видны, значит, всё на месте, и CSFloat не спрашиваем. Иначе берём
// снимок не старше GONE_INVENTORY_MAX_AGE_MS.
const GONE_CONFIRM_MS = 4 * 60 * 1000;
const GONE_INVENTORY_MAX_AGE_MS = 15 * 60 * 1000;
const GONE_MASS_LIMIT = 5;
const goneSeen = new Map(); // assetId -> время снимка CSFloat, где его впервые не нашли (ms)

const describeListing = (l) => ({
  listingId: String(l.id),
  assetId: String(l.item.asset_id),
  name: l.item.market_hash_name || "?",
  price: Math.round(Number(l.price)) / 100,
});

/**
 * Один проход сверки. Отчёт: { listings, removed, waiting, errors, held, error }.
 * removed[].why: "reserved" — продан в другом месте (csfloatReserved), "gone" —
 * предмета нет на аккаунте.
 * fetchSteamInventory(steamId) -> [{ assetId }] — необязательная проверка.
 */
function delistGone({ apply = true, fetchSteamInventory = null, now = Date.now } = {}) {
  return exclusive(async () => {
    const apiKey = process.env.CSFLOAT_API_KEY;
    if (!apiKey) throw new Error("CSFLOAT_API_KEY не задан в .env");
    const report = { at: new Date(now()).toISOString(), apply, listings: 0, removed: [], waiting: [], errors: [], held: null, error: null };

    const steamId = await mySteamId(apiKey);
    if (!steamId) throw new Error("CSFloat не вернул steam_id");
    const stallRaw = await api(apiKey, "GET", `/users/${steamId}/stall?limit=999`).catch(() =>
      api(apiKey, "GET", `/users/${steamId}/stall?limit=40`)
    );
    const stall = (Array.isArray(stallRaw) ? stallRaw : stallRaw?.data || []).filter(
      (l) => l?.id && l.item?.asset_id && (l.state == null || l.state === "listed")
    );
    report.listings = stall.length;

    // Уже продан в другом месте (csfloatReserved — предпродажа Youpin): снимаем
    // сразу, без сверки с инвентарём — предмет как раз на месте.
    const sold = stall.filter((l) => reserved.find(l.item.float_value));
    const rest = stall.filter((l) => !sold.includes(l));

    let confirmed = [];
    let failure = null;
    if (!rest.length) {
      goneSeen.clear();
    } else {
      try {
        confirmed = await goneListings(apiKey, steamId, rest, report, { fetchSteamInventory, now });
      } catch (err) {
        // Сверка не прошла (CSFloat не отдал инвентарь) — проданные всё равно снимаем.
        failure = err;
      }
    }

    const toRemove = [...sold.map((l) => [l, "reserved"]), ...confirmed.map((l) => [l, "gone"])];
    if (!apply) {
      report.removed = toRemove.map(([l, why]) => ({ ...describeListing(l), why, planned: true }));
      if (failure) report.error = failure.message;
      return report;
    }

    const state = loadState();
    let changed = false;
    for (const [l, why] of toRemove) {
      const d = { ...describeListing(l), why };
      try {
        await api(apiKey, "DELETE", `/listings/${l.id}`);
        report.removed.push(d);
      } catch (err) {
        if (err.status !== 404) {
          report.errors.push({ ...d, error: err.message });
          await sleep(CALL_GAP_MS);
          continue;
        }
        report.removed.push({ ...d, already: true });
      }
      goneSeen.delete(d.assetId);
      // Свой лот забываем без отметки "сняли руками": если предмет всё же
      // вернётся, автовыставление выставит его снова (проданный — не выставит,
      // его держит csfloatReserved).
      if (state.listings[d.assetId]) {
        delete state.listings[d.assetId];
        changed = true;
      }
      await sleep(CALL_GAP_MS);
    }
    if (changed) saveState(state);
    if (failure) report.error = failure.message;
    return report;
  });
}

/**
 * Какие из лотов rest ушли с аккаунта и подтвердились двумя проходами.
 * Заполняет report.waiting и report.held ("пропало" слишком много — снимать
 * нельзя, вернёт пустой список).
 */
async function goneListings(apiKey, steamId, rest, report, { fetchSteamInventory, now = Date.now }) {
  const assetOf = (l) => String(l.item.asset_id);
  let inSteam = null;
  if (fetchSteamInventory) {
    try {
      const items = await fetchSteamInventory(String(steamId));
      if (items?.length) inSteam = new Set(items.map((i) => String(i.assetId)));
    } catch {
      // Steam недоступен — сверяем только по CSFloat (два снимка)
    }
  }
  // Что Steam показывает — точно на месте; остальное (в том числе свежие
  // предметы под защитой трейда) проверяем по CSFloat.
  const unsure = rest.filter((l) => !(inSteam && inSteam.has(assetOf(l))));
  const unsureIds = new Set(unsure.map(assetOf));
  for (const a of [...goneSeen.keys()]) if (!unsureIds.has(a)) goneSeen.delete(a);
  if (!unsure.length) return [];

  const { items: inv, at } = await meInventory(apiKey, { maxAgeMs: GONE_INVENTORY_MAX_AGE_MS, now });
  // Пустой инвентарь при висящих лотах — это сбой ответа, а не продажа всего.
  if (!inv.length) throw new Error("инвентарь CSFloat пришёл пустым — не сверяю");
  const inCsfloat = new Set(inv.map((it) => String(it.asset_id ?? it.item?.asset_id ?? "")));

  const missing = unsure.filter((l) => !inCsfloat.has(assetOf(l)));
  const missingIds = new Set(missing.map(assetOf));
  for (const a of [...goneSeen.keys()]) if (!missingIds.has(a)) goneSeen.delete(a);
  // Время — снимка, а не прохода: тот же снимок из кэша второй раз ничего не подтвердит.
  for (const a of missingIds) if (!goneSeen.has(a)) goneSeen.set(a, at);
  const confirmed = missing.filter((l) => at - goneSeen.get(assetOf(l)) >= GONE_CONFIRM_MS);
  report.waiting = missing.filter((l) => !confirmed.includes(l)).map(describeListing);
  if (missing.length > GONE_MASS_LIMIT) {
    report.held = { missing: missing.map(describeListing), limit: GONE_MASS_LIMIT };
    return [];
  }
  return confirmed;
}

/** Короткая сводка для лога: сколько чего. */
function summary(report) {
  const count = (a) => report.actions.filter((x) => x.action === a && !x.error).length;
  const errors = report.actions.filter((x) => x.error).length;
  return `${report.apply ? "" : "план (ничего не менялось): "}выставлено ${count("list")}, переоценено ${count("reprice")}, снято ${count("delist")}, пропущено ${count("skip")}${errors ? `, ошибок ${errors}` : ""}`;
}

module.exports = { run, summary, settings, decide, api, meInventory, topBuyOrder, ownedItems, delistGone, GONE_MASS_LIMIT, _goneSeen: goneSeen, _inventoryCache: inventoryCache };
