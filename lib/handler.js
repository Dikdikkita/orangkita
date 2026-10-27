// ---------------------------------------------------------------------------
// Handler pesan & perintah
// ---------------------------------------------------------------------------

import { downloadContentFromMessage } from '@whiskeysockets/baileys';

import { imageSticker, textSticker } from './sticker.js';
import { askAI } from './ai.js';
import { AI_NAME } from './persona.js';
import { UserError, createLimiter, createSemaphore, parseCommand } from './util.js';

// ---------------------------------------------------------------------------
// Konfigurasi
// ---------------------------------------------------------------------------

const MAX_INPUT_SIZE = 10 * 1024 * 1024;
const MAX_RETRIES = 3;
const EFFECTS = ['normal', 'bulat', 'hitam', 'balik'];

const num = (name, fallback) => Number(process.env[name] ?? fallback);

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

// Pembuatan stiker memakai CPU/memori; jalankan maksimal 2 sekaligus.
const heavyTasks = createSemaphore(2);

// Pembatasan chat (opsional). Kosong = semua chat boleh.
const ALLOW_GROUPS = (process.env.ALLOW_GROUPS ?? 'true').toLowerCase() !== 'false';
const ALLOWED_CHATS = new Set(
  (process.env.ALLOWED_CHATS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
);

function isChatAllowed(jid) {
  if (!ALLOW_GROUPS && jid.endsWith('@g.us')) return false;
  return ALLOWED_CHATS.size === 0 || ALLOWED_CHATS.has(jid);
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
      content.documentWithCaptionMessage?.message;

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
    ''
  ).trim();
}

function getContext(content) {
  return (
    content.extendedTextMessage?.contextInfo ??
    content.imageMessage?.contextInfo ??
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
      '🤖 *ORANGKITA STIKERBOT*',
      '',
      '• `.menu` — tampilkan bantuan ini',
      '• `.stiker` — gambar menjadi stiker',
      '• `.stiker bulat` — stiker sudut membulat',
      '• `.stiker hitam` — stiker efek hitam putih',
      '• `.stiker balik` — stiker di-mirror',
      '• `.brat TEKS` — stiker teks gaya brat',
      `• \`.ai PERTANYAAN\` — tanya AI (${AI_NAME})`,
      '',
      'Kirim gambar dengan caption `.stiker`',
      'atau balas gambar dengan `.stiker`.',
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

async function stikerCommand({ sock, jid, message, content, args, deps }) {
  const effect = (args.split(/\s+/)[0] || 'normal').toLowerCase();

  if (!EFFECTS.includes(effect)) {
    await reply(sock, jid, message, 'Efek tidak dikenal. Ketik `.menu` untuk bantuan.');
    return;
  }

  let imageMessage = content.imageMessage;
  const context = getContext(content);

  if (!imageMessage && context?.quotedMessage) {
    imageMessage = unwrapMessage(context.quotedMessage).imageMessage;
  }

  if (!imageMessage) {
    await reply(sock, jid, message, 'Kirim gambar dengan caption `.stiker` atau balas gambar tersebut.');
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
  ai: aiCommand,
  brat: bratCommand,
  stiker: stikerCommand,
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

  if (!jid || jid === 'status@broadcast' || !isChatAllowed(jid)) return;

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
    deps: { download: deps.download ?? downloadContentFromMessage },
  });
}
