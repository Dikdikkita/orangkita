import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import WebP from 'node-webpmux';
import protobuf from 'protobufjs/minimal.js';
import {
  prepareWAMessageMedia,
  proto,
} from '@whiskeysockets/baileys';
import { UserError } from './util.js';

const execFileAsync = promisify(execFile);
const { Reader } = protobuf;
const MAX_VIDEO_BYTES = Number(process.env.SOUND_STICKER_MAX_VIDEO_MB ?? 20) * 1024 * 1024;
const MAX_WEBP_BYTES = Number(process.env.SOUND_STICKER_MAX_WEBP_BYTES ?? 900_000);
const MAX_SECONDS = Math.min(10, Math.max(1, Number(process.env.SOUND_STICKER_MAX_SECONDS ?? 10)));
const AUDIO_SECONDS = Math.max(1, MAX_SECONDS - 0.1);
// Batas waktu TOTAL satu perintah (semua langkah ffmpeg). Tanpa ini, percobaan ulang
// kualitas WebP + dua langkah audio bisa menahan slot antrean sangat lama.
const TOTAL_TIMEOUT_MS = (() => {
  const n = Number(process.env.SOUND_STICKER_TIMEOUT_MS ?? 180_000);
  return Number.isFinite(n) && n >= 10_000 ? n : 180_000;
})();
const FFMPEG_STEP_TIMEOUT_MS = 120_000;
const PACK = process.env.STICKER_PACK ?? 'OrangKita';
const AUTHOR = process.env.STICKER_AUTHOR ?? '@dika.kita.bot';

let protobufPatched = false;

function decodeExtraField(readerOrBuffer, length, wantedField, decodeValue) {
  const source = readerOrBuffer?.buf ? readerOrBuffer : Reader.create(readerOrBuffer);
  const start = source.pos ?? 0;
  const available = source.len != null ? source.len - start : source.buf.length - start;
  const size = length == null ? available : Math.min(length, available);
  const bytes = Buffer.from(source.buf.subarray(start, start + size));
  const scan = Reader.create(bytes);
  let found;

  while (scan.pos < scan.len) {
    const tag = scan.uint32();
    const field = tag >>> 3;
    const wireType = tag & 7;
    if (field === wantedField && wireType === 2) {
      found = decodeValue(scan);
    } else {
      scan.skipType(wireType);
    }
  }
  return found;
}

/**
 * Baileys rc14 does not yet describe Message field 134 or
 * StickerMessage.audioMessage field 26. Patch the in-memory protobuf methods
 * (not node_modules) so a regular sticker stanza can be encoded as a sound sticker.
 */
export function patchSoundStickerProtobuf(protoRoot = proto) {
  const Msg = protoRoot?.Message;
  if (!Msg || protobufPatched || Msg.__orangkitaSoundStickerPatched) return;
  if (!Msg.StickerMessage || !Msg.FutureProofMessage || !Msg.AudioMessage) {
    throw new Error('Baileys WAProto schema is missing required message types.');
  }

  const Sticker = Msg.StickerMessage;
  const originalStickerEncode = Sticker.encode;
  Sticker.encode = function encodeSticker(message, writer) {
    const audio = message?.audioMessage;
    if (audio) delete message.audioMessage;
    const output = originalStickerEncode.call(this, message, writer);
    if (audio) {
      message.audioMessage = audio;
      Msg.AudioMessage.encode(audio, output.uint32(210).fork()).ldelim(); // field 26
    }
    return output;
  };

  const originalStickerFromObject = Sticker.fromObject;
  Sticker.fromObject = function stickerFromObject(object) {
    const output = originalStickerFromObject.call(this, object);
    if (object?.audioMessage) {
      output.audioMessage = Msg.AudioMessage.fromObject(object.audioMessage);
    }
    return output;
  };

  const originalStickerDecode = Sticker.decode;
  Sticker.decode = function decodeSticker(reader, length) {
    const audio = decodeExtraField(reader, length, 26, (r) => Msg.AudioMessage.decode(r, r.uint32()));
    const output = originalStickerDecode.call(this, reader, length);
    if (audio) output.audioMessage = audio;
    return output;
  };

  const originalMessageEncode = Msg.encode;
  Msg.encode = function encodeMessage(message, writer) {
    const wrapper = message?.audioStickerMessage;
    if (wrapper) {
      delete message.stickerMessage;
      delete message.audioStickerMessage;
    }
    const output = originalMessageEncode.call(this, message, writer);
    if (wrapper) {
      message.audioStickerMessage = wrapper;
      Msg.FutureProofMessage.encode(wrapper, output.uint32(1074).fork()).ldelim(); // field 134
    }
    return output;
  };

  const originalMessageDecode = Msg.decode;
  Msg.decode = function decodeMessage(reader, length) {
    const soundWrapper = decodeExtraField(reader, length, 134, (r) => Msg.FutureProofMessage.decode(r, r.uint32()));
    const output = originalMessageDecode.call(this, reader, length);
    if (soundWrapper) output.audioStickerMessage = soundWrapper;
    return output;
  };

  const originalMessageFromObject = Msg.fromObject;
  Msg.fromObject = function messageFromObject(object) {
    const output = originalMessageFromObject.call(this, object);
    if (object?.audioStickerMessage) {
      const inner = object.audioStickerMessage.message || object.audioStickerMessage;
      const innerAudio = inner?.stickerMessage?.audioMessage;
      if (inner?.stickerMessage && innerAudio) {
        inner.stickerMessage.audioMessage = Msg.AudioMessage.fromObject(innerAudio);
      }
      output.audioStickerMessage = { message: inner };
      delete output.stickerMessage;
      if (inner) Object.setPrototypeOf(output, inner);
    }
    return output;
  };

  Object.defineProperty(Msg, '__orangkitaSoundStickerPatched', {
    value: true,
    configurable: false,
  });
  protobufPatched = true;
}

