require("dotenv").config();
const fs = require("fs");
const path = require("path");
const express = require("express");
const session = require("express-session");
const { createFileStore } = require("./sessionStore");
const multer = require("multer");
const compression = require("compression");

const { fetchCs2ShLatest } = require("./sources/cs2sh");
const { fetchCsMoneyLatest, closeBrowser } = require("./sources/csmoney");
const { fetchSkinbuxLatest } = require("./sources/skinbux");
const { buildRows, filterAndSort, applyDisplayFilters, findBestFlip, normalizeSourceSide } = require("./pricingEngine");
const trades = require("./trades");
const users = require("./users");
const { runCsfloatBidScan } = require("./csfloatBidScan");
const { buildAutobuyFeed } = require("./autobuyFeed");
const csfloatAutoList = require("./csfloatAutoList");
const { sendScanToTelegram, sendOwnerMessage } = require("./telegramNotifier");
const payoutDetails = require("./payoutDetails");
const { computeSellQuote } = require("./sellQuote");
const priceOverrides = require("./priceOverrides");
const { getSteamImages } = require("./steamImages");
const priceHistory = require("./priceHistory");
const { computeBuyQuote } = require("./buyQuote");
const tradeCatalog = require("./tradeCatalog");
const pricingSettings = require("./pricingSettings");
const { localizedAlt } = require("./skinNamesI18n");
const { matchesSearchQuery, parseItemName } = require("./itemName");
const { startTelegramArbBot } = require("./telegramArbBot");
const { startTelegramBargainBot } = require("./telegramBargainBot");
const { startTelegramSellBot } = require("./telegramSellBot");
const gabenInfo = require("./gabenInfoBot");
const steamAuth = require("./steamAuth");
const customers = require("./customers");
const balanceAdjustments = require("./balanceAdjustments");
const customerBalances = require("./customerBalances");
const { fetchInventory } = require("./steamInventory");
const skinbuxInventory = require("./skinbuxInventory");
const skinbuxTx = require("./skinbuxTransactions");
const skinbuxSales = require("./skinbuxSales");
const skinbuxMarket = require("./skinbuxMarket");
const skinbuxPurchases = require("./skinbuxPurchases");
const cryptoTopups = require("./cryptoTopups");
const ownSkins = require("./ownSkins");
const cryptoPayouts = require("./cryptoPayouts");
const savedAddresses = require("./savedAddresses");
const csfloatPurchases = require("./csfloatPurchases");
const skinbuxSalesImport = require("./skinbuxSalesImport");
const tradeFloats = require("./tradeFloats");
const debts = require("./debts");
const expenses = require("./expenses");
const promoCodes = require("./promoCodes");
const priceFeed = require("./priceFeed");
const referrals = require("./referrals");
const reviews = require("./reviews");
const { categoryOf, weaponOf, CATEGORY_ORDER, WEAPONS } = require("./itemCategory");
const capital = require("./capital");
const capitalBank = require("./capitalBank");
const csfloatAccount = require("./csfloatAccount");
const skinbuxAccount = require("./skinbuxAccount");
const { buyoutPrice, SOURCES: BUYOUT_SOURCES } = require("./buyoutLookup");
const crypto = require("crypto");

const config = JSON.parse(fs.readFileSync(path.join(__dirname, "config.json"), "utf8"));

const app = express();

// www.gaben.market — тот же сайт, и для Google это был дубль: он выбрал
// главной версию с www, а gaben.market считал копией и не брал в поиск.
// Одна версия — без www, с www навсегда (301) переводим на неё. Хост берём
// из заголовка, который передаёт nginx; если он его не передаёт, проверка
// просто не срабатывает.
app.use((req, res, next) => {
  const host = String(req.headers.host || "").toLowerCase();
  if (host.startsWith("www.")) return res.redirect(301, `https://${host.slice(4)}${req.originalUrl}`);
  next();
});

// gzip для всего текстового: стили, скрипты и JSON (инвентарь, витрина) раньше
// уходили несжатыми — nginx по умолчанию сжимает только HTML.
app.use(compression());
const PORT = process.env.PORT || 3000;

// ---- Загрузка скриншотов предметов (public/uploads/skins/) ----
// Файлы отдаются публично (видны на витрине "Мої скіни в наявності" без
// логина), но сама загрузка — только владельцем сделки, см. роут ниже.
const UPLOADS_DIR = path.join(__dirname, "public", "uploads", "skins");
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const ALLOWED_IMAGE_TYPES = { "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp" };

const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOADS_DIR,
    filename: (req, file, cb) => {
      const ext = ALLOWED_IMAGE_TYPES[file.mimetype] || ".jpg";
      cb(null, `${req.params.id}-${Date.now()}${ext}`);
    },
  }),
  limits: { fileSize: 8 * 1024 * 1024 }, // 8 МБ
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_IMAGE_TYPES[file.mimetype]) return cb(new Error("Разрешены только JPG, PNG или WEBP"));
    cb(null, true);
  },
});

if (!process.env.SESSION_SECRET) {
  console.error(
    "SESSION_SECRET не задан в .env — сгенерируйте случайную строку (например: node -e \"console.log(require('crypto').randomBytes(32).toString('hex'))\") и добавьте её в .env перед деплоем."
  );
  process.exit(1);
}

// ---- Состояние в памяти: последний успешный снапшот цен ----
let cache = {
  updatedAt: null,
  rows: [],
  error: null,
  isRefreshing: false,
};

async function refreshPrices() {
  if (cache.isRefreshing) return; // не запускаем параллельно
  cache.isRefreshing = true;

  try {
    console.log("[refresh] Загружаю цены...");

    const cs2shNeeded =
      config.sources.csfloat.enabled || config.sources.buff.enabled || config.sources.youpin.enabled;

    const [csMoneyResult, cs2shResult, skinbuxResult] = await Promise.allSettled([
      // Выключенный источник не дёргаем вообще: у cs.money это не бесплатно —
      // каждая попытка поднимает headless-браузер и ждёт таймауты.
      config.sources.csmoney.enabled ? fetchCsMoneyLatest() : Promise.resolve(new Map()),
      cs2shNeeded ? fetchCs2ShLatest(process.env.CS2SH_API_KEY) : Promise.resolve({}),
      config.sources.skinbux.enabled ? fetchSkinbuxLatest(process.env.SKINBUX_API_KEY) : Promise.resolve(new Map()),
    ]);

    const errors = [];
    if (csMoneyResult.status === "rejected") errors.push(`cs.money: ${csMoneyResult.reason.message}`);
    if (cs2shResult.status === "rejected") errors.push(`cs2.sh: ${cs2shResult.reason.message}`);
    if (skinbuxResult.status === "rejected") errors.push(`skinbux: ${skinbuxResult.reason.message}`);

    const csMoneyMap = csMoneyResult.status === "fulfilled" ? csMoneyResult.value : new Map();
    const cs2shItems = cs2shResult.status === "fulfilled" ? cs2shResult.value : {};
    const skinbuxMap = skinbuxResult.status === "fulfilled" ? skinbuxResult.value : new Map();

    const rows = buildRows(cs2shItems, csMoneyMap, skinbuxMap, config);

    // Все источники упали разом (обычно сеть на VPS) — оставляем прошлый
    // снимок, иначе до следующего обновления пропадают все цены: Unrealized
    // в My Trades = $0, Arbitrage пустой.
    if (rows.length === 0 && cache.rows.length > 0) {
      console.warn(`[refresh] Ни одной цены, оставляю снимок от ${cache.updatedAt}. Ошибки: ${errors.join(" | ")}`);
      cache.error = errors.join(" | ") || null;
      cache.isRefreshing = false;
      return;
    }

    cache = {
      updatedAt: new Date().toISOString(),
      rows,
      // Показываем ошибку только если вообще ничего не загрузилось; частичный сбой
      // одного источника не должен прятать данные остальных.
      error: rows.length === 0 && errors.length ? errors.join(" | ") : null,
      isRefreshing: false,
    };

    if (errors.length) {
      console.warn(`[refresh] Частичные ошибки: ${errors.join(" | ")}`);
    }
    console.log(`[refresh] Готово. Предметов с ценой: ${rows.length}`);
    // Сделки, добавленные, пока цен ещё не было (сразу после рестарта), —
    // дозаполняем им снимок "At purchase".
    trades
      .fillMissingSnapshots({ rows, sourcesConfig: config.sources, history: priceHistory })
      .then((n) => n && console.log(`[trades] Дозаполнил снимок цен при покупке: ${n}`))
      .catch((err) => console.warn(`[trades] Снимок цен при покупке: ${err.message}`));
  } catch (err) {
    console.error("[refresh] Ошибка:", err.message);
    cache.error = err.message;
    cache.isRefreshing = false;
  }
}

// ---- Аутентификация ----
// Аккаунты общие на цены, но у каждого свой трекер сделок (см. trades.js).
// Открытой регистрации нет — учётки заводит владелец сервера через create-user.js.
app.use(express.json());
// Сесії переживають рестарт (деплой): лежать у sessions.json, див. sessionStore.js.
const sessionStore = createFileStore(session, { file: path.join(__dirname, "sessions.json") });
app.use(
  session({
    secret: process.env.SESSION_SECRET,
    store: sessionStore,
    resave: false,
    saveUninitialized: false,
    cookie: {
      // Включите COOKIE_SECURE=true в .env, когда сайт будет за HTTPS —
      // иначе браузер не будет отправлять cookie обратно.
      secure: process.env.COOKIE_SECURE === "true",
      httpOnly: true,
      maxAge: 30 * 24 * 60 * 60 * 1000, // 30 дней
    },
  })
);

// ---- Пошукові системи ----
// У пошук мають потрапляти тільки клієнтські сторінки — по одній на мову.
// Усе інше (панель, вхід персоналу, кабінет, API, партнерські посилання)
// отримує заголовок noindex: Google не покаже це в пошуку, навіть якщо
// знайде посилання десь на стороні. Адреси панелі в robots.txt не пишемо
// навмисно — robots.txt читають усі, і це був би їхній список.
const SITE_ORIGIN = "https://gaben.market";
const INDEXABLE_PAGES = [
  { uk: "/ua", ru: "/ru", en: "/" },
  { uk: "/sell", ru: "/ru/sell", en: "/en/sell" },
  { uk: "/buy", ru: "/ru/buy", en: "/en/buy" },
  { uk: "/trade", ru: "/ru/trade", en: "/en/trade" },
];
const INDEXABLE_BY_PATH = new Map();
for (const group of INDEXABLE_PAGES) {
  for (const p of Object.values(group)) INDEXABLE_BY_PATH.set(p, group);
}

// Канонічна адреса й мовні версії — заголовком Link (Google його читає так
// само, як теги в <head>), щоб не правити п'ятнадцять HTML-файлів. Без
// цього /ru і /en виглядали б для Google дублями головної.
function seoLinkHeader(selfPath, group) {
  const links = [`<${SITE_ORIGIN}${selfPath}>; rel="canonical"`];
  for (const [lang, p] of Object.entries(group)) {
    links.push(`<${SITE_ORIGIN}${p}>; rel="alternate"; hreflang="${lang}"`);
  }
  // Для решти світу — англійська: вона тепер і є головна.
  links.push(`<${SITE_ORIGIN}${group.en}>; rel="alternate"; hreflang="x-default"`);
  return links.join(", ");
}

app.use((req, res, next) => {
  const group = req.method === "GET" ? INDEXABLE_BY_PATH.get(req.path) : null;
  if (group) res.setHeader("Link", seoLinkHeader(req.path, group));
  // robots.txt и карта сайта — служебные файлы для самого Google, их не трогаем.
  else if (req.path !== "/robots.txt" && req.path !== "/sitemap.xml") res.setHeader("X-Robots-Tag", "noindex, nofollow");
  next();
});

app.get("/robots.txt", (req, res) => {
  res.type("text/plain").send(
    ["User-agent: *", "Disallow: /api/", "Disallow: /auth/", "Allow: /", "", `Sitemap: ${SITE_ORIGIN}/sitemap.xml`, ""].join("\n")
  );
});

app.get("/sitemap.xml", (req, res) => {
  const urls = INDEXABLE_PAGES.flatMap((group) =>
    Object.values(group).map((p) => {
      const alternates = Object.entries(group)
        .map(([lang, alt]) => `    <xhtml:link rel="alternate" hreflang="${lang}" href="${SITE_ORIGIN}${alt}"/>`)
        .join("\n");
      return `  <url>\n    <loc>${SITE_ORIGIN}${p}</loc>\n${alternates}\n  </url>`;
    })
  );
  res.type("application/xml").send(
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
      `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n` +
      `${urls.join("\n")}\n</urlset>\n`
  );
});

// ---- Партнерські посилання: gaben.market/sicarios ----
// Ловимо тільки те, що справді є кодом: усе інше йде далі своїм шляхом, тож
// сторінки й файли ця перевірка не перекриває. Код лягає в сесію (30 днів,
// стільки ж живе cookie сесії) — людина, що прийшла сьогодні й продала скін
// за тиждень, усе одно зарахується партнеру.
app.get(/^\/([a-zA-Z0-9_-]{3,20})$/, (req, res, next) => {
  const code = req.params[0];
  const promo = promoCodes.find(code);
  if (promo) {
    promoCodes.countClick(promo.code);
    req.session.promo = promo.code;
    // ?go=account — з банера акції: одразу в кабінет продажу, код уже в сесії.
    return res.redirect(req.query.go === "account" ? "/account" : homeForLanguage(req));
  }

  // Те саме посилання, але з кодом клієнта (реферальна програма,
  // referrals.js). Залогіненого закріплюємо одразу, інших — при вході.
  if (!referrals.countClick(code)) return next();
  rememberReferral(req, code, "link");
  res.redirect(homeForLanguage(req));
});

/**
 * Куди вести з партнерського чи реферального посилання: на головну мовою
 * браузера. Головна тепер англійська, а аудиторія більшості партнерів —
 * українська чи російськомовна, і їм англійська сторінка була б чужою.
 */
function homeForLanguage(req) {
  const lang = String(req.headers["accept-language"] || "").toLowerCase().slice(0, 2);
  return lang === "uk" ? "/ua" : lang === "ru" ? "/ru" : "/";
}

/**
 * Код клієнта з посилання чи з кошика: кладемо в сесію і, якщо людина вже
 * увійшла, закріплюємо. Не закріпилась за цим кодом (вже наш клієнт, уже
 * закріплена за іншим або це її власний код) — прибираємо код із сесії, щоб
 * не показувати бонус, якого не буде. Повертає, чи код діє для людини.
 */
function rememberReferral(req, code, via) {
  req.session.referral = { code: String(code).toLowerCase(), via };
  delete req.session.referralRejected;
  const steamId = req.session.customer?.steamId;
  if (!steamId) return true;
  const bound = referrals.bind(steamId, code, via);
  const ok = !!bound && referrals.ownerOfCode(code) === bound;
  if (!ok) {
    delete req.session.referral;
    // Причину кладемо в сесію: кошик покаже її один раз, замість порожнього
    // поля, з якого незрозуміло, чому код "не спрацював".
    req.session.referralRejected = { code: String(code).toLowerCase(), reason: referralRejection(steamId, code) };
  }
  return ok;
}

// Чому код не підійшов: свій власний, людина вже закріплена за іншим, або
// вона вже продавала нам і закріпити її не можна.
function referralRejection(steamId, code) {
  const owner = referrals.ownerOfCode(code);
  if (owner === String(steamId)) return "REFERRAL_OWN";
  const current = referrals.referrerOf(steamId);
  if (current && current !== owner) return "REFERRAL_TAKEN";
  return "REFERRAL_NOT_NEW";
}

/**
 * Бонус другу за реферальним кодом: якщо людина закріплена за кимось або
 * прийшла за посиланням і ще не входила. Повертає відсоток або 0.
 */
function referralBonusFor(req) {
  const steamId = req.session?.customer?.steamId;
  // Бонус залежить від того, чий код: у партнерів він свій (referrals.friendBonusOf).
  const referrer = steamId && referrals.referrerOf(steamId);
  if (referrer) return referrals.friendBonusOf(referrer);
  const owner = !steamId && req.session?.referral && referrals.ownerOfCode(req.session.referral.code);
  if (owner) return referrals.friendBonusOf(owner);
  return 0;
}

// trade.html/sell-quote.html/buy-quote.html — отдельные публичные страницы
// для внешних людей (не аккаунтов сайта), см. sellQuote.js/buyQuote.js.
// Специально не завязаны на остальной интерфейс.
const PUBLIC_PATHS = new Set([
  "/",
  "/login.html",
  "/login.js",
  "/style.css",
  "/api/login",
  "/trade.html",
  "/sell-quote.html",
  "/buy-quote.html",
  "/trade-ru.html",
  "/sell-quote-ru.html",
  "/buy-quote-ru.html",
  "/trade-en.html",
  "/sell-quote-en.html",
  "/buy-quote-en.html",
  "/my-skins.html",
  "/my-skins-ru.html",
  "/my-skins-en.html",
  "/ua",
  "/ru",
  "/en",
  "/sell",
  "/buy",
  "/my-skins",
  "/ru/sell",
  "/ru/buy",
  "/ru/my-skins",
  "/en/sell",
  "/en/buy",
  "/en/my-skins",
  "/trade",
  "/ru/trade",
  "/en/trade",
  "/my-skins.js",
  "/item-filters.js",
  "/item-aliases.js",
  "/nav-profile.js",
  "/account-inventory.js",
  "/account-deals.js",
  "/sell-offer-modal.js",
  "/quote.css",
  "/landing.css",
  "/profile.css",
  "/site.css",
  "/quote-common.js",
  "/bg-map.jpg",
  "/favicon.svg",
  "/og-image.png",
  "/api/public/item-search",
  "/api/public/sell-quote",
  "/api/public/buy-quote",
  "/api/public/catalog",
  "/catalog.js",
  // Вітрина лотів Skinbux і сторінка предмета з float (skinbuxMarket.js).
  "/api/public/market",
  "/api/public/market/stack",
  "/api/public/market/own",
  "/market-item.js",
  "/market-item.html",
  "/market-item-ru.html",
  "/market-item-en.html",
  "/buy/item",
  "/ru/buy/item",
  "/en/buy/item",
  "/api/account/market/buy",
  "/api/account/market/recipient",
  "/api/account/market/purchases",
  // Вкладки профілю "Покупки" і "Поповнити" (wallet.js, cryptoTopups.js).
  "/api/account/topup",
  "/api/account/withdraw",
  "/api/account/withdraw/addresses",
  "/wallet.js",
  // QR-код адреси поповнення (бібліотека qrcode-generator, MIT, локальна копія).
  "/qrcode.js",
  "/api/public/rate",
  // Файл цін для порівнялок — доступ за ключем партнера (priceFeed.js).
  "/api/public/price-feed",
  "/api/public/campaign",
  // Банер акції (Black Friday) — на головній і в кабінеті.
  "/campaign.js",
  "/currency.js",
  "/api/public/my-skins",
  "/landing.js",
  "/api/public/trade-catalog",
  "/api/public/trade-search",
  "/swap.js",
  "/account",
  "/ru/account",
  "/en/account",
  "/profile",
  "/ru/profile",
  "/en/profile",
  "/profile.js",
  "/referral.js",
  "/deal-card.js",
  "/auth/steam",
  "/auth/steam/return",
  "/auth/logout",
  "/api/account/me",
  "/api/account/inventory",
  "/api/account/trade-url",
  "/api/account/promo",
  "/api/account/referral",
  "/api/account/reviews",
  "/api/public/feed",
  "/live-feed.js",
  "/api/account/referral/code",
  "/api/account/referral/withdraw",
  "/api/account/sell",
  "/api/account/sell-accounts",
  "/api/account/trade-sell",
  "/api/account/sales",
  "/api/webhooks/skinbux",
  // csfloat-bot ходит без сессии; доступ проверяет сам маршрут — по токену
  // AUTOBUY_FEED_TOKEN.
  "/api/bot/autobuy-feed",
]);

// Сторінки внутрішньої панелі: тільки з них незалогіненого шлемо на вхід.
const PANEL_PATHS = new Set([
  "/mytrades",
  "/arbitrage",
  "/capital",
  "/index.html",
  "/trades.html",
  "/capital.html",
]);

app.use((req, res, next) => {
  if (PUBLIC_PATHS.has(req.path)) return next();
  if (req.path.startsWith("/uploads/")) return next(); // скриншоты предметов — публичные файлы
  if (req.session?.username) return next();
  if (req.path.startsWith("/api/")) return res.status(401).json({ error: "Не авторизован" });
  // Форма входу — для нас, а не для клієнтів. Людина, що відкрила мертве
  // партнерське посилання чи просто помилилась в адресі, має потрапити на
  // головну сайту, а не на логін персоналу. На логін ведуть тільки сторінки
  // самої панелі.
  return res.redirect(PANEL_PATHS.has(req.path) ? "/login.html" : "/");
});

// Инвестору — только капитал. Стоит сразу после входа и ДО всех роутов и
// express.static, поэтому закрывает и страницы, и файлы, и API разом.
app.use((req, res, next) => {
  if (!isInvestor(req)) return next();
  // Публичные страницы сайта инвестору так же открыты, как любому гостю, —
  // запрет касается внутренней панели, а не витрины.
  if (PUBLIC_PATHS.has(req.path)) return next();
  if (INVESTOR_PATHS.has(req.path)) return next();
  if (req.path.startsWith("/api/")) return res.status(403).json({ ok: false, error: "Доступна только страница капитала" });
  return res.redirect("/capital");
});

// В /mytrades сидит не только владелец сайта — у друзей свои учётки со своим
// трекером сделок. Всё, что касается бизнеса целиком (цены для клиентов,
// продажи клиентов, выплаты), доступно только владельцу — и на сервере, а не
// только спрятанными кнопками, иначе это можно вызвать запросом напрямую.
const SITE_OWNER = "lxnmnk";

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function requireSiteOwner(req, res, next) {
  if (req.session?.username === SITE_OWNER) return next();
  res.status(403).json({ ok: false, error: "Только для владельца сайта" });
}

// ---- Инвесторы ----
// Учётка с ролью "investor" видит ровно одну страницу — капитал. Ни сделок,
// ни цен, ни клиентов: человек вложил деньги и смотрит, сколько стоит бизнес
// и какая часть его. Запрет серверный, а не спрятанные ссылки в меню: иначе
// /mytrades открылся бы прямым адресом.
const INVESTOR_PATHS = new Set([
  "/capital",
  "/capital.html",
  "/capital.js",
  "/api/capital",
  "/api/capital/history",
  "/api/me",
  "/api/logout",
  // Оформление страницы: без него она приедет голым текстом.
  "/style.css",
  "/favicon.svg",
  "/bg-map.jpg",
  "/auth-ui.js",
]);

function isInvestor(req) {
  return !!req.session?.username && users.roleOf(req.session.username) === "investor";
}

function requireCapitalAccess(req, res, next) {
  if (req.session?.username === SITE_OWNER || isInvestor(req)) return next();
  res.status(403).json({ ok: false, error: "Нет доступа" });
}

