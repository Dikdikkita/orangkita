import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';

import { createGuardedLookup, httpsGet } from '../lib/tiktok.js';
import { UserError } from '../lib/util.js';

// Sertifikat self-signed khusus tes (CN/SAN=localhost, berlaku 100 tahun). Bukan rahasia.
const KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgN89Bq+8NAYJo4cnq
ZmXBX5z16SmEe0PXrfuZAS9O5y6hRANCAAT211tx/Os0ogCdfo056gzdpO/v0Qdt
/Pj+XTsukMImoHw0kKpV0L3mta7rujUOfu86IbAsWUiJDoPDcsFjWdJk
-----END PRIVATE KEY-----
`;
const CERT = `-----BEGIN CERTIFICATE-----
MIIBlDCCATugAwIBAgIUFEZ32Q7rzcm4klx5uXvD7QEozSUwCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJbG9jYWxob3N0MCAXDTI2MTIwMjA3MjUzMFoYDzIxMjYxMTA4
MDcyNTMwWjAUMRIwEAYDVQQDDAlsb2NhbGhvc3QwWTATBgcqhkjOPQIBBggqhkjO
PQMBBwNCAAT211tx/Os0ogCdfo056gzdpO/v0Qdt/Pj+XTsukMImoHw0kKpV0L3m
ta7rujUOfu86IbAsWUiJDoPDcsFjWdJko2kwZzAdBgNVHQ4EFgQUqG3lQN5IELRs
1HBlISAf0YL7S5wwHwYDVR0jBBgwFoAUqG3lQN5IELRs1HBlISAf0YL7S5wwDwYD
VR0TAQH/BAUwAwEB/zAUBgNVHREEDTALgglsb2NhbGhvc3QwCgYIKoZIzj0EAwID
RwAwRAIgJlsOvMKKA0ojxYXBVLOYFYdv9if+fP8FHDssRmr6UrUCIFbAMcOYLFwG
8M4EMq3y/mP6HAeieepw6YagkMFgKVnv
-----END CERTIFICATE-----
`;

const callLookup = (lookup, host, options = {}) =>
  new Promise((resolve) => lookup(host, options, (...args) => resolve(args)));

describe('createGuardedLookup', () => {
  const fake = (rows) => (host, opts, cb) => cb(null, rows);

  it('menolak jika salah satu alamat privat', async () => {
    const lookup = createGuardedLookup(fake([{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.5', family: 4 }]));
    const [error] = await callLookup(lookup, 'x.tiktokcdn.com');
    assert.ok(error instanceof UserError);
  });

  it('menolak loopback dan IPv6 mapped privat', async () => {
    for (const address of ['127.0.0.1', '::1', '::ffff:192.168.1.1', '169.254.169.254']) {
      const lookup = createGuardedLookup(fake([{ address, family: address.includes(':') ? 6 : 4 }]));
      const [error] = await callLookup(lookup, 'x.tiktokcdn.com');
      assert.ok(error instanceof UserError, address);
    }
  });

  it('mengembalikan daftar saat options.all, dan satu alamat jika tidak', async () => {
    const rows = [{ address: '93.184.216.34', family: 4 }];
    const lookup = createGuardedLookup(fake(rows));
    const [e1, all] = await callLookup(lookup, 'x.tiktokcdn.com', { all: true });
    assert.equal(e1, null);
    assert.deepEqual(all, rows);
    const [e2, address, family] = await callLookup(lookup, 'x.tiktokcdn.com', {});
    assert.equal(e2, null);
    assert.equal(address, '93.184.216.34');
    assert.equal(family, 4);
  });

  it('meneruskan error DNS', async () => {
    const lookup = createGuardedLookup((h, o, cb) => cb(new Error('ENOTFOUND')));
    const [error] = await callLookup(lookup, 'nope.example');
    assert.match(error.message, /ENOTFOUND/);
  });
});

describe('httpsGet (server HTTPS lokal)', () => {
  let server;
  let port;
  const toLocal = (host, options, cb) => (options?.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4));

  before(async () => {
    server = https.createServer({ key: KEY, cert: CERT }, (req, res) => {
      if (req.url === '/ok') {
        res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': '5' });
        res.end('hello');
      } else if (req.url === '/redirect') {
        res.writeHead(302, { location: '/ok' });
        res.end();
      } else if (req.url === '/slow') {
        res.writeHead(200);
        res.write('x'); // tidak pernah selesai
      } else {
        res.writeHead(404);
        res.end('nope');
      }
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    port = server.address().port;
  });

  after(() => {
    server.closeAllConnections?.();
    server.close();
  });

  it('lookup bawaan menolak localhost (tidak ada koneksi)', async () => {
    await assert.rejects(httpsGet(`https://localhost:${port}/ok`, { ca: CERT }), UserError);
  });

  it('mengunduh body, status, dan header', async () => {
    const res = await httpsGet(`https://localhost:${port}/ok`, { ca: CERT, lookup: toLocal });
    assert.equal(res.status, 200);
    assert.equal(res.ok, true);
    assert.equal(res.headers.get('Content-Type'), 'video/mp4');
    assert.equal(res.headers.get('x-tidak-ada'), null);
    const chunks = [];
    for await (const chunk of res.body) chunks.push(chunk);
    assert.equal(Buffer.concat(chunks).toString(), 'hello');
  });

  it('melaporkan redirect tanpa mengikutinya', async () => {
    const res = await httpsGet(`https://localhost:${port}/redirect`, { ca: CERT, lookup: toLocal });
    assert.equal(res.status, 302);
    assert.equal(res.ok, false);
    assert.equal(res.headers.get('location'), '/ok');
    res.cancel();
  });

  it('status error: ok=false', async () => {
    const res = await httpsGet(`https://localhost:${port}/hilang`, { ca: CERT, lookup: toLocal });
    assert.equal(res.status, 404);
    assert.equal(res.ok, false);
    res.cancel();
  });

  it('AbortSignal menghentikan body yang menggantung', async () => {
    const controller = new AbortController();
    const res = await httpsGet(`https://localhost:${port}/slow`, { ca: CERT, lookup: toLocal, signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(async () => {
      for await (const _ of res.body) { /* tunggu */ }
    });
  });
});