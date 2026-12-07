# OrangKita StikerBot

Bot WhatsApp berbasis Node.js dengan [Baileys](https://github.com/WhiskeySockets/Baileys): membuat stiker dari gambar, stiker teks gaya brat, mengunduh TikTok tanpa watermark, dan menjawab pertanyaan lewat **Ambatron**, AI sarkastis yang ditenagai [Groq](https://groq.com). Seluruh pemrosesan gambar dan teks dilakukan langsung di Node.js.

---

## Fitur

| Perintah | Deskripsi |
|---|---|
| `.menu` / `.help` / `.start` | Tampilkan daftar perintah, video panduan, Instagram, dan portofolio |
| `.sticker` | Konversi gambar menjadi stiker |
| `.sticker round` | Stiker dengan sudut membulat |
| `.sticker bw` | Stiker efek hitam putih |
| `.sticker flip` | Stiker di-mirror horizontal |
| `.soundsticker` / `.ss` | Video menjadi stiker animasi yang memiliki suara |
| `.brat TEXT` | Stiker teks gaya brat (teks besar di atas latar putih) |
| `.vid URL` | Unduh video TikTok, YouTube, atau Instagram |
| `.vid mp3 URL` | Unduh audio MP3 dari TikTok, YouTube, atau Instagram |
| `.ai QUESTION` | Tanya Ambatron (maks. 1000 karakter) |

> **Cara pakai `.sticker`:** Kirim gambar dengan caption `.sticker`, atau balas pesan yang berisi gambar dengan `.sticker`. Nama perintah dan efek memakai bahasa Inggris (`round`, `bw`, `flip`); nama lama seperti `.stiker` atau `bulat`/`hitam`/`balik` tidak lagi dikenali.
>
> **Cara pakai `.soundsticker`:** Kirim video dengan caption `.soundsticker`, atau balas video dengan perintah tersebut. Video harus memiliki audio; proses akan memakai hingga 10 detik pertama. Fitur ini mengirim format Sound Sticker WhatsApp (bukan dua pesan terpisah). Audio dan animasi dibatasi sekitar 10 detik; video tanpa track audio ditolak.
>
> **Cara pakai `.vid`:**
> Kirim `.vid` diikuti tautan TikTok, YouTube, atau Instagram.
> Bot akan mendeteksi platform secara otomatis.
>
> TikTok menggunakan TikWM API, sedangkan YouTube dan Instagram
> menggunakan yt-dlp.
>
> Tambahkan `mp3` setelah perintah untuk mengunduh audio.
> Konten harus dapat diakses secara publik.
>
> Perintah harus berupa satu kata utuh: `.airport` atau `.bratwurst` **tidak** memicu `.ai` / `.brat`.

---

## Prasyarat

- [Node.js](https://nodejs.org/) **v20 atau lebih baru** (dibutuhkan Baileys 7)
- `npm`
- `yt-dlp` versi terbaru untuk mengunduh media YouTube dan Instagram.
- `ffmpeg` untuk menggabungkan video dan audio serta mengekstrak MP3.
- `ffmpeg` dan `ffprobe` (4.4 atau lebih baru) dengan encoder `libwebp_anim` serta `libopus` untuk `.soundsticker`; `.tiktok` juga memakai `ffmpeg`/`ffprobe` untuk memastikan video bersuara. Opsi sinkronisasi frame (`-fps_mode` / `-vsync`) dipilih otomatis sesuai versi ffmpeg
- API key Groq untuk fitur `.ai`

---

## Instalasi

```bash
# 1. Instal FFmpeg (Ubuntu/Debian VPS)
sudo apt update && sudo apt install -y ffmpeg

# Pastikan encoder yang dibutuhkan tersedia
ffmpeg -hide_banner -encoders | grep -E "libwebp_anim|libopus"
ffprobe -version

# 2. Clone repositori
git clone <url-repo> orangkita
cd orangkita

# 3. Instal dependensi (sesuai package-lock.json; versi Baileys sengaja di-pin)
npm ci

# 4. Salin konfigurasi lalu isi GROQ_API_KEY
cp .env.example .env
```

---

## Menjalankan Bot

```bash
npm start
```

Saat pertama kali dijalankan, QR code akan muncul di terminal. Pindai menggunakan **WhatsApp › Perangkat Tertaut** di ponsel kamu.

Sesi disimpan di folder `auth_info/` sehingga tidak perlu scan ulang. Untuk produksi, jalankan di bawah process manager (mis. `pm2`) agar otomatis hidup kembali.

Perilaku koneksi: bot menyambung ulang otomatis dengan jeda bertahap (3s, 6s, … maks. 30s). Jika proses penyambungan itu sendiri gagal (mis. folder sesi tidak terbaca), percobaan dijadwalkan ulang dengan backoff yang sama. Proses berhenti dengan kode 1 hanya jika sesi **keluar** (logged out) atau **digantikan** instans lain; keduanya perlu tindakan manual.

---

## Konfigurasi (`.env`)

| Variabel | Default | Keterangan |
|---|---|---|
| `AUTH_DIR` | `./auth_info` | Folder penyimpanan sesi WhatsApp |
| `LOG_LEVEL` | `warn` | Level log Baileys/pino |
| `STICKER_PACK` | `OrangKita` | Nama pack stiker |
| `STICKER_AUTHOR` | `@dika.kita.bot` | Nama author stiker |
| `SOUND_STICKER_MAX_VIDEO_MB` | `20` | Batas ukuran video input sound sticker (MB) |
| `SOUND_STICKER_MAX_SECONDS` | `10` | Durasi maksimum animasi (detik; maksimum 10) |
| `SOUND_STICKER_MAX_WEBP_BYTES` | `900000` | Batas ukuran WebP animasi (byte) |
| `SOUND_STICKER_TIMEOUT_MS` | `180000` | Batas waktu total satu `.soundsticker` (ms, minimal 10000) |
| `HEAVY_QUEUE_MAX` | `6` | Maks tugas berat yang menunggu giliran; selebihnya dijawab "bot sibuk" |
| `BRAT_FONT_PATH` | — | Font kustom untuk `.brat` (opsional; font bawaan ada di `fonts/`) |
| `VIDEO_MAX_VIDEO_MB` | `64` | Batas unduhan video (TikTok/YouTube/Instagram) |
| `VIDEO_INLINE_MB` | `16` | Di atas ini video dikirim sebagai dokumen |
| `VIDEO_MAX_SECONDS` | `900` | Durasi maks. YouTube/Instagram |
| `WA_VERSION` | _(otomatis)_ | Paksa versi WA Web, mis. `2.3000.1056616254`; berguna jika bot kena 405 dan server tak bisa mengakses web.whatsapp.com |
| `YT_DLP_COOKIES` | — | File cookies Netscape (jika Instagram/YouTube memblokir IP server) |
| `YT_DLP_PROXY` | — | Proxy untuk yt-dlp |
| `YT_DLP_PROXY_INSTAGRAM` | — | Proxy khusus Instagram (menimpa `YT_DLP_PROXY`) |
| `RATE_LIMIT_MAX` | `3` | Maks perintah per pengirim per window |
| `RATE_LIMIT_WINDOW_MS` | `5000` | Durasi window rate limit umum (ms) |
| `AI_RATE_LIMIT_MAX` | `2` | Maks `.ai` per pengirim per window |
| `AI_RATE_LIMIT_WINDOW_MS` | `30000` | Durasi window rate limit `.ai` (ms) |
| `ALLOW_GROUPS` | `true` | `false` = abaikan semua grup |
| `ALLOWED_CHATS` | — | Daftar JID (pisahkan koma); kosong = semua chat. Chat pribadi `@lid` cocok lewat nomor aslinya |
| `GROQ_API_KEY` | — | API key Groq (wajib untuk `.ai`) |
| `GROQ_MODEL` | `openai/gpt-oss-20b` | Model Groq (cek [daftar model](https://console.groq.com/docs/models); bot memperingatkan di log saat start jika model tidak tersedia) |
| `AI_TIMEOUT_MS` | `20000` | Batas waktu satu panggilan Groq (ms) |
| `TIKTOK_RATE_LIMIT_MAX` | `2` | Maks `.tiktok` per pengirim per window |
| `TIKTOK_RATE_LIMIT_WINDOW_MS` | `20000` | Durasi window rate limit TikTok (ms) |
| `TIKTOK_MAX_VIDEO_MB` | `VIDEO_MAX_VIDEO_MB` (64) | Batas ukuran video TikTok (MB); di atas `VIDEO_INLINE_MB` dikirim sebagai dokumen |
| `TIKTOK_MAX_AUDIO_MB` | `10` | Batas ukuran audio yang dikirim (MB) |

Rate limit dihitung **per pengirim** (di grup: per anggota, bukan per grup).

---

## Struktur Proyek

```
orangkita/
├── index.js            # Entry point — koneksi WhatsApp & reconnect
├── lib/
│   ├── handler.js      # Parsing perintah, rate limit, antrean, balasan
│   ├── ai.js           # Klien Groq: retry, timeout, circuit breaker
│   ├── persona.js      # Persona Ambatron & pemformat jawaban
│   ├── sticker.js      # Pemrosesan gambar & teks (sharp + @napi-rs/canvas)
│   ├── sound-sticker.js # Konversi video + audio dan patch protobuf runtime
│   ├── tiktok.js       # Unduh TikTok tanpa watermark (tikwm), koneksi dijaga SSRF
│   └── util.js         # UserError, rate limiter, semaphore, parseCommand
├── test/               # Tes otomatis (lihat bagian Pengujian)
├── .env.example        # Template konfigurasi
├── package.json
└── auth_info/          # Sesi WhatsApp (di-generate saat login, tidak di-commit)
```

---

## Pengujian

```bash
npm test
```

Tes berjalan tanpa koneksi WhatsApp maupun API key asli: Groq di-mock lewat `fetch` palsu, dan unduhan TikTok diuji terhadap server HTTPS lokal. Cakupannya:

| File tes | Yang diuji |
|---|---|
| `ai.test.js` | Klien Groq: request, retry, circuit breaker, pesan error aman, pembuangan `<think>` |
| `persona.test.js` | Persona Ambatron dan pemformat jawaban WhatsApp |
| `util.test.js` | `parseCommand`, rate limiter, semaphore (termasuk batas antrean) |
| `handler.test.js` | Alur perintah (`.menu` + tautan panduan, `.ai`, `.brat`, `.sticker`, `.tiktok`), rate limit, batas 10 MB |
| `handler-allowlist.test.js` | `ALLOWED_CHATS`, termasuk chat `@lid` |
| `sticker.test.js` | Hasil WebP, batas ukuran/resolusi, EXIF stiker |
| `tiktok.test.js` | Parser tautan, daftar host, normalisasi respons tikwm |
| `tiktok-audio.test.js` | Video TikTok harus bersuara: pemilihan sumber, penempelan audio, fallback (termasuk ffmpeg asli) |
| `tiktok-transport.test.js` | Lookup DNS terjaga (anti-SSRF/rebinding) dan unduhan HTTPS |
| `sound-sticker.test.js` | Round-trip patch protobuf sound sticker |
| `ffmpeg-version.test.js` | Deteksi versi ffmpeg untuk opsi sinkronisasi frame |

Alur `.soundsticker` penuh (ffmpeg + unggah ke WhatsApp) tidak diuji otomatis karena butuh ffmpeg dan koneksi WhatsApp asli.

---

## Dependensi Utama

| Paket | Kegunaan |
|---|---|
| `@whiskeysockets/baileys` | WhatsApp Web API (versi di-pin; patch sound sticker bergantung pada skema protobuf-nya) |
| `protobufjs` | Encode/decode protobuf untuk patch sound sticker |
| `sharp` | Pemrosesan gambar (resize, efek, WebP) |
| `@napi-rs/canvas` | Render teks ke gambar (stiker brat) |
| `node-webpmux` | Inject metadata EXIF ke stiker |
| `ffmpeg` / `ffprobe` | Konversi video ke animated WebP dan audio OGG/Opus untuk Sound Sticker; memastikan video TikTok bersuara |
| `dotenv` | Konfigurasi via file `.env` |

---

## Logout / Reset Sesi

Hapus folder `auth_info/` lalu jalankan ulang bot untuk scan QR baru:

```bash
rm -rf auth_info/
npm start
```

> Baileys adalah library tidak resmi; selalu ada risiko nomor dibatasi WhatsApp, terutama jika dipakai untuk spam. Gunakan nomor yang siap dikorbankan.