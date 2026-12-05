// Сесії у файлі, а не в пам'яті процесу.
//
// Стандартне сховище express-session (MemoryStore) живе в пам'яті: кожен
// деплой (pm2 restart) викидав із сайту всіх — клієнтів посеред кошика,
// власника з панелі. Тут ті самі сесії в пам'яті, але їх копія лежить у
// sessions.json і читається при старті.
//
// Пишемо не на кожен запит: зміни збираємо і скидаємо на диск раз на
// FLUSH_MS, атомарно (тимчасовий файл + rename), і ще раз синхронно при
// зупинці (flushSync із обробника SIGINT). touch (кожен запит продовжує
// строк сесії) на диск іде, лише коли строк зсунувся помітно — інакше файл
// переписувався б щокілька секунд без потреби.
//
// У файлі — ідентифікатори сесій, тобто фактично ключі входу: права 600,
// у git не потрапляє (.gitignore), express.static його не бачить (він
// роздає тільки public/). Це файл стану: на сервер його не заливаємо.
const fs = require("fs");

const FLUSH_MS = 2000;
const TOUCH_WRITE_MS = 60 * 60 * 1000;
const PRUNE_MS = 60 * 60 * 1000;

function expiresOf(sess) {
  const e = sess?.cookie?.expires ? new Date(sess.cookie.expires).getTime() : NaN;
  // Без строку (кука сесії браузера) — тримаємо добу.
  return Number.isFinite(e) ? e : Date.now() + 24 * 60 * 60 * 1000;
}

function createFileStore(session, { file, log = console } = {}) {
  class FileStore extends session.Store {
    constructor() {
      super();
      this.file = file;
      this.sessions = new Map(); // sid -> { data: JSON-рядок сесії, expires: ms }
      this.timer = null;
      this.load();
      const prune = setInterval(() => this.prune(), PRUNE_MS);
      prune.unref?.();
    }

    load() {
      let raw;
      try {
        raw = JSON.parse(fs.readFileSync(this.file, "utf8"));
      } catch (err) {
        // Немає файлу — перший запуск. Битий — починаємо з чистого, але кажемо.
        if (err.code !== "ENOENT") log.warn(`[sessions] ${this.file} не прочитався (${err.message}) — начинаю с пустых сессий`);
        return;
      }
      const now = Date.now();
      for (const [sid, s] of Object.entries(raw || {})) {
        if (s && typeof s.data === "string" && Number(s.expires) > now) this.sessions.set(sid, { data: s.data, expires: Number(s.expires) });
      }
    }

    schedule() {
      if (this.timer) return;
      this.timer = setTimeout(() => {
        this.timer = null;
        this.flush();
      }, FLUSH_MS);
      this.timer.unref?.();
    }

    serialize() {
      return JSON.stringify(Object.fromEntries(this.sessions));
    }

    flush() {
      const tmp = `${this.file}.tmp`;
      fs.writeFile(tmp, this.serialize(), { mode: 0o600 }, (err) => {
        if (err) return log.error("[sessions] не записались:", err.message);
        fs.rename(tmp, this.file, (e) => e && log.error("[sessions] не записались:", e.message));
      });
    }

    /** Синхронно — для зупинки процесу: після цього він одразу виходить. */
    flushSync() {
      if (this.timer) clearTimeout(this.timer);
      this.timer = null;
      const tmp = `${this.file}.tmp`;
      try {
        fs.writeFileSync(tmp, this.serialize(), { mode: 0o600 });
        fs.renameSync(tmp, this.file);
      } catch (err) {
        log.error("[sessions] не записались при остановке:", err.message);
      }
    }

    prune() {
      const now = Date.now();
      let removed = 0;
      for (const [sid, s] of this.sessions) {
        if (s.expires <= now) {
          this.sessions.delete(sid);
          removed++;
        }
      }
      if (removed) this.schedule();
    }

    get(sid, cb) {
      const s = this.sessions.get(sid);
      if (!s) return cb(null, null);
      if (s.expires <= Date.now()) {
        this.sessions.delete(sid);
        this.schedule();
        return cb(null, null);
      }
      try {
        cb(null, JSON.parse(s.data));
      } catch (err) {
        cb(err);
      }
    }

    set(sid, sess, cb) {
      try {
        this.sessions.set(sid, { data: JSON.stringify(sess), expires: expiresOf(sess) });
      } catch (err) {
        return cb?.(err);
      }
      this.schedule();
      cb?.(null);
    }

    touch(sid, sess, cb) {
      const s = this.sessions.get(sid);
      if (s) {
        const expires = expiresOf(sess);
        const moved = Math.abs(expires - s.expires) >= TOUCH_WRITE_MS;
        s.expires = expires;
        try {
          s.data = JSON.stringify(sess);
        } catch {
          // лишаємо попередні дані
        }
        if (moved) this.schedule();
      }
      cb?.(null);
    }

    destroy(sid, cb) {
      if (this.sessions.delete(sid)) this.schedule();
      cb?.(null);
    }

    length(cb) {
      cb(null, this.sessions.size);
    }

    clear(cb) {
      this.sessions.clear();
      this.schedule();
      cb?.(null);
    }
  }
  return new FileStore();
}

module.exports = { createFileStore };
