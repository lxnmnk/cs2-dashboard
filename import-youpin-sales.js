// Импорт продаж с Youpin в трекер сделок по флоту.
//
// Youpin не отдаёт историю продаж через API (см. переписку про их внутренний
// API), поэтому список снят со скриншотов "出售记录 / 已完成" руками. Зато
// флот там показан полностью — а флот и есть надёжный ключ: названия на
// Youpin китайские, два одинаковых ножа отличаются только им.
//
// Скрипт ничего не пишет без --apply: сначала показывает, что и с чем
// сопоставилось, и только потом закрывает позиции.
//
// Запуск (на сервере, там лежит настоящий trades.json):
//   node import-youpin-sales.js --rate 7.15            // показать, не менять
//   node import-youpin-sales.js --rate 7.15 --fee 2    // с комиссией площадки
//   node import-youpin-sales.js --rate 7.15 --apply    // записать
//   node import-youpin-sales.js --rate 7.15 --hold 7   // деньги в холде 7 дней
//
// --rate — сколько юаней в долларе. Трекер считает всё в долларах, а Youpin
// платит в юанях; курс знает только владелец (он зависит от того, как и
// когда выводились деньги), поэтому параметр обязательный.
const trades = require("./trades");

const OWNER = process.env.TRADES_OWNER || "lxnmnk";
const FLOAT_EPS = 1e-6;

