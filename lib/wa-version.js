// ---------------------------------------------------------------------------
// Versi WhatsApp Web yang diiklankan saat handshake
//
// WhatsApp menolak (HTTP 405 "Connection Failure") klien yang mengiklankan versi lama.
// fetchLatestWaWebVersion() TIDAK melempar error saat gagal: ia diam-diam mengembalikan
// versi bawaan Baileys dengan isLatest=false. Tanpa pengecekan itu bot memakai versi
// usang dan 405 terus berulang tanpa petunjuk penyebabnya.
// ---------------------------------------------------------------------------

const LOOKUP_TIMEOUT_MS = 10_000;

export function isValidVersion(version) {
  return (
    Array.isArray(version) &&
    version.length === 3 &&
    version.every((n) => Number.isInteger(n) && n >= 0)
  );
}

/** "2.3000.1056616254" atau "2,3000,1056616254" → [2, 3000, 1056616254]; selain itu null. */
export function parseVersionOverride(raw) {
  if (!raw) return null;
  const parts = String(raw).trim().split(/[.,\s]+/).map(Number);
  return isValidVersion(parts) ? parts : null;
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout ${ms / 1000}s`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * @returns {Promise<{ version: number[], source: 'env'|'live'|'fallback', reason?: string }>}
 */
export async function resolveWaVersion(deps = {}) {
  const override = parseVersionOverride(deps.override ?? process.env.WA_VERSION);
  if (override) return { version: override, source: 'env' };

  const baileys = deps.fetchLive && deps.fetchBundled ? null : await import('@whiskeysockets/baileys');
  const fetchLive = deps.fetchLive ?? baileys.fetchLatestWaWebVersion;
  const fetchBundled = deps.fetchBundled ?? baileys.fetchLatestBaileysVersion;
  const timeoutMs = deps.timeoutMs ?? LOOKUP_TIMEOUT_MS;

  let reason;
  try {
    const live = await withTimeout(Promise.resolve(fetchLive()), timeoutMs);
    if (live?.isLatest !== false && !live?.error && isValidVersion(live?.version)) {
      return { version: live.version, source: 'live' };
    }
    reason = live?.error?.message ?? 'respons tidak valid (isLatest=false)';
  } catch (error) {
    reason = error.message;
  }

  const bundled = await fetchBundled();
  return { version: bundled.version, source: 'fallback', reason };
}
