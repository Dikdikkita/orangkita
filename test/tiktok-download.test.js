import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { fetchTiktokMedia, resetTiktokBreaker } from '../lib/tiktok.js';
import { UserError } from '../lib/util.js';

const URL_POST = 'https://www.tiktok.com/@user/video/123';
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(32)]);
const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

const api = (data) => async () => ({ code: 0, data });

function response(status, { body = MP4, headers = {} } = {}) {
  const state = { cancelled: false };
  return {
    state,
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (name) => headers[String(name).toLowerCase()] ?? null },
    body: (async function* () { yield body; })(),
    cancel() { state.cancelled = true; },
  };
}

describe('fetchTiktokMedia (transport disuntik)', () => {
  beforeEach(() => resetTiktokBreaker());

  it('mengunduh video lewat request terjaga dan memvalidasi tipe file', async () => {
    const requested = [];
    const result = await fetchTiktokMedia(URL_POST, 'auto', {
      fetchJson: api({ title: 'Judul', author: { nickname: 'Budi' }, play: 'https://v16.tiktokcdn.com/a.mp4' }),
      lookup: publicLookup,
      request: async (url) => { requested.push(url); return response(200); },
    });

    assert.deepEqual(requested, ['https://v16.tiktokcdn.com/a.mp4']);
    assert.equal(result.kind, 'video');
    assert.equal(result.mimetype, 'video/mp4');
    assert.equal(result.caption, 'Judul\n@Budi');
    assert.ok(result.buffer.equals(MP4));
  });

  it('mengikuti redirect dan memeriksa ulang setiap hop', async () => {
    const requested = [];
    const result = await fetchTiktokMedia(URL_POST, 'auto', {
      fetchJson: api({ play: 'https://v16.tiktokcdn.com/a.mp4' }),
      lookup: publicLookup,
      request: async (url) => {
        requested.push(url);
        return requested.length === 1
          ? response(302, { headers: { location: 'https://v19.tiktokcdn.com/b.mp4' } })
          : response(200);
      },
    });
    assert.equal(result.kind, 'video');
    assert.deepEqual(requested, ['https://v16.tiktokcdn.com/a.mp4', 'https://v19.tiktokcdn.com/b.mp4']);
  });

  it('menolak redirect ke host di luar allowlist atau IP privat', async () => {
    for (const location of ['https://evil.example.com/x.mp4', 'https://10.0.0.1/x.mp4', 'http://v16.tiktokcdn.com/x.mp4']) {
      let hops = 0;
      await assert.rejects(
        fetchTiktokMedia(URL_POST, 'auto', {
          fetchJson: api({ play: 'https://v16.tiktokcdn.com/a.mp4' }),
          lookup: publicLookup,
          request: async () => { hops++; return response(302, { headers: { location } }); },
        }),
        UserError,
        location,
      );
      assert.equal(hops, 1, `tidak ada request ke ${location}`);
    }
  });

  it('menolak host yang resolve ke IP privat sebelum membuat koneksi', async () => {
    let requested = false;
    await assert.rejects(
      fetchTiktokMedia(URL_POST, 'auto', {
        fetchJson: api({ play: 'https://v16.tiktokcdn.com/a.mp4' }),
        lookup: async () => [{ address: '127.0.0.1', family: 4 }],
        request: async () => { requested = true; return response(200); },
      }),
      UserError,
    );
    assert.equal(requested, false);
  });

  it('HTTP error: body dibuang dan mencoba URL cadangan (HD)', async () => {
    const first = response(404);
    let n = 0;
    const result = await fetchTiktokMedia(URL_POST, 'auto', {
      fetchJson: api({ play: 'https://v16.tiktokcdn.com/a.mp4', hdplay: 'https://v16.tiktokcdn.com/hd.mp4' }),
      lookup: publicLookup,
      request: async () => (n++ === 0 ? first : response(200)),
    });
    assert.equal(first.state.cancelled, true);
    assert.equal(result.kind, 'video');
  });

  it('content-length melebihi batas → ditolak dan body dibuang', async () => {
    const big = response(200, { headers: { 'content-length': String(500 * 1024 * 1024) } });
    await assert.rejects(
      fetchTiktokMedia(URL_POST, 'auto', {
        fetchJson: api({ play: 'https://v16.tiktokcdn.com/a.mp4' }),
        lookup: publicLookup,
        request: async () => big,
      }),
      /terlalu besar/,
    );
    assert.equal(big.state.cancelled, true);
  });

  it('file yang bukan video (mis. HTML) ditolak', async () => {
    await assert.rejects(
      fetchTiktokMedia(URL_POST, 'auto', {
        fetchJson: api({ play: 'https://v16.tiktokcdn.com/a.mp4' }),
        lookup: publicLookup,
        request: async () => response(200, { body: Buffer.from('<html>captcha</html>') }),
      }),
      /bukan media TikTok yang valid/,
    );
  });
});