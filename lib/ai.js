// ---------------------------------------------------------------------------
// AI — Groq (OpenAI-compatible API)
// ---------------------------------------------------------------------------

import { SYSTEM_PROMPT, formatReply, stripThinking } from './persona.js';
import { UserError } from './util.js';

const API_URL = 'https://api.groq.com/openai/v1/chat/completions';

const MAX_PROMPT_CHARS = 1000;
const TIMEOUT_MS = Number(process.env.AI_TIMEOUT_MS ?? 20_000);
const MAX_ATTEMPTS = 2;
const RETRY_DELAY_MS = 1500;

// Circuit breaker: setelah N kegagalan "sungguhan" berturut-turut, istirahat sebentar.
const BREAKER_THRESHOLD = 3;
const BREAKER_COOLDOWN_MS = 2 * 60 * 1000;

const apiKey = () => process.env.GROQ_API_KEY ?? '';
// llama-3.1-8b-instant dan llama-3.3-70b-versatile kini khusus Enterprise di Groq.
const DEFAULT_MODEL = 'openai/gpt-oss-20b';
const model = () => process.env.GROQ_MODEL || DEFAULT_MODEL;

// Model reasoning (gpt-oss) memakai token untuk "berpikir"; beri jatah lebih dan kurangi usahanya.
const isReasoning = (name) => name.startsWith('openai/gpt-oss');

// ---------------------------------------------------------------------------
// Circuit breaker
// ---------------------------------------------------------------------------

let failCount = 0;
let skipUntil = 0;

function recordFailure() {
  failCount++;
  if (failCount >= BREAKER_THRESHOLD) {
    skipUntil = Date.now() + BREAKER_COOLDOWN_MS;
    console.log(`AI: Groq di-skip ${BREAKER_COOLDOWN_MS / 60000} menit (${failCount}x gagal)`);
    // failCount sengaja tidak di-reset: satu kegagalan lagi setelah cooldown langsung memicu skip lagi.
  }
}

function recordSuccess() {
  failCount = 0;
  skipUntil = 0;
}

/** Hanya untuk pengujian. */
export function resetBreaker() {
  recordSuccess();
}

// ---------------------------------------------------------------------------
// Panggilan ke Groq
// ---------------------------------------------------------------------------

class ProviderError extends Error {
  constructor(message, statusCode) {
    super(message);
    this.name = 'ProviderError';
    this.statusCode = statusCode;
  }
}

async function callGroq(prompt) {
  const controller = new AbortController();
  // Timer baru dibersihkan setelah body selesai dibaca, jadi body yang menggantung ikut terputus.
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  try {
    const res = await fetch(API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey()}`,
      },
      body: JSON.stringify({
        model: model(),
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: prompt },
        ],
        max_tokens: isReasoning(model()) ? 2048 : 1024,
        temperature: 0.8,
        ...(isReasoning(model()) && { reasoning_effort: 'low' }),
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new ProviderError(`${res.status}: ${body.slice(0, 150)}`, res.status);
    }

    const data = await res.json();
    // Buang blok <think> (jika ada) sebelum menilai apakah jawabannya kosong.
    const text = stripThinking(data?.choices?.[0]?.message?.content);

    if (!text) throw new ProviderError('respons kosong', 0);

    return text;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Tentukan perlakuan untuk sebuah error:
 *  retry → coba lagi?   trip → dihitung ke circuit breaker?   user → pesan untuk pengguna
 * Error karena input/konfigurasi (4xx, respons kosong) TIDAK menjatuhkan breaker,
 * supaya satu pengguna iseng tidak mematikan AI untuk semua orang.
 */
function classify(error) {
  const status = error.statusCode;

  if (status === 401 || status === 403 || status === 404) {
    return { retry: false, trip: false, user: 'AI belum dikonfigurasi dengan benar. Hubungi admin bot.' };
  }
  if (status === 429) {
    return { retry: false, trip: true, user: 'Kuota AI sedang penuh. Coba lagi beberapa saat lagi.' };
  }
  if (status === 0) {
    return { retry: false, trip: false, user: 'AI tidak memberi jawaban. Coba pertanyaan lain.' };
  }
  if (status >= 400 && status < 500) {
    return { retry: false, trip: false, user: 'Permintaan ditolak layanan AI. Coba ubah pertanyaanmu.' };
  }
  // 5xx, timeout (AbortError), gangguan jaringan
  return { retry: true, trip: true, user: 'AI sedang tidak tersedia. Coba lagi nanti.' };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Public
// ---------------------------------------------------------------------------

/**
 * @param {string} prompt
 * @returns {Promise<string>} jawaban siap kirim (sudah diberi awalan nama)
 * @throws {UserError} dengan pesan yang aman ditampilkan ke pengguna
 */
export async function askAI(prompt) {
  const trimmed = (prompt ?? '').trim();

  if (!trimmed) {
    throw new UserError('Pertanyaan tidak boleh kosong. Contoh: .ai Apa itu AI?');
  }
  if (trimmed.length > MAX_PROMPT_CHARS) {
    throw new UserError(`Pertanyaan terlalu panjang (maksimal ${MAX_PROMPT_CHARS} karakter).`);
  }
  if (!apiKey()) {
    console.error('AI: GROQ_API_KEY belum diisi.');
    throw new UserError('AI belum dikonfigurasi. Hubungi admin bot.');
  }
  if (Date.now() < skipUntil) {
    throw new UserError('AI sedang istirahat sebentar. Coba lagi nanti.');
  }

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const text = await callGroq(trimmed);
      recordSuccess();
      return formatReply(text);
    } catch (error) {
      const verdict = classify(error);
      const detail = error.name === 'AbortError' ? 'timeout' : error.message;
      console.error(`AI: Groq percobaan ${attempt}/${MAX_ATTEMPTS} gagal — ${detail}`);

      if (error.statusCode === 404) {
        console.error(`AI: cek GROQ_MODEL di .env ("${model()}"). Model bisa sudah dipensiunkan atau khusus Enterprise; lihat https://console.groq.com/docs/models`);
      }

      if (verdict.retry && attempt < MAX_ATTEMPTS) {
        await sleep(RETRY_DELAY_MS);
        continue;
      }

      if (verdict.trip) recordFailure();
      throw new UserError(verdict.user);
    }
  }
}

/**
 * Dipanggil sekali saat bot start: beri peringatan jelas jika GROQ_MODEL tidak terdaftar.
 * Tidak pernah melempar error; kegagalan di sini tidak boleh menghentikan bot.
 */
export async function checkModel() {
  if (!apiKey()) return;

  try {
    const res = await fetch('https://api.groq.com/openai/v1/models', {
      headers: { Authorization: `Bearer ${apiKey()}` },
      signal: AbortSignal.timeout(8000),
    });

    if (!res.ok) {
      console.warn(`AI: gagal memeriksa daftar model Groq (${res.status}); cek GROQ_API_KEY.`);
      return;
    }

    const ids = ((await res.json())?.data ?? []).map((m) => m.id);

    if (ids.includes(model())) {
      console.log(`AI: model Groq "${model()}" terdaftar.`);
      return;
    }

    const chat = ids.filter((id) => !/whisper|guard|orpheus|tts|safeguard/i.test(id));
    console.warn(
      `⚠️  Model "${model()}" tidak ada di akunmu. Ubah GROQ_MODEL di .env. Pilihan: ${chat.join(', ') || '(kosong)'}`,
    );
  } catch (error) {
    console.warn('AI: tidak bisa memeriksa model Groq:', error.message);
  }
}