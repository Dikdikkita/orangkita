// ---------------------------------------------------------------------------
// Handler pesan & perintah
// ---------------------------------------------------------------------------

import { downloadContentFromMessage } from '@whiskeysockets/baileys';

import { imageSticker, textSticker } from './sticker.js';
import { createSoundSticker } from './sound-sticker.js';
import { askAI } from './ai.js';
import { AI_NAME } from './persona.js';
import {
  extractMediaUrl,
  fetchVideoMedia,
  parseVideoArgs,
  VIDEO_INLINE_BYTES,
} from './video.js';
import { UserError, createLimiter, createSemaphore, parseCommand } from './util.js';

// ---------------------------------------------------------------------------
// Konfigurasi
// ---------------------------------------------------------------------------

const num = (name, fallback) => Number(process.env[name] ?? fallback);

const MAX_INPUT_SIZE = 10 * 1024 * 1024;
const MAX_VIDEO_SIZE = num('SOUND_STICKER_MAX_VIDEO_MB', 20) * 1024 * 1024;
const MAX_RETRIES = 3;
const EFFECTS = ['normal', 'round', 'bw', 'flip'];

// Video panduan penggunaan bot (ditampilkan di .menu, .help, .start).
const GUIDE_URL = 'https://youtu.be/Qgkq2iOzYzI';

// Batas umum untuk semua perintah.
const generalLimiter = createLimiter(
  num('RATE_LIMIT_MAX', 3),
  num('RATE_LIMIT_WINDOW_MS', 5000),
);

// Batas khusus .ai, karena tiap panggilan memakai kuota API.
const aiLimiter = createLimiter(
  num('AI_RATE_LIMIT_MAX', 2),
  num('AI_RATE_LIMIT_WINDOW_MS', 30_000),
);

// Rate limit khusus downloader video.
const videoLimiter = createLimiter(
  num('VIDEO_RATE_LIMIT_MAX', 2),
  num('VIDEO_RATE_LIMIT_WINDOW_MS', 20_000),
);

// Antrean downloader video.
const videoTasks = createSemaphore(2);

// Pembuatan stiker memakai CPU/memori; jalankan maksimal 2 sekaligus.
// Antrean menunggu dibatasi (HEAVY_QUEUE_MAX) agar buffer media tidak menumpuk di memori.
const heavyTasks = createSemaphore(2, { maxQueue: num('HEAVY_QUEUE_MAX', 6) });

// Unduhan TikTok terpisah agar tidak menahan .sticker / .brat.
const SLIDE_GAP_MS = 400;

