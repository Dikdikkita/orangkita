
import sharp from 'sharp';
import { createCanvas } from '@napi-rs/canvas';
import WebP from 'node-webpmux';

const SIZE = 512;
const MAX_INPUT = 10 * 1024 * 1024;
const MAX_TEXT = 300;

const STICKER_PACK = process.env.STICKER_PACK ?? 'OrangKita';
const STICKER_AUTHOR = process.env.STICKER_AUTHOR ?? '@dika.kita.bot';

// ---------------------------------------------------------------------------
// EXIF metadata untuk stiker WhatsApp
// ---------------------------------------------------------------------------

export function buildStickerExif() {
  const metadata = {
    'sticker-pack-id': 'com.dikakita.orangkita',
    'sticker-pack-name': STICKER_PACK,
    'sticker-pack-publisher': STICKER_AUTHOR,
    emojis: [],
  };

  const jsonBuffer = Buffer.from(JSON.stringify(metadata), 'utf8');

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

// ---------------------------------------------------------------------------
// Konversi ke WebP dengan quality fallback
// ---------------------------------------------------------------------------

async function injectExif(webpBuffer) {
  const sticker = new WebP.Image();
  await sticker.load(webpBuffer);
  sticker.exif = buildStickerExif();
  return sticker.save(null);
}

async function toWebP(sharpInstance) {
  for (const quality of [55, 45, 35, 25]) {
    const buf = await sharpInstance
      .clone()
      .webp({ quality, effort: 4 })
      .toBuffer();

    if (buf.length <= 100 * 1024) {
      return injectExif(buf);
    }
  }

  throw new Error('Hasil gambar terlalu besar untuk batas ukuran stiker (100KB).');
}

// ---------------------------------------------------------------------------
// Buat SVG mask rounded rectangle untuk efek bulat
// ---------------------------------------------------------------------------

function roundedMaskSvg(radius) {
  return Buffer.from(
    `<svg width="${SIZE}" height="${SIZE}">` +
    `<rect x="0" y="0" width="${SIZE}" height="${SIZE}" rx="${radius}" ry="${radius}" fill="white"/>` +
    `</svg>`,
  );
}

// ---------------------------------------------------------------------------
// IMAGE STICKER — pengganti image_sticker() Python
// ---------------------------------------------------------------------------

export async function imageSticker(inputBuffer, effect = 'normal') {
  if (!inputBuffer || inputBuffer.length > MAX_INPUT) {
    throw new Error('Gambar kosong atau melebihi 10 MB.');
  }

  const allowed = ['normal', 'bulat', 'hitam', 'balik'];

  if (!allowed.includes(effect)) {
    throw new Error('Efek tidak dikenal.');
  }

  // Baca metadata gambar untuk validasi resolusi.
  const meta = await sharp(inputBuffer).metadata();

  if ((meta.width ?? 0) * (meta.height ?? 0) > 20_000_000) {
    throw new Error('Resolusi gambar terlalu besar.');
  }

  // Resize dengan mempertahankan aspek rasio, terapkan efek, ambil raw RGBA.
  let pipeline = sharp(inputBuffer)
    .rotate() // auto-rotate berdasarkan EXIF
    .resize(SIZE, SIZE, { fit: 'inside', withoutEnlargement: false })
    .ensureAlpha();

  if (effect === 'hitam') {
    pipeline = pipeline.grayscale();
  } else if (effect === 'balik') {
    pipeline = pipeline.flop();
  }

  // Ambil raw pixel data RGBA agar bisa di-composite dengan benar.
  const { data: rawData, info } = await pipeline
    .raw()
    .toBuffer({ resolveWithObject: true });

  const { width: rw, height: rh, channels } = info;
  const left = Math.floor((SIZE - rw) / 2);
  const top = Math.floor((SIZE - rh) / 2);

  // Letakkan di tengah kanvas transparan 512×512.
  let result = sharp({
    create: {
      width: SIZE,
      height: SIZE,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  }).composite([{
    input: rawData,
    raw: { width: rw, height: rh, channels },
    left,
    top,
  }]);

  if (effect === 'bulat') {
    const mask = roundedMaskSvg(90);
    const intermediateBuf = await result.png().toBuffer();
    result = sharp(intermediateBuf).composite([
      { input: mask, blend: 'dest-in' },
    ]);
  }

  return toWebP(result);
}

// ---------------------------------------------------------------------------
// TEXT STICKER (gaya .brat) — pengganti text_sticker() Python
// ---------------------------------------------------------------------------

/**
 * Ukur lebar teks pada konteks canvas dengan font tertentu.
 */
function measureText(ctx, text, fontSize) {
  ctx.font = `${fontSize}px Sans`;
  return ctx.measureText(text).width;
}

/**
 * Cari font size terbesar agar sebuah kata muat dalam maxWidth.
 */
function fitFontSize(ctx, word, maxWidth, maxHeight, maxSize = 180) {
  for (let size = maxSize; size >= 8; size--) {
    ctx.font = `${size}px Sans`;
    const m = ctx.measureText(word);
    const w = m.width;
    const h = m.actualBoundingBoxAscent + m.actualBoundingBoxDescent;

    if (w <= maxWidth && h <= maxHeight) {
      return { size, w, h };
    }
  }

  return { size: 8, w: measureText(ctx, word, 8), h: 8 };
}

/**
 * Susun kata-kata menjadi baris berdasarkan lebar kanvas.
 */
function buildLines(ctx, words, maxWidth) {
  const lines = [];
  let current = [];
  let currentWidth = 0;

  for (const item of words) {
    ctx.font = `${item.size}px Sans`;
    const spaceWidth = ctx.measureText(' ').width;
    const extra = current.length > 0 ? spaceWidth + item.w : item.w;

    if (current.length > 0 && currentWidth + extra > maxWidth) {
      lines.push(current);
      current = [item];
      currentWidth = item.w;
    } else {
      current.push(item);
      currentWidth += extra;
    }
  }

  if (current.length > 0) lines.push(current);

  return lines;
}



export async function textSticker(text) {
  text = text.trim();

  if (!text) {
    throw new Error('Gunakan .brat diikuti teks.');
  }

  if (text.length > MAX_TEXT) {
    throw new Error('Maksimum teks adalah 300 karakter.');
  }

  const words = text.split(/\s+/).filter(Boolean);

  if (words.length === 0) {
    throw new Error('Teks tidak boleh kosong.');
  }

  const canvas = createCanvas(SIZE, SIZE);
  const ctx = canvas.getContext('2d');

  const pad = 12;
  const maxWidth = SIZE - pad * 2;
  const maxHeight = SIZE - pad * 2;

  // --- Hitung ukuran font optimal per kata ---
  const wordData = words.map((word) => {
    const { size, w, h } = fitFontSize(ctx, word, maxWidth, maxHeight);
    return { word, size, w, h };
  });

  // --- Susun baris ---
  let lines = buildLines(ctx, wordData, maxWidth);

  // --- Hitung total tinggi dan skala jika diperlukan ---
  const GAP_Y = 8;
  let totalH = lines.reduce((acc, line) => {
    return acc + Math.max(...line.map((i) => i.h));
  }, 0) + GAP_Y * (lines.length - 1);

  // Jika overflow tinggi, turunkan semua font secara proporsional
  if (totalH > maxHeight) {
    const scale = maxHeight / totalH;

    const scaled = wordData.map((item) => {
      const newSize = Math.max(8, Math.floor(item.size * scale));
      const { size, w, h } = fitFontSize(ctx, item.word, maxWidth, maxHeight, newSize);
      return { ...item, size, w, h };
    });

    lines = buildLines(ctx, scaled, maxWidth);
    totalH = lines.reduce((acc, line) => {
      return acc + Math.max(...line.map((i) => i.h));
    }, 0) + GAP_Y * (lines.length - 1);
  }

  // --- Gambar ke canvas ---
  ctx.fillStyle = 'white';
  ctx.fillRect(0, 0, SIZE, SIZE);

  ctx.fillStyle = 'black';

  let y = pad + (maxHeight - totalH) / 2;

  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    const lineH = Math.max(...line.map((i) => i.h));
    const isLastLine = li === lines.length - 1;

    const totalWordW = line.reduce((acc, i) => acc + i.w, 0);
    const gap = line.length > 1 && !isLastLine
      ? (maxWidth - totalWordW) / (line.length - 1)
      : null;

    let x = pad;

    for (let wi = 0; wi < line.length; wi++) {
      const item = line[wi];
      ctx.font = `${item.size}px Sans`;
      const m = ctx.measureText(item.word);
      const ascent = m.actualBoundingBoxAscent;

      ctx.fillText(item.word, x, y + ascent);

      if (wi < line.length - 1) {
        if (gap !== null) {
          x += item.w + gap;
        } else {
          ctx.font = `${item.size}px Sans`;
          x += item.w + ctx.measureText(' ').width;
        }
      }
    }

    y += lineH + GAP_Y;
  }

  // Konversi canvas → WebP via sharp
  const pngBuffer = canvas.toBuffer('image/png');

  return toWebP(sharp(pngBuffer));
}
