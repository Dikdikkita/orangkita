// ---------------------------------------------------------------------------
// Utilitas kecil: error untuk pengguna, rate limiter, semaphore, parser perintah
// ---------------------------------------------------------------------------

/**
 * Error yang pesannya AMAN ditampilkan ke pengguna WhatsApp.
 * Error lain (mis. dari sharp/fetch) hanya dicatat di konsol.
 */
export class UserError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UserError';
  }
}

/**
 * Rate limiter sliding-window per kunci (mis. per pengirim).
 * `notify` bernilai true hanya pada penolakan pertama dalam satu rentetan,
 * supaya bot tidak ikut membalas spam berkali-kali.
 */
export function createLimiter(max, windowMs) {
  /** @type {Map<string, { hits: number[], warned: boolean }>} */
  const entries = new Map();

  // Bersihkan kunci yang sudah lama tidak aktif agar Map tidak membengkak.
  const cleaner = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of entries) {
      if (entry.hits.every((t) => now - t >= windowMs)) entries.delete(key);
    }
  }, Math.max(windowMs, 60_000));
  cleaner.unref();

  return {
    check(key) {
      const now = Date.now();
      const entry = entries.get(key) ?? { hits: [], warned: false };
      entry.hits = entry.hits.filter((t) => now - t < windowMs);

      if (entry.hits.length >= max) {
        const notify = !entry.warned;
        entry.warned = true;
        entries.set(key, entry);
        return { allowed: false, notify };
      }

      entry.hits.push(now);
      entry.warned = false;
      entries.set(key, entry);
      return { allowed: true, notify: false };
    },
  };
}

/**
 * Batasi jumlah tugas berat (sharp/canvas/ffmpeg) yang berjalan bersamaan.
 * `maxQueue` membatasi tugas yang MENUNGGU giliran; jika penuh, `run` langsung
 * ditolak dengan UserError supaya antrean (dan buffer yang ditahannya) tidak menumpuk.
 */
export function createSemaphore(max, { maxQueue = Infinity } = {}) {
  let active = 0;
  const queue = [];

  const next = () => {
    if (active >= max || queue.length === 0) return;
    active++;
    const { fn, resolve, reject } = queue.shift();
    Promise.resolve()
      .then(fn)
      .then(resolve, reject)
      .finally(() => {
        active--;
        next();
      });
  };

  const api = {
    /** true jika tugas baru akan langsung ditolak karena antrean penuh. */
    isFull() {
      return active >= max && queue.length >= maxQueue;
    },
    get pending() {
      return queue.length;
    },
    get running() {
      return active;
    },
    run(fn) {
      return new Promise((resolve, reject) => {
        if (api.isFull()) {
          reject(new UserError('Bot sedang sibuk memproses permintaan lain. Coba lagi sebentar lagi.'));
          return;
        }
        queue.push({ fn, resolve, reject });
        next();
      });
    },
  };

  return api;
}

/**
 * Pecah ".perintah argumen..." menjadi { cmd, args }.
 * Perintah harus satu kata utuh: ".airport" bukan ".ai", ".bratwurst" bukan ".brat".
 */
export function parseCommand(text) {
  const m = /^\.([^\s.]\S*)(?:\s+([\s\S]*))?$/.exec((text ?? '').trim());
  if (!m) return null;
  return { cmd: m[1].toLowerCase(), args: (m[2] ?? '').trim() };
}