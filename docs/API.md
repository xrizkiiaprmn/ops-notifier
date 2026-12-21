# Dokumentasi API ops-notifier — Panduan Integrasi OPS Next.js

> **Untuk:** tim/proyek **OPS Next.js** yang mengirim notifikasi tiket ke teknisi.
> **Mode layanan:** **Telegram-only** (`TELEGRAM_ONLY=true`) — WhatsApp dinonaktifkan, Telegram adalah satu-satunya channel pengiriman.
> **Versi service:** ops-notifier 1.0.0 · **Versi dokumen:** 1.1 (dukungan topic/thread Telegram via `threadId`)
> **Base URL default:** `http://127.0.0.1:3001` (hanya loopback VPS; tidak terbuka ke internet)

Dokumen ini berdiri sendiri dan menjelaskan seluruh kontrak HTTP yang dibutuhkan OPS. Dokumentasi operasional ops-notifier (mode WhatsApp, pairing QR, deploy PM2/Docker, keputusan desain) ada di `README.md` repo ops-notifier.

---

## Daftar isi

1. [Ringkasan cepat (TL;DR)](#1-ringkasan-cepat-tldr)
2. [Alur satu request `POST /send`](#2-alur-satu-request-post-send)
3. [Aturan umum: auth, format, rate limit, error lintas-endpoint](#3-aturan-umum)
4. [`POST /send` — kirim notifikasi](#4-post-send--kirim-notifikasi)
5. [Idempotency: aturan dan pola pemakaian](#5-idempotency)
6. [`GET /status`](#6-get-status)
7. [`GET /health`](#7-get-health)
8. [Endpoint yang tidak berlaku di mode Telegram-only](#8-endpoint-yang-tidak-berlaku-di-mode-telegram-only)
9. [Panduan integrasi Next.js](#9-panduan-integrasi-nextjs)
10. [Operasional & pemantauan dari sisi OPS](#10-operasional--pemantauan-dari-sisi-ops)
11. [Kontrak & kompatibilitas](#11-kontrak--kompatibilitas)
12. [FAQ / troubleshooting](#12-faq--troubleshooting)
- [Lampiran A — Tipe TypeScript](#lampiran-a--tipe-typescript)
- [Lampiran B — Klien siap tempel](#lampiran-b--klien-siap-tempel)
- [Lampiran C — Curl cheat sheet](#lampiran-c--curl-cheat-sheet)

---

## 1. Ringkasan cepat (TL;DR)

| Endpoint       | Auth       | Berguna di Telegram-only? | Fungsi                                                         |
| -------------- | ---------- | ------------------------- | -------------------------------------------------------------- |
| `POST /send`   | Bearer     | **Ya (utama)**            | Kirim satu notifikasi ke chat/grup Telegram (opsional ke topic tertentu via `threadId`), sinkron |
| `GET /status`  | Bearer     | Ya                        | Cek mode layanan (`telegram_only`) & `lastSentAt`              |
| `GET /health`  | **Tidak**  | Ya                        | Cek proses hidup (uptime probe / Docker healthcheck)           |
| `GET /qr`      | Bearer     | Tidak                     | Selalu `409 qr_not_available` di mode ini                      |
| `GET /groups`  | Bearer     | Tidak                     | Selalu `503 whatsapp_disabled` di mode ini                     |

**Integrasi minimum di OPS:**

1. Set env di Next.js (server-side saja — jangan pernah pakai prefix `NEXT_PUBLIC_`):
   ```dotenv
   OPS_NOTIFIER_URL=http://127.0.0.1:3001
   OPS_NOTIFIER_API_TOKEN=<sama persis dengan API_TOKEN di ops-notifier>
   OPS_NOTIFIER_SEND_TIMEOUT_MS=15000   # samakan dengan SEND_TIMEOUT_MS di ops-notifier
   ```
2. `POST /send` dengan body `{ "ticketId": "...", "message": "..." }`, header `Authorization: Bearer <token>`, dan timeout fetch = `SEND_TIMEOUT_MS + 6000 ms`.
3. Sukses → HTTP `200` dengan `status: "sent"`, `channel: "telegram"`, `messageId`, `sentAt` (dan `duplicate: true` bila replay).
4. Gagal → HTTP `502`/`504` dengan `status: "failed"`, `error`, `fallback: "telegram_failed"`. Jangan pernah menganggap `failed` sebagai sukses; keputusan retry/tampilan ada di OPS.
5. Kirim ulang selalu memakai **`ticketId` dan teks `message` yang sama persis** agar aman terhadap duplikat (idempotency 24 jam).
6. **Update perkembangan tiket** (fitur edit pesan tidak tersedia): panggil `POST /send` lagi dengan **`ticketId` yang sama** dan teks yang berbeda + penanda revisi deterministik → terkirim sebagai **pesan baru**; pesan lama tetap ada. Detail: [§5.4](#54-pola-update-perkembangan-tiket-tanpa-fitur-edit-pesan).
7. **Topic/thread Telegram (opsional):** tambahkan `"threadId": 12345` (integer positif atau string digit `"12345"`) untuk mengirim ke topic tertentu di supergroup yang Topics-nya aktif. Tanpa `threadId`, perilaku persis seperti sebelumnya (masuk ke chat utama). Detail: [§4.8](#48-mengirim-ke-topicthread-telegram-threadid).

---

## 2. Alur satu request `POST /send`

```
OPS Next.js ──POST /send {ticketId, message, threadId?}──▶ ops-notifier (Express, 127.0.0.1:3001)
                                                  │
                                    1. Cek Authorization: Bearer   ── salah ─▶ 401 unauthorized
                                    2. Rate limit per IP           ── lewat ─▶ 429 rate_limited
                                    3. Parse JSON (maks 100kb)     ── rusak ─▶ 400 invalid_json / 413
                                    4. Validasi zod body           ── salah ─▶ 400 invalid_request
                                       (threadId: integer positif / string digit; kosong = tanpa topic)
                                    5. Idempotency: ticketId [+ threadId] + SHA-256(message) sudah sukses ≤ 24 jam?
                                         │ ya  ─▶ 200 {status:"sent", channel:"telegram", ..., duplicate:true}
                                         │        (Telegram TIDAK dipanggil)
                                         ▼ tidak
                                    6. Antrean FIFO (mutex) — menunggu giliran dihitung ke SEND_TIMEOUT_MS
                                    7. Jeda MIN_GAP_MS sejak percobaan kirim sebelumnya (default 1500 ms)
                                    8. Telegram Bot API sendMessage → TELEGRAM_CHAT_ID
                                       (+ message_thread_id: threadId HANYA jika threadId diberikan)
                                         │ sukses ─▶ simpan cache idempotency, update lastSentAt
                                         │            ─▶ 200 {status:"sent", channel:"telegram", messageId, sentAt}
                                         │ gagal sementara (5xx / 429 / timeout / jaringan)
                                         │    ─▶ retry jeda acak 1–2 dtk, maks. MAX_RETRIES (default 2)
                                         │         selama sisa waktu cukup
                                         └ tetap gagal / waktu habis
                                              ─▶ 502 send_error  ATAU  504 send_timeout
                                                 {status:"failed", error, fallback:"telegram_failed"}
```

**Satu panggilan `POST /send` = satu notifikasi.** Semua antrean, jeda, retry, dan timeout sudah ditangani ops-notifier; OPS tidak perlu (dan sebaiknya tidak) membuat retry loop paralel sendiri.

---

## 3. Aturan umum

### 3.1 Base URL

| Topologi                                        | URL yang dipakai OPS                  |
| ----------------------------------------------- | ------------------------------------- |
| Next.js dan ops-notifier di VPS yang sama        | `http://127.0.0.1:3001` (default)     |
| Next.js container Docker satu network           | `http://ops-notifier:3001`             |
| Mesin berbeda                                   | Lewat SSH tunnel / VPN / reverse proxy internal — **jangan** ekspos ke internet |

### 3.2 Header

| Header          | Nilai                                                       |
| --------------- | ----------------------------------------------------------- |
| `Authorization` | `Bearer <API_TOKEN>` — **wajib** untuk semua endpoint kecuali `GET /health` |
| `Content-Type`  | `application/json` — wajib untuk request ber-body (`POST /send`) |
| `Accept`        | `application/json` (opsional; response selalu JSON)          |

Token dibandingkan secara timing-safe di server. Token salah, kosong, atau format header bukan `Bearer <token>` → `401`. Tidak ada endpoint yang menerima token lewat query string.

### 3.3 Format body & batas ukuran

- Body request harus JSON valid; body > **100 kb** → `413 payload_too_large`; JSON rusak → `400 invalid_json`.
- Request tanpa `Content-Type: application/json` (atau tanpa body) dianggap tidak punya body → `400 invalid_request` dengan issue `path: "(body)"`, `message: "Invalid input: expected object, received undefined"`.
- Field asing di body **diabaikan** (tidak error) agar kompatibel dengan penambahan field di masa depan.
- Semua response `Content-Type: application/json; charset=utf-8`.

### 3.4 Error lintas-endpoint (sebelum masuk handler)

| HTTP  | Body                                  | Penyebab                                                                 | Tindakan OPS                                              |
| ----- | ------------------------------------- | ------------------------------------------------------------------------ | --------------------------------------------------------- |
| `401` | `{ "error": "unauthorized" }`         | Header/Token salah atau tidak dikirim                                    | Perbaiki `OPS_NOTIFIER_API_TOKEN`; jangan retry berulang   |
| `400` | `{ "error": "invalid_json" }`         | Body bukan JSON valid                                                    | Bug pemanggil; perbaiki payload                           |
| `413` | `{ "error": "payload_too_large" }`    | Body > 100 kb                                                            | Ringkas pesan                                             |
| `429` | `{ "error": "rate_limited" }`         | Melebihi kuota request per IP                                            | Backoff, retry setelah jendela berakhir                   |
| `404` | `{ "error": "not_found" }`            | Path salah (setelah auth lolos)                                          | Perbaiki URL                                              |
| `500` | `{ "error": "internal_error" }`       | Error tak terduga di ops-notifier                                         | Catat, coba lagi nanti; cek log ops-notifier               |

### 3.5 Rate limit

- Default: **60 request per 60 detik per alamat IP**, berlaku untuk semua endpoint ber-auth (`/send`, `/status`, `/qr`, `/groups`). `GET /health` tidak kena rate limit.
- Response endpoint ber-auth menyertakan header standar draft-8, mis.:
  `RateLimit-Policy: "60-in-1min"; q=60; w=60; pk=:...:` (kebijakan) dan `RateLimit: "60-in-1min"; r=57; t=60` (sisa kuota `r`, reset dalam `t` detik).
- Melebihi kuota → `429 { "error": "rate_limited" }`.
- Next.js dan ops-notifier di VPS yang sama berbagi IP (`127.0.0.1`), jadi seluruh trafik OPS memakai satu kuota. Untuk volume ±10 tiket/hari + polling `/status` tiap 30–60 detik (1–2 request/menit), kuota default sangat longgar.
- Angka rate limit dapat diubah pengelola ops-notifier lewat env `RATE_LIMIT_WINDOW_MS` dan `RATE_LIMIT_MAX`; jangan mengandalkan angka pasti selain default di atas — tangani `429` dengan backoff.

---

## 4. `POST /send` — kirim notifikasi

`POST {OPS_NOTIFIER_URL}/send`

### 4.1 Request body

| Field      | Tipe             | Wajib | Aturan                                                                                       |
| ---------- | ---------------- | ----- | -------------------------------------------------------------------------------------------- |
| `message`  | string           | **ya** | 1–65.536 karakter; tidak boleh kosong/hanya spasi. **Tidak di-trim** (spasi & newline dipertahankan apa adanya). |
| `ticketId` | string           | tidak | Setelah trim: 1–128 karakter; tidak boleh mengandung karakter kontrol (termasuk NUL). Kosong/`""` dianggap tidak dikirim. Dipakai untuk idempotency 24 jam. |
| `threadId` | integer \| string digit | tidak | **Opsional — topic/thread Telegram.** Integer positif (mis. `12345`) atau string digit positif (mis. `"12345"`), dinormalisasi menjadi integer. Kosong/`null`/`""` = tidak dikirim `message_thread_id` (perilaku lama). Nilai tidak valid → `400`. Lihat [§4.8](#48-mengirim-ke-topicthread-telegram-threadid). |
| `button`   | object `{text,url}` | tidak | **Opsional — tombol inline URL Telegram.** `text` 1–64 karakter (tidak kosong), `url` URL `http(s)` valid maksimal 2048 karakter. Dikirim sebagai `reply_markup.inline_keyboard` satu tombol. Hanya berlaku di mode Telegram-only; field ini juga ikut menentukan key idempotency. |
| `to`       | string           | tidak | **Diabaikan di mode Telegram-only.** Jika tetap dikirim, harus berformat JID grup valid (`^[0-9]+(-[0-9]+)?@g\.us$`) atau request ditolak `400`. Sebaiknya jangan dikirim. |

Catatan penting:

- **`message` adalah teks final yang tampil di Telegram.** ops-notifier mengirimkannya apa adanya sebagai `text` ke Bot API (tanpa `parse_mode`), dengan `disable_web_page_preview: true`. Artinya: **format Markdown/HTML Telegram tidak dirender** dan sintaks WhatsApp seperti `*tebal*` akan muncul literal sebagai bintang. Gunakan teks polos + emoji + newline.
- Jika `message` > 4.096 karakter, ops-notifier memotongnya menjadi 4.095 karakter pertama + `…` (batas Telegram). Idempotency tetap memakai teks asli sebelum dipotong. Usahakan pesan tiket < 4.096 karakter agar tidak terpotong.
- `message` boleh berisi newline (`\n`) dan emoji.
- `threadId` hanya memengaruhi pengiriman Telegram (dan key idempotency). Field ini **tidak** mengubah `message`, tidak mengubah bentuk response, dan tidak wajib diisi — klien lama yang tidak mengirimnya tetap berjalan sama persis.
- `button` menghasilkan tombol inline di bawah pesan: `{ "text": "Lihat Tiket", "url": "https://ops.example.com/dashboard/tickets/..." }`. Tanpa `button`, payload Telegram sama persis seperti sebelumnya. Error 400 memakai `path: "button.text"` atau `"button.url"`.

Contoh body minimal (tanpa topic — perilaku lama):

```json
{
  "ticketId": "T-1042",
  "message": "🎫 Tiket baru #1042\nJudul: Printer lantai 2 macet\nPrioritas: HIGH\nPelapor: Budi (Gudang)\nLihat: https://tickets.example.com/t/1042"
}
```

Contoh body dengan topic Telegram:

```json
{
  "ticketId": "T-1042",
  "message": "🎫 TIKET BARU\nJudul: Printer lantai 2 macet\nPrioritas: HIGH",
  "threadId": 12345
}
```

Response sukses untuk kedua contoh di atas **identik bentuknya** ([§4.2](#42-response-sukses--http-200)); tidak ada field tambahan yang wajib dibaca.

Contoh request lengkap:

```bash
curl -s -X POST "http://127.0.0.1:3001/send" \
  -H "Authorization: Bearer $API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"ticketId":"T-1042","message":"🎫 Tiket baru #1042\nJudul: Printer lantai 2 macet\nPrioritas: HIGH"}'
```

### 4.2 Response sukses — HTTP `200`

```json
{
  "status": "sent",
  "channel": "telegram",
  "messageId": "4242",
  "sentAt": "2026-12-21T04:15:02.418Z"
}
```

| Field       | Tipe    | Selalu ada | Keterangan                                                                                 |
| ----------- | ------- | ---------- | ------------------------------------------------------------------------------------------ |
| `status`    | string  | ya         | Selalu `"sent"` untuk HTTP 200                                                             |
| `channel`   | string  | ya         | Selalu `"telegram"` di mode Telegram-only                                                  |
| `messageId` | string  | ya         | `message_id` dari Telegram untuk pesan tersebut (string angka, mis. `"4242"`)              |
| `sentAt`    | string  | ya         | Waktu server ops-notifier saat Telegram menerima pesan (ISO-8601 UTC, mis. `2026-12-21T04:15:02.418Z`) |
| `duplicate` | boolean | tidak      | **Hanya ada dan bernilai `true`** bila response berasal dari cache idempotency (pesan tidak dikirim ulang) |

**Response duplikat — HTTP `200`** (tidak ada pengiriman baru ke Telegram; `messageId` & `sentAt` milik pengiriman pertama):

```json
{
  "status": "sent",
  "channel": "telegram",
  "messageId": "4242",
  "sentAt": "2026-12-21T04:15:02.418Z",
  "duplicate": true
}
```

### 4.3 Response gagal — HTTP `502` / `504`

```json
{ "status": "failed", "error": "send_error", "fallback": "telegram_failed" }
```

```json
{ "status": "failed", "error": "send_timeout", "fallback": "telegram_failed" }
```

| Field      | Tipe   | Keterangan                                                                                  |
| ---------- | ------ | ------------------------------------------------------------------------------------------- |
| `status`   | string | Selalu `"failed"`                                                                           |
| `error`    | string | `"send_error"` (HTTP `502`) atau `"send_timeout"` (HTTP `504`)                              |
| `fallback` | string | Selalu `"telegram_failed"` di mode Telegram-only (Telegram adalah satu-satunya channel dan ia tidak berhasil) |

| HTTP  | `error`        | Kapan terjadi                                                                                                                                                   |
| ----- | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `502` | `send_error`   | Telegram menolak secara permanen (`4xx` selain `429`: token bot salah, `chat_id` salah, bot diblokir/dikeluarkan dari grup, `threadId` tidak valid / topic tidak ditemukan / topic ditutup, dll.) **atau** retry internal habis karena gangguan sementara (`5xx`/`429`/jaringan). |
| `504` | `send_timeout` | Anggaran waktu `SEND_TIMEOUT_MS` habis: menunggu antrean, menunggu jeda `MIN_GAP_MS`, request ke Telegram kena timeout, atau sisa waktu tidak cukup untuk retry berikutnya. |

Catatan:

- `503 whatsapp_disconnected` **tidak pernah** dikembalikan `POST /send` di mode Telegram-only (itu khusus mode WhatsApp).
- `error` dan `fallback` adalah enum stabil; jangan mencocokkan teks pesan log.
- Pada `504 send_timeout`, hasil di sisi Telegram **ambigu**: percobaan yang timeout bisa saja sudah diterima Telegram sesaat sebelum batas waktu. Lihat [§4.6](#46-waktu-respons--timeout-klien) dan [§5](#5-idempotency).

### 4.4 Response input salah — HTTP `400`

Contoh untuk body `{"ticketId":"T-1042","message":""}`:

```json
{
  "error": "invalid_request",
  "issues": [
    { "path": "message", "message": "message is required" },
    { "path": "message", "message": "message must not be blank" }
  ]
}
```

Contoh untuk body `{"ticketId":"T-1042"}` (tanpa `message`):

```json
{
  "error": "invalid_request",
  "issues": [
    { "path": "message", "message": "Invalid input: expected string, received undefined" }
  ]
}
```

Contoh untuk `threadId` tidak valid (mis. `{"message":"tes","threadId":0}`, `"abc"`, `-1`, `1.5`, `{}`):

```json
{
  "error": "invalid_request",
  "issues": [{ "path": "threadId", "message": "threadId must be a positive integer" }]
}
```

`issues` berisi daftar `{ path, message }` (bisa lebih dari satu; mis. `message` kosong **dan** `threadId` invalid akan menghasilkan dua issue). Penyebab umum: `message` tidak ada / kosong / hanya spasi / bukan string / > 65.536 karakter; `ticketId` > 128 karakter, bukan string, atau mengandung karakter kontrol; `threadId` bukan bilangan bulat positif (lihat [§4.8](#48-mengirim-ke-topicthread-telegram-threadid)); `to` bukan format JID grup valid; body tidak dikirim sebagai JSON (`path: "(body)"`). Input salah **tidak pernah** dikirim ke Telegram dan **tidak** di-cache.

### 4.5 Tabel keputusan untuk OPS Next.js

| Hasil yang diterima OPS                                                          | Arti                                                                                       | Tindakan yang disarankan                                                                                              |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| `200`, `duplicate` tidak ada / bukan `true`                                       | Pesan **terkirim** ke Telegram                                                             | Tandai notifikasi tiket terkirim; simpan `messageId` & `sentAt`; tampilkan "Terkirim"                                |
| `200`, `duplicate: true`                                                          | Notifikasi yang sama **sudah pernah sukses** ≤ 24 jam lalu; tidak dikirim ulang           | Perlakukan sebagai sukses; tampilkan "Sudah dikirim sebelumnya" (pakai `sentAt` pertama)                              |
| `502 send_error`                                                                  | **Tidak terkirim.** Telegram menolak permanen atau retry internal habis                    | Tandai gagal; tampilkan tombol "Kirim ulang"; catat `ticketId` + `error`. Jika sering terjadi, cek konfigurasi bot/chat di ops-notifier |
| `504 send_timeout`                                                                | **Tidak ada konfirmasi** dalam `SEND_TIMEOUT_MS`; bisa jadi sudah/belum terkirim           | Tandai "belum terkonfirmasi"; boleh kirim ulang memakai `ticketId` + pesan **sama** setelah jeda singkat              |
| `429 rate_limited`                                                                | Kuota request per IP habis sementara                                                       | Backoff (mis. tunggu 30–60 detik), lalu ulangi request yang sama                                                      |
| `401 unauthorized`                                                                | Token OPS salah / berbeda dengan `API_TOKEN` ops-notifier                                   | Jangan retry otomatis; perbaiki env; beri alert ke ops                                                                |
| `400 invalid_request` / `400 invalid_json` / `413 payload_too_large`              | Bug di payload OPS (mis. `message` kosong, `threadId` bukan bilangan bulat positif, pesan terlalu besar) | Jangan retry otomatis; perbaiki kode/payload; catat error. Di klien contoh menjadi `error: "invalid_request"` + `issues[]` |
| `invalid_request` (dari klien contoh)                                             | Sama dengan `400 invalid_request` di atas; `issues` berisi `{ path, message }`             | Tampilkan/log `issues` (mis. `threadId must be a positive integer`); jangan retry tanpa memperbaiki payload             |
| `500 internal_error`                                                              | Error tak terduga di ops-notifier                                                           | Catat; retry terbatas dengan `ticketId` + pesan sama; cek log ops-notifier                                             |
| `fetch` reject: `TimeoutError`/`AbortError` (timeout klien)                       | ops-notifier belum menjawab dalam batas timeout klien; **mungkin masih memproses**           | Tunggu sebentar lalu ulangi dengan `ticketId` + pesan sama (bila pengiriman pertama ternyata sukses, jawabannya `duplicate: true`) |
| `fetch` reject: `network_error` (koneksi ditolak/putus)                           | ops-notifier tidak bisa dihubungi / koneksi terputus                                        | Tandai gagal sementara; cek `/health`; retry dengan `ticketId` + pesan sama setelah jeda                              |
| `config_error` (dari klien contoh: env OPS belum diisi)                           | `OPS_NOTIFIER_API_TOKEN` kosong                                                             | Perbaiki env Next.js                                                                                                  |
| `invalid_response` (dari klien contoh)                                            | Response bukan JSON kontrak ops-notifier (mis. halaman error proxy)                         | Anggap gagal; cek log & topologi jaringan                                                                             |

### 4.6 Waktu respons & timeout klien

- Respons normal: sekitar **0,2–1,5 detik** (latensi Telegram + antrean + sisa `MIN_GAP_MS`).
- Batas atas: **`SEND_TIMEOUT_MS`** (default `15000 ms`) dihitung sejak request masuk, ditambah overhead kecil. Semua tahap (antrean, jeda, panggilan Telegram, retry) dibatasi anggaran ini.
- **Gunakan timeout fetch eksplisit** di Next.js: `SEND_TIMEOUT_MS + 6000 ms` (default `21.000 ms`), dan `cache: "no-store"`. Angka `+6000` juga tetap cocok bila ops-notifier suatu saat dikembalikan ke mode WhatsApp (yang butuh waktu tambahan fallback Telegram hingga 5 detik).
- Jangan menunggu tanpa batas: bila OPS memutus koneksi lebih awal daripada ops-notifier, ops-notifier bisa tetap menyelesaikan pengiriman (dan mencatat idempotency) sementara OPS menganggapnya gagal. Dengan timeout `SEND_TIMEOUT_MS + 6000`, hal ini tidak terjadi.
- Di Route Handler / Server Action Next.js: **`await` hasilnya** sebelum merespons user; jangan fire-and-forget.

### 4.7 Retry internal yang dilakukan ops-notifier

OPS cukup memanggil `POST /send` **satu kali**; ops-notifier sudah menangani retry di dalamnya:

| Aspek                | Perilaku (default)                                                                                   |
| -------------------- | ---------------------------------------------------------------------------------------------------- |
| Yang di-retry        | Error jaringan, timeout request, HTTP `429`, HTTP `5xx` dari Telegram Bot API                         |
| Yang tidak di-retry  | HTTP `4xx` lain dari Telegram (token salah, chat tidak ditemukan, bot diblokir) — langsung `502 send_error` |
| Jumlah percobaan     | 1 percobaan awal + maksimal `MAX_RETRIES` (default `2`) = maksimal **3** percobaan                    |
| Jeda antar retry     | Acak **1–2 detik**, dan minimal sisa `MIN_GAP_MS` (default `1500 ms`) sejak percobaan sebelumnya      |
| Timeout per percobaan| `min(sisa waktu request, 5 detik)` — Bot API request tidak pernah menggantung lebih dari 5 detik      |
| Batas total          | `SEND_TIMEOUT_MS`; jika retry berikutnya tidak akan selesai sebelum batas waktu → berhenti dan `504` |

Karena itu: **jangan** membungkus `POST /send` dengan retry otomatis yang agresif di OPS. Cukup tangani hasil akhirnya sesuai tabel [§4.5](#45-tabel-keputusan-untuk-ops-nextjs), dan gunakan `ticketId` + pesan yang sama untuk setiap pengiriman ulang.

### 4.8 Mengirim ke topic/thread Telegram (`threadId`)

Supergroup Telegram dengan fitur **Topics** (forum) memiliki beberapa topic (mis. "Tiket Baru", "Aktivitas Teknisi", "Audit & Hapus"). Setiap topic punya ID numerik yang di Bot API disebut `message_thread_id`. Tambahkan field opsional `threadId` di body `POST /send` untuk mengirim pesan ke topic tersebut. Tanpa `threadId`, pesan masuk ke chat utama persis seperti perilaku lama.

**Prasyarat di sisi Telegram:**

- `TELEGRAM_CHAT_ID` harus **supergroup** yang fitur **Topics**-nya aktif. Grup biasa / supergroup non-forum tidak punya topic.
- Bot harus sudah menjadi **anggota** supergroup tersebut dan boleh mengirim pesan di topic tujuan (disarankan admin dengan izin mengirim pesan; topic tidak dikunci/ditutup).
- Jika syarat tidak terpenuhi, Telegram menolak dengan `4xx` (mis. `Bad Request: message thread not found`, `Bad Request: TOPIC_CLOSED`, `Bad Request: chat is not a forum`) → ops-notifier membalas `502 { "status": "failed", "error": "send_error", "fallback": "telegram_failed" }` tanpa retry.

**Cara mendapatkan ID topic (`threadId`):**

1. **Dari link pesan di topic** (paling mudah): buka topic di Telegram Desktop/Web → klik kanan salah satu pesan di topic → **Copy Link / Copy Message Link**.
   - Supergroup privat: `https://t.me/c/<chat_id>/<thread_id>/<message_id>` → angka di tengah adalah `threadId`. Contoh: `https://t.me/c/1234567890123/45/6789` → `threadId = 45`.
   - Supergroup publik (punya username): `https://t.me/<username>/<thread_id>/<message_id>` → angka setelah username adalah `threadId`.
   - Link ke chat utama tidak punya segmen `thread_id`; untuk chat utama, **jangan** kirim `threadId`.
2. **Dari update Bot API:** kirim satu pesan uji di topic, lalu buka `https://api.telegram.org/bot<TOKEN>/getUpdates` dan cari `"message_thread_id": <angka>` pada pesan topic tersebut (biasanya disertai `"is_topic_message": true`). Pastikan bot tidak memakai webhook (ops-notifier tidak menyetel webhook, jadi `getUpdates` bisa dipakai).
3. ID topic tidak berubah saat topic di-rename; jangan menebak ID dari nama topic. Cukup ambil sekali per topic lalu simpan sebagai env di OPS (mis. `TELEGRAM_TOPIC_TIKET_BARU=12345`).

**Format dan validasi `threadId`:**

| Input `threadId`                                | Hasil                                                                                     |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `12345` (integer positif)                       | Diterima → dikirim ke Telegram sebagai `message_thread_id: 12345`                          |
| `"12345"` (string digit positif)                | Diterima → dinormalisasi menjadi angka `12345`                                             |
| `" 12345 "`                                     | Diterima (spasi di-trim) → `12345`                                                         |
| Tidak dikirim, `null`, `""`, atau hanya spasi   | Dianggap tidak ada → **tidak ada** `message_thread_id` yang dikirim (perilaku lama)        |
| `0`, `-1`, `1.5`, `"0"`, `"-1"`, `"abc"`, `"1.5"`, `"1e3"`, `"+5"`, `true`, `{}`, `[]`, angka di luar safe integer | `400 invalid_request`, issue `{ "path": "threadId", "message": "threadId must be a positive integer" }`; Telegram tidak dipanggil |

Payload yang dikirim ops-notifier ke Telegram Bot API **hanya bila `threadId` diberikan**:

```json
{
  "chat_id": "-1001234567890",
  "text": "🎫 TIKET BARU\nJudul: Printer lantai 2 macet",
  "disable_web_page_preview": true,
  "message_thread_id": 12345
}
```

Tanpa `threadId`, payload-nya hanya `chat_id`, `text`, `disable_web_page_preview` — identik dengan sebelum fitur ini ada. `parse_mode` tidak pernah dikirim (tetap teks polos), dan `message` tidak diubah/dipotong selain aturan 4.096 karakter yang sudah ada.

**Contoh request dan response:**

```bash
curl -s -X POST "http://127.0.0.1:3001/send" \
  -H "Authorization: Bearer $API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"ticketId":"T-1042","message":"🎫 TIKET BARU\nJudul: Printer lantai 2 macet","threadId":12345}'
```

```json
{
  "status": "sent",
  "channel": "telegram",
  "messageId": "4242",
  "sentAt": "2026-12-21T04:15:02.418Z"
}
```

Bentuk response sukses maupun gagal **tidak berubah** dengan adanya `threadId`; tidak ada field baru yang wajib dibaca OPS. Log ops-notifier menyertakan `threadId` (dan `ticketId`) untuk korelasi; isi `message` dan token tidak pernah dicatat.

**Idempotency dengan `threadId`** (detail di [§5.1](#51-aturan)):

- `threadId` menjadi bagian dari key idempotency: `ticketId` + `threadId` + `SHA-256(message)`.
- Replay `ticketId` + `message` + `threadId` yang sama dalam 24 jam → `200` dengan `duplicate: true`, Telegram tidak dipanggil lagi.
- `ticketId` + `message` sama tetapi `threadId` berbeda → key berbeda → **keduanya dikirim** ke topic masing-masing.
- Request tanpa `threadId` tetap memakai key lama (`ticketId` + `SHA-256(message)`), sehingga replay untuk klien lama tidak berubah. Mengirim pesan yang sama sekali tanpa `threadId` dan sekali dengan `threadId` juga dianggap dua pengiriman berbeda.

**Mode WhatsApp (`TELEGRAM_ONLY=false`):** `threadId` tetap divalidasi formatnya (nilai invalid → `400`), tetapi tidak dipakai: pengiriman WhatsApp dan fallback Telegram tetap ke chat utama tanpa `message_thread_id`. Fitur topic ini dirancang untuk mode Telegram-only.

**Kombinasi dengan update tiket:** `threadId` boleh berbeda per notifikasi (mis. tiket baru ke topic "Tiket Baru", update ke topic "Aktivitas Teknisi"). Karena `threadId` ikut menentukan key, aturan update di [§5.4](#54-pola-update-perkembangan-tiket-tanpa-fitur-edit-pesan) tetap berlaku per topic: `ticketId` sama + teks update berbeda + topic yang sama/berbeda akan terkirim sebagai pesan baru; replay kombinasi yang sama persis → `duplicate: true`.

---

## 5. Idempotency

Idempotency membuat pengiriman ulang notifikasi yang sama aman: tidak ada pesan kedua di Telegram.

### 5.1 Aturan

| Aspek               | Aturan                                                                                                       |
| ------------------- | ------------------------------------------------------------------------------------------------------------ |
| Key                 | Tanpa `threadId`: `ticketId` + `SHA-256(message)`. Dengan `threadId`: `ticketId` + `threadId` + `SHA-256(message)` (segmen dipisah byte NUL; `ticketId` tidak boleh mengandung karakter kontrol). Hash dihitung dari byte UTF-8 `message` **apa adanya**; `ticketId` sudah di-trim. |
| `threadId` di key   | `threadId` (setelah dinormalisasi ke integer) ikut menjadi komponen key. Topic berbeda = key berbeda; replay dengan `ticketId` + `message` + `threadId` yang sama = duplikat. Request tanpa `threadId` tetap memakai key lama. |
| Kapan disimpan      | **Hanya setelah pengiriman Telegram sukses.** Kegagalan (`502`/`504`/`400`/`429`/`5xx`) tidak pernah di-cache. |
| TTL                 | **24 jam** sejak sukses. Setelah lewat, `ticketId` + pesan sama akan dikirim lagi.                             |
| Penyimpanan         | Memori proses (maks. 5.000 entri; entri tertua dievict bila penuh). **Hilang saat ops-notifier restart.**       |
| Response duplikat   | `200` dengan body sukses pertama + `"duplicate": true`. Telegram tidak dipanggil. `lastSentAt` tidak berubah. |
| Tanpa `ticketId`    | Tidak ada dedupe sama sekali — setiap request dikirim.                                                        |
| Pesan berbeda       | `ticketId` sama tetapi `message` berbeda (walau 1 karakter: spasi, newline, emoji, URL) = key berbeda = **dikirim sebagai notifikasi baru**. |
| Request bersamaan   | Dua request identik yang datang hampir bersamaan diproses berurutan: yang pertama mengirim, yang kedua menunggu lalu mendapat `duplicate: true` (bila yang pertama sukses) atau mencoba mengirim sendiri (bila yang pertama gagal). |

### 5.2 Skenario

| Skenario                                                                 | Hasil                                                                                           |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| User klik "Kirim notifikasi" dua kali cepat                              | Request pertama mengirim; kedua `200 duplicate: true`. Hanya **1** pesan di Telegram.            |
| Request pertama dapat `502 send_error`, OPS menawarkan "Kirim ulang"     | Karena gagal tidak di-cache, pengiriman ulang benar-benar mencoba lagi.                         |
| Request pertama dapat `504 send_timeout`, lalu OPS mengirim ulang        | Jika percobaan pertama ternyata sukses & tercatat, yang kedua `duplicate: true`. Jika tidak, yang kedua mengirim. |
| Halaman di-refresh / route handler terpanggil ulang dengan data tiket sama | `200 duplicate: true` selama ≤ 24 jam dan isi pesan identik.                                   |
| Isi pesan berubah (mis. ada waktu "dikirim 10:05" di teks)               | Key berbeda → pesan **terkirim lagi**. Jaga format pesan tetap deterministik.                   |
| ops-notifier restart                                                      | Cache kosong; pengiriman ulang dengan `ticketId` sama akan mengirim lagi.                       |
| Notifikasi update tiket dengan `ticketId` sama tetapi teks berbeda       | Dianggap notifikasi baru dan dikirim (memang perilaku yang diinginkan).                         |
| `ticketId` + `message` sama dikirim ke `threadId` berbeda (mis. `111` lalu `222`) | Key berbeda → **keduanya terkirim** ke topic masing-masing.                            |
| Replay `ticketId` + `message` + `threadId` yang sama (≤ 24 jam)          | `200 duplicate: true`; Telegram tidak dipanggil lagi.                                           |
| `threadId` dikirim sebagai `"123"` lalu diulang sebagai `123`           | Nilai dinormalisasi ke integer yang sama → dianggap key yang sama (`duplicate: true`).          |
| Pesan sama dikirim sekali tanpa `threadId`, sekali dengan `threadId`     | Dua key berbeda → keduanya terkirim (chat utama dan topic).                                     |

### 5.3 Praktik terbaik di OPS

- Selalu kirim `ticketId` (string stabil milik tiket, mis. `"T-1042"` atau UUID tiket).
- Render `message` secara **deterministik dari data tiket yang tersimpan** — jangan sertakan waktu relatif (`"5 menit lalu"`), timestamp pembuatan pesan, atau nomor acak. Jika butuh waktu, gunakan waktu yang tersimpan di data tiket (mis. `createdAt` tiket).
- Untuk aksi yang berbeda pada tiket yang sama (mis. notifikasi tiket baru vs. pengingat), cukup bedakan teks pesannya — atau gunakan `ticketId` turunan (mis. `"T-1042:reminder"`).
- Pengiriman ulang manual (tombol "Kirim ulang") **wajib** memakai `ticketId` dan `message` yang sama persis dengan percobaan sebelumnya (termasuk `threadId` yang sama bila ada).
- `threadId` boleh berbeda antar jenis notifikasi, tetapi untuk satu notifikasi yang di-retry gunakan `threadId` yang sama agar replay dikenali sebagai duplikat. Simpan ID topic di env OPS (mis. `TELEGRAM_TOPIC_TIKET_BARU`), bukan dihitung ulang dari nama topic.

### 5.4 Pola update perkembangan tiket (tanpa fitur edit pesan)

ops-notifier **tidak menyediakan fitur edit pesan**: tidak ada endpoint untuk mengubah atau menghapus pesan yang sudah ada di Telegram. Untuk mengabari perkembangan tiket, panggil `POST /send` lagi dengan **`ticketId` yang sama** dan **teks `message` yang berbeda**. Hasilnya adalah **pesan baru** di chat (pesan lama tetap ada apa adanya), dengan response `200` biasa tanpa `duplicate`.

| Request                                                                           | Hasil                                                                                     |
| --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `ticketId: "T-1042"`, teks notifikasi awal                                         | Terkirim sebagai pesan baru (notifikasi tiket baru)                                        |
| `ticketId: "T-1042"`, teks update (berbeda)                                        | Terkirim sebagai **pesan baru** (update); pesan lama tetap ada                             |
| `ticketId: "T-1042"`, teks update yang sama persis (≤ 24 jam)                      | `200 duplicate: true` — tidak dikirim lagi; aman untuk tombol "Kirim ulang" / retry        |
| `ticketId: "T-1042"`, teks notifikasi awal dikirim lagi setelah ada update (≤ 24 jam sejak notifikasi awal) | `200 duplicate: true` — notifikasi awal tidak dikirim ulang        |
| Teks update yang sama dikirim lagi setelah > 24 jam                                | TTL habis → dianggap baru dan terkirim lagi                                                |
| Tanpa `ticketId`                                                                   | Tidak pernah di-dedupe — update maupun kirim ulang selalu terkirim                         |

**Wajib: penanda revisi deterministik di teks update.** Karena dedupe berbasis isi pesan, dua update berbeda yang teksnya kebetulan sama akan dianggap duplikat bila terjadi dalam 24 jam. Contoh: `"Status: DIPROSES"` → `"Status: SELESAI"` → `"Status: DIPROSES"` — yang ketiga teksnya sama dengan yang pertama, sehingga **tidak terkirim** (`duplicate: true`). Solusinya: sertakan nomor revisi tiket yang **tersimpan di database OPS** (naik setiap tiket diubah) atau `updatedAt` dari record update — **bukan** waktu saat tombol diklik / `Date.now()`.

```ts
export interface TicketUpdate {
  revision: number; // naik 1 setiap tiket diubah; tersimpan di DB
  status: string;
  summary: string;
  updatedAt: string; // ISO-8601 dari record update, bukan waktu klik
}

export function renderTicketUpdateMessage(ticket: Ticket, update: TicketUpdate): string {
  return [
    `🔄 Update tiket #${ticket.id} (rev ${update.revision})`,
    `Status: ${update.status.toUpperCase()}`,
    `Catatan: ${update.summary}`,
    `Diperbarui: ${update.updatedAt}`,
    `Lihat: ${ticket.url}`,
  ].join("\n");
}

export async function notifyTicketUpdate(ticket: Ticket, update: TicketUpdate): Promise<NotifyResult> {
  // Semua bahan render berasal dari record yang TERSIMPAN. Memanggil ulang untuk
  // update yang sama (mis. tombol "Kirim ulang") menghasilkan teks identik → idempotent.
  return notifyTicket({
    ticketId: ticket.id, // ticketId TETAP sama dengan notifikasi awal
    message: renderTicketUpdateMessage(ticket, update),
  });
}
```

Definisi tipe `Ticket` dan `renderTicketMessage` (notifikasi awal) ada di [§9.5](#95-format-pesan-tiket-yang-disarankan). Response `200` untuk update bentuknya sama dengan pengiriman biasa (`status: "sent"`, `channel: "telegram"`, `messageId` milik pesan update yang baru, `sentAt`); `messageId` notifikasi awal tidak berubah dan tidak dipakai lagi.

**Dengan topic Telegram (`threadId`):** notifikasi awal dan update boleh dikirim ke topic yang sama atau berbeda (mis. tiket baru → topic "Tiket Baru", update → topic "Aktivitas Teknisi"). `threadId` ikut menjadi komponen key idempotency, jadi:

- `ticketId` sama + teks update sama + `threadId` sama (≤ 24 jam) → `duplicate: true`, tidak dikirim ulang.
- `ticketId` sama + teks update sama tetapi `threadId` berbeda → dianggap pengiriman baru ke topic lain dan terkirim.
- Update dengan teks berbeda ke topic mana pun tetap dianggap pesan baru (selama key-nya belum pernah sukses).

Yang **tidak** dilakukan pola ini: mengubah/menghapus pesan lama, menjadikan update sebagai reply ke pesan tiket, atau memberi tanda "diedit" di Telegram. Fitur edit pesan sungguhan (jika suatu saat dibutuhkan) adalah kontrak terpisah dan tidak diperlukan untuk pola update ini.

---

## 6. `GET /status`

`GET {OPS_NOTIFIER_URL}/status` · Auth: Bearer · Rate limit: berlaku

```bash
curl -s -H "Authorization: Bearer $API_TOKEN" http://127.0.0.1:3001/status
```

```json
{ "status": "telegram_only", "lastSentAt": "2026-12-21T04:15:02.418Z" }
```

| Field        | Tipe           | Keterangan                                                                                         |
| ------------ | -------------- | -------------------------------------------------------------------------------------------------- |
| `status`     | string         | Selalu `"telegram_only"` selama ops-notifier berjalan dengan `TELEGRAM_ONLY=true`                   |
| `lastSentAt` | string \| null | Waktu (ISO-8601) pengiriman Telegram sukses terakhir di proses ini; `null` bila belum ada atau setelah ops-notifier restart |

Catatan:

- `lastSentAt` hanya diperbarui oleh pengiriman baru yang sukses; response `duplicate: true` tidak mengubahnya.
- Endpoint ini hanya membaca state di memori — **tidak** memanggil Telegram, cepat (< 10 ms), dan tidak membuktikan bot/chat sedang sehat.
- `status` selain `telegram_only` (mis. `connected`, `needs_qr`, `logged_out`) hanya muncul bila ops-notifier dijalankan ulang dalam mode WhatsApp (`TELEGRAM_ONLY=false`). Jika OPS melihat nilai itu padahal mengharapkan Telegram-only, laporkan ke pengelola ops-notifier.
- Aman untuk polling berkala (mis. tiap 30–60 detik), tetapi tetap menghitung kuota rate limit.

---

## 7. `GET /health`

`GET {OPS_NOTIFIER_URL}/health` · Auth: **tidak perlu** · Rate limit: **tidak berlaku** · Tidak dicatat di log

```bash
curl -s http://127.0.0.1:3001/health
```

```json
{ "ok": true }
```

- Hanya menandakan **proses HTTP hidup**. Tidak mengecek koneksi ke Telegram dan tidak mengembalikan field lain.
- Gunakan untuk liveness probe / uptime monitor / cek konektivitas dasar dari host OPS.
- Jika OPS membutuhkan status kesiapan Telegram, gabungkan dengan `GET /status` dan pemantauan kegagalan `POST /send`.

---

## 8. Endpoint yang tidak berlaku di mode Telegram-only

Kedua endpoint ini tetap ada dan tetap terproteksi Bearer, tetapi tidak berguna selama `TELEGRAM_ONLY=true`. OPS tidak perlu memanggilnya (jika dipanggil, tetap menghabiskan kuota rate limit).

### `GET /qr`

```json
{ "status": "telegram_only", "error": "qr_not_available" }
```

HTTP `409`. (Di mode WhatsApp, endpoint ini mengembalikan QR pairing saat status `needs_qr`.)

### `GET /groups`

```json
{ "status": "telegram_only", "error": "whatsapp_disabled" }
```

HTTP `503`. (Di mode WhatsApp, endpoint ini mengembalikan daftar grup beserta JID untuk mengisi `DEFAULT_GROUP_JID`.)

---

## 9. Panduan integrasi Next.js

### 9.1 Environment variables (di project OPS)

```dotenv
# URL ops-notifier. VPS yang sama: http://127.0.0.1:3001
# Satu network Docker: http://ops-notifier:3001
OPS_NOTIFIER_URL=http://127.0.0.1:3001

# Harus sama persis dengan API_TOKEN di .env ops-notifier.
OPS_NOTIFIER_API_TOKEN=<token-rahasia>

# Samakan dengan SEND_TIMEOUT_MS di ops-notifier (default 15000).
OPS_NOTIFIER_SEND_TIMEOUT_MS=15000

# Opsional: ID topic Telegram (supergroup dengan Topics aktif) per jenis notifikasi.
# Kosongkan/tidak di-set bila notifikasi dikirim ke chat utama (tanpa message_thread_id).
# Cara mendapatkan ID topic: lihat §4.8. Nilai boleh angka atau string digit.
TELEGRAM_TOPIC_TIKET_BARU=12345
TELEGRAM_TOPIC_AKTIVITAS_TEKNISI=23456
TELEGRAM_TOPIC_AUDIT_HAPUS=34567
```

Aturan keamanan:

- Hanya untuk **server-side** (Route Handler, Server Action, job server). Jangan pernah memberi prefix `NEXT_PUBLIC_` pada token atau memanggil ops-notifier dari browser.
- Jangan menempelkan token di URL, log, pesan error, atau response ke client.
- Gunakan runtime Node.js (default) untuk Route Handler yang memanggil ops-notifier.

### 9.2 Klien

Salin [`examples/nextjs/ops-notifier.ts`](../examples/nextjs/ops-notifier.ts) dari repo ops-notifier ke project OPS (mis. `src/lib/ops-notifier.ts`). Isinya juga ditampilkan utuh di [Lampiran B](#lampiran-b--klien-siap-tempel). Klien ini sudah:

- memanggil `POST /send` dengan Bearer token dan `cache: "no-store"`;
- memakai timeout `SEND_TIMEOUT_MS + 6000 ms`;
- mendukung `threadId?: number | string` di input; field `threadId` **hanya** dikirim ke ops-notifier bila diisi (klien/body lama tanpa `threadId` tetap identik — kompatibel mundur);
- memvalidasi bentuk response dan memetakan hasil ke `NotifyResult` (`ok`, `channel`, `duplicate`, `error`, `fallback`, dan `issues` untuk `invalid_request`);
- tidak pernah melempar exception untuk kegagalan jaringan/HTTP.

### 9.3 Contoh Route Handler (App Router)

`app/api/tickets/[id]/notify/route.ts`:

```ts
import { NextResponse } from "next/server";
import { notifyTicket } from "@/lib/ops-notifier";
import { renderTicketMessage } from "@/lib/ticket-message"; // lihat §9.5
import { getTicketFromDb, markTicketNotified, markTicketNotificationFailed } from "@/lib/tickets";

export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const ticket = await getTicketFromDb(id);
  if (!ticket) {
    return NextResponse.json({ error: "ticket_not_found" }, { status: 404 });
  }

  // Render deterministik dari data tiket yang tersimpan (jangan pakai waktu relatif).
  // Fungsi yang sama dipakai saat "Kirim ulang" agar ticketId + message identik.
  const result = await notifyTicket({
    ticketId: ticket.id,
    message: renderTicketMessage(ticket),
    // Opsional: arahkan ke topic "Tiket Baru" (lihat §4.8). undefined/kosong = chat utama.
    threadId: process.env.TELEGRAM_TOPIC_TIKET_BARU,
  });

  if (result.ok) {
    // channel === "telegram" di mode Telegram-only. duplicate === true bila sudah pernah terkirim.
    await markTicketNotified(ticket.id, {
      messageId: result.messageId,
      sentAt: result.sentAt,
      duplicate: result.duplicate,
    });
    return NextResponse.json({
      delivered: true,
      channel: result.channel,
      messageId: result.messageId,
      sentAt: result.sentAt,
      duplicate: result.duplicate,
    });
  }

  // Gagal: jangan pernah menandai tiket sebagai sudah terkirim.
  if (result.error === "send_error" || result.error === "send_timeout") {
    await markTicketNotificationFailed(ticket.id, result.error);
  }
  const httpStatus =
    result.error === "invalid_request" ? 400 : result.httpStatus === 429 ? 429 : 502;
  return NextResponse.json(
    {
      delivered: false,
      error: result.error, // "send_error" | "send_timeout" | "invalid_request" | "network_error" | "config_error" | ...
      fallback: result.fallback, // "telegram_failed" | "unknown"
      issues: result.error === "invalid_request" ? result.issues : undefined, // mis. threadId tidak valid
      retryable: result.error === "send_error" || result.error === "send_timeout" || result.error === "network_error",
    },
    { status: httpStatus },
  );
}
```

### 9.4 Contoh Server Action (tombol "Kirim ulang notifikasi")

```ts
"use server";

import { notifyTicket } from "@/lib/ops-notifier";
import { getTicketFromDb, markTicketNotified } from "@/lib/tickets";

export async function resendTicketNotification(ticketId: string) {
  const ticket = await getTicketFromDb(ticketId);
  if (!ticket) return { ok: false as const, error: "ticket_not_found" };

  // PENTING: gunakan fungsi render, ticketId, dan threadId yang SAMA dengan
  // pengiriman pertama agar ticketId + message + threadId identik dan idempotency bekerja.
  const result = await notifyTicket({
    ticketId: ticket.id,
    message: renderTicketMessage(ticket),
    threadId: process.env.TELEGRAM_TOPIC_TIKET_BARU,
  });

  if (result.ok) {
    await markTicketNotified(ticket.id, {
      messageId: result.messageId,
      sentAt: result.sentAt,
      duplicate: result.duplicate,
    });
    return { ok: true as const, duplicate: result.duplicate, sentAt: result.sentAt };
  }
  return { ok: false as const, error: result.error, fallback: result.fallback };
}
```

Contoh `renderTicketMessage` (dipakai bersama oleh pengiriman pertama dan kirim ulang) ada di [§9.5](#95-format-pesan-tiket-yang-disarankan).

### 9.5 Format pesan tiket yang disarankan

Karena Telegram-only mengirim **teks polos** (tanpa `parse_mode`), gunakan format berikut. Simpan di satu modul bersama (mis. `src/lib/ticket-message.ts`) agar notifikasi awal, update, dan "Kirim ulang" selalu memakai render yang sama.

```ts
export interface Ticket {
  id: string;
  title: string;
  priority: "low" | "medium" | "high" | "urgent";
  reporterName: string;
  url: string;
  /** Naik 1 setiap tiket diubah; tersimpan di database. Dipakai di pesan update. */
  revision: number;
  /** ISO-8601 waktu perubahan terakhir tiket (dari database). */
  updatedAt: string;
}

/** Notifikasi tiket baru. */
export function renderTicketMessage(ticket: Ticket): string {
  return [
    `🎫 Tiket baru #${ticket.id}`,
    `Judul: ${ticket.title}`,
    `Prioritas: ${ticket.priority.toUpperCase()}`,
    `Pelapor: ${ticket.reporterName}`,
    `Lihat: ${ticket.url}`,
  ].join("\n");
}

/** Update perkembangan tiket (dikirim sebagai pesan BARU; bukan edit). */
export function renderTicketUpdateMessage(
  ticket: Ticket,
  update: { revision: number; status: string; summary: string; updatedAt: string },
): string {
  return [
    `🔄 Update tiket #${ticket.id} (rev ${update.revision})`,
    `Status: ${update.status.toUpperCase()}`,
    `Catatan: ${update.summary}`,
    `Diperbarui: ${update.updatedAt}`,
    `Lihat: ${ticket.url}`,
  ].join("\n");
}
```

Pedoman:

- **Jangan** memakai sintaks WhatsApp (`*tebal*`, `_miring_`) karena akan tampil literal. Jika ingin penekanan, gunakan huruf kapital, emoji, atau pemisah baris.
- Jaga panjang pesan **di bawah 4.096 karakter** (batas Telegram; selebihnya dipotong dengan `…`).
- Jangan memotong judul/deskripsi tiket dengan angka acak; jika perlu, potong di sisi OPS dengan aturan tetap.
- Sertakan `#<ticketId>` di baris pertama agar teknisi mudah mencari tiket.
- URL ditulis di baris sendiri; preview link dimatikan server (`disable_web_page_preview: true`), jadi tampilan tetap ringkas.
- Hindari karakter kontrol aneh / baris kosong berlebihan.
- Format harus **deterministik**: input tiket yang sama → string yang sama persis.
- Untuk update: `ticketId` tetap sama, teks berbeda, dan **selalu sertakan penanda revisi** (`rev N` / `updatedAt` dari database) — lihat [§5.4](#54-pola-update-perkembangan-tiket-tanpa-fitur-edit-pesan).

### 9.6 Checklist integrasi

- [ ] `OPS_NOTIFIER_URL`, `OPS_NOTIFIER_API_TOKEN`, `OPS_NOTIFIER_SEND_TIMEOUT_MS` diisi di environment server OPS (bukan `NEXT_PUBLIC_`).
- [ ] Klien `ops-notifier.ts` disalin dari `examples/nextjs/` (timeout `SEND_TIMEOUT_MS + 6000`, `cache: "no-store"`).
- [ ] `POST /send` dipanggil dari server (Route Handler / Server Action / worker), di-`await`.
- [ ] `ticketId` selalu dikirim; `message` dirender deterministik oleh satu fungsi bersama.
- [ ] Update tiket memakai `ticketId` yang sama + teks berbeda + penanda revisi dari database (bukan `Date.now()`); pesan lama memang tidak berubah (bukan fitur edit).
- [ ] (Opsional) Topic Telegram: `threadId` diambil dari env (mis. `TELEGRAM_TOPIC_TIKET_BARU`), bukan hardcode; `threadId` yang sama dipakai saat "Kirim ulang"; jika env kosong, `threadId` tidak dikirim (chat utama).
- [ ] `to` tidak dikirim (mode Telegram-only).
- [ ] Hasil `200` (termasuk `duplicate: true`) ditandai sukses; `502`/`504` **tidak** ditandai sukses dan tidak di-retry agresif.
- [ ] `429` ditangani dengan backoff; `401`/`400` tidak di-retry otomatis.
- [ ] Tidak ada isi pesan/token yang ditulis ke log OPS atau dikirim balik ke browser secara tidak perlu.
- [ ] Diverifikasi dengan curl [Lampiran C](#lampiran-c--curl-cheat-sheet) dari host OPS.

---

## 10. Operasional & pemantauan dari sisi OPS

- **Korelasi log:** setiap baris log ops-notifier untuk sebuah pengiriman menyertakan `ticketId` (bila dikirim), `threadId` (bila dikirim), `status`, `error`, `messageId`, `fallback`, dan `durationMs`. Isi pesan dan token tidak pernah dicatat. Gunakan `ticketId` yang sama di log OPS untuk penelusuran; `threadId` membantu memastikan pesan diarahkan ke topic yang benar.
- **Topic Telegram:** `threadId` dikirim per request oleh OPS (bukan konfigurasi ops-notifier). Mengubah/menambah topic cukup di env OPS — tidak perlu restart ops-notifier. `TELEGRAM_CHAT_ID` di ops-notifier tetap satu supergroup tujuan.
- **Monitoring ringan:**
  - `GET /health` (tanpa auth) tiap 30–60 detik untuk liveness.
  - `GET /status` (dengan auth) tiap 30–60 detik bila OPS ingin menampilkan indikator "Telegram-only aktif, pengiriman sukses terakhir: …".
  - Jangan polling lebih cepat dari beberapa detik (berbagi kuota rate limit dengan `/send`).
- **Restart ops-notifier:** `lastSentAt` kembali `null` dan cache idempotency kosong. Tidak ada data lain yang hilang. Ini normal.
- **Mengganti `TELEGRAM_CHAT_ID`/token bot:** dilakukan di sisi ops-notifier (ubah `.env` lalu restart); OPS tidak perlu berubah.
- **Jika pengelola ops-notifier mengganti mode ke WhatsApp:** kontrak `POST /send` tetap sama untuk sukses (`status`, `channel`, `messageId`, `sentAt`) dan gagal (`status`, `error`, `fallback`). Klien OPS tetap bekerja; `channel` akan bernilai `"whatsapp"` dan `error` bisa juga `"whatsapp_disconnected"` dengan `fallback` `"telegram_sent" | "telegram_failed" | "disabled"`. Tangani `fallback === "telegram_sent"` sebagai "terkirim via Telegram" bila mode itu diaktifkan kembali.

---

## 11. Kontrak & kompatibilitas

- **Stabil:** nama field, tipe, HTTP status, dan enum (`status`, `channel`, `error`, `fallback`) pada dokumen ini tidak akan diubah secara breaking tanpa kenaikan versi mayor.
- **Aditif:** field baru bisa ditambahkan kapan saja (mis. field tambahan pada response 200). Pemanggil harus mengabaikan field yang tidak dikenal — klien contoh sudah melakukannya.
- **`threadId` (ditambahkan di dokumen v1.1):** field **opsional** di request `POST /send`. Request tanpa `threadId` berperilaku sama persis dengan sebelumnya (payload Telegram tanpa `message_thread_id`, key idempotency lama). Response sukses/gagal tidak berubah bentuk. Di mode WhatsApp field ini divalidasi tetapi tidak dipakai.
- **Jangan andalkan:** teks pesan error bebas (`issues[].message`, log), urutan field JSON, atau header selain yang disebut di dokumen ini — kecuali pesan issue `threadId must be a positive integer` yang dijamin untuk validasi `threadId`.
- **Verifikasi kontrak:** `yarn test` di repo ops-notifier menjalankan unit test untuk seluruh response `POST /send` mode Telegram-only (sukses, duplikat, `502`, `504`, `400`, dsb.), dukungan `threadId` (validasi, `message_thread_id`, idempotency per topic), serta endpoint `/status`, `/qr`, `/groups`.

---

## 12. FAQ / troubleshooting

| Gejala di OPS                                                              | Kemungkinan penyebab & solusi                                                                                                                                        |
| -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fetch` gagal `ECONNREFUSED` / `network_error`                             | ops-notifier tidak berjalan atau beda alamat/port. Cek `curl http://127.0.0.1:3001/health` dari host OPS. Jika OPS di container lain, pakai `http://ops-notifier:3001` (satu network) atau IP host yang benar. |
| `401 unauthorized`                                                         | `OPS_NOTIFIER_API_TOKEN` OPS ≠ `API_TOKEN` ops-notifier, atau header tidak berformat `Bearer <token>`. Perbaiki env lalu restart Next.js.                              |
| `400 invalid_request` dengan issue `path: "(body)"`                        | Body tidak terkirim atau `Content-Type: application/json` hilang. Kirim body JSON dengan header tersebut.                                                             |
| `400 invalid_request` dengan issue pada `message`                          | `message` tidak ada, kosong, hanya spasi, bukan string, atau > 65.536 karakter.                                                                                     |
| `400 invalid_request` pada `to`                                            | OPS mengirim `to` yang bukan JID grup valid. Di mode Telegram-only, hapus `to` dari payload.                                                                         |
| `400 invalid_request` pada `threadId` (`threadId must be a positive integer`) | `threadId` bukan bilangan bulat positif: `0`, negatif, desimal, string non-digit (`"abc"`, `"1.5"`, `"1e3"`), boolean, object, array, atau terlalu besar. Kirim angka positif (mis. `12345`) / string digit (`"12345"`), atau kosongkan/`null` untuk chat utama. Di klien contoh error menjadi `invalid_request` dengan `issues[]`. |
| `502 send_error` khusus pengiriman ke topic                                 | Telegram menolak `message_thread_id`: `Bad Request: message thread not found` (ID topic salah), `TOPIC_CLOSED` (topic ditutup), `chat is not a forum` (chat bukan supergroup dengan Topics aktif), atau bot tidak punya izin mengirim di topic. Cek `description` di log ops-notifier; ambil ulang ID topic sesuai [§4.8](#48-mengirim-ke-topicthread-telegram-threadid). |
| Pesan masuk ke chat utama padahal OPS mengirim `threadId`                   | `threadId` tidak sampai ke ops-notifier (mis. env OPS kosong/`undefined` sehingga klien tidak mengirimnya, atau nilainya `""`/`null`/spasi). Cek body yang dikirim atau log ops-notifier: pengiriman ke topic mencatat field `threadId`. |
| Pesan ke topic tidak muncul, tetapi response `200 sent`                     | Pastikan `threadId` adalah ID topic yang benar (link pesan di topic, [§4.8](#48-mengirim-ke-topicthread-telegram-threadid)); `messageId` yang dikembalikan adalah ID pesan di topic tersebut. Cek juga topic tidak tersembunyi/terarsip. |
| `400 invalid_json`                                                         | Body bukan JSON valid (mis. string di-`JSON.stringify` dua kali).                                                                                                    |
| `502 send_error` terus-menerus untuk semua tiket                           | Konfigurasi Telegram di ops-notifier salah: token bot tidak valid (Telegram `401`), `TELEGRAM_CHAT_ID` salah (`400 chat not found`), bot belum menjadi anggota grup/diblokir (`403`). Cek log ops-notifier: `Telegram sendMessage failed` dengan field `httpStatus` & `description`. |
| `502 send_error` sesekali                                                   | Gangguan sementara Telegram (5xx/429) sampai retry internal habis, atau penolakan permanen. Tawarkan "Kirim ulang" ke user.                                          |
| `504 send_timeout`                                                         | Telegram lambat / jaringan lambat / antrean padat. Cek apakah pesan sebenarnya masuk ke chat; kirim ulang dengan `ticketId` + pesan sama bila perlu.                  |
| Pesan masuk dua kali ke Telegram                                           | Kemungkinan `message` berbeda antar percobaan (mis. ada timestamp dinamis), `ticketId` tidak dikirim/kosong, pengiriman ulang dilakukan setelah > 24 jam, atau ops-notifier restart di antara keduanya. Untuk `504` yang di-retry, duplikat kecil mungkin terjadi bila percobaan pertama ternyata sukses namun tidak tercatat. |
| Pesan tidak masuk padahal OPS menerima `duplicate: true`                   | Pesan dengan `ticketId` + isi sama memang sudah terkirim sebelumnya (≤ 24 jam). Cek chat Telegram di sekitar `sentAt`.                                               |
| Update tiket tidak masuk, response `200 duplicate: true`                    | Teks update identik dengan pesan yang sudah pernah sukses ≤ 24 jam untuk `ticketId` itu (mis. status bolak-balik `DIPROSES` → `SELESAI` → `DIPROSES`). Tambahkan penanda revisi deterministik (`rev N` dari record update) di teks; lihat [§5.4](#54-pola-update-perkembangan-tiket-tanpa-fitur-edit-pesan). |
| Pesan tiket lama tidak berubah setelah ada update                           | Memang bukan fitur edit: update dikirim sebagai pesan **baru**, pesan lama tetap ada. Gunakan `ticketId` sama + teks update.                                          |
| Pesan terpotong dengan `…` di akhir                                        | `message` > 4.096 karakter (batas Telegram). Ringkas format pesan di OPS.                                                                                            |
| `*bintang*` muncul literal di Telegram                                     | ops-notifier mengirim teks polos tanpa `parse_mode`. Jangan pakai sintaks Markdown WhatsApp.                                                                          |
| `429 rate_limited`                                                         | Terlalu banyak request per IP (default 60/menit). Kurangi frekuensi polling; backoff saat mengirim ulang.                                                            |
| `GET /status` mengembalikan status selain `telegram_only`                  | ops-notifier sedang berjalan dalam mode WhatsApp (atau konfigurasi berubah). Koordinasikan dengan pengelola ops-notifier.                                              |
| Ingin mengecek apakah pesan benar-benar sampai                          | Response `200` berarti Telegram Bot API telah menerima pesan (tersimpan di chat/grup tujuan). ops-notifier tidak melacak status baca.                                 |

---

## Lampiran A — Tipe TypeScript

```ts
/** Response sukses POST /send (HTTP 200) — mode Telegram-only. */
export interface WaSendTelegramSuccess {
  status: "sent";
  channel: "telegram";
  messageId: string; // message_id Telegram, sebagai string
  sentAt: string; // ISO-8601
  duplicate?: true; // hanya ada bila berasal dari cache idempotency
}

/** Response gagal POST /send (HTTP 502 / 504) — mode Telegram-only. */
export interface WaSendTelegramFailure {
  status: "failed";
  error: "send_error" | "send_timeout";
  fallback: "telegram_failed";
}

export type WaSendTelegramResponse = WaSendTelegramSuccess | WaSendTelegramFailure;

/** Error lintas-endpoint / validasi. */
export interface WaErrorResponse {
  error: "unauthorized" | "rate_limited" | "invalid_json" | "payload_too_large" | "not_found" | "internal_error";
}

export interface WaValidationErrorResponse {
  error: "invalid_request";
  issues: Array<{ path: string; message: string }>;
}

/** Request body POST /send (mode Telegram-only: tanpa `to`). */
export interface WaSendRequest {
  ticketId?: string; // 1..128 setelah trim; sangat disarankan diisi untuk idempotency
  message: string; // 1..65536 karakter, tidak boleh kosong; teks polos
  /**
   * Opsional: ID topic/thread Telegram (forum supergroup).
   * Integer positif atau string digit positif; dinormalisasi ke integer.
   * Kosong/null = tidak mengirim message_thread_id (perilaku lama).
   * Nilai lain -> 400 invalid_request "threadId must be a positive integer".
   */
  threadId?: number | string;
}

/** GET /status (mode Telegram-only). */
export interface WaStatusResponse {
  status: "telegram_only";
  lastSentAt: string | null;
}

/** GET /health. */
export interface WaHealthResponse {
  ok: true;
}
```

## Lampiran B — Klien siap tempel

Simpan sebagai `src/lib/ops-notifier.ts` di project OPS (sama dengan `examples/nextjs/ops-notifier.ts` di repo ops-notifier). Kompatibel juga bila ops-notifier kelak dikembalikan ke mode WhatsApp.

```ts
export type NotifyError = "whatsapp_disconnected" | "send_timeout" | "send_error";
export type NotifyFallback = "telegram_sent" | "telegram_failed" | "disabled";

export type NotifyResult =
  | {
      ok: true;
      /** "telegram" di mode TELEGRAM_ONLY; "whatsapp" di mode normal. */
      channel: "whatsapp" | "telegram";
      /** message_id Telegram (string) atau message id WhatsApp. */
      messageId: string;
      /** ISO-8601. */
      sentAt: string;
      /** true = ticketId + pesan sama sudah pernah sukses (≤ 24 jam); tidak dikirim ulang. */
      duplicate: boolean;
    }
  | {
      ok: false;
      /**
       * "send_error" | "send_timeout": jawaban resmi ops-notifier.
       * "invalid_request": HTTP 400 (payload ditolak validasi, mis. threadId tidak valid); lihat `issues`.
       * "network_error" | "config_error" | "invalid_response": kegagalan di sisi klien OPS.
       */
      error: NotifyError | "network_error" | "config_error" | "invalid_request" | "invalid_response";
      /**
       * "telegram_failed" di mode TELEGRAM_ONLY.
       * Mode WhatsApp: "telegram_sent" | "telegram_failed" | "disabled".
       * "unknown": ops-notifier tidak memberi jawaban valid (mis. network_error).
       */
      fallback: NotifyFallback | "unknown";
      httpStatus?: number;
      /** Detail validasi saat error === "invalid_request" (dari issues[] ops-notifier). */
      issues?: Array<{ path: string; message: string }>;
    };

export interface NotifyTicketInput {
  /** ID tiket stabil; dipakai untuk idempotency. */
  ticketId: string;
  /** Teks polos final yang tampil di Telegram (deterministik, < 4096 karakter). */
  message: string;
  /** Opsional, hanya untuk mode WhatsApp. Jangan diisi di mode Telegram-only. */
  to?: string;
  /**
   * Opsional. ID topic/thread Telegram (forum supergroup): angka positif atau
   * string digit positif, mis. 12345 atau "12345". Kosong/null = tidak dikirim
   * (perilaku lama). Hanya berlaku di mode Telegram-only.
   */
  threadId?: number | string;
}

const WA_ERRORS: readonly string[] = ["whatsapp_disconnected", "send_timeout", "send_error"];
const WA_FALLBACKS: readonly string[] = ["telegram_sent", "telegram_failed", "disabled"];
const FALLBACK_GRACE_MS = 6_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export async function notifyTicket(input: NotifyTicketInput): Promise<NotifyResult> {
  const baseUrl = (process.env.OPS_NOTIFIER_URL ?? "http://127.0.0.1:3001").replace(/\/+$/, "");
  const token = process.env.OPS_NOTIFIER_API_TOKEN;
  if (!token) return { ok: false, error: "config_error", fallback: "unknown" };

  const configured = Number(process.env.OPS_NOTIFIER_SEND_TIMEOUT_MS ?? 15_000);
  const sendTimeoutMs = Number.isFinite(configured) ? configured : 15_000;
  const clientTimeoutMs = sendTimeoutMs + FALLBACK_GRACE_MS;

  const body: Record<string, string | number> = { ticketId: input.ticketId, message: input.message };
  if (input.to) body.to = input.to;
  // Kirim threadId HANYA bila diisi, agar klien lama/body tanpa topic tetap identik.
  // Nilai tidak valid (mis. 0 atau "abc") sengaja diteruskan agar ops-notifier
  // menolaknya dengan 400 invalid_request yang jelas, bukan diam-diam diabaikan.
  if (input.threadId !== undefined && input.threadId !== null && input.threadId !== "") {
    body.threadId = input.threadId;
  }

  let response: Response;
  try {
    response = await fetch(`${baseUrl}/send`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
      cache: "no-store",
      signal: AbortSignal.timeout(clientTimeoutMs),
    });
  } catch (err) {
    const isAbort = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    return { ok: false, error: isAbort ? "send_timeout" : "network_error", fallback: "unknown" };
  }

  const payload: unknown = await response.json().catch(() => null);

  if (response.ok && isRecord(payload) && payload.status === "sent") {
    if (typeof payload.messageId === "string" && typeof payload.sentAt === "string") {
      return {
        ok: true,
        channel: payload.channel === "telegram" ? "telegram" : "whatsapp",
        messageId: payload.messageId,
        sentAt: payload.sentAt,
        duplicate: payload.duplicate === true,
      };
    }
  }

  if (
    isRecord(payload) &&
    payload.status === "failed" &&
    typeof payload.error === "string" &&
    WA_ERRORS.includes(payload.error) &&
    typeof payload.fallback === "string" &&
    WA_FALLBACKS.includes(payload.fallback)
  ) {
    return {
      ok: false,
      error: payload.error as NotifyError,
      fallback: payload.fallback as NotifyFallback,
      httpStatus: response.status,
    };
  }

  if (isRecord(payload) && payload.error === "invalid_request") {
    const issues = Array.isArray(payload.issues)
      ? payload.issues
          .filter(isRecord)
          .map((issue) => ({
            path: typeof issue.path === "string" ? issue.path : "",
            message: typeof issue.message === "string" ? issue.message : "",
          }))
      : undefined;
    return {
      ok: false,
      error: "invalid_request",
      fallback: "unknown",
      httpStatus: response.status,
      ...(issues !== undefined ? { issues } : {}),
    };
  }

  return { ok: false, error: "invalid_response", fallback: "unknown", httpStatus: response.status };
}
```

## Lampiran C — Curl cheat sheet

Jalankan dari host yang sama dengan ops-notifier (atau dari host OPS untuk memastikan konektivitas):

```bash
export WA_URL=http://127.0.0.1:3001
export API_TOKEN=<sama dengan API_TOKEN di ops-notifier>

# 1. Liveness (tanpa auth)
curl -s "$WA_URL/health"
# {"ok":true}

# 2. Status layanan
curl -s -H "Authorization: Bearer $API_TOKEN" "$WA_URL/status"
# {"status":"telegram_only","lastSentAt":null}

# 3. Kirim notifikasi (tanpa field "to")
curl -s -X POST "$WA_URL/send" \
  -H "Authorization: Bearer $API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"ticketId":"TEST-OPS-001","message":"🎫 Tes integrasi OPS\nJudul: Uji coba notifikasi Telegram"}'
# 200 {"status":"sent","channel":"telegram","messageId":"...","sentAt":"..."}

# 4. Kirim ulang body yang sama persis -> tidak ada pesan kedua di Telegram
# 200 {..., "duplicate": true}

# 5. Kirim ke topic Telegram tertentu (threadId = ID topic, lihat §4.8)
#    Ganti 12345 dengan ID topic hasil link pesan: https://t.me/c/<chat_id>/12345/<message_id>
curl -s -X POST "$WA_URL/send" \
  -H "Authorization: Bearer $API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"ticketId":"TEST-OPS-TOPIC-001","message":"🎫 TIKET BARU\nJudul: Uji coba topic Telegram","threadId":12345}'
# 200 {"status":"sent","channel":"telegram","messageId":"...","sentAt":"..."}
#    -> pesan muncul di topic 12345; response sama bentuknya dengan tanpa threadId.
#    Kirim ulang body yang sama persis -> 200 {..., "duplicate": true}
#    threadId sama + pesan sama ke threadId lain (mis. 67890) -> dikirim ke topic itu.

# 6. Uji validasi threadId tidak valid -> 400
curl -s -X POST "$WA_URL/send" \
  -H "Authorization: Bearer $API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"ticketId":"TEST-OPS-002","message":"Tes","threadId":"abc"}'
# {"error":"invalid_request","issues":[{"path":"threadId","message":"threadId must be a positive integer"}]}

# 7. Uji validasi (message kosong -> 400)
curl -s -X POST "$WA_URL/send" \
  -H "Authorization: Bearer $API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"ticketId":"TEST-OPS-003","message":"   "}'

# 8. Uji auth (tanpa token -> 401)
curl -s -o /dev/null -w '%{http_code}\n' "$WA_URL/status"

# 9. Endpoint yang tidak berlaku di Telegram-only
curl -s -H "Authorization: Bearer $API_TOKEN" "$WA_URL/qr"      # 409 qr_not_available
curl -s -H "Authorization: Bearer $API_TOKEN" "$WA_URL/groups"  # 503 whatsapp_disabled
```

---

*Dokumen ini menjelaskan kontrak API untuk pemakaian Telegram-only. Untuk operasional ops-notifier (instalasi, mode WhatsApp/pairing, deploy PM2/Docker, keputusan desain), lihat `README.md` di repo ops-notifier.*
