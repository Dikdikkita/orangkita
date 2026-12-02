import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  classifyMediaUrl,
  extractMediaUrl,
  parseVideoArgs,
  fetchVideoMedia,
  buildYtDlpArgs,
} from '../lib/video.js';

import { UserError } from '../lib/util.js';

describe('classifyMediaUrl', () => {
  it('mengenali TikTok', () => {
    assert.equal(
      classifyMediaUrl('https://www.tiktok.com/@user/video/123').platform,
      'tiktok',
    );

    assert.equal(
      classifyMediaUrl('https://vt.tiktok.com/abc123/').platform,
      'tiktok',
    );
  });

  it('mengenali YouTube', () => {
    assert.equal(
      classifyMediaUrl('https://www.youtube.com/watch?v=abc').platform,
      'youtube',
    );

    assert.equal(
      classifyMediaUrl('https://youtu.be/abc').platform,
      'youtube',
    );
  });

  it('mengenali Instagram', () => {
    assert.equal(
      classifyMediaUrl('https://www.instagram.com/reel/abc/').platform,
      'instagram',
    );
  });

  it('menolak domain yang tidak didukung', () => {
    assert.throws(
      () => classifyMediaUrl('https://example.com/video'),
      UserError,
    );

    assert.throws(
      () => classifyMediaUrl('https://youtube.com.evil.com/watch?v=123'),
      UserError,
    );
  });

  it('menolak URL dengan protokol selain HTTPS', () => {
    assert.throws(
      () => classifyMediaUrl('http://youtube.com/watch?v=123'),
      UserError,
    );
  });

  it('menolak URL dengan kredensial atau port asing', () => {
    assert.throws(
      () => classifyMediaUrl('https://user:pass@youtube.com/watch?v=123'),
      UserError,
    );

    assert.throws(
      () => classifyMediaUrl('https://youtube.com:8080/watch?v=123'),
      UserError,
    );
  });
});

describe('extractMediaUrl', () => {
  it('mengambil URL dari teks pesan', () => {
    assert.equal(
      extractMediaUrl('tolong download https://youtu.be/abc123'),
      'https://youtu.be/abc123',
    );
  });

  it('membersihkan tanda baca di akhir URL', () => {
    assert.equal(
      extractMediaUrl('(https://www.instagram.com/reel/abc/)'),
      'https://www.instagram.com/reel/abc/',
    );
  });

  it('mengembalikan string kosong jika tidak ada URL', () => {
    assert.equal(
      extractMediaUrl('tidak ada tautan'),
      '',
    );
  });
});

describe('parseVideoArgs', () => {
  it('mendeteksi mode video biasa', () => {
    assert.deepEqual(
      parseVideoArgs('https://youtu.be/abc'),
      {
        mode: 'auto',
        url: 'https://youtu.be/abc',
      },
    );
  });

  it('mendeteksi mode MP3', () => {
    assert.deepEqual(
      parseVideoArgs('mp3 https://youtu.be/abc'),
      {
        mode: 'mp3',
        url: 'https://youtu.be/abc',
      },
    );
  });

  it('tidak salah menganggap kata biasa sebagai mode MP3', () => {
    assert.equal(
      parseVideoArgs('musik https://youtu.be/abc').mode,
      'auto',
    );
  });
});

describe('fetchVideoMedia router', () => {
  it('mengarahkan TikTok ke downloader TikTok', async () => {
    let called = false;

    const result = await fetchVideoMedia(
      'https://www.tiktok.com/@user/video/123',
      'auto',
      {
        fetchTiktokMedia: async (url, mode) => {
          called = true;

          assert.equal(mode, 'auto');
          assert.match(url, /tiktok.com/);

          return { kind: 'video' };
        },
      },
    );

    assert.equal(called, true);
    assert.deepEqual(result, { kind: 'video' });
  });

  it('mengarahkan YouTube ke yt-dlp', async () => {
    let called = false;

    const result = await fetchVideoMedia(
      'https://youtu.be/abc',
      'mp3',
      {
        fetchYtDlpMedia: async (url, mode) => {
          called = true;

          assert.match(url, /youtu.be/);
          assert.equal(mode, 'mp3');

          return { kind: 'audio' };
        },
      },
    );

    assert.equal(called, true);
    assert.deepEqual(result, { kind: 'audio' });
  });

  it('mengarahkan Instagram ke yt-dlp', async () => {
    let called = false;

    await fetchVideoMedia(
      'https://www.instagram.com/reel/abc/',
      'auto',
      {
        fetchYtDlpMedia: async () => {
          called = true;

          return { kind: 'video' };
        },
      },
    );

    assert.equal(called, true);
  });

  it('menolak platform asing sebelum downloader dipanggil', async () => {
    let called = false;

    await assert.rejects(
      () =>
        fetchVideoMedia(
          'https://example.com/video',
          'auto',
          {
            fetchYtDlpMedia: async () => {
              called = true;
            },
          },
        ),
      UserError,
    );

    assert.equal(called, false);
  });
});

describe('buildYtDlpArgs', () => {
  it('mengunduh file sungguhan: judul dicetak setelah unduhan, bukan simulasi', () => {
    const args = buildYtDlpArgs({ mode: 'auto', url: 'https://youtu.be/abc', outputTemplate: '/t/%(id)s.%(ext)s', env: {} });
    const i = args.indexOf('--print');

    assert.equal(args[i + 1], 'after_move:%(title)s');
    assert.equal(args.at(-2), '--');
    assert.ok(args.includes('--merge-output-format'));
  });

  it('mode mp3 mengekstrak audio', () => {
    const args = buildYtDlpArgs({ mode: 'mp3', url: 'https://youtu.be/abc', outputTemplate: '/t/o', env: {} });

    assert.ok(args.includes('--extract-audio'));
    assert.ok(!args.includes('--merge-output-format'));
  });

  it('memakai proxy dari env', () => {
    const args = buildYtDlpArgs({ mode: 'auto', url: 'https://youtu.be/abc', outputTemplate: '/t/o', env: { YT_DLP_PROXY: 'http://p:1' } });

    assert.equal(args[args.indexOf('--proxy') + 1], 'http://p:1');
  });

  it('proxy khusus Instagram tidak dipakai untuk YouTube', () => {
    const env = { YT_DLP_PROXY_INSTAGRAM: 'socks5://127.0.0.1:40000' };
    const base = { mode: 'auto', url: 'https://x', outputTemplate: '/t/o', env };

    assert.ok(buildYtDlpArgs({ ...base, platform: 'instagram' }).includes('--proxy'));
    assert.ok(!buildYtDlpArgs({ ...base, platform: 'youtube' }).includes('--proxy'));
  });
});