// Pembatasan chat (opsional). Kosong = semua chat boleh.
const ALLOW_GROUPS = (process.env.ALLOW_GROUPS ?? 'true').toLowerCase() !== 'false';
const ALLOWED_CHATS = new Set(
  (process.env.ALLOWED_CHATS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
);

/**
 * Di Baileys 7 chat pribadi bisa berformat `...@lid`; nomor aslinya ada di `remoteJidAlt`.
 * ALLOWED_CHATS dicocokkan ke keduanya supaya daftar berisi nomor `@s.whatsapp.net` tetap berfungsi.
 */
function isChatAllowed(jid, altJid) {
  if (!ALLOW_GROUPS && jid.endsWith('@g.us')) return false;
  if (ALLOWED_CHATS.size === 0) return true;
  return ALLOWED_CHATS.has(jid) || (altJid != null && ALLOWED_CHATS.has(altJid));
}

// ---------------------------------------------------------------------------
// Helper pesan
// ---------------------------------------------------------------------------

function unwrapMessage(message) {
  let content = message;

  while (content) {
    const next =
      content.ephemeralMessage?.message ??
      content.viewOnceMessage?.message ??
      content.viewOnceMessageV2?.message ??
      content.viewOnceMessageV2Extension?.message ??
      content.documentWithCaptionMessage?.message ??
      content.audioStickerMessage?.message;

    if (!next) break;
    content = next;
  }

  return content ?? {};
}

function getText(content) {
  return (
    content.conversation ??
    content.extendedTextMessage?.text ??
    content.imageMessage?.caption ??
    content.videoMessage?.caption ??
    content.documentMessage?.caption ??
    ''
  ).trim();
}

function getContext(content) {
  return (
    content.extendedTextMessage?.contextInfo ??
    content.imageMessage?.contextInfo ??
    content.videoMessage?.contextInfo ??
    content.documentMessage?.contextInfo ??
    null
  );
}

const reply = (sock, jid, message, text) =>
  sock.sendMessage(jid, { text }, { quoted: message });

/** Reaksi hanya hiasan; kegagalannya tidak boleh membatalkan perintah. */
async function react(sock, jid, message, emoji) {
  try {
    await sock.sendMessage(jid, { react: { text: emoji, key: message.key } });
  } catch {
    /* abaikan */
  }
}

/** Pesan aman untuk pengguna; detail error internal hanya ke konsol. */
function userMessage(error, fallback) {
  if (error instanceof UserError) return error.message;
  console.error(`${fallback} —`, error.stack ?? error);
  return fallback;
}

function toNumber(value) {
  if (value == null) return NaN;
  if (typeof value === 'number') return value;
  if (typeof value.toNumber === 'function') return value.toNumber();
  return Number(value);
}

// ---------------------------------------------------------------------------
// Download gambar (dengan retry)
// ---------------------------------------------------------------------------

async function downloadImage(imageMessage, download) {
  // Tolak lebih awal berdasarkan ukuran yang dilaporkan WhatsApp, sebelum mengunduh.
  const declared = toNumber(imageMessage.fileLength);
  if (declared > MAX_INPUT_SIZE) {
    throw new UserError('Gambar melebihi batas 10 MB.');
  }

  let lastError;

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      const stream = await download(imageMessage, 'image');
      const chunks = [];
      let total = 0;

      for await (const chunk of stream) {
        total += chunk.length;

        if (total > MAX_INPUT_SIZE) {
          throw new UserError('Gambar melebihi batas 10 MB.');
        }

        chunks.push(chunk);
      }

      if (total === 0) {
        throw new UserError('Gambar kosong atau gagal diunduh.');
      }

      return Buffer.concat(chunks);
    } catch (error) {
      lastError = error;

      // Hanya error jaringan yang layak di-retry.
      if (error instanceof UserError) throw error;

      if (attempt < MAX_RETRIES) {
        await new Promise((r) => setTimeout(r, 1000 * attempt));
      }
    }
  }

  throw lastError;
}

// ---------------------------------------------------------------------------
// Perintah
// ---------------------------------------------------------------------------

async function menuCommand({ sock, jid, message }) {
  await reply(
    sock,
    jid,
    message,
    [
      `📺 Video panduan: ${GUIDE_URL}`,
      '',
      '🤖 *ORANGKITA STIKERBOT*',
      '',
      '• `.menu` / `.help` / `.start` — tampilkan bantuan ini',
      '• `.sticker` — gambar menjadi stiker',
      '• `.sticker round` — stiker sudut membulat',
      '• `.sticker bw` — stiker efek hitam putih',
      '• `.sticker flip` — stiker di-mirror',
      '• `.soundsticker` — video menjadi stiker animasi bersuara',
      '• `.brat TEXT` — stiker teks gaya brat',
      '• `.vid URL` — unduh video TikTok, YouTube, atau Instagram',
      '• `.vid mp3 URL` — unduh audio MP3',
      `• \`.ai QUESTION\` — tanya AI (${AI_NAME})`,
      '',
      'Kirim gambar dengan caption `.sticker`',
      'atau balas gambar dengan `.sticker`.',
      'Kirim/balas video dengan `.soundsticker` untuk membuat stiker bersuara (maks. 10 detik).',
      '',
      '📸 Instagram: https://www.instagram.com/dika.kita/',
      '🌐 Portofolio: https://dikakita.my.id',
    ].join('\n'),
  );
}

async function aiCommand({ sock, jid, message, sender, args }) {
  if (!args) {
    await reply(sock, jid, message, 'Tulis pertanyaanmu setelah `.ai`. Contoh:\n`.ai Apa itu fotosintesis?`');
    return;
  }

  const limit = aiLimiter.check(sender);

  if (!limit.allowed) {
    if (limit.notify) {
      await reply(sock, jid, message, '⏳ Santai dulu, AI-nya juga butuh napas. Coba lagi sebentar lagi.');
    }
    return;
  }

  await react(sock, jid, message, '🤔');

  try {
    const answer = await askAI(args);
    await reply(sock, jid, message, answer);
  } catch (error) {
    await reply(sock, jid, message, `❌ ${userMessage(error, 'Terjadi kesalahan saat memanggil AI.')}`);
  } finally {
    await react(sock, jid, message, '');
  }
}