/**
 * Opsi sinkronisasi frame. `-vsync` sudah deprecated di ffmpeg baru, sedangkan `-fps_mode`
 * baru ada sejak ffmpeg 5.1 (Ubuntu 22.04 masih membawa 4.4). Versi dideteksi sekali.
 */
export function parseFfmpegVersion(text) {
  const m = /ffmpeg version n?(\d+)\.(\d+)/i.exec(String(text ?? ''));
  return m ? { major: Number(m[1]), minor: Number(m[2]) } : null;
}

export function supportsFpsMode(version) {
  if (!version) return true; // build git/dev ("N-12345-g...") umumnya baru
  return version.major > 5 || (version.major === 5 && version.minor >= 1);
}

let syncArgsPromise;

function frameSyncArgs() {
  syncArgsPromise ??= execFileAsync('ffmpeg', ['-version'], { timeout: 10_000 })
    .then(({ stdout }) => (supportsFpsMode(parseFfmpegVersion(stdout)) ? ['-fps_mode', 'passthrough'] : ['-vsync', '0']))
    .catch(() => ['-fps_mode', 'passthrough']);
  return syncArgsPromise;
}

async function runFfmpeg(inputPath, outputPath, args, deadline) {
  const remaining = deadline - Date.now();
  if (remaining < 1_000) {
    throw new UserError('Pemrosesan video terlalu lama. Coba video yang lebih pendek.');
  }

  try {
    await execFileAsync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', inputPath, ...args, outputPath], {
      maxBuffer: 8 * 1024 * 1024,
      timeout: Math.min(FFMPEG_STEP_TIMEOUT_MS, remaining),
    });
  } catch (error) {
    if (error.killed) {
      throw new UserError('Pemrosesan video terlalu lama. Coba video yang lebih pendek.');
    }
    const details = String(error.stderr ?? error.message ?? '').trim();
    if (/Unknown encoder 'libwebp_anim'/.test(details)) {
      throw new UserError('FFmpeg di server belum memiliki encoder libwebp_anim. Perbarui/instal FFmpeg dengan dukungan WebP animasi.');
    }
    if (/Unknown encoder 'libopus'/.test(details)) {
      throw new UserError('FFmpeg di server belum memiliki encoder libopus. Instal FFmpeg dengan dukungan Opus.');
    }
    throw new UserError(details ? `Pemrosesan video gagal: ${details.slice(0, 240)}` : 'Pemrosesan video gagal.');
  }
}

async function probeVideo(inputPath) {
  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'error', '-show_entries', 'format=duration:stream=codec_type',
      '-of', 'json', inputPath,
    ], { timeout: 20_000, maxBuffer: 1024 * 1024 });
    const info = JSON.parse(stdout);
    const duration = Number(info.format?.duration ?? 0);
    const hasAudio = (info.streams ?? []).some((stream) => stream.codec_type === 'audio');
    if (!hasAudio) throw new UserError('Video tidak memiliki audio. Kirim video yang memiliki suara.');
    if (!Number.isFinite(duration) || duration <= 0) throw new UserError('Durasi video tidak valid.');
    return duration;
  } catch (error) {
    if (error instanceof UserError) throw error;
    if (error.code === 'ENOENT') throw new UserError('FFprobe belum terpasang di VPS. Instal paket FFmpeg terlebih dahulu.');
    throw new UserError('Tidak bisa membaca informasi video. Pastikan file videonya valid.');
  }
}

function buildExif(audioBuffer) {
  const metadata = {
    'sticker-pack-id': 'com.dikakita.orangkita.sound',
    'sticker-pack-name': PACK,
    'sticker-pack-publisher': AUTHOR,
    'sound-sha256': createHash('sha256').update(audioBuffer).digest('base64'),
    emojis: ['🔊'],
  };
  const json = Buffer.from(JSON.stringify(metadata), 'utf8');
  const header = Buffer.from([
    0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
    0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x16, 0x00, 0x00, 0x00,
  ]);
  header.writeUInt32LE(json.length, 14);
  return Buffer.concat([header, json]);
}

