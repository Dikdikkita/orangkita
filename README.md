# OrangKita StikerBot

Bot WhatsApp stiker berbasis Node.js menggunakan [Baileys](https://github.com/WhiskeySockets/Baileys). Seluruh pemrosesan gambar dan teks dilakukan langsung di Node.js tanpa ketergantungan eksternal tambahan.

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

> **Cara pakai `.stiker`:** Kirim gambar dengan caption `.stiker`, atau balas pesan yang berisi gambar dengan `.stiker`.

---

## Prasyarat

- [Node.js](https://nodejs.org/) v18 atau lebih baru
- `npm`

---

## Instalasi

```bash
# 1. Clone repositori
git clone <url-repo> orangkita
cd orangkita

# 2. Instal dependensi
npm install

# 3. Salin konfigurasi
cp .env.example .env
# Edit .env jika perlu mengubah nama stiker pack, author, dsb.
```

---

## Menjalankan Bot

```bash
node index.js
```

Saat pertama kali dijalankan, QR code akan muncul di terminal. Pindai menggunakan **WhatsApp › Perangkat Tertaut** di ponsel kamu.

Sesi akan disimpan di folder `auth_info/` sehingga kamu tidak perlu scan ulang setiap kali bot dijalankan.

---

## Konfigurasi (`.env`)

| Variabel | Default | Keterangan |
|---|---|---|
| `AUTH_DIR` | `./auth_info` | Folder penyimpanan sesi WhatsApp |
| `STICKER_PACK` | `OrangKita` | Nama pack stiker |
| `STICKER_AUTHOR` | `@dika.kita.bot` | Nama author stiker |
| `RATE_LIMIT_MAX` | `3` | Maks permintaan per pengguna per window |
| `RATE_LIMIT_WINDOW_MS` | `5000` | Durasi window rate limit (ms) |

---

## Struktur Proyek

```
orangkita/
├── index.js          # Entry point — koneksi WhatsApp & handler pesan
├── lib/
│   └── sticker.js    # Pemrosesan gambar & teks (sharp + @napi-rs/canvas)
├── .env.example      # Template konfigurasi
├── package.json
└── auth_info/        # Sesi WhatsApp (di-generate saat login, tidak di-commit)
```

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
node index.js
```
