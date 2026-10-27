# OrangKita StikerBot

Bot WhatsApp berbasis Node.js dengan [Baileys](https://github.com/WhiskeySockets/Baileys): membuat stiker dari gambar, stiker teks gaya brat, mengunduh TikTok tanpa watermark, dan menjawab pertanyaan lewat **Ambatron**, AI sarkastis yang ditenagai [Groq](https://groq.com). Seluruh pemrosesan gambar dan teks dilakukan langsung di Node.js.

---

## Fitur

| Perintah | Deskripsi |
|---|---|
| `.menu` / `.help` | Tampilkan daftar perintah |
| `.stiker` | Konversi gambar menjadi stiker |
| `.stiker bulat` | Stiker dengan sudut membulat |
| `.stiker hitam` | Stiker efek hitam putih |
| `.stiker balik` | Stiker di-mirror horizontal |
| `.brat TEKS` | Stiker teks gaya brat (teks besar di atas latar putih) |
| `.tiktok` / `.tt` | Unduh video atau slideshow TikTok tanpa watermark |
| `.tiktok mp3` / `.ttmp3` | Unduh audio TikTok sebagai MP3 |
| `.ai PERTANYAAN` | Tanya Ambatron (maks. 1000 karakter) |

> **Cara pakai `.stiker`:** Kirim gambar dengan caption `.stiker`, atau balas pesan yang berisi gambar dengan `.stiker`.
>
> **Cara pakai `.tiktok`:** Kirim `.tiktok` diikuti tautan, atau balas pesan yang berisi tautan TikTok. Slideshow dikirim sebagai foto; video dikirim tanpa watermark (via tikwm).
>
> Perintah harus berupa satu kata utuh: `.airport` atau `.bratwurst` **tidak** memicu `.ai` / `.brat`.

---

## Prasyarat

- [Node.js](https://nodejs.org/) **v20 atau lebih baru** (dibutuhkan Baileys 7)
- `npm`
- API key Groq untuk fitur `.ai`

---

## Instalasi

```bash
# 1. Clone repositori
git clone <url-repo> orangkita
cd orangkita

# 2. Instal dependensi
npm install

# 3. Salin konfigurasi lalu isi GROQ_API_KEY
cp .env.example .env
```

---

## Menjalankan Bot

```bash
npm start
```

Saat pertama kali dijalankan, QR code akan muncul di terminal. Pindai menggunakan **WhatsApp › Perangkat Tertaut** di ponsel kamu.

Sesi disimpan di folder `auth_info/` sehingga tidak perlu scan ulang. Untuk produksi, jalankan di bawah process manager (mis. `pm2`) agar otomatis hidup kembali.

Perilaku koneksi: bot menyambung ulang otomatis dengan jeda bertahap (3s, 6s, … maks. 30s). Proses berhenti dengan kode 1 hanya jika sesi **keluar** (logged out) atau **digantikan** instans lain; keduanya perlu tindakan manual.

---

## Konfigurasi (`.env`)

| Variabel | Default | Keterangan |
|---|---|---|
| `AUTH_DIR` | `./auth_info` | Folder penyimpanan sesi WhatsApp |
| `LOG_LEVEL` | `warn` | Level log Baileys/pino |
| `STICKER_PACK` | `OrangKita` | Nama pack stiker |
| `STICKER_AUTHOR` | `@dika.kita.bot` | Nama author stiker |
| `BRAT_FONT_PATH` | — | Font untuk `.brat` (isi jika server tak punya font sistem) |
| `RATE_LIMIT_MAX` | `3` | Maks perintah per pengirim per window |
| `RATE_LIMIT_WINDOW_MS` | `5000` | Durasi window rate limit umum (ms) |
| `AI_RATE_LIMIT_MAX` | `2` | Maks `.ai` per pengirim per window |
| `AI_RATE_LIMIT_WINDOW_MS` | `30000` | Durasi window rate limit `.ai` (ms) |
| `ALLOW_GROUPS` | `true` | `false` = abaikan semua grup |
| `ALLOWED_CHATS` | — | Daftar JID (pisahkan koma); kosong = semua chat |
| `GROQ_API_KEY` | — | API key Groq (wajib untuk `.ai`) |
| `GROQ_MODEL` | `openai/gpt-oss-20b` | Model Groq (cek [daftar model](https://console.groq.com/docs/models); bot memperingatkan di log saat start jika model tidak tersedia) |
| `AI_TIMEOUT_MS` | `20000` | Batas waktu satu panggilan Groq (ms) |
| `TIKTOK_API_URL` | `https://tikwm.com/api/` | URL API TikWM untuk fitur unduh TikTok |
| `TIKTOK_RATE_LIMIT_MAX` | `2` | Maks `.tiktok` per pengirim per window |
| `TIKTOK_RATE_LIMIT_WINDOW_MS` | `20000` | Durasi window rate limit TikTok (ms) |
| `TIKTOK_MAX_VIDEO_MB` | `16` | Batas ukuran video yang dikirim (MB) |
| `TIKTOK_MAX_AUDIO_MB` | `10` | Batas ukuran audio yang dikirim (MB) |

Rate limit dihitung **per pengirim** (di grup: per anggota, bukan per grup).

---

## Struktur Proyek

```
orangkita/
├── index.js            # Entry point — koneksi WhatsApp & reconnect
├── lib/
│   ├── handler.js      # Parsing perintah, rate limit, balasan
│   ├── ai.js           # Klien Groq: retry, timeout, circuit breaker
│   ├── persona.js      # Persona Ambatron & pemformat jawaban
│   ├── sticker.js      # Pemrosesan gambar & teks (sharp + @napi-rs/canvas)
│   ├── tiktok.js       # Unduh TikTok tanpa watermark (tikwm)
│   └── util.js         # UserError, rate limiter, semaphore, parseCommand
├── test/tiktok.test.js # Tes parser & fallback API TikTok
├── .env.example        # Template konfigurasi
├── package.json
└── auth_info/          # Sesi WhatsApp (di-generate saat login, tidak di-commit)
```

---

## Pengujian

```bash
npm test
```

Tes berjalan tanpa koneksi WhatsApp maupun API key asli (Groq di-mock).

---

## Dependensi Utama

| Paket | Kegunaan |
|---|---|
| `@whiskeysockets/baileys` | WhatsApp Web API |
| `sharp` | Pemrosesan gambar (resize, efek, WebP) |
| `@napi-rs/canvas` | Render teks ke gambar (stiker brat) |
| `node-webpmux` | Inject metadata EXIF ke stiker |
| `dotenv` | Konfigurasi via file `.env` |

---

## Logout / Reset Sesi

Hapus folder `auth_info/` lalu jalankan ulang bot untuk scan QR baru:

```bash
rm -rf auth_info/
npm start
```

> Baileys adalah library tidak resmi; selalu ada risiko nomor dibatasi WhatsApp, terutama jika dipakai untuk spam. Gunakan nomor yang siap dikorbankan.