async function bratCommand({ sock, jid, message, args }) {
  if (!args) {
    await reply(sock, jid, message, 'Gunakan `.brat` diikuti teks. Contoh:\n`.brat halo dunia`');
    return;
  }

  try {
    const sticker = await heavyTasks.run(() => textSticker(args));
    await sock.sendMessage(jid, { sticker }, { quoted: message });
  } catch (error) {
    await reply(sock, jid, message, `Gagal membuat stiker: ${userMessage(error, 'Terjadi kesalahan saat membuat stiker.')}`);
  }
}

function quotedText(content) {
  const quoted = getContext(content)?.quotedMessage;
  if (!quoted) return '';
  return getText(unwrapMessage(quoted));
}

async function sendVideoResult(sock, jid, message, result) {
  if (result.kind === 'audio') {
    await sock.sendMessage(
      jid,
      {
        audio: result.buffer,
        mimetype: result.mimetype ?? 'audio/mpeg',
        fileName: result.filename ?? 'audio.mp3',
        ptt: false,
      },
      { quoted: message },
    );
    return;
  }

  if (result.kind === 'video' && result.buffer.length > VIDEO_INLINE_BYTES) {
    // Video besar lebih andal dikirim sebagai dokumen.
    await sock.sendMessage(
      jid,
      {
        document: result.buffer,
        mimetype: result.mimetype ?? 'video/mp4',
        fileName: 'video.mp4',
        caption: result.caption,
      },
      { quoted: message },
    );
    return;
  }

  if (result.kind === 'video') {
    await sock.sendMessage(
      jid,
      {
        video: result.buffer,
        mimetype: result.mimetype ?? 'video/mp4',
        caption: result.caption,
      },
      { quoted: message },
    );
    return;
  }

  let sent = 0;

  try {
    for (let i = 0; i < result.images.length; i++) {
      const slide = result.images[i];
      await sock.sendMessage(
        jid,
        {
          image: slide.buffer ?? slide,
          mimetype: slide.mimetype,
          caption: i === 0 ? result.caption : undefined,
        },
        { quoted: message },
      );
      sent++;
      if (i < result.images.length - 1) {
        await new Promise((r) => setTimeout(r, SLIDE_GAP_MS));
      }
    }
  } catch (error) {
    if (sent > 0) {
      throw new UserError(`Sebagian slideshow terkirim (${sent} foto), sisanya gagal.`);
    }
    throw error;
  }
}


async function videoCommand({
  sock,
  jid,
  message,
  content,
  sender,
  args,
  deps,
}) {
  const parsed = parseVideoArgs(args);

  // Mendukung URL dari pesan yang dibalas.
  const url =
    parsed.url || extractMediaUrl(quotedText(content));

  if (!url) {
    await reply(
      sock,
      jid,
      message,
      [
        'Kirim tautan TikTok, YouTube, atau Instagram.',
        'Kamu juga bisa membalas pesan yang berisi tautan.',
        '',
        'Contoh:',
        '.vid https://youtu.be/...',
        '.vid mp3 https://www.instagram.com/reel/...',
      ].join('\n'),
    );

    return;
  }

  const limit = videoLimiter.check(sender);

  if (!limit.allowed) {
    if (limit.notify) {
      await reply(
        sock,
        jid,
        message,
        '⏳ Unduhan media sedang dibatasi. Coba lagi sebentar lagi.',
      );
    }

    return;
  }

  await react(sock, jid, message, '⏳');

  try {
    const result = await videoTasks.run(() => {
      return (deps.fetchVideoMedia ?? fetchVideoMedia)(
        url,
        parsed.mode,
        deps.video ?? {},
      );
    });

    await sendVideoResult(
      sock,
      jid,
      message,
      result,
    );
  } catch (error) {
    await reply(
      sock,
      jid,
      message,
      `❌ ${error.message}`,
    );
  } finally {
    await react(sock, jid, message, '');
  }
}

async function downloadVideo(videoMessage, download) {
  const declared = toNumber(videoMessage.fileLength);
  if (declared > MAX_VIDEO_SIZE) {
    throw new UserError(`Video melebihi batas ${Math.round(MAX_VIDEO_SIZE / 1024 / 1024)} MB.`);
  }

  const stream = await download(videoMessage, 'video');
  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    total += chunk.length;
    if (total > MAX_VIDEO_SIZE) {
      throw new UserError(`Video melebihi batas ${Math.round(MAX_VIDEO_SIZE / 1024 / 1024)} MB.`);
    }
    chunks.push(chunk);
  }
  if (total === 0) throw new UserError('Video kosong atau gagal diunduh.');
  return Buffer.concat(chunks);
}

const BUSY_TEXT = '⏳ Bot sedang sibuk memproses permintaan lain. Coba lagi sebentar lagi.';

async function soundStickerCommand({ sock, jid, message, content, deps }) {
  let videoMessage = content.videoMessage;
  const context = getContext(content);
  if (!videoMessage && context?.quotedMessage) {
    videoMessage = unwrapMessage(context.quotedMessage).videoMessage;
  }

  if (!videoMessage) {
    await reply(sock, jid, message, 'Kirim video dengan caption `.soundsticker` atau balas video tersebut dengan `.soundsticker`. Video harus memiliki audio.');
    return;
  }

  // Tolak sebelum mengunduh: video bisa sampai 20 MB dan tidak boleh menumpuk di antrean.
  if (heavyTasks.isFull()) {
    await reply(sock, jid, message, BUSY_TEXT);
    return;
  }

  await react(sock, jid, message, '⏳');
  try {
    const video = await downloadVideo(videoMessage, deps.download);
    await heavyTasks.run(() => createSoundSticker(sock, jid, video));
    await react(sock, jid, message, '✅');
  } catch (error) {
    await reply(sock, jid, message, `Gagal membuat sound sticker: ${userMessage(error, 'Terjadi kesalahan saat membuat stiker bersuara.')}`);
    await react(sock, jid, message, '❌');
  }
}

async function stickerCommand({ sock, jid, message, content, args, deps }) {
  const effect = (args.split(/\s+/)[0] || 'normal').toLowerCase();

  if (!EFFECTS.includes(effect)) {
    await reply(sock, jid, message, `Efek tidak dikenal. Pilihan: ${EFFECTS.join(', ')}. Ketik \`.menu\` untuk bantuan.`);
    return;
  }

  let imageMessage = content.imageMessage;
  const context = getContext(content);

  if (!imageMessage && context?.quotedMessage) {
    imageMessage = unwrapMessage(context.quotedMessage).imageMessage;
  }

  if (!imageMessage) {
    await reply(sock, jid, message, 'Kirim gambar dengan caption `.sticker` atau balas gambar tersebut.');
    return;
  }

  if (heavyTasks.isFull()) {
    await reply(sock, jid, message, BUSY_TEXT);
    return;
  }

  try {
    const input = await downloadImage(imageMessage, deps.download);
    const sticker = await heavyTasks.run(() => imageSticker(input, effect));
    await sock.sendMessage(jid, { sticker }, { quoted: message });
  } catch (error) {
    await reply(
      sock,
      jid,
      message,
      `Gagal membuat stiker: ${userMessage(error, 'Pastikan file adalah gambar yang valid, lalu coba lagi.')}`,
    );
  }
}

const COMMANDS = {
  menu: menuCommand,
  help: menuCommand,
  start: menuCommand,
  ai: aiCommand,
  brat: bratCommand,
  sticker: stickerCommand,
  soundsticker: soundStickerCommand,
  ss: soundStickerCommand,
  vid: videoCommand,
};

// ---------------------------------------------------------------------------
// Entry point handler
// ---------------------------------------------------------------------------

/**
 * @param {*} sock  socket Baileys
 * @param {*} message  satu pesan dari messages.upsert
 * @param {{ download?: Function }} [deps]  untuk pengujian
 */
export async function handleMessage(sock, message, deps = {}) {
  if (!message.message || message.key.fromMe) return;

  const jid = message.key.remoteJid;

  if (!jid || jid === 'status@broadcast' || !isChatAllowed(jid, message.key.remoteJidAlt)) return;

  const content = unwrapMessage(message.message);
  const parsed = parseCommand(getText(content));

  if (!parsed) return;

  const run = COMMANDS[parsed.cmd];

  if (!run) return; // perintah tidak dikenal: abaikan

  // Kunci rate limit = pengirim sebenarnya (di grup: participant), bukan JID grup.
  const sender = message.key.participant ?? jid;
  const limit = generalLimiter.check(sender);

  if (!limit.allowed) {
    if (limit.notify) {
      await reply(sock, jid, message, '⏳ Terlalu banyak permintaan. Tunggu sebentar.');
    }
    return;
  }

  await run({
    sock,
    jid,
    message,
    content,
    sender,
    args: parsed.args,
    deps: {
      download: deps.download ?? downloadContentFromMessage,
      fetchVideoMedia: deps.fetchVideoMedia,
      video: deps.video,
    },
  });
}