import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';

import { buildStickerExif, imageSticker, textSticker } from '../lib/sticker.js';
import { UserError } from '../lib/util.js';

const isWebp = (buf) =>
  buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP';

const solid = (width, height, format = 'jpeg') =>
  sharp({ create: { width, height, channels: 3, background: { r: 200, g: 80, b: 30 } } })[format]().toBuffer();

describe('imageSticker', () => {
  for (const effect of ['normal', 'round', 'bw', 'flip']) {
    it(`efek ${effect} menghasilkan WebP 512×512 di bawah batas ukuran`, async () => {
      const out = await imageSticker(await solid(800, 600), effect);
      assert.ok(isWebp(out));
      assert.ok(out.length < 110 * 1024);
      const meta = await sharp(out).metadata();
      assert.equal(meta.width, 512);
      assert.equal(meta.height, 512);
    });
  }

  it('menolak efek tidak dikenal, input kosong, dan resolusi berlebihan', async () => {
    await assert.rejects(imageSticker(await solid(10, 10), 'aneh'), UserError);
    // nama efek lama (bahasa Indonesia) sudah tidak berlaku
    for (const old of ['bulat', 'hitam', 'balik']) {
      await assert.rejects(imageSticker(await solid(10, 10), old), UserError, old);
    }
    await assert.rejects(imageSticker(Buffer.alloc(0)), UserError);
    await assert.rejects(imageSticker(await solid(5000, 5000, 'png')), /Resolusi/);
  });

  it('gambar noise yang sulit dikompres tetap lolos atau ditolak dengan UserError', async () => {
    const raw = Buffer.alloc(600 * 600 * 3);
    for (let i = 0; i < raw.length; i++) raw[i] = (i * 2654435761) >>> 24;
    const png = await sharp(raw, { raw: { width: 600, height: 600, channels: 3 } }).png().toBuffer();
    try {
      assert.ok(isWebp(await imageSticker(png)));
    } catch (error) {
      assert.ok(error instanceof UserError);
    }
  });
});

describe('textSticker', () => {
  it('menghasilkan WebP dari teks pendek dan panjang', async () => {
    assert.ok(isWebp(await textSticker('halo')));
    assert.ok(isWebp(await textSticker('halo dunia ini tes brat panjang sekali dengan banyak kata')));
  });

  it('menolak teks kosong atau lebih dari 300 karakter', async () => {
    await assert.rejects(textSticker('   '), UserError);
    await assert.rejects(textSticker('a'.repeat(301)), /Maksimum/);
  });
});

describe('buildStickerExif', () => {
  it('memuat metadata pack dan panjang JSON yang benar', () => {
    const exif = buildStickerExif();
    const json = exif.subarray(22).toString('utf8');
    assert.equal(exif.readUInt32LE(14), Buffer.byteLength(json));
    const meta = JSON.parse(json);
    assert.equal(meta['sticker-pack-name'], 'OrangKita');
    assert.ok(meta['sticker-pack-id']);
  });
});