// Продажи со скриншотов: флот, цена в юанях, время заказа и название, как
// оно подписано на Youpin. Название — только для сверки глазами: сопоставляем
// по флоту, на него опечатка в переводе не влияет.
const SALES = [
  { float: 0.1285888850688934, cny: 1697.5, soldAt: "2026-10-10T14:19:44", name: "★ Flip Knife | Crimson Web (MW)", cn: "折叠刀（★）| 深红之网" },
  { float: 0.1283525824546814, cny: 1505.0, soldAt: "2026-10-10T12:12:14", name: "★ Bayonet | Blue Steel (MW)", cn: "刺刀（★）| 蓝钢" },
  { float: 0.0625938326120377, cny: 2668.5, soldAt: "2026-10-09T18:15:15", name: "AK-47 | Case Hardened (FN)", cn: "AK-47 | 表面淬火" },
  { float: 0.1157256141304969, cny: 449.5, soldAt: "2026-10-09T13:25:23", name: "StatTrak™ M4A4 | ? (MW)", cn: "M4A4（StatTrak™）| 反冲精英" },

  { float: 0.1377593576908111, cny: 724.0, soldAt: "2026-10-18T00:22:10", name: "StatTrak™ AWP | Hyper Beast (MW)", cn: "AWP（StatTrak™）| 暴怒野兽" },
  { float: 0.1197489872574806, cny: 788.9, soldAt: "2026-10-11T20:04:31", name: "★ Ursus Knife | Case Hardened (MW)", cn: "熊刀（★）| 表面淬火" },
  { float: 0.2216612994670868, cny: 838.5, soldAt: "2026-10-10T23:32:06", name: "★ Flip Knife | Black Laminate (FT)", cn: "折叠刀（★）| 黑色层压板" },
  { float: 0.0326595194637775, cny: 3713.5, soldAt: "2026-10-10T20:07:31", name: "★ M9 Bayonet | Tiger Tooth (FN)", cn: "M9 刺刀（★）| 虎牙" },

  { float: 0.3127617537975311, cny: 205.45, soldAt: "2026-10-18T02:58:54", name: "Desert Eagle | Printstream (FT)", cn: "沙漠之鹰 | 印花集" },
  { float: 0.338134378194809, cny: 183.3, soldAt: "2026-10-18T02:44:27", name: "M4A4 | Neo-Noir (FT)", cn: "M4A4 | 黑色魅影" },
  { float: 0.5246633291244507, cny: 581.5, soldAt: "2026-10-18T02:25:57", name: "AK-47 | The Empress (BS)", cn: "AK-47 | 皇后" },
  { float: 0.2259500324726105, cny: 3639.5, soldAt: "2026-10-18T02:23:49", name: "★ Butterfly Knife | Black Laminate (FT)", cn: "蝴蝶刀（★）| 黑色层压板" },

  { float: 0.6349183917045593, cny: 242.0, soldAt: "2026-10-18T07:55:20", name: "★ Survival Knife | Rust Coat (BS)", cn: "求生匕首（★）| 外表生锈" },
  { float: 0.465388685464859, cny: 649.49, soldAt: "2026-10-18T07:22:03", name: "M4A1-S | Hyper Beast (BS)", cn: "M4A1消音版 | 暴怒野兽" },
  { float: 0.3481298387050629, cny: 183.3, soldAt: "2026-10-18T06:57:46", name: "M4A4 | Neo-Noir (FT)", cn: "M4A4 | 黑色魅影" },
  { float: 0.1171528622508049, cny: 295.0, soldAt: "2026-10-18T06:52:49", name: "M4A4 | ? (MW)", cn: "M4A4 | 反冲精英" },

  { float: 0.2255140990001884, cny: 198.79, soldAt: "2026-10-18T10:41:39", name: "StatTrak™ M4A4 | Neo-Noir (FT)", cn: "M4A4（StatTrak™）| 黑色魅影" },
  { float: 0.2784444689750671, cny: 180.49, soldAt: "2026-10-18T10:32:36", name: "M4A4 | Neo-Noir (FT)", cn: "M4A4 | 黑色魅影" },
  { float: 0.1194885298609734, cny: 340.18, soldAt: "2026-10-18T10:19:18", name: "USP-S | Printstream (MW)", cn: "USP 消音版 | 印花集" },
  { float: 0.131305143237114, cny: 340.18, soldAt: "2026-10-18T10:19:01", name: "USP-S | Printstream (MW)", cn: "USP 消音版 | 印花集" },

  { float: 0.1281113177537918, cny: 375.5, soldAt: "2026-10-18T13:35:11", name: "★ Kukri Knife | Stained (MW)", cn: "廓尔喀刀（★）| 人工染色" },
  { float: 0.3386396169662476, cny: 267.0, soldAt: "2026-10-18T13:24:18", name: "★ Broken Fang Gloves | Needle Point (FT)", cn: "狂牙手套（★）| 针尖" },
  { float: 0.3262555599212646, cny: 669.5, soldAt: "2026-10-18T12:09:46", name: "★ Skeleton Knife | Forest DDPAT (FT)", cn: "骷髅匕首（★）| 森林 DDPAT" },
  { float: 0.2252521514892578, cny: 255.5, soldAt: "2026-10-18T11:28:02", name: "★ Navaja Knife | Ultraviolet (FT)", cn: "折刀（★）| 致命紫罗兰" },

  { float: 0.013853594660759, cny: 545.5, soldAt: "2026-10-18T10:16:31", name: "★ Shadow Daggers | Gamma Doppler (FN) Phase 1", cn: "暗影双匕（★）| 伽玛多普勒" },
  { float: 0.6477757096290588, cny: 161.4, soldAt: "2026-10-18T10:14:03", name: "M4A4 | Neo-Noir (BS)", cn: "M4A4 | 黑色魅影" },
  { float: 0.1611234098672867, cny: 216.0, soldAt: "2026-10-18T09:59:06", name: "★ Shadow Daggers | Bright Water (FT)", cn: "暗影双匕（★）| 澄澈之水" },
  { float: 0.1358852088451385, cny: 252.99, soldAt: "2026-10-18T08:19:30", name: "AWP | Neo-Noir (MW)", cn: "AWP | 黑色魅影" },

  // --- вторая пачка скриншотов: 08-09.10 ---
  { float: 0.3394696116447449, cny: 774.5, soldAt: "2026-10-08T01:28:36", name: "M4A1-S | Hyper Beast (FT)", cn: "M4A1消音版 | 暴怒野兽" },
  { float: 0.0308950878679752, cny: 1049.0, soldAt: "2026-10-08T01:22:44", name: "M4A1-S | ? (FN), fade 96.5%", cn: "M4A1消音版 | 渐变之色" },
  { float: 0.1155628934502602, cny: 763.0, soldAt: "2026-10-08T01:17:07", name: "MAC-10 | Neon Rider (MW)", cn: "MAC-10 | 霓虹骑士" },
  { float: 0.1959762722253799, cny: 195.5, soldAt: "2026-10-08T01:16:44", name: "M4A4 | Neo-Noir (FT)", cn: "M4A4 | 黑色魅影" },

  { float: 0.1197829023003578, cny: 1889.5, soldAt: "2026-10-09T02:02:56", name: "★ Talon Knife | Damascus Steel (MW)", cn: "锯齿爪刀（★）| 大马士革钢" },
  { float: 0.1615714728832245, cny: 452.5, soldAt: "2026-10-08T15:35:22", name: "★ Classic Knife | Urban Masked (FT)", cn: "海豹短刀（★）| 都市伪装" },
  { float: 0.0686034634709358, cny: 1063.99, soldAt: "2026-10-08T06:45:29", name: "Glock-18 | Neo-Noir (FN)", cn: "格洛克 18 型 | 黑色魅影" },
  { float: 0.2808093428611755, cny: 26.89, soldAt: "2026-10-08T06:42:58", name: "UMP-45 | Neo-Noir (FT)", cn: "UMP-45 | 黑色魅影" },

  { float: 0.1207750886678696, cny: 208.96, soldAt: "2026-10-09T08:05:15", name: "AWP | Chrome Cannon (MW)", cn: "AWP | 镀铬大炮" },
  { float: 0.2090659588575363, cny: 241.95, soldAt: "2026-10-09T07:49:09", name: "AWP | Neo-Noir (FT)", cn: "AWP | 黑色魅影" },
  { float: 0.575280487537384, cny: 161.38, soldAt: "2026-10-09T06:55:07", name: "M4A4 | Temukau (BS)", cn: "M4A4 | 反冲精英" },

  // --- третья пачка скриншотов: 18-19.10 ---
  { float: 0.0625025629997253, cny: 257.85, soldAt: "2026-10-19T14:52:38", name: "★ Shadow Daggers | Bright Water (FN)", cn: "暗影双匕（★）| 澄澈之水" },
  { float: 0.1259768903255463, cny: 38.4, soldAt: "2026-10-19T14:21:12", name: "AK-47 | ? (MW)", cn: "AK-47 | 午夜层压板" },
  { float: 0.3584056794643402, cny: 335.0, soldAt: "2026-10-19T13:35:17", name: "★ Moto Gloves | Turtle (FT)", cn: "摩托手套（★）| 玳瑁" },
  { float: 0.2451740354299545, cny: 196.76, soldAt: "2026-10-19T12:31:47", name: "StatTrak™ M4A4 | Neo-Noir (FT)", cn: "M4A4（StatTrak™）| 黑色魅影" },
  { float: 0.1226486414670944, cny: 48.3, soldAt: "2026-10-19T13:16:16", name: "Desert Eagle | Mecha Industries (MW)", cn: "沙漠之鹰 | 机械工业" },
  { float: 0.1169273853302002, cny: 290.0, soldAt: "2026-10-19T13:05:22", name: "M4A4 | Temukau (MW)", cn: "M4A4 | 反冲精英" },
  { float: 0.105718769133091, cny: 59.18, soldAt: "2026-10-19T12:37:31", name: "P90 | ? (MW)", cn: "P90 | 美杜莎之视" },
  { float: 0.126557007431984, cny: 723.0, soldAt: "2026-10-19T11:48:43", name: "StatTrak™ AWP | Hyper Beast (MW)", cn: "AWP（StatTrak™）| 暴怒野兽" },
  { float: 0.0952870398759842, cny: 2982.0, soldAt: "2026-10-19T11:37:01", name: "★ Talon Knife | Case Hardened (MW)", cn: "锯齿爪刀（★）| 表面淬火" },
  { float: 0.3679559230804443, cny: 267.0, soldAt: "2026-10-19T02:24:53", name: "★ Broken Fang Gloves | Needle Point (FT)", cn: "狂牙手套（★）| 针尖" },
  { float: 0.2853803336620331, cny: 178.1, soldAt: "2026-10-18T14:14:51", name: "M4A4 | Temukau (FT)", cn: "M4A4 | 反冲精英" },
  { float: 0.1695018261671066, cny: 650.98, soldAt: "2026-10-18T13:56:08", name: "★ Flip Knife | Safari Mesh (FT)", cn: "折叠刀（★）| 狩猎网格" },
  { float: 0.0995782613754273, cny: 2647.99, soldAt: "2026-10-18T21:19:26", name: "★ Talon Knife | Blue Steel (MW)", cn: "锯齿爪刀（★）| 蓝钢" },
  { float: 0.0317849405109882, cny: 7293.0, soldAt: "2026-10-18T16:33:30", name: "★ Karambit | Doppler (FN) Phase 3", cn: "爪子刀（★）| 多普勒" },

  // --- четвёртая пачка скриншотов: 19-20.10 (холд 7 дней — запускать с --hold 7) ---
  { float: 0.1002929285168648, cny: 355.4, soldAt: "2026-10-20T21:37:13", name: "StatTrak™ Desert Eagle | Kumicho Dragon (MW)", cn: "沙漠之鹰（StatTrak™）| 大佬龙" },
  { float: 0.1251879781484604, cny: 344.5, soldAt: "2026-10-20T16:46:10", name: "USP-S | Printstream (MW)", cn: "USP 消音版 | 印花集" },
  { float: 0.1361593455076218, cny: 1211.91, soldAt: "2026-10-20T16:18:42", name: "★ Skeleton Knife | Damascus Steel (MW)", cn: "骷髅匕首（★）| 大马士革钢" },
  { float: 0.4032002091407776, cny: 171.0, soldAt: "2026-10-20T12:49:17", name: "M4A4 | Neo-Noir (WW)", cn: "M4A4 | 黑色魅影" },
  { float: 0.3933994174003601, cny: 171.0, soldAt: "2026-10-20T12:43:35", name: "M4A4 | Neo-Noir (WW)", cn: "M4A4 | 黑色魅影" },
  { float: 0.1173418313264847, cny: 1133.91, soldAt: "2026-10-20T11:31:36", name: "★ Skeleton Knife | Stained (MW)", cn: "骷髅匕首（★）| 人工染色" },
  { float: 0.2042149603366852, cny: 720.0, soldAt: "2026-10-20T11:15:21", name: "★ Flip Knife | Bright Water (FT)", cn: "折叠刀（★）| 澄澈之水" },
  { float: 0.0259439703077078, cny: 661.99, soldAt: "2026-10-20T10:46:35", name: "★ Navaja Knife | Doppler (FN) Phase 3", cn: "折刀（★）| 多普勒" },
  { float: 0.3926778137683868, cny: 744.41, soldAt: "2026-10-20T07:57:51", name: "★ Nomad Knife | Blue Steel (WW)", cn: "流浪者匕首（★）| 蓝钢" },
  { float: 0.3832095563411713, cny: 971.41, soldAt: "2026-10-19T22:35:42", name: "★ Classic Knife | Crimson Web (WW)", cn: "海豹短刀（★）| 深红之网" },
  { float: 0.3575927317142487, cny: 2027.91, soldAt: "2026-10-19T20:02:19", name: "★ Talon Knife | Crimson Web (FT)", cn: "锯齿爪刀（★）| 深红之网" },

  // --- пятая пачка скриншотов: 25-28.10 (холд 7 дней — запускать с --hold 7) ---
  { float: 0.0699418410658836, cny: 1886.5, soldAt: "2026-10-28T15:26:13", name: "AK-47 | ? (FN)", cn: "AK-47 | 怪兽在B" },
  { float: 0.3941841125488281, cny: 307.2, soldAt: "2026-10-27T23:57:28", name: "AK-47 | Neon Rider (WW)", cn: "AK-47 | 霓虹骑士" },
  { float: 0.1338101625442505, cny: 274.5, soldAt: "2026-10-26T12:38:48", name: "Desert Eagle | Printstream (MW)", cn: "沙漠之鹰 | 印花集" },
  { float: 0.464197039604187, cny: 223.86, soldAt: "2026-10-26T05:51:36", name: "★ Shadow Daggers | Rust Coat (BS)", cn: "暗影双匕（★）| 外表生锈" },
  { float: 0.3835349977016449, cny: 182.88, soldAt: "2026-10-25T12:20:57", name: "M4A4 | Temukau (WW)", cn: "M4A4 | 反冲精英" },
  { float: 0.2671283781528473, cny: 184.0, soldAt: "2026-10-25T12:03:25", name: "M4A4 | Temukau (FT)", cn: "M4A4 | 反冲精英" },
  { float: 0.2417432367801666, cny: 184.0, soldAt: "2026-10-25T11:28:48", name: "M4A4 | Temukau (FT)", cn: "M4A4 | 反冲精英" },
  { float: 0.2650815546512604, cny: 402.0, soldAt: "2026-10-25T10:57:05", name: "★ Bowie Knife | Stained (FT)", cn: "鲍伊猎刀（★）| 人工染色" },
  { float: 0.2861312627792358, cny: 192.5, soldAt: "2026-10-25T10:40:44", name: "M4A4 | Neo-Noir (FT)", cn: "M4A4 | 黑色魅影" },
  { float: 0.1355136930942535, cny: 291.5, soldAt: "2026-10-25T10:37:06", name: "M4A4 | Temukau (MW)", cn: "M4A4 | 反冲精英" },
  { float: 0.5222278237342834, cny: 166.5, soldAt: "2026-10-25T10:35:32", name: "M4A4 | Temukau (BS)", cn: "M4A4 | 反冲精英" },
  { float: 0.1375677138566971, cny: 343.8, soldAt: "2026-10-25T10:08:40", name: "USP-S | Printstream (MW)", cn: "USP 消音版 | 印花集" },

  // --- шестая пачка скриншотов: 29.10-08.11 (холд 7 дней — запускать с --hold 7) ---
  { float: 0.4389395415782928, cny: 179.98, soldAt: "2026-11-08T13:20:15", name: "M4A4 | Temukau (WW)", cn: "M4A4 | 反冲精英" },
  { float: 0.3574755787849426, cny: 182.5, soldAt: "2026-11-08T12:38:45", name: "M4A4 | Temukau (FT)", cn: "M4A4 | 反冲精英" },
  { float: 0.342382401227951, cny: 182.5, soldAt: "2026-11-08T12:36:28", name: "M4A4 | Temukau (FT)", cn: "M4A4 | 反冲精英" },
  // время на скриншоте обрезано — между 12:04 и 12:36
  { float: 0.3461871445178985, cny: 182.5, soldAt: "2026-11-08T12:30:24", name: "M4A4 | Temukau (FT)", cn: "M4A4 | 反冲精英" },
  { float: 0.3393398225307464, cny: 182.5, soldAt: "2026-11-08T12:04:06", name: "M4A4 | Temukau (FT)", cn: "M4A4 | 反冲精英" },
  { float: 0.3141471147537231, cny: 609.75, soldAt: "2026-11-08T09:42:14", name: "USP-S | Neo-Noir (FT)", cn: "USP 消音版 | 黑色魅影" },
  { float: 0.2772764861583709, cny: 182.5, soldAt: "2026-11-07T19:44:00", name: "M4A4 | Temukau (FT)", cn: "M4A4 | 反冲精英" },
  { float: 0.2314687967300415, cny: 182.5, soldAt: "2026-11-07T14:36:50", name: "M4A4 | Temukau (FT)", cn: "M4A4 | 反冲精英" },
  { float: 0.3182981014251709, cny: 192.75, soldAt: "2026-11-07T13:42:00", name: "StatTrak™ M4A4 | Temukau (FT)", cn: "M4A4（StatTrak™）| 反冲精英" },
  { float: 0.3182092905044555, cny: 182.5, soldAt: "2026-11-07T13:04:36", name: "M4A4 | Temukau (FT)", cn: "M4A4 | 反冲精英" },
  { float: 0.4498510360717773, cny: 214.5, soldAt: "2026-11-07T09:50:25", name: "USP-S | Printstream (WW)", cn: "USP 消音版 | 印花集" },
  { float: 0.3814075887203216, cny: 214.5, soldAt: "2026-11-07T09:50:14", name: "USP-S | Printstream (WW)", cn: "USP 消音版 | 印花集" },
  { float: 0.381619930267334, cny: 214.5, soldAt: "2026-11-07T09:50:05", name: "USP-S | Printstream (WW)", cn: "USP 消音版 | 印花集" },
  { float: 0.2272263020277023, cny: 113.37, soldAt: "2026-11-07T09:28:47", name: "Galil AR | Rainbow Spoon (FT)", cn: "加利尔 AR | 彩虹勺" },
  { float: 0.4483590126037597, cny: 603.5, soldAt: "2026-11-07T09:01:57", name: "AK-47 | The Empress (WW)", cn: "AK-47 | 皇后" },
  { float: 0.4141548275947571, cny: 603.5, soldAt: "2026-11-07T08:59:50", name: "AK-47 | The Empress (WW)", cn: "AK-47 | 皇后" },
  { float: 0.284428209066391, cny: 184.1, soldAt: "2026-11-07T07:49:52", name: "M4A4 | Neo-Noir (FT)", cn: "M4A4 | 黑色魅影" },
  { float: 0.2738930284976959, cny: 182.5, soldAt: "2026-11-06T22:36:24", name: "M4A4 | Temukau (FT)", cn: "M4A4 | 反冲精英" },
  { float: 0.3165423572063446, cny: 182.5, soldAt: "2026-11-06T22:15:44", name: "M4A4 | Temukau (FT)", cn: "M4A4 | 反冲精英" },
  { float: 0.2800569236278534, cny: 182.5, soldAt: "2026-11-06T22:07:49", name: "M4A4 | Temukau (FT)", cn: "M4A4 | 反冲精英" },
  { float: 0.280070036649704, cny: 182.5, soldAt: "2026-11-06T22:07:46", name: "M4A4 | Temukau (FT)", cn: "M4A4 | 反冲精英" },
  { float: 0.3252006471157074, cny: 182.5, soldAt: "2026-11-06T21:29:52", name: "M4A4 | Temukau (FT)", cn: "M4A4 | 反冲精英" },
  { float: 0.3291914463043213, cny: 182.5, soldAt: "2026-11-06T21:29:49", name: "M4A4 | Temukau (FT)", cn: "M4A4 | 反冲精英" },
  { float: 0.3088202178478241, cny: 182.5, soldAt: "2026-11-06T21:29:46", name: "M4A4 | Temukau (FT)", cn: "M4A4 | 反冲精英" },
  { float: 0.2463378757238388, cny: 182.5, soldAt: "2026-11-06T21:23:09", name: "M4A4 | Temukau (FT)", cn: "M4A4 | 反冲精英" },
  { float: 0.2851831614971161, cny: 182.5, soldAt: "2026-11-06T21:12:20", name: "M4A4 | Temukau (FT)", cn: "M4A4 | 反冲精英" },
  { float: 0.476478099822998, cny: 161.2, soldAt: "2026-10-29T15:13:42", name: "M4A4 | Temukau (BS)", cn: "M4A4 | 反冲精英" },
  { float: 0.4381257891654968, cny: 243.0, soldAt: "2026-10-29T12:55:27", name: "AWP | Printstream (WW)", cn: "AWP | 印花集" },
  // --- седьмая пачка скриншотов: 26.11-02.12 (холд 7 дней — запускать с --hold 7) ---
  // fee — комиссия Youpin этой продажи в %: у 预售 (предпродажа, скин отдаётся
  // после холда) — 1% ("交易服务费" в выписке), у обычной продажи — 0.
  { float: 0.06722228974103928, cny: 400.0, soldAt: "2026-11-26T12:15:41", fee: 1, name: "M4A4 | Temukau (FN)", cn: "M4A4 | 反冲精英" },
  { float: 0.05722842738032341, cny: 735.0, soldAt: "2026-11-26T11:56:29", fee: 1, name: "AK-47 | Bloodsport (FN)", cn: "AK-47 | 血腥运动" },
  { float: 0.09531699866056442, cny: 220.0, soldAt: "2026-11-26T11:44:33", fee: 1, name: "Desert Eagle | Printstream (MW)", cn: "沙漠之鹰 | 印花集" },
  { float: 0.15367183089256287, cny: 216.79, soldAt: "2026-11-26T10:57:38", fee: 1, name: "M4A1-S | Vaporwave (FT)", cn: "M4A1消音版 | 蒸汽波" },

  { float: 0.1381167471408844, cny: 1955.0, soldAt: "2026-11-26T16:26:10", fee: 1, name: "★ Sport Gloves | Omega (MW)", cn: "运动手套（★）| 欧米伽" },
  { float: 0.32123178243637085, cny: 333.0, soldAt: "2026-11-26T15:35:15", fee: 1, name: "AK-47 | B the Monster (FT)", cn: "AK-47 | 怪兽在B" },
  { float: 0.2581612765789032, cny: 2950.0, soldAt: "2026-11-26T13:18:32", fee: 1, name: "★ Butterfly Knife | Black Laminate (FT)", cn: "蝴蝶刀（★）| 黑色层压板" },
  { float: 0.06929780542850494, cny: 262.0, soldAt: "2026-11-26T12:17:54", fee: 1, name: "AWP | Neo-Noir (FN)", cn: "AWP | 黑色魅影" },

  { float: 0.30007752776145935, cny: 148.0, soldAt: "2026-11-27T11:34:56", fee: 1, name: "M4A4 | Temukau (FT)", cn: "M4A4 | 反冲精英" },
  { float: 0.06749705970287323, cny: 460.0, soldAt: "2026-11-26T22:12:18", fee: 1, name: "USP-S | Printstream (FN)", cn: "USP 消音版 | 印花集" },
  { float: 0.1360839605331421, cny: 220.0, soldAt: "2026-11-26T19:08:16", fee: 1, name: "Desert Eagle | Printstream (MW)", cn: "沙漠之鹰 | 印花集" },
  { float: 0.1827923208475113, cny: 297.65, soldAt: "2026-11-26T18:31:55", fee: 1, name: "★ Hydra Gloves | Case Hardened (FT)", cn: "九头蛇手套（★）| 表面淬火" },

  { float: 0.3592117428779602, cny: 192.0, soldAt: "2026-11-27T15:17:47", fee: 1, name: "★ Hand Wraps | Arboreal (FT)", cn: "裹手（★）| 森林色调" },
  { float: 0.36683857440948486, cny: 182.0, soldAt: "2026-11-27T13:32:06", fee: 1, name: "USP-S | Printstream (FT)", cn: "USP 消音版 | 印花集" },
  { float: 0.3036498725414276, cny: 770.0, soldAt: "2026-11-27T12:13:30", fee: 1, name: "★ Sport Gloves | Scarlet Shamagh (FT)", cn: "运动手套（★）| 猩红头巾" },
  { float: 0.2756553292274475, cny: 184.0, soldAt: "2026-11-27T11:41:28", fee: 1, name: "USP-S | Printstream (FT)", cn: "USP 消音版 | 印花集" },

  { float: 0.2314082682132721, cny: 155.0, soldAt: "2026-11-28T20:22:47", fee: 1, name: "M4A4 | Neo-Noir (FT)", cn: "M4A4 | 黑色魅影" },
  { float: 0.3823327422142029, cny: 539.5, soldAt: "2026-11-28T10:32:53", fee: 0, name: "★ Driver Gloves | ? (WW)", cn: "驾驶手套（★）| 针织手套" },
  { float: 0.05441123247146606, cny: 1894.18, soldAt: "2026-11-27T16:56:23", fee: 1, name: "M4A1-S | Printstream (FN)", cn: "M4A1消音版 | 印花集" },
  { float: 0.06477241963148117, cny: 1510.0, soldAt: "2026-11-27T16:30:01", fee: 1, name: "AK-47 | B the Monster (FN)", cn: "AK-47 | 怪兽在B" },

  { float: 0.36145642399787903, cny: 2170.0, soldAt: "2026-12-02T19:16:04", fee: 0, name: "★ Sport Gloves | ? (FT)", cn: "运动手套（★）| 隐知" },
  { float: 0.27499204874038696, cny: 3030.0, soldAt: "2026-12-02T10:46:38", fee: 1, name: "★ Karambit | Black Laminate (FT)", cn: "爪子刀（★）| 黑色层压板" },
  { float: 0.13907462358474731, cny: 1587.0, soldAt: "2026-11-30T13:40:36", fee: 0, name: "★ Specialist Gloves | ? (MW)", cn: "专业手套（★）| 日芒" },
  { float: 0.4235527217388153, cny: 347.5, soldAt: "2026-11-28T21:29:49", fee: 0, name: "★ Hydra Gloves | Case Hardened (WW)", cn: "九头蛇手套（★）| 表面淬火" },

  // --- восьмая пачка: 已完成 на 03.12 — отданные предпродажи 26-27.11 и обычные продажи (курс 6.66, --hold 7) ---
  { float: 0.25758394598960876, cny: 182.0, soldAt: "2026-11-26T10:59:26", fee: 1, name: "USP-S | Printstream (FT)", cn: "USP 消音版 | 印花集" },
  { float: 0.33759286999702454, cny: 1488.0, soldAt: "2026-11-26T10:55:25", fee: 1, name: "★ Sport Gloves | Slingshot (FT)", cn: "运动手套（★）| 弹弓" },
  { float: 0.06848056614398956, cny: 1230.0, soldAt: "2026-11-17T19:55:05", fee: 0, name: "M4A4 | ? (FN)", cn: "M4A4 | 吞天巨蛇" },

  { float: 0.3232184648513794, cny: 800.0, soldAt: "2026-11-26T11:27:14", fee: 1, name: "M4A1-S | Printstream (FT)", cn: "M4A1消音版 | 印花集" },

  { float: 0.34509533643722534, cny: 810.0, soldAt: "2026-11-26T13:57:36", fee: 1, name: "★ Sport Gloves | Omega (FT)", cn: "运动手套（★）| 欧米伽" },
  { float: 0.3511069715023041, cny: 765.0, soldAt: "2026-11-26T13:31:10", fee: 1, name: "★ Sport Gloves | Scarlet Shamagh (FT)", cn: "运动手套（★）| 猩红头巾" },

  { float: 0.04700436815619469, cny: 780.0, soldAt: "2026-11-26T16:08:37", fee: 1, name: "AWP | Printstream (FN)", cn: "AWP | 印花集" },
  { float: 0.3509995341300964, cny: 174.0, soldAt: "2026-11-26T15:13:28", fee: 1, name: "Desert Eagle | Printstream (FT)", cn: "沙漠之鹰 | 印花集" },
  { float: 0.3299697637557983, cny: 174.0, soldAt: "2026-11-26T14:27:02", fee: 1, name: "Desert Eagle | Printstream (FT)", cn: "沙漠之鹰 | 印花集" },

  { float: 0.346354216337204, cny: 335.0, soldAt: "2026-11-26T17:47:14", fee: 1, name: "AK-47 | B the Monster (FT)", cn: "AK-47 | 怪兽在B" },
  { float: 0.3140774667263031, cny: 400.0, soldAt: "2026-11-26T16:20:30", fee: 1, name: "★ Hand Wraps | Overprint (FT)", cn: "裹手（★）| 套印" },
  { float: 0.3456272780895233, cny: 335.0, soldAt: "2026-11-26T16:19:15", fee: 1, name: "AK-47 | B the Monster (FT)", cn: "AK-47 | 怪兽在B" },

  { float: 0.2880707085132599, cny: 182.0, soldAt: "2026-11-26T18:56:26", fee: 1, name: "USP-S | Printstream (FT)", cn: "USP 消音版 | 印花集" },
  { float: 0.1371503323316574, cny: 220.0, soldAt: "2026-11-26T18:15:41", fee: 1, name: "Desert Eagle | Printstream (MW)", cn: "沙漠之鹰 | 印花集" },

  { float: 0.3309832811355591, cny: 218.0, soldAt: "2026-11-27T09:41:45", fee: 1, name: "AWP | Printstream (FT)", cn: "AWP | 印花集" },
  { float: 0.2262139618396759, cny: 150.0, soldAt: "2026-11-27T09:26:43", fee: 1, name: "M4A4 | Temukau (FT)", cn: "M4A4 | 反冲精英" },
  { float: 0.3406924605369568, cny: 182.0, soldAt: "2026-11-27T00:30:46", fee: 1, name: "USP-S | Printstream (FT)", cn: "USP 消音版 | 印花集" },

  { float: 0.3377103209495544, cny: 148.0, soldAt: "2026-11-27T11:34:33", fee: 1, name: "M4A4 | Temukau (FT)", cn: "M4A4 | 反冲精英" },
  { float: 0.11305894702672958, cny: 1143.0, soldAt: "2026-11-27T11:25:52", fee: 1, name: "M4A1-S | Printstream (MW)", cn: "M4A1消音版 | 印花集" },
  { float: 0.27907702326774597, cny: 218.0, soldAt: "2026-11-27T10:14:25", fee: 1, name: "AWP | Printstream (FT)", cn: "AWP | 印花集" },

  { float: 0.10028936713933945, cny: 220.0, soldAt: "2026-11-27T13:21:51", fee: 1, name: "AWP | Neo-Noir (MW)", cn: "AWP | 黑色魅影" },
  { float: 0.06859643012285233, cny: 402.0, soldAt: "2026-11-27T12:23:28", fee: 1, name: "M4A4 | Temukau (FN)", cn: "M4A4 | 反冲精英" },

  { float: 0.21196910738945007, cny: 3228.0, soldAt: "2026-11-27T15:01:44", fee: 1, name: "★ Butterfly Knife | Damascus Steel (FT)", cn: "蝴蝶刀（★）| 大马士革钢" },
  { float: 0.12846270203590393, cny: 220.0, soldAt: "2026-11-27T14:53:18", fee: 1, name: "AWP | Neo-Noir (MW)", cn: "AWP | 黑色魅影" },

  { float: 0.3263833820819855, cny: 153.99, soldAt: "2026-12-02T22:03:34", fee: 0, name: "★ Driver Gloves | Racing Green (FT)", cn: "驾驶手套（★）| 墨绿色调" },
  { float: 0.3825223445892334, cny: 572.5, soldAt: "2026-12-02T21:33:03", fee: 0, name: "★ Specialist Gloves | ? (WW)", cn: "专业手套（★）| 老虎精英" },
  { float: 0.11644604802131653, cny: 290.5, soldAt: "2026-12-02T21:12:09", fee: 0, name: "USP-S | Printstream (MW)", cn: "USP 消音版 | 印花集" },

  { float: 0.3668641149997711, cny: 780.0, soldAt: "2026-12-02T09:05:42", fee: 1, name: "★ Sport Gloves | ? (FT)", cn: "运动手套（★）| 寒霜" },
];

