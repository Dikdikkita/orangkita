import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { UserError, createLimiter, createSemaphore, parseCommand } from '../lib/util.js';

describe('parseCommand', () => {
  it('memecah perintah dan argumen', () => {
    assert.deepEqual(parseCommand('.ai halo dunia'), { cmd: 'ai', args: 'halo dunia' });
    assert.deepEqual(parseCommand('  .Brat  TES  '), { cmd: 'brat', args: 'TES' });
    assert.deepEqual(parseCommand('.ai baris1\nbaris2'), { cmd: 'ai', args: 'baris1\nbaris2' });
  });

  it('perintah harus satu kata utuh dan diawali satu titik', () => {
    assert.equal(parseCommand('.airport').cmd, 'airport');
    assert.equal(parseCommand('..ai'), null);
    assert.equal(parseCommand('ai halo'), null);
    assert.equal(parseCommand(''), null);
    assert.equal(parseCommand(undefined), null);
  });
});

describe('createLimiter', () => {
  it('membatasi per kunci dan hanya memberi notify sekali per rentetan', () => {
    const limiter = createLimiter(2, 60_000);
    assert.equal(limiter.check('a').allowed, true);
    assert.equal(limiter.check('a').allowed, true);
    const third = limiter.check('a');
    assert.deepEqual(third, { allowed: false, notify: true });
    assert.deepEqual(limiter.check('a'), { allowed: false, notify: false });
    assert.equal(limiter.check('b').allowed, true, 'kunci lain tidak terpengaruh');
  });

  it('jendela waktu bergeser', async () => {
    const limiter = createLimiter(1, 30);
    assert.equal(limiter.check('a').allowed, true);
    assert.equal(limiter.check('a').allowed, false);
    await new Promise((r) => setTimeout(r, 45));
    assert.equal(limiter.check('a').allowed, true);
  });
});

describe('createSemaphore', () => {
  const deferred = () => {
    let resolve;
    const promise = new Promise((r) => (resolve = r));
    return { promise, resolve };
  };

  it('membatasi tugas yang berjalan bersamaan', async () => {
    const sem = createSemaphore(2);
    let active = 0;
    let peak = 0;
    const task = async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 10));
      active--;
    };
    await Promise.all(Array.from({ length: 6 }, () => sem.run(task)));
    assert.equal(peak, 2);
  });

  it('meneruskan hasil dan error tugas', async () => {
    const sem = createSemaphore(1);
    assert.equal(await sem.run(async () => 42), 42);
    await assert.rejects(sem.run(async () => { throw new Error('boom'); }), /boom/);
    assert.equal(await sem.run(async () => 'masih jalan'), 'masih jalan');
  });

  it('menolak dengan UserError saat antrean penuh', async () => {
    const sem = createSemaphore(1, { maxQueue: 1 });
    const gate = deferred();
    const first = sem.run(() => gate.promise); // berjalan
    const second = sem.run(async () => 'kedua'); // mengantre (1/1)
    assert.equal(sem.running, 1);
    assert.equal(sem.pending, 1);
    assert.equal(sem.isFull(), true);

    await assert.rejects(sem.run(async () => 'ketiga'), UserError);

    gate.resolve('selesai');
    assert.equal(await first, 'selesai');
    assert.equal(await second, 'kedua');
    assert.equal(sem.isFull(), false);
  });

  it('isFull false selama masih ada slot berjalan kosong', () => {
    const sem = createSemaphore(2, { maxQueue: 0 });
    assert.equal(sem.isFull(), false);
  });
});