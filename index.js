import 'dotenv/config';

import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
} from '@whiskeysockets/baileys';

import pino from 'pino';
import qrcode from 'qrcode-terminal';

import { handleMessage } from './lib/handler.js';
import { checkModel } from './lib/ai.js';
import { resolveWaVersion } from './lib/wa-version.js';

// ---------------------------------------------------------------------------
// Konfigurasi
// ---------------------------------------------------------------------------

const AUTH_DIR = process.env.AUTH_DIR ?? './auth_info';
const logger = pino({ level: process.env.LOG_LEVEL ?? 'warn' });

if (!process.env.GROQ_API_KEY) {
  console.warn('⚠️  GROQ_API_KEY belum diisi — perintah .ai tidak akan berfungsi.');
} else {
  checkModel(); // tidak di-await; hanya memberi peringatan di log
}

// Error tak terduga dicatat, bukan mematikan bot.
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled rejection:', reason);
});

// ---------------------------------------------------------------------------
// Koneksi WhatsApp
// ---------------------------------------------------------------------------

const MAX_RECONNECT_DELAY_MS = 30_000;
// 405 = WhatsApp menolak versi klien. Mencoba tiap 30 dtk tidak membantu dan hanya membebani;
// perpanjang jedanya, tapi tetap coba lagi karena versi live bisa pulih sendiri.
const MAX_VERSION_REJECTED_DELAY_MS = 300_000;
const HTTP_VERSION_REJECTED = 405;

let reconnectTimer;
let reconnectCount = 0;

/**
 * Jadwalkan startBot() dengan jeda tertentu. Jika startBot() sendiri gagal (mis. folder sesi
 * tidak terbaca), percobaan dijadwalkan lagi dengan backoff; tanpa ini bot mati diam-diam.
 */
function scheduleStart(delay) {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    startBot().catch((error) => {
      console.error('Gagal memulai/menyambung ulang:', error);
      reconnectCount++;
      scheduleStart(Math.min(3000 * 2 ** (reconnectCount - 1), MAX_RECONNECT_DELAY_MS));
    });
  }, delay);
}

async function startBot() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version: waVersion, source, reason: versionReason } = await resolveWaVersion();
  console.log(`📱 WhatsApp Web version: ${waVersion.join('.')} (${source})`);
  if (source === 'fallback') {
    console.warn(
      `⚠️  Gagal mengambil versi WA Web terbaru (${versionReason}). Memakai versi bawaan Baileys, ` +
      'yang bisa ditolak WhatsApp dengan 405. Cek akses ke web.whatsapp.com dari server ' +
      'atau set WA_VERSION=2.3000.<revisi> di .env.',
    );
  }

  const sock = makeWASocket({
    version: waVersion,
    auth: state,
    logger,
    markOnlineOnConnect: false,
    syncFullHistory: false,
    browser: ['OrangKita Bot', 'Chrome', '120.0.0'],
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', (update) => {
    const { connection, qr, lastDisconnect } = update;
    const status = lastDisconnect?.error?.output?.statusCode;

    if (connection || lastDisconnect) {
      console.log('📡 Connection update:', JSON.stringify({
        connection,
        statusCode: status,
        errorMessage: lastDisconnect?.error?.message,
      }));
    }

    if (qr) {
      console.log('\nPindai QR ini melalui WhatsApp › Perangkat tertaut:');
      qrcode.generate(qr, { small: true });
    }

    if (connection === 'open') {
      reconnectCount = 0;
      console.log('✅ OrangKita StikerBot berhasil terhubung ke WhatsApp!');
      return;
    }

    if (connection !== 'close') return;

    // Dua kasus ini tidak bisa diperbaiki dengan reconnect.
    if (status === DisconnectReason.loggedOut) {
      console.error('❌ Sesi keluar. Hapus folder auth_info/ lalu jalankan ulang untuk scan QR baru.');
      process.exit(1);
    }

    if (status === DisconnectReason.connectionReplaced) {
      console.error('❌ Sesi digantikan oleh perangkat/instans lain. Pastikan hanya satu bot yang berjalan.');
      process.exit(1);
    }

    // restartRequired normal terjadi setelah pairing: sambung ulang segera.
    // Selain itu: backoff eksponensial tanpa batas, maksimal 30 detik.
    let delay = 500;

    if (status !== DisconnectReason.restartRequired) {
      reconnectCount++;
      const cap = status === HTTP_VERSION_REJECTED ? MAX_VERSION_REJECTED_DELAY_MS : MAX_RECONNECT_DELAY_MS;
      delay = Math.min(3000 * 2 ** (reconnectCount - 1), cap);
    }

    if (status === HTTP_VERSION_REJECTED && reconnectCount === 3) {
      console.error(
        `❌ WhatsApp menolak koneksi dengan 405 (versi klien ${waVersion.join('.')}, sumber: ${source}). ` +
        'Sesi di auth_info/ TIDAK rusak — jangan dihapus. Perbarui @whiskeysockets/baileys ' +
        'atau set WA_VERSION di .env; jeda reconnect kini diperpanjang.',
      );
    }

    const reason = lastDisconnect?.error?.message ?? 'tidak diketahui';
    console.log(`🔄 Koneksi terputus (${reason}). Reconnect dalam ${delay / 1000}s (percobaan ke-${reconnectCount})...`);

    scheduleStart(delay);
  });

  sock.ev.on('messages.upsert', ({ messages, type }) => {
    if (type !== 'notify') return;

    // Tidak di-await berurutan: satu .ai yang lambat tidak boleh menahan pesan lain.
    for (const message of messages) {
      handleMessage(sock, message).catch((error) => {
        console.error('Kesalahan pesan:', error.message);
      });
    }
  });
}

scheduleStart(0);