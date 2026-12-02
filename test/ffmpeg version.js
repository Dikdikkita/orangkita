import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { parseFfmpegVersion, supportsFpsMode } from '../lib/sound-sticker.js';

describe('deteksi versi ffmpeg', () => {
  it('membaca versi dari keluaran `ffmpeg -version`', () => {
    assert.deepEqual(parseFfmpegVersion('ffmpeg version 6.1.1-3ubuntu5 Copyright'), { major: 6, minor: 1 });
    assert.deepEqual(parseFfmpegVersion('ffmpeg version 4.4.2-0ubuntu0.22.04.1'), { major: 4, minor: 4 });
    assert.deepEqual(parseFfmpegVersion('ffmpeg version n5.1.2'), { major: 5, minor: 1 });
    assert.equal(parseFfmpegVersion('ffmpeg version N-109876-gabcdef'), null);
    assert.equal(parseFfmpegVersion(''), null);
  });

  it('-fps_mode hanya dipakai mulai ffmpeg 5.1 (Ubuntu 22.04 membawa 4.4)', () => {
    assert.equal(supportsFpsMode({ major: 4, minor: 4 }), false);
    assert.equal(supportsFpsMode({ major: 5, minor: 0 }), false);
    assert.equal(supportsFpsMode({ major: 5, minor: 1 }), true);
    assert.equal(supportsFpsMode({ major: 7, minor: 0 }), true);
    assert.equal(supportsFpsMode(null), true);
  });
});