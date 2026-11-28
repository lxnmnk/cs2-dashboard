// Права частина шапки: баланс клієнта і сам профіль.
//
// Баланс показуємо на всіх сторінках (елемент #navBalance), а профіль — лише
// там, де є #navProfile: у кабінеті замість нього стоїть accountPill зі своєю
// поведінкою (клік відкриває "Мої угоди", поруч вихід), тому дублювати його
// тут не треба. Тексти й мовні адреси задаються через window.NAV_CONFIG.
// Картинки скінів зі Steam: CDN community.akamai.steamstatic.com часом дає
// 404 на рідкісні предмети (за хвилину той самий адрес уже 200), і в
// каталозі лишалась бита рамка. Тоді беремо ту саму картинку з дзеркала
// Steam на Cloudflare, а якщо і там нема — ховаємо зображення, без рамки.
(function steamImageFallback() {
  const AKAMAI = "community.akamai.steamstatic.com";
  const MIRROR = "community.cloudflare.steamstatic.com";
  function fix(img) {
    if (!(img instanceof HTMLImageElement)) return;
    const src = img.currentSrc || img.src || "";
    if (src.includes(AKAMAI)) img.src = src.replace(AKAMAI, MIRROR);
    else if (src.includes(MIRROR)) img.style.visibility = "hidden";
  }
  document.addEventListener("error", (e) => fix(e.target), true);
  // Ті, що впали ще до завантаження цього скрипта.
  for (const img of document.images) if (img.complete && img.naturalWidth === 0 && img.src) fix(img);
})();

const NAV_T = window.NAV_CONFIG || {};
const navProfileEl = document.getElementById("navProfile");
const navBalanceEl = document.getElementById("navBalance");

// Підписи, які зʼявились після того, як NAV_CONFIG уже стояв на десятку
// сторінок у трьох мовах: сторінка може їх не задавати, тоді беремо переклад
// за мовою самої сторінки, а не лишаємо порожній підпис.
const NAV_FALLBACKS = {
  tradeTitle: {
    uk: "Trade-баланс: можна витратити на наші скіни просто зараз",
    ru: "Trade-баланс: можно потратить на наши скины прямо сейчас",
    en: "Trade balance: spend it on our skins right now",
  },
};

function navText(key) {
  if (NAV_T[key]) return NAV_T[key];
  const lang = (document.documentElement.lang || "uk").slice(0, 2);
  const byLang = NAV_FALLBACKS[key] || {};
  return byLang[lang] || byLang.uk || "";
}

function escapeHtml(s) {
  return (s || "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])
  );
}

// Викликається й ззовні (account-inventory.js), коли після продажу гроші
// лягли в холд — щоб шапка не показувала старий баланс до перезавантаження.
function refreshNavBalance() {
  return fetch("/api/account/me")
    .then((r) => r.json())
    .then((data) => {
      if (navProfileEl) {
        navProfileEl.innerHTML = data.customer
          // Аватар веде у профіль: там і угоди, і баланс, і посилання на
          // обмін. Адреса — з accountUrl тієї ж мовної версії.
          ? `<a class="nav-profile-user" href="${escapeHtml((NAV_T.accountUrl || "/account").replace("/account", "/profile"))}">
               <img src="${escapeHtml(data.customer.avatar || "")}" alt="" />
               <span>${escapeHtml(data.customer.displayName)}</span>
             </a>`
          : `<a class="btn-small" href="${escapeHtml(NAV_T.loginUrl)}">${escapeHtml(NAV_T.signInLabel)}</a>`;
      }

      // Баланс — це гроші за вже завершені продажі, які ми ще не виплатили.
      // Гривні рахує сервер за курсом з config.json, щоб не тримати його копію
      // в кожній мовній версії сторінки.
      if (navBalanceEl && data.customer && data.balance) {
        const { available, hold, trade } = data.balance;
        // Валюту обирає людина перемикачем у шапці (currency.js) — раніше тут
        // завжди стояли обидві суми, і тепер це сперечалося б із її вибором.
        const money = (usd) => (window.fmtPrice ? window.fmtPrice(usd) : "$" + Number(usd || 0).toFixed(2));
        // Гроші в холді показуємо окремим рядком: без цього клієнт після
        // успішного продажу бачив у шапці $0.00 і не розумів, чи все дійшло.
        const holdLine = hold
          ? `<span class="nav-balance-hold" title="${escapeHtml(NAV_T.holdTitle || "")}">+${money(hold)}</span>`
          : "";
        // Trade-баланс — гроші за сторону клієнта в обміні. Витрачаються лише
        // на наші скіни, тому ведуть не в кабінет, а в сам обмін.
        const tradeLine = trade
          ? `<span class="nav-balance-trade" title="${escapeHtml(navText("tradeTitle"))}">🔄 ${money(trade)}</span>`
          : "";
        // Клік по балансу — поповнення (профіль, вкладка "Поповнити"): так
        // вирішив власник. Адреса профілю — з accountUrl тієї ж мовної версії.
        const topupUrl = `${(NAV_T.accountUrl || "/account").replace("/account", "/profile")}?tab=topup`;
        navBalanceEl.innerHTML = `
          <a class="nav-balance" href="${escapeHtml(topupUrl)}" title="${escapeHtml(NAV_T.balanceTitle || "")}">
            <span class="nav-balance-usd">${money(available)}</span>
            ${holdLine}
            ${tradeLine}
          </a>`;
      }
    })
    // Шапка не має ламатись через неможливість дізнатись профіль чи баланс —
    // у найгіршому випадку її права частина просто лишиться порожньою.
    .catch(() => {});
}
window.refreshNavBalance = refreshNavBalance;
refreshNavBalance();

// Если вход через Steam не удался (Steam не ответил или вход отменили), сервер
// возвращает с ?login=failed. Раньше человек просто снова видел кнопку "Войти"
// и думал, что сайт завис, — теперь говорим прямо.
(function showLoginFailed() {
  const params = new URLSearchParams(location.search);
  if (params.get("login") !== "failed") return;

  const texts = {
    uk: "Не вдалося увійти через Steam — Steam не відповів або вхід скасовано. Спробуй ще раз.",
    ru: "Не удалось войти через Steam — Steam не ответил или вход отменён. Попробуй ещё раз.",
    en: "Couldn't sign in with Steam — Steam didn't respond or the sign-in was cancelled. Please try again.",
  };
  const lang = (document.documentElement.lang || "uk").slice(0, 2);

  const bar = document.createElement("div");
  bar.className = "login-failed-bar";
  bar.textContent = texts[lang] || texts.uk;
  bar.addEventListener("click", () => bar.remove());
  document.body.prepend(bar);
  setTimeout(() => bar.remove(), 12000);

  // Убираем пометку из адреса, чтобы при обновлении страницы сообщение не
  // появлялось снова.
  params.delete("login");
  const query = params.toString();
  history.replaceState(null, "", location.pathname + (query ? "?" + query : "") + location.hash);
})();


// На телефоні панель фільтрів згорнута (quote.css, "Телефон") — заголовок
// "Фільтри" розгортає її. Одним обробником на документ: панелі на різних
// сторінках малюються різним кодом і інколи вже після завантаження.
document.addEventListener("click", (e) => {
  const title = e.target.closest(".filters-panel .filters-head h3");
  if (title) title.closest(".filters-panel").classList.toggle("is-open");
});

// Підказки data-tip (наприклад, що таке Instant): одна плаваюча бульбашка на
// сторінку, з position: fixed — щоб її не обрізали контейнери з overflow:
// hidden (перемикач Instant / P2P). Миша — при наведенні, клавіатура — при
// фокусі, телефон — при дотику (зникає за кілька секунд або від дотику поруч).
(function dataTipTooltips() {
  let bubble = null;
  let owner = null;
  let hideTimer = 0;
  function show(el) {
    const text = el.getAttribute("data-tip");
    if (!text) return;
    if (!bubble) {
      bubble = document.createElement("div");
      bubble.className = "data-tip-bubble";
      bubble.setAttribute("role", "tooltip");
      document.body.appendChild(bubble);
    }
    owner = el;
    bubble.textContent = text;
    bubble.classList.add("is-on");
    const r = el.getBoundingClientRect();
    const b = bubble.getBoundingClientRect();
    const left = Math.max(8, Math.min(r.left + r.width / 2 - b.width / 2, window.innerWidth - b.width - 8));
    const above = r.top - b.height - 8;
    bubble.style.left = `${left}px`;
    bubble.style.top = `${above >= 8 ? above : r.bottom + 8}px`;
  }
  function hide() {
    clearTimeout(hideTimer);
    owner = null;
    bubble?.classList.remove("is-on");
  }
  document.addEventListener("pointerover", (e) => {
    if (e.pointerType === "touch") return;
    const el = e.target.closest?.("[data-tip]");
    if (el && el !== owner) show(el);
  });
  document.addEventListener("pointerout", (e) => {
    if (e.pointerType === "touch" || !owner) return;
    if (!owner.contains(e.relatedTarget)) hide();
  });
  document.addEventListener("focusin", (e) => {
    const el = e.target.closest?.("[data-tip]");
    if (el) show(el);
  });
  document.addEventListener("focusout", hide);
  document.addEventListener("pointerdown", (e) => {
    const el = e.target.closest?.("[data-tip]");
    if (e.pointerType !== "touch" || !el) return hide();
    show(el);
    clearTimeout(hideTimer);
    hideTimer = setTimeout(hide, 4000);
  });
  window.addEventListener("scroll", hide, { passive: true });
})();