async function makeAnimatedWebp(inputPath, audioBuffer, deadline) {
  const profiles = [
    { fps: 10, quality: 55 },
    { fps: 8, quality: 45 },
    { fps: 6, quality: 35 },
    { fps: 5, quality: 25 },
  ];

  for (const profile of profiles) {
    const outputPath = join(tmpdir(), `orangkita-${randomBytes(8).toString('hex')}.webp`);
    try {
      await runFfmpeg(inputPath, outputPath, [
        '-t', String(MAX_SECONDS),
        '-vf', `fps=${profile.fps},scale=512:512:force_original_aspect_ratio=decrease:flags=lanczos,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000,setsar=1`,
        '-c:v', 'libwebp_anim',
        '-lossless', '0',
        '-compression_level', '6',
        '-q:v', String(profile.quality),
        '-loop', '0',
        '-an',
        ...(await frameSyncArgs()),
        '-f', 'webp',
      ], deadline);
      const buffer = await readFile(outputPath);
      if (buffer.length <= MAX_WEBP_BYTES) {
        const image = new WebP.Image();
        await image.load(buffer);
        image.exif = buildExif(audioBuffer);
        return image.save(null);
      }
    } finally {
      await rm(outputPath, { force: true }).catch(() => {});
    }
  }

  throw new UserError('Ukuran animasi masih terlalu besar. Coba video yang lebih pendek atau resolusinya lebih rendah.');
}

async function makeOpusAudio(inputPath, duration, deadline) {
  const firstPass = join(tmpdir(), `orangkita-audio-${randomBytes(8).toString('hex')}-stereo.ogg`);
  const finalPass = join(tmpdir(), `orangkita-audio-${randomBytes(8).toString('hex')}-mono.ogg`);
  try {
    // Two-pass conversion has been more reliable on WhatsApp clients than direct mono encoding.
    await runFfmpeg(inputPath, firstPass, [
      '-map', '0:a:0', '-vn', '-t', String(Math.min(AUDIO_SECONDS, duration)),
      '-af', 'aresample=48000:async=1:first_pts=0',
      '-c:a', 'libopus', '-b:a', '64k', '-ac', '2', '-ar', '48000',
      '-application', 'audio', '-f', 'ogg',
    ], deadline);
    await runFfmpeg(firstPass, finalPass, [
      '-map', '0:a:0', '-vn',
      '-c:a', 'libopus', '-b:a', '32k', '-ac', '1', '-ar', '48000',
      '-application', 'audio', '-f', 'ogg',
    ], deadline);
    const audio = await readFile(finalPass);
    if (audio.length < 200 || audio.length > 950_000) {
      throw new UserError('Audio hasil konversi tidak valid atau terlalu besar.');
    }
    return audio;
  } finally {
    await rm(firstPass, { force: true }).catch(() => {});
    await rm(finalPass, { force: true }).catch(() => {});
  }
}

export async function createSoundSticker(sock, jid, videoBuffer) {
  if (!Buffer.isBuffer(videoBuffer) || videoBuffer.length === 0) {
    throw new UserError('Video kosong atau gagal diunduh.');
  }
  if (videoBuffer.length > MAX_VIDEO_BYTES) {
    throw new UserError(`Video melebihi batas ${Math.round(MAX_VIDEO_BYTES / 1024 / 1024)} MB.`);
  }

  patchSoundStickerProtobuf();
  const deadline = Date.now() + TOTAL_TIMEOUT_MS;
  const workDir = await mkdtemp(join(tmpdir(), 'orangkita-sound-'));
  const inputPath = join(workDir, 'input-video');
  try {
    await writeFile(inputPath, videoBuffer);
    const duration = await probeVideo(inputPath);
    const audio = await makeOpusAudio(inputPath, duration, deadline);
    const sticker = await makeAnimatedWebp(inputPath, audio, deadline);

    const { audioMessage } = await prepareWAMessageMedia(
      { audio, mimetype: 'audio/ogg; codecs=opus', ptt: false },
      { upload: sock.waUploadToServer },
    );
    audioMessage.mimetype = 'audio/ogg; codecs=opus';
    audioMessage.ptt = false;

    const prepared = await prepareWAMessageMedia(
      { sticker, isAnimated: true },
      { upload: sock.waUploadToServer },
    );
    prepared.stickerMessage.isAnimated = true;
    prepared.stickerMessage.audioMessage = audioMessage;

    await sock.relayMessage(
      jid,
      {
        __proto__: prepared,
        audioStickerMessage: { message: prepared },
        messageContextInfo: { messageSecret: randomBytes(32) },
      },
      {},
    );
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}