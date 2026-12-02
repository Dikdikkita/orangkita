import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  assertSafeMediaUrl,
  clipCaption,
  extractTiktokUrl,
  isAllowedMediaHost,
  isBlockedAddress,
  isLikelyTiktokPost,
  normalizeMedia,
  parseTiktokArgs,
  resetTiktokBreaker,
  resolveTiktok,
  sniffMedia,
} from '../lib/tiktok.js';
import { UserError } from '../lib/util.js';

describe('extractTiktokUrl', () => {
  it('mengambil tautan lengkap, pendek, dan memotong tanda baca', () => {
    assert.equal(
      extractTiktokUrl('lihat https://www.tiktok.com/@user/video/1234567890 ya'),
      'https://www.tiktok.com/@user/video/1234567890',
    );
    assert.equal(
      extractTiktokUrl('https://vt.tiktok.com/ZSdGG1Y1k/'),
      'https://vt.tiktok.com/ZSdGG1Y1k/',
    );
    assert.equal(extractTiktokUrl('(https://vm.tiktok.com/abc123/)'), 'https://vm.tiktok.com/abc123/');
  });

  it('menolak domain asing', () => {
    assert.equal(extractTiktokUrl('https://example.com/tiktok.com/video'), '');
  });
});

describe('isLikelyTiktokPost', () => {
  it('menerima video, foto, dan tautan pendek', () => {
    assert.equal(isLikelyTiktokPost('https://www.tiktok.com/@u/video/123'), true);
    assert.equal(isLikelyTiktokPost('https://www.tiktok.com/@u/photo/123'), true);
    assert.equal(isLikelyTiktokPost('https://vt.tiktok.com/ABC/'), true);
    assert.equal(isLikelyTiktokPost('https://www.tiktok.com/@u'), false);
  });
});

describe('parseTiktokArgs', () => {
  it('mendeteksi mode auto dan mp3', () => {
    assert.deepEqual(parseTiktokArgs('https://vt.tiktok.com/abc/'), {
      mode: 'auto',
      url: 'https://vt.tiktok.com/abc/',
    });
    assert.deepEqual(parseTiktokArgs('mp3 https://vt.tiktok.com/abc/'), {
      mode: 'mp3',
      url: 'https://vt.tiktok.com/abc/',
    });
    assert.equal(parseTiktokArgs('audio').mode, 'mp3');
    assert.equal(parseTiktokArgs('musik').mode, 'auto', 'kata "musik" bukan lagi argumen perintah');
  });
});

describe('host dan alamat', () => {
  it('hanya mengizinkan CDN TikTok/tikwm', () => {
    assert.equal(isAllowedMediaHost('v16m.tiktokcdn-us.com'), true);
    assert.equal(isAllowedMediaHost('tikwm.com'), true);
    assert.equal(isAllowedMediaHost('example.com'), false);
    assert.equal(isAllowedMediaHost('tiktok.com.evil.com'), false);
  });

  it('menolak alamat privat', () => {
    assert.equal(isBlockedAddress('127.0.0.1'), true);
    assert.equal(isBlockedAddress('10.0.0.5'), true);
    assert.equal(isBlockedAddress('169.254.169.254'), true);
    assert.equal(isBlockedAddress('::1'), true);
    assert.equal(isBlockedAddress('1.1.1.1'), false);
  });
});

describe('assertSafeMediaUrl', () => {
  it('menolak http, IP privat, dan host asing', async () => {
    await assert.rejects(() => assertSafeMediaUrl('http://tikwm.com/a'), UserError);
    await assert.rejects(() => assertSafeMediaUrl('https://127.0.0.1/a'), UserError);
    await assert.rejects(() => assertSafeMediaUrl('https://example.com/a.mp4'), UserError);
  });

  it('menolak host yang resolve ke IP privat', async () => {
    await assert.rejects(
      () =>
        assertSafeMediaUrl('https://v16.tiktokcdn.com/play.mp4', {
          lookup: async () => [{ address: '127.0.0.1', family: 4 }],
        }),
      UserError,
    );
  });

  it('menerima CDN yang resolve ke IP publik', async () => {
    const parsed = await assertSafeMediaUrl('https://v16.tiktokcdn.com/play.mp4', {
      lookup: async () => [{ address: '1.1.1.1', family: 4 }],
    });
    assert.equal(parsed.hostname, 'v16.tiktokcdn.com');
  });
});