function arg(name) {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : null;
}

const rate = Number(arg("rate"));
const feePercent = Number(arg("fee") || 0);
// Холд денег на Youpin. Без ключа — общее правило площадки из config.json
// (90% сразу, 10% зависает); с ним — вся сумма ждёт столько дней.
const holdRaw = arg("hold");
const holdDays = holdRaw == null ? null : Number(holdRaw);
const apply = process.argv.includes("--apply");

if (!Number.isFinite(rate) || rate <= 0) {
  console.error("Нужен курс: --rate 7.15 (сколько юаней в долларе)");
  process.exit(1);
}
if (holdDays != null && !(Number.isInteger(holdDays) && holdDays >= 0 && holdDays <= 365)) {
  console.error("--hold — целое число дней от 0 до 365");
  process.exit(1);
}
if (!Number.isFinite(feePercent) || feePercent < 0 || feePercent > 50) {
  console.error("--fee — проценты от 0 до 50");
  process.exit(1);
}

// fee у продажи (sale.fee) важнее общего --fee: у 预售 комиссия 1%, у обычной 0.
function usd(cny, fee = feePercent) {
  return Math.round(((cny * (1 - fee / 100)) / rate) * 100) / 100;
}

const all = trades.listRawTrades(OWNER);
const holdings = all.filter((t) => t.status === "holding");
// Продажи, уже закрытые раньше — этим скриптом или руками в панели. Список
// скриншотов дополняется, и без этого прежние записи каждый раз попадали бы
// в "не нашлось". Площадку сравниваем нестрого: руками её подписывают и
// "Youpin898", и "youpin 898", и через поле "Other".
const isYoupin = (value) =>
  String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "")
    .startsWith("youpin");
