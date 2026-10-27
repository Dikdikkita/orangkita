
// ---------------------------------------------------------------------------
// AI Provider — Gemini (utama) → Groq (fallback 1) → GLM (fallback 2)
// Setiap provider punya persona unik dari lib/persona.js
// ---------------------------------------------------------------------------

import { getSystemPrompt } from './persona.js';

const GEMINI_API_KEY = process.env.GEMINI_API_KEY ?? '';
const GEMINI_MODEL = process.env.GEMINI_MODEL ?? 'gemini-3.8-flash';

const GROQ_API_KEY = process.env.GROQ_API_KEY ?? '';
const GROQ_MODEL = process.env.GROQ_MODEL ?? 'openai/gpt-oss-20b';

const GLM_API_KEY = process.env.GLM_API_KEY ?? '';
const GLM_MODEL = process.env.GLM_MODEL ?? 'glm-5.3';

// ---------------------------------------------------------------------------
// Circuit breaker generik
// ---------------------------------------------------------------------------

const breakers = {};

function getBreaker(name) {
  if (!breakers[name]) {
    breakers[name] = { failCount: 0, skipUntil: 0 };
  }
  return breakers[name];
}

function isAvailable(name) {
  const b = getBreaker(name);
  return Date.now() >= b.skipUntil;
}

function recordFail(name) {
  const b = getBreaker(name);
  b.failCount++;
  if (b.failCount >= 2) {
    b.skipUntil = Date.now() + 5 * 60 * 1000;
    console.log(`AI: ${name} di-skip 5 menit (${b.failCount}x gagal)`);
    b.failCount = 0;
  }
}

function recordSuccess(name) {
  const b = getBreaker(name);
  b.failCount = 0;
  b.skipUntil = 0;
}

// ---------------------------------------------------------------------------
// Helper — panggil OpenAI-compatible endpoint
// ---------------------------------------------------------------------------

async function callOpenAI(baseUrl, apiKey, model, systemPrompt, prompt, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(baseUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: prompt },
        ],
        max_tokens: 1024,
        temperature: 0.8,
      }),
      signal: controller.signal,
    });

    clearTimeout(timer);

    if (!res.ok) {
      const err = await res.text().catch(() => '');
      const error = new Error(`${res.status}: ${err.slice(0, 150)}`);
      error.statusCode = res.status;
      throw error;
    }

    const data = await res.json();
    const text = data?.choices?.[0]?.message?.content ?? '';
    if (!text) throw new Error('respons kosong');
    return text.trim();
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Provider functions
// ---------------------------------------------------------------------------

async function callGemini(prompt) {
  const systemPrompt = getSystemPrompt('Gemini');
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_API_KEY}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { maxOutputTokens: 1024, temperature: 0.8 },
      }),
      signal: controller.signal,
    });

    clearTimeout(timer);

    if (!res.ok) {
      const err = await res.text().catch(() => '');
      throw new Error(`${res.status}: ${err.slice(0, 150)}`);
    }

    const data = await res.json();
    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
    if (!text) throw new Error('respons kosong');
    return text.trim();
  } finally {
    clearTimeout(timer);
  }
}

function callGroq(prompt) {
  return callOpenAI(
    'https://api.groq.com/openai/v1/chat/completions',
    GROQ_API_KEY, GROQ_MODEL, getSystemPrompt('Groq'), prompt, 30000,
  );
}

function callGLM(prompt) {
  return callOpenAI(
    'https://api.z.ai/api/paas/v4/chat/completions',
    GLM_API_KEY, GLM_MODEL, getSystemPrompt('GLM'), prompt, 30000,
  );
}

// ---------------------------------------------------------------------------
// Retry wrapper
// ---------------------------------------------------------------------------

async function withRetry(fn, name, maxRetries = 2) {
  let lastError;
  for (let i = 1; i <= maxRetries; i++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      console.error(`AI: ${name} percobaan ${i}/${maxRetries} gagal — ${error.message}`);
      if (error.statusCode >= 400 && error.statusCode < 500 && error.statusCode !== 429) {
        throw error;
      }
      if (i < maxRetries) await new Promise((r) => setTimeout(r, 1500));
    }
  }
  throw lastError;
}

// ---------------------------------------------------------------------------
// Public — cascade: Gemini (Andaru) → Groq (Amba) → GLM (Xie Liet)
// ---------------------------------------------------------------------------

const providers = [
  { name: 'Gemini', key: () => GEMINI_API_KEY, call: callGemini },
  { name: 'Groq',   key: () => GROQ_API_KEY,   call: callGroq },
  { name: 'GLM',    key: () => GLM_API_KEY,     call: callGLM },
];

/**
 * @param {string} prompt
 * @returns {Promise<string>}
 */
export async function askAI(prompt) {
  if (!prompt || !prompt.trim()) {
    throw new Error('Pertanyaan tidak boleh kosong. Contoh: .ai Apa itu AI?');
  }

  const trimmed = prompt.trim();

  for (const p of providers) {
    if (!p.key()) continue;

    if (!isAvailable(p.name)) {
      console.log(`AI: ${p.name} di-skip (circuit breaker)`);
      continue;
    }

    try {
      console.log(`AI: mencoba ${p.name}...`);
      const result = await withRetry(() => p.call(trimmed), p.name);
      recordSuccess(p.name);
      console.log(`AI: berhasil via ${p.name} ✓`);
      return result;
    } catch (error) {
      recordFail(p.name);
    }
  }

  throw new Error('Semua AI sedang tidak tersedia. Coba lagi nanti.');
}