describe('clipCaption dan sniffMedia', () => {
  it('memotong caption panjang', () => {
    assert.equal(clipCaption('a'.repeat(10), 8).length, 8);
    assert.equal(clipCaption('a'.repeat(10), 8).endsWith('…'), true);
  });

  it('mengenali jpeg, mp4, mp3, dan html', () => {
    assert.equal(sniffMedia(Buffer.from([0xff, 0xd8, 0xff, 0xe0])).kind, 'image');
    const ftyp = Buffer.alloc(12);
    ftyp.write('xxxxftypisom');
    assert.equal(sniffMedia(ftyp).kind, 'video');
    assert.equal(sniffMedia(Buffer.from('ID3....')).kind, 'audio');
    assert.equal(sniffMedia(Buffer.from('<!doctype html>')).kind, 'html');
  });
});

describe('normalizeMedia', () => {
  it('memakai play tikwm dan images slideshow', () => {
    const video = normalizeMedia({
      code: 0,
      data: {
        title: 'halo',
        author: { nickname: 'dika', unique_id: 'dika' },
        play: 'https://v16.tiktokcdn.com/play.mp4',
        hdplay: 'https://v16.tiktokcdn.com/hd.mp4',
        music: 'https://v16.tiktokcdn.com/a.mp3',
      },
    });

    assert.equal(video.video, 'https://v16.tiktokcdn.com/play.mp4');
    assert.equal(video.videoHd, 'https://v16.tiktokcdn.com/hd.mp4');
    assert.equal(video.music, 'https://v16.tiktokcdn.com/a.mp3');
    assert.equal(video.author, 'dika');

    const slides = normalizeMedia({
      data: { images: ['https://v16.tiktokcdn.com/1.jpg', { url: 'https://v16.tiktokcdn.com/2.jpg' }] },
    });
    assert.deepEqual(slides.images, ['https://v16.tiktokcdn.com/1.jpg', 'https://v16.tiktokcdn.com/2.jpg']);
  });

  it('tidak menganggap cover image sebagai slideshow', () => {
    const media = normalizeMedia({
      data: {
        image: 'https://v16.tiktokcdn.com/cover.jpg',
        play: 'https://v16.tiktokcdn.com/play.mp4',
      },
    });
    assert.equal(media.images.length, 0);
    assert.equal(media.video, 'https://v16.tiktokcdn.com/play.mp4');
  });

  it('mengubah path relatif tikwm menjadi URL absolut', () => {
    const media = normalizeMedia({ data: { play: '/video/media/play/abc' } });
    assert.equal(media.video, 'https://tikwm.com/video/media/play/abc');
  });
});

describe('resolveTiktok', () => {
  it('menolak tautan profil', async () => {
    await assert.rejects(
      () => resolveTiktok('https://www.tiktok.com/@user'),
      UserError,
    );
  });

  it('melempar UserError jika tikwm gagal', async () => {
    resetTiktokBreaker();
    await assert.rejects(
      () => resolveTiktok('https://vt.tiktok.com/abc/', { fetchJson: async () => ({}) }),
      UserError,
    );
  });

  it('mengembalikan media dari tikwm', async () => {
    resetTiktokBreaker();
    const media = await resolveTiktok('https://vt.tiktok.com/abc/', {
      fetchJson: async () => ({
        code: 0,
        data: { play: 'https://v16.tiktokcdn.com/play.mp4', title: 'ok' },
      }),
    });
    assert.equal(media.video, 'https://v16.tiktokcdn.com/play.mp4');
  });
});