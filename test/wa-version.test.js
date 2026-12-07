import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { isValidVersion, parseVersionOverride, resolveWaVersion } from '../lib/wa-version.js';

const BUNDLED = [2, 3000, 1043857760];
const LIVE = [2, 3000, 1056616254];
const fetchBundled = async () => ({ version: BUNDLED, isLatest: true });
const base = { override: '', fetchBundled };

describe('parseVersionOverride', () => {
  it('menerima format titik dan koma', () => {
    assert.deepEqual(parseVersionOverride('2.3000.1056616254'), LIVE);
    assert.deepEqual(parseVersionOverride('2, 3000, 1056616254'), LIVE);
  });
  it('menolak masukan tidak valid', () => {
    for (const bad of [undefined, '', 'abc', '2.3000', '2.3000.x', '2.3000.1.4', '-1.3000.5']) {
      assert.equal(parseVersionOverride(bad), null, String(bad));
    }
  });
});

describe('isValidVersion', () => {
  it('hanya menerima tiga bilangan bulat tak negatif', () => {
    assert.equal(isValidVersion(LIVE), true);
    assert.equal(isValidVersion([2, 3000]), false);
    assert.equal(isValidVersion('2.3000.1'), false);
    assert.equal(isValidVersion([2, 3000, NaN]), false);
  });
});

describe('resolveWaVersion', () => {
  it('memakai versi live jika fetch berhasil', async () => {
    const r = await resolveWaVersion({ ...base, fetchLive: async () => ({ version: LIVE, isLatest: true }) });
    assert.deepEqual(r, { version: LIVE, source: 'live' });
  });

  it('isLatest=false (fallback diam-diam Baileys) dikenali sebagai fallback beralasan', async () => {
    const r = await resolveWaVersion({
      ...base,
      fetchLive: async () => ({ version: BUNDLED, isLatest: false, error: new Error('ENOTFOUND') }),
    });
    assert.equal(r.source, 'fallback');
    assert.deepEqual(r.version, BUNDLED);
    assert.match(r.reason, /ENOTFOUND/);
  });

  it('fetch yang melempar error → fallback, bukan crash', async () => {
    const r = await resolveWaVersion({ ...base, fetchLive: async () => { throw new Error('boom'); } });
    assert.equal(r.source, 'fallback');
    assert.match(r.reason, /boom/);
  });

  it('fetch yang menggantung → timeout lalu fallback', async () => {
    const r = await resolveWaVersion({ ...base, timeoutMs: 20, fetchLive: () => new Promise(() => {}) });
    assert.equal(r.source, 'fallback');
    assert.match(r.reason, /timeout/);
  });

  it('versi live yang bentuknya rusak ditolak', async () => {
    const r = await resolveWaVersion({ ...base, fetchLive: async () => ({ version: [2, 3000], isLatest: true }) });
    assert.equal(r.source, 'fallback');
  });

  it('WA_VERSION valid mengalahkan semuanya tanpa menyentuh jaringan', async () => {
    const r = await resolveWaVersion({
      override: '2.3000.1056616254',
      fetchLive: async () => { throw new Error('tidak boleh dipanggil'); },
      fetchBundled,
    });
    assert.deepEqual(r, { version: LIVE, source: 'env' });
  });

  it('WA_VERSION tidak valid diabaikan', async () => {
    const r = await resolveWaVersion({
      override: 'ngawur',
      fetchLive: async () => ({ version: LIVE, isLatest: true }),
      fetchBundled,
    });
    assert.equal(r.source, 'live');
  });
});
