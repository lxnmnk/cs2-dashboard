// Зробити клієнта партнером реферальної програми: видати йому конкретний код
// і свій бонус другу (замість звичайних +1%). Код у кабінеті видно одразу,
// навіть якщо людина ще нічого нам не продавала.
//
//   node referral-partner.js <steamId64> <код> <бонус другу, %>
//   node referral-partner.js 76561199570737519 emptue 4
//
// Запускати на сервері в /root/cs2-dashboard. Рестарт не потрібен: дані
// читаються з referrals.json при кожному запиті. Якщо такий код уже є як
// партнерський промокод — спершу видали його в панелі промокодів.
const referrals = require("./referrals");

const [steamId, code, bonus] = process.argv.slice(2);
if (!/^7656\d{13}$/.test(steamId || "") || !code || !bonus) {
  console.error("Використання: node referral-partner.js <steamId64> <код> <бонус другу, %>");
  process.exit(1);
}
try {
  console.log("Готово:", referrals.setPartner(steamId, code, bonus));
} catch (err) {
  console.error("Помилка:", err.message);
  process.exit(1);
}
