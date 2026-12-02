// ---------------------------------------------------------------------------
// Unified Video Downloader
// TikTok: TikWM API
// YouTube & Instagram: yt-dlp
// ---------------------------------------------------------------------------

import { execFile } from 'node:child_process';
import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
} from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

import { fetchTiktokMedia } from './tiktok.js';
import { UserError } from './util.js';
import { writeFile } from 'node:fs/promises';

const execFileAsync = promisify(execFile);

const YTDLP_PATH = process.env.YT_DLP_PATH || 'yt-dlp';
const YTDLP_TIMEOUT_MS = positiveNumber('YTDLP_TIMEOUT_MS', 180_000);

// Batas total file yang diunduh. Di atas VIDEO_INLINE_MB, video dikirim sebagai dokumen.
const MAX_VIDEO_BYTES = positiveNumber('VIDEO_MAX_VIDEO_MB', 64) * 1024 * 1024;
export const VIDEO_INLINE_BYTES = positiveNumber('VIDEO_INLINE_MB', 16) * 1024 * 1024;
const MAX_DURATION_SECONDS = positiveNumber('VIDEO_MAX_SECONDS', 900);
const MAX_AUDIO_BYTES = positiveNumber('VIDEO_MAX_AUDIO_MB', 10) * 1024 * 1024;

const MAX_URL_LENGTH = 2048;

function positiveNumber(name, fallback) {
  const value = Number(process.env[name] ?? fallback);

  return Number.isFinite(value) && value > 0
    ? value
    : fallback;
}

const PLATFORM_HOSTS = {
  tiktok: [
    'tiktok.com',
    'tiktokv.com',
  ],

  youtube: [
    'youtube.com',
    'youtu.be',
    'youtube-nocookie.com',
  ],

  instagram: [
    'instagram.com',
    'instagr.am',
  ],
};

function matchesDomain(host, domain) {
  return host === domain || host.endsWith(`.${domain}`);
}

async function convertAudioToMp3(buffer) {
  const dir = await mkdtemp(
    join(tmpdir(), 'orangkita-audio-'),
  );

  try {
    const input = join(dir, 'input.audio');
    const output = join(dir, 'output.mp3');

    await writeFile(input, buffer);

    await execFileAsync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel', 'error',
        '-y',
        '-i', input,
        '-vn',
        '-codec:a', 'libmp3lame',
        '-q:a', '5',
        output,
      ],
      {
        timeout: 45_000,
        maxBuffer: 2 * 1024 * 1024,
      },
    );

    const result = await readFile(output);

    if (!result.length || result.length > MAX_AUDIO_BYTES) {
      throw new UserError('Hasil konversi audio tidak valid atau terlalu besar.');
    }

    return {
      kind: 'audio',
      buffer: result,
      mimetype: 'audio/mpeg',
      filename: 'audio.mp3',
    };
  } catch (error) {
    if (error instanceof UserError) throw error;

    console.error('Konversi MP3 gagal:', error.message);

    throw new UserError('Gagal mengonversi audio menjadi MP3.');
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Mengenali platform berdasarkan hostname.
 * Tidak menggunakan substring URL karena rawan domain palsu.
 */
export function classifyMediaUrl(rawUrl) {
  if (
    typeof rawUrl !== 'string' ||
    rawUrl.length > MAX_URL_LENGTH
  ) {
    throw new UserError('Tautan tidak valid atau terlalu panjang.');
  }

  let parsed;

  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new UserError('Format tautan tidak valid.');
  }

  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    (parsed.port && parsed.port !== '443')
  ) {
    throw new UserError('Hanya tautan HTTPS yang valid yang dapat diproses.');
  }

  const host = parsed.hostname
    .toLowerCase()
    .replace(/\.$/, '')
    .replace(/^www\./, '');

  for (const [platform, domains] of Object.entries(PLATFORM_HOSTS)) {
    if (!domains.some((domain) => matchesDomain(host, domain))) {
      continue;
    }

    if (
      platform === 'youtube' &&
      host === 'youtube-nocookie.com' &&
      !parsed.pathname.startsWith('/embed/')
    ) {
      continue;
    }

    return {
      platform,
      url: parsed.href,
    };
  }

  throw new UserError(
    'Platform tidak didukung. Gunakan tautan TikTok, YouTube, atau Instagram.',
  );
}

/**
 * Mengambil URL dari teks pesan.
 */
export function extractMediaUrl(text) {
  const match = /https:\/\/[^\s<>"'`]+/i.exec(String(text ?? ''));

  if (!match) return '';

  return match[0].replace(/[),.!?}\]]+$/g, '');
}

/**
 * Parsing argumen:
 * .vid URL
 * .vid mp3 URL
 */
export function parseVideoArgs(input) {
  const value = String(input ?? '').trim();

  const match = /^mp3(?:\s+|$)/i.exec(value);

  const rest = match
    ? value.slice(match[0].length)
    : value;

  return {
    mode: match ? 'mp3' : 'auto',
    url: extractMediaUrl(rest),
  };
}

/**
 * Menyusun argumen yt-dlp.
 *
 * Catatan penting: `--print` saja membuat yt-dlp hanya SIMULASI (tidak mengunduh).
 * Karena itu judul dicetak dengan `--print after_move:...` yang berjalan setelah unduhan.
 */
export function buildYtDlpArgs({ platform, mode, url, outputTemplate, maxHeight = 720, env = process.env }) {
  const args = [
    '--ignore-config',
    '--no-playlist',
    '--no-warnings',
    '--no-progress',
    '--no-colors',
    '--socket-timeout', '20',
    '--retries', '2',
    '--fragment-retries', '2',
    // Hindari video live dan video yang sangat panjang.
    '--match-filter', `!is_live & duration<=?${MAX_DURATION_SECONDS}`,
    '--output', outputTemplate,
  ];

  // Cookies (Netscape format) dibutuhkan Instagram/YouTube jika IP server diblokir.
  const cookies = env.YT_DLP_COOKIES;
  if (cookies && existsSync(cookies)) {
    args.push('--cookies', cookies);
  }

  // Proxy (SOCKS5/HTTP), jika IP server diblokir. YT_DLP_PROXY_INSTAGRAM hanya untuk Instagram,
  // sehingga YouTube tetap lewat koneksi langsung.
  const proxy = (platform === 'instagram' && env.YT_DLP_PROXY_INSTAGRAM) || env.YT_DLP_PROXY;
  if (proxy) {
    args.push('--proxy', proxy);
  }

  if (mode === 'mp3') {
    args.push(
      '--format', 'bestaudio/best',
      '--extract-audio',
      '--audio-format', 'mp3',
      '--audio-quality', '5',
    );
  } else {
    // WhatsApp hanya memutar H.264 + AAC dengan andal, jadi codec itu diprioritaskan.
    args.push(
      '--format', `bv*[height<=${maxHeight}]+ba/b[height<=${maxHeight}]/b`,
      // Resolusi tertinggi (<= batas) lebih dulu; H.264/AAC jadi prioritas berikutnya.
      // Codec yang tidak cocok diperbaiki oleh normalizeForWhatsApp() di bawah.
      '--format-sort', 'res,vcodec:h264,acodec:aac',
      '--merge-output-format', 'mp4',
    );
  }

  args.push(
    '--print', 'after_move:%(title)s',
    '--print', 'after_move:INFO|%(height)s|%(vcodec)s|%(acodec)s|%(format_id)s',
    '--',
    url,
  );

  return args;
}


/**
 * Pastikan MP4 bisa diputar WhatsApp: video H.264 (yuv420p) + audio AAC.
 * Penyebab umum "video bisu": audio Opus di dalam MP4 yang tidak diputar WhatsApp.
 * Video disalin tanpa encode ulang bila sudah H.264; audio selalu dibuat AAC jika perlu.
 *
 * @returns {Promise<string>} path file hasil (bisa sama dengan input)
 */
export async function normalizeForWhatsApp(inputPath, deps = {}) {
  const execute = deps.execFile ?? execFileAsync;

  let streams;

  try {
    const { stdout } = await execute(
      'ffprobe',
      [
        '-v', 'error',
        '-show_entries', 'stream=codec_type,codec_name,pix_fmt',
        '-of', 'json',
        inputPath,
      ],
      { timeout: 20_000, maxBuffer: 1024 * 1024 },
    );

    streams = JSON.parse(stdout).streams ?? [];
  } catch (error) {
    console.warn('ffprobe gagal; video dikirim apa adanya:', error.message);
    return inputPath;
  }

  const video = streams.find((x) => x.codec_type === 'video');
  const audio = streams.find((x) => x.codec_type === 'audio');

  const videoOk = video?.codec_name === 'h264' && (!video.pix_fmt || video.pix_fmt === 'yuv420p');
  const audioOk = !audio || audio.codec_name === 'aac';

  if (!audio) {
    console.warn(`Video hasil unduhan tidak punya audio (${inputPath}).`);
  }

  if (videoOk && audioOk && inputPath.endsWith('.mp4')) {
    return inputPath;
  }

  const output = inputPath.replace(/\.[^.]+$/, '') + '.wa.mp4';

  const args = [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-i', inputPath,
    '-map', '0:v:0',
    ...(audio ? ['-map', '0:a:0'] : []),
    ...(videoOk
      ? ['-c:v', 'copy']
      : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-pix_fmt', 'yuv420p']),
    ...(audio ? ['-c:a', 'aac', '-b:a', '128k'] : []),
    '-movflags', '+faststart',
    output,
  ];

  try {
    await execute('ffmpeg', args, { timeout: 150_000, maxBuffer: 4 * 1024 * 1024 });
  } catch (error) {
    console.error('Konversi ke H.264/AAC gagal:', String(error.stderr ?? error.message).slice(0, 500));
    throw new UserError('Gagal memproses video agar bisa diputar di WhatsApp.');
  }

  return output;
}

function explainYtDlpFailure(platform, stderr) {
  const detail = String(stderr ?? '').toLowerCase();

  if (/429|too many requests|rate-limit|rate limit/.test(detail)) {
    return platform === 'instagram'
      ? 'Instagram sedang membatasi IP server bot (HTTP 429). Coba lagi nanti.'
      : 'Server dibatasi oleh platform (HTTP 429). Coba lagi nanti.';
  }

  if (/not a bot|confirm you.?re not/.test(detail)) {
    return 'YouTube meminta verifikasi untuk IP server bot ini, jadi video belum bisa diunduh.';
  }

  if (/private|login required|log in|sign in|authentication|cookies/.test(detail)) {
    return platform === 'instagram'
      ? 'Instagram meminta login untuk konten ini (privat, atau IP server diblokir).'
      : 'Konten ini privat atau memerlukan login.';
  }

  if (/unsupported url|no video|there is no video/.test(detail)) {
    return 'Tautan ini tidak berisi video yang bisa diunduh.';
  }

  if (/ffmpeg|ffprobe/.test(detail) && /not found|not installed|postprocessing/.test(detail)) {
    return 'ffmpeg belum terpasang di server.';
  }

  if (/video unavailable|not available|removed|deleted/.test(detail)) {
    return 'Video tidak tersedia (dihapus atau dibatasi wilayah).';
  }

  return 'Gagal mengunduh media. Pastikan tautan publik dan coba lagi.';
}

/**
 * Downloader YouTube dan Instagram menggunakan yt-dlp.
 *
 * Tanpa cookies, hanya konten publik. Opsional: YT_DLP_COOKIES dan YT_DLP_PROXY.
 */
export async function fetchYtDlpMedia(rawUrl, mode = 'auto', deps = {}) {
  const { platform, url } = classifyMediaUrl(rawUrl);

  if (platform === 'tiktok') {
    throw new UserError('Gunakan downloader TikTok untuk tautan TikTok.');
  }

  const maxBytes = mode === 'mp3'
    ? MAX_AUDIO_BYTES
    : MAX_VIDEO_BYTES;

  const makeTemp = deps.mkdtemp ?? mkdtemp;
  const list = deps.readdir ?? readdir;
  const execute = deps.execFile ?? execFileAsync;

  const tempDir = await makeTemp(
    join(tmpdir(), 'orangkita-vid-'),
  );

  const outputTemplate = join(tempDir, '%(id)s.%(ext)s');

  // Jika hasil terlalu besar, coba ulang dengan resolusi lebih rendah.
  const heights = mode === 'mp3' ? [0] : [720, 480, 360];

  try {
    let tooBig = false;

    for (const maxHeight of heights) {
      const args = buildYtDlpArgs({
        platform,
        mode,
        url,
        outputTemplate,
        maxHeight,
        env: deps.env ?? process.env,
      });

      let stdout = '';
      let stderr = '';

      try {
        const result = await execute(
          deps.binary ?? YTDLP_PATH,
          args,
          {
            timeout: YTDLP_TIMEOUT_MS,
            maxBuffer: 4 * 1024 * 1024,
            windowsHide: true,
          },
        );

        stdout = result.stdout ?? '';
        stderr = result.stderr ?? '';
      } catch (error) {
        if (error.code === 'ENOENT') {
          throw new UserError('yt-dlp belum terpasang di server.');
        }

        if (error.killed || error.signal === 'SIGTERM') {
          throw new UserError('Unduhan melewati batas waktu. Coba lagi nanti.');
        }

        console.error(
          `yt-dlp (${platform}) gagal — ${String(
            error.stderr ?? error.message,
          ).slice(0, 800)}`,
        );

        throw new UserError(
          explainYtDlpFailure(platform, error.stderr ?? error.message),
        );
      }

      const files = (await list(tempDir)).filter((name) => {
        return (
          !name.startsWith('.') &&
          !/\.(json|part|ytdl|vtt|srt|jpg|png|webp)$/i.test(name)
        );
      });

      if (files.length === 0) {
        if (/does not pass filter|live/i.test(stderr)) {
          throw new UserError(
            `Video live atau lebih panjang dari ${Math.round(MAX_DURATION_SECONDS / 60)} menit tidak didukung.`,
          );
        }

        console.error(`yt-dlp (${platform}) tidak menghasilkan file. stderr: ${stderr.slice(0, 500)}`);

        throw new UserError(
          'Downloader tidak menghasilkan file media. Pastikan tautan publik dan coba lagi.',
        );
      }

      // Pilih file terbesar jika ada lebih dari satu (mis. sisa format terpisah).
      let best = null;

      for (const name of files) {
        const path = resolve(tempDir, name);

        if (!path.startsWith(resolve(tempDir) + sep)) continue;

        const info = await (deps.stat ?? stat)(path);

        if (info.isFile() && (!best || info.size > best.size)) {
          best = { path, size: info.size, name };
        }
      }

      if (!best || best.size === 0) {
        throw new UserError('File media kosong atau tidak valid.');
      }

      if (mode !== 'mp3') {
        const fixedPath = await (deps.normalize ?? normalizeForWhatsApp)(best.path);

        if (fixedPath !== best.path) {
          const fixedInfo = await (deps.stat ?? stat)(fixedPath);
          best = { path: fixedPath, size: fixedInfo.size, name: best.name };
        }
      }

      if (best.size > maxBytes) {
        tooBig = true;

        // Bersihkan lalu coba kualitas lebih rendah.
        for (const name of await list(tempDir)) {
          await (deps.rm ?? rm)(resolve(tempDir, name), { force: true }).catch(() => {});
        }

        continue;
      }

      const buffer = await (deps.readFile ?? readFile)(best.path);

      const lines = String(stdout).trim().split('\n').filter(Boolean);
      const info = lines.find((l) => l.startsWith('INFO|'));

      if (info) {
        console.log(`yt-dlp (${platform}) memilih [tinggi|vcodec|acodec|format]: ${info.slice(5)}`);
      }

      const title = lines
        .filter((l) => !l.startsWith('INFO|'))
        .at(-1)
        ?.slice(0, 500) || platform;

      if (mode === 'mp3') {
        return {
          kind: 'audio',
          buffer,
          mimetype: 'audio/mpeg',
          filename: 'audio.mp3',
          caption: title,
        };
      }

      return {
        kind: 'video',
        buffer,
        mimetype: 'video/mp4',
        caption: title,
      };
    }

    if (tooBig) {
      throw new UserError(
        `File terlalu besar untuk dikirim (maks. ${Math.round(maxBytes / 1024 / 1024)} MB), bahkan pada kualitas terendah.`,
      );
    }

    throw new UserError('Gagal mengunduh media.');
  } finally {
    await (deps.rm ?? rm)(
      tempDir,
      {
        recursive: true,
        force: true,
      },
    ).catch(() => {});
  }
}

/**
 * Router utama.
 */
export async function fetchVideoMedia(rawUrl, mode = 'auto', deps = {}) {
  const { platform, url } = classifyMediaUrl(rawUrl);

  if (platform === 'tiktok') {
    const result = await (deps.fetchTiktokMedia ?? fetchTiktokMedia)(
      url,
      mode,
      deps.tiktok ?? {},
    );

    if (mode === 'mp3' && result.kind === 'audio') {
      return convertAudioToMp3(result.buffer);
    }

    return result;
  }

  return (deps.fetchYtDlpMedia ?? fetchYtDlpMedia)(
    url,
    mode,
    deps.ytdlp ?? {},
  );
}