// Скины, уже проданные в другом месте, но ещё лежащие на аккаунте.
//
// Предпродажа на Youpin (预售): скин продан, а отдаётся покупателю только
// после холда. Всё это время он в инвентаре, и автовыставление CSFloat видит
// его как свободный: выставит, его купят — продажа сорвётся, штраф. Сверка
// "предмета нет в инвентаре" (csfloatAutoList.delistGone) тут не спасает —
// предмет на месте.
//
// Поэтому список по флоту (флот у скина свой и не меняется при передаче):
// csfloatAutoList не выставляет такие скины, а delistGone снимает их лоты на
// CSFloat — и свои, и выставленные руками. Записи старше KEEP_DAYS удаляются
// сами: к этому времени скин давно отдан.
//
// Запуск (на сервере):
//   node csfloatReserved.js list
//   node csfloatReserved.js add 0.3511069715023041 "Sport Gloves | Scarlet Shamagh (FT)" [заметка]
//   node csfloatReserved.js remove 0.3511069715023041
const fs = require("fs");
const path = require("path");

const FILE = path.join(__dirname, "csfloatReserved.json");
const KEEP_DAYS = 30;
const EPS = 1e-6;

function load() {
  try {
    const list = JSON.parse(fs.readFileSync(FILE, "utf8"));
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function save(list) {
  const tmp = FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2));
  fs.renameSync(tmp, FILE);
}

function fresh(list, now = Date.now()) {
  return list.filter((r) => now - new Date(r.addedAt).getTime() < KEEP_DAYS * 86400 * 1000);
}

/** Запись для этого флота или null. */
function find(floatValue, list = fresh(load())) {
  const f = Number(floatValue);
  if (floatValue == null || !Number.isFinite(f)) return null;
  return list.find((r) => Math.abs(Number(r.float) - f) < EPS) || null;
}

/** Добавить записи [{ float, name, note }]; уже известные флоты не дублируются. */
function add(entries, now = new Date()) {
  const list = fresh(load(), now.getTime());
  let added = 0;
  for (const e of entries) {
    const f = Number(e.float);
    if (!(f >= 0 && f <= 1)) throw new Error(`плохой флот: ${e.float}`);
    if (find(f, list)) continue;
    list.push({ float: f, name: String(e.name || "?"), note: e.note ? String(e.note) : null, addedAt: now.toISOString() });
    added++;
  }
  save(list);
  return added;
}

function remove(floatValue) {
  const list = load();
  const left = list.filter((r) => Math.abs(Number(r.float) - Number(floatValue)) >= EPS);
  save(left);
  return list.length - left.length;
}

module.exports = { load, find, add, remove, FILE, KEEP_DAYS };

if (require.main === module) {
  const [cmd, a, b, c] = process.argv.slice(2);
  if (cmd === "add") {
    console.log(add([{ float: a, name: b, note: c }]) ? "добавлен" : "уже был в списке");
  } else if (cmd === "remove") {
    console.log(`удалено: ${remove(a)}`);
  } else {
    const list = fresh(load());
    for (const r of list) console.log(`${r.float}  ${r.name}${r.note ? `  (${r.note})` : ""}  · с ${r.addedAt.slice(0, 10)}`);
    console.log(`всего: ${list.length}`);
  }
}
