import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';

process.env.GROQ_API_KEY = 'gsk_test_key_bukan_asli';

const { handleMessage } = await import('../lib/handler.js');
const { resetBreaker } = await import('../lib/ai.js');

const realFetch = globalThis.fetch;
const realError = console.error;
const realLog = console.log;

let seq = 0;
const newSender = () => `62811${String(++seq).padStart(7, '0')}@s.whatsapp.net`;

function makeSock() {
  const sent = [];
  return {
    sent,
    sendMessage: async (jid, content, options) => {
      sent.push({ jid, content, options });
      return {};
    },
  };
}

const text = (sender, body, extra = {}) => ({
  key: { remoteJid: sender, id: `id-${++seq}`, fromMe: false, ...extra.key },
  message: { conversation: body },
});

const texts = (sock) => sock.sent
  .filter((m) => m.content.text !== undefined)
  .map((m) => m.content.text);

describe('handleMessage', () => {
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

  it('mengabaikan pesan non-perintah, pesan sendiri, status, dan perintah tak dikenal', async () => {
    const sock = makeSock();
    const sender = newSender();

    await handleMessage(sock, text(sender, 'halo semua'));
    await handleMessage(sock, text(sender, '.tidakada'));
    await handleMessage(sock, text(sender, '.airport'));
    await handleMessage(sock, {
      ...text(sender, '.menu'),
      key: { remoteJid: sender, fromMe: true, id: 'x' },
    });
    await handleMessage(sock, text('status@broadcast', '.menu'));
    await handleMessage(sock, { key: { remoteJid: sender, id: 'y' } });

    assert.equal(sock.sent.length, 0);
  });

  it('.menu menampilkan semua perintah dan nama AI', async () => {
    const sock = makeSock();

    await handleMessage(sock, text(newSender(), '.menu'));

    const [menu] = texts(sock);

    for (const cmd of [
      '.sticker',
      '.brat',
      '.soundsticker',
      '.vid',
      '.ai',
    ]) {
      assert.match(menu, new RegExp(cmd.replace('.', '\\.')));
    }

    assert.match(menu, /Ambatron/);
  });

  it('.menu memuat URL video panduan YouTube', async () => {
    const sock = makeSock();

    await handleMessage(sock, text(newSender(), '.menu'));

    assert.match(texts(sock)[0], /https:\/\/youtu\.be\/Qgkq2iOzYzI/);
  });

  it('.menu: video panduan paling atas; Instagram dan portofolio paling bawah', async () => {
    const sock = makeSock();

    await handleMessage(sock, text(newSender(), '.menu'));

    const lines = texts(sock)[0].split('\n');

    assert.match(lines[0], /youtu\.be\/Qgkq2iOzYzI/);
    assert.match(lines.at(-2), /instagram\.com\/dika\.kita\//);
    assert.match(lines.at(-1), /dikakita\.my\.id/);
  });

  it('.start, .help, dan .menu menampilkan menu yang sama', async () => {
    const out = [];

    for (const cmd of ['.menu', '.help', '.start']) {
      const sock = makeSock();
      await handleMessage(sock, text(newSender(), cmd));
      out.push(texts(sock)[0]);
    }

    assert.equal(out[0], out[1]);
    assert.equal(out[0], out[2]);
  });

  it('perintah memakai bahasa Inggris: .sticker berlaku, nama lama diabaikan', async () => {
    const sock = makeSock();
    const sender = newSender();

    await handleMessage(sock, text(sender, '.stiker'));
    assert.equal(sock.sent.length, 0, '.stiker lama tidak lagi dikenali');

    await handleMessage(sock, text(sender, '.sticker'));
    assert.match(texts(sock)[0], /Kirim gambar dengan caption `\.sticker`/);
  });

  it('.menu hanya memuat nama efek berbahasa Inggris', async () => {
    const sock = makeSock();

    await handleMessage(sock, text(newSender(), '.menu'));

    const [menu] = texts(sock);

    for (const effect of ['round', 'bw', 'flip']) {
      assert.match(menu, new RegExp(`\\.sticker ${effect}`));
    }

    // Deskripsi tetap berbahasa Indonesia (mis. "membulat").
    // Yang dicek hanya token perintahnya.
    assert.doesNotMatch(menu, /\.stiker|\.sticker (bulat|hitam|balik)/);
  });

  it('.ai tanpa pertanyaan memberi petunjuk, tanpa memanggil API', async () => {
    let called = false;
    globalThis.fetch = async () => {
      called = true;
    };

    const sock = makeSock();

    await handleMessage(sock, text(newSender(), '.ai'));

    assert.match(texts(sock)[0], /Tulis pertanyaanmu/);
    assert.equal(called, false);
  });

  it('.ai membalas jawaban Ambatron dan memberi reaksi lalu menghapusnya', async () => {
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: 'Halo **kamu**' } }],
        }),
        { status: 200 },
      );

    const sock = makeSock();
    const sender = newSender();

    await handleMessage(sock, text(sender, '.ai siapa kamu?'));

    assert.deepEqual(texts(sock), ['*Ambatron*: Halo *kamu*']);

    const reactions = sock.sent
      .filter((m) => m.content.react)
      .map((m) => m.content.react.text);

    assert.deepEqual(reactions, ['🤔', '']);
  });

  it('.ai menampilkan pesan aman saat Groq gagal', async () => {
    globalThis.fetch = async () => new Response('detail internal', { status: 401 });

    const sock = makeSock();

    await handleMessage(sock, text(newSender(), '.ai tes'));

    const [reply] = texts(sock);

    assert.match(reply, /^❌ AI belum dikonfigurasi/);
    assert.doesNotMatch(reply, /detail internal/);
  });

  it('.ai dibatasi per pengirim (2 per jendela) dan peringatan hanya sekali', async () => {
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: 'ok' } }],
        }),
        { status: 200 },
      );

    const sock = makeSock();
    const sender = newSender();

    for (let i = 0; i < 4; i++) {
      await handleMessage(sock, text(sender, '.ai tes'));
    }

    const replies = texts(sock);

    assert.equal(
      replies.filter((t) => t.startsWith('*Ambatron*')).length,
      2,
    );

    assert.equal(
      replies.filter((t) => /Santai dulu/.test(t)).length,
      1,
    );
  });

  it('rate limit umum: perintah ke-4 dalam jendela memicu satu peringatan', async () => {
    const sock = makeSock();
    const sender = newSender();

    for (let i = 0; i < 5; i++) {
      await handleMessage(sock, text(sender, '.menu'));
    }

    const replies = texts(sock);

    assert.equal(replies.filter((t) => /ORANGKITA/.test(t)).length, 3);
    assert.equal(
      replies.filter((t) => /Terlalu banyak permintaan/.test(t)).length,
      1,
    );
  });

  it('.brat membuat stiker; tanpa teks memberi petunjuk', async () => {
    const sock = makeSock();
    const sender = newSender();

    await handleMessage(sock, text(sender, '.brat'));
    await handleMessage(sock, text(sender, '.brat halo dunia'));

    assert.match(texts(sock)[0], /Gunakan `\.brat`/);

    const sticker = sock.sent.find((m) => m.content.sticker)?.content.sticker;

    assert.ok(Buffer.isBuffer(sticker) && sticker.length > 0);
  });

  it('.sticker dari gambar yang dikirim memanggil download dan mengirim stiker', async () => {
    const jpeg = await sharp({
      create: {
        width: 300,
        height: 200,
        channels: 3,
        background: '#f80',
      },
    }).jpeg().toBuffer();

    const downloads = [];

    const download = async (msg, type) => {
      downloads.push(type);
      return (async function* () {
        yield jpeg;
      })();
    };

    const sock = makeSock();
    const sender = newSender();

    await handleMessage(
      sock,
      {
        key: { remoteJid: sender, id: 'img1', fromMe: false },
        message: {
          imageMessage: {
            caption: '.sticker round',
            fileLength: jpeg.length,
          },
        },
      },
      { download },
    );

    assert.deepEqual(downloads, ['image']);

    assert.ok(
      Buffer.isBuffer(sock.sent.find((m) => m.content.sticker)?.content.sticker),
    );
  });

  it('.sticker menolak efek asing (termasuk nama lama) dan permintaan tanpa gambar', async () => {
    const sock = makeSock();
    const sender = newSender();

    await handleMessage(sock, text(sender, '.sticker pelangi'));
    await handleMessage(sock, text(sender, '.sticker bulat'));
    await handleMessage(sock, text(sender, '.sticker'));

    const [a, b, c] = texts(sock);

    assert.match(a, /Efek tidak dikenal. Pilihan: normal, round, bw, flip/);
    assert.match(b, /Efek tidak dikenal/);
    assert.match(c, /Kirim gambar/);
  });

  it('.sticker menolak gambar yang dilaporkan melebihi 10 MB tanpa mengunduh', async () => {
    let downloaded = false;
    const sock = makeSock();

    await handleMessage(
      sock,
      {
        key: { remoteJid: newSender(), id: 'big', fromMe: false },
        message: {
          imageMessage: {
            caption: '.sticker',
            fileLength: 11 * 1024 * 1024,
          },
        },
      },
      {
        download: async () => {
          downloaded = true;
        },
      },
    );

    assert.equal(downloaded, false);
    assert.match(texts(sock)[0], /melebihi batas 10 MB/);
  });

  // Diperbarui: command lama .tiktok sekarang menjadi .vid.
  it('.vid tanpa tautan memberi petunjuk; tautan non-post ditolak dengan pesan aman', async () => {
    const sock = makeSock();
    const sender = newSender();

    await handleMessage(sock, text(sender, '.vid'));
    await handleMessage(
      sock,
      text(sender, '.vid https://www.tiktok.com/@seseorang'),
    );

    const [a, b] = texts(sock);

    assert.match(a, /Kirim tautan TikTok/);
    assert.match(b, /bukan profil/);
  });

  it('.soundsticker tanpa video memberi petunjuk', async () => {
    const sock = makeSock();

    await handleMessage(sock, text(newSender(), '.ss'));

    assert.match(texts(sock)[0], /Video harus memiliki audio/);
  });
});