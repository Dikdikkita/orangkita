import { describe, it, beforeEach, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { addAudioTrack, fetchTiktokMedia, hasAudioStream, resetTiktokBreaker } from '../lib/tiktok.js';
import { UserError } from '../lib/util.js';

const URL_POST = 'https://www.tiktok.com/@user/video/123';
const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
const api = (data) => async () => ({ code: 0, data });

// Buffer palsu yang lolos sniffMedia; "bisu"/"bersuara" ditentukan stub hasAudio, bukan isinya.
const mp4 = (tag) => Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.from(tag.padEnd(32, '.'))]);
const MP3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(64)]);

function response(body) {
  return {
    status: 200,
    ok: true,
    headers: { get: () => null },
    body: (async function* () { yield body; })(),
    cancel() {},
  };
}

const SILENT_A = mp4('silent-a');
const SILENT_B = mp4('silent-b');
const LOUD = mp4('loud');

const hasAudioByTag = async (buf) => buf.includes('loud');

const route = (table) => async (url) => response(table[url]);

describe('fetchTiktokMedia — video harus bersuara', () => {
  const silent = [];
  beforeEach(() => {
    resetTiktokBreaker();
    silent.length = 0;
  });

  const base = { lookup: publicLookup, hasAudio: hasAudioByTag };
  const play = 'https://v16.tiktokcdn.com/play.mp4';
  const hd = 'https://v16.tiktokcdn.com/hd.mp4';
  const music = 'https://v16.tiktokcdn.com/music.mp3';

  it('sumber pertama sudah bersuara → dipakai apa adanya, tanpa mux', async () => {
    let muxed = false;
    const result = await fetchTiktokMedia(URL_POST, 'auto', {
      ...base,
      fetchJson: api({ play, hdplay: hd, music }),
      request: route({ [play]: LOUD, [hd]: SILENT_A, [music]: MP3 }),
      addAudio: async () => { muxed = true; return Buffer.alloc(1); },
    });
    assert.ok(result.buffer.equals(LOUD));
    assert.equal(muxed, false);
  });

  it('sumber pertama bisu tetapi HD bersuara → memakai HD', async () => {
    let muxed = false;
    const result = await fetchTiktokMedia(URL_POST, 'auto', {
      ...base,
      fetchJson: api({ play, hdplay: hd, music }),
      request: route({ [play]: SILENT_A, [hd]: LOUD, [music]: MP3 }),
      addAudio: async () => { muxed = true; return Buffer.alloc(1); },
    });
    assert.ok(result.buffer.equals(LOUD));
    assert.equal(muxed, false);
  });

  it('semua sumber bisu → audio dari musik postingan ditempelkan', async () => {
    const calls = [];
    const merged = mp4('loud-merged');
    const result = await fetchTiktokMedia(URL_POST, 'auto', {
      ...base,
      fetchJson: api({ play, hdplay: hd, music }),
      request: route({ [play]: SILENT_A, [hd]: SILENT_B, [music]: MP3 }),
      addAudio: async (video, audio) => { calls.push({ video, audio }); return merged; },
    });
    assert.equal(calls.length, 1);
    assert.ok(calls[0].video.equals(SILENT_A), 'video bisu pertama yang dipakai');
    assert.ok(calls[0].audio.equals(MP3));
    assert.equal(result.kind, 'video');
    assert.equal(result.mimetype, 'video/mp4');
    assert.ok(result.buffer.equals(merged));
  });

  it('bisu dan tidak ada musik → dikirim apa adanya (tidak error)', async () => {
    const result = await fetchTiktokMedia(URL_POST, 'auto', {
      ...base,
      fetchJson: api({ play }),
      request: route({ [play]: SILENT_A }),
      addAudio: async () => { throw new Error('tidak boleh dipanggil'); },
    });
    assert.ok(result.buffer.equals(SILENT_A));
  });

  it('gagal menempelkan audio → fallback ke video asli, bukan error', async () => {
    const result = await fetchTiktokMedia(URL_POST, 'auto', {
      ...base,
      fetchJson: api({ play, music }),
      request: route({ [play]: SILENT_A, [music]: MP3 }),
      addAudio: async () => { throw new Error('ffmpeg crash'); },
    });
    assert.ok(result.buffer.equals(SILENT_A));
  });

  // Batas diberikan eksplisit lewat deps agar test tidak bergantung pada env/default
  // (default produksi 64 MB; video > VIDEO_INLINE_MB dikirim sebagai dokumen).
  const LIMIT = 16 * 1024 * 1024;

  it('hasil gabungan melebihi batas ukuran → ditolak dengan pesan jelas', async () => {
    await assert.rejects(
      fetchTiktokMedia(URL_POST, 'auto', {
        ...base,
        maxVideoBytes: LIMIT,
        fetchJson: api({ play, music }),
        request: route({ [play]: SILENT_A, [music]: MP3 }),
        addAudio: async () => Buffer.alloc(LIMIT + 1),
      }),
      (error) => error instanceof UserError && /terlalu besar/.test(error.message),
    );
  });

  it('hasil gabungan tepat di batas ukuran → masih diterima', async () => {
    const result = await fetchTiktokMedia(URL_POST, 'auto', {
      ...base,
      maxVideoBytes: LIMIT,
      fetchJson: api({ play, music }),
      request: route({ [play]: SILENT_A, [music]: MP3 }),
      addAudio: async () => Buffer.alloc(LIMIT),
    });
    assert.equal(result.buffer.length, LIMIT);
  });

  it('ffprobe tidak bisa memastikan (null) → dianggap bersuara, tanpa mux', async () => {
    let muxed = false;
    const result = await fetchTiktokMedia(URL_POST, 'auto', {
      lookup: publicLookup,
      hasAudio: async () => null,
      fetchJson: api({ play, music }),
      request: route({ [play]: SILENT_A, [music]: MP3 }),
      addAudio: async () => { muxed = true; return Buffer.alloc(1); },
    });
    assert.ok(result.buffer.equals(SILENT_A));
    assert.equal(muxed, false);
  });

  it('mode mp3 tidak terpengaruh', async () => {
    const result = await fetchTiktokMedia(URL_POST, 'mp3', {
      ...base,
      fetchJson: api({ play, music }),
      request: route({ [play]: SILENT_A, [music]: MP3 }),
    });
    assert.equal(result.kind, 'audio');
  });
});

