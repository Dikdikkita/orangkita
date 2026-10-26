
import 'dotenv/config';

import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  downloadContentFromMessage,
} from '@whiskeysockets/baileys';

import pino from 'pino';
import qrcode from 'qrcode-terminal';

import { imageSticker, textSticker } from './lib/sticker.js';

// ---------------------------------------------------------------------------
// Konfigurasi (baca dari .env atau gunakan default)
// ---------------------------------------------------------------------------

const AUTH_DIR = process.env.AUTH_DIR ?? './auth_info';
const MAX_INPUT_SIZE = 10 * 1024 * 1024;

const RATE_LIMIT_WINDOW_MS = Number(process.env.RATE_LIMIT_WINDOW_MS ?? 5000);
const RATE_LIMIT_MAX = Number(process.env.RATE_LIMIT_MAX ?? 3);

// ---------------------------------------------------------------------------
// Rate limiter sederhana berbasis Map (per JID)
// ---------------------------------------------------------------------------

/** @type {Map<string, number[]>} */
const rateLimitMap = new Map();

/**
 * Kembalikan true jika JID masih diizinkan dalam window waktu ini.
 * Timestamps lama dibersihkan secara otomatis.
 */
function isAllowed(jid) {
  const now = Date.now();
  const timestamps = (rateLimitMap.get(jid) ?? []).filter(
    (t) => now - t < RATE_LIMIT_WINDOW_MS,
  );

  if (timestamps.length >= RATE_LIMIT_MAX) {
    rateLimitMap.set(jid, timestamps);
    return false;
  }

  timestamps.push(now);
  rateLimitMap.set(jid, timestamps);
  return true;
}

// ---------------------------------------------------------------------------
// Logger & konstan
// ---------------------------------------------------------------------------

const logger = pino({ level: 'silent' });

// ---------------------------------------------------------------------------
// Helper — bongkar pesan bersarang (ephemeral, view-once, dll)
// ---------------------------------------------------------------------------

function unwrapMessage(message) {
  let content = message;

  while (content) {
    const next =
      content.ephemeralMessage?.message ??
      content.viewOnceMessage?.message ??
      content.viewOnceMessageV2?.message ??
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

// ---------------------------------------------------------------------------
// Download gambar dari pesan WhatsApp (dengan retry)
// ---------------------------------------------------------------------------

const MAX_RETRIES = 3;

async function downloadImage(message) {
  let lastError;

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      const stream = await downloadContentFromMessage(message, 'image');
      const chunks = [];
      let total = 0;

      for await (const chunk of stream) {
        total += chunk.length;

        if (total > MAX_INPUT_SIZE) {
          throw new Error('Gambar melebihi batas 10 MB.');
        }

        chunks.push(chunk);
      }

      if (total === 0) {
        throw new Error('Gambar kosong atau gagal diunduh.');
      }

      return Buffer.concat(chunks);
    } catch (error) {
      lastError = error;

      // Jangan retry jika error bukan masalah jaringan.
      if (error.message.includes('melebihi batas') || error.message.includes('kosong')) {
        throw error;
      }

      if (attempt < MAX_RETRIES) {
        await new Promise((r) => setTimeout(r, 1000 * attempt));
      }
    }
  }

  throw lastError;
}

// ---------------------------------------------------------------------------
// Handler pesan
// ---------------------------------------------------------------------------

