// ---------------------------------------------------------------------------
// TikTok — metadata & unduh media tanpa watermark via tikwm
// ---------------------------------------------------------------------------

import { execFile } from 'node:child_process';
import dns from 'node:dns';
import { lookup as dnsLookup } from 'node:dns/promises';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { UserError } from './util.js';

const execFileAsync = promisify(execFile);
const FFMPEG_TIMEOUT_MS = 60_000;

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const API_URL = 'https://tikwm.com/api/';
const API_TIMEOUT_MS = envNumber('TIKTOK_API_TIMEOUT_MS', 15_000);
const DOWNLOAD_TIMEOUT_MS = envNumber('TIKTOK_DOWNLOAD_TIMEOUT_MS', 45_000);
const MAX_VIDEO_BYTES = envMb('TIKTOK_MAX_VIDEO_MB', envNumber('VIDEO_MAX_VIDEO_MB', 64));
const MAX_AUDIO_BYTES = envMb('TIKTOK_MAX_AUDIO_MB', envNumber('VIDEO_MAX_AUDIO_MB', 10));
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_SLIDES = 12;
const MAX_CAPTION = 1024;
const MAX_REDIRECTS = 5;

const TIKTOK_URL_RE =
  /https?:\/\/(?:www\.|m\.|vm\.|vt\.)?tiktok\.com\/[^\s<>"'`]+/i;

const ALLOWED_HOSTS = new Set(['tikwm.com', 'www.tikwm.com']);
const ALLOWED_SUFFIXES = [
  '.tikwm.com',
  '.tiktok.com',
  '.tiktokcdn.com',
  '.tiktokcdn-us.com',
  '.tiktokcdn-eu.com',
  '.tiktokcdn-in.com',
  '.ibyteimg.com',
  '.ibytedtos.com',
  '.byteoversea.com',
  '.tiktokv.com',
  '.musical.ly',
  '.muscdn.com',
  '.ttwstatic.com',
];

const PRIVATE_NET = new BlockList();
PRIVATE_NET.addSubnet('0.0.0.0', 8, 'ipv4');
PRIVATE_NET.addSubnet('10.0.0.0', 8, 'ipv4');
PRIVATE_NET.addSubnet('100.64.0.0', 10, 'ipv4');
PRIVATE_NET.addSubnet('127.0.0.0', 8, 'ipv4');
PRIVATE_NET.addSubnet('169.254.0.0', 16, 'ipv4');
PRIVATE_NET.addSubnet('172.16.0.0', 12, 'ipv4');
PRIVATE_NET.addSubnet('192.168.0.0', 16, 'ipv4');
PRIVATE_NET.addSubnet('198.18.0.0', 15, 'ipv4');
PRIVATE_NET.addSubnet('224.0.0.0', 4, 'ipv4');
PRIVATE_NET.addSubnet('::1', 128, 'ipv6');
PRIVATE_NET.addSubnet('fc00::', 7, 'ipv6');
PRIVATE_NET.addSubnet('fe80::', 10, 'ipv6');
PRIVATE_NET.addSubnet('ff00::', 8, 'ipv6');

const BREAKER_THRESHOLD = 3;
const BREAKER_COOLDOWN_MS = 2 * 60 * 1000;
let failCount = 0;
let skipUntil = 0;

function envNumber(name, fallback) {
  const n = Number(process.env[name] ?? fallback);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function envMb(name, fallbackMb) {
  return envNumber(name, fallbackMb) * 1024 * 1024;
}

export function extractTiktokUrl(text) {
  const m = TIKTOK_URL_RE.exec(String(text ?? ''));
  if (!m) return '';
  return m[0].replace(/[).,;]+$/, '');
}

export function parseTiktokArgs(args) {
  const raw = String(args ?? '').trim();
  const wantsMp3 = /^(mp3|audio)(\s|$)/i.test(raw);
  const rest = wantsMp3 ? raw.replace(/^(mp3|audio)\s*/i, '') : raw;
  return { mode: wantsMp3 ? 'mp3' : 'auto', url: extractTiktokUrl(rest) };
}

export function isLikelyTiktokPost(url) {
  try {
    const { hostname, pathname } = new URL(url);
    const host = hostname.toLowerCase();
    if (host === 'vt.tiktok.com' || host === 'vm.tiktok.com') return true;
    if (/\/(video|photo)\/\d+/i.test(pathname)) return true;
    if (/^\/t\//i.test(pathname)) return true;
    return false;
  } catch {
    return false;
  }
}

export function isAllowedMediaHost(host) {
  const h = String(host ?? '')
    .toLowerCase()
    .replace(/\.$/, '');
  if (!h || h.includes(':')) return false;
  if (ALLOWED_HOSTS.has(h)) return true;
  if (ALLOWED_SUFFIXES.some((suffix) => h.endsWith(suffix))) return true;
  return /(^|\.)tiktokcdn(-[a-z]+)?\.com$/.test(h);
}

export function isBlockedAddress(addr) {
  if (!addr) return true;
  if (addr.startsWith('::ffff:')) {
    const mapped = addr.slice(7);
    if (isIP(mapped) === 4) return isBlockedAddress(mapped);
  }
  const type = isIP(addr);
  if (!type) return true;
  return PRIVATE_NET.check(addr, type === 6 ? 'ipv6' : 'ipv4');
}

export function clipCaption(text, max = MAX_CAPTION) {
  const value = String(text ?? '').trim();
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(0, max - 1))}…`;
}

export function sniffMedia(buffer, contentType = '') {
  const ct = String(contentType).split(';')[0].trim().toLowerCase();
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer ?? []);

  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { kind: 'image', mimetype: 'image/jpeg' };
  }
  if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { kind: 'image', mimetype: 'image/png' };
  }
  if (
    buf.length >= 12 &&
    buf.slice(0, 4).toString('ascii') === 'RIFF' &&
    buf.slice(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { kind: 'image', mimetype: 'image/webp' };
  }
  if (buf.length >= 3 && buf.slice(0, 3).toString('ascii') === 'GIF') {
    return { kind: 'image', mimetype: 'image/gif' };
  }
  if (buf.length >= 12 && buf.slice(4, 8).toString('ascii') === 'ftyp') {
    const brand = buf.slice(8, 12).toString('ascii');
    if (/^(M4A |M4B |M4P )/i.test(brand)) {
      return { kind: 'audio', mimetype: 'audio/mp4' };
    }
    return { kind: 'video', mimetype: 'video/mp4' };
  }
  if (
    buf.length >= 3 &&
    (buf.slice(0, 3).toString('ascii') === 'ID3' || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0))
  ) {
    return { kind: 'audio', mimetype: 'audio/mpeg' };
  }

  const head = buf.slice(0, 80).toString('utf8').toLowerCase();
  if (ct.includes('text/html') || head.includes('<html') || head.includes('<!doctype')) {
    return { kind: 'html', mimetype: 'text/html' };
  }
  if (ct.startsWith('video/')) return { kind: 'video', mimetype: ct };
  if (ct.startsWith('audio/')) return { kind: 'audio', mimetype: ct };
  if (ct.startsWith('image/')) return { kind: 'image', mimetype: ct };
  return { kind: 'unknown', mimetype: ct || 'application/octet-stream' };
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function unwrapData(json) {
  const root = asObject(json);
  const nested = asObject(root.data);
  return Object.keys(nested).length ? nested : root;
}

function absoluteUrl(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('//')) return `https:${trimmed}`;
  if (trimmed.startsWith('/')) return `https://tikwm.com${trimmed}`;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return '';
}

function firstHttpUrl(...candidates) {
  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      const url = absoluteUrl(candidate);
      if (url) return url;
    }
    if (Array.isArray(candidate)) {
      const url = firstHttpUrl(...candidate);
      if (url) return url;
    }
    if (candidate && typeof candidate === 'object') {
      const url = firstHttpUrl(candidate.url, candidate.play, candidate.url_list, candidate.src);
      if (url) return url;
    }
  }
  return '';
}

function collectImageArray(field) {
  if (!Array.isArray(field)) return [];
  const urls = [];
  const seen = new Set();

  for (const item of field) {
    if (urls.length >= MAX_SLIDES) break;
    const url = firstHttpUrl(item);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    urls.push(url);
  }

  return urls;
}

export function normalizeMedia(json) {
  const data = unwrapData(json);
  const authorObj = asObject(data.author);
  const author =
    authorObj.nickname ||
    authorObj.unique_id ||
    authorObj.uniqueId ||
    (typeof data.author === 'string' ? data.author : '');

  return {
    title: String(data.title || data.desc || '').trim(),
    author: String(author || '').trim(),
    video: firstHttpUrl(data.play, data.nwm_video_url),
    videoHd: firstHttpUrl(data.hdplay),
    music: firstHttpUrl(data.music, asObject(data.music_info).play, asObject(data.music_info).url),
    images: collectImageArray(data.images ?? data.image_list),
  };
}

function recordFailure() {
  failCount++;
  if (failCount >= BREAKER_THRESHOLD) {
    skipUntil = Date.now() + BREAKER_COOLDOWN_MS;
    console.log(`TikTok: tikwm di-skip ${BREAKER_COOLDOWN_MS / 60000} menit (${failCount}x gagal)`);
  }
}

function recordSuccess() {
  failCount = 0;
  skipUntil = 0;
}

/** Hanya untuk pengujian. */
export function resetTiktokBreaker() {
  recordSuccess();
}

async function fetchJson(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS);

  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        'User-Agent': UA,
        Accept: 'application/json, text/plain, */*',
      },
      signal: controller.signal,
      redirect: 'follow',
    });

    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const text = await res.text();
    if (!text.trim()) throw new Error('respons kosong');
    return JSON.parse(text);
  } finally {
    clearTimeout(timer);
  }
}

export async function assertSafeMediaUrl(rawUrl, deps = {}) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new UserError('Tautan media TikTok tidak valid.');
  }

  if (parsed.protocol !== 'https:') {
    throw new UserError('Tautan media TikTok ditolak.');
  }
  if (parsed.username || parsed.password) {
    throw new UserError('Tautan media TikTok ditolak.');
  }
  if (parsed.port && parsed.port !== '443') {
    throw new UserError('Tautan media TikTok ditolak.');
  }

  const host = parsed.hostname;
  if (isIP(host)) {
    if (isBlockedAddress(host) || !isAllowedMediaHost(host)) {
      throw new UserError('Tautan media TikTok ditolak.');
    }
    return parsed;
  }

  if (!isAllowedMediaHost(host)) {
    throw new UserError('Tautan media TikTok ditolak.');
  }

  const lookup = deps.lookup ?? dnsLookup;
  const records = await lookup(host, { all: true, verbatim: true });
  const addresses = (Array.isArray(records) ? records : [records]).map((row) => row.address ?? row);

  if (!addresses.length || addresses.some((addr) => isBlockedAddress(addr))) {
    throw new UserError('Tautan media TikTok ditolak.');
  }

  return parsed;
}

/**
 * `lookup` untuk koneksi socket: alamat di-resolve DI SINI, divalidasi, lalu koneksi memakai
 * hasil yang sama. Ini menutup celah DNS rebinding (cek DNS dulu, lalu fetch me-resolve lagi
 * dan mendapat IP lain).
 */
export function createGuardedLookup(resolve = dns.lookup) {
  return (hostname, options, callback) => {
    if (typeof options === 'function') {
      callback = options;
      options = {};
    }

    resolve(hostname, { all: true, verbatim: true }, (error, records) => {
      if (error) {
        callback(error);
        return;
      }

      const list = Array.isArray(records) ? records : [records];

      if (!list.length || list.some((row) => isBlockedAddress(row?.address))) {
        callback(new UserError('Tautan media TikTok ditolak.'));
        return;
      }

      if (options?.all) {
        callback(null, list);
        return;
      }

      callback(null, list[0].address, list[0].family);
    });
  };
}

/**
 * GET lewat node:https dengan lookup terjaga. Mengembalikan objek mirip Response
 * ({ status, ok, headers.get, body (async iterable), cancel }).
 */
export function httpsGet(url, { headers, signal, lookup = createGuardedLookup(), ca } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      { method: 'GET', headers, lookup, signal, agent: false, ...(ca ? { ca } : {}) },
      (res) => {
        resolve({
          status: res.statusCode ?? 0,
          ok: (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300,
          headers: {
            get(name) {
              const value = res.headers[String(name).toLowerCase()];
              return (Array.isArray(value) ? value[0] : value) ?? null;
            },
          },
          body: res,
          cancel() {
            res.destroy();
          },
        });
      },
    );

    req.on('error', reject);
    req.end();
  });
}

function discardBody(res) {
  try {
    if (typeof res.cancel === 'function') res.cancel();
    else res.body?.cancel?.();
  } catch {
    /* abaikan */
  }
}

async function safeFetch(url, { headers, signal, lookup, request = httpsGet }) {
  let current = url;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    // Pemeriksaan awal (pesan jelas + tanpa koneksi); koneksi sebenarnya dijaga ulang oleh guarded lookup.
    await assertSafeMediaUrl(current, { lookup });

    const res = await request(current, { headers, signal });
    const redirected = res.status >= 300 && res.status < 400;

    if (!redirected) return res;

    const location = res.headers.get('location');
    discardBody(res);
    if (!location) throw new Error('redirect tanpa location');
    current = new URL(location, current).href;
  }

  throw new Error('terlalu banyak redirect');
}

async function downloadBytes(url, maxBytes, expectedKind, deps = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
  let oversized = false;

  try {
    const res = await safeFetch(url, {
      headers: {
        'User-Agent': UA,
        Accept: '*/*',
        Referer: 'https://www.tikwm.com/',
      },
      signal: controller.signal,
      lookup: deps.lookup,
      request: deps.request,
    });

    if (!res.ok) {
      discardBody(res);
      throw new Error(`HTTP ${res.status}`);
    }

    const declared = Number(res.headers.get('content-length') || 0);
    if (Number.isFinite(declared) && declared > maxBytes) {
      discardBody(res);
      throw new UserError('File terlalu besar untuk dikirim lewat WhatsApp.');
    }

    const chunks = [];
    let total = 0;

    if (!res.body || typeof res.body[Symbol.asyncIterator] !== 'function') {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > maxBytes) {
        throw new UserError('File terlalu besar untuk dikirim lewat WhatsApp.');
      }
      return finishBuffer(buf, expectedKind, res.headers.get('content-type'));
    }

    for await (const chunk of res.body) {
      total += chunk.length;
      if (total > maxBytes) {
        oversized = true;
        controller.abort();
        break;
      }
      chunks.push(chunk);
    }

    if (oversized) {
      throw new UserError('File terlalu besar untuk dikirim lewat WhatsApp.');
    }
    if (total === 0) throw new Error('file kosong');
    return finishBuffer(Buffer.concat(chunks), expectedKind, res.headers.get('content-type'));
  } catch (error) {
    if (error instanceof UserError) throw error;
    if (oversized) {
      throw new UserError('File terlalu besar untuk dikirim lewat WhatsApp.');
    }
    if (error.name === 'AbortError') {
      throw new UserError('Unduhan terlalu lama. Coba lagi nanti.');
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function finishBuffer(buf, expectedKind, contentType) {
  if (!buf.length) throw new Error('file kosong');
  const sniffed = sniffMedia(buf, contentType);
  if (sniffed.kind !== expectedKind) {
    throw new UserError('File yang diunduh bukan media TikTok yang valid.');
  }
  return { buffer: buf, mimetype: sniffed.mimetype };
}

export async function resolveTiktok(tiktokUrl, deps = {}) {
  if (!isLikelyTiktokPost(tiktokUrl)) {
    throw new UserError('Kirim tautan video atau foto TikTok, bukan profil atau halaman lain.');
  }
  if (Date.now() < skipUntil) {
    throw new UserError('Layanan unduhan TikTok sedang istirahat sebentar. Coba lagi nanti.');
  }

  const doFetch = deps.fetchJson ?? fetchJson;
  const endpoint = `${API_URL}?url=${encodeURIComponent(tiktokUrl)}&hd=1`;

  try {
    const json = await doFetch(endpoint);
    if (json == null || typeof json !== 'object' || (typeof json.code === 'number' && json.code !== 0)) {
      throw new Error(json?.msg || 'kode gagal');
    }

    const media = normalizeMedia(json);
    if (!media.video && !media.videoHd && !media.music && !media.images.length) {
      throw new Error('tanpa tautan media');
    }

    recordSuccess();
    return media;
  } catch (error) {
    if (error instanceof UserError) throw error;
    console.error(`TikTok: tikwm gagal — ${error.message}`);
    recordFailure();
    throw new UserError('Gagal mengambil media TikTok. Coba tautan lain atau ulangi nanti.');
  }
}

function captionOf(media) {
  const who = media.author ? `@${String(media.author).replace(/^@/, '')}` : '';
  return clipCaption([media.title || 'TikTok', who].filter(Boolean).join('\n'));
}

async function firstSuccessfulDownload(urls, maxBytes, expectedKind, deps) {
  const unique = [...new Set(urls.filter(Boolean))];
  let lastError;

  for (const url of unique) {
    try {
      return await downloadBytes(url, maxBytes, expectedKind, deps);
    } catch (error) {
      lastError = error;
      console.error(`TikTok: unduh ${expectedKind} gagal — ${error.message}`);
      if (error instanceof UserError && /terlalu besar/.test(error.message)) {
        throw error;
      }
    }
  }

  if (lastError instanceof UserError) throw lastError;
  throw new UserError('Gagal mengunduh media TikTok.');
}

// ---------------------------------------------------------------------------
// Pastikan video punya suara
// ---------------------------------------------------------------------------

/**
 * Apakah buffer video punya stream audio?
 * @returns {Promise<boolean|null>} true/false, atau null jika tidak bisa dipastikan
 *   (ffprobe belum terpasang atau file tidak terbaca) — pemanggil lalu mengirim apa adanya.
 */
export async function hasAudioStream(buffer) {
  let dir;
  try {
    dir = await mkdtemp(join(tmpdir(), 'orangkita-tt-'));
    const file = join(dir, 'in.mp4');
    await writeFile(file, buffer);
    const { stdout } = await execFileAsync(
      'ffprobe',
      ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', file],
      { timeout: 20_000, maxBuffer: 1024 * 1024 },
    );
    return stdout.trim().length > 0;
  } catch (error) {
    if (error.code === 'ENOENT') console.warn('TikTok: ffprobe belum terpasang; pengecekan suara video dilewati.');
    return null;
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Tempelkan audio ke video tanpa suara. Video disalin apa adanya (tanpa encode ulang);
 * audio di-encode ke AAC dan diperpanjang dengan hening jika lebih pendek dari video.
 * @returns {Promise<Buffer>} MP4 baru
 */
export async function addAudioTrack(videoBuffer, audioBuffer) {
  const dir = await mkdtemp(join(tmpdir(), 'orangkita-tt-'));
  try {
    const video = join(dir, 'video.mp4');
    const audio = join(dir, 'audio.bin');
    const out = join(dir, 'out.mp4');
    await writeFile(video, videoBuffer);
    await writeFile(audio, audioBuffer);

    await execFileAsync(
      'ffmpeg',
      [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-i', video, '-i', audio,
        '-map', '0:v:0', '-map', '1:a:0',
        '-c:v', 'copy', '-c:a', 'aac', '-b:a', '128k',
        '-af', 'apad', '-shortest',
        '-movflags', '+faststart',
        out,
      ],
      { timeout: FFMPEG_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
    );

    return await readFile(out);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Unduh video dan pastikan hasilnya BERSUARA:
 *  1. coba tiap sumber (play, hdplay); pakai yang pertama punya audio
 *  2. jika semuanya bisu, tempelkan audio dari `music` milik postingan
 *  3. jika itu pun gagal/tidak ada, kirim video apa adanya (dengan catatan di log)
 */
async function downloadVideoWithAudio(media, deps) {
  const probe = deps.hasAudio ?? hasAudioStream;
  const addAudio = deps.addAudio ?? addAudioTrack;
  const maxVideoBytes = deps.maxVideoBytes ?? MAX_VIDEO_BYTES;
  const urls = [...new Set([media.video, media.videoHd].filter(Boolean))];

  let silent = null;
  let lastError;

  for (const url of urls) {
    try {
      const file = await downloadBytes(url, maxVideoBytes, 'video', deps);
      const audible = await probe(file.buffer);

      if (audible !== false) return file; // true, atau null = tidak bisa dipastikan
      silent ??= file;
      console.warn('TikTok: video dari satu sumber tidak punya suara, mencoba sumber lain...');
    } catch (error) {
      lastError = error;
      console.error(`TikTok: unduh video gagal — ${error.message}`);
      if (error instanceof UserError && /terlalu besar/.test(error.message)) throw error;
    }
  }

  if (!silent) {
    if (lastError instanceof UserError) throw lastError;
    throw new UserError('Gagal mengunduh media TikTok.');
  }

  if (media.music) {
    try {
      console.warn('TikTok: semua sumber video bisu, menempelkan audio dari musik postingan.');
      const sound = await downloadBytes(media.music, MAX_AUDIO_BYTES, 'audio', deps);
      const merged = await addAudio(silent.buffer, sound.buffer);

      if (merged.length > maxVideoBytes) {
        throw new UserError('File terlalu besar untuk dikirim lewat WhatsApp.');
      }
      return { buffer: merged, mimetype: 'video/mp4' };
    } catch (error) {
      if (error instanceof UserError) throw error;
      console.error(`TikTok: gagal menempelkan audio — ${error.message}`);
    }
  } else {
    console.warn('TikTok: video tidak punya suara dan tidak ada musik untuk ditempelkan.');
  }

  return silent;
}

/**
 * @param {string} tiktokUrl
 * @param {'auto'|'mp3'} mode
 */
export async function fetchTiktokMedia(tiktokUrl, mode = 'auto', deps = {}) {
  const media = await resolveTiktok(tiktokUrl, deps);
  const caption = captionOf(media);

  if (mode === 'mp3') {
    if (!media.music) {
      throw new UserError('Audio tidak tersedia untuk tautan ini.');
    }
    const file = await firstSuccessfulDownload([media.music], MAX_AUDIO_BYTES, 'audio', deps);
    const filename = file.mimetype === 'audio/mp4' ? 'tiktok.m4a' : 'tiktok.mp3';
    return { kind: 'audio', caption, buffer: file.buffer, mimetype: file.mimetype, filename };
  }

  if (media.images.length) {
    const images = [];
    for (const url of media.images) {
      try {
        const file = await downloadBytes(url, MAX_IMAGE_BYTES, 'image', deps);
        images.push({ buffer: file.buffer, mimetype: file.mimetype });
      } catch (error) {
        console.error('TikTok: gagal unduh slide —', error.message);
      }
    }
    if (!images.length) {
      throw new UserError('Slideshow gagal diunduh.');
    }
    return { kind: 'slideshow', caption, images };
  }

  const file = await downloadVideoWithAudio(media, deps);
  return { kind: 'video', caption, buffer: file.buffer, mimetype: file.mimetype };
}