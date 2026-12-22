# Dokumentasi API ops-notifier — Panduan Integrasi OPS Next.js

> **Untuk:** tim/proyek **OPS Next.js** yang mengirim notifikasi tiket ke teknisi.
> **Mode layanan:**
> - `TELEGRAM_ONLY=true` — WhatsApp dinonaktifkan total; Telegram adalah satu-satunya channel (opsional ke topic tertentu via `threadId`, tombol via `button`). `channel="whatsapp"` ditolak `400`.
> - `TELEGRAM_ONLY=false` — routing eksplisit per request lewat `channel`:
>   - `channel="both"` / tidak diisi (default, kompatibel mundur): WhatsApp (1–10 JID via `to`) + mirror/log + fallback Telegram jika kredensial Telegram diisi.
>   - `channel="whatsapp"`: HANYA WhatsApp (tanpa Telegram mirror/fallback walau kredensial Telegram diisi; fallback `"disabled"`).
>   - `channel="telegram"`: HANYA Telegram (skip seluruh fase WhatsApp; tidak butuh `to`; memakai `threadId`/`button`; jika kredensial Telegram kosong → `503 telegram_disabled`).
>
> **Versi service:** ops-notifier 1.0.0 · **Versi dokumen:** 1.4 (channel routing eksplisit + `telegram_disabled`, Telegram mirror/log di mode WhatsApp, kedua mode, multi-target WhatsApp, `button`)
> **Base URL default:** `http://127.0.0.1:3001` (hanya loopback VPS; tidak terbuka ke internet)

Dokumen ini berdiri sendiri dan menjelaskan seluruh kontrak HTTP yang dibutuhkan OPS. Dokumentasi operasional ops-notifier (instalasi, pairing QR, deploy PM2/Docker, keputusan desain) ada di `README.md` repo ops-notifier.

---

## Daftar isi

1. [Ringkasan cepat (TL;DR)](#1-ringkasan-cepat-tldr)
2. [Alur satu request `POST /send`](#2-alur-satu-request-post-send)
3. [Aturan umum: auth, format, rate limit, error lintas-endpoint](#3-aturan-umum)
4. [`POST /send` — kirim notifikasi](#4-post-send--kirim-notifikasi)
5. [Idempotency: aturan dan pola pemakaian](#5-idempotency)
6. [`GET /status`](#6-get-status)
7. [`GET /health`](#7-get-health)
8. [Endpoint `/qr` & `/groups`](#8-endpoint-qr--groups)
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
| `POST /send`   | Bearer     | **Ya (utama)**            | Kirim satu notifikasi ke Telegram (opsional topic via `threadId`, tombol via `button`) atau grup WhatsApp (1–10 JID via `to`), sinkron |
| `GET /status`  | Bearer     | Ya                        | Cek mode layanan (`telegram_only` / status WhatsApp) & `lastSentAt` |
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
2. `POST /send` dengan body `{ "ticketId": "...", "message": "..." }` (mode Telegram-only) atau tambahkan `to` (string/array JID), `channel` (`"whatsapp" | "telegram" | "both"`, default `"both"`), dan/atau `threadId`, `button` sesuai kebutuhan, header `Authorization: Bearer <token>`, dan timeout fetch = `SEND_TIMEOUT_MS + 6000 ms`.
3. Sukses → HTTP `200`:
   - Satu target: `{ status:"sent", channel:"telegram"|"whatsapp", messageId, sentAt }` (plus `duplicate:true` bila replay).
   - Multi-target WhatsApp (channel `whatsapp`/`both`): `{ status:"sent", channel:"whatsapp", results:[{ to, status:"sent", messageId, sentAt, ... }], }` — lihat [§4.9](#49-multi-target-whatsapp-to-array--default_group_jids).
   - Di mode WhatsApp dengan channel `both`/kosong dan Telegram dikonfigurasi, response sukses juga menyertakan field `telegram: "sent" | "duplicate" | "failed"` (hasil mirror/log Telegram). Jika `telegram:"failed"`, WhatsApp tetap terkirim; payload sama boleh diulang untuk mencoba mirror lagi. Channel `whatsapp` tidak menyertakan field ini.
4. Sebagian target gagal (khusus multi-target channel `whatsapp`/`both`) → HTTP `207` dengan `status:"partial"`, `results[]`, dan `fallback`; semua target gagal → HTTP `502`/`503`/`504` dengan `status:"failed"`, `error`, `fallback` (plus `results[]` untuk multi-target). Di channel `both`, Telegram mirror/fallback tetap menerima pesan sekali per request; di channel `whatsapp` fallback selalu `"disabled"` dan Telegram tidak disentuh; di channel `telegram` dengan kredensial kosong → `503 telegram_disabled` fallback `"disabled"`. Jangan pernah menganggap `failed`/`partial` sebagai sukses penuh; keputusan retry/tampilan ada di OPS.
5. Kirim ulang selalu memakai **`ticketId` dan teks `message` yang sama persis** agar aman terhadap duplikat (idempotency 24 jam; di WhatsApp JID target juga bagian dari key).
6. **Update perkembangan tiket** (fitur edit pesan tidak tersedia): panggil `POST /send` lagi dengan **`ticketId` yang sama** dan teks yang berbeda + penanda revisi deterministik → terkirim sebagai **pesan baru**; pesan lama tetap ada. Detail: [§5.4](#54-pola-update-perkembangan-tiket-tanpa-fitur-edit-pesan).
7. **Topic/thread Telegram (opsional):** tambahkan `"threadId": 12345` (integer positif atau string digit `"12345"`) untuk mengirim ke topic tertentu di supergroup yang Topics-nya aktif. Tanpa `threadId`, perilaku persis seperti sebelumnya (masuk ke chat utama). Berlaku untuk semua pengiriman Telegram: channel utama mode Telegram-only, `channel="telegram"`, maupun mirror Telegram di channel `both`; pengiriman WhatsApp mengabaikannya. Detail: [§4.8](#48-mengirim-ke-topicthread-telegram-threadid).
8. **Tombol inline Telegram (opsional):** tambahkan `"button": {"text":"Lihat Tiket","url":"https://..."}`. Berlaku untuk semua pengiriman Telegram (mode Telegram-only, `channel="telegram"`, mirror channel `both`); pengiriman WhatsApp mengabaikannya. Detail: [§4.10](#410-tombol-inline-telegram-button).
9. **Routing channel eksplisit (`channel`, opsional, default `"both"`):** di mode WhatsApp (`TELEGRAM_ONLY=false`), `channel:"whatsapp"` = hanya WhatsApp, `channel:"telegram"` = hanya Telegram (tidak butuh `to`), `channel:"both"`/kosong = perilaku mirror+fallback sebelumnya. Di mode Telegram-only `channel:"whatsapp"` ditolak `400`. Detail: [§4.11](#411-routing-channel-channel).

---

## 2. Alur satu request `POST /send`

### Mode Telegram-only (`TELEGRAM_ONLY=true`)

```
OPS Next.js ──POST /send {ticketId, message, threadId?, button?}──▶ ops-notifier (Express, 127.0.0.1:3001)
                                                  │
                                    1. Cek Authorization: Bearer   ── salah ─▶ 401 unauthorized
                                    2. Rate limit per IP           ── lewat ─▶ 429 rate_limited
                                    3. Parse JSON (maks 100kb)     ── rusak ─▶ 400 invalid_json / 413
                                    4. Validasi zod body           ── salah ─▶ 400 invalid_request
                                       (threadId: integer positif / string digit; kosong = tanpa topic;
                                        channel: "whatsapp" ditolak 400 di mode ini; kosong/"telegram"/"both" = Telegram)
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

### Mode WhatsApp (`TELEGRAM_ONLY=false`)

```
OPS Next.js ──POST /send {ticketId?, message, channel?: "whatsapp"|"telegram"|"both", to?: string|string[]}──▶ ops-notifier
  1. Validasi auth/rate limit/body (channel default "both"; to = 1..10 JID grup unik untuk channel whatsapp/both)
  2. Routing channel:
     - channel="telegram" -> HANYA Telegram (skip semua fase WhatsApp; tidak butuh to;
       threadId/button dipakai; idempotency Telegram dipakai bersama mirror "both";
       kredensial Telegram kosong -> 503 telegram_disabled fallback disabled)
     - channel="whatsapp" -> HANYA WhatsApp (tanpa Telegram mirror/fallback; fallback "disabled";
       tidak menyentuh cache/idempotency Telegram)
     - channel="both"/kosong -> perilaku default: WhatsApp + Telegram mirror/fallback
  3. (channel whatsapp/both) Idempotency per target: ticketId + SHA-256(message) + JID target (TTL 24 jam)
  4. (channel whatsapp/both) Antrean mutex FIFO; tiap target berurutan (budget SEND_TIMEOUT_MS bersama):
     jeda MIN_GAP_MS -> composing 1-2 dtk -> sendMessage -> tunggu ACK server
     gagal sementara -> retry 1-2 dtk (maks. MAX_RETRIES) selama budget cukup
  5. Simpan idempotency hanya untuk target yang sukses
  6. (channel both, jika BOT_TOKEN + CHAT_ID diisi) Telegram sinkron: pesan yang sama dikirim
     SEKALI per request ke TELEGRAM_CHAT_ID (threadId/button diteruskan, idempotency mirror
     24 jam) — baik saat WhatsApp sukses maupun gagal; timeout 5 detik, tanpa retry
  7. Response:
     - channel="telegram": 200 {status:"sent",channel:"telegram",messageId,sentAt,duplicate?}
       | 502 send_error / 504 send_timeout {status:"failed",error,fallback:"telegram_failed"}
       | 503 {status:"failed",error:"telegram_disabled",fallback:"disabled"}
     - channel="whatsapp"/default, 1 target efektif: bentuk lama
       {status:"sent",channel:"whatsapp",messageId,sentAt} (+ telegram field hanya channel both)
       atau {status:"failed",error,fallback} (502/503/504; fallback "disabled" untuk channel whatsapp)
     - channel="whatsapp"/both, >1 target: 200 {status:"sent",results[],telegram?}
       | 207 {status:"partial",results[],fallback}
       | 502/503/504 {status:"failed",error,fallback,results[]}
```

WhatsApp ON + Telegram ON terjadi saat `TELEGRAM_ONLY=false` dan channel default/"both" dengan kredensial Telegram diisi: Telegram menerima **semua** notifikasi mirror (bukan hanya saat WhatsApp gagal). `channel="whatsapp"` mematikan Telegram sepenuhnya untuk request itu; `channel="telegram"` hanya mengirim Telegram tanpa menyentuh WhatsApp. Detail lengkap channel routing ada di [§4.11](#411-routing-channel-channel); multi-target di [§4.9](#49-multi-target-whatsapp-to-array--default_group_jids). Status `GET /status` di mode ini mengikuti koneksi WhatsApp: `connected`, `connecting`, `needs_qr`, atau `logged_out` ([§6](#6-get-status)).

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
| `channel`  | `"whatsapp"` \| `"telegram"` \| `"both"` | tidak | **Routing channel (default `"both"`).** Di mode WhatsApp: `"whatsapp"` = hanya WhatsApp (tanpa Telegram mirror/fallback; fallback `"disabled"`), `"telegram"` = hanya Telegram (skip fase WhatsApp; tidak butuh `to`; kredensial Telegram kosong → `503 telegram_disabled`), `"both"`/kosong = perilaku lama (WhatsApp + mirror/fallback Telegram). Di mode Telegram-only: kosong/`"telegram"`/`"both"` = Telegram, `"whatsapp"` → `400`. Nilai lain → `400`. Lihat [§4.11](#411-routing-channel-channel). |
| `message`  | string           | **ya** | 1–65.536 karakter; tidak boleh kosong/hanya spasi. **Tidak di-trim** (spasi & newline dipertahankan apa adanya). |
| `ticketId` | string           | tidak | Setelah trim: 1–128 karakter; tidak boleh mengandung karakter kontrol (termasuk NUL). Kosong/`""` dianggap tidak dikirim. Dipakai untuk idempotency 24 jam. |
| `threadId` | integer \| string digit | tidak | **Opsional — topic/thread Telegram.** Integer positif (mis. `12345`) atau string digit positif (mis. `"12345"`), dinormalisasi menjadi integer. Kosong/`null`/`""` = tidak dikirim `message_thread_id` (perilaku lama). Nilai tidak valid → `400`. Dipakai untuk pengiriman Telegram: channel utama di mode Telegram-only maupun mirror Telegram di mode WhatsApp; pengiriman WhatsApp mengabaikannya. Lihat [§4.8](#48-mengirim-ke-topicthread-telegram-threadid). |
| `button`   | object `{text,url}` | tidak | **Opsional — tombol inline URL Telegram.** `text` 1–64 karakter (tidak kosong), `url` URL `http(s)` valid maksimal 2048 karakter. Dikirim sebagai `reply_markup.inline_keyboard` satu tombol. Dipakai untuk Telegram (channel utama mode Telegram-only maupun mirror Telegram di mode WhatsApp); pengiriman WhatsApp mengabaikannya. `button` juga ikut menentukan key idempotency Telegram. |
| `to`       | string \| string[] | tidak | **Hanya untuk mode WhatsApp dengan channel `"whatsapp"`/`"both"`; diabaikan di mode Telegram-only dan channel `"telegram"`.** Satu JID grup valid (`^[0-9]+(-[0-9]+)?@g\.us$`) atau array 1–10 JID grup **unik** (duplikat/kosong/>10/JID invalid → `400`). Jika tidak dikirim, dipakai `DEFAULT_GROUP_JIDS` (comma-separated di `.env` ops-notifier) atau `DEFAULT_GROUP_JID`. `to` eksplisit selalu menggantikan default. Sebaiknya jangan dikirim di mode Telegram-only. |

Catatan penting:

- **`message` adalah teks final yang tampil di Telegram.** ops-notifier mengirimkannya apa adanya sebagai `text` ke Bot API (tanpa `parse_mode`), dengan `disable_web_page_preview: true`. Artinya: **format Markdown/HTML Telegram tidak dirender** dan sintaks WhatsApp seperti `*tebal*` akan muncul literal sebagai bintang. Gunakan teks polos + emoji + newline.
- Jika `message` > 4.096 karakter, ops-notifier memotongnya menjadi 4.095 karakter pertama + `…` (batas Telegram). Idempotency tetap memakai teks asli sebelum dipotong. Usahakan pesan tiket < 4.096 karakter agar tidak terpotong.
- `message` boleh berisi newline (`\n`) dan emoji.
- `threadId` hanya memengaruhi pengiriman Telegram (dan key idempotency). Field ini **tidak** mengubah `message`, tidak mengubah bentuk response, dan tidak wajib diisi — klien lama yang tidak mengirimnya tetap berjalan sama persis.
- `to` hanya berlaku di mode WhatsApp dengan channel `"whatsapp"`/`"both"`. Di mode Telegram-only atau `channel:"telegram"` jangan dikirim (nilainya tetap divalidasi bila ada, termasuk array, tetapi tidak dipakai).
- `channel` kosong/string kosong dianggap tidak dikirim (default `"both"`). `channel:"both"` dan request tanpa `channel` identik.
- `button` menghasilkan tombol inline di bawah pesan: `{ "text": "Lihat Tiket", "url": "https://ops.example.com/dashboard/tickets/..." }`. Tanpa `button`, payload Telegram sama persis seperti sebelumnya. Error 400 memakai `path: "button.text"` atau `path: "button.url"`. Berlaku untuk semua pengiriman Telegram (Telegram-only, channel `"telegram"`, maupun mirror channel `"both"`).
- `threadId` dan `button` tidak dikirim/berpengaruh ke chat WhatsApp; keduanya hanya memengaruhi sisi Telegram (termasuk key idempotency Telegram).
- `message` **tidak di-trim** (spasi/newline dipertahankan); `ticketId`, `to`, dan string digit `threadId` di-trim.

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

> Untuk **multi-target WhatsApp**, response sukses berbentuk `200 { status:"sent", channel:"whatsapp", results:[{ to, status:"sent", channel:"whatsapp", messageId, sentAt, duplicate? }], telegram? }`. Lihat [§4.9](#49-multi-target-whatsapp-to-array--default_group_jids).

> **Mode WhatsApp dengan Telegram dikonfigurasi:** response sukses (`status:"sent"`) menyertakan field tambahan `telegram: "sent" | "duplicate" | "failed"` — hasil mirror/log Telegram. Field `telegram` tidak ada bila kredensial Telegram kosong. Jika `telegram:"failed"`, pengiriman WhatsApp tetap sukses (`200`); kirim ulang payload yang sama untuk mengulang mirror (WhatsApp akan `duplicate: true`, mirror dicoba lagi). Saat WhatsApp gagal, hasil Telegram ada di `fallback` (lihat §4.3).

### 4.3 Response gagal — HTTP `502` / `504` / `503`

**Mode Telegram-only** (`TELEGRAM_ONLY=true`) — hanya `502` / `504`:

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

**Mode WhatsApp** (`TELEGRAM_ONLY=false`):

| HTTP  | `error`                 | Kapan terjadi                                                                                          | `fallback`                                         |
| ----- | ----------------------- | ------------------------------------------------------------------------------------------------------ | -------------------------------------------------- |
| `502` | `send_error`            | WhatsApp menolak pesan (NACK/4xx permanen) atau percobaan kirim gagal setelah retry habis               | `telegram_sent` \| `telegram_failed` \| `disabled` (channel `both`); `disabled` (channel `whatsapp`) |
| `503` | `whatsapp_disconnected` | Status WhatsApp bukan `connected` (gagal cepat tanpa antre) atau koneksi putus saat menunggu ACK        | idem                                               |
| `504` | `send_timeout`          | `SEND_TIMEOUT_MS` habis saat antre, `MIN_GAP_MS`, composing, menunggu ACK, atau jatah retry tidak cukup | idem                                               |
| `503` | `telegram_disabled`     | `channel:"telegram"` diminta tetapi `TELEGRAM_BOT_TOKEN`/`TELEGRAM_CHAT_ID` kosong                       | selalu `disabled`; tidak ada pengiriman            |
| `207` | *(lihat §4.11)*         | **Khusus multi-target channel `whatsapp`/`both`:** sebagian target sukses → `status:"partial"`, `results[]`, `fallback` | `telegram_sent` \| `telegram_failed` \| `disabled` |

`fallback` menunjukkan hasil Telegram saat pengiriman WhatsApp gagal/tidak lengkap. Di mode WhatsApp dengan Telegram dikonfigurasi, Telegram **selalu** menerima pesan sekali per request (mirror/log), jadi `fallback` adalah hasil pengiriman Telegram tersebut: `telegram_sent` (terkirim/duplikat log sebelumnya), `telegram_failed` (gagal), `disabled` (kredensial Telegram kosong). **Status HTTP tetap gagal/parsial** untuk channel WhatsApp. Untuk multi-target lihat [§4.9](#49-multi-target-whatsapp-to-array--default_group_jids).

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

`issues` berisi daftar `{ path, message }` (bisa lebih dari satu; mis. `message` kosong **dan** `threadId` invalid akan menghasilkan dua issue). Penyebab umum: `message` tidak ada / kosong / hanya spasi / bukan string / > 65.536 karakter; `ticketId` > 128 karakter, bukan string, atau mengandung karakter kontrol; `threadId` bukan bilangan bulat positif (lihat [§4.8](#48-mengirim-ke-topicthread-telegram-threadid)); `channel` bukan `"whatsapp"`/`"telegram"`/`"both"` (nilai lain → issue path `channel`), atau `channel:"whatsapp"` dikirim saat `TELEGRAM_ONLY=true` (issue `{ path:"channel", message:"channel \"whatsapp\" is not available when TELEGRAM_ONLY=true" }`); `to` bukan string/array JID grup valid, array kosong, >10 JID, ada JID duplikat, atau elemen invalid (path mis. `to` atau `to.0`) — untuk channel `telegram`/mode Telegram-only `to` tidak diwajibkan; `button` kurang dari 2 field / `text` kosong atau >64 karakter / `url` bukan URL `http(s)` valid (path `button.text`/`button.url`); body tidak dikirim sebagai JSON (`path: "(body)"`). Input salah **tidak pernah** dikirim ke WhatsApp/Telegram dan **tidak** di-cache.

### 4.5 Tabel keputusan untuk OPS Next.js

| Hasil yang diterima OPS                                                          | Arti                                                                                       | Tindakan yang disarankan                                                                                              |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| `200` satu target, `duplicate` tidak ada / bukan `true`                           | Pesan **terkirim** ke Telegram atau grup WhatsApp                                          | Tandai notifikasi tiket terkirim; simpan `messageId` & `sentAt`; tampilkan "Terkirim"                                |
| `200` (satu target) atau `200` multi-target `results[]`, `duplicate: true`        | Notifikasi yang sama **sudah pernah sukses** ≤ 24 jam lalu; tidak dikirim ulang. Di multi-target `duplicate: true` ada per item `results[]` | Perlakukan sebagai sukses; tampilkan "Sudah dikirim sebelumnya" (pakai `sentAt` pertama)                              |
| `200`, `status:"sent"`, ada `results[]` (mode WhatsApp)                            | **Semua target** multi-target sukses                                                       | Tandai sukses; simpan/inspeksi `results[]` per JID                                                                     |
| `200`, `status:"sent"`, `telegram:"failed"` (mode WhatsApp, Telegram dikonfigurasi) | WhatsApp **terkirim**, tetapi mirror/log ke Telegram gagal (timeout/4xx/5xx)                 | WhatsApp sudah sukses — jangan tandai gagal pengiriman teknisi. Catat/log bahwa mirror Telegram gagal; jika log Telegram wajib lengkap, ulangi payload yang sama (WhatsApp akan `duplicate:true`, Telegram mirror dicoba lagi) |
| `200`, `status:"sent"`, `telegram:"duplicate"`                                    | WhatsApp sukses/duplikat dan pesan ini **sudah pernah** tercatat di mirror Telegram ≤ 24 jam | Tidak ada aksi; mirror tidak dikirim ulang                                                                             |
| `207`, `status:"partial"`, ada `results[]` + `fallback` (mode WhatsApp)            | **Sebagian target** sukses, sebagian gagal; Telegram mirror/fallback (bila aktif) sudah dikirim sekali | Jangan tandai semua sukses. Tandai gagal/parsial + tampilkan detail `results[]`; tombol "Kirim ulang" aman (target yang sudah sukses akan `duplicate: true`, mirror Telegram tidak dobel) |
| `502 send_error`                                                                  | **Tidak terkirim** (single) / semua target gagal (multi). Telegram menolak permanen atau retry internal habis | Tandai gagal; tampilkan tombol "Kirim ulang"; catat `ticketId` + `error`. Jika sering terjadi, cek konfigurasi bot/chat (mode Telegram) atau WhatsApp (mode WA) |
| `503 whatsapp_disconnected` (hanya channel `whatsapp`/`both` di mode WhatsApp)    | WhatsApp tidak `connected` / putus saat menunggu ACK                                      | Tandai gagal; cek `GET /status` di ops-notifier; pada channel `both` mirror/fallback Telegram mungkin sudah mengirim (`fallback:"telegram_sent"`), pada channel `whatsapp` `fallback:"disabled"`. Tampilkan tombol "Kirim ulang" |
| `503 telegram_disabled` (channel `telegram` di mode WhatsApp)                      | Kredensial Telegram dikosongkan saat `channel:"telegram"` diminta; tidak ada pengiriman   | Jangan retry otomatis; beri tahu operator untuk mengisi `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID` lalu restart ops-notifier. Di aplikasi, gunakan `channel:"both"`/`"whatsapp"` sementara atau tangani error ini |
| `200 status:"sent"` untuk `channel:"telegram"`                                     | Pengiriman hanya ke Telegram (tanpa WhatsApp); `threadId`/`button` berlaku                  | Tandai sukses; `channel` bernilai `"telegram"`; replay payload sama → `duplicate: true`                                |
| `504 send_timeout`                                                                | **Tidak ada konfirmasi** dalam `SEND_TIMEOUT_MS`; bisa jadi sudah/belum terkirim           | Tandai "belum terkonfirmasi"; boleh kirim ulang memakai `ticketId` + pesan **sama** setelah jeda singkat              |
| `429 rate_limited`                                                                | Kuota request per IP habis sementara                                                       | Backoff (mis. tunggu 30–60 detik), lalu ulangi request yang sama                                                      |
| `401 unauthorized`                                                                | Token OPS salah / berbeda dengan `API_TOKEN` ops-notifier                                   | Jangan retry otomatis; perbaiki env; beri alert ke ops                                                                |
| `400 invalid_request` / `400 invalid_json` / `413 payload_too_large`              | Bug di payload OPS (mis. `message` kosong, `threadId` bukan bilangan bulat positif, `to` array invalid, pesan terlalu besar) | Jangan retry otomatis; perbaiki kode/payload; catat error. Di klien contoh menjadi `error: "invalid_request"` + `issues[]` |
| `invalid_request` (dari klien contoh)                                             | Sama dengan `400 invalid_request` di atas; `issues` berisi `{ path, message }`             | Tampilkan/log `issues` (mis. `threadId must be a positive integer`); jangan retry tanpa memperbaiki payload             |
| `partial_failure` (dari klien contoh)                                             | Response `207 partial` diterjemahkan klien; `results[]` berisi detail tiap target           | Tandai parsial; tampilkan `results`; retry payload sama untuk mengirim target yang belum sukses (yang sudah sukses `duplicate: true`) |
| `500 internal_error`                                                              | Error tak terduga di ops-notifier                                                           | Catat; retry terbatas dengan `ticketId` + pesan sama; cek log ops-notifier                                             |
| `fetch` reject: `TimeoutError`/`AbortError` (timeout klien)                       | ops-notifier belum menjawab dalam batas timeout klien; **mungkin masih memproses**           | Tunggu sebentar lalu ulangi dengan `ticketId` + pesan sama (bila pengiriman pertama ternyata sukses, jawabannya `duplicate: true`) |
| `fetch` reject: `network_error` (koneksi ditolak/putus)                           | ops-notifier tidak bisa dihubungi / koneksi terputus                                        | Tandai gagal sementara; cek `/health`; retry dengan `ticketId` + pesan sama setelah jeda                              |
| `config_error` (dari klien contoh: env OPS belum diisi)                           | `OPS_NOTIFIER_API_TOKEN` kosong                                                             | Perbaiki env Next.js                                                                                                  |
| `invalid_response` (dari klien contoh)                                            | Response bukan JSON kontrak ops-notifier (mis. halaman error proxy)                         | Anggap gagal; cek log & topologi jaringan                                                                             |

### 4.6 Waktu respons & timeout klien

- Respons normal: sekitar **0,2–1,5 detik** per target (latensi channel + antrean + sisa `MIN_GAP_MS` + composing 1–2 detik di mode WhatsApp). Multi-target WhatsApp memproses target **berurutan**, jadi waktu naik seiring jumlah target (tiap target menambah composing + gap + retry).
- Batas atas fase WhatsApp: **`SEND_TIMEOUT_MS`** (default `15000 ms`) dihitung sejak request masuk dan **dipakai bersama oleh semua target** dalam satu request. Semua tahap (antrean, jeda, composing, panggilan kirim, retry) dibatasi anggaran ini. Setelah fase WhatsApp, mirror/fallback Telegram (jika dikonfigurasi) dikirim sekali per request dengan timeout sendiri maksimal 5 detik (satu percobaan, tanpa retry internal).
- **Gunakan timeout fetch eksplisit** di Next.js: `SEND_TIMEOUT_MS + 6000 ms` (default `21.000 ms`), dan `cache: "no-store"`. Angka `+6000` menampung fase fallback Telegram hingga 5 detik.
- Untuk multi-target dengan banyak grup, pastikan `SEND_TIMEOUT_MS` cukup untuk `jumlah_target × (composing 1–2 dtk + gap 1,5 dtk + waktu kirim)` jika ingin semua target punya kesempatan; target yang belum sempat diproses akan dilaporkan `send_timeout` di `results[]` (HTTP `207` bila ada yang sudah sukses, `504` bila semua gagal).
- `channel:"telegram"` melewati seluruh fase WhatsApp (tanpa composing/gap/ACK) dan memakai pipeline Telegram (retry internal dalam `SEND_TIMEOUT_MS`); `SEND_TIMEOUT_MS + 6000` tetap aman. `channel:"whatsapp"` melewati mirror/fallback Telegram (tanpa tambahan 5 detik).
- Jangan menunggu tanpa batas: bila OPS memutus koneksi lebih awal daripada ops-notifier, ops-notifier bisa tetap menyelesaikan pengiriman (dan mencatat idempotency) sementara OPS menganggapnya gagal. Dengan timeout `SEND_TIMEOUT_MS + 6000`, hal ini tidak terjadi.
- Di Route Handler / Server Action Next.js: **`await` hasilnya** sebelum merespons user; jangan fire-and-forget.

### 4.7 Retry internal yang dilakukan ops-notifier

**Mode Telegram-only** — OPS cukup memanggil `POST /send` **satu kali**; ops-notifier sudah menangani retry di dalamnya:

| Aspek                | Perilaku (default)                                                                                   |
| -------------------- | ---------------------------------------------------------------------------------------------------- |
| Yang di-retry        | Error jaringan, timeout request, HTTP `429`, HTTP `5xx` dari Telegram Bot API                         |
| Yang tidak di-retry  | HTTP `4xx` lain dari Telegram (token salah, chat tidak ditemukan, bot diblokir) — langsung `502 send_error` |
| Jumlah percobaan     | 1 percobaan awal + maksimal `MAX_RETRIES` (default `2`) = maksimal **3** percobaan                    |
| Jeda antar retry     | Acak **1–2 detik**, dan minimal sisa `MIN_GAP_MS` (default `1500 ms`) sejak percobaan sebelumnya      |
| Timeout per percobaan| `min(sisa waktu request, 5 detik)` — Bot API request tidak pernah menggantung lebih dari 5 detik      |
| Batas total          | `SEND_TIMEOUT_MS`; jika retry berikutnya tidak akan selesai sebelum batas waktu → berhenti dan `504` |

**Mode WhatsApp** — sama-sama satu panggilan dari OPS, dengan perilaku internal:

| Aspek                 | Perilaku (default)                                                                                         |
| --------------------- | ---------------------------------------------------------------------------------------------------------- |
| Yang di-retry         | Error sementara WhatsApp / timeout ACK server / jaringan; maks `MAX_RETRIES` (default `2`) = maks 3 percobaan per target |
| Yang tidak di-retry   | NACK server / penolakan permanen (4xx), atau koneksi yang sudah tidak `connected` (langsung gagal)          |
| Jeda antar retry      | Acak **1–2 detik**, dan minimal sisa `MIN_GAP_MS` sejak percobaan sebelumnya                              |
| Timeout per percobaan | Sisa waktu request (`SEND_TIMEOUT_MS`), termasuk menunggu ACK server WhatsApp                              |
| Antar target          | Target diproses berurutan; tiap target punya composing + gap + retry sendiri, berbagi budget waktu request  |
| Telegram mirror       | Hanya channel `both`/default: jika kredensial Telegram diisi, teks yang sama dikirim **selalu** sekali per request setelah fase WhatsApp (bukan per target), baik WhatsApp sukses maupun gagal; timeout 5 detik, tanpa retry internal; idempotency mirror 24 jam (`ticketId + pesan + threadId + button`). Channel `whatsapp` tidak menjalankannya. |
| Channel `telegram`    | Di mode WhatsApp: skip seluruh fase WhatsApp, kirim hanya lewat pipeline Telegram (retry internal s.d. `MAX_RETRIES`, jeda 1–2 dtk + `MIN_GAP_MS`, budget `SEND_TIMEOUT_MS`, `threadId`/`button`, idempotency Telegram dipakai bersama mirror `both`). Kredensial kosong → langsung `503 telegram_disabled` fallback `disabled`. |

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

**Mode WhatsApp (`TELEGRAM_ONLY=false`):** `threadId` dan `button` divalidasi sama persis (nilai invalid → `400`). Keduanya tidak memengaruhi pengiriman WhatsApp, tetapi diteruskan ke **pengiriman Telegram**: pada `channel:"telegram"` (hanya Telegram) maupun mirror Telegram di `channel:"both"`/default (jika kredensial Telegram diisi), sehingga pesan masuk ke topic yang dimaksud dan/atau memakai tombol inline. Pada `channel:"whatsapp"` keduanya diabaikan total. `threadId`/`button` juga menjadi komponen key idempotency Telegram; idempotency pengiriman WhatsApp tetap per JID target (`ticketId + pesan + JID target`).

**Kombinasi dengan update tiket:** `threadId` boleh berbeda per notifikasi (mis. tiket baru ke topic "Tiket Baru", update ke topic "Aktivitas Teknisi"). Karena `threadId` ikut menentukan key, aturan update di [§5.4](#54-pola-update-perkembangan-tiket-tanpa-fitur-edit-pesan) tetap berlaku per topic: `ticketId` sama + teks update berbeda + topic yang sama/berbeda akan terkirim sebagai pesan baru; replay kombinasi yang sama persis → `duplicate: true`.

### 4.9 Multi-target WhatsApp (`to` array / `DEFAULT_GROUP_JIDS`)

Berlaku di mode WhatsApp (`TELEGRAM_ONLY=false`) untuk `channel` `"whatsapp"`/`"both"`/kosong (pada `channel:"telegram"` `to` diabaikan dan response selalu single Telegram). Satu `POST /send` bisa dikirim ke **1–10 grup WhatsApp** sekaligus.

- `to` boleh berupa **string** (satu JID) atau **array string** (1–10 JID `...@g.us`, harus unik; duplikat/kosong/>10/JID invalid → `400 invalid_request`).
- Jika `to` tidak dikirim: dipakai `DEFAULT_GROUP_JIDS` di `.env` ops-notifier (comma-separated, maks. 10, unik), atau `DEFAULT_GROUP_JID` (satu grup lama) bila `DEFAULT_GROUP_JIDS` tidak diisi. `to` eksplisit selalu menggantikan default.
- Jika target efektif **1** (termasuk `to: ["satu-jid"]`): bentuk response **lama** dipertahankan (`200 { status:"sent", channel:"whatsapp", messageId, sentAt }` atau `failed` biasa) — tanpa `results`.
- Jika target efektif **>1**: response memakai `results[]` per target (lihat di bawah).
- Semua target diproses **berurutan** dalam satu request, bukan paralel: request memegang mutex, setiap target kena `MIN_GAP_MS` dan presence `composing` sendiri, dan seluruh batch berbagi anggaran `SEND_TIMEOUT_MS`. Target yang belum sempat diproses saat anggaran habis dilaporkan gagal `send_timeout`.
- **Idempotency per target**: key = `ticketId` + `SHA-256(message)` + JID target (TTL 24 jam). Tiket/pesan sama ke dua grup berbeda = dua key → keduanya terkirim. Replay request yang sama → tiap target yang sudah sukses mengembalikan `duplicate: true` (tidak dikirim ulang).
- **Telegram mirror/log + fallback sekali per request** (hanya channel `both`/default): jika kredensial Telegram diisi, teks `message` dikirim **sekali per request** (bukan per target) ke `TELEGRAM_CHAT_ID` setelah fase WhatsApp — baik saat semua target sukses, parsial, maupun gagal — dengan `threadId`/`button` diteruskan dan timeout 5 detik. Pada response sukses (`200`) hasilnya ada di field `telegram: "sent" | "duplicate" | "failed"`; pada `207`/`failed` hasilnya ada di `fallback` (`telegram_sent` / `telegram_failed` / `disabled`) dan disalin ke tiap item target gagal. Channel `whatsapp` tidak menjalankan mirror ini.
- Di mode Telegram-only dan `channel:"telegram"`/`"whatsapp"` sesuai aturannya, `to` diabaikan; Telegram tetap satu chat + satu `threadId` per request.

**Request:**

```bash
curl -s -X POST "$OPS_NOTIFIER_URL/send" \
  -H "Authorization: Bearer $OPS_NOTIFIER_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"to":["120363012345678901@g.us","120363098765432109@g.us"],"ticketId":"T-1042","message":"🎫 Tiket baru #1042"}'
```

**Semua target sukses — HTTP `200`:**

```json
{
  "status": "sent",
  "channel": "whatsapp",
  "telegram": "sent",
  "results": [
    { "to": "120363012345678901@g.us", "status": "sent", "channel": "whatsapp", "messageId": "MSG-A", "sentAt": "2026-12-21T04:15:02.418Z" },
    { "to": "120363098765432109@g.us", "status": "sent", "channel": "whatsapp", "messageId": "MSG-B", "sentAt": "2026-12-21T04:15:06.120Z" }
  ]
}
```

`telegram` hanya muncul bila kredensial Telegram dikonfigurasi di ops-notifier. Replay semua target yang sudah sukses ≤ 24 jam → HTTP `200` dengan bentuk sama, setiap item `results[]` ditambah `"duplicate": true` dan `telegram: "duplicate"` (mirror tidak dikirim ulang); WhatsApp dan Telegram tidak dipanggil lagi.

**Sebagian sukses, sebagian gagal — HTTP `207`:**

```json
{
  "status": "partial",
  "channel": "whatsapp",
  "fallback": "telegram_sent",
  "results": [
    { "to": "120363012345678901@g.us", "status": "sent", "channel": "whatsapp", "messageId": "MSG-A", "sentAt": "2026-12-21T04:15:02.418Z" },
    { "to": "120363098765432109@g.us", "status": "failed", "error": "send_error", "fallback": "telegram_sent" }
  ]
}
```

- `207` **bukan** `status:"sent"` — klien harus memeriksa `status`/`results`, bukan hanya `response.ok`. Klien contoh memetakannya ke `ok:false, error:"partial_failure", results[]`.
- Retry aman: panggil ulang body yang sama persis. Target yang sudah sukses akan `duplicate: true` (tidak dikirim ulang), target yang gagal dicoba lagi, dan mirror Telegram tidak dikirim dobel (key mirror sama → `duplicate`).

**Semua target gagal — HTTP `502` / `503` / `504`:**

```json
{
  "status": "failed",
  "channel": "whatsapp",
  "error": "send_timeout",
  "fallback": "telegram_sent",
  "results": [
    { "to": "120363012345678901@g.us", "status": "failed", "error": "send_timeout", "fallback": "telegram_sent" },
    { "to": "120363098765432109@g.us", "status": "failed", "error": "send_timeout", "fallback": "telegram_sent" }
  ]
}
```

- HTTP mengikuti `error` utama: `502 send_error`, `503 whatsapp_disconnected`, `504 send_timeout`.
- Bila target gagal dengan error berbeda-beda, `error` utama dipilih dengan prioritas `send_timeout` > `send_error` > `whatsapp_disconnected`; detail tiap target ada di `results[].error`.
- Jika WhatsApp sedang tidak `connected`, seluruh target gagal cepat `503 whatsapp_disconnected` tanpa menunggu antrean/composing; mirror/fallback Telegram tetap dicoba sekali bila kredensial diisi.
- Jika `ticketId` tidak dikirim, tidak ada dedupe (semua target selalu dikirim).

### 4.10 Tombol inline Telegram (`button`)

Berlaku untuk semua pengiriman Telegram: channel utama di mode Telegram-only maupun mirror/log di mode WhatsApp (`TELEGRAM_ONLY=false` dengan kredensial Telegram diisi). Menambahkan satu tombol URL di bawah pesan:

```json
{
  "ticketId": "T-1042",
  "message": "🎫 TIKET BARU\nJudul: Printer lantai 2 macet",
  "threadId": 12345,
  "button": { "text": "Lihat Tiket", "url": "https://ops.example.com/tickets/T-1042" }
}
```

Aturan validasi (`400 invalid_request` bila salah):

| Field        | Aturan                                                                  |
| ------------ | ----------------------------------------------------------------------- |
| `button`     | object; `null`/string kosong dianggap tidak dikirim (tanpa tombol)      |
| `button.text`| string, di-trim, 1–64 karakter, tidak boleh kosong                      |
| `button.url` | string, di-trim, 1–2048 karakter, harus URL `http://` atau `https://` valid |

Tanpa `button`, payload Telegram identik dengan perilaku lama. Dengan `button`, Bot API menerima `reply_markup.inline_keyboard` berisi satu tombol tersebut. `button` ikut menjadi komponen key idempotency Telegram (channel utama mode Telegram-only maupun mirror Telegram di mode WhatsApp), sehingga pesan sama dengan tombol berbeda dianggap notifikasi berbeda; replay tombol+pesan+topic yang sama → `duplicate: true`. Bentuk response tidak berubah.

### 4.11 Routing channel (`channel`)

Field opsional `channel` di body `POST /send` menentukan channel yang benar-benar dipakai. Jika tidak dikirim / string kosong, nilainya **`"both"`** sehingga request lama berperilaku sama persis seperti sebelumnya.

| Mode ops-notifier | `channel` | Perilaku |
| ----------------- | --------- | -------- |
| `TELEGRAM_ONLY=true` | kosong / `"both"` / `"telegram"` | Kirim ke Telegram (channel utama) seperti biasa. `to` tidak diperlukan/diabaikan. |
| `TELEGRAM_ONLY=true` | `"whatsapp"` | **HTTP `400 invalid_request`**, issue `{ path:"channel", message:"channel \"whatsapp\" is not available when TELEGRAM_ONLY=true" }`. Tidak ada pengiriman. |
| `TELEGRAM_ONLY=false` (mode WhatsApp) | kosong / `"both"` | Perilaku lama v1.3: WhatsApp (1–10 target `to`/default) + mirror/log Telegram (jika kredensial Telegram diisi) + fallback Telegram saat WhatsApp gagal. |
| Mode WhatsApp | `"whatsapp"` | **Hanya WhatsApp** (1–10 target `to`/default). Telegram mirror/fallback **tidak dijalankan** walau kredensial Telegram diisi; cache/idempotency Telegram tidak disentuh. Response sukses **tanpa** field `telegram`; saat gagal `fallback: "disabled"`. |
| Mode WhatsApp | `"telegram"` | **Hanya Telegram**. Seluruh fase WhatsApp dilewati (tidak butuh `to`, tidak ada composing/gap/ACK WhatsApp). Memakai `threadId`/`button` dan pipeline Telegram (retry internal, budget `SEND_TIMEOUT_MS`). Kredensial Telegram kosong → HTTP `503 { status:"failed", error:"telegram_disabled", fallback:"disabled" }`. |

Nilai `channel` lain (mis. `"sms"`, angka, object) → `400 invalid_request` dengan issue pada `path: "channel"`.

**`to` hanya diperlukan untuk pengiriman WhatsApp** (`channel` `"whatsapp"`/`"both"` di mode WhatsApp). Pada `channel: "telegram"`, `to` tidak wajib dan tidak dipakai; response-nya single Telegram:

```json
// channel="telegram" sukses — HTTP 200 (duplicate: true bila replay)
{ "status": "sent", "channel": "telegram", "messageId": "4242", "sentAt": "2026-12-21T04:15:02.418Z" }

// channel="telegram" gagal kirim — HTTP 502 send_error / 504 send_timeout
{ "status": "failed", "error": "send_error", "fallback": "telegram_failed" }

// channel="telegram" tanpa kredensial Telegram — HTTP 503
{ "status": "failed", "error": "telegram_disabled", "fallback": "disabled" }
```

**`channel="whatsapp"`** selalu single/multi WhatsApp tanpa Telegram:

```json
// 1 target sukses — HTTP 200 (tanpa field "telegram")
{ "status": "sent", "channel": "whatsapp", "messageId": "MSG-1", "sentAt": "2026-12-21T04:15:02.418Z" }

// >1 target sukses — HTTP 200 (tanpa field "telegram")
{ "status": "sent", "channel": "whatsapp", "results": [ /* item per JID */ ] }

// gagal — HTTP 502/503/504; fallback selalu "disabled" (Telegram tidak dipanggil)
{ "status": "failed", "error": "send_timeout", "fallback": "disabled" }
```

**Idempotency per channel:**

- `channel="whatsapp"` memakai key WhatsApp `ticketId + SHA-256(message) + JID target` dan **tidak membaca/menulis** cache Telegram. `threadId`/`button` diabaikan untuk key WhatsApp.
- `channel="telegram"` memakai key Telegram `ticketId + SHA-256(message) + threadId + button` — **key yang sama** dengan mirror Telegram pada `channel="both"`. Jadi request `telegram` lalu `both` (atau sebaliknya) dengan payload sama tidak mengirim Telegram dua kali; replay mengembalikan `duplicate: true` / `telegram: "duplicate"`.
- `channel="both"` mempertahankan key WhatsApp per target + key mirror Telegram seperti v1.3.

Contoh curl channel:

```bash
# Hanya Telegram (tidak butuh to)
curl -s -X POST "$OPS_NOTIFIER_URL/send" \
  -H "Authorization: Bearer $OPS_NOTIFIER_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"ticketId":"T-1042:diambil","message":"🔔 PermataOps · Tiket Diambil","channel":"telegram","threadId":12345,"button":{"text":"Lihat Tiket","url":"https://ops.example.com/dashboard/tickets/T-1042"}}'

# Hanya WhatsApp (multi-target, tanpa Telegram)
curl -s -X POST "$OPS_NOTIFIER_URL/send" \
  -H "Authorization: Bearer $OPS_NOTIFIER_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"ticketId":"T-1042","message":"🎫 TIKET BARU","channel":"whatsapp","to":["120363012345678901@g.us","120363098765432109@g.us"]}'
```

---

## 5. Idempotency

Idempotency membuat pengiriman ulang notifikasi yang sama aman: tidak ada pesan kedua di Telegram.

### 5.1 Aturan

| Aspek               | Aturan                                                                                                       |
| ------------------- | ------------------------------------------------------------------------------------------------------------ |
| Key Telegram-only / mirror / `channel:"telegram"` | Tanpa `threadId`/`button`: `ticketId` + `SHA-256(message)`. Dengan `threadId` ditambah segmen `threadId`; dengan `button` ditambah hash `button`. Segmen dipisah byte NUL; `ticketId` tidak boleh mengandung karakter kontrol. Hash dihitung dari byte UTF-8 `message` **apa adanya**; `ticketId` sudah di-trim. |
| Key WhatsApp        | `ticketId` + `SHA-256(message)` + **JID target**. Target berbeda = key berbeda; pesan sama ke dua grup tetap terkirim ke keduanya. `threadId`/`button` tidak dipakai oleh pengiriman WhatsApp. Dipakai `channel:"whatsapp"` dan bagian WhatsApp `channel:"both"`. |
| Key Telegram        | `ticketId` + `SHA-256(message)` (+ `threadId` bila ada, + hash `button` bila ada) — sama untuk mode Telegram-only, `channel:"telegram"`, dan mirror Telegram pada `channel:"both"`. Replay yang sama tidak mengirim Telegram lagi. `channel:"whatsapp"` tidak membaca/menulis cache Telegram. Jika mirror `both` gagal (tidak di-cache), replay payload sama mengulang Telegram sambil WhatsApp `duplicate: true`. |
| `threadId` di key   | `threadId` (setelah dinormalisasi ke integer) ikut menjadi komponen key pengiriman Telegram (mode Telegram-only, `channel:"telegram"`, dan mirror `channel:"both"`). Topic berbeda = key berbeda; replay dengan `ticketId` + `message` + `threadId` yang sama = duplikat. Request tanpa `threadId` tetap memakai key lama. |
| Kapan disimpan      | **Hanya setelah pengiriman sukses.** Kegagalan (`502`/`503`/`504`/`400`/`429`/`5xx`) tidak pernah di-cache. Di multi-target WhatsApp, target yang sukses disimpan sendiri-sendiri walau target lain gagal (`207 partial`). Mirror Telegram menyimpan suksesnya sendiri (terpisah dari key WhatsApp). |
| TTL                 | **24 jam** sejak sukses. Setelah lewat, `ticketId` + pesan sama akan dikirim lagi.                             |
| Penyimpanan         | Memori proses (maks. 5.000 entri; entri tertua dievict bila penuh). **Hilang saat ops-notifier restart.**       |
| Response duplikat   | Single target: `200` dengan body sukses pertama + `"duplicate": true`. Multi-target: `200 { status:"sent", results:[...] }` dan item yang berasal dari cache punya `duplicate: true`. Channel tidak dipanggil untuk target duplikat. |
| Tanpa `ticketId`    | Tidak ada dedupe sama sekali — setiap request dikirim.                                                        |
| Pesan berbeda       | `ticketId` sama tetapi `message` berbeda (walau 1 karakter: spasi, newline, emoji, URL) = key berbeda = **dikirim sebagai notifikasi baru**. |
| Request bersamaan   | Dua request identik yang datang hampir bersamaan diproses berurutan: yang pertama mengirim, yang kedua menunggu lalu mendapat `duplicate: true` (bila yang pertama sukses) atau mencoba mengirim sendiri (bila yang pertama gagal). Multi-target memegang mutex untuk seluruh targetnya. |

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
| `button` berbeda pada `ticketId` + pesan + `threadId` sama (Telegram-only)| Key berbeda (hash button ikut) → dikirim sebagai pesan baru.                                     |
| Multi-target WhatsApp: `ticketId` + pesan sama ke `to:[A,B]`             | Dua key (per JID) → dikirim ke A dan B; `results[]` berisi dua item sukses.                     |
| Multi-target parsial (`A` sukses, `B` gagal) lalu retry body sama         | `A` → `duplicate: true` (tidak dikirim ulang); `B` dicoba lagi. Hasil bisa berubah jadi `200` semua sukses. Mirror Telegram tidak dikirim dobel. |
| Mode WhatsApp + Telegram: WA sukses lalu retry payload sama               | WA `duplicate: true`; mirror Telegram `telegram:"duplicate"` (tidak dikirim lagi). |
| Mode WhatsApp + Telegram: WA sukses, mirror Telegram gagal, lalu retry    | Response pertama `200 status:"sent", telegram:"failed"`; retry: WA `duplicate:true` (tidak dikirim ulang), mirror Telegram dicoba lagi → `telegram:"sent"`. |
| Mode WhatsApp + Telegram: dua grup berbeda, tiket+pesan sama              | WhatsApp mengirim ke keduanya (key per JID); mirror Telegram hanya satu kali (key Telegram sama) → request kedua `telegram:"duplicate"`. |
| `channel:"whatsapp"` lalu `channel:"telegram"` (payload/ticket sama)       | Cache terpisah: WhatsApp tidak menyentuh cache Telegram; request `telegram` mengirim ke Telegram (bukan duplikat). |
| `channel:"telegram"` lalu `channel:"both"` (ticket/pesan/thread/button sama) | Key Telegram sama → mirror `both` `telegram:"duplicate"`; WhatsApp tetap terkirim ke targetnya. |

### 5.3 Praktik terbaik di OPS

- Selalu kirim `ticketId` (string stabil milik tiket, mis. `"T-1042"` atau UUID tiket).
- Render `message` secara **deterministik dari data tiket yang tersimpan** — jangan sertakan waktu relatif (`"5 menit lalu"`), timestamp pembuatan pesan, atau nomor acak. Jika butuh waktu, gunakan waktu yang tersimpan di data tiket (mis. `createdAt` tiket).
- Untuk aksi yang berbeda pada tiket yang sama (mis. notifikasi tiket baru vs. pengingat), cukup bedakan teks pesannya — atau gunakan `ticketId` turunan (mis. `"T-1042:reminder"`).
- Pengiriman ulang manual (tombol "Kirim ulang") **wajib** memakai `ticketId` dan `message` yang sama persis dengan percobaan sebelumnya (termasuk `threadId` yang sama bila ada; di WhatsApp termasuk daftar `to` yang sama).
- `threadId` boleh berbeda antar jenis notifikasi, tetapi untuk satu notifikasi yang di-retry gunakan `threadId` yang sama agar replay dikenali sebagai duplikat. Simpan ID topic di env OPS (mis. `TELEGRAM_TOPIC_TIKET_BARU`), bukan dihitung ulang dari nama topic.
- Multi-target WhatsApp: array `to` boleh berurutan bebas; urutan item `results[]` mengikuti urutan target pada request. Untuk retry, kirim ulang payload yang sama agar target yang sudah sukses mendapat `duplicate: true`.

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
| `status`     | string         | `"telegram_only"` saat `TELEGRAM_ONLY=true`; di mode WhatsApp nilainya status koneksi WhatsApp (lihat tabel) |
| `lastSentAt` | string \| null | Waktu (ISO-8601) pengiriman sukses terakhir di proses ini (channel mana pun yang aktif); `null` bila belum ada atau setelah ops-notifier restart |

Nilai `status` di mode WhatsApp (`TELEGRAM_ONLY=false`):

| Status       | Arti                                                                                      | Yang perlu dilakukan                                            |
| ------------ | ----------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `connected`  | Socket terbuka dan siap mengirim                                                          | Tidak ada                                                       |
| `connecting` | Awal koneksi, reconnect dengan backoff, atau pairing berlangsung                          | Tunggu; cek log bila lama                                       |
| `needs_qr`   | WhatsApp meminta pairing; QR tersedia di `GET /qr`                                        | Scan QR (lihat README pairing)                                  |
| `logged_out` | Sesi berakhir permanen (401/403/411/440); tidak reconnect otomatis                        | Reset `auth_state`, restart, scan QR ulang                      |

Catatan:

- `lastSentAt` hanya diperbarui oleh pengiriman baru yang sukses; response `duplicate: true` tidak mengubahnya. Di multi-target, nilainya mengikuti pengiriman target terakhir yang sukses.
- Endpoint ini hanya membaca state di memori — **tidak** memanggil Telegram/WhatsApp, cepat (< 10 ms), dan tidak membuktikan bot/chat atau koneksi WhatsApp sedang sehat.
- `status: "telegram_only"` hanya muncul saat `TELEGRAM_ONLY=true`. Jika OPS melihat `connected`/`needs_qr`/`connecting`/`logged_out` padahal mengharapkan Telegram-only, laporkan ke pengelola ops-notifier.
- `lastSentAt` tidak membedakan mode: nilainya bisa berasal dari pengiriman Telegram (mode Telegram-only) atau WhatsApp (mode WhatsApp).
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

## 8. Endpoint `/qr` & `/groups`

Semua endpoint tetap ada dan terproteksi Bearer di kedua mode. OPS Next.js umumnya tidak perlu memanggilnya; endpoint ini untuk operator saat pairing/inspeksi.

### `GET /qr`

- Mode Telegram-only: selalu HTTP `409` `{ "status": "telegram_only", "error": "qr_not_available" }`.
- Mode WhatsApp: hanya saat status `needs_qr` mengembalikan HTTP `200`:
  ```json
  { "status": "needs_qr", "qr": "<payload QR>", "dataUrl": "data:image/png;base64,...", "updatedAt": "2026-12-21T03:52:40.066Z" }
  ```
  Status lain → HTTP `409` `{ "status": "<status>", "error": "qr_not_available" }`. `dataUrl` bisa `null` singkat saat QR baru dirender; QR berganti kira-kira tiap 20 detik.

### `GET /groups`

- Mode Telegram-only: HTTP `503` `{ "status": "telegram_only", "error": "whatsapp_disabled" }`.
- Mode WhatsApp: saat `connected` mengembalikan HTTP `200` `{ "groups": [{ "jid": "120363012345678901@g.us", "name": "Teknisi IT", "participants": 12 }] }` — dipakai operator untuk mengisi `DEFAULT_GROUP_JID(S)`.
- Belum `connected`: HTTP `503` `{ "status": "<status>", "error": "whatsapp_disconnected" }`. Query ke WhatsApp gagal/timeout: HTTP `502` `{ "status": "connected", "error": "group_fetch_failed" }`.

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
- mendukung `channel?: "whatsapp" | "telegram" | "both"` (opsional, default `"both"`), `to?: string | string[]` (multi-target WhatsApp, maks. 10 JID), `threadId?: number | string` (topic Telegram), dan `button?: { text, url }` (inline button Telegram); field opsional hanya dikirim bila diisi (klien/body lama tetap identik — kompatibel mundur);
- memvalidasi bentuk response single-target, multi-target (`results[]`), `207 partial`, `failed`, `telegram_disabled`, dan field `telegram` pada sukses WhatsApp, lalu memetakan hasil ke `NotifyResult` (`ok`, `channel`, `duplicate`, `error`, `fallback`, `telegram`, `results`, dan `issues` untuk `invalid_request`);
- memetakan `207 partial` menjadi `ok:false, error:"partial_failure"` dengan `results[]` lengkap (jangan dianggap sukses penuh);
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
    // channel === "telegram" (mode Telegram-only atau channel:"telegram"). duplicate === true bila sudah pernah terkirim.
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
- [ ] (Opsional) Tombol Telegram: `button` `{ text, url }` divalidasi sesuai aturan (text 1–64, url http/https valid); diteruskan ke pengiriman Telegram (mode Telegram-only, `channel:"telegram"`, maupun mirror `channel:"both"`); pengiriman WhatsApp mengabaikannya.
- [ ] Routing channel disesuaikan dengan kebutuhan fase aplikasi: Telegram semua event memakai `channel:"telegram"` (boleh di mode WhatsApp); WhatsApp hanya event yang diizinkan memakai `channel:"whatsapp"`; `channel:"both"`/tanpa field untuk perilaku mirror lama.
- [ ] Di mode Telegram-only: `to` tidak dikirim. Di mode WhatsApp: `to` string atau array JID unik (maks. 10) / biarkan kosong untuk `DEFAULT_GROUP_JID(S)` untuk `channel:"whatsapp"`/`"both"`; jika mengirim multi-target, baca `results[]`; `channel:"telegram"` tidak butuh `to`.
- [ ] Channel `both`/default + Telegram: `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID` diisi di ops-notifier agar setiap request channel `both` juga di-mirror/di-log ke Telegram; periksa field `telegram` (`"sent"`/`"duplicate"`/`"failed"`) pada response sukses, dan `fallback` saat WhatsApp gagal. `channel:"whatsapp"` tidak menyertakan field `telegram` dan kegagalannya memakai `fallback:"disabled"`. `channel:"telegram"` tanpa kredensial Telegram → `503 telegram_disabled`.
- [ ] Hasil `200` (termasuk `duplicate: true`) ditandai sukses; multi-target `200` berarti semua target sukses; `207 partial` → tandai parsial dan tampilkan `results[]` (retry body sama aman); `502`/`503`/`504` **tidak** ditandai sukses dan tidak di-retry agresif.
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
- **Jika pengelola ops-notifier mengganti mode ke WhatsApp (`TELEGRAM_ONLY=false`):** response single-target tetap kompatibel (`status`, `channel`, `messageId`, `sentAt`; gagal: `status`, `error`, `fallback`). `channel` akan bernilai `"whatsapp"`, `error` bisa juga `"whatsapp_disconnected"`, dan `fallback` bisa `"telegram_sent" | "telegram_failed" | "disabled"`. Tangani `fallback === "telegram_sent"` sebagai "terkirim via Telegram" bila channel WhatsApp gagal. Jika OPS mengirim `to` array (atau ops-notifier memakai `DEFAULT_GROUP_JIDS` berisi >1 JID), response memakai bentuk multi-target (`results[]`, termasuk HTTP `207 partial`) — klien di [§9.2](#92-klien) sudah mendukung keduanya.
- **Multi-target WhatsApp:** target diproses berurutan dengan jeda `MIN_GAP_MS` composing per target; idempotency disimpan per JID target sehingga retry setelah `207` tidak mengirim ulang target yang sudah sukses. Jangan mengandalkan urutan eksekusi paralel — request multi-target memang dirancang antre berurutan agar aman dari burst WhatsApp.
- **Mode WhatsApp + Telegram ON (`TELEGRAM_ONLY=false` + kredensial Telegram diisi):** setiap request juga di-mirror/di-log ke `TELEGRAM_CHAT_ID` sekali per request (bukan per target), setelah fase WhatsApp, dengan timeout 5 detik/waktu tanpa retry. Pada response sukses WhatsApp field `telegram` bernilai `"sent" | "duplicate" | "failed"`; kegagalan mirror tidak mengubah status sukses WhatsApp. Saat WhatsApp gagal, `fallback` menunjukkan hasil Telegram (`telegram_sent`/`telegram_failed`/`disabled`). Jika kredensial Telegram kosong, mirror tidak dikirim dan field `telegram` tidak ada. Log mirror menyertakan `channel:"telegram"`, `messageId`, `ticketId` (bila ada), dan `threadId` (bila ada); isi pesan tidak dicatat.

---

## 11. Kontrak & kompatibilitas

- **Stabil:** nama field, tipe, HTTP status, dan enum (`status`, `channel`, `error`, `fallback`) pada dokumen ini tidak akan diubah secara breaking tanpa kenaikan versi mayor.
- **Aditif:** field baru bisa ditambahkan kapan saja (mis. field tambahan pada response 200). Pemanggil harus mengabaikan field yang tidak dikenal — klien contoh sudah melakukannya.
- **`threadId` (ditambahkan di dokumen v1.1; diperluas v1.3):** field **opsional** di request `POST /send`. Request tanpa `threadId` berperilaku sama persis dengan sebelumnya (payload Telegram tanpa `message_thread_id`, key idempotency lama). Response sukses/gagal tidak berubah bentuk. Sejak v1.3 `threadId` juga diteruskan ke mirror Telegram di mode WhatsApp (pengiriman WhatsApp mengabaikannya).
- **Mode WhatsApp + Telegram mirror & `button` (ditambahkan di dokumen v1.3):** di mode WhatsApp (`TELEGRAM_ONLY=false`) dengan kredensial Telegram diisi, setiap request juga mengirim pesan ke Telegram (mirror/log + fallback) sekali per request, dengan `threadId`/`button` diteruskan ke Telegram dan idempotency mirror 24 jam. Response sukses WhatsApp mendapatkan field aditif opsional `telegram: "sent" | "duplicate" | "failed"` (tidak ada bila kredensial Telegram kosong). `button` opsional (`{ text, url }`) berlaku untuk semua pengiriman Telegram (Telegram-only maupun mirror WhatsApp) dan ikut key idempotency Telegram. Perilaku mode Telegram-only tidak berubah. Klien lama yang mengabaikan field baru tetap kompatibel.
- **Multi-target WhatsApp (ditambahkan di dokumen v1.2):** `to` menerima `string | string[]` (1–10 JID unik) dan env ops-notifier `DEFAULT_GROUP_JIDS` (maks. 10, menggantikan `DEFAULT_GROUP_JID` bila diisi). Untuk target efektif 1 bentuk response **tidak berubah**; untuk >1 response memakai `results[]`, HTTP `207` untuk `status:"partial"`, dan idempotency WhatsApp memasukkan JID target. Penambahan field/status ini bersifat aditif dan sudah tercakup di klien [§9.2](#92-klien) / [Lampiran B](#lampiran-b--klien-siap-tempel).
- **Routing channel `channel` (ditambahkan di dokumen v1.4):** field opsional `channel: "whatsapp" | "telegram" | "both"` (default `"both"`; kosong = default). Di mode WhatsApp: `"whatsapp"` hanya WhatsApp (Telegram mirror/fallback tidak dijalankan; `fallback:"disabled"`), `"telegram"` hanya Telegram tanpa `to`/fase WhatsApp (error baru `telegram_disabled` HTTP 503 fallback `"disabled"` bila kredensial Telegram kosong), `"both"`/tanpa field = perilaku v1.3. Di mode Telegram-only `channel:"whatsapp"` → `400 invalid_request` (issue path `channel`). Idempotency WhatsApp dan Telegram tetap terpisah; `channel:"telegram"` berbagi key dengan mirror Telegram `channel:"both"` sehingga replay tidak mengirim dobel. Penambahan ini aditif dan kompatibel mundur.
- **Jangan andalkan:** teks pesan error bebas (`issues[].message`, log), urutan field JSON, atau header selain yang disebut di dokumen ini — kecuali pesan issue `threadId must be a positive integer` yang dijamin untuk validasi `threadId`.
- **Verifikasi kontrak:** `yarn test` di repo ops-notifier menjalankan 152 unit test untuk seluruh response `POST /send` kedua mode (single/multi-target, channel `whatsapp`/`telegram`/`both`, sukses, duplikat, `207 partial`, `502`/`503`/`504`, `telegram_disabled`, `400`, mirror Telegram di mode WhatsApp, dsb.), dukungan `threadId`/`button` (validasi, payload Telegram, idempotency per topic/tombol), serta endpoint `/status`, `/qr`, `/groups`.

---

## 12. FAQ / troubleshooting

| Gejala di OPS                                                              | Kemungkinan penyebab & solusi                                                                                                                                        |
| -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fetch` gagal `ECONNREFUSED` / `network_error`                             | ops-notifier tidak berjalan atau beda alamat/port. Cek `curl http://127.0.0.1:3001/health` dari host OPS. Jika OPS di container lain, pakai `http://ops-notifier:3001` (satu network) atau IP host yang benar. |
| `401 unauthorized`                                                         | `OPS_NOTIFIER_API_TOKEN` OPS ≠ `API_TOKEN` ops-notifier, atau header tidak berformat `Bearer <token>`. Perbaiki env lalu restart Next.js.                              |
| `400 invalid_request` dengan issue `path: "(body)"`                        | Body tidak terkirim atau `Content-Type: application/json` hilang. Kirim body JSON dengan header tersebut.                                                             |
| `400 invalid_request` dengan issue pada `message`                          | `message` tidak ada, kosong, hanya spasi, bukan string, atau > 65.536 karakter.                                                                                     |
| `400 invalid_request` pada `to`                                            | OPS mengirim `to` yang bukan JID grup valid / array kosong / >10 JID / ada JID duplikat / elemen invalid (issue path `to` atau `to.0`). Di mode Telegram-only hapus `to`; di mode WhatsApp perbaiki format JID (`...@g.us`) atau kirim satu string JID. |
| Mode WhatsApp `200 status:"sent"` tapi `telegram:"failed"`                   | WhatsApp terkirim ke teknisi, tetapi mirror/log Telegram gagal (token/chat id salah, bot diblokir, atau timeout). Cek konfigurasi/log Telegram di ops-notifier; kirim ulang payload sama untuk mengulang mirror (WhatsApp akan `duplicate:true`, tidak dikirim ulang). |
| Mode WhatsApp: pesan tidak masuk ke Telegram padahal WhatsApp sukses        | Pastikan `TELEGRAM_BOT_TOKEN` dan `TELEGRAM_CHAT_ID` keduanya terisi di `.env` ops-notifier, `TELEGRAM_ONLY=false`, lalu restart. Cek field `telegram` di response; jika `"failed"` lihat log `Telegram mirror failed` / `Telegram sendMessage failed`. Jika `telegram` tidak ada, kredensial Telegram kosong. |
| Pesan Telegram masuk dobel saat retry di mode WhatsApp                     | Mirror Telegram di-dedupe 24 jam per `ticketId + pesan + threadId + button`. Pastikan payload (termasuk `threadId`/`button` dan teks pesan) sama persis; jangan sertakan timestamp dinamis. |
| `400 invalid_request` pada `button`                                       | `button` harus object `{text,url}`; `text` 1–64 karakter non-kosong; `url` URL `http(s)` valid ≤2048 karakter. Kosongkan field `button` bila tidak ingin tombol (berlaku untuk Telegram). |
| `400 invalid_request` pada `channel`                                      | `channel` hanya boleh `"whatsapp"`, `"telegram"`, `"both"` (atau kosong/tidak dikirim = `"both"`). Di mode Telegram-only `channel:"whatsapp"` ditolak dengan pesan `channel "whatsapp" is not available when TELEGRAM_ONLY=true`; gunakan `"telegram"`/`"both"`/kosong atau ubah `TELEGRAM_ONLY=false`. |
| `channel:"telegram"` tapi response `503 telegram_disabled`                | Mode WhatsApp meminta kirim Telegram-only tetapi `TELEGRAM_BOT_TOKEN`/`TELEGRAM_CHAT_ID` kosong di ops-notifier. Isi keduanya lalu restart, atau pakai channel `"both"`/`"whatsapp"` bila WhatsApp tersedia. Tidak ada pesan terkirim; jangan retry otomatis tanpa memperbaiki konfigurasi. |
| Pesan hanya masuk WhatsApp tidak ke Telegram saat `channel:"telegram"`?    | Kontradiksi: `channel:"telegram"` tidak memanggil WhatsApp sama sekali. Pastikan body mengirim `channel` yang benar; cek log ops-notifier dan response (`channel:"telegram"`). |
| Event non-Tiket Baru tidak masuk WhatsApp (mode WhatsApp)                 | **Disengaja**: integrasi OPS hanya mengirim event Tiket Diambil/Serah Terima/Tiket Selesai/Tiket Dihapus lewat `channel:"telegram"` (tidak ada request `channel:"whatsapp"`); hanya Tiket Baru yang punya request WhatsApp-only terpisah. |
| `207 partial` / `error: "partial_failure"` di klien contoh                     | Multi-target WhatsApp: sebagian target sukses, sebagian gagal. Periksa `results[]`; jangan tandai semua sukses. Retry payload sama aman (target yang sudah sukses akan `duplicate: true`). |
| `503 whatsapp_disconnected` (mode WhatsApp)                                | WhatsApp belum/tidak `connected`. Cek `GET /status` di ops-notifier; operator perlu pairing/cek koneksi. Fallback Telegram mungkin sudah terkirim (`fallback: "telegram_sent"`). |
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
| `GET /status` mengembalikan status selain `telegram_only`                  | ops-notifier sedang berjalan dalam mode WhatsApp (`TELEGRAM_ONLY=false`): `connected` normal; `needs_qr`/`logged_out` perlu tindakan operator; `connecting` tunggu. Koordinasikan dengan pengelola ops-notifier. |
| `GET /status` mengembalikan `telegram_only` padahal mengharapkan WhatsApp  | `TELEGRAM_ONLY=true` masih aktif di `.env` ops-notifier; ubah ke `false`, restart, lalu pastikan pairing/status `connected`.                                       |
| Ingin mengecek apakah pesan benar-benar sampai                          | Single-target `200` berarti Bot API Telegram / WhatsApp server mengonfirmasi (ACK) pesan; multi-target `200` berarti semua item `results[]` sukses. ops-notifier tidak melacak status baca. |

---

## Lampiran A — Tipe TypeScript

```ts
export type SendChannel = "whatsapp" | "telegram" | "both";
export type WaSendError =
  | "send_error"
  | "send_timeout"
  | "whatsapp_disconnected"
  | "telegram_disabled";
export type WaFallbackOutcome = "telegram_sent" | "telegram_failed" | "disabled";

/** Request body POST /send. Field opsional yang kosong/undefined tidak perlu dikirim. */
export interface WaSendRequest {
  ticketId?: string; // 1..128 setelah trim; sangat disarankan diisi untuk idempotency
  message: string; // 1..65536 karakter, tidak boleh kosong; teks polos
  /** Routing channel opsional; default "both" (perilaku lama). */
  channel?: SendChannel;
  /** Mode WhatsApp (channel whatsapp/both): satu JID atau array 1..10 JID grup unik. */
  to?: string | string[];
  /**
   * Opsional untuk pengiriman Telegram (mode Telegram-only, channel:"telegram",
   * maupun mirror channel:"both"): ID topic/thread Telegram.
   * Integer positif atau string digit positif; dinormalisasi ke integer.
   * Kosong/null = tidak mengirim message_thread_id (perilaku lama).
   * Nilai lain -> 400 invalid_request "threadId must be a positive integer".
   */
  threadId?: number | string;
  /** Opsional untuk pengiriman Telegram: satu tombol inline URL di bawah pesan. */
  button?: { text: string; url: string };
}

/** Response sukses single target (HTTP 200) — Telegram-only atau WhatsApp. */
export interface WaSendSingleSuccess {
  status: "sent";
  channel: "telegram" | "whatsapp";
  messageId: string; // message_id Telegram (string) atau message id WhatsApp
  sentAt: string; // ISO-8601
  duplicate?: true; // hanya ada bila berasal dari cache idempotency
  /**
   * Mode WhatsApp saja, ada bila kredensial Telegram dikonfigurasi:
   * hasil mirror/log Telegram. "failed" berarti WhatsApp tetap terkirim.
   */
  telegram?: "sent" | "duplicate" | "failed";
}

/** Response gagal single target / all-failed multi-target (HTTP 502/503/504). */
export interface WaSendFailure {
  status: "failed";
  channel?: "whatsapp"; // ada pada response multi-target WhatsApp
  error: WaSendError;
  fallback: WaFallbackOutcome | "telegram_failed"; // Telegram-only selalu "telegram_failed"
  /** Hanya ada pada response multi-target WhatsApp yang semua targetnya gagal. */
  results?: WaTargetFailure[];
}

/** Item results[] multi-target WhatsApp — sukses. */
export interface WaTargetSuccess {
  to: string;
  status: "sent";
  channel: "whatsapp";
  messageId: string;
  sentAt: string;
  duplicate?: true;
}

/** Item results[] multi-target WhatsApp — gagal. */
export interface WaTargetFailure {
  to: string;
  status: "failed";
  error: WaSendError;
  fallback: WaFallbackOutcome;
}

/** Response semua target sukses — HTTP 200 (multi-target WhatsApp). */
export interface WaSendMultiSuccess {
  status: "sent";
  channel: "whatsapp";
  results: WaTargetSuccess[];
  /** Ada bila kredensial Telegram dikonfigurasi (mirror dikirim sekali per request). */
  telegram?: "sent" | "duplicate" | "failed";
}

/** Response sebagian target sukses — HTTP 207 (multi-target WhatsApp). */
export interface WaSendMultiPartial {
  status: "partial";
  channel: "whatsapp";
  results: Array<WaTargetSuccess | WaTargetFailure>;
  fallback: WaFallbackOutcome;
}

/** Response semua target gagal — HTTP 502/503/504 (multi-target WhatsApp). */
export interface WaSendMultiFailure {
  status: "failed";
  channel: "whatsapp";
  error: WaSendError;
  fallback: WaFallbackOutcome;
  results: WaTargetFailure[];
}

export type WaSendResponse =
  | WaSendSingleSuccess
  | { status: "failed"; error: "send_error" | "send_timeout"; fallback: "telegram_failed" } // Telegram-only / channel telegram
  | { status: "failed"; error: "telegram_disabled"; fallback: "disabled" } // channel telegram tanpa kredensial
  | WaSendFailure
  | WaSendMultiSuccess
  | WaSendMultiPartial
  | WaSendMultiFailure;

/** Error lintas-endpoint / validasi. */
export interface WaErrorResponse {
  error: "unauthorized" | "rate_limited" | "invalid_json" | "payload_too_large" | "not_found" | "internal_error";
}

export interface WaValidationErrorResponse {
  error: "invalid_request";
  issues: Array<{ path: string; message: string }>;
}

/** GET /status. */
export interface WaStatusResponse {
  /** Mode Telegram-only: "telegram_only". Mode WhatsApp: status koneksi WhatsApp. */
  status: "telegram_only" | "connected" | "connecting" | "needs_qr" | "logged_out";
  lastSentAt: string | null;
}

/** GET /health. */
export interface WaHealthResponse {
  ok: true;
}
```

## Lampiran B — Klien siap tempel

Salin [`examples/nextjs/ops-notifier.ts`](../examples/nextjs/ops-notifier.ts) ke `src/lib/ops-notifier.ts` di project OPS. Kode di bawah ini identik dengan file tersebut dan sudah mendukung mode Telegram-only maupun WhatsApp (single & multi-target), `threadId`, dan `button`.

```ts
/**
 * Klien ops-notifier untuk project Next.js (server-side saja).
 * Tempel file ini ke project ticketing, misalnya sebagai `src/lib/ops-notifier.ts`.
 *
 * Env yang dibutuhkan di Next.js (.env.local / environment VPS):
 *   OPS_NOTIFIER_URL=http://127.0.0.1:3001
 *   OPS_NOTIFIER_API_TOKEN=<sama persis dengan API_TOKEN di ops-notifier>
 *   OPS_NOTIFIER_SEND_TIMEOUT_MS=15000   # samakan dengan SEND_TIMEOUT_MS ops-notifier
 *
 * Catatan timeout:
 *   ops-notifier memakai SEND_TIMEOUT_MS sebagai batas total fase WhatsApp.
 *   Setelah fase WhatsApp, ops-notifier mengirim mirror/fallback Telegram
 *   (bila kredensial Telegram diisi) dengan timeout maksimal ~5 detik.
 *   Jadi fetch di sisi Next.js memakai timeout SEND_TIMEOUT_MS + 6000 ms agar
 *   response (termasuk field "telegram"/"fallback") sempat diterima.
 *
 * Mode Telegram-only (TELEGRAM_ONLY=true di ops-notifier):
 *   Sukses selalu 200 { status: "sent", channel: "telegram", messageId, sentAt }.
 *   Klien ini tidak perlu diubah; cukup periksa result.channel untuk tahu
 *   pesan terkirim lewat WhatsApp atau Telegram. Saat gagal, field fallback
 *   bernilai "telegram_failed" (tidak ada channel cadangan lain).
 *
 * Topic/thread Telegram (opsional, kompatibel mundur):
 *   Isi `threadId` (angka positif, mis. 12345, atau string digit "12345") untuk
 *   mengirim ke topic tertentu di supergroup Telegram yang Topics-nya aktif.
 *   Field ini hanya dikirim ke ops-notifier bila diisi; klien lama yang tidak
 *   mengisi threadId tetap mengirim body yang sama persis seperti sebelumnya
 *   (tanpa message_thread_id di Telegram). threadId menjadi bagian dari key
 *   idempotency: pesan yang sama ke topic berbeda dikirim ke masing-masing
 *   topic, sedangkan replay ticketId + message + threadId yang sama dalam 24
 *   jam mengembalikan duplicate: true tanpa mengirim ulang.
 *
 * Mode WhatsApp (TELEGRAM_ONLY=false):
 *   WhatsApp adalah channel utama. Jika Telegram dikonfigurasi (BOT_TOKEN +
 *   CHAT_ID terisi), pesan yang sama juga di-mirror/di-log ke Telegram sekali
 *   per request; response sukses WhatsApp menyertakan field `telegram`
 *   ("sent" | "duplicate" | "failed"). Jika WhatsApp gagal, field `fallback`
 *   menunjukkan hasil Telegram ("telegram_sent" | "telegram_failed" | "disabled").
 *   Routing eksplisit lewat `channel`:
 *   - "whatsapp": hanya WhatsApp (tanpa Telegram, fallback "disabled")
 *   - "telegram": hanya Telegram (tanpa WhatsApp/to; butuh kredensial Telegram,
 *     jika kosong error "telegram_disabled")
 *   - "both" / tidak diisi: perilaku default (WhatsApp + mirror Telegram)
 *
 * Multi-target WhatsApp (TELEGRAM_ONLY=false, opsional):
 *   `to` boleh satu JID atau array JID (maks. 10). Response sukses 200
 *   { status:"sent", channel:"whatsapp", results:[...] }, sebagian gagal 207
 *   { status:"partial", results:[...], fallback }, semua gagal 502/503/504.
 *   Klien memetakan sukses semua ke result.ok=true + result.results, dan
 *   parsial ke result.ok=false + error "partial_failure" + result.results.
 *
 * Tombol inline Telegram (opsional):
 *   Isi `button` { text, url } untuk menampilkan satu tombol URL di bawah pesan
 *   (di mode Telegram-only maupun pada mirror Telegram di mode WhatsApp).
 *
 * Jangan panggil fungsi ini dari komponen client / browser: token API hanya
 * boleh hidup di server (Route Handler, Server Action, atau server kamu).
 */

export type NotifyError =
  | "whatsapp_disconnected"
  | "send_timeout"
  | "send_error"
  | "telegram_disabled"
  | "partial_failure";
export type NotifyFallback = "telegram_sent" | "telegram_failed" | "disabled";

export interface NotifyTargetSuccess {
  to: string;
  status: "sent";
  channel: "whatsapp";
  messageId: string;
  sentAt: string;
  duplicate?: true;
}

export interface NotifyTargetFailure {
  to: string;
  status: "failed";
  error: Exclude<NotifyError, "partial_failure">;
  fallback: NotifyFallback;
}

export type NotifyTargetResult = NotifyTargetSuccess | NotifyTargetFailure;

function parseTargetResults(value: unknown): NotifyTargetResult[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const results: NotifyTargetResult[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.to !== "string") return undefined;
    if (
      item.status === "sent" &&
      typeof item.messageId === "string" &&
      typeof item.sentAt === "string"
    ) {
      results.push({
        to: item.to,
        status: "sent",
        channel: "whatsapp",
        messageId: item.messageId,
        sentAt: item.sentAt,
        ...(item.duplicate === true ? { duplicate: true as const } : {}),
      });
      continue;
    }
    if (
      item.status === "failed" &&
      typeof item.error === "string" &&
      WA_ERRORS.includes(item.error) &&
      typeof item.fallback === "string" &&
      WA_FALLBACKS.includes(item.fallback)
    ) {
      results.push({
        to: item.to,
        status: "failed",
        error: item.error as Exclude<NotifyError, "partial_failure">,
        fallback: item.fallback as NotifyFallback,
      });
      continue;
    }
    return undefined;
  }
  return results;
}

export type NotifyResult =
  | {
      ok: true;
      /**
       * Channel yang benar-benar mengirim pesan:
       * - "whatsapp": terkirim ke grup WhatsApp.
       * - "telegram": mode TELEGRAM_ONLY (WhatsApp dinonaktifkan).
       * Field `telegram` (jika ada) berisi hasil mirror/log Telegram di mode WhatsApp.
       */
      channel: "whatsapp" | "telegram";
      /** ID pesan dari channel pengirim (message id WhatsApp atau message_id Telegram). */
      messageId: string;
      /** Waktu pesan terkirim (ISO-8601). Untuk multi-target: sentAt target terakhir. */
      sentAt: string;
      /** true jika request ini adalah duplikat (ticketId + isi pesan sama dalam 24 jam). */
      duplicate: boolean;
      /**
       * Hasil mirror/log Telegram di mode WhatsApp saat kredensial Telegram
       * dikonfigurasi: "sent" | "duplicate" | "failed". Tidak ada bila
       * Telegram tidak dikonfigurasi atau di mode Telegram-only (Telegram
       * adalah channel utama). Jika "failed", WhatsApp tetap terkirim.
       */
      telegram?: "sent" | "duplicate" | "failed";
      /**
       * Ada hanya untuk response multi-target (`to` array / DEFAULT_GROUP_JIDS).
       * Untuk multi-target, messageId/sentAt di atas berisi target terakhir;
       * gunakan `results` untuk status tiap grup.
       */
      results?: NotifyTargetSuccess[];
    }
  | {
      ok: false;
      /** Penyebab kegagalan. `partial_failure` = sebagian target sukses (lihat results). */
      error:
        | NotifyError
        | "network_error"
        | "config_error"
        | "invalid_request"
        | "invalid_response";
      /** Hasil fallback Telegram yang dilakukan ops-notifier. */
      fallback: NotifyFallback | "unknown";
      httpStatus?: number;
      /** Detail validasi saat error === "invalid_request" (dari issues[] ops-notifier). */
      issues?: Array<{ path: string; message: string }>;
      /** Detail per-target untuk response multi-target (partial / failed). */
      results?: NotifyTargetResult[];
    };

export interface NotifyButton {
  text: string;
  url: string;
}

export interface NotifyTicketInput {
  /** ID tiket dari sistem ticketing. Dipakai juga untuk idempotency (wajib untuk dedupe). */
  ticketId: string;
  /** Isi pesan yang akan dikirim ke grup teknisi. */
  message: string;
  /** Opsional. "whatsapp" | "telegram" | "both". Default "both" (perilaku lama). */
  channel?: "whatsapp" | "telegram" | "both";
  /** Opsional. Satu JID grup atau array JID (maks. 10); default-nya DEFAULT_GROUP_JID(S). */
  to?: string | string[];
  /**
   * Opsional. ID topic/thread Telegram (forum supergroup), angka positif atau
   * string digit positif, mis. 12345 atau "12345". Kosong/null = tidak dikirim
   * (perilaku lama). Dipakai untuk pengiriman Telegram (mode Telegram-only
   * maupun mirror Telegram di mode WhatsApp); pengiriman WhatsApp mengabaikannya.
   */
  threadId?: number | string;
  /**
   * Opsional. Tombol inline URL Telegram (satu tombol di bawah pesan).
   * Berlaku untuk pengiriman Telegram (mode Telegram-only maupun mirror di
   * mode WhatsApp); text 1-64 karakter, url http(s) valid.
   */
  button?: NotifyButton;
}

const WA_ERRORS: readonly string[] = [
  "whatsapp_disconnected",
  "send_timeout",
  "send_error",
  "telegram_disabled",
];
const WA_FALLBACKS: readonly string[] = [
  "telegram_sent",
  "telegram_failed",
  "disabled",
];

/** Berapa ms tambahan di atas SEND_TIMEOUT_MS untuk menampung fallback Telegram. */
const FALLBACK_GRACE_MS = 6_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isTelegramMirrorStatus(value: unknown): value is "sent" | "duplicate" | "failed" {
  return value === "sent" || value === "duplicate" || value === "failed";
}

export async function notifyTicket(
  input: NotifyTicketInput,
): Promise<NotifyResult> {
  const baseUrl = (
    process.env.OPS_NOTIFIER_URL ?? "http://127.0.0.1:3001"
  ).replace(/\/+$/, "");
  const token = process.env.OPS_NOTIFIER_API_TOKEN;
  if (!token) {
    return { ok: false, error: "config_error", fallback: "unknown" };
  }

  const serverSendTimeoutMs = Number(
    process.env.OPS_NOTIFIER_SEND_TIMEOUT_MS ?? 15_000,
  );
  const clientTimeoutMs =
    (Number.isFinite(serverSendTimeoutMs) ? serverSendTimeoutMs : 15_000) +
    FALLBACK_GRACE_MS;

  const body: Record<string, unknown> = {
    ticketId: input.ticketId,
    message: input.message,
  };
  if (typeof input.channel === "string" && input.channel.length > 0) {
    body.channel = input.channel;
  }
  if (input.to) body.to = input.to;
  // Kirim threadId HANYA bila diisi, agar klien lama/body tanpa topic tetap identik.
  // Nilai tidak valid (mis. 0 atau "abc") sengaja diteruskan agar ops-notifier
  // menolaknya dengan 400 invalid_request yang jelas, bukan diam-diam diabaikan.
  if (input.threadId !== undefined && input.threadId !== null && input.threadId !== "") {
    body.threadId = input.threadId;
  }
  // Kirim button HANYA bila diisi; nilai tidak valid diteruskan agar ditolak 400 jelas.
  if (input.button !== undefined && input.button !== null) {
    body.button = input.button;
  }

  let response: Response;
  try {
    response = await fetch(`${baseUrl}/send`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
      // Server-side fetch di Next.js: jangan di-cache, dan batasi waktu tunggu.
      cache: "no-store",
      signal: AbortSignal.timeout(clientTimeoutMs),
    });
  } catch (err) {
    const isAbort =
      err instanceof Error &&
      (err.name === "TimeoutError" || err.name === "AbortError");
    return {
      ok: false,
      error: isAbort ? "send_timeout" : "network_error",
      fallback: "unknown",
    };
  }

  const payload: unknown = await response.json().catch(() => null);

  if (response.ok && isRecord(payload) && payload.status === "sent") {
    // Multi-target success: HTTP 200 { status:"sent", channel:"whatsapp", results:[...] }
    if (Array.isArray(payload.results)) {
      const results = parseTargetResults(payload.results);
      if (results && results.length > 0 && results.every((result) => result.status === "sent")) {
        const successes = results as NotifyTargetSuccess[];
        const last = successes[successes.length - 1]!;
        return {
          ok: true,
          channel: "whatsapp",
          messageId: last.messageId,
          sentAt: last.sentAt,
          duplicate: successes.every((result) => result.duplicate === true),
          ...(isTelegramMirrorStatus(payload.telegram) ? { telegram: payload.telegram } : {}),
          results: successes,
        };
      }
    }
    if (
      typeof payload.messageId === "string" &&
      typeof payload.sentAt === "string"
    ) {
      return {
        ok: true,
        channel: payload.channel === "telegram" ? "telegram" : "whatsapp",
        messageId: payload.messageId,
        sentAt: payload.sentAt,
        duplicate: payload.duplicate === true,
        ...(isTelegramMirrorStatus(payload.telegram) ? { telegram: payload.telegram } : {}),
      };
    }
  }

  // Multi-target partial: HTTP 207 { status:"partial", results:[...], fallback }
  if (
    response.status === 207 &&
    isRecord(payload) &&
    payload.status === "partial" &&
    typeof payload.fallback === "string" &&
    WA_FALLBACKS.includes(payload.fallback)
  ) {
    const results = parseTargetResults(payload.results);
    return {
      ok: false,
      error: "partial_failure",
      fallback: payload.fallback as NotifyFallback,
      httpStatus: response.status,
      ...(results !== undefined ? { results } : {}),
    };
  }

  if (
    isRecord(payload) &&
    payload.status === "failed" &&
    typeof payload.error === "string" &&
    WA_ERRORS.includes(payload.error) &&
    typeof payload.fallback === "string" &&
    WA_FALLBACKS.includes(payload.fallback)
  ) {
    const results = parseTargetResults(payload.results);
    return {
      ok: false,
      error: payload.error as NotifyError,
      fallback: payload.fallback as NotifyFallback,
      httpStatus: response.status,
      ...(results !== undefined ? { results } : {}),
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

  return {
    ok: false,
    error: "invalid_response",
    fallback: "unknown",
    httpStatus: response.status,
  };
}
```

---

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
# Telegram-only: {"status":"telegram_only","lastSentAt":null}
# WhatsApp       : {"status":"connected","lastSentAt":null}  (atau connecting/needs_qr/logged_out)

# 3. Kirim notifikasi single-target
curl -s -X POST "$WA_URL/send" \
  -H "Authorization: Bearer $API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"ticketId":"TEST-OPS-001","message":"🎫 Tes integrasi OPS\nJudul: Uji coba notifikasi"}'
# Telegram-only: 200 {"status":"sent","channel":"telegram","messageId":"...","sentAt":"..."}
# WhatsApp     : 200 {"status":"sent","channel":"whatsapp","messageId":"...","sentAt":"...","telegram":"sent"}
#                (field "telegram" ada bila kredensial Telegram diisi di mode WhatsApp;
#                 nilai "duplicate"/"failed" mungkin muncul — lihat §4.2/§4.5)

# 4. Kirim ulang body yang sama persis -> idempotency 24 jam (WhatsApp duplicate; mirror Telegram duplicate)
# 200 {..., "duplicate": true, "telegram": "duplicate"}

# 5. Kirim ke topic Telegram tertentu (threadId = ID topic, lihat §4.8)
#    Ganti 12345 dengan ID topic hasil link pesan: https://t.me/c/<chat_id>/12345/<message_id>
#    Berlaku di mode Telegram-only DAN mirror Telegram di mode WhatsApp.
curl -s -X POST "$WA_URL/send" \
  -H "Authorization: Bearer $API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"ticketId":"TEST-OPS-TOPIC-001","message":"🎫 TIKET BARU\nJudul: Uji coba topic Telegram","threadId":12345,"button":{"text":"Lihat Tiket","url":"https://ops.example.com/tickets/T-1"}}'
# 200 {"status":"sent","channel":"telegram|whatsapp","messageId":"...","sentAt":"..."}
#    -> pesan Telegram muncul di topic 12345 dengan tombol.
#    Kirim ulang body yang sama persis -> duplicate: true / telegram:"duplicate"

# 5b. Multi-target WhatsApp (mode WhatsApp, channel="whatsapp", to array 1..10 JID unik)
curl -s -X POST "$WA_URL/send" \
  -H "Authorization: Bearer $API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"channel":"whatsapp","to":["120363012345678901@g.us","120363098765432109@g.us"],"ticketId":"TEST-OPS-MULTI-001","message":"Tes multi-target"}'
# Semua sukses             : 200 {"status":"sent","channel":"whatsapp","results":[...]} (tanpa field telegram)
# Sebagian sukses/gagal    : 207 {"status":"partial","channel":"whatsapp","fallback":"disabled","results":[...]}
# Semua gagal              : 502/503/504 {"status":"failed","error":"...","fallback":"disabled","results":[...]}
# Retry body sama persis aman: target sukses duplicate:true.

# 5c. Hanya Telegram dari mode WhatsApp (tanpa to; threadId/button berlaku)
curl -s -X POST "$WA_URL/send" \
  -H "Authorization: Bearer $API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"channel":"telegram","ticketId":"TEST-OPS-TGONLY-001","message":"Event tiket","threadId":12345,"button":{"text":"Lihat Tiket","url":"https://ops.example.com/tickets/T-1"}}'
# Sukses   : 200 {"status":"sent","channel":"telegram","messageId":"...","sentAt":"..."}
# Gagal    : 502/504 {"status":"failed","error":"...","fallback":"telegram_failed"}
# Disabled : 503 {"status":"failed","error":"telegram_disabled","fallback":"disabled"} bila kredensial kosong
# Tanpa channel/field channel default "both" -> perilaku lama WhatsApp + mirror/fallback Telegram.

# 6. Uji validasi threadId tidak valid -> 400
curl -s -X POST "$WA_URL/send" \
  -H "Authorization: Bearer $API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"ticketId":"TEST-OPS-002","message":"Tes","threadId":"abc"}'
# {"error":"invalid_request","issues":[{"path":"threadId","message":"threadId must be a positive integer"}]}

# 7. Uji validasi (message kosong -> 400; to array duplikat/invalid -> 400)
curl -s -X POST "$WA_URL/send" \
  -H "Authorization: Bearer $API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"ticketId":"TEST-OPS-003","message":"   "}'

# 8. Uji auth (tanpa token -> 401)
curl -s -o /dev/null -w '%{http_code}\n' "$WA_URL/status"

# 9. Endpoint operator (mode WhatsApp)
curl -s -H "Authorization: Bearer $API_TOKEN" "$WA_URL/qr"      # Telegram-only: 409 qr_not_available; WA: 200 saat needs_qr, 409 status lain
curl -s -H "Authorization: Bearer $API_TOKEN" "$WA_URL/groups"  # Telegram-only: 503 whatsapp_disabled; WA: 200 saat connected, 503 status lain
```

---

*Dokumen ini menjelaskan kontrak API untuk pemakaian OPS Next.js di kedua mode ops-notifier (Telegram-only dan WhatsApp + Telegram mirror/log & fallback). Untuk operasional ops-notifier (instalasi, pairing QR, deploy PM2/Docker, keputusan desain), lihat `README.md` di repo ops-notifier.*
