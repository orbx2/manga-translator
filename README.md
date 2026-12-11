# Manga Panel Translator (BYOK + OCR lokal)

Extension Chrome MV3 mirip Torii, tapi tanpa server: gambar di-OCR **lokal** di browser
(Tesseract `jpn`, `jpn_vert`, `eng`, `chi_sim`, `kor`), lalu hanya teksnya yang dikirim ke
API OpenAI-compatible pilihanmu untuk diterjemahkan (default: Jepang -> English).

Jalan di situs reader manga/komik mana pun. Gambar diambil dari halaman memakai
referrer halaman, jadi CDN yang menolak fetch tanpa Referer tetap jalan.

## Fitur

- Tombol `翻` muncul saat hover gambar -> terjemahkan 1 gambar.
- Tombol `Gambar` / `Halaman` di panel pojok kanan bawah -> terjemahkan yang terlihat / semua gambar.
- Overlay putih-teks-hitam menimpa balon asli. Klik overlay: sembunyikan. Klik kanan: hapus.
- Unduh gambar hasil terjemahan (teks dibakar ke JPEG): tombol `↓` di tiap gambar, tombol **Unduh**
  di panel halaman, atau **Unduh otomatis** di Settings.
- Gaya overlay: kotak hanya sebesar terjemahan (default) atau menutup seluruh area teks asli
  ("Tutup seluruh balon" di Settings).
- Popup: byok (Base URL, Model, API key), preset, whitelist bahasa sumber, bahasa sumber, bahasa target.
- Mode vision: model melihat gambar halaman dan menerjemahkan isi balon, bukan cuma teks OCR.
  Otomatis nonaktif bila endpoint menolak gambar.
- Mode auto-translate saat scroll (per situs atau semua situs).
- Context menu "Translate this image" dan shortcut `Alt+Shift+Z`.
- Semua data lokal. API key hanya dipakai untuk request terjemahan.

## Instalasi

1. Buka `chrome://extensions`.
2. Aktifkan **Developer mode**.
3. Klik **Load unpacked**, pilih folder `manga-translator`.
4. Klik ikon extension, isi API key (dan Base URL + Model bila bukan default).
5. Klik **Tes koneksi**.

Default Base URL/Model mengarah ke `https://api.openai.com/v1` dengan model `gpt-4o-mini`
(API key kosong — isi sendiri lewat popup). Ganti ke provider OpenAI-compatible lain
(OpenRouter, LM Studio, Ollama, dsb) lewat popup.

Catatan: endpoint yang dipakai harus OpenAI-compatible (`POST /chat/completions`).
Extension membaca `GET /models` untuk tahu apakah model mendukung `reasoning_effort` atau bisa
menonaktifkan reasoning; parameter itu hanya dikirim bila model mengiklankannya. Model yang
mengabaikannya akan memakai reasoning penuh dan jauh lebih lambat.
Field `venice_parameters.disable_thinking` hanya dikirim ke endpoint ber-domain `venice`.
Tombol **Daftar** di popup mengambil `GET /models` dan mengisi saran model dari endpoint yang dipakai.

## Pemakaian

1. Buka halaman gallery/reader.
2. Popup -> aktifkan **Aktifkan di halaman ini**.
3. Klik **Terjemahkan halaman**, atau hover gambar dan klik tombol `翻`.

## Struktur

| File | Isi |
| --- | --- |
| `manifest.json` | MV3, permission `offscreen` + `downloads`, content script di semua situs |
| `background.js` | orkestrasi, panggilan API terjemahan, komposisi gambar unduhan, settings |
| `offscreen.js` / `offscreen.html` | OCR Tesseract di offscreen document (canvas + worker) |
| `content.js` / `content.css` | deteksi gambar, badge hover, overlay hasil terjemahan |
| `popup.html` / `popup.js` | UI utama (byok, whitelist, settings) |
| `options.html` / `options.js` | form settings lengkap |
| `vendor/` | `tesseract.js` 5.1.1 + worker + wasm core |
| `lang/` | traineddata Tesseract (gzip) |
| `dev/` | loop regresi geometri overlay (tidak ikut di-load extension) |

## Alur kerja

Dua jalur. Vision (default) tidak memakai OCR sama sekali.

**Jalur vision**
1. Gambar di-ambil lewat `fetch` di service worker (bebas CORS).
2. Gambar diperkecil ke maksimal 2000 px dan 4 MP, dikirim ke model bersama instruksi deteksi.
   Bila jawaban terpotong karena batas token, satu percobaan ulang memakai budget dua kali lipat.
3. Model mengembalikan JSON `{text, box}` per balon: teks dibaca dari gambar, diterjemahkan,
   dan kotak diusulkan model sendiri.
4. Kotak di-clamp ke gambar, didegenerasi-filter, di-dedupe (IoU > 0.7), lalu diberi padding
   30% agar menutupi teks asli.
5. Overlay tetap dirender di halaman seperti biasa.

**Jalur teks (fallback, bila model menolak gambar atau tidak menemukan teks)**
1. Offscreen upscale ke `maxSide` (default 3200 px), bikin 2 varian: grayscale-contrast dan biner.
2. Beberapa pass dijalankan sesuai whitelist:
   - `jpn` + `eng` psm 6 (horizontal, gambar grayscale)
   - `jpn` + `eng` psm 11 (sparse text, gambar biner)
   - `jpn_vert` psm 12 (teks vertikal, gambar biner)
3. Baris hasil difilter (confidence + rasio kana), di-dedupe, kolom yang berdekatan digabung.
4. Blok teks dikirim ke LLM sebagai JSON array untuk diterjemahkan.

## Keterbatasan

- Belum ada inpainting (teks asli tidak dihapus, hanya ditimpa kotak semi-transparan).
- Kotak pada jalur vision berasal dari model, bukan detektor khusus. Model bisa salah menaruh
  kotak, dan halaman padat teks bisa terpotong (`max_tokens`).
- Jalur teks bergantung pada OCR Tesseract: teks vertikal dan SFX paling sering salah, dan
  kotaknya bisa jadi satu strip lebar melintasi halaman.
- Model tanpa dukungan gambar (400/415) otomatis jatuh ke jalur teks; endpoint itu tidak dicoba
  lagi sampai service worker restart.
- Waktu per gambar pada jalur vision bergantung pada model/provider (umumnya beberapa detik). Model yang tidak mendukung
  `reasoning_effort` bisa 10-20 detik karena tetap berpikir penuh. Jalur teks ~4-8 detik
  OCR lokal + ~1-2 detik API.

## Penyetelan cepat

- `minConfidence` (Settings, default 42): hanya untuk jalur teks. Naikkan untuk mengurangi noise OCR, turunkan untuk menangkap lebih banyak.
- `fontSize` (default 14): ukuran maksimum teks overlay.
- `cover`: `true` = kotak putih menutupi seluruh area teks asli; `false` = kotak hanya sebesar
  terjemahan. Bisa diubah di Settings popup atau options.
- `sourceLang`: `auto` (deteksi), `ja`, `zh`, `ko`, `en`. Bila bukan auto, whitelist sumber
  diabaikan dan OCR dibatasi ke bahasa itu. Untuk Chinese ke English: sumber `zh`, target `English`.
- `sources`: hanya untuk jalur teks. Aktifkan lebih sedikit bahasa = lebih cepat.