const alreadySold = all.filter((t) => t.status === "sold" && isYoupin(t.sellSource));

const matched = [];
const unmatched = [];
const already = [];
const ambiguous = [];
const taken = new Set();

const sameFloat = (t, value) => t.floatValue != null && Math.abs(Number(t.floatValue) - value) < FLOAT_EPS;

for (const sale of SALES) {
  const hits = holdings.filter((t) => sameFloat(t, sale.float) && !taken.has(t.id));
  if (hits.length > 1) {
    ambiguous.push({ sale, hits });
    continue;
  }
  if (hits.length === 1) {
    taken.add(hits[0].id);
    matched.push({ sale, trade: hits[0] });
    continue;
  }
  if (alreadySold.some((t) => sameFloat(t, sale.float))) already.push(sale);
  else unmatched.push(sale);
}

const money = (n) => `$${n.toFixed(2)}`;

console.log(`Владелец: ${OWNER} · открытых позиций: ${holdings.length} · продаж в списке: ${SALES.length}`);
console.log(
  `Курс: ${rate} ¥/$${feePercent ? ` · комиссия ${feePercent}%` : ""}` +
    ` · холд: ${holdDays == null ? "правило площадки" : `${holdDays} дн.`} · режим: ${apply ? "ЗАПИСЫВАЮ" : "вхолостую"}\n`
);

if (matched.length) {
  console.log(`Сопоставлено по флоту: ${matched.length}`);
  let bought = 0;
  let sold = 0;
  for (const { sale, trade } of matched) {
    const price = usd(sale.cny, sale.fee ?? feePercent);
    bought += Number(trade.buyPrice) || 0;
    sold += price;
    const profit = price - (Number(trade.buyPrice) || 0);
    console.log(
      `  ${trade.marketHashName.slice(0, 44).padEnd(45)} куплен ${money(Number(trade.buyPrice) || 0).padStart(9)}` +
        ` → ¥${String(sale.cny).padStart(8)} = ${money(price).padStart(9)}` +
        `  ${profit >= 0 ? "+" : ""}${profit.toFixed(2)}`
    );
  }
  console.log(`  ИТОГО: вложено ${money(bought)} · получено ${money(sold)} · ${sold - bought >= 0 ? "+" : ""}${(sold - bought).toFixed(2)}\n`);
}

if (already.length) {
  console.log(`Уже записаны прошлым запуском: ${already.length}\n`);
}

if (ambiguous.length) {
  console.log(`Несколько позиций с одним флотом (руками): ${ambiguous.length}`);
  for (const { sale, hits } of ambiguous) {
    console.log(`  ${sale.name} (${sale.float}) → ${hits.map((h) => h.id.slice(0, 8)).join(", ")}`);
  }
  console.log();
}

if (unmatched.length) {
  console.log(`Не нашлось в трекере: ${unmatched.length}`);
  for (const sale of unmatched) {
    console.log(`  ${sale.name.padEnd(45)} float ${sale.float} · ¥${sale.cny} · ${sale.soldAt.replace("T", " ")}`);
  }
  console.log("  (позиция продана не из трекера, флот не записан или продана раньше)\n");
}

if (!apply) {
  console.log("Это был холостой прогон. Чтобы записать — повтори команду с --apply");
  process.exit(0);
}

let saved = 0;
for (const { sale, trade } of matched) {
  try {
    trades.sellTrade(trade.id, OWNER, {
      sellSource: "youpin",
      sellPrice: usd(sale.cny, sale.fee ?? feePercent),
      sellDate: new Date(sale.soldAt).toISOString(),
      sellSide: "ask", // на Youpin мы выставляем лот, а не сдаём в чужой бид
      sellHoldDays: holdDays,
    });
    saved++;
  } catch (err) {
    console.error(`  ${trade.marketHashName}: ${err.message}`);
  }
}
console.log(`Записано продаж: ${saved} из ${matched.length}`);
