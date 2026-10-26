
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  downloadContentFromMessage,
} from '@whiskeysockets/baileys';

import pino from 'pino';
import qrcode from 'qrcode-terminal';
import WebP from 'node-webpmux';

const PYTHON_URL = 'http://127.0.0.1:8765/process';
const AUTH_DIR = './auth_info';
const MAX_INPUT_SIZE = 10 * 1024 * 1024;
const STICKER_PACK = 'OrangKita';
const STICKER_AUTHOR = '@dika.kita.bot';

const logger = pino({ level: 'silent' });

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

async function downloadImage(message) {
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
}


function buildStickerExif() {
  const metadata = {
    'sticker-pack-id': 'com.dikakita.orangkita',
    'sticker-pack-name': STICKER_PACK,
    'sticker-pack-publisher': STICKER_AUTHOR,
    emojis: [],
  };

  const jsonBuffer = Buffer.from(JSON.stringify(metadata), 'utf8');

  // Header EXIF untuk metadata stiker WhatsApp.
  const exifHeader = Buffer.from([
    0x49, 0x49, 0x2a, 0x00,
    0x08, 0x00, 0x00, 0x00,
    0x01, 0x00,
    0x41, 0x57,
    0x07, 0x00,
    0x00, 0x00,
    0x00, 0x00,
    0x16, 0x00, 0x00, 0x00,
  ]);

  exifHeader.writeUInt32LE(jsonBuffer.length, 14);

  return Buffer.concat([exifHeader, jsonBuffer]);
}

async function callPython(payload) {
  const response = await fetch(PYTHON_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(60000),
  });

  const data = await response.json();

  if (!response.ok) {
    throw new Error(data.error ?? 'Pemrosesan gambar gagal.');
  }

  if (!data.image) {
    throw new Error('Server Python tidak mengembalikan gambar.');
  }

  const imageBuffer = Buffer.from(data.image, 'base64');

  const sticker = new WebP.Image();
  await sticker.load(imageBuffer);

  // Berikan EXIF sebagai properti image sebelum disimpan.
  sticker.exif = buildStickerExif();

  return await sticker.save(null);
}


async function handleMessage(sock, message) {
  if (!message.message || message.key.fromMe) return;

  const jid = message.key.remoteJid;

  if (!jid || jid === 'status@broadcast') return;

  const content = unwrapMessage(message.message);
  const text = getText(content);
  const lower = text.toLowerCase();
  const context = getContext(content);

  if (!text.startsWith('.')) return;

  if (lower === '.menu' || lower === '.help') {
    await sock.sendMessage(
      jid,
      {
        text: [
          '🤖 *STIKERBOT PYTHON*',
          '',
          '• `.menu` — bantuan',
          '• `.stiker` — gambar menjadi stiker',
          '• `.stiker bulat` — sudut membulat',
          '• `.stiker hitam` — efek hitam putih',
          '• `.stiker balik` — membalik gambar',
          '• `.brat TEKS` — stiker teks meme',
          '',
          'Kirim gambar dengan caption `.stiker`',
          'atau balas gambar dengan `.stiker`.',
        ].join('\n'),
      },
      { quoted: message },
    );
    return;
  }

  if (lower.startsWith('.brat')) {
    const memeText = text.slice(5).trim();

    try {
      const sticker = await callPython({
        action: 'text',
        text: memeText,
      });

      await sock.sendMessage(
        jid,
        { sticker },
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

  if (!lower.startsWith('.stiker')) return;

  const effect = lower.split(/\s+/)[1] || 'normal';
  const allowed = ['normal', 'bulat', 'hitam', 'balik'];

  if (!allowed.includes(effect)) {
    await sock.sendMessage(
      jid,
      { text: 'Efek tidak dikenal. Ketik .menu untuk bantuan.' },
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
        text: 'Kirim gambar dengan caption .stiker atau balas gambar tersebut.',
      },
      { quoted: message },
    );
    return;
  }

  try {
    const input = await downloadImage(imageMessage);

    const sticker = await callPython({
      action: 'image',
      image: input.toString('base64'),
      effect,
    });

    await sock.sendMessage(
      jid,
      { sticker },
      { quoted: message },
    );
  } catch (error) {
    console.error('Pemrosesan gagal:', error.stack || error);

    await sock.sendMessage(
      jid,
      { text: `Gagal membuat stiker: ${error.message}` },
      { quoted: message },
    );
  }
}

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
      console.log('\nPindai QR ini melalui WhatsApp > Perangkat tertaut:');
      qrcode.generate(qr, { small: true });
    }

    if (connection === 'open') {
      console.log('StikerBot berhasil terhubung ke WhatsApp!');
    }

    if (connection === 'close') {
      const status = lastDisconnect?.error?.output?.statusCode;

      if (status === DisconnectReason.loggedOut) {
        console.error(
          'Sesi WhatsApp keluar. Tautkan perangkat kembali secara manual.',
        );
        return;
      }

      console.log('Koneksi terputus. Mencoba menghubungkan ulang...');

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