app.post("/api/login", async (req, res) => {
  const { username, password } = req.body || {};
  const verified = await users.verifyUser(username, password);
  if (!verified) {
    return res.status(401).json({ ok: false, error: "Неверный логин или пароль" });
  }
  req.session.username = verified;
  res.json({ ok: true, username: verified, role: users.roleOf(verified) });
});

app.post("/api/logout", (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

app.get("/api/me", (req, res) => {
  res.json({
    username: req.session.username,
    isSiteOwner: req.session.username === SITE_OWNER,
    role: users.roleOf(req.session.username),
  });
});

// Страница капитала — только владельцу. Стоит ДО express.static: public/
// раздаётся любому вошедшему в панель (там есть аккаунты друзей), и без
// этой проверки файл открылся бы по прямому адресу в обход роута /capital.
app.get(["/capital.html", "/capital.js"], requireCapitalAccess, (req, res) => {
  res.sendFile(path.join(__dirname, "public", req.path.slice(1)));
});

// Корень сайта — публичная клиентская страница (выбор Купити/Продати), а не
// внутренняя закрытая логином панель. Должен идти ДО express.static, иначе
// static сам отдаст public/index.html (внутренний арбитраж) на "/".
// Головна — англійською: сайт показують і не тільки українцям. Українська
// головна тепер на /ua, а старе /en веде сюди ж (301), щоб у пошуку не було
// двох однакових англійських сторінок.
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "trade-en.html"));
});
app.get("/en", (req, res) => res.redirect(301, "/"));

// Чистые адреса внутренней панели вместо голых имён файлов — те же самые
// закрытые логином страницы (auth-gate выше их не пускает, если нет сессии;
// "/arbitrage" и "/mytrades" сюда не добавлены в PUBLIC_PATHS специально).
app.get("/arbitrage", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});
app.get("/mytrades", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "trades.html"));
});

// Старые адреса файлов — не отдаём напрямую, редиректим на чистые.
app.get("/index.html", (req, res) => res.redirect("/arbitrage"));
app.get("/trades.html", (req, res) => res.redirect("/mytrades"));

// Чистые адреса публичных страниц (trade*/sell-quote*/buy-quote*/my-skins*) —
// вместо голых имён файлов с языковым суффиксом. UA — без префикса ("/sell"),
// RU/EN — с префиксом ("/ru/sell", "/en/sell"); сам лендинг ("/", "/ru", "/en")
// уже задаёт язык, поэтому дальше по сайту суффикс не повторяется в самом слове.
const CLEAN_PUBLIC_ROUTES = {
  "/ua": "trade.html",
  "/ru": "trade-ru.html",
  "/sell": "sell-quote.html",
  "/buy": "buy-quote.html",
  "/ru/sell": "sell-quote-ru.html",
  "/ru/buy": "buy-quote-ru.html",
  "/en/sell": "sell-quote-en.html",
  "/en/buy": "buy-quote-en.html",
  // Сторінка предмета з вітрини: усі лоти Skinbux із float і ціною.
  "/buy/item": "market-item.html",
  "/ru/buy/item": "market-item-ru.html",
  "/en/buy/item": "market-item-en.html",
  "/trade": "swap.html",
  "/ru/trade": "swap-ru.html",
  "/en/trade": "swap-en.html",
};
// Розділ Trade (обмін) можна вимкнути в config.json: trade.enabled = false.
// Тоді сторінки обміну ведуть на "Купити скіни" (там же витрачається
// trade-баланс, що вже є в клієнтів), а API обміну відповідає TRADE_DISABLED:
// без цього стара вкладка чи пряме посилання могли б і далі здавати й купувати.
const TRADE_ENABLED = config.trade?.enabled !== false;
app.use((req, res, next) => {
  if (TRADE_ENABLED) return next();
  const page = req.path.match(/^(\/ru|\/en)?\/trade\/?$/) || req.path.match(/^\/swap(-ru|-en)?\.html$/);
  if (page && req.method === "GET") {
    const lang = page[1] ? `/${page[1].replace(/^[/-]/, "")}` : "";
    return res.redirect(`${lang}/buy`);
  }
  const marketApi = req.path.startsWith("/api/public/market") || req.path === "/api/account/market/buy";
  if (req.path === "/api/account/trade-sell" || (marketApi && (req.query.mode === "trade" || req.body?.mode === "trade"))) {
    return res.status(403).json({ ok: false, error: "TRADE_DISABLED" });
  }
  next();
});

for (const [route, file] of Object.entries(CLEAN_PUBLIC_ROUTES)) {
  app.get(route, (req, res) => res.sendFile(path.join(__dirname, "public", file)));
}

// Старые адреса этих же страниц — редирект на чистые (ссылка на trade.html
// уже могла разойтись, например в рекламном посте в Telegram-группе).
const OLD_PUBLIC_REDIRECTS = {
  "/trade.html": "/ua",
  "/trade-ru.html": "/ru",
  "/trade-en.html": "/",
  "/sell-quote.html": "/sell",
  "/buy-quote.html": "/buy",
  "/sell-quote-ru.html": "/ru/sell",
  "/buy-quote-ru.html": "/ru/buy",
  "/sell-quote-en.html": "/en/sell",
  "/buy-quote-en.html": "/en/buy",
  // "Наші скіни" переїхали в "Купити скіни" як P2P-лоти (ownSkins.js):
  // старі посилання ведуть туди, одразу з фільтром P2P.
  "/my-skins": "/buy?delivery=p2p",
  "/ru/my-skins": "/ru/buy?delivery=p2p",
  "/en/my-skins": "/en/buy?delivery=p2p",
  "/my-skins.html": "/buy?delivery=p2p",
  "/my-skins-ru.html": "/ru/buy?delivery=p2p",
  "/my-skins-en.html": "/en/buy?delivery=p2p",
};
for (const [oldPath, newPath] of Object.entries(OLD_PUBLIC_REDIRECTS)) {
  app.get(oldPath, (req, res) => res.redirect(newPath));
}

// ---- Личный кабинет клиента (вход через Steam, без паролей) ----
// Отдельная сессия от внутреннего логина (req.session.customer, не
// req.session.username) — клиент и владелец сайта не пересекаются.
// Профіль клієнта: хто ти, посилання на обмін, твої угоди і баланс. Окрема
// сторінка замість кружка в шапці — туди ж переїхало посилання на обмін зі
// сторінки продажу.
app.get("/profile", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "profile.html"));
});
app.get("/ru/profile", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "profile-ru.html"));
});
app.get("/en/profile", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "profile-en.html"));
});

app.get("/account", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "account.html"));
});
app.get("/ru/account", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "account-ru.html"));
});
app.get("/en/account", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "account-en.html"));
});

// Баланс клієнта: журнал продажів + ручні поправки + поповнення USDT
// (cryptoTopups.js, у trade) − покупки скінів із вітрини (skinbuxPurchases.js).
// Через цю функцію — скрізь, де баланс показуємо або з нього платимо.
function customerBalanceOf(steamId) {
  const withAdjustments = customerBalances.apply(skinbuxSales.computeBalance(steamId), steamId);
  const withTopups = cryptoTopups.applyTo(withAdjustments, steamId);
  return skinbuxPurchases.applyTo(withTopups, steamId);
}

// Разом з профілем віддаємо баланс — цей роут смикає кожна сторінка сайту
// для шапки, тож окремий запит за балансом був би зайвим.
// Клієнт із файлу, а не з сесії: посилання на обмін, збережене з іншого
// пристрою, у старій сесії (телефон) не з'являлось, і там продаж казав
// "спочатку збережи посилання", хоча воно вже було.
function freshCustomer(req) {
  const saved = req.session.customer ? customers.findBySteamId(req.session.customer.steamId) : null;
  if (saved) req.session.customer = saved;
  return req.session.customer || null;
}

app.get("/api/account/me", (req, res) => {
  const customer = freshCustomer(req);
  if (!customer) return res.json({ customer: null });

  // Поправки владельца поверх расчёта по журналу: частичные выплаты, бонусы,
  // расчёты мимо сайта — см. customerBalances.js.
  const balance = customerBalanceOf(customer.steamId);
  // Баланс клієнта — це гроші, які ми йому виплатимо: курс виплати.
  const { uahRateSell } = pricingSettings.get();
  res.json({
    customer,
    balance: {
      ...balance,
      availableUah: Math.round(balance.available * uahRateSell),
      holdUah: Math.round(balance.hold * uahRateSell),
      tradeUah: Math.round(balance.trade * uahRateSell),
      uahRate: uahRateSell,
    },
  });
});

// Цена выкупа для клиента: сначала смотрим, не задана ли на предмет ручная
// цена (priceOverrides.js), и только потом считаем по формуле. Через эту
// функцию должны идти ВСЕ места, где клиент видит цену, иначе в кабинете и
// в прайс-чекере окажутся разные числа.
function sellQuoteFor(marketHashName, row, opts) {
  const manual = priceOverrides.get(marketHashName);
  if (manual != null) return { ok: true, price: manual, manual: true };
  // Скидка от цены Skinbux — из панели (Pricing), а не зашитые 5%.
  return computeSellQuote(row, opts || { discount: pricingSettings.get().sellDiscount });
}

// Doppler и Gamma Doppler стоят по-разному в зависимости от фазы, поэтому в
// прайсе они лежат под синтетическим ключом "<name> - <phase>" (см.
// sources/skinbux.js). В инвентаре же имя приходит без фазы, а фаза —
// отдельным полем, и поиск по голому имени не находил НИЧЕГО: у всех
// дopplerов не было цены, а ручная цена на "... - Phase 3" не привязывалась
// к реальному предмету клиента.
function priceKeyFor(item) {
  return item.phase ? `${item.marketHashName} - ${item.phase}` : item.marketHashName;
}

// Ціна клієнту за конкретний предмет з інвентарю. Для авто-ціни bid Skinbux
// беремо не з загального прайс-листа, а з інвентарю — там ціна саме цього
// предмета і свіжіша. Інакше показана клієнту ціна розходилась із тією, з якою
// Skinbux звіряє продаж: поки прайс-лист відставав, ми пропонували більше, ніж
// вони платять, і продаж падав (або проходив у мінус).
// ---- WELCOME: бонус за перший продаж (config.welcomeBonus) ----
// Вмикається сам, вводити нічого не треба. "Ще не продавав" — немає жодної
// угоди, крім скасованих: незавершена теж рахується, інакше поки людина не
// прийняла обмін, можна було б відкрити другий продаж із тим самим бонусом.
const WELCOME_CODE = "welcome";
const welcomeInFlight = new Set();

function welcomePercentFor(steamId) {
  const percent = Number(config.welcomeBonus?.percent);
  if (!config.welcomeBonus?.enabled || !steamId || !(percent > 0)) return 0;
  const id = String(steamId);
  if (skinbuxSales.OWN_STEAM_IDS.has(id)) return 0;
  const sold = skinbuxSales
    .loadAll()
    // Здача на trade-баланс (розділ Trade) не продаж: WELCOME там не діє,
    // тож і не згоряє — лишається на першу справжню продаж.
    .some((s) => String(s.steamId) === id && s.kind !== "trade" && !["cancelled", "reverted"].includes(s.status));
  return sold ? 0 : percent;
}

function welcomePromoFor(req) {
  const percent = welcomePercentFor(req.session?.customer?.steamId);
  return percent ? { code: WELCOME_CODE, bonusPercent: percent, welcome: true } : null;
}

// Коди не складаються, тож у кошику показуємо той, що реально діє.
function effectivePromo(req, promo) {
  const welcome = welcomePromoFor(req);
  return welcome && !promo.campaign && welcome.bonusPercent > promo.bonusPercent ? welcome : promo;
}

/**
 * Знижка для цього відвідувача з урахуванням промокоду: бонус клієнта ми
 * платимо зі своєї маржі, тобто просто зменшуємо власну знижку. Одна функція
 * на показ цін і на сам продаж — інакше в кошику було б одне число, а при
 * продажу інше.
 */
function discountFor(req, { tradeMode = false, payoutMethod = null } = {}) {
  const settings = pricingSettings.get();
  const base = tradeMode ? settings.tradeDiscount : settings.sellDiscount;
  let promo = promoCodes.find(req.session?.promo);
  // Акція з умовами (promoCodes CAMPAIGNS): не та виплата, обмін чи вже
  // використана — код наче й не введений, але кошик каже чому.
  const promoBlocked = campaignBlock(promo, req, { tradeMode, payoutMethod });
  if (promoBlocked) promo = null;
  // Розділ Trade — без жодних кодів і бонусів: промокоди лише на продаж
  // (рішення власника). Інакше партнерський код у 6% з'їдав би всю нашу
  // знижку на обміні.
  if (tradeMode) {
    return { discount: base, promo: null, promoBlocked, baseDiscount: base, plainDiscount: base, reviewUsed: false, welcomeBonus: 0 };
  }
  // Партнерський код і реферальний бонус не складаються: діє більший.
  // Бонус за відгук (reviews.js) — разовий, лише на продаж, не на обмін. З
  // кодами не складається: разом вони з'їдали майже всю нашу знижку (код 4% +
  // відгук 1.5% лишали 0.5%). Діє більший; якщо більший код — бонус за відгук
  // не витрачається і чекає продажу, де він більший.
  const steamId = req.session?.customer?.steamId;
  const reviewBonus = !tradeMode && steamId ? reviews.availableBonus(steamId)?.percent || 0 : 0;
  // WELCOME — теж код: лише на продаж і теж не складається, діє більший.
  const referralBonus = referralBonusFor(req);
  const welcomeBonus = tradeMode ? 0 : welcomePercentFor(steamId);
  const plainBonus = Math.max(referralBonus, welcomeBonus);
  const codeBonus = Math.max(promo?.bonusPercent || 0, plainBonus);
  const welcomeUsed = welcomeBonus > 0 && welcomeBonus > (promo?.bonusPercent || 0) && welcomeBonus > referralBonus;
  // Знижка тут — частка (0.05 = 5%), а бонус коду задається у відсотках.
  // Без ділення на 100 код з'їдав би всю знижку одразу: клієнт отримував би
  // повну ціну Skinbux, а ми — нуль.
  const discountWith = (bonus) => Math.max(0, base - bonus / 100);
  // Бонус за відгук витрачається, лише якщо справді підняв ціну.
  const reviewUsed = reviewBonus > codeBonus && discountWith(codeBonus) > 0;
  const review = reviewBonus ? { percent: reviewBonus, applied: reviewUsed, codeBonus } : null;
  // Скільки було б без акції — кошик показує "було → стало".
  const baseDiscount = promo?.campaign
    ? discountWith(Math.max(plainBonus, reviewBonus))
    : discountWith(Math.max(codeBonus, reviewBonus));
  const bonusPercent = Math.max(codeBonus, reviewBonus);
  // plainDiscount — зовсім без кодів і бонусів: від неї картка рахує "+$X".
  if (!bonusPercent) return { discount: base, promo: null, promoBlocked, baseDiscount: base, plainDiscount: base, reviewUsed: false, welcomeBonus: 0 };
  return { discount: discountWith(bonusPercent), promo, promoBlocked, baseDiscount, plainDiscount: base, reviewUsed, review, welcomeBonus: welcomeUsed && !reviewUsed ? welcomeBonus : 0 };
}

/**
 * Чому акція не діє для цього продажу (null — діє або це не акція).
 *   TRADE          — розділ Trade: там виплати грошима немає;
 *   PAYOUT_METHOD  — акція лише для виплати іншим способом (карта в гривні);
 *   USED           — клієнт уже продавав за цією акцією.
 */
function campaignBlock(promo, req, { tradeMode, payoutMethod }) {
  if (!promo?.campaign) return null;
  if (tradeMode) return "TRADE";
  if (promo.payoutMethod && payoutMethod !== promo.payoutMethod) return "PAYOUT_METHOD";
  const steamId = req.session?.customer?.steamId;
  if (promo.oncePerClient && steamId && promoUsedBy(steamId, promo.code)) return "USED";
  return null;
}

/**
 * Чи вже був продаж цього клієнта за кодом. Скасовані й відкати не рахуються:
 * людина не прийняла обмін — акцію не отримала, може спробувати ще раз.
 * Незавершені рахуються: інакше за час очікування обміну можна було б
 * відкрити другий продаж із тим самим бонусом.
 */
function promoUsedBy(steamId, code) {
  const key = promoCodes.normalize(code);
  return skinbuxSales
    .loadAll()
    .some(
      (s) =>
        String(s.steamId) === String(steamId) &&
        promoCodes.normalize(s.promoCode) === key &&
        !["cancelled", "reverted"].includes(s.status)
    );
}

/** Акція для кошика: що дає і чи вже використана цією людиною. */
function campaignInfo(promo, req) {
  if (!promo?.campaign) return null;
  const steamId = req.session?.customer?.steamId;
  return {
    code: promo.code,
    bonusPercent: promo.bonusPercent,
    payoutMethod: promo.payoutMethod || null,
    oncePerClient: !!promo.oncePerClient,
    endsAt: promo.endsAt || null,
    used: !!(promo.oncePerClient && steamId && promoUsedBy(steamId, promo.code)),
  };
}

function quoteForItem(it, opts) {
  const priceKey = priceKeyFor(it);
  const row = cache.rows.find((r) => r.marketHashName === priceKey);
  const liveRow =
    row && it.skinbuxPriceCents != null
      ? { ...row, prices: { ...row.prices, skinbux: { ...row.prices?.skinbux, bid: it.skinbuxPriceCents / 100 } } }
      : row;
  return { row, quote: sellQuoteFor(priceKey, liveRow, opts) };
}

// Ліміт Skinbux на кількість однакових предметів (код OVERSTOCK): ключ, за
// яким його рахуємо, — назва разом із фазою.
const acceptKeyOf = (it) => `${it.marketHashName}|${it.phase || ""}`;

/** Яких предметів у списку більше, ніж Skinbux зараз прийме: [{ name, phase, offered, accepted }]. */
function overstockedItems(picked) {
  const groups = new Map();
  for (const it of picked) {
    const g = groups.get(acceptKeyOf(it)) || { name: it.marketHashName, phase: it.phase || null, offered: 0, accepted: it.acceptLeft ?? null };
    g.offered++;
    groups.set(acceptKeyOf(it), g);
  }
  return [...groups.values()].filter((g) => g.accepted != null && g.offered > g.accepted);
}

/** Те саме з відповіді Skinbux на requestSell: details.items[] = { name, phase, offeredCount, acceptedCount }. */
function overstockFromError(err) {
  if (err.message !== "OVERSTOCK" || !Array.isArray(err.details?.items)) return null;
  return err.details.items
    .filter((d) => d?.name && Number.isFinite(d.acceptedCount))
    .map((d) => ({ name: d.name, phase: d.phase || null, offered: d.offeredCount ?? null, accepted: Math.max(0, d.acceptedCount) }));
}

// Инвентарь клиента: основной источник — Skinbux, запасной — публичный
// инвентарь Steam. Steam отдаёт не все предметы (проверено: 61 из заявленных
// им же 71, причём среди пропавших были ножи, которые Skinbux спокойно
// принимает), поэтому спрашиваем в первую очередь тех, кто эти предметы и
// будет забирать. Если их API недоступен — не оставляем клиента без списка.
async function loadClientInventory(steamId, { force = false } = {}) {
  try {
    const items = await skinbuxInventory.fetchUserInventory(process.env.SKINBUX_API_KEY, steamId, { force });
    return { items, source: "skinbux" };
  } catch (err) {
    console.warn(`[account-inventory] Skinbux не отдал инвентарь (${err.message}) — беру из Steam`);
    // sellAccept тут неизвестен: Steam про приём предметов ничего не знает,
    // поэтому не помечаем ничего недоступным, чтобы не врать клиенту.
    const items = await fetchInventory(steamId, { force });
    return { items: items.map((it) => ({ ...it, sellAccept: true, skinbuxPriceCents: null, float: null, phase: null })), source: "steam" };
  }
}

// Инвентарь клиента через Steam (публичный, требует включённой приватности
// "Открыто для всех" в настройках Steam) — по каждому предмету считаем ту же
// цену выкупа, что и на "Продати" (см. sellQuote.js), только без ручного
// поиска: список сразу берётся из реального инвентаря.
app.get("/api/account/inventory", async (req, res) => {
  if (!req.session.customer) {
    return res.status(401).json({ ok: false, error: "NOT_LOGGED_IN" });
  }
  // Первый снапшот цен после рестарта грузится не мгновенно (cs.money часто
  // отвечает 403 и уходит в headless-браузер), а без него computeSellQuote
  // вернёт ok:false вообще по каждому предмету — клиент видел бы инвентарь
  // со сплошным "ціна невідома" и чинил это только руками через F5.
  if (!cache.rows.length) {
    return res.json({ ok: false, error: "PRICES_NOT_READY" });
  }
  const tradeMode = req.query.mode === "trade";
  // Спосіб виплати з кошика: від нього залежить акція (лише на картку).
  const payoutMethod = PAYOUT_METHODS.has(String(req.query.payout)) ? String(req.query.payout) : null;
  const disc = discountFor(req, { tradeMode, payoutMethod });
  // Ціна без акції — щоб кошик показав "було → стало". Лише коли різниця є.
  const showBase = disc.promo?.campaign && disc.baseDiscount !== disc.discount;
  // Інший акаунт клієнта (?account=<steamId>) — лише з дозволу власника.
  const account = customers.sellAccountOf(freshCustomer(req), req.query.account);
  if (!account) return res.status(403).json({ ok: false, error: "ACCOUNT_NOT_ALLOWED" });
  try {
    const { items: rawItems } = await loadClientInventory(account.steamId, {
      force: req.query.refresh === "1",
    });
    // Предметы, которые в принципе никогда не торгуются (медали, монеты,
    // граффити), выкидываем — продать их нельзя в любом случае. А вот вещи во
    // временном трейд-бане показываем: раньше они пропадали молча, и клиент
    // решал, что сайт вообще не видит его инвентар.
    // Ліміт показуємо лише там, де в клієнта однакових предметів більше,
    // ніж Skinbux зараз візьме, — решті він не заважає.
    const overstocked = new Set(
      overstockedItems(rawItems.filter((it) => it.tradable && it.sellAccept !== false)).map((g) => acceptKeyOf({ marketHashName: g.name, phase: g.phase }))
    );
    const items = rawItems
      .filter((it) => it.tradable || it.tradableAfter)
      .map((it) => {
        // У розділі Trade предмет клієнта беремо за 97% ціни Skinbux, а не
        // за 95%, як при звичайному викупі: там ми заробляємо ще й на своєму
        // боці обміну.
        const { quote } = quoteForItem(it, { discount: disc.discount, cap: !disc.promo?.campaign });
        const base = showBase ? quoteForItem(it, { discount: disc.baseDiscount }).quote : null;
        // Ціна без жодного коду/бонусу — картка показує, скільки людина
        // отримує зверху за промокод (WELCOME, відгук, акцію) на кожному скіні.
        const plain = disc.discount !== disc.plainDiscount ? quoteForItem(it, { discount: disc.plainDiscount }).quote : null;
        const { baseName, wear } = parseItemName(it.marketHashName);
        return {
          assetId: it.assetId,
          marketHashName: it.marketHashName,
          name: baseName,
          wear,
          icon: it.icon,
          tradable: it.tradable,
          tradableAfter: it.tradableAfter,
          // sellAccept: false — Skinbux этот предмет не принимает вообще.
          // Показываем его, но помечаем: раньше клиент узнавал об этом только
          // при попытке продать.
          sellAccept: it.sellAccept !== false,
          // Скільки таких предметів зараз можна продати разом (null — усі).
          acceptLeft: overstocked.has(acceptKeyOf(it)) ? it.acceptLeft : null,
          phase: it.phase ?? null,
          float: it.float ?? null,
          price: quote.ok ? quote.price : null,
          basePrice: base?.ok && quote.ok && base.price < quote.price ? base.price : null,
          plainPrice: plain?.ok && quote.ok && quote.price - plain.price >= 0.01 ? plain.price : null,
          // Официальные русские/украинские названия — чтобы фильтр в браузере
          // находил предмет по "Красная линия" и т.п.
          searchAlt: localizedAlt(it.marketHashName),
        };
      })
      // Дороже — выше; без цены — в самый низ.
      .sort((a, b) => (b.price ?? -1) - (a.price ?? -1));
    res.json({
      ok: true,
      items,
      campaign: campaignInfo(promoCodes.find(req.session?.promo), req),
      campaignApplied: !!disc.promo?.campaign,
      campaignBlocked: disc.promoBlocked,
      // Бонус за відгук: чи він у цих цінах, чи його перебив більший код.
      review: disc.review || null,
    });
  } catch (err) {
    if (err.message === "STEAM_RATE_LIMITED") {
      // Без этой строки отказ по лимиту нигде не виден: в логах тишина, а
      // клиент показывает "Steam обмежує запити" — искать причину не по чему.
      console.warn(`[account-inventory] Steam ограничил запросы (429), кэша для ${req.session.customer.steamId} ещё нет`);
      return res.json({ ok: false, error: "STEAM_RATE_LIMITED" });
    }
    if (err.message === "PRIVATE_INVENTORY") {
      return res.json({ ok: false, error: "PRIVATE_INVENTORY" });
    }
    console.error("[account-inventory] Ошибка:", err.message);
    res.status(500).json({ ok: false, error: "Не удалось загрузить инвентарь" });
  }
});

// Клиент один раз сохраняет свою ссылку на Steam-обмен — без неё Skinbux
// некуда отправлять автоматический трейд при продаже.
app.post("/api/account/trade-url", (req, res) => {
  if (!req.session.customer) return res.status(401).json({ ok: false, error: "NOT_LOGGED_IN" });
  try {
    const customer = customers.setTradeUrl(req.session.customer.steamId, (req.body || {}).tradeUrl);
    req.session.customer = customer;
    res.json({ ok: true, customer });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// Інші акаунти клієнта для продажу (лише з дозволу власника, див.
// customers.sellAccountOf). Ім'я й аватар беремо зі Steam, щоб у кабінеті
// було видно, який це акаунт.
app.post("/api/account/sell-accounts", async (req, res) => {
  const customer = freshCustomer(req);
  if (!customer) return res.status(401).json({ ok: false, error: "NOT_LOGGED_IN" });
  if (!customer.foreignTrade) return res.status(403).json({ ok: false, error: "NOT_ALLOWED" });
  const tradeUrl = String(req.body?.tradeUrl || "").trim();
  const accountId = customers.steamIdFromTradeUrl(tradeUrl);
  if (!accountId) return res.status(400).json({ ok: false, error: "BAD_TRADE_URL" });
  let profile = {};
  try {
    profile = await recipientProfile(accountId);
  } catch (err) {
    console.warn("[sell-accounts] профиль Steam не прочитался:", err.message);
  }
  try {
    const updated = customers.addSellAccount(customer.steamId, tradeUrl, profile);
    req.session.customer = updated;
    res.json({ ok: true, customer: updated });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// ?steamId= — а не /:steamId: публічні шляхи (PUBLIC_PATHS) звіряються точно.
app.delete("/api/account/sell-accounts", (req, res) => {
  const customer = freshCustomer(req);
  if (!customer) return res.status(401).json({ ok: false, error: "NOT_LOGGED_IN" });
  try {
    const updated = customers.removeSellAccount(customer.steamId, req.query.steamId);
    req.session.customer = updated;
    res.json({ ok: true, customer: updated });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// Панель власника: кому дозволено продавати з інших акаунтів.
app.get("/api/foreign-trade", requireSiteOwner, (req, res) => {
  const list = customers
    .list()
    .filter((c) => c.foreignTrade || (c.sellAccounts || []).length)
    .map((c) => ({
      steamId: c.steamId,
      name: c.displayName || null,
      allowed: !!c.foreignTrade,
      since: c.foreignTradeAt || null,
      accounts: (c.sellAccounts || []).map((a) => ({ steamId: a.steamId, name: a.name || null })),
    }));
  res.json({ ok: true, customers: list });
});

app.post("/api/foreign-trade", requireSiteOwner, (req, res) => {
  const steamId = String(req.body?.steamId || "").trim();
  if (!/^7656\d{13}$/.test(steamId)) return res.status(400).json({ ok: false, error: "Нужен Steam ID64 (17 цифр, начинается на 7656)" });
  try {
    const c = customers.setForeignTrade(steamId, !!req.body?.allowed);
    res.json({ ok: true, steamId: c.steamId, allowed: !!c.foreignTrade });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// Продажа клієнтом кількох предметів одразу через Skinbux — предмет(и)
// реально йдуть у Steam-бота Skinbux, гроші по завершенню приходять на
// баланс Skinbux власника сайту (див. skinbuxTransactions.js). Ціну НЕ
// довіряємо клієнту — перераховуємо сервером по кожному assetId заново, щоб
// підмінений price з фронта не міг пройти.
// Автопродаж предметів клієнта на Skinbux. Один код на два випадки, щоб
// перевірки цін не розʼїхались:
//   tradeMode = false — кабінет, "Продати скіни": платимо Skinbux − 5%,
//                       гроші лягають у холд і потім виводяться;
//   tradeMode = true  — розділ Trade, сторона клієнта: беремо за Skinbux − 3%,
//                       гроші лягають у trade-баланс (skinbuxSales kind).
// Куди людина хоче отримати гроші. Список закритий: усе, що прийшло з
// браузера і не збіглося, зберігаємо як null, а не записуємо в журнал чуже.
const PAYOUT_METHODS = new Set(["card", "crypto"]);

async function sellCustomerItems(req, res, { tradeMode }) {
  if (!req.session.customer) return res.status(401).json({ ok: false, error: "NOT_LOGGED_IN" });
  const customer = freshCustomer(req);
  // З якого акаунта забираємо предмети: свій або інший акаунт клієнта, якому
  // власник це дозволив (customers.sellAccountOf). Гроші — завжди клієнту.
  const account = customers.sellAccountOf(customer, req.body?.accountSteamId);
  if (!account) return res.status(403).json({ ok: false, error: "ACCOUNT_NOT_ALLOWED" });
  if (!account.tradeUrl) return res.status(400).json({ ok: false, error: "NO_TRADE_URL" });

  // Код із посилання міг лишитись у сесії з часів до входу — закріплюємо до
  // розрахунку цін, щоб бонус друга вже був у ціні.
  if (req.session.referral) rememberReferral(req, req.session.referral.code, req.session.referral.via);

  const assetIds = Array.isArray((req.body || {}).assetIds) ? req.body.assetIds : [];
  const expectedPrices = (req.body || {}).expectedPrices || {};
  if (!assetIds.length) return res.status(400).json({ ok: false, error: "Порожній список предметів" });

  // Реквізити виплати. В обміні грошей немає — клієнт отримує наші скіни,
  // тому там їх не питаємо і не вимагаємо.
  const method = PAYOUT_METHODS.has(String(req.body?.payoutMethod)) ? String(req.body.payoutMethod) : null;
  let details = null;
  if (!tradeMode) {
    if (!method) return res.status(400).json({ ok: false, error: "Обери спосіб виплати" });
    try {
      details = payoutDetails.parse(method, req.body?.payoutDetails);
    } catch (err) {
      return res.status(400).json({ ok: false, error: err.message });
    }
  }

  // Один розрахунок знижки на весь продаж: від способу виплати залежить акція.
  const disc = discountFor(req, { tradeMode, payoutMethod: method });
  // WELCOME витрачається, коли угода записана, а запит до Skinbux іде кілька
  // секунд: другий продаж у цей час теж отримав би бонус.
  const welcomeLock = disc.welcomeBonus ? String(customer.steamId) : null;
  if (welcomeLock) {
    if (welcomeInFlight.has(welcomeLock)) {
      return res.status(409).json({ ok: false, error: "Попередній продаж ще обробляється — зачекай кілька секунд" });
    }
    welcomeInFlight.add(welcomeLock);
  }
  try {
    // Для продажу — завжди свіжий інвентар, повз хвилинний кеш: у ньому
    // ціна Skinbux, а вона встигає змінитись, і тоді INVALID_PRICE.
    const { items: rawItems } = await loadClientInventory(account.steamId, { force: true });
    // Більше, ніж Skinbux зараз прийме, — одразу кажемо скільки можна, а не
    // чекаємо його відмови на весь продаж.
    const pickedIds = new Set(assetIds);
    const over = overstockedItems(rawItems.filter((r) => pickedIds.has(r.assetId) && r.tradable && r.sellAccept !== false));
    if (over.length) {
      console.warn(`[${tradeMode ? "trade-sell" : "account-sell"}] Перевищено ліміт Skinbux:`, over.map((g) => `${g.name} ${g.offered} > ${g.accepted}`).join("; "));
      return res.status(400).json({ ok: false, error: "OVERSTOCK", items: over });
    }

    const items = [];
    for (const assetId of assetIds) {
      const it = rawItems.find((r) => r.assetId === assetId);
      if (!it) throw new Error(`Предмет ${assetId} більше не знайдено в інвентарі`);
      // Предмети в трейд-бані тепер видно в списку, тож у продаж вони теж
      // можуть прилетіти — відмовляємо зрозумілою причиною, а не "не знайдено".
      if (!it.tradable) {
        throw new Error(`"${it.marketHashName}" ще в трейд-бані, його не можна продати`);
      }
      if (it.sellAccept === false) {
        throw new Error(`Ми не приймаємо "${it.marketHashName}"`);
      }

      const { row, quote } = quoteForItem(it, { discount: disc.discount, cap: !disc.promo?.campaign });
      if (!quote.ok) throw new Error(`Немає ціни на "${it.marketHashName}"`);
      // Клієнт бачив у кошику певну ціну — дешевше за неї не продаємо, а
      // показуємо йому нову (PRICE_CHANGED). Інакше отримав би менше мовчки.
      const expected = Number(expectedPrices[assetId]);
      if (Number.isFinite(expected) && quote.price < expected - 0.005) throw skinbuxTx.priceChangedError();

      // quote.price — це наша (уцінена на 5%, див. sellQuote.js) ціна викупу
      // у КЛІЄНТА, її ми йому і платимо. У сам запит до Skinbux вона НЕ йде:
      // Skinbux звіряє переданий price зі своєю власною поточною ціною і
      // відхиляє з INVALID_PRICE при розбіжності — тому туди йде їхня ціна.
      // Беремо її з інвентарю: там ціна саме цього предмета, з урахуванням
      // фази, а не усереднений bid із загального прайс-листа.
      // row может отсутствовать: с ручной ценой quote.ok уже true, даже если
      // предмета нет в снапшоте цен — тогда полагаемся только на инвентарь.
      const skinbuxBid = row?.prices?.skinbux?.bid;
      const skinbuxCents = it.skinbuxPriceCents ?? (skinbuxBid != null ? Math.round(skinbuxBid * 100) : null);
      if (skinbuxCents == null) throw new Error(`Немає ціни на "${it.marketHashName}" — напиши в Telegram, порахуємо вручну`);
      // Клієнту ніколи не платимо більше, ніж платить нам Skinbux: якщо їхня
      // ціна вже впала нижче показаної клієнту, продаж не проводимо.
      if (Math.round(quote.price * 100) > skinbuxCents) throw skinbuxTx.priceChangedError();

      // Skinbux хоче повний market_hash_name (з якістю в дужках), не "голу"
      // назву без wear. phase тепер приходить з їхнього ж інвентарю — раніше
      // ми слали null, бо зі Steam фазу Doppler не дістати.
      items.push({
        assetId: it.assetId,
        name: it.marketHashName,
        price: quote.price,
        skinbuxCents,
        phase: it.phase ?? null,
        // Float — щоб у "Моїх угодах" і в стрічці на головній було видно,
        // який саме екземпляр продали (шкала зносу, як на Youpin).
        float: it.float ?? null,
      });
    }

    // Мінімальна сума одного продажу (config.sales.minTotalUsd): дрібні угоди
    // коштують нам стільки ж клопоту, скільки великі. Перевіряємо тут, а не
    // лише в браузері — кошик можна обійти.
    const minSale = Number(config.sales?.minTotalUsd ?? 10);
    const saleTotal = items.reduce((sum, it) => sum + Number(it.price), 0);
    if (saleTotal + 0.001 < minSale) {
      return res.status(400).json({ ok: false, error: "MIN_SALE", min: minSale, total: Math.round(saleTotal * 100) / 100 });
    }

    // Skinbux хоче price цілим числом центів рядком (приклад в докладі: "7",
    // "109"), а не доларами з крапкою — інакше повертає INVALID_PRICE.
    const skinbuxItems = items.map((it) => ({
      assetId: it.assetId,
      name: it.name,
      phase: it.phase,
      price: String(it.skinbuxCents),
    }));
    const { result, items: soldItems } = await skinbuxTx.requestSellRepricing(
      process.env.SKINBUX_API_KEY,
      { items: skinbuxItems, steamId: account.steamId, tradeUrl: account.tradeUrl },
      { minCentsByAsset: Object.fromEntries(items.map((it) => [it.assetId, Math.round(it.price * 100)])) }
    );
    // Якщо Skinbux переназвав ціну — у журнал пишемо ту, за якою реально
    // продали, інакше профіт у /mytrades був би неправильний.
    for (const it of items) {
      const sold = soldItems.find((s) => s.assetId === it.assetId);
      if (sold) it.skinbuxCents = Number(sold.price);
    }

    const totalPrice = items.reduce((sum, it) => sum + Number(it.price), 0);
    // Реферальні гроші продавця — до цієї виплати, якщо він так обрав у
    // кошику. В обміні виплати грошима немає, тож там не пропонуємо.
    const referralTopUp =
      !tradeMode && req.body?.useReferralBalance ? referrals.spendOnSale(customer.steamId, result.id) : 0;
    // Бонус за відгук уже сидить у ціні — тепер він використаний.
    const reviewBonusPercent = !tradeMode && disc.reviewUsed ? reviews.useBonus(customer.steamId, result.id) : 0;
    const recordedSale = skinbuxSales.record({
      id: result.id,
      steamId: customer.steamId,
      customerName: customer.displayName,
      // Продано з іншого акаунта клієнта (з дозволу власника): звідти пішов
      // обмін. null — зі свого.
      sellAccountSteamId: account.own ? null : account.steamId,
      items,
      totalPrice,
      offerId: result.offerId,
      expiresAt: result.expires_at,
      // steamId у відповіді — це бот Skinbux, а не клієнт (у запиті ми
      // передаємо клієнтський, у прикладах документації вони різні).
      botSteamId: result.steamId,
      botProfile: result.profileDetails,
      kind: tradeMode ? "trade" : "sell",
      // Спосіб виплати — те, що людина обрала в кошику. Виплачуємо руками,
      // тож це просто підказка власнику, куди слати гроші.
      payoutMethod: method,
      payoutDetails: details,
      // Хто привів цього клієнта — за цим рахується звіт по партнерах. Акцію,
      // що не спрацювала (крипта, обмін), не пишемо: інакше вона вважалась би
      // використаною.
      promoCode: disc.promoBlocked ? null : promoCodes.find(req.session?.promo)?.code || null,
      // Курс, за яким клієнт бачив суму в гривні, — за ним і платимо.
      uahRate: method === "card" ? pricingSettings.get().uahRateSell : null,
      // Хто запросив цього клієнта і під яким відсотком — для нарахування.
      ...(referrals.accrualForSale(customer.steamId) || {}),
      referralTopUp,
      reviewBonusPercent,
      welcomeBonusPercent: disc.welcomeBonus,
    });
    // Владельцу в gaben.market_info: кто, что и за сколько продал.
    // Свої акаунти й TARHUN (OWN_STEAM_IDS) — не клієнти, про них не пишемо.
    if (!skinbuxSales.OWN_STEAM_IDS.has(String(customer.steamId))) {
      gabenInfo
        .notifySaleCreated(recordedSale, { uahRateSell: pricingSettings.get().uahRateSell })
        .catch((err) => console.error(`[sales] Сповіщення про продаж ${result.id}:`, err.message));
    }

    res.json({ ok: true, totalPrice, referralTopUp, ...result });
  } catch (err) {
    console.error(`[${tradeMode ? "trade-sell" : "account-sell"}] Ошибка:`, err.message);
    // Ліміт змінився між нашою перевіркою і продажем — Skinbux сам називає,
    // скільки візьме.
    const over = overstockFromError(err);
    res.status(400).json({ ok: false, error: err.message, ...(over?.length ? { items: over } : {}) });
  } finally {
    if (welcomeLock) welcomeInFlight.delete(welcomeLock);
  }
}

// ---- Промокод у кошику ----
// Той самий код, що й у посиланні: хто прийшов за посиланням, уже має його в
// сесії, а хто почув на стрімі — вводить руками. Відповідь каже, який бонус
// застосовано, щоб кошик одразу перечитав ціни.
app.get("/api/account/promo", (req, res) => {
  // Бонус за відгук і запрошення лишити відгук — окремо від коду: кошик
  // показує їх своїм рядком.
  const steamId = req.session?.customer?.steamId;
  const reviewBonus = steamId ? reviews.availableBonus(steamId)?.percent || null : null;
  const reviewInvite = steamId && !reviewBonus ? reviews.reviewInvite(steamId) : null;
  const extra = { reviewBonus, reviewInvite, reviewBonusPercent: reviews.REVIEW_BONUS_PERCENT };

  const promo = promoCodes.find(req.session?.promo);
  if (promo) {
    return res.json({
      ok: true,
      promo: effectivePromo(req, { code: promo.code, bonusPercent: promo.bonusPercent, campaign: campaignInfo(promo, req) }),
      ...extra,
    });
  }
  // Реферальний бонус показуємо в тому ж полі: для клієнта це теж "код".
  // Хто закріпився ще в минулих візитах, коду в сесії вже не має — беремо
  // той, яким закріпився.
  const bonus = referralBonusFor(req);
  const code = req.session?.referral?.code || (steamId && referrals.referredCodeOf(steamId)) || null;
  if (bonus && code) return res.json({ ok: true, promo: effectivePromo(req, { code, bonusPercent: bonus, referral: true }), ...extra });
  const welcome = welcomePromoFor(req);
  if (welcome) return res.json({ ok: true, promo: welcome, ...extra });
  // Код з посилання не підійшов — кажемо чому, один раз.
  const rejected = req.session?.referralRejected || null;
  if (rejected) delete req.session.referralRejected;
  res.json({ ok: true, promo: null, rejected, ...extra });
});

app.post("/api/account/promo", (req, res) => {
  const raw = String(req.body?.code || "").trim();
  if (!raw) {
    delete req.session.promo;
    return res.json({ ok: true, promo: welcomePromoFor(req) });
  }
  if (promoCodes.normalize(raw) === WELCOME_CODE) {
    const welcome = welcomePromoFor(req);
    return welcome ? res.json({ ok: true, promo: welcome }) : res.status(400).json({ ok: false, error: "WELCOME_USED" });
  }
  const promo = promoCodes.find(raw);
  if (!promo) {
    // Не партнерський — може, це код іншого клієнта.
    if (!referrals.ownerOfCode(raw)) return res.status(400).json({ ok: false, error: "PROMO_NOT_FOUND" });
    if (!rememberReferral(req, raw, "code")) {
      const reason = req.session.referralRejected?.reason || "REFERRAL_NOT_NEW";
      delete req.session.referralRejected;
      return res.status(400).json({ ok: false, error: reason });
    }
    return res.json({
      ok: true,
      promo: effectivePromo(req, { code: raw.toLowerCase(), bonusPercent: referrals.friendBonusOf(referrals.ownerOfCode(raw)), referral: true }),
    });
  }

  req.session.promo = promo.code;
  res.json({ ok: true, promo: effectivePromo(req, { code: promo.code, bonusPercent: promo.bonusPercent, campaign: campaignInfo(promo, req) }) });
});

// ---- Реферальна програма: кабінет клієнта ----
const customerNameOf = (steamId) => customers.findBySteamId(String(steamId))?.displayName || String(steamId);

app.get("/api/account/referral", (req, res) => {
  const customer = req.session.customer;
  if (!customer) return res.status(401).json({ ok: false, error: "NOT_LOGGED_IN" });
  res.json({
    ok: true,
    ...referrals.summary(customer.steamId, { displayName: customer.displayName, customerName: customerNameOf }),
  });
});

app.post("/api/account/referral/code", (req, res) => {
  const customer = req.session.customer;
  if (!customer) return res.status(401).json({ ok: false, error: "NOT_LOGGED_IN" });
  try {
    res.json({ ok: true, code: referrals.setCode(customer.steamId, req.body?.code) });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post("/api/account/referral/withdraw", (req, res) => {
  const customer = req.session.customer;
  if (!customer) return res.status(401).json({ ok: false, error: "NOT_LOGGED_IN" });
  let details;
  let payout;
  try {
    details = payoutDetails.parse("crypto", req.body);
    payout = referrals.requestWithdraw(customer.steamId, details);
  } catch (err) {
    return res.status(400).json({ ok: false, error: err.message });
  }
  // Переказ робить власник руками — одразу кажемо йому в Telegram.
  sendOwnerMessage(
    [
      "🎁 Заявка на реферальную выплату",
      `Клиент: ${customer.displayName || "—"} (${customer.steamId})`,
      `Сумма: $${payout.amount.toFixed(2)}`,
      `Куда: ${payoutDetails.describe(details)}`,
      "",
      "После перевода отметь в My Trades → Referral payouts.",
    ].join("\n"),
    payoutBotCredentials()
  ).catch((err) => console.error("[referral] Не удалось сообщить о заявке:", err.message));
  res.json({ ok: true, payout: { id: payout.id, amount: payout.amount, status: payout.status } });
});

// ---- Реферальна програма: панель власника ----
app.get("/api/referrals", requireSiteOwner, (req, res) => {
  res.json({ ok: true, ...referrals.ownerReport(customerNameOf) });
});

app.post("/api/referrals/payouts/:id", requireSiteOwner, (req, res) => {
  try {
    res.json({ ok: true, payout: referrals.setPayoutStatus(req.params.id, req.body?.status) });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// ---- Партнери й промокоди (панель власника) ----
app.get("/api/promo-codes", requireSiteOwner, (req, res) => {
  res.json({ ok: true, codes: promoCodes.report(skinbuxSales.loadAll()), partners: referrals.partnersReport(customerNameOf) });
});

app.post("/api/promo-codes", requireSiteOwner, (req, res) => {
  try {
    res.json({ ok: true, code: promoCodes.upsert(req.body || {}) });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.delete("/api/promo-codes/:code", requireSiteOwner, (req, res) => {
  try {
    promoCodes.remove(req.params.code);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post("/api/account/sell", (req, res) => sellCustomerItems(req, res, { tradeMode: false }));
app.post("/api/account/trade-sell", (req, res) => sellCustomerItems(req, res, { tradeMode: true }));

// Список угод клієнта для розділу "Мої угоди" в кабінеті — статус обміну і
// коли розблокуються гроші (unlockAt/unlocked рахує skinbuxSales.listByUser).
// Поки SKINBUX_WEBHOOK_SECRET не налаштований, вебхук (нижче) відхиляє всі
// вхідні запити — статус угоди сам ніколи не оновиться. Тому питаємо його
// самі, коли угоди хтось відкриває: клієнт у "Моїх угодах" або власник у
// панелі. "hold" теж опитуємо: саме з нього угода переходить у "completed".
async function refreshOpenSaleStatuses(sales) {
  for (const sale of sales) {
    if (!["created", "pending", "hold"].includes(sale.status)) continue;
    try {
      const result = await skinbuxTx.getTransactionStatus(process.env.SKINBUX_API_KEY, sale.id);
      // steamTradeId — так поле зветься саме у відповіді /transaction/status
      // (у вебхуку те саме значення приходить як steamOfferId).
      if (result?.status && result.status !== sale.status) {
        await afterSaleStatus(skinbuxSales.updateStatus(sale.id, result.status, result.steamTradeId));
      }
    } catch (err) {
      console.error(`[sales] Не вдалося перевірити статус угоди ${sale.id}:`, err.message);
    }
  }
}

// Обмін прийнято (hold, або одразу completed) — продаж відбувся: кажемо
// власнику в gaben.market_info. Позначка notifiedAcceptedAt — щоб не двічі.
// Кличемо лише на зміні статусу, тож старі угоди після деплою не посиплються.
async function afterSaleStatus(sale) {
  if (!sale || !["hold", "completed"].includes(sale.status) || sale.notifiedAcceptedAt) return;
  if (skinbuxSales.OWN_STEAM_IDS.has(String(sale.steamId))) return;
  try {
    const res = await gabenInfo.notifySaleAccepted(sale, { uahRateSell: pricingSettings.get().uahRateSell });
    if (res.sent) skinbuxSales.setFlag(sale.id, "notifiedAcceptedAt");
    else console.warn(`[sales] Угода ${sale.id} прийнята, але сповіщення не надіслано: ${res.reason}`);
  } catch (err) {
    console.error(`[sales] Сповіщення про прийняту угоду ${sale.id}:`, err.message);
  }
}

// Коли гроші за угоду вийшли з холду Skinbux, їх можна переказувати клієнту —
// і про це треба сказати власнику, а не чекати, поки він сам відкриє панель.
// Повідомлення несе все, що потрібно для переказу: суму, банк, картку, ім'я.
// Позначка notifiedPayableAt не дає надіслати те саме двічі.
// Куди слати "можна платити". За замовчуванням — той самий бот, що надсилає
// скани CSFloat (TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID). Якщо для виплат
// зручніший окремий бот або окремий чат, задається парою
// TELEGRAM_PAYOUT_BOT_TOKEN/TELEGRAM_PAYOUT_CHAT_ID — міняти код не треба.
// Тепер це бот gaben.market_info (TELEGRAM_INFO_BOT_TOKEN), а без нього —
// як раніше (gabenInfoBot.infoBotCredentials).
function payoutBotCredentials() {
  return gabenInfo.infoBotCredentials();
}

async function notifyPayableSales() {
  // TARHUN і наші акаунти — не клієнти: "можно платить" по них не шлемо.
  // Автовиплата в крипті (cryptoPayouts.js) у процесі — "можно платить" не
  // шлемо, інакше власник заплатить удруге. Не вдалась — статус failed, і
  // тоді повідомлення приходить як завжди.
  // "waiting" — автовиплата чекає грошей на Binance; рахується, лише поки
  // автовиплата увімкнена, інакше угода зависла б без "можно платить".
  const autoOn = cryptoPayouts.settings(config).enabled;
  const autoInFlight = (sale) =>
    ["requesting", "unknown", "pending", "processing"].includes(sale.autoPayout?.status) || (autoOn && sale.autoPayout?.status === "waiting");
  const pending = skinbuxSales
    .payableNow()
    .filter((sale) => !sale.notifiedPayableAt && !skinbuxSales.OWN_STEAM_IDS.has(String(sale.steamId)) && !autoInFlight(sale));
  if (!pending.length) return;

  for (const sale of pending) {
    // Скільки реально платити: борг за угоду, але не більше за "доступно"
    // клієнта — частину він міг уже вивести чи витратити на скіни на сайті.
    // Нічого не лишилось — і повідомляти нема про що.
    const owed = Math.min(skinbuxSales.amountOwed(sale), Math.max(0, customerBalanceOf(sale.steamId).available));
    if (owed <= 0.009) continue;
    // Курс — той, що клієнт бачив у кошику в момент продажу; старі записи без
    // нього — за сьогоднішнім курсом виплати.
    const uah = Math.round(owed * (sale.uahRate || pricingSettings.get().uahRateSell));
    const lines = [
      `💸 Можно платить — сделка #${sale.id}`,
      `Клиент: ${sale.customerName || "—"} (${sale.steamId})`,
      sale.payoutDetails?.method === "card"
        ? `Сумма: $${owed.toFixed(2)} ≈ ${uah.toLocaleString("uk-UA")} ₴`
        : `Сумма: $${owed.toFixed(2)}`,
      sale.referralTopUp ? `  (в т.ч. реферальные $${Number(sale.referralTopUp).toFixed(2)})` : null,
      `Куда: ${payoutDetails.describe(sale.payoutDetails) || "реквизиты не указаны — спроси в Telegram"}`,
      `Предметы: ${(sale.items || []).map((it) => it.name).join(", ")}`,
      "",
      "После перевода отметь выплату в My Trades → Client Sales.",
    ];

    try {
      const result = await sendOwnerMessage(lines.filter((l) => l !== null).join("\n"), payoutBotCredentials());
      if (!result.sent) {
        console.warn(`[payout] Угода ${sale.id} готова до виплати, але сповіщення не надіслано: ${result.reason}`);
        continue;
      }
      skinbuxSales.markNotifiedPayable(sale.id);
      // Реквізити в лог не пишемо — тільки те, за чим угоду можна знайти.
      console.log(`[payout] Угода ${sale.id} готова до виплати, власнику надіслано`);
    } catch (err) {
      console.error(`[payout] Не вдалося сповістити про угоду ${sale.id}:`, err.message);
    }
  }
}

// Сам по собі статус угоди не оновлюється: вебхук Skinbux вимкнений, а
// refreshOpenSaleStatuses смикається тільки коли хтось відкриває сторінку.
// Тому раз на чверть години перечитуємо незакриті угоди самі — щоб
// "гроші вийшли з холду" приходило в Telegram без участі людини.
const SALES_WATCH_MINUTES = 15;

let payoutRunning = false;
function scheduleSalesWatch() {
  const tick = async () => {
    try {
      await refreshOpenSaleStatuses(skinbuxSales.loadAll().filter((s) => !s.paidAt));
      // За 6 і за 2 години до виплати — нагадування в gaben.market_info.
      await gabenInfo.remindUpcomingPayouts({ uahRateSell: pricingSettings.get().uahRateSell });
      // Спершу автовиплата в крипті (cryptoPayouts.js), потім "можно платить"
      // для решти. Лише звідси і під замком: два одночасні проходи додали б
      // поправку балансу двічі.
      if (!payoutRunning) {
        payoutRunning = true;
        try {
          // Під замком покупок/виводу: інакше клієнт міг би в цю ж мить
          // витратити ті самі гроші.
          await skinbuxPurchases.exclusive(() =>
            cryptoPayouts.run(config, {
              getAvailable: (steamId) => customerBalanceOf(steamId).available,
              notify: (text) => sendOwnerMessage(text, payoutBotCredentials()),
            })
          );
        } catch (err) {
          console.error("[payout] Автовиплата:", err.message);
        } finally {
          payoutRunning = false;
        }
      }
      await notifyPayableSales();
    } catch (err) {
      console.error("[payout] Перевірка угод не вдалася:", err.message);
    }
  };
  setTimeout(tick, 60 * 1000).unref?.();
  setInterval(tick, SALES_WATCH_MINUTES * 60 * 1000).unref?.();
}

// Останні реквізити клієнта — щоб у кошику не вписувати картку заново.
app.get("/api/account/payout", (req, res) => {
  if (!req.session.customer) return res.status(401).json({ ok: false, error: "NOT_LOGGED_IN" });
  const last = skinbuxSales.lastPayout(req.session.customer.steamId);
  res.json({ ok: true, method: last?.method || null, details: last?.details || null });
});

app.get("/api/account/sales", async (req, res) => {
  if (!req.session.customer) return res.status(401).json({ ok: false, error: "NOT_LOGGED_IN" });
  const steamId = req.session.customer.steamId;

  await refreshOpenSaleStatuses(skinbuxSales.loadAll().filter((s) => s.steamId === steamId));
  await notifyPayableSales();

  const sales = skinbuxSales.listByUser(steamId);
  // Картинка біля кожного предмета: без неї "Мої угоди" були стовпчиком
  // однакових на вигляд назв. Картинки кешуються на диск (steamImages.js).
  // Doppler: фаза в угоді — окремим полем, а картинка у кожної фази своя.
  // Шукали по голому імені — і всі фази показувались однією картинкою.
  // Тепер ім'я з фазою (" - Phase 3"): і картинка правильна, і картка
  // пише фазу ("Doppler · Phase 3"), і різні фази не злипаються в "×2".
  await Promise.all(
    sales.flatMap((s) => (s.items || []).map(async (it) => {
      if (it.phase && !String(it.name).endsWith(` - ${it.phase}`)) it.name = `${it.name} - ${it.phase}`;
      it.image = (await getSteamImages(it.name))?.thumb || null;
    }))
  );
  // Свій відгук — у картці угоди: видно, що вже написав, і можна переписати.
  const mine = reviews.bySaleIds(sales.map((s) => s.id));
  const canEarnBonus = reviews.canEarnBonus(steamId);
  const inviteSaleId = reviews.reviewInvite(steamId)?.saleId;
  for (const s of sales) {
    const r = mine.get(String(s.id));
    if (r) s.review = { rating: r.rating, text: r.text, hidden: r.hidden };
    // Гроші розморожені, відгуків у людини ще не було — бонус дасть відгук на
    // будь-яку таку угоду, але запрошення одне, на найсвіжішій: бонус разовий.
    else if (s.status === "completed" && canEarnBonus) {
      s.reviewBonusOffer = reviews.REVIEW_BONUS_PERCENT;
      s.reviewBonusInvite = String(s.id) === inviteSaleId;
    }
  }
  res.json({ ok: true, sales, holdDays: skinbuxSales.HOLD_DAYS, reviewBonusPercent: reviews.REVIEW_BONUS_PERCENT });
});

// ---- Відгуки й жива стрічка (reviews.js) ----
app.post("/api/account/reviews", (req, res) => {
  const customer = req.session.customer;
  if (!customer) return res.status(401).json({ ok: false, error: "NOT_LOGGED_IN" });
  try {
    const review = reviews.upsert(customer.steamId, { ...req.body, displayName: customer.displayName });
    feedCache.clear(); // новий відгук має з'явитися в стрічці одразу
    res.json({ ok: true, review: { rating: review.rating, text: review.text } });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// Стрічку смикають усі відвідувачі головної раз на хвилину — тримаємо
// готову відповідь 30 секунд, щоб не перечитувати журнал на кожен запит.
const feedCache = new Map();
app.get("/api/public/feed", async (req, res) => {
  const limit = Math.min(30, Math.max(1, Number(req.query.limit) || 12));
  const offset = Math.max(0, Number(req.query.offset) || 0);
  const withReviews = req.query.reviews === "1";
  const key = `${limit}|${offset}|${withReviews}`;
  const hit = feedCache.get(key);
  if (hit && Date.now() - hit.at < 30000) return res.json(hit.body);
  try {
    const body = {
      ok: true,
      ...(await reviews.feed({
        limit,
        offset,
        withReviews,
        imageOf: async (name) => (await getSteamImages(name))?.full || null,
      })),
    };
    feedCache.set(key, { at: Date.now(), body });
    res.json(body);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get("/api/reviews", requireSiteOwner, (req, res) => {
  res.json({ ok: true, reviews: reviews.listAll() });
});

app.post("/api/reviews/:id/hidden", requireSiteOwner, (req, res) => {
  try {
    feedCache.clear();
    res.json({ ok: true, review: reviews.setHidden(req.params.id, req.body?.hidden) });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// Отметка "деньги клиенту выплачены" — только для владельца сайта.
// Без неё выплаченная сделка продолжала бы висеть в балансе клиента.
// Можна й поки гроші ще в холді у Skinbux: власник інколи платить клієнту
// раніше, і без цього сума так і світилась у клієнта, хоча її вже виплатили.
// Не прийняті й скасовані угоди платити нема за що.
app.post("/api/sales/:id/paid", requireSiteOwner, (req, res) => {
  const existing = skinbuxSales.loadAll().find((s) => String(s.id) === String(req.params.id));
  if (!existing) return res.status(404).json({ ok: false, error: "Угода не знайдена" });
  if (!["hold", "completed"].includes(existing.status)) {
    return res.status(400).json({ ok: false, error: `Угода ще не прийнята або скасована (статус: ${existing.status})` });
  }
  const sale = skinbuxSales.markPaid(req.params.id);
  console.log(`[sales] Угода ${sale.id} позначена як виплачена (статус Skinbux: ${sale.status})`);
  res.json({ ok: true, sale });
});

// Скасувати "виплачено" — якщо натиснув не на тій угоді.
app.post("/api/sales/:id/unpaid", requireSiteOwner, (req, res) => {
  const sale = skinbuxSales.unmarkPaid(req.params.id);
  if (!sale) return res.status(404).json({ ok: false, error: "Угода не знайдена" });
  console.log(`[sales] З угоди ${sale.id} знято позначку "виплачено"`);
  res.json({ ok: true, sale });
});

// Вебхук от Skinbux — статус транзакции (created/pending/completed/
// cancelled/hold/reverted). Подпись: sha256(JSON.stringify(body) + secret) в
// base64, в заголовке x-auth. Без правильного секрета в .env отклоняем всё —
// иначе кто угодно может подделать "completed" и т.п.
app.post("/api/webhooks/skinbux", (req, res) => {
  const secret = process.env.SKINBUX_WEBHOOK_SECRET;
  if (!secret) {
    console.error("[skinbux-webhook] SKINBUX_WEBHOOK_SECRET не задан в .env — вебхук отклонён");
    return res.status(500).json({ ok: false });
  }

  const signature = crypto
    .createHash("sha256")
    .update(JSON.stringify(req.body) + secret)
    .digest("base64");
  if (req.get("x-auth") !== signature) {
    console.error("[skinbux-webhook] Неверная подпись — запрос отклонён");
    return res.status(401).json({ ok: false });
  }

  const { id, status, steamOfferId } = req.body || {};
  afterSaleStatus(skinbuxSales.updateStatus(id, status, steamOfferId));
  console.log(`[skinbux-webhook] Транзакция ${id} -> ${status}`);
  res.json({ ok: true });
});

// ?lang=ru/en едет в returnUrl Steam OpenID и повертається назад у
// query — так /auth/steam/return знає, на яку мовну версію /account
// повернути клієнта (Steam-логін проходить через один спільний colбек,
// не через /ru/... чи /en/...).
function accountUrlForLang(lang) {
  return lang === "ru" ? "/ru/account" : lang === "en" ? "/en/account" : "/account";
}

// Куда вернуть человека после входа (или неудачной попытки): туда, откуда
// начинал (next — только свои относительные адреса), иначе в кабинет.
function loginReturnUrl(req) {
  const next = typeof req.query.next === "string" && req.query.next.startsWith("/") && !req.query.next.startsWith("//") ? req.query.next : null;
  return next || accountUrlForLang(req.query.lang);
}

function withLoginFailed(url) {
  return url + (url.includes("?") ? "&" : "?") + "login=failed";
}

app.get("/auth/steam", async (req, res) => {
  try {
    res.redirect(await steamAuth.getLoginUrl(req));
  } catch (err) {
    console.error(`[steam-auth] Не удалось отправить на Steam: ${err.message}`);
    res.redirect(withLoginFailed(loginReturnUrl(req)));
  }
});

app.get("/auth/steam/return", async (req, res) => {
  const backUrl = loginReturnUrl(req);
  const started = Date.now();
  const took = () => ((Date.now() - started) / 1000).toFixed(1) + "с";
  try {
    const steamId = await steamAuth.verifyReturn(req);
    const profile = await steamAuth.fetchSteamProfile(steamId);
    const customer = customers.upsertBySteamId(steamId, profile);
    req.session.customer = customer;
    // Прийшов за чиїмось посиланням до входу — закріплюємо зараз.
    if (req.session.referral) rememberReferral(req, req.session.referral.code, req.session.referral.via);
    console.log(`[steam-auth] Вход ${steamId} за ${took()}`);
    res.redirect(backUrl);
  } catch (err) {
    // Раньше тут молча возвращали на страницу — человек снова видел кнопку
    // "Войти" и думал, что сайт завис. Теперь страница покажет, что вход не
    // удался (см. nav-profile.js), а в логах видно причину и сколько ждали.
    console.error(`[steam-auth] Ошибка входа за ${took()}: ${err.message}`);
    res.redirect(withLoginFailed(backUrl));
  }
});

app.get("/auth/logout", (req, res) => {
  delete req.session.customer;
  res.redirect(accountUrlForLang(req.query.lang));
});

// Картинки не меняются — браузер держит их неделю и не перекачивает фон и
// скриншоты на каждом переходе. Стили, скрипты и страницы — no-cache: без
// него браузер сам решает держать старую копию (тем дольше, чем давно файл
// не менялся), и после деплоя новая кнопка не появлялась без Ctrl+F5.
// no-cache не значит "качать заново": браузер спрашивает по ETag и получает
// 304, если файл тот же.
const LONG_CACHE_EXT = new Set([".jpg", ".jpeg", ".png", ".webp", ".gif", ".svg", ".ico"]);
app.use(
  express.static(path.join(__dirname, "public"), {
    setHeaders(res, filePath) {
      if (LONG_CACHE_EXT.has(path.extname(filePath).toLowerCase())) {
        res.setHeader("Cache-Control", "public, max-age=604800");
      } else {
        res.setHeader("Cache-Control", "no-cache");
      }
    },
  })
);

// Текущий конфиг (для отображения/редактирования параметров в UI)
app.get("/api/config", (req, res) => {
  res.json(config);
});

// Обновить конфиг (комиссии, пороги прибыли) без перезапуска сервера
app.post("/api/config", (req, res) => {
  const incoming = req.body || {};
  Object.assign(config, incoming);
  fs.writeFileSync(path.join(__dirname, "config.json"), JSON.stringify(config, null, 2));
  res.json({ ok: true, config });
});

// Принудительное обновление цен
app.post("/api/refresh", async (req, res) => {
  await refreshPrices();
  res.json({ ok: !cache.error, updatedAt: cache.updatedAt, error: cache.error });
});

// Данные для таблицы: все строки + отдельно отфильтрованный топ прибыльных
app.get("/api/items", (req, res) => {
  const profitFilters = {
    minProfitUsd: parseFloat(req.query.minProfitUsd ?? config.filters.minProfitUsd),
    minProfitPercent: parseFloat(req.query.minProfitPercent ?? config.filters.minProfitPercent),
    maxResults: parseInt(req.query.maxResults ?? config.filters.maxResults, 10),
  };

  const displayFilters = {
    excludeStatTrak: parseBool(req.query.excludeStatTrak, config.filters.excludeStatTrak),
    excludeSouvenir: parseBool(req.query.excludeSouvenir, config.filters.excludeSouvenir),
    excludeStickers: parseBool(req.query.excludeStickers, config.filters.excludeStickers),
    minPrice: parseNullableFloat(req.query.minPrice, config.filters.minPrice),
    maxPrice: parseNullableFloat(req.query.maxPrice, config.filters.maxPrice),
    maxCsfloatSpreadPercent: parseNullableFloat(
      req.query.maxCsfloatSpreadPercent,
      config.filters.maxCsfloatSpreadPercent
    ),
    maxYoupinSpreadPercent: parseNullableFloat(
      req.query.maxYoupinSpreadPercent,
      config.filters.maxYoupinSpreadPercent
    ),
    maxBuffSpreadPercent: parseNullableFloat(
      req.query.maxBuffSpreadPercent,
      config.filters.maxBuffSpreadPercent
    ),
    phase: (req.query.phase || "").trim() || null,
  };

  const search = (req.query.search || "").toLowerCase().trim();
  let rows = cache.rows;
  if (search) {
    rows = rows.filter((r) => r.marketHashName.toLowerCase().includes(search));
  }

  rows = applyDisplayFilters(rows, displayFilters);

  // Ручной выбор связки "купить на X / продать на Y" — если задано хотя бы одно
  // из двух, пересчитываем профит под эту связку вместо автоматической лучшей.
  // Значение вида "csfloat:ask" — источник и конкретная сторона цены.
  const buySource = normalizeSourceSide(req.query.buySource);
  const sellSource = normalizeSourceSide(req.query.sellSource);
  if (buySource || sellSource) {
    rows = rows.map((r) => {
      const flip = findBestFlip(r.prices, config.sources, buySource, sellSource);
      return {
        ...r,
        bestBuySource: flip?.buySource ?? null,
        bestBuySide: flip?.buySide ?? null,
        bestBuyPrice: flip?.buyPrice ?? null,
        bestSellSource: flip?.sellSource ?? null,
        bestSellSide: flip?.sellSide ?? null,
        bestSellPrice: flip?.sellPrice ?? null,
        profitUsd: flip?.profitUsd ?? null,
        profitPercent: flip?.profitPercent ?? null,
      };
    });
  }

  res.json({
    updatedAt: cache.updatedAt,
    error: cache.error,
    total: rows.length,
    all: rows,
    topProfitable: filterAndSort(rows, profitFilters),
  });
});

// ---- Скан-вотчлист для внешнего бота автоперебития CSFloat buy order ----
// Фильтры берутся из config.csfloatBidScan; результат пишется на диск
// (csfloat-bid-watchlist.json) и кешируется здесь же для отдачи по GET.
let lastCsfloatBidScan = null;

async function runScheduledCsfloatBidScan() {
  lastCsfloatBidScan = runCsfloatBidScan(cache.rows, config);
  if (!lastCsfloatBidScan) return;

  console.log(`[csfloat-bid-scan] Готово. Новых кандидатов: ${lastCsfloatBidScan.count}`);

  try {
    const result = await sendScanToTelegram(lastCsfloatBidScan, {
      botToken: process.env.TELEGRAM_BOT_TOKEN,
      chatId: process.env.TELEGRAM_CHAT_ID,
    });
    if (!result.sent) console.warn(`[csfloat-bid-scan] Telegram пропущен: ${result.reason}`);
  } catch (err) {
    console.error(`[csfloat-bid-scan] Ошибка отправки в Telegram: ${err.message}`);
  }
}

app.get("/api/csfloat-bid-scan", (req, res) => {
  res.json(lastCsfloatBidScan || { generatedAt: null, count: 0, items: [] });
});

// ---- Автовыставление своих предметов на CSFloat по цене Youpin ----
// Включается строкой CSFLOAT_AUTOLIST=on в .env — до этого только план:
// /api/csfloat-autolist/preview показывает, что было бы выставлено, по какой
// цене и что пропущено, ничего не меняя на CSFloat (см. csfloatAutoList.js).
let lastCsfloatAutoList = null;
let csfloatAutoListRunning = false;

async function runScheduledCsfloatAutoList() {
  if (csfloatAutoListRunning || !cache.rows.length) return;
  csfloatAutoListRunning = true;
  try {
    lastCsfloatAutoList = await csfloatAutoList.run(cache.rows, config, {
      apply: true,
      adopt: process.env.CSFLOAT_AUTOLIST === "all",
    });
    console.log(`[csfloat-autolist] ${csfloatAutoList.summary(lastCsfloatAutoList)}`);
    for (const a of lastCsfloatAutoList.actions.filter((x) => x.error)) {
      console.warn(`[csfloat-autolist] ${a.action} ${a.name}: ${a.error}`);
    }
  } catch (err) {
    lastCsfloatAutoList = { at: new Date().toISOString(), error: err.message };
    console.error("[csfloat-autolist] Ошибка:", err.message);
  } finally {
    csfloatAutoListRunning = false;
  }
}

// ---- Лоты CSFloat предметов, которых на аккаунте уже нет ----
// Продал на Youpin — лот на CSFloat сам не снимается, а купят его там — штраф
// за отмену. Сверяем стол с инвентарём и снимаем (csfloatAutoList.delistGone).
// Пишем в Telegram, что сняли; ошибки и "пропало слишком много" — тоже, но
// одно и то же не повторяем каждые 5 минут.
let csfloatGoneLastAlert = "";
let csfloatGoneLastError = "";
// Любой 429 CSFloat (/me, стол, инвентарь) — одна и та же проблема: общий
// лимит ключа. Разные тексты 429 не должны слать новое сообщение каждый проход.
const csfloatGoneErrorKey = (msg) => (/\b429\b/.test(String(msg)) ? "429" : String(msg));

async function runCsfloatDelistGone() {
  const notify = (text) => sendOwnerMessage(text, payoutBotCredentials()).catch((e) => console.warn("[csfloat-gone] telegram:", e.message));
  const money = (n) => `$${Number(n).toFixed(2)}`;
  let report;
  try {
    report = await csfloatAutoList.delistGone({ fetchSteamInventory: (id) => fetchInventory(id, { force: true }) });
    if (!report.error) csfloatGoneLastError = "";
  } catch (err) {
    console.error("[csfloat-gone] Ошибка:", err.message);
    // Шумная ошибка (CSFloat лежит) — одно сообщение, пока она не сменится.
    if (csfloatGoneErrorKey(err.message) !== csfloatGoneLastError) notify(`⚠️ Сверка лотов CSFloat с инвентарём не прошла: ${err.message}. Повторю через несколько минут.`);
    csfloatGoneLastError = csfloatGoneErrorKey(err.message);
    return;
  }
  const line = (d) => `• ${d.name} — ${money(d.price)}`;
  if (report.removed.length) {
    console.log(`[csfloat-gone] сняты: ${report.removed.map((d) => `${d.name} (${d.why})`).join(", ")}`);
    const sold = report.removed.filter((d) => d.why === "reserved");
    const gone = report.removed.filter((d) => d.why !== "reserved");
    if (sold.length) notify([`🗑 Снял с CSFloat ${sold.length} лот(ов) — эти скины уже проданы на Youpin (предпродажа) и ждут отдачи:`, ...sold.map(line)].join("\n"));
    if (gone.length) notify([`🗑 Снял с CSFloat ${gone.length} лот(ов) — этих предметов уже нет в инвентаре:`, ...gone.map(line)].join("\n"));
  }
  // Сверка с инвентарём не прошла, но проданные (если были) уже сняты выше.
  if (report.error) {
    console.error("[csfloat-gone] Ошибка:", report.error);
    if (csfloatGoneErrorKey(report.error) !== csfloatGoneLastError) notify(`⚠️ Сверка лотов CSFloat с инвентарём не прошла: ${report.error}. Повторю через несколько минут.`);
    csfloatGoneLastError = csfloatGoneErrorKey(report.error);
  }
  if (report.errors.length) {
    console.warn(`[csfloat-gone] не снялись: ${report.errors.map((d) => `${d.name}: ${d.error}`).join("; ")}`);
    notify([`❌ Не смог снять с CSFloat лоты предметов, которых нет в инвентаре. Сними руками, иначе при покупке будет штраф:`, ...report.errors.map((d) => `${line(d)} (${d.error})`)].join("\n"));
  }
  const alert = report.held ? report.held.missing.map((d) => d.assetId).sort().join(",") : "";
  if (alert && alert !== csfloatGoneLastAlert) {
    notify(
      [
        `⚠️ На CSFloat ${report.held.missing.length} лотов, которых не видно в инвентаре. Это больше ${report.held.limit} сразу — похоже на сбой ответа, поэтому ничего не снимаю. Проверь руками:`,
        ...report.held.missing.map(line),
      ].join("\n")
    );
  }
  csfloatGoneLastAlert = alert;
}

app.get("/api/csfloat-autolist/preview", requireSiteOwner, async (req, res) => {
  try {
    // ?adopt=1 — план с лотами, выставленными руками, как в режиме "all".
    const adopt = req.query.adopt === "1" || process.env.CSFLOAT_AUTOLIST === "all";
    const plan = await csfloatAutoList.run(cache.rows, config, { apply: false, adopt });
    res.json({
      ok: true,
      mode: process.env.CSFLOAT_AUTOLIST || "off",
      summary: csfloatAutoList.summary(plan),
      plan,
      lastRun: lastCsfloatAutoList,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message, lastRun: lastCsfloatAutoList });
  }
});

// ---- Список "купить по CSFloat ask → сдать на Skinbux" для csfloat-bot ----
// Бот забирает его каждый тик (см. autobuyFeed.js). Доступ — по токену из
// AUTOBUY_FEED_TOKEN (заголовок Authorization: Bearer <токен>), не по сессии:
// ходит программа, а не владелец в браузере. Без токена в .env адрес выключен.
app.get("/api/bot/autobuy-feed", (req, res) => {
  const token = process.env.AUTOBUY_FEED_TOKEN;
  if (!token) return res.status(404).json({ ok: false, error: "AUTOBUY_FEED_TOKEN не задан" });
  const given = String(req.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ ok: false, error: "неверный токен" });
  }
  if (!cache.rows.length) return res.status(503).json({ ok: false, error: "цены ещё не загружены" });
  res.json({ ok: true, ...buildAutobuyFeed(cache.rows, config, cache.updatedAt) });
});

// Ручной запуск вне расписания — удобно для проверки, не дожидаясь 12 часов.
app.post("/api/csfloat-bid-scan/run", async (req, res) => {
  await runScheduledCsfloatBidScan();
  res.json(lastCsfloatBidScan || { ok: false, error: "csfloatBidScan отключён в config.json" });
});

// ---- Публичные страницы-котировщики (sell-quote.html/buy-quote.html) —
// без логина ----
// Отдельные от /api/item-search и /api/items эндпоинты: не отдают ничего,
// кроме названия предмета и уже посчитанной итоговой цены — сырые цены
// источников (buff/youpin/skinbux) наружу не уходят.
app.get("/api/public/item-search", (req, res) => {
  const q = (req.query.q || "").trim();
  if (q.length < 2) return res.json([]);

  const matches = [];
  for (const r of cache.rows) {
    if (matchesSearchQuery(r.marketHashName, q)) {
      matches.push({ marketHashName: r.marketHashName, name: r.name, wear: r.wear });
      if (matches.length >= 20) break;
    }
  }
  res.json(matches);
});

// Картинка предмета (см. steamImages.js) добавляется только когда цена
// реально посчиталась — незачем ходить в Steam за иконкой для предмета,
// который всё равно покажет "нестабильная цена".
app.get("/api/public/sell-quote", async (req, res) => {
  const name = (req.query.name || "").trim();
  if (!name) return res.status(400).json({ ok: false, error: "name обязателен" });

  const row = cache.rows.find((r) => r.marketHashName === name);
  const quote = sellQuoteFor(name, row);
  if (quote.ok) {
    const images = await getSteamImages(name);
    quote.image = images?.thumb || null;
    quote.imageFull = images?.full || null;
  }
  res.json(quote);
});

// ---- Каталог "Купити скіни" ----
// Вітрина з усього прайсу: ціна = youpin ask + націнка з панелі, тобто те
// саме, що рахує сторінка перевірки ціни. Склад ми не тримаємо — купуємо під
// замовлення, тому в каталозі один рядок на предмет, а не окремі лоти.
//
// Сторінками, бо предметів з ціною близько сорока тисяч: віддати їх разом —
// це десятки мегабайт і секунди очікування.
const CATALOG_PAGE_SIZE = 24;

/**
 * Чи варто взагалі показувати предмет у каталозі.
 *
 * Критерій простий і перевіряється сам собою: на предмет має бути автобай —
 * тобто хтось на ринку вже готовий його викупити, — і різниця між нашою ціною
 * й цим автобаєм має бути в межах config.catalog.maxSpread.
 *
 * Навіщо: у прайсі повно позицій із цінником, але без ринку — сувенірні стволи
 * по $154 869, наліпки з однією вигаданою пропозицією. Вони чесно мають ask,
 * тому в каталог лізли першими за ціною, а купити їх ніхто не купить і
 * продати назад теж. Автобай відрізняє реальний ринок від намальованого.
 */
function bestBidOf(row) {
  let best = null;
  for (const price of Object.values(row.prices || {})) {
    const bid = price?.bid;
    if (bid == null) continue;
    if (best == null || bid > best) best = bid;
  }
  return best;
}

function isLiquid(row, ourPrice) {
  const bid = bestBidOf(row);
  if (bid == null || !(ourPrice > 0)) return false;
  const maxSpread = config.catalog?.maxSpread ?? 0.3;
  return (ourPrice - bid) / ourPrice <= maxSpread;
}

// Вітрина на головній — не весь каталог, а короткий список найліквіднішого:
// те, що продається в будь-який день і за передбачувану ціну. Людина, яка
// вперше відкрила сайт, має побачити впізнавані речі, а не випадковий
// предмет із сорока тисяч.
//
// Список заданий руками власником і навмисно вузький. StatTrak і Souvenir
// сюди не йдуть: їхня ціна гуляє сильніше, а продаються вони довше.
const FEATURED_KNIVES = new Set([
  "★ Bayonet",
  "★ Butterfly Knife",
  "★ Flip Knife",
  "★ Karambit",
  "★ M9 Bayonet",
  "★ Stiletto Knife",
]);
// Gamma Doppler сюди теж потрапляє: для вітрини це той самий попит.
const FEATURED_KNIFE_SKINS = new Set(["Doppler", "Gamma Doppler", "Tiger Tooth", "Freehand", "Marble Fade", "Black Laminate"]);
const FEATURED_GUNS = new Set(["AK-47", "M4A4", "M4A1-S"]);
const FEATURED_GUN_SKINS = new Set(["Printstream", "Neo-Noir", "Neon Rider", "Neon Revolution"]);

// Рідкісні фази доплера (рубін, сапфір, смарагд, чорна перлина) пускаємо у
// вітрину, але тільки доступні: дорога фаза чекає покупця тижнями, і в ряду
// "ось що йде в будь-який день" їй не місце. Поріг у гривнях, бо саме в них
// на нього дивляться; у долари переводимо за тим самим курсом, що й усі
// ціни на сайті.
const FEATURED_RARE_PHASES = new Set(["Ruby", "Sapphire", "Emerald", "Black Pearl"]);
const FEATURED_RARE_PHASE_MAX_UAH = 80000;

function isRarePhase(marketHashName) {
  const { phase } = parseItemName(marketHashName);
  return !!phase && FEATURED_RARE_PHASES.has(phase);
}

function isFeatured(marketHashName) {
  if (marketHashName.includes("StatTrak\u2122") || marketHashName.startsWith("Souvenir ")) return false;
  // baseName — назва без якості й без синтетичного суфікса фази.
  const { baseName } = parseItemName(marketHashName);
  const [weapon, skin] = baseName.split(" | ");
  if (!skin) return false;
  if (FEATURED_KNIVES.has(weapon)) return FEATURED_KNIFE_SKINS.has(skin);
  if (FEATURED_GUNS.has(weapon)) return FEATURED_GUN_SKINS.has(skin);
  return false;
}

function catalogItems(query) {
  const q = String(query.q || "").trim();
  const category = String(query.category || "").trim();
  // Конкретна зброя всередині категорії: у фільтрі можна обрати не всі ножі,
  // а тільки Karambit і Butterfly.
  const weapons = new Set(String(query.weapon || "").split(",").filter(Boolean));
  const wears = new Set(String(query.wear || "").split(",").filter(Boolean));
  const special = String(query.special || "").trim();
  const min = parseFloat(query.min);
  const max = parseFloat(query.max);
  // У розділі Trade наша сторона коштує дорожче (своя націнка), тому каталог
  // уміє рахувати обома — інакше в обміні показувались би ціни купівлі.
  const settings = pricingSettings.get();
  const markup = query.mode === "trade" ? settings.tradeMarkup : settings.buyMarkup;

  const items = [];
  for (const row of cache.rows) {
    const name = row.marketHashName;
    if (query.featured === "1" && !isFeatured(name)) continue;
    if (q && !matchesSearchQuery(name, q)) continue;
    if (category && categoryOf(name) !== category) continue;
    if (weapons.size && !weapons.has(weaponOf(name))) continue;

    // У допплерів фаза приклеєна до якості ("Factory New · Phase 2") — тоді
    // ні код якості, ні сама фаза на картці не показувались, і два різні ножі
    // виглядали однаково. Розділяємо.
    const { baseName, wear: wearRaw, phase } = parseItemName(name);
    const wear = phase && wearRaw ? wearRaw.replace(` · ${phase}`, "") : wearRaw;
    if (wears.size && !wears.has(WEAR_BY_CODE_REVERSE[wear] || "")) continue;

    const isStatTrak = name.includes("StatTrak™");
    const isSouvenir = name.startsWith("Souvenir ");
    if (special === "stattrak" && !isStatTrak) continue;
    if (special === "souvenir" && !isSouvenir) continue;
    if (special === "normal" && (isStatTrak || isSouvenir)) continue;

    const quote = computeBuyQuote(row, { markup });
    if (!quote.ok) continue;
    // Рідкісну фазу показуємо у вітрині тільки до порога: дорожче — це вже
    // не "купи сьогодні", а місяць очікування покупця.
    if (query.featured === "1" && isRarePhase(name) && quote.price * settings.uahRateBuy > FEATURED_RARE_PHASE_MAX_UAH) continue;
    if (!isLiquid(row, quote.price)) continue;
    if (Number.isFinite(min) && quote.price < min) continue;
    if (Number.isFinite(max) && quote.price > max) continue;

    items.push({ marketHashName: name, name: baseName, wear, phase: phase || null, price: quote.price });
  }

  items.sort((a, b) => (query.sort === "price_asc" ? a.price - b.price : b.price - a.price));
  return items;
}

// Износ -> код для фильтра ("Factory New" -> "FN").
const WEAR_BY_CODE_REVERSE = {
  "Factory New": "FN",
  "Minimal Wear": "MW",
  "Field-Tested": "FT",
  "Well-Worn": "WW",
  "Battle-Scarred": "BS",
};

// Курси гривні для перемикача валют (public/currency.js). Два, як в обміннику:
// за скіни клієнта платимо за uahRateSell, наші скіни продаємо за uahRateBuy
// (pricingSettings.js, правиться в панелі). uahRate — для старих сторінок у
// кеші браузера: це курс виплати.
// Акція, що йде зараз, — для банера на головній і в кабінеті (campaign.js).
app.get("/api/public/campaign", (req, res) => {
  const c = promoCodes.activeCampaign();
  const { uahRateSell } = pricingSettings.get();
  res.json({
    ok: true,
    campaign: c
      ? { code: c.code, bonusPercent: c.bonusPercent, payoutMethod: c.payoutMethod || null, startsAt: c.startsAt, endsAt: c.endsAt, uahRate: uahRateSell }
      : null,
  });
});

// Файл цін для сайтів-порівнялок: у кожного свій ключ, ціни з кодом партнера.
app.get("/api/public/price-feed", (req, res) => {
  const { status, body } = priceFeed.respond({
    config,
    key: req.get("x-api-key") || req.query.key,
    prices: { rows: cache.rows, updatedAt: cache.updatedAt },
    baseDiscount: pricingSettings.get().sellDiscount,
    findPromo: (code) => promoCodes.find(code),
    quote: sellQuoteFor,
  });
  res.status(status).set("Cache-Control", "no-store").type("application/json").send(body);
});

app.get("/api/public/rate", (req, res) => {
  const { uahRateSell, uahRateBuy } = pricingSettings.get();
  res.json({ uahRate: uahRateSell, uahRateSell, uahRateBuy });
});

app.get("/api/public/catalog", async (req, res) => {
  if (!cache.rows.length) return res.json({ ok: false, error: "PRICES_NOT_READY" });

  const all = catalogItems(req.query);
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const items = all.slice((page - 1) * CATALOG_PAGE_SIZE, page * CATALOG_PAGE_SIZE);

  // Картинки тягнемо тільки для цієї сторінки — на сорок тисяч предметів це
  // були б десятки тисяч запитів до Steam.
  const images = await Promise.all(items.map((it) => getSteamImages(it.marketHashName)));
  items.forEach((it, i) => {
    it.icon = images[i]?.full || null;
  });

  res.json({
    ok: true,
    items,
    page,
    pages: Math.max(1, Math.ceil(all.length / CATALOG_PAGE_SIZE)),
    total: all.length,
    categories: CATEGORY_ORDER,
    // Списки зброї для випадайок у вкладках — беремо звідти ж, звідки
    // визначаємо категорію, щоб вони не розійшлись.
    weapons: WEAPONS,
  });
});

app.get("/api/public/buy-quote", async (req, res) => {
  const name = (req.query.name || "").trim();
  if (!name) return res.status(400).json({ ok: false, error: "name обязателен" });

  const row = cache.rows.find((r) => r.marketHashName === name);
  const quote = computeBuyQuote(row, { markup: pricingSettings.get().buyMarkup });
  if (quote.ok) {
    const images = await getSteamImages(name);
    quote.image = images?.thumb || null;
    quote.imageFull = images?.full || null;
  }
  res.json(quote);
});

// ---- Вітрина Skinbux на /buy (skinbuxMarket.js) ----
// Картки: один рядок на предмет, ціна "від". delivery = instant | p2p | ''.
function marketErrorStatus(err) {
  return err.code === "BUSY" ? 503 : err.code === "BAD_STACK" ? 400 : 502;
}

// Рядок прайсу за назвою — Map замість cache.rows.find: на сторінку вітрини
// це 60 пошуків по сорока тисячах рядків. Перебудовуємо, коли прайс оновився.
let rowIndex = { rows: null, map: new Map() };
function priceRow(key) {
  if (rowIndex.rows !== cache.rows) rowIndex = { rows: cache.rows, map: new Map(cache.rows.map((r) => [r.marketHashName, r])) };
  return rowIndex.map.get(key) || null;
}

// Продавці на Skinbux бувають з цінниками без ринку (наліпка за $148 000 при
// реальних кількох доларах), а їхня "справедлива ціна" fmv рахується по тих
// самих лотах і теж завищена. Тому та сама перевірка, що була в каталозі
// Youpin (isLiquid): на предмет має бути автобай на інших площадках, і наша
// ціна не далі від нього, ніж config.catalog.maxSpread. Немає предмета в
// прайсі — не показуємо. Поки прайс не завантажився — PRICES_NOT_READY, як і
// в старому каталозі: показати неперевірене гірше, ніж хвилину почекати.
function marketPriceOk(priceKey, price) {
  if (!cache.rows.length) return false;
  const row = priceRow(priceKey);
  return !!row && isLiquid(row, price);
}

// Наші власні скіни на вітрині (ownSkins.js): без заброньованих замовленнями.
const ownSkinsCtx = () => ({ owner: MY_SKINS_OWNER, config, rows: cache.rows });
async function ownAvailable() {
  return ownSkins.available(ownSkinsCtx(), skinbuxPurchases.reservedOwnIds());
}

// mode=trade — вітрина розділу Trade: тільки instant-лоти Skinbux зі 100%
// поверненням при реверсі (skinbuxMarket.searchFullRefundInstant), за
// націнкою обміну і без наших скінів.
const isTradeMode = (v) => v === "trade";
const marketMarkup = (mode) => (isTradeMode(mode) ? pricingSettings.get().tradeMarkup : pricingSettings.get().buyMarkup);

app.get("/api/public/market", async (req, res) => {
  if (!cache.rows.length) return res.json({ ok: false, error: "PRICES_NOT_READY" });
  const trade = isTradeMode(req.query.mode);
  // Наші скіни — окремим рядом над лотами Skinbux, лише на першій сторінці.
  let own = [];
  if (!trade && (parseInt(req.query.page, 10) || 1) === 1) {
    try {
      own = ownSkins.filter(await ownAvailable(), req.query).map(ownSkins.publicItem);
    } catch (err) {
      console.error("[market] Наші скіни:", err.message);
    }
  }
  try {
    const data = trade
      ? await skinbuxMarket.searchFullRefundInstant(req.query, marketMarkup("trade"))
      : await skinbuxMarket.searchBuyable(req.query, marketMarkup());
    data.items = data.items.filter((it) => marketPriceOk(it.priceKey, it.price)).map(({ priceKey, ...rest }) => rest);
    res.json({ ok: true, ...data, own, weapons: WEAPONS });
  } catch (err) {
    if (err.code !== "BUSY") console.error("[market] Список:", err.message);
    res.status(marketErrorStatus(err)).json({ ok: false, error: err.code || "FAILED" });
  }
});

// Сторінка предмета: усі вільні лоти стека з float, паттерном і наліпками.
app.get("/api/public/market/stack", async (req, res) => {
  try {
    if (!cache.rows.length) return res.json({ ok: false, error: "PRICES_NOT_READY" });
    const trade = isTradeMode(req.query.mode);
    const data = await skinbuxMarket.stackListings(String(req.query.id || ""), marketMarkup(req.query.mode), { fullRefundOnly: trade });
    const key = data.item?.priceKey;
    // Закупочну ціну клієнту не віддаємо: по ній видно і майданчик, і нашу
    // націнку. Лоти з цінником без ринку — ховаємо (marketPriceOk).
    const listings = data.listings.filter((l) => key && marketPriceOk(key, l.price)).map(({ skinbuxCents, ...rest }) => rest);
    // Наші скіни того ж предмета — першими: їх шлемо самі (P2P).
    const own = key && !trade ? (await ownAvailable().catch(() => [])).filter((it) => it.priceKey === key).map(ownSkins.asLot) : [];
    const item = data.item ? (({ priceKey, ...rest }) => rest)(data.item) : null;
    res.json({ ok: true, item, listings: [...own, ...listings] });
  } catch (err) {
    if (err.code !== "BUSY") console.error("[market] Лоти:", err.message);
    res.status(marketErrorStatus(err)).json({ ok: false, error: err.code || "FAILED" });
  }
});

// Сторінка нашого скіна (/buy/item?own=<id>): він сам і такі самі наші.
app.get("/api/public/market/own", async (req, res) => {
  try {
    if (!cache.rows.length) return res.json({ ok: false, error: "PRICES_NOT_READY" });
    const items = await ownAvailable();
    const it = items.find((x) => x.ownId === String(req.query.id || ""));
    if (!it) return res.json({ ok: true, item: null, listings: [] });
    const p = ownSkins.publicItem(it);
    res.json({
      ok: true,
      item: { marketHashName: p.marketHashName, name: p.name, wear: p.wear, phase: p.phase, stattrak: p.stattrak, souvenir: p.souvenir, icon: p.icon, nameColor: null },
      listings: items.filter((x) => x.priceKey === it.priceKey).map(ownSkins.asLot),
    });
  } catch (err) {
    console.error("[market] Наш скін:", err.message);
    res.status(500).json({ ok: false, error: "FAILED" });
  }
});

// Покупка в подарунок: клієнт платить зі свого балансу, а трейд іде на
// чужу trade-ссылку. Перед оплатою показуємо, чий це профіль (нік, аватар),
// щоб опечатка в посиланні не віддала скін незнайомцю. Клієнт шле лише
// partner із посилання — token до сервера до самої покупки не йде.
const recipientCache = new Map();
async function recipientProfile(steamId) {
  const hit = recipientCache.get(steamId);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.profile;
  const p = await steamAuth.fetchSteamProfile(steamId);
  const profile = { steamId, name: p.displayName, avatar: p.avatar, profileUrl: `https://steamcommunity.com/profiles/${steamId}` };
  if (recipientCache.size > 500) recipientCache.clear();
  recipientCache.set(steamId, { at: Date.now(), profile });
  return profile;
}

app.get("/api/account/market/recipient", async (req, res) => {
  const customer = req.session.customer;
  if (!customer) return res.status(401).json({ ok: false, error: "NOT_LOGGED_IN" });
  const steamId = customers.steamIdFromPartner(req.query.partner);
  if (!steamId) return res.status(400).json({ ok: false, error: "BAD_TRADE_URL" });
  res.json({ ok: true, self: steamId === String(customer.steamId), recipient: await recipientProfile(steamId) });
});

// Покупка лота за баланс на сайті: Skinbux сам шле клієнту трейд.
app.post("/api/account/market/buy", async (req, res) => {
  const customer = req.session.customer;
  if (!customer) return res.status(401).json({ ok: false, error: "NOT_LOGGED_IN" });
  const { stackId, listingId, price, giftTradeUrl, mode } = req.body || {};
  const trade = isTradeMode(mode);
  // Подарунок: трейд на чужу ссылку. Своя ж ссылка у полі — звичайна покупка.
  const gift = String(giftTradeUrl || "").trim();
  let recipientSteamId = null;
  let recipientName = null;
  if (gift) {
    recipientSteamId = customers.steamIdFromTradeUrl(gift);
    if (!recipientSteamId) return res.status(400).json({ ok: false, error: "BAD_TRADE_URL" });
    if (recipientSteamId === String(customer.steamId)) recipientSteamId = null;
    else recipientName = (await recipientProfile(recipientSteamId).catch(() => null))?.name || null;
  }
  const tradeUrl = gift || customers.findBySteamId(customer.steamId)?.tradeUrl || customer.tradeUrl;
  if (!tradeUrl) return res.status(400).json({ ok: false, error: "NO_TRADE_URL" });
  const notify = (text) => sendOwnerMessage(text, payoutBotCredentials());
  try {
    const id = String(listingId || "");
    // У Trade наших скінів немає — тільки лоти Skinbux.
    if (trade && id.startsWith("own:")) return res.status(400).json({ ok: false, error: "ITEM_GONE" });
    // "own:<id>" — наш власний скін (ownSkins.js): трейд шлемо самі.
    const purchase = id.startsWith("own:")
      ? await skinbuxPurchases.buyOwn({
          steamId: customer.steamId,
          tradeUrl,
          recipientSteamId,
          recipientName,
          ownId: id.slice(4),
          expectedPrice: Number(price),
          getBalance: customerBalanceOf,
          getOwnItem: async (ownId) => (await ownAvailable()).find((x) => x.ownId === ownId) || null,
          notify,
        })
      : await skinbuxPurchases.buy({
          steamId: customer.steamId,
          tradeUrl,
          recipientSteamId,
          recipientName,
          stackId: String(stackId || ""),
          listingId: id,
          expectedPrice: Number(price),
          markup: marketMarkup(mode),
          // Trade: тільки instant зі 100% поверненням від Skinbux при реверсі;
          // /buy: instant — з пулів від 75%, P2P — будь-які (без повернення).
          ...(trade
            ? { minRefundPercent: skinbuxMarket.FULL_REFUND, instantOnly: true, source: "trade" }
            : { minRefundPercent: skinbuxMarket.MIN_INSTANT_REFUND }),
          getBalance: customerBalanceOf,
          isAllowed: (live, price) => marketPriceOk(skinbuxMarket.priceKeyOf(live), price),
          notify,
        });
    res.json({ ok: true, purchase: publicPurchase(purchase), balance: customerBalanceOf(customer.steamId) });
  } catch (err) {
    if (!(err instanceof skinbuxPurchases.BuyError)) {
      console.error("[market] Покупка:", err.message);
      return res.status(502).json({ ok: false, error: "FAILED" });
    }
    if (["FAILED", "PENDING_CHECK", "SHOP_UNAVAILABLE"].includes(err.code)) console.error(`[market] Покупка (${err.code}):`, err.message);
    res.status(err.code === "PENDING_CHECK" ? 202 : 400).json({
      ok: false,
      error: err.code,
      price: err.price ?? null,
      balance: err.balance ?? null,
    });
  }
});

function publicPurchase(p) {
  return {
    id: p.id,
    name: p.name,
    float: p.float,
    delivery: p.delivery,
    price: p.price,
    status: p.status,
    // Реверс: скільки повернули клієнту (instant — 70% ціни, P2P — 0).
    refunded: p.status === "reverted" ? p.refund?.total ?? null : null,
    steamTradeId: p.steamTradeId || null,
    // Подарунок: кому пішов трейд.
    recipientSteamId: p.recipientSteamId || null,
    recipientName: p.recipientSteamId ? p.recipientName || null : null,
    // Наш скін: трейд шле власник; під локом — після unlockAt.
    own: p.kind === "own",
    locked: p.kind === "own" ? !!p.locked && new Date(p.unlockAt) > new Date() : false,
    unlockAt: p.kind === "own" ? p.unlockAt || null : null,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt || p.createdAt,
  };
}

// ---- Поповнення балансу в USDT (cryptoTopups.js) ----
function publicTopup(i) {
  return {
    id: i.id,
    network: i.network,
    address: i.address,
    amount: i.amount,
    status: i.status,
    credited: i.credited ?? null,
    tx: i.tx || null,
    createdAt: i.createdAt,
    expiresAt: i.expiresAt,
    creditedAt: i.creditedAt || null,
  };
}

// ---- Вивід у крипті за кнопкою клієнта (cryptoPayouts.clientWithdraw) ----
function publicWithdrawal(w) {
  return { id: w.id, network: w.network, address: w.address, amount: w.amount, fee: w.fee, send: w.send, status: w.status, createdAt: w.createdAt };
}

// Биті збережені адреси не мають ламати саму форму виводу.
function savedAddressesOf(steamId) {
  try {
    return savedAddresses.listFor(steamId);
  } catch (err) {
    console.error("[saved-addresses]", err.message);
    return [];
  }
}

function savedAddressFail(res, err) {
  if (err instanceof savedAddresses.SavedAddressError) {
    return res.status(err.code === "NOT_FOUND" ? 404 : 400).json({ ok: false, error: err.code, max: savedAddresses.MAX_PER_CLIENT });
  }
  console.error("[saved-addresses]", err.message);
  res.status(500).json({ ok: false, error: "FAILED" });
}

app.post("/api/account/withdraw/addresses", (req, res) => {
  const customer = req.session.customer;
  if (!customer) return res.status(401).json({ ok: false, error: "NOT_LOGGED_IN" });
  const { network, address, label } = req.body || {};
  // Лише мережі, в які сайт реально виводить.
  if (!Object.prototype.hasOwnProperty.call(cryptoPayouts.PAIRS, String(network))) {
    return res.status(400).json({ ok: false, error: "BAD_ADDRESS" });
  }
  try {
    res.json({ ok: true, saved: savedAddresses.add(customer.steamId, { network: String(network), address: String(address || ""), label }) });
  } catch (err) {
    savedAddressFail(res, err);
  }
});

app.delete("/api/account/withdraw/addresses", (req, res) => {
  const customer = req.session.customer;
  if (!customer) return res.status(401).json({ ok: false, error: "NOT_LOGGED_IN" });
  try {
    res.json({ ok: true, saved: savedAddresses.remove(customer.steamId, String(req.body?.id || "")) });
  } catch (err) {
    savedAddressFail(res, err);
  }
});

app.get("/api/account/withdraw", async (req, res) => {
  const customer = req.session.customer;
  if (!customer) return res.status(401).json({ ok: false, error: "NOT_LOGGED_IN" });
  const cfg = cryptoPayouts.settings(config);
  const last = skinbuxSales.lastPayout(customer.steamId);
  // Мережі й комісії — з Binance (звідти платимо); вивід вимкнено — не питаємо.
  const networks = cfg.clientWithdraw ? await cryptoPayouts.networksForClient() : [];
  res.json({
    ok: true,
    enabled: !!cfg.clientWithdraw && networks.length > 0,
    networks,
    minUsd: cfg.minUsd,
    available: Math.max(0, customerBalanceOf(customer.steamId).available),
    // Остання адреса з продажу — щоб не вписувати заново.
    last: last?.details?.method === "crypto" && cryptoPayouts.PAIRS[last.details.network] ? last.details : null,
    withdrawals: cryptoPayouts.listWithdrawals(customer.steamId).slice(0, 20).map(publicWithdrawal),
    saved: savedAddressesOf(customer.steamId),
    savedMax: savedAddresses.MAX_PER_CLIENT,
  });
});

app.post("/api/account/withdraw", async (req, res) => {
  const customer = req.session.customer;
  if (!customer) return res.status(401).json({ ok: false, error: "NOT_LOGGED_IN" });
  const { network, address, amount } = req.body || {};
  try {
    const w = await cryptoPayouts.clientWithdraw(config, {
      steamId: customer.steamId,
      network: String(network || ""),
      address: String(address || ""),
      amount: Number(amount),
      exclusive: skinbuxPurchases.exclusive,
      getAvailable: (steamId) => customerBalanceOf(steamId).available,
      notify: (text) => sendOwnerMessage(text, payoutBotCredentials()),
    });
    res.json({ ok: true, withdrawal: publicWithdrawal(w), balance: customerBalanceOf(customer.steamId) });
  } catch (err) {
    if (!(err instanceof cryptoPayouts.WithdrawError)) {
      console.error("[withdraw]", err.message);
      return res.status(500).json({ ok: false, error: "FAILED" });
    }
    if (["FAILED", "SHOP_UNAVAILABLE"].includes(err.code)) console.error(`[withdraw] ${err.code}: ${err.message}`);
    res.status(400).json({ ok: false, error: err.code, min: err.min ?? null, available: err.available ?? null, message: err.code === "BAD_ADDRESS" ? err.message : null });
  }
});

app.get("/api/account/topup", (req, res) => {
  const customer = req.session.customer;
  if (!customer) return res.status(401).json({ ok: false, error: "NOT_LOGGED_IN" });
  const cfg = cryptoTopups.settings(config);
  res.json({
    ok: true,
    networks: cryptoTopups.enabledNetworks(cfg),
    minUsd: cfg.minUsd,
    maxUsd: cfg.maxUsd,
    invoices: cryptoTopups.listFor(customer.steamId).filter((i) => i.status !== "replaced").slice(0, 30).map(publicTopup),
  });
});

app.post("/api/account/topup", (req, res) => {
  const customer = req.session.customer;
  if (!customer) return res.status(401).json({ ok: false, error: "NOT_LOGGED_IN" });
  try {
    const inv = cryptoTopups.createInvoice(config, {
      steamId: customer.steamId,
      network: String((req.body || {}).network || ""),
      amountUsd: (req.body || {}).amount,
    });
    res.json({ ok: true, invoice: publicTopup(inv) });
  } catch (err) {
    if (!(err instanceof cryptoTopups.TopupError)) {
      console.error("[topup] Рахунок:", err.message);
      return res.status(500).json({ ok: false, error: "FAILED" });
    }
    res.status(400).json({ ok: false, error: err.code, min: err.min ?? null, max: err.max ?? null });
  }
});

app.get("/api/account/market/purchases", (req, res) => {
  const customer = req.session.customer;
  if (!customer) return res.status(401).json({ ok: false, error: "NOT_LOGGED_IN" });
  res.json({ ok: true, purchases: skinbuxPurchases.listByUser(customer.steamId).map(publicPurchase) });
});

// Вітрина розділу Trade — те, що клієнт може взяти в обмін. Список фіксований
// (tradeCatalog.js), ціна рахується з актуального прайсу, позиції без ціни на
// Youpin просто не показуємо, щоб не було карток без суми.
app.get("/api/public/trade-catalog", async (req, res) => {
  const items = [];
  for (const marketHashName of tradeCatalog.ITEMS) {
    const row = cache.rows.find((r) => r.marketHashName === marketHashName);
    const quote = computeBuyQuote(row, { markup: pricingSettings.get().tradeMarkup });
    if (!quote.ok) continue;
    const { baseName, wear } = parseItemName(marketHashName);
    items.push({ marketHashName, name: baseName, wear, price: quote.price, searchAlt: localizedAlt(marketHashName) });
  }

  // Картинки Steam кешуються на диск назавжди (steamImages.js), тож довгим цей
  // запит буде лише перший раз.
  const images = await Promise.all(items.map((it) => getSteamImages(it.marketHashName)));
  items.forEach((it, i) => {
    it.icon = images[i]?.full || null;
  });

  items.sort((a, b) => b.price - a.price);
  res.json({ ok: true, items });
});

// Пошук по ВСЬОМУ каталогу цін для розділу Trade: вітрина показує популярне,
// але дістати ми можемо будь-який скін, тому за назвою шукаємо серед усіх
// предметів зі знайомою ціною, а не лише серед списку вітрини.
// Фильтры панели (public/item-filters.js) должны отработать здесь, до того как
// ответ обрежется до двух десятков самых дорогих совпадений. Иначе получается
// так: на "m9" в прайсе сотни предметов, в верхушку попадают ножи от $1400, и
// фильтр "до $750" на клиенте не оставляет ничего — человек видит "ничего не
// нашли", хотя дешёвые M9 в прайсе есть.
const WEAR_BY_CODE = {
  FN: "Factory New",
  MW: "Minimal Wear",
  FT: "Field-Tested",
  WW: "Well-Worn",
  BS: "Battle-Scarred",
};

function parseSearchFilters(query) {
  const num = (v) => {
    const n = parseFloat(v);
    return Number.isFinite(n) ? n : null;
  };
  const set = (v) =>
    new Set(
      String(v || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    );
  return { min: num(query.min), max: num(query.max), wears: set(query.wear), special: set(query.special) };
}

function matchesSearchFilters(marketHashName, wear, price, filters) {
  if (filters.min != null && !(price >= filters.min)) return false;
  if (filters.max != null && !(price <= filters.max)) return false;

  if (filters.wears.size) {
    const ok = [...filters.wears].some((code) => WEAR_BY_CODE[code] && (wear || "").startsWith(WEAR_BY_CODE[code]));
    if (!ok) return false;
  }

  if (filters.special.size) {
    const isStatTrak = marketHashName.includes("StatTrak™");
    const isSouvenir = marketHashName.startsWith("Souvenir ");
    const ok =
      (filters.special.has("stattrak") && isStatTrak) ||
      (filters.special.has("souvenir") && isSouvenir) ||
      (filters.special.has("normal") && !isStatTrak && !isSouvenir);
    if (!ok) return false;
  }

  return true;
}

app.get("/api/public/trade-search", async (req, res) => {
  const q = (req.query.q || "").trim();
  if (q.length < 2) return res.json({ ok: true, items: [] });

  const filters = parseSearchFilters(req.query);
  const matches = [];
  for (const row of cache.rows) {
    if (!matchesSearchQuery(row.marketHashName, q)) continue;
    const quote = computeBuyQuote(row, { markup: pricingSettings.get().tradeMarkup });
    if (!quote.ok) continue;
    const { baseName, wear } = parseItemName(row.marketHashName);
    if (!matchesSearchFilters(row.marketHashName, wear, quote.price, filters)) continue;
    matches.push({ marketHashName: row.marketHashName, name: baseName, wear, price: quote.price, searchAlt: localizedAlt(row.marketHashName) });
  }

  // Дорожче — вище: за запитом "керамбит" людині потрібен ніж, а не однойменні
  // графіті за два центи, які інакше опинялись першими.
  matches.sort((x, y) => y.price - x.price);
  const items = matches.slice(0, 24);

  const images = await Promise.all(items.map((it) => getSteamImages(it.marketHashName)));
  items.forEach((it, i) => {
    it.icon = images[i]?.full || null;
  });

  res.json({ ok: true, items });
});

// Публичная витрина "Мої скіни в наявності" (my-skins.html) — реальные
// холдинги владельца сайта, включая предметы в трейд-бане. Владелец
// зафиксирован намеренно (это не персональный трекер, а витрина бизнеса).
const MY_SKINS_OWNER = SITE_OWNER;

app.get("/api/public/my-skins", async (req, res) => {
  const holdings = await trades.listPublicHoldings(MY_SKINS_OWNER, config, cache.rows);
  // Лише те, що бачить покупець. Раніше сюди йшов увесь об'єкт — разом з
  // priceBasis/youpinPrice/skinbuxPrice, тобто з назвою майданчика й
  // закупочними цінами, а тепер ще й з id угоди в трекері.
  res.json(
    holdings.map((h) => ({
      marketHashName: h.marketHashName,
      wear: h.wear,
      floatValue: h.floatValue,
      price: h.price,
      bucket: h.bucket,
      isLocked: h.isLocked,
      unlockAt: h.unlockAt,
      image: h.image,
      imageFull: h.imageFull,
      searchAlt: localizedAlt(h.marketHashName),
    }))
  );
});

// Продажи клиентов через сайт — кто, что, когда и почём. Живут отдельно от
// trades.json (там мои собственные покупки/продажи), поэтому в панели это
// отдельная таблица. Профит считаем как разницу между тем, что платит нам
// Skinbux, и тем, что мы должны клиенту.
// Свои аккаунты в "Продажах клиентов" не показываем: продажи с них — это не
// клиенты, а наши собственные сделки, и они только путают прибыль по клиентам.
// Список общий с расчётом банка (capitalBank.js), поэтому лежит в skinbuxSales.
// Свои собственные продажи в списке клиентских не показываем — это не клиент,
// а мы сами. А вот продажи друга через наш аккаунт показываем: за них мы ему
// должны, и пока в панели не было строки "вернул", долг копился без конца и
// в банке выходил втрое больше настоящего.
const CLIENT_SALES_HIDDEN_STEAM_IDS = new Set([skinbuxSales.OWNER_STEAM_ID]);

// ---- Замовлення наших скінів із вітрини (My Trades → Site orders) ----
// Клієнт заплатив балансом, предмет заброньований; трейд шле власник руками.
// Кнопки: "Sent" — відправив, "Done" — клієнт прийняв (угода в трекері стає
// проданою за ціною замовлення), "Cancel" — гроші клієнту назад.
app.get("/api/own-orders", requireSiteOwner, (req, res) => {
  res.json({
    ok: true,
    orders: skinbuxPurchases.listOwnOrders().map((p) => ({
      id: p.id,
      name: p.name,
      float: p.float,
      price: p.price,
      status: p.status,
      steamId: p.steamId,
      customerName: customers.findBySteamId(p.steamId)?.displayName || null,
      tradeUrl: p.tradeUrl,
      recipientSteamId: p.recipientSteamId || null,
      recipientName: p.recipientName || null,
      unlockAt: p.unlockAt || null,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
    })),
  });
});

app.post("/api/own-orders/:id/:action", requireSiteOwner, (req, res) => {
  try {
    const order = skinbuxPurchases.ownOrderAction(req.params.id, req.params.action, {
      onDone: (p) =>
        trades.sellTrade(p.tradeId, MY_SKINS_OWNER, { sellSource: "gaben.market", sellPrice: p.price, sellHoldDays: 0 }, config.sources),
    });
    ownSkins.invalidate();
    res.json({ ok: true, status: order.status });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.code || err.message });
  }
});

app.get("/api/client-sales", requireSiteOwner, async (req, res) => {
  const clientSales = () => skinbuxSales.loadAll().filter((s) => !CLIENT_SALES_HIDDEN_STEAM_IDS.has(String(s.steamId)));

  // Невиплачені угоди перепитуємо в Skinbux — інакше в панелі висів старий
  // статус, поки клієнт сам не відкрив "Мої угоди".
  await refreshOpenSaleStatuses(clientSales().filter((s) => !s.paidAt));
  await notifyPayableSales();

  const sales = clientSales()
    .map((sale) => {
      // skinbuxCents есть у новых записей; у старых сохранялся skinbuxBid в
      // долларах — поддерживаем оба, чтобы история не поехала.
      const skinbuxTotal = (sale.items || []).reduce((sum, it) => {
        if (it.skinbuxCents != null) return sum + Number(it.skinbuxCents) / 100;
        if (it.skinbuxBid != null) return sum + Number(it.skinbuxBid);
        return sum;
      }, 0);

      // Продажа друга: деньги принадлежат ему целиком, нашей маржи тут нет,
      // и в сводку по клиентам она идти не должна.
      const partner = skinbuxSales.PARTNER_STEAM_IDS[String(sale.steamId)] || null;

      return {
        id: sale.id,
        steamId: sale.steamId,
        customerName: partner || sale.customerName,
        partner,
        // Записи до появи обміну — це завжди звичайний викуп.
        kind: sale.kind || "sell",
        items: (sale.items || []).map((it) => it.name),
        // Другу возвращаем всё, что пришло за его предметы.
        // С реферальной добавкой клиента, если он её выбрал: платим всё вместе.
        totalPrice: partner ? Math.round(skinbuxTotal * 100) / 100 : skinbuxSales.amountOwed(sale),
        referralTopUp: sale.referralTopUp || 0,
        skinbuxTotal: Math.round(skinbuxTotal * 100) / 100,
        profit: partner ? 0 : Math.round((skinbuxTotal - sale.totalPrice) * 100) / 100,
        status: sale.status,
        paidAt: sale.paidAt || null,
        unlockAt: skinbuxSales.unlockAtOf(sale),
        // Куди переказувати гроші — те, що клієнт вписав у кошику. Показуємо
        // повністю: саме з цього рядка власник і робить переказ.
        payout: sale.payoutDetails ? payoutDetails.describe(sale.payoutDetails) : null,
        createdAt: sale.createdAt,
      };
    })
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

  // Ручные продажи за клиента: сделку заводишь сам в add trade, в поле
  // Bought On пишешь gaben.market. Через сайт она не проходила, записи в
  // журнале нет — берём её из трекера, чтобы клиентские сделки были в одном
  // списке, а не в двух местах.
  const manual = trades
    .listRawTrades(req.session.username)
    .filter((t) => skinbuxAccount.boughtFromClient(t))
    .map((t) => ({
      id: t.id.slice(0, 8),
      // Полный id нужен, чтобы отметить частичную выплату именно этой сделке.
      tradeId: t.id,
      steamId: null,
      customerName: null,
      manual: true,
      kind: "manual",
      items: [t.marketHashName],
      // "Должны клиенту" — цена покупки минус то, что ему уже отдали.
      clientPaid: round2(t.clientPaid || 0),
      totalPrice: round2(Math.max(0, t.buyPrice - (t.clientPaid || 0))),
      skinbuxTotal: t.status === "sold" ? round2(t.sellPrice) : 0,
      // Прибыль считается от полной цены покупки: частичная выплата — это
      // про сроки расчёта с человеком, а не про то, сколько мы заработали.
      profit: t.status === "sold" ? round2(t.sellPrice - t.buyPrice) : 0,
      status: t.status === "sold" ? "completed" : "holding",
      paidAt: null,
      unlockAt: null,
      createdAt: t.buyDate,
    }));

  res.json({ ok: true, sales: [...sales, ...manual].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)) });
});

// Автодополнение названия предмета при добавлении сделки — ищем по подстроке
// среди актуального снапшота цен, чтобы название совпадало с реальным
// market_hash_name (и подхватывало фазы Doppler/Gamma Doppler).
// ---- Наценки (только владелец сайта) ----
// Меняются из панели, чтобы не лезть в код ради процента.
// В панели всё в процентах, храним дробью.
function pricingPercents(p) {
  const pct = (v) => Math.round(v * 10000) / 100;
  return {
    buyMarkupPercent: pct(p.buyMarkup),
    sellDiscountPercent: pct(p.sellDiscount),
    tradeMarkupPercent: pct(p.tradeMarkup),
    tradeDiscountPercent: pct(p.tradeDiscount),
    uahRateSell: p.uahRateSell,
    uahRateBuy: p.uahRateBuy,
  };
}

app.get("/api/pricing-settings", requireSiteOwner, (req, res) => {
  res.json({ ok: true, ...pricingPercents(pricingSettings.get()) });
});

app.post("/api/pricing-settings", requireSiteOwner, (req, res) => {
  try {
    const p = pricingPercents(pricingSettings.setFromPercents(req.body || {}));
    console.log(
      `[pricing] Купівля: youpin +${p.buyMarkupPercent}% | продаж: Skinbux −${p.sellDiscountPercent}% | трейд: наші youpin +${p.tradeMarkupPercent}%, клієнта Skinbux −${p.tradeDiscountPercent}% | курс ₴: виплата ${p.uahRateSell}, купівля ${p.uahRateBuy}`
    );
    res.json({ ok: true, ...p });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// ---- Ручные цены выкупа (только владелец сайта) ----
// Отдаём вместе с расчётной ценой, чтобы в панели было видно, от чего
// отличается ручная — иначе легко поставить сумму выше той, что платит
// Skinbux, и уйти в минус на сделке.
app.get("/api/price-overrides", requireSiteOwner, (req, res) => {
  const items = priceOverrides.list().map((entry) => {
    const row = cache.rows.find((r) => r.marketHashName === entry.marketHashName);
    const auto = computeSellQuote(row, { discount: pricingSettings.get().sellDiscount });
    return { ...entry, autoPrice: auto.ok ? auto.price : null };
  });
  res.json({ ok: true, items });
});

app.post("/api/price-overrides", requireSiteOwner, (req, res) => {
  try {
    const { marketHashName, price, note } = req.body || {};
    const entry = priceOverrides.set(marketHashName, price, note);
    console.log(`[price-override] "${marketHashName}" -> $${entry.price}`);
    res.json({ ok: true, entry });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// Удаление ручной цены = возврат к расчётной (bid скинбакса минус 5%).
app.delete("/api/price-overrides", requireSiteOwner, (req, res) => {
  const { marketHashName } = req.body || {};
  const removed = priceOverrides.remove(marketHashName);
  if (!removed) return res.status(404).json({ ok: false, error: "Ручной цены на этот предмет нет" });
  console.log(`[price-override] "${marketHashName}" -> обратно на расчётную`);
  res.json({ ok: true });
});

app.get("/api/item-search", (req, res) => {
  const q = (req.query.q || "").trim();
  if (q.length < 2) return res.json([]);

  const matches = [];
  for (const r of cache.rows) {
    if (matchesSearchQuery(r.marketHashName, q)) {
      matches.push({ marketHashName: r.marketHashName, name: r.name, wear: r.wear });
      if (matches.length >= 20) break;
    }
  }
  res.json(matches);
});

// ---- Трекер сделок ("Мои сделки") — цены общие, но каждый видит и правит
// только свои сделки (owner = username из сессии) ----
app.get("/api/trades", (req, res) => {
  res.json(trades.listTrades({ owner: req.session.username, rows: cache.rows, config }));
});

// Цена выкупа skin.place / skins.com для позиции — только по кнопке. Общего
// прайса у них нет: ищем такой же предмет на CSFloat и смотрим, сколько
// площадка даёт за него в инвентаре продавца (buyoutLookup.js). Запрос идёт
// от входа владельца на площадке, поэтому и кнопка только у владельца.
// float ±0.02 от нашего: ближе по float — ближе и цена.
const BUYOUT_FLOAT_SPREAD = 0.02;
app.post("/api/trades/:id/buyout/:source", requireSiteOwner, async (req, res) => {
  if (!BUYOUT_SOURCES[req.params.source]) return res.status(400).json({ ok: false, error: "Неизвестная площадка" });
  const trade = trades.listRawTrades(req.session.username).find((t) => t.id === req.params.id);
  if (!trade) return res.status(404).json({ ok: false, error: "Позиция не найдена" });

  const f = Number(trade.floatValue);
  const range = Number.isFinite(f)
    ? { minFloat: round4(Math.max(0, f - BUYOUT_FLOAT_SPREAD)), maxFloat: round4(Math.min(1, f + BUYOUT_FLOAT_SPREAD)) }
    : {};
  try {
    // own — сам предмет позиции: площадка сначала ищет его в инвентаре владельца.
    const own = { float: Number.isFinite(f) ? f : null, assetId: trade.assetId || null };
    const result = await buyoutPrice(req.params.source, trade.marketHashName, { ...range, own });
    if (result.ok && result.price != null) {
      result.profitUsd = round2(result.price - trade.buyPrice);
      result.profitPercent = trade.buyPrice > 0 ? round2(((result.price - trade.buyPrice) / trade.buyPrice) * 100) : null;
    }
    res.json(result);
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
});

// Та же цена выкупа для строки на странице Arbitrage — по названию, без
// своей позиции: float любой в пределах качества. Только для предметов из
// нашего прайса, чтобы кнопкой нельзя было гонять запросы по чему угодно.
app.post("/api/buyout/:source", requireSiteOwner, async (req, res) => {
  if (!BUYOUT_SOURCES[req.params.source]) return res.status(400).json({ ok: false, error: "Неизвестная площадка" });
  const name = String(req.body?.marketHashName || "");
  if (!cache.rows.some((r) => r.marketHashName === name)) {
    return res.status(404).json({ ok: false, error: "Нет такого предмета в прайсе" });
  }
  try {
    res.json(await buyoutPrice(req.params.source, name));
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
});

function round4(n) {
  return Math.round(n * 10000) / 10000;
}

// Сколько денег с продаж сейчас в холде/доступно/зависло по каждой площадке
// (см. trades.js computeBalances — прикидка по истории продаж, не реальный
// счёт, площадки не дают API для этого). Поверх расчёта накладываются ручные
// поправки владельца (balanceAdjustments.js) — например, если он часть денег
// уже вывел или потратил не через наш трекер.
// Баланс CSFloat берём из их API — это единственная площадка, которая его
// отдаёт. Прикидка по истории продаж и ручные поправки для неё больше не
// нужны: живое число всегда точнее. Ключ у нас один, владельца сайта, поэтому
// подменяем только ему — у друзей в панели останется их собственный расчёт.
async function balancesFor(username) {
  const raw = trades.computeBalances(username, config.sources);
  const merged = balanceAdjustments.applyAdjustments(raw, balanceAdjustments.getAdjustments(username));
  if (username !== SITE_OWNER) return merged;

  try {
    const live = await csfloatAccount.fetchBalance(process.env.CSFLOAT_API_KEY);
    merged.csfloat = {
      // pending у CSFloat — деньги за продажи, пока идёт защита сделки:
      // по смыслу это тот же hold, что у других площадок.
      active: live.available,
      hold: live.pending,
      frozen: 0,
      nextUnlockAt: null,
      source: "api",
    };
  } catch (err) {
    // Не молчим: иначе не отличить "на CSFloat пусто" от "ключ не сработал".
    merged.csfloat = { ...(merged.csfloat || { active: 0, hold: 0, frozen: 0, nextUnlockAt: null }), source: "error", error: err.message };
  }

  // Skinbux тоже отдаёт баланс, и вдобавок мы умеем разложить холд по
  // владельцам денег: свои продажи, продажи друга через наш аккаунт и
  // продажи клиентов через сайт (см. skinbuxAccount.splitHold).
  try {
    const live = await skinbuxAccount.fetchBalance(process.env.SKINBUX_API_KEY);
    let hold = null;
    try {
      const transactions = await skinbuxAccount.fetchTransactions(process.env.SKINBUX_API_KEY);
      hold = skinbuxAccount.splitHold(transactions, {
        sales: skinbuxSales.loadAll(),
        // Продажи мимо сайта опознаются по трекеру: там видно, за сколько
        // предмет куплен и у кого (Bought On: gaben.market — у клиента).
        trackerSales: trades.listRawTrades(username),
        ownerSteamId: skinbuxSales.OWNER_STEAM_ID,
        partners: skinbuxSales.PARTNER_STEAM_IDS,
      });
    } catch (err) {
      console.warn("[balances] Skinbux: холд не разложен:", err.message);
    }
    merged.skinbux = {
      active: live.available,
      hold: live.pending,
      frozen: 0,
      nextUnlockAt: hold?.nextUnlockAt || null,
      source: "api",
      holdSplit: hold,
    };
  } catch (err) {
    merged.skinbux = { ...(merged.skinbux || { active: 0, hold: 0, frozen: 0, nextUnlockAt: null }), source: "error", error: err.message };
  }

  return merged;
}

app.get("/api/balances", async (req, res) => {
  res.json(await balancesFor(req.session.username));
});

// Ручная правка баланса конкретного поля (active/hold/frozen) на площадке —
// value это то число, которое владелец хочет видеть, а не сама поправка;
// разницу с текущим "чистым" расчётом мы сохраняем сами (см. balanceAdjustments.js).
app.post("/api/balances/:source/adjust", (req, res) => {
  // CSFloat читается из API — правка руками всё равно не переживёт
  // следующее чтение, поэтому честно отказываем, а не делаем вид.
  if (["csfloat", "skinbux"].includes(req.params.source) && req.session.username === SITE_OWNER) {
    return res.status(400).json({ ok: false, error: "Этот баланс приходит из API площадки и правке не подлежит" });
  }
  const { field, value } = req.body || {};
  if (!["active", "hold", "frozen"].includes(field)) {
    return res.status(400).json({ ok: false, error: "Некорректное поле" });
  }
  const num = Number(value);
  if (!Number.isFinite(num)) {
    return res.status(400).json({ ok: false, error: "Некорректное значение" });
  }

  const raw = trades.computeBalances(req.session.username, config.sources);
  const rawValue = raw[req.params.source]?.[field] ?? 0;
  balanceAdjustments.setAdjustment(req.session.username, req.params.source, field, num, rawValue);

  const adjustments = balanceAdjustments.getAdjustments(req.session.username);
  res.json({ ok: true, balances: balanceAdjustments.applyAdjustments(raw, adjustments) });
});

// Перекинуть часть активного (не в холде/заморозке) баланса с одной площадки
// на другую — например "$1000 на Skinbux не в холде, вывожу их в Crypto".
// Это тоже просто цифры в наших поправках, никакого реального вывода денег
// не происходит — только чтобы дашборд отражал, что деньги теперь "лежат"
// в другом месте.
app.post("/api/balances/transfer", async (req, res) => {
  const { fromSource, toSource, amount } = req.body || {};
  const amt = Number(amount);
  if (!Number.isFinite(amt) || amt <= 0) {
    return res.status(400).json({ ok: false, error: "Некорректная сумма" });
  }
  if (!fromSource || !toSource || fromSource === toSource) {
    return res.status(400).json({ ok: false, error: "Некорректные площадки" });
  }

  const raw = trades.computeBalances(req.session.username, config.sources);
  const merged = balanceAdjustments.applyAdjustments(raw, balanceAdjustments.getAdjustments(req.session.username));

  const fromActive = merged[fromSource]?.active ?? 0;
  if (amt > fromActive) {
    return res.status(400).json({ ok: false, error: `На ${fromSource} нет столько на активном балансе (доступно $${fromActive.toFixed(2)})` });
  }

  const rawFromActive = raw[fromSource]?.active ?? 0;
  const rawToActive = raw[toSource]?.active ?? 0;
  const toActive = merged[toSource]?.active ?? 0;

  // CSFloat и Skinbux читаются из API: списание там произойдёт само, когда деньги
  // реально уйдут. Поправку по нему не сохраняем, иначе она будет вычитаться
  // из живого баланса каждый раз.
  if (!(["csfloat", "skinbux"].includes(fromSource) && req.session.username === SITE_OWNER)) {
    balanceAdjustments.setAdjustment(req.session.username, fromSource, "active", fromActive - amt, rawFromActive);
  }
  balanceAdjustments.setAdjustment(req.session.username, toSource, "active", toActive + amt, rawToActive);

  res.json({ ok: true, balances: await balancesFor(req.session.username) });
});

app.post("/api/trades", (req, res) => {
  try {
    const trade = trades.addTrade({
      ...req.body,
      owner: req.session.username,
      rows: cache.rows,
      sourcesConfig: config.sources,
    });
    res.json({ ok: true, trade });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// ---- Капитал и прибыль инвесторов (capital.js, capitalBank.js) ----
// Вся страница /capital и её роуты — только для владельца: тут балансы
// инвесторов и личные траты, чужим аккаунтам в панели этого видеть незачем.
app.get("/capital", requireCapitalAccess, (req, res) => {
  res.sendFile(path.join(__dirname, "public", "capital.html"));
});

// Банк на сейчас + предварительный расчёт периода. refresh=1 — перечитать
// инвентарь Steam мимо кеша.
// Банк для страницы "Капитал" и для закрытия периода — один и тот же сбор,
// иначе кнопка записала бы не то число, что ты проверил глазами (так и было:
// закрытие собирало банк без балансов площадок и "мне должны").
async function collectOwnerBank(state, { refresh = false } = {}) {
  return capitalBank.collectBank({
    state,
    rows: cache.rows,
    config,
    // Банк — это бизнес владельца, а не того, кто смотрит страницу: у
    // инвестора своего трекера сделок нет, и инвентарь посчитался бы нулём.
    owner: SITE_OWNER,
    // Те же самые карточки, что в My Trades: один источник чисел на два
    // экрана, иначе они рано или поздно разойдутся.
    balances: await balancesFor(SITE_OWNER),
    owedToMe: debts.totalOwed(SITE_OWNER).total,
    refresh,
  });
}

app.get("/api/capital", requireCapitalAccess, async (req, res) => {
  try {
    const state = capital.load();
    const bank = await collectOwnerBank(state, { refresh: req.query.refresh === "1" });
    const preview = capital.previewPeriod(state, bank.total);

    if (isInvestor(req)) {
      // Банк инвестору — с разбивкой по площадкам, но без нашей кухни: ни
      // сверки с инвентарём Steam, ни чьих-то имён в долгах. Чужие деньги на
      // счетах (клиентские выплаты и расчёты с партнёрами) идут одной
      // безымянной строкой — иначе сумма не сходилась бы с банком.
      const you = state.participants.find((p) => p.login && p.login === req.session.username) || null;
      const investorBank = {
        inventory: bank.inventory,
        money: bank.money,
        moneyTotal: bank.moneyTotal,
        owedToMe: bank.owedToMe,
        liabilities: { total: bank.liabilities.total },
        leftoverDebt: bank.leftoverDebt,
        assets: bank.assets,
        total: bank.total,
        collectedAt: bank.collectedAt,
        errors: [],
      };
      // Инвестору — банк, доли и история прибыли. Личные траты владельца в
      // расчёте участвуют (из-за них падает банк), но суммы и записи о них
      // чужих денег не касаются и наружу не идут.
      return res.json({
        ok: true,
        investor: true,
        you: you ? { id: you.id, name: you.name } : null,
        state: {
          participants: state.participants,
          managerFeePct: state.managerFeePct,
          periods: state.periods.slice(-12).map(({ movements, personalSpend, personalIncome, ...p }) => p),
        },
        bank: investorBank,
        preview: {
          openingTotal: preview.openingTotal,
          bankTotal: preview.bankTotal,
          profit: preview.profit,
          investorsProfit: preview.investorsProfit,
          managerFeePct: preview.managerFeePct,
          closingTotal: preview.closingTotal,
          mismatch: preview.mismatch,
          rows: preview.rows.map(({ personalSpend, personalIncome, ...r }) => r),
        },
        pricesReady: cache.rows.length > 0,
      });
    }

    res.json({
      ok: true,
      state: { ...state, periods: state.periods.slice(-12) },
      bank,
      preview,
      pricesReady: cache.rows.length > 0,
    });
  } catch (err) {
    console.error("[capital] Ошибка:", err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Прибыль за выбранный отрезок — по дневной истории закрытий. Доступна и
// инвестору: ради неё всё и затевалось.
app.get("/api/capital/history", requireCapitalAccess, (req, res) => {
  try {
    res.json({ ok: true, ...capital.profitBetween({ from: req.query.from, to: req.query.to }) });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post("/api/capital/participants", requireSiteOwner, (req, res) => {
  try {
    capital.setParticipants(req.body?.participants);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post("/api/capital/settings", requireSiteOwner, (req, res) => {
  try {
    capital.setSettings(req.body || {});
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post("/api/capital/movement", requireSiteOwner, (req, res) => {
  try {
    capital.addMovement(req.body || {});
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.delete("/api/capital/movement/:id", requireSiteOwner, (req, res) => {
  try {
    capital.deleteMovement(req.params.id);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// Закрытие периода: банк собирается заново прямо здесь, а не берётся из
// того, что прислал браузер — иначе прибыль зависела бы от того, как давно
// открыта страница.
app.post("/api/capital/close", requireSiteOwner, async (req, res) => {
  try {
    const state = capital.load();
    const bank = await collectOwnerBank(state);
    if (!cache.rows.length) return res.status(400).json({ ok: false, error: "цены ещё не загружены" });
    if (bank.errors.length) {
      console.error("[capital] Период не закрыт, банк собран не полностью:", bank.errors.join("; "));
      return res.status(400).json({ ok: false, error: `Банк собран не полностью: ${bank.errors.join("; ")}` });
    }
    const period = capital.closePeriod(bank.total, bank, { note: req.body?.note });
    console.log(`[capital] Период закрыт: банк $${period.bankTotal}, прибыль $${period.profit}`);
    res.json({ ok: true, period });
  } catch (err) {
    console.error("[capital] Период не закрыт:", err.message);
    res.status(400).json({ ok: false, error: err.message });
  }
});

// Отменить последний расчёт — когда банк в нём оказался неверным. Балансы
// участников возвращаются к его началу (capital.undoLastPeriod).
app.post("/api/capital/undo-last", requireSiteOwner, (req, res) => {
  try {
    const period = capital.undoLastPeriod();
    res.json({ ok: true, undone: { closedAt: period.closedAt, bankTotal: period.bankTotal, profit: period.profit } });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// Импорт продаж: закрывает в трекере позиции, проданные с нашего аккаунта
// (skinbuxSalesImport.planSales). Площадка только отдаёт список продаж —
// сопоставление с позициями, float'ы и закрытие общие для всех.
//   Skinbux — продажи клиентов и друга через сайт пропускаются: они учтены
//   отдельно, и предметы там не наши.
//   CSFloat — наши проданные лоты; float продажи CSFloat отдаёт сам, так что
//   из одинаковых скинов позиция находится точно.
async function handleSalesImport(req, res, { source, tag, loadSales }) {
  try {
    const sales = await loadSales(req.body?.days);

    // Инвентарь нужен, чтобы выбрать из одинаковых скинов проданный: float
    // того, что ещё лежит, виден здесь (tradeFloats.js). force — кэш минутной
    // давности тут вреден, предмет мог уйти только что. Если инвентарь не
    // ответил, импорт не ломаем: откатываемся на FIFO и говорим об этом.
    let inventory = null;
    let inventoryError = null;
    try {
      ({ inventory } = await ownerInventoryForFloats());
    } catch (err) {
      inventoryError = err.message;
    }

    // Заодно дополняем float'ы позиций, где их не вписывали руками (youpin,
    // cs.money): в предпросмотре это видно сразу, а записываем только при
    // подтверждении — dryRun ничего не меняет.
    // С расчётными полями: isLocked говорит, что предмета нет в инвентаре не
    // потому, что он продан, а потому, что он под защитой сделки.
    const rawTrades = trades.listTrades({ owner: req.session.username, rows: cache.rows, config });
    const fill = tradeFloats.planFill(rawTrades, inventory);
    const plan = skinbuxSalesImport.planSales({
      sales,
      rawTrades: tradeFloats.applyFillInMemory(rawTrades, fill.assignments),
      days: req.body?.days,
      inventory,
      source,
      feeRate: config.sources[source]?.sellFee || 0,
    });
    const floats = { filled: fill.assignments.length, ambiguous: fill.ambiguous, error: inventoryError };

    if (req.body?.dryRun) return res.json({ ok: true, dryRun: true, floats, ...plan });

    const filled = trades.setFloatMany(req.session.username, fill.assignments);

    // Цены покупки, поправленные прямо в предпросмотре: записываем их ДО
    // закрытия позиций, иначе прибыль посчиталась бы по старой цене.
    const edited = [];
    for (const [holdingId, value] of Object.entries(req.body?.buyPrices || {})) {
      try {
        trades.setBuyPrice(holdingId, req.session.username, value);
        edited.push(holdingId);
      } catch (err) {
        console.error(`[${tag}] Цена покупки ${holdingId}: ${err.message}`);
      }
    }

    const { closed, failed } = skinbuxSalesImport.applyImport(plan, {
      owner: req.session.username,
      sourcesConfig: config.sources,
    });
    res.json({ ok: true, closed, failed, editedPrices: edited.length, floats: { ...floats, filled }, ...plan });
  } catch (err) {
    console.error(`[${tag}] Ошибка:`, err.message);
    res.status(400).json({ ok: false, error: err.message });
  }
}

app.post("/api/trades/import/skinbux", requireSiteOwner, (req, res) =>
  handleSalesImport(req, res, {
    source: "skinbux",
    tag: "skinbux-import",
    loadSales: async () =>
      skinbuxSalesImport.salesFromSkinbux(await skinbuxAccount.fetchTransactions(process.env.SKINBUX_API_KEY), {
        journal: skinbuxSales.loadAll(),
        ownerSteamId: skinbuxSales.OWNER_STEAM_ID,
      }),
  })
);

app.post("/api/trades/import/csfloat-sales", requireSiteOwner, (req, res) =>
  handleSalesImport(req, res, {
    source: "csfloat",
    tag: "csfloat-sales-import",
    loadSales: async (days) => (await csfloatPurchases.fetchSales(process.env.CSFLOAT_API_KEY, { days })).sales,
  })
);

// Импорт покупок с CSFloat одной кнопкой (csfloatPurchases.js). Только для
// владельца: ключ CSFloat один на весь сайт — его, и чужой аккаунт в панели
// не должен затащить себе его сделки.
//
// dryRun — сначала показать, что найдено, и только потом писать: список
// приходит из недокументированного эндпоинта, и увидеть его глазами до
// записи полусотни строк дешевле, чем потом их удалять.
app.post("/api/trades/import/csfloat", requireSiteOwner, async (req, res) => {
  try {
    const { purchases, fetched, skipped, days, mode } = await csfloatPurchases.fetchPurchases(
      process.env.CSFLOAT_API_KEY,
      { days: req.body?.days, mode: req.body?.mode === "all" ? "all" : "purchased" }
    );
    const known = trades.listExternalIds(req.session.username);
    const fresh = purchases.filter((p) => !known.has(p.externalId));
    const summary = {
      fetched,
      skipped,
      days,
      mode,
      found: purchases.length,
      alreadyHave: purchases.length - fresh.length,
    };

    if (req.body?.dryRun) {
      return res.json({
        ok: true,
        dryRun: true,
        ...summary,
        items: fresh.map((p) => ({
          marketHashName: p.marketHashName,
          buyPrice: p.buyPrice,
          buyDate: p.buyDate,
          floatValue: p.floatValue,
          received: p.received,
        })),
      });
    }

    let added = 0;
    const failed = [];
    for (const p of fresh) {
      const { baseName, wear } = parseItemName(p.marketHashName);
      try {
        trades.addTrade({
          marketHashName: p.marketHashName,
          name: baseName,
          wear,
          buySource: "csfloat",
          buyPrice: p.buyPrice,
          buyDate: p.buyDate,
          unlockAt: p.unlockAt,
          owner: req.session.username,
          rows: cache.rows,
          sourcesConfig: config.sources,
          externalId: p.externalId,
          floatValue: p.floatValue,
          assetId: p.assetId,
        });
        added++;
      } catch (err) {
        failed.push(`${p.marketHashName}: ${err.message}`);
      }
    }
    res.json({ ok: true, added, failed, ...summary });
  } catch (err) {
    console.error("[csfloat-import] Ошибка:", err.message);
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post("/api/trades/:id/sell", (req, res) => {
  try {
    const trade = trades.sellTrade(req.params.id, req.session.username, req.body || {}, config.sources);
    res.json({ ok: true, trade });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post("/api/trades/:id/unlock-at", (req, res) => {
  try {
    const trade = trades.setUnlockAt(req.params.id, req.session.username, (req.body || {}).unlockAt || null);
    res.json({ ok: true, trade });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post("/api/trades/:id/buy-date", (req, res) => {
  try {
    const trade = trades.setBuyDate(req.params.id, req.session.username, (req.body || {}).buyDate);
    res.json({ ok: true, trade });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// ---- Долги в нашу сторону (debts.js) ----
// Единственные деньги, которых не видно ниоткуда: ни площадки, ни инвентарь
// про них не знают. Поэтому запись ручная, у каждого аккаунта панели своя.
app.get("/api/debts", (req, res) => {
  res.json({ ok: true, debts: debts.list(req.session.username), ...debts.totalOwed(req.session.username) });
});

app.post("/api/debts", (req, res) => {
  try {
    const debt = debts.add({ ...req.body, owner: req.session.username });
    res.json({ ok: true, debt, ...debts.totalOwed(req.session.username) });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post("/api/debts/:id/repaid", (req, res) => {
  try {
    const debt = debts.setRepaid(req.params.id, req.session.username, req.body?.repaid !== false);
    res.json({ ok: true, debt, ...debts.totalOwed(req.session.username) });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.delete("/api/debts/:id", (req, res) => {
  try {
    debts.remove(req.params.id, req.session.username);
    res.json({ ok: true, ...debts.totalOwed(req.session.username) });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// ---- Траты на бизнес (expenses.js) ----
// API, сервер, реклама. Запись ручная, у каждого аккаунта панели своя.
app.get("/api/expenses", (req, res) => {
  try {
    res.json({ ok: true, expenses: expenses.list(req.session.username) });
  } catch (err) {
    console.error("[expenses] Не прочитал траты:", err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/expenses", (req, res) => {
  try {
    res.json({ ok: true, expense: expenses.add({ ...req.body, owner: req.session.username }) });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.delete("/api/expenses/:id", (req, res) => {
  try {
    expenses.remove(req.params.id, req.session.username);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// ---- Балансы клиентов (только владелец) ----
// Что человек видит у себя в профиле, то и здесь: расчёт по журналу продаж
// плюс ручные поправки по Steam ID (customerBalances.js).
function customerBalanceRows() {
  const sales = skinbuxSales.loadAll();
  // Клиенты: кто входил в кабинет, кто что-то продавал через сайт и кому
  // уже ставили поправку. Свои и партнёрские аккаунты это не клиенты.
  const names = new Map();
  for (const sale of sales) {
    const id = String(sale.steamId || "");
    if (!id || skinbuxSales.OWN_STEAM_IDS.has(id)) continue;
    if (sale.customerName) names.set(id, sale.customerName);
    else if (!names.has(id)) names.set(id, null);
  }
  for (const c of customers.list()) {
    const id = String(c.steamId || "");
    if (!id || skinbuxSales.OWN_STEAM_IDS.has(id)) continue;
    names.set(id, c.displayName || names.get(id) || null);
  }
  for (const id of customerBalances.steamIds()) {
    if (!names.has(id)) names.set(id, null);
  }
  const purchaseTotals = skinbuxPurchases.totalsBySteamId();
  const topupTotals = cryptoTopups.totalsBySteamId();
  for (const id of [...Object.keys(purchaseTotals), ...Object.keys(topupTotals)]) {
    if (!names.has(id)) names.set(id, null);
  }

  return [...names.entries()]
    .map(([steamId, name]) => {
      const computed = skinbuxSales.computeBalance(steamId);
      const adjustment = customerBalances.totalsFor(steamId);
      const balance = customerBalanceOf(steamId);
      return {
        steamId,
        name,
        computed,
        adjustment,
        // Потрачено на скины с витрины: уже вычтено из balance.
        purchases: purchaseTotals[steamId] || 0,
        // Поповнено USDT: уже додано в balance.trade.
        topups: topupTotals[steamId] || 0,
        balance,
        total: round2(balance.available + balance.hold + balance.trade),
        entries: customerBalances.listFor(steamId),
      };
    })
    // Сверху те, у кого деньги на балансе: с ними и есть что решать.
    .sort((a, b) => b.total - a.total || String(a.name || "").localeCompare(String(b.name || "")));
}

app.get("/api/customer-balances", requireSiteOwner, (req, res) => {
  res.json({ ok: true, clients: customerBalanceRows() });
});

app.post("/api/customer-balances", requireSiteOwner, (req, res) => {
  try {
    const { steamId, amount, bucket, note, releaseDays, autoPayout } = req.body || {};
    const entry = customerBalances.add({ steamId, amount, bucket, note, releaseDays, autoPayout: !!autoPayout, by: req.session.username });
    res.json({ ok: true, entry, clients: customerBalanceRows() });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.delete("/api/customer-balances/:steamId/:entryId", requireSiteOwner, (req, res) => {
  try {
    customerBalances.remove(req.params.steamId, req.params.entryId);
    res.json({ ok: true, clients: customerBalanceRows() });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

/**
 * Инвентарь владельца для сверки по float: Skinbux плюс то, что видит CSFloat
 * (инвентарь и выставленные лоты) — Skinbux выставленные на CSFloat предметы
 * не показывает. CSFloat не ответил — работаем по одному Skinbux и пишем в лог.
 */
async function ownerInventoryForFloats() {
  const skinbux = await skinbuxInventory.fetchUserInventory(process.env.SKINBUX_API_KEY, skinbuxSales.OWNER_STEAM_ID, {
    force: true,
  });
  let extra = [];
  let csfloatError = null;
  try {
    extra = await csfloatAutoList.ownedItems(process.env.CSFLOAT_API_KEY);
  } catch (err) {
    csfloatError = err.message;
    console.warn("[inventory] CSFloat не прочитался, сверка только по Skinbux:", err.message);
  }
  const { items, added } = tradeFloats.mergeInventories(skinbux, extra);
  return { inventory: items, skinbuxCount: skinbux.length, csfloatAdded: added, csfloatError };
}

// Сверка открытых позиций с инвентарём: чего уже нет на аккаунте (продано
// мимо Skinbux — на Youpin, прямым трейдом). Ничего не закрывает: цену и дату
// продажи владелец вписывает сам, мы только показываем, что искать.
app.post("/api/trades/inventory-check", requireSiteOwner, async (req, res) => {
  try {
    const { inventory, skinbuxCount, csfloatAdded, csfloatError } = await ownerInventoryForFloats();
    // Сделки берём с расчётными полями: нужен isLocked. Предметы в трейд-бане
    // Skinbux в инвентаре не показывает вовсе, и без этой пометки все свежие
    // покупки с CSFloat выглядели бы проданными.
    const rawTrades = trades.listTrades({ owner: req.session.username, rows: cache.rows, config });
    const fill = tradeFloats.planFill(rawTrades, inventory);
    const filled = trades.setFloatMany(req.session.username, fill.assignments);

    const checked = tradeFloats.checkHoldings(tradeFloats.applyFillInMemory(rawTrades, fill.assignments), inventory);
    // Skinbux показує не всі предмети — перш ніж назвати позицію проданою,
    // звіряємось ще й з інвентарем самого Steam (tradeFloats.confirmWithSteam).
    let steamItems = null;
    let steamError = null;
    try {
      steamItems = await fetchInventory(skinbuxSales.OWNER_STEAM_ID, { force: true });
    } catch (err) {
      steamError = err.message;
      console.warn("[inventory-check] Steam-инвентарь не прочитался, сверка только по Skinbux:", err.message);
    }
    const report = tradeFloats.confirmWithSteam(checked, steamItems, rawTrades);
    res.json({
      ok: true,
      ...report,
      floatsFilled: filled,
      skinbuxCount,
      csfloatAdded,
      csfloatError,
      steamError,
      inventoryCount: inventory.length,
      inventoryWithFloat: inventory.filter((i) => i.float != null).length,
      checkedAt: new Date().toISOString(),
    });
  } catch (err) {
    console.error("[inventory-check] Ошибка:", err.message);
    res.status(400).json({ ok: false, error: err.message });
  }
});

// float предмета руками: пустая строка — стереть. Пригождается там, где float
// не приходит сам (youpin, cs.money) и подтянуть из инвентаря однозначно
// нельзя — например, когда одинаковых скинов на аккаунте несколько.
app.post("/api/trades/:id/float", (req, res) => {
  try {
    const trade = trades.setFloat(req.params.id, req.session.username, (req.body || {}).floatValue);
    res.json({ ok: true, trade });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// Сколько клиенту уже выплачено по ручной покупке (0 — ничего).
app.post("/api/trades/:id/client-paid", (req, res) => {
  try {
    const trade = trades.setClientPaid(req.params.id, req.session.username, (req.body || {}).clientPaid);
    res.json({ ok: true, trade });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// Своя цена позиции на витрине "Наші скіни" (пустая — вернуть расчёт).
app.post("/api/trades/:id/ask-price", (req, res) => {
  try {
    const trade = trades.setAskPrice(req.params.id, req.session.username, (req.body || {}).askPrice);
    res.json({ ok: true, trade });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.delete("/api/trades/:id", (req, res) => {
  try {
    trades.deleteTrade(req.params.id, req.session.username);
    res.json({ ok: true });
  } catch (err) {
    res.status(404).json({ ok: false, error: err.message });
  }
});

// Скриншот предмета — вызывается только владельцем сделки (req.session.username
// уже проверен auth-gate'ом выше, findOwnedTrade внутри setTradeImage
// дополнительно не даст прицепить фото к чужой сделке).
app.post("/api/trades/:id/image", (req, res) => {
  upload.single("image")(req, res, (uploadErr) => {
    if (uploadErr) return res.status(400).json({ ok: false, error: uploadErr.message });
    if (!req.file) return res.status(400).json({ ok: false, error: "Файл не получен" });

    try {
      const imagePath = `/uploads/skins/${req.file.filename}`;
      const trade = trades.setTradeImage(req.params.id, req.session.username, imagePath);
      res.json({ ok: true, trade });
    } catch (err) {
      fs.unlink(req.file.path, () => {}); // не оставляем файл-сироту при ошибке
      res.status(400).json({ ok: false, error: err.message });
    }
  });
});

function parseBool(value, fallback) {
  if (value === undefined) return !!fallback;
  return value === "true" || value === "1";
}

function parseNullableFloat(value, fallback) {
  if (value === undefined) return fallback ?? null;
  if (value === "" || value === "null") return null;
  const n = parseFloat(value);
  return Number.isNaN(n) ? null : n;
}

// ---- Історія цін (priceHistory.js) ----
// Знімок о :50 щогодини — з останніх цін у cache. Ціни старші 40 хвилин
// (оновлення впало) не пишемо: краще дірка на графіку, ніж стара ціна під
// новою годиною. Стиснення старих точок — раз на добу о 03:10 UTC, далеко
// від :50, щоб не переписувати файли, у які саме дописуємо.
function schedulePriceHistory() {
  const cfg = () => ({ enabled: true, minUsd: 5, ...(config.priceHistory || {}) });
  let busy = false;
  let compactedDay = null;
  setInterval(async () => {
    if (busy || !cfg().enabled) return;
    const now = new Date();
    busy = true;
    try {
      const fresh = cache.updatedAt && Date.now() - new Date(cache.updatedAt).getTime() < 40 * 60 * 1000;
      if (now.getMinutes() >= 50 && fresh && cache.rows.length) {
        const n = await priceHistory.record(cache.rows, { minUsd: cfg().minUsd });
        if (n) console.log(`[price-history] Записав ${n} предметів`);
      }
      const day = now.toISOString().slice(0, 10);
      if (now.getUTCHours() === 3 && now.getUTCMinutes() >= 10 && compactedDay !== day) {
        compactedDay = day;
        const n = await priceHistory.compact();
        if (n) console.log(`[price-history] Стиснув старі точки: ${n} файлів`);
      }
    } catch (err) {
      console.error("[price-history]", err.message);
    } finally {
      busy = false;
    }
  }, 60 * 1000);
}

const PRICE_HISTORY_RANGES = { "24h": 1, "7d": 7, "30d": 30, "90d": 90, all: null };
app.get("/api/price-history", async (req, res) => {
  const name = String(req.query.name || "");
  if (!name) return res.status(400).json({ ok: false, error: "NO_NAME" });
  const range = Object.hasOwn(PRICE_HISTORY_RANGES, req.query.range) ? req.query.range : "7d";
  const days = PRICE_HISTORY_RANGES[range];
  const fromSec = days ? Math.floor(Date.now() / 1000) - days * 86400 : 0;
  try {
    const points = await priceHistory.read(name, { fromSec });
    const row = cache.rows.find((r) => r.marketHashName === name);
    res.json({ ok: true, name, range, keys: priceHistory.KEYS, points, linkName: row?.linkName || null });
  } catch (err) {
    console.error("[price-history] read:", err.message);
    res.status(500).json({ ok: false, error: "FAILED" });
  }
});

app.listen(PORT, async () => {
  console.log(`CS2 price dashboard: http://localhost:${PORT}`);
  await refreshPrices(); // первая загрузка сразу при старте
  const intervalMs = (config.refreshIntervalMinutes || 5) * 60 * 1000;
  setInterval(refreshPrices, intervalMs);

  if (config.csfloatBidScan?.enabled) {
    runScheduledCsfloatBidScan(); // первый скан сразу после первой загрузки цен
    const scanIntervalMs = (config.csfloatBidScan.intervalHours || 12) * 60 * 60 * 1000;
    setInterval(runScheduledCsfloatBidScan, scanIntervalMs);
  }

  scheduleSalesWatch();
  schedulePriceHistory();

  // Покупки з вітрини: статус трейду Skinbux раз на хвилину (повернення
  // грошей клієнту, якщо трейд не відбувся — skinbuxPurchases.js).
  let purchaseSyncRunning = false;
  setInterval(async () => {
    if (purchaseSyncRunning) return;
    purchaseSyncRunning = true;
    try {
      await skinbuxPurchases.sync({ notify: (text) => sendOwnerMessage(text, payoutBotCredentials()) });
      // Виводи клієнтів за кнопкою: статус і повернення, якщо Skinbux відмовив.
      await cryptoPayouts.syncClientWithdrawals({ config, notify: (text) => sendOwnerMessage(text, payoutBotCredentials()) });
    } catch (err) {
      console.error("[skinbux-buy] sync:", err.message);
    } finally {
      purchaseSyncRunning = false;
    }
  }, 60 * 1000);

  // Поповнення USDT: нові перекази на депозитну адресу раз на хвилину.
  // Помилки мережі (RPC/TronGrid лежить) — у лог; власнику пишемо, лише
  // якщо не виходить годину поспіль: короткі збої публічних API — норма.
  if (cryptoTopups.enabledNetworks(cryptoTopups.settings(config), { withPaused: true }).length) {
    let topupRunning = false;
    let topupFailingSince = null;
    let topupAlerted = false;
    setInterval(async () => {
      if (topupRunning) return;
      topupRunning = true;
      try {
        const r = await cryptoTopups.scan(config, {
          notify: (text) => sendOwnerMessage(text, payoutBotCredentials()),
          // Звірка: доступний баланс Skinbux і що за цей час пішло на покупки.
          getAvailableCents: async () => Math.round((await skinbuxAccount.fetchBalance(process.env.SKINBUX_API_KEY)).available * 100),
          spentCentsBetween: (from, to) => skinbuxPurchases.spentCentsBetween(from, to),
        });
        if (r.errors.length) {
          console.error("[topup] scan:", r.errors.join(" | "));
          topupFailingSince = topupFailingSince || Date.now();
          if (!topupAlerted && Date.now() - topupFailingSince > 60 * 60 * 1000) {
            topupAlerted = true;
            sendOwnerMessage(`⚠️ Пополнения USDT: не могу прочитать сеть уже час — ${r.errors.join(" | ")}`, payoutBotCredentials()).catch(() => {});
          }
        } else {
          topupFailingSince = null;
          topupAlerted = false;
        }
      } catch (err) {
        console.error("[topup] scan:", err.message);
      } finally {
        topupRunning = false;
      }
    }, 60 * 1000);
    console.log("[topup] Включено.");
  }

  // on — только новые лоты; all — и выставленные руками тоже.
  if (["on", "all"].includes(process.env.CSFLOAT_AUTOLIST)) {
    runScheduledCsfloatAutoList(); // первый проход сразу после первой загрузки цен
    const autoListMs = csfloatAutoList.settings(config).intervalHours * 60 * 60 * 1000;
    setInterval(runScheduledCsfloatAutoList, autoListMs);
    console.log("[csfloat-autolist] Включено.");
  }

  // Снятие лотов CSFloat, предметов которых уже нет на аккаунте — независимо
  // от автовыставления: ручные лоты тоже.
  const goneMinutes = Number(csfloatAutoList.settings(config).goneCheckMinutes) || 0;
  if (process.env.CSFLOAT_API_KEY && goneMinutes > 0) {
    let goneRunning = false;
    const tick = async () => {
      if (goneRunning) return;
      goneRunning = true;
      try {
        await runCsfloatDelistGone();
      } finally {
        goneRunning = false;
      }
    };
    setTimeout(tick, 60 * 1000);
    setInterval(tick, goneMinutes * 60 * 1000);
    console.log(`[csfloat-gone] Включено: раз в ${goneMinutes} мин.`);
  }

  // Боты: csf_bargains берёт лоты CSFloat из live-опроса бота арбитража,
  // sell-бот советует, где и почём продать мой инвентарь из My Trades.
  const bargainHooks = startTelegramBargainBot(() => cache.rows, config);
  startTelegramArbBot(() => cache.rows, config, { liveHooks: bargainHooks });
  startTelegramSellBot(() => cache.rows, config);
});

// Корректно закрываем headless-браузер (если открывался) при остановке сервера,
// чтобы не оставался висящий процесс Chrome.
process.on("SIGINT", async () => {
  console.log("\n[*] Останавливаюсь...");
  // Спершу сесії: щоб після рестарту ніхто не вилетів із сайту.
  sessionStore.flushSync();
  await closeBrowser().catch(() => {});
  process.exit(0);
});