async function handleMessage(sock, message) {
  if (!message.message || message.key.fromMe) return;

  const jid = message.key.remoteJid;

  if (!jid || jid === 'status@broadcast') return;

  const content = unwrapMessage(message.message);
  const text = getText(content);
  const lower = text.toLowerCase();
  const context = getContext(content);

  if (!text.startsWith('.')) return;

  // --- .menu / .help ---
  if (lower === '.menu' || lower === '.help') {
    await sock.sendMessage(
      jid,
      {
        text: [
          '🤖 *ORANGKITA STIKERBOT*',
          '',
          '• `.menu` — tampilkan bantuan ini',
          '• `.stiker` — gambar menjadi stiker',
          '• `.stiker bulat` — stiker sudut membulat',
          '• `.stiker hitam` — stiker efek hitam putih',
          '• `.stiker balik` — stiker di-mirror',
          '• `.brat TEKS` — stiker teks gaya brat',
          '',
          'Kirim gambar dengan caption `.stiker`',
          'atau balas gambar dengan `.stiker`.',
        ].join('\n'),
      },
      { quoted: message },
    );
    return;
  }

  // --- .brat ---
  if (lower.startsWith('.brat')) {
    if (!isAllowed(jid)) {
      await sock.sendMessage(
        jid,
        { text: '⏳ Terlalu banyak permintaan. Tunggu sebentar.' },
        { quoted: message },
      );
      return;
    }

    const memeText = text.slice(5).trim();

    try {
      const stickerBuffer = await textSticker(memeText);

      await sock.sendMessage(
        jid,
        { sticker: stickerBuffer },
        { quoted: message },
      );
    } catch (error) {
      await sock.sendMessage(
        jid,
        { text: `Gagal membuat stiker: ${error.message}` },
        { quoted: message },
      );
    }

    return;
  }

  // --- .stiker ---
  if (!lower.startsWith('.stiker')) return;

  if (!isAllowed(jid)) {
    await sock.sendMessage(
      jid,
      { text: '⏳ Terlalu banyak permintaan. Tunggu sebentar.' },
      { quoted: message },
    );
    return;
  }

  const effect = lower.split(/\s+/)[1] || 'normal';
  const allowed = ['normal', 'bulat', 'hitam', 'balik'];

  if (!allowed.includes(effect)) {
    await sock.sendMessage(
      jid,
      { text: 'Efek tidak dikenal. Ketik `.menu` untuk bantuan.' },
      { quoted: message },
    );
    return;
  }

  let imageMessage = content.imageMessage;

  if (!imageMessage && context?.quotedMessage) {
    const quoted = unwrapMessage(context.quotedMessage);
    imageMessage = quoted.imageMessage;
  }

  if (!imageMessage) {
    await sock.sendMessage(
      jid,
      {
        text: 'Kirim gambar dengan caption `.stiker` atau balas gambar tersebut.',
      },
      { quoted: message },
    );
    return;
  }

  try {
    const input = await downloadImage(imageMessage);
    const stickerBuffer = await imageSticker(input, effect);

    await sock.sendMessage(
      jid,
      { sticker: stickerBuffer },
      { quoted: message },
    );
  } catch (error) {
    console.error('Pemrosesan gagal:', error.stack ?? error);

    await sock.sendMessage(
      jid,
      { text: `Gagal membuat stiker: ${error.message}` },
      { quoted: message },
    );
  }
}

// ---------------------------------------------------------------------------
// Koneksi WhatsApp
// ---------------------------------------------------------------------------

let reconnectTimer;

async function startBot() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

  const sock = makeWASocket({
    auth: state,
    logger,
    markOnlineOnConnect: false,
    syncFullHistory: false,
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', ({ connection, qr, lastDisconnect }) => {
    if (qr) {
      console.log('\nPindai QR ini melalui WhatsApp › Perangkat tertaut:');
      qrcode.generate(qr, { small: true });
    }

    if (connection === 'open') {
      console.log('✅ OrangKita StikerBot berhasil terhubung ke WhatsApp!');
    }

    if (connection === 'close') {
      const status = lastDisconnect?.error?.output?.statusCode;

      if (status === DisconnectReason.loggedOut) {
        console.error(
          '❌ Sesi WhatsApp keluar. Hapus folder auth_info/ lalu jalankan ulang.',
        );
        return;
      }

      console.log('🔄 Koneksi terputus. Mencoba menghubungkan ulang...');

      clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(() => {
        startBot().catch(console.error);
      }, 3000);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const message of messages) {
      try {
        await handleMessage(sock, message);
      } catch (error) {
        console.error('Kesalahan pesan:', error.message);
      }
    }
  });
}

startBot().catch(console.error);
