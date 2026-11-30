// Траты на бизнес: API, сервер, реклама, домен и прочее, что не покупка
// скинов. Трекер сделок знает только купил/продал, поэтому его прибыль
// выходит больше настоящей — здесь то, что надо из неё вычесть.
//
// В капитал (capital.js) эти записи НЕ идут: там прибыль — рост банка, а
// потраченные деньги из банка уже ушли. Вычесть ещё раз — посчитать дважды.
//
// Запись ручная, у каждого аккаунта панели своя (owner). Файл expenses.json —
// живые данные, на сервер поверх не заливать.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const FILE = path.join(__dirname, "expenses.json");

function loadAll() {
  let raw;
  try {
    raw = fs.readFileSync(FILE, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return []; // первая запись ещё не сделана
    throw err;
  }
  // Битый файл — ошибка, а не пустой список: иначе следующая запись стёрла
  // бы всю историю.
  return JSON.parse(raw);
}

function saveAll(list) {
  fs.writeFileSync(FILE, JSON.stringify(list, null, 2));
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

/** День без времени: "2026-11-30". Часовой пояс тогда не сдвинет дату. */
function parseDay(date) {
  const day = String(date || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error("Укажи дату");
  const d = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== day) throw new Error("Такой даты нет");
  return day;
}

/** Траты владельца, свежие сверху. */
function list(owner) {
  return loadAll()
    .filter((e) => e.owner === owner)
    .sort((a, b) => b.date.localeCompare(a.date) || b.createdAt.localeCompare(a.createdAt));
}

function add({ owner, category, amount, date, note }) {
  if (!owner) throw new Error("owner обязателен");
  const name = String(category || "").trim();
  if (!name) throw new Error("Укажи, на что потратил");
  if (name.length > 40) throw new Error("Категория слишком длинная");

  const value = round2(amount);
  if (!Number.isFinite(Number(amount)) || value <= 0) throw new Error("Сумма должна быть положительным числом");

  const all = loadAll();
  const expense = {
    id: crypto.randomUUID(),
    owner,
    category: name,
    amount: value,
    date: parseDay(date),
    note: String(note || "").trim().slice(0, 200),
    createdAt: new Date().toISOString(),
  };
  all.push(expense);
  saveAll(all);
  return expense;
}

function remove(id, owner) {
  const all = loadAll();
  if (!all.some((e) => e.id === id && e.owner === owner)) throw new Error("Запись не найдена");
  saveAll(all.filter((e) => e.id !== id));
}

module.exports = { list, add, remove };
