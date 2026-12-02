import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.GROQ_API_KEY = 'gsk_test_key_bukan_asli';
process.env.GROQ_MODEL = 'openai/gpt-oss-20b';

const { askAI, resetBreaker } = await import('../lib/ai.js');
const { UserError } = await import('../lib/util.js');

const realFetch = globalThis.fetch;
const realError = console.error;
const realLog = console.log;

let calls;

function mockFetch(...responders) {
  calls = [];
  let i = 0;
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init, body: init?.body ? JSON.parse(init.body) : null });
    const responder = responders[Math.min(i++, responders.length - 1)];
    return responder(url, init);
  };
}

const ok = (content) => () =>
  new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
const status = (code, body = 'x') => () => new Response(body, { status: code });

describe('askAI', () => {
  beforeEach(() => {
    resetBreaker();
    console.error = () => {};
    console.log = () => {};
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    console.error = realError;
    console.log = realLog;
  });

  it('menolak pertanyaan kosong atau terlalu panjang tanpa memanggil API', async () => {
    mockFetch(ok('x'));
    await assert.rejects(askAI('   '), UserError);
    await assert.rejects(askAI('a'.repeat(1001)), /terlalu panjang/);
    assert.equal(calls.length, 0);
  });

  it('mengirim permintaan ke Groq dengan persona Ambatron dan opsi reasoning', async () => {
    mockFetch(ok('Halo **dunia**'));
    const answer = await askAI('  apa kabar?  ');
    assert.equal(answer, '*Ambatron*: Halo *dunia*');

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://api.groq.com/openai/v1/chat/completions');
    assert.equal(calls[0].init.headers.Authorization, 'Bearer gsk_test_key_bukan_asli');
    assert.equal(calls[0].body.model, 'openai/gpt-oss-20b');
    assert.equal(calls[0].body.reasoning_effort, 'low');
    assert.equal(calls[0].body.max_tokens, 2048);
    assert.match(calls[0].body.messages[0].content, /Ambatron/);
    assert.deepEqual(calls[0].body.messages[1], { role: 'user', content: 'apa kabar?' });
  });

  it('membuang blok <think> dari jawaban', async () => {
    mockFetch(ok('<think>mikir dulu</think>Jawabannya 42'));
    assert.equal(await askAI('?'), '*Ambatron*: Jawabannya 42');
  });

  it('jawaban yang hanya berisi <think> dianggap kosong', async () => {
    mockFetch(ok('<think>cuma mikir, terpotong'));
    await assert.rejects(askAI('?'), /tidak memberi jawaban/);
    assert.equal(calls.length, 1, 'respons kosong tidak di-retry');
  });

  it('401 → pesan konfigurasi, tanpa retry, tidak memicu breaker', async () => {
    mockFetch(status(401));
    for (let i = 0; i < 4; i++) {
      await assert.rejects(askAI('?'), /belum dikonfigurasi/);
    }
    assert.equal(calls.length, 4, 'setiap panggilan tetap mencoba API (breaker tidak aktif)');
  });

  it('5xx di-retry sekali lalu gagal dengan pesan aman', async () => {
    mockFetch(status(503, 'upstream error detail rahasia'));
    await assert.rejects(askAI('?'), (error) => {
      assert.ok(error instanceof UserError);
      assert.match(error.message, /tidak tersedia/);
      assert.doesNotMatch(error.message, /rahasia/);
      return true;
    });
    assert.equal(calls.length, 2);
  });

  it('5xx lalu sukses pada percobaan kedua', async () => {
    mockFetch(status(502), ok('pulih'));
    assert.equal(await askAI('?'), '*Ambatron*: pulih');
    assert.equal(calls.length, 2);
  });

  it('429 tidak di-retry dan 3 kegagalan berturut-turut mengaktifkan breaker', async () => {
    mockFetch(status(429));
    for (let i = 0; i < 3; i++) {
      await assert.rejects(askAI('?'), /Kuota AI/);
    }
    assert.equal(calls.length, 3);

    await assert.rejects(askAI('?'), /istirahat/);
    assert.equal(calls.length, 3, 'breaker aktif: tidak ada panggilan baru');
  });

  it('error 4xx lain tidak menjatuhkan breaker', async () => {
    mockFetch(status(400));
    for (let i = 0; i < 5; i++) {
      await assert.rejects(askAI('?'), /ditolak/);
    }
    assert.equal(calls.length, 5);
  });
});