// ---------------------------------------------------------------------------
// ffmpeg/ffprobe sungguhan
// ---------------------------------------------------------------------------

function haveFfmpeg() {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    execFileSync('ffprobe', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const probe = (file, entries) =>
  execFileSync('ffprobe', ['-v', 'error', ...entries, '-of', 'csv=p=0', file], { encoding: 'utf8' }).trim();

describe('hasAudioStream & addAudioTrack (ffmpeg asli)', { skip: !haveFfmpeg() && 'ffmpeg/ffprobe tidak terpasang' }, () => {
  let dir;
  let silentVideo;
  let loudVideo;
  let shortMusic;

  const ff = (...args) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { stdio: 'ignore' });

  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'orangkita-test-'));
    const video = ['-f', 'lavfi', '-i', 'testsrc=duration=3:size=320x240:rate=25'];
    ff(...video, '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', join(dir, 'silent.mp4'));
    ff(...video, '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', join(dir, 'loud.mp4'));
    ff('-f', 'lavfi', '-i', 'sine=frequency=330:duration=1', '-c:a', 'libmp3lame', join(dir, 'music.mp3'));
    silentVideo = readFileSync(join(dir, 'silent.mp4'));
    loudVideo = readFileSync(join(dir, 'loud.mp4'));
    shortMusic = readFileSync(join(dir, 'music.mp3'));
  });

  it('hasAudioStream membedakan video bisu dan bersuara', async () => {
    assert.equal(await hasAudioStream(silentVideo), false);
    assert.equal(await hasAudioStream(loudVideo), true);
  });

  it('hasAudioStream mengembalikan null untuk data yang bukan media', async () => {
    assert.equal(await hasAudioStream(Buffer.from('bukan video')), null);
  });

  it('addAudioTrack menghasilkan MP4 bersuara, video tidak di-encode ulang, durasi tetap', async () => {
    const merged = await addAudioTrack(silentVideo, shortMusic); // musik 1 dtk, video 3 dtk
    assert.equal(await hasAudioStream(merged), true);

    const out = join(dir, 'merged.mp4');
    (await import('node:fs')).writeFileSync(out, merged);
    assert.equal(probe(out, ['-select_streams', 'v:0', '-show_entries', 'stream=codec_name']), 'h264');
    assert.equal(probe(out, ['-select_streams', 'a:0', '-show_entries', 'stream=codec_name']), 'aac');
    const duration = Number(probe(out, ['-show_entries', 'format=duration']));
    assert.ok(duration >= 2.8 && duration <= 3.3, `durasi ${duration}`);
    rmSync(out, { force: true });
  });

  it('addAudioTrack melempar error untuk masukan rusak', async () => {
    await assert.rejects(addAudioTrack(Buffer.from('rusak'), Buffer.from('rusak')));
  });
});