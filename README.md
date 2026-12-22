# ops-notifier

Service Node.js kecil (Express + [Baileys](https://baileys.wiki) `@whiskeysockets/baileys` **7.2.4**) untuk mengirim notifikasi tiket dari web ticketing (Next.js) ke **Telegram** (mode Telegram-only, mendukung topic/thread) dan/atau **grup WhatsApp teknisi** (1–10 target per request lewat `to` array/`DEFAULT_GROUP_JIDS`; dengan mirror/fallback Telegram opsional serta routing `channel`).

- **Realtime & sinkron** — tidak ada antrean/DB/Redis. `POST /send` baru menjawab setelah WhatsApp mengonfirmasi (ACK server) atau gagal/timeout.
- **Satu atau beberapa target grup** — `to` menerima satu JID atau array JID (maks. 10), atau default via `DEFAULT_GROUP_JIDS`. Semua target diproses berurutan dalam satu request (tetap kena mutex, `MIN_GAP_MS`, dan budget `SEND_TIMEOUT_MS`), dengan response `results[]` per target.
- **Routing channel eksplisit** — field opsional `channel: "whatsapp" | "telegram" | "both"` (default `"both"`, kompatibel mundur). Di mode WhatsApp: `"whatsapp"` hanya WhatsApp (tanpa Telegram), `"telegram"` hanya Telegram (tanpa `to`/fase WhatsApp), `"both"` = WhatsApp + mirror/fallback Telegram. Di mode Telegram-only `"whatsapp"` ditolak `400`; channel `"telegram"` tanpa kredensial Telegram → `503 telegram_disabled`.
- **Aman dari burst** — request diproses berurutan (mutex), ada `MIN_GAP_MS`, presence `composing` 1–2 detik, retry cepat terbatas, dan idempotency `ticketId + pesan + target` selama 24 jam.
- **Hasil selalu jelas** — sukses `200 {status:"sent"}`; gagal `502/503/504 {status:"failed", error, fallback}`. Kegagalan WhatsApp tidak pernah disamarkan sebagai sukses.
- **Telegram mirror/log + fallback opsional** — di mode WhatsApp (`TELEGRAM_ONLY=false`), jika `TELEGRAM_BOT_TOKEN` dan `TELEGRAM_CHAT_ID` diisi maka **setiap** notifikasi dikirim ke WhatsApp **dan** pesan yang sama di-mirror/di-log ke Telegram (sekali per request; `threadId`/`button` ikut ke Telegram), dengan idempotency mirror 24 jam. Jika WhatsApp gagal, Telegram tetap menerima pesan (`fallback`). Peringatan sistem dikirim saat butuh pairing / logged out.
- **Mode Telegram-only** (`TELEGRAM_ONLY=true`) — WhatsApp dinonaktifkan total (tanpa socket, QR, atau `auth_state`); semua notifikasi dikirim langsung ke Telegram. Cocok saat JID grup WhatsApp belum ada / belum siap pairing.
- **Satu proses** — jalan terus-menerus di VPS dengan PM2 atau Docker.

> 📘 **Untuk tim OPS Next.js:** dokumentasi kontrak API lengkap (mode Telegram-only, contoh request/response, idempotency, timeout, keputusan error, klien siap tempel) ada di [`docs/API.md`](docs/API.md).

---

## Daftar isi

1. [Cara kerja singkat](#cara-kerja-singkat)
2. [Struktur proyek](#struktur-proyek)
3. [Instalasi & konfigurasi](#instalasi--konfigurasi)
4. [Menjalankan](#menjalankan)
5. [Pairing pertama kali (scan QR)](#pairing-pertama-kali-scan-qr)
6. [Mencari JID grup lewat GET /groups](#mencari-jid-grup-lewat-get-groups)
7. [Referensi API + contoh curl](#referensi-api--contoh-curl)
8. [Fallback Telegram](#fallback-telegram)
9. [Mode Telegram-only](#mode-telegram-only)
10. [Testing](#testing)
11. [Deploy](#deploy)
12. [Integrasi Next.js](#integrasi-nextjs)
13. [Keputusan desain penting](#keputusan-desain-penting)
14. [Troubleshooting](#troubleshooting)

---

## Cara kerja singkat

```
Next.js ──POST /send──▶ Express (Bearer auth, rate limit, zod)
                           │
                           ▼
                    Idempotency check (ticketId + SHA-256 pesan [+ JID target], TTL 24 jam)
                           │ belum ada
                           ▼
                    Mutex FIFO (menunggu giliran, maks. sampai deadline request)
                           │
                           ▼
                    Cek ulang idempotency & status koneksi
                    Tunggu sisa MIN_GAP_MS sejak percobaan kirim sebelumnya
                    Presence "composing" ──▶ tunggu acak 1–2 detik
                           │
                           ▼
                    sock.sendMessage() ──▶ tunggu ACK server WhatsApp
                       │ gagal sementara          │ ACK ok
                       ▼                          ▼
                    retry 1–2 dtk (maks. MAX_RETRIES,   simpan ke cache idempotency
                    selama sisa waktu cukup)            ──▶ 200 {status:"sent", ...}
                       │ gagal final / timeout / tidak connected
                       ▼
                    Telegram fallback (opsional) ──▶ 502/503/504 {status:"failed", error, fallback}
```

Status koneksi (`GET /status`):

| Status       | Arti                                                                                      | Yang perlu dilakukan                                            |
| ------------ | ----------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `connected`  | Socket terbuka dan siap mengirim                                                          | —                                                               |
| `connecting` | Awal koneksi, reconnect dengan backoff, atau pairing berlangsung                          | Tunggu; cek log bila lama                                       |
| `needs_qr`   | WhatsApp meminta pairing; QR tersedia di `GET /qr`                                        | Scan QR (lihat [bagian pairing](#pairing-pertama-kali-scan-qr)) |
| `logged_out` | Sesi berakhir permanen (401 logged out, 403, 411, atau 440). **Tidak reconnect otomatis** | Reset folder `auth_state`, restart, scan QR ulang               |
| `telegram_only` | Hanya saat `TELEGRAM_ONLY=true`: WhatsApp dinonaktifkan, semua `/send` ke Telegram | Tidak perlu dilakukan apa pun; lihat [Mode Telegram-only](#mode-telegram-only) |

---

## Struktur proyek

```
ops-notifier/
├── src/
│   ├── index.ts          # entry point: wiring, HTTP listen, graceful shutdown, alert Telegram
│   ├── config.ts         # validasi env dengan zod (fail fast)
│   ├── logger.ts         # pino JSON + redaksi
│   ├── whatsapp.ts       # wrapper Baileys: koneksi, reconnect, QR, ACK server, kirim, daftar grup
│   ├── send.ts           # orkestrasi kirim WhatsApp: mutex, gap, composing, retry, timeout, fallback, idempotency
│   ├── send-telegram.ts  # orkestrasi kirim mode TELEGRAM_ONLY (Telegram sebagai channel utama)
│   ├── idempotency.ts    # TTL Map + builder key (hash pesan)
│   ├── mutex.ts          # mutex FIFO ringan yang mendukung timeout antrean
│   ├── telegram.ts       # Telegram Bot API: fallback, channel utama (TELEGRAM_ONLY), alert
│   ├── alerts.ts         # teks peringatan sistem
│   ├── routes.ts         # route handler, Bearer auth timing-safe, rate limit, skema zod
│   ├── app.ts            # factory Express app (middleware + error handler)
│   ├── errors.ts         # WaSendError + helper error
│   └── types.ts          # kontrak/tipe bersama
├── docs/API.md           # dokumentasi API untuk project OPS Next.js (mode Telegram-only)
├── test/                 # unit test (vitest): idempotency, timeout/retry, routes, config, telegram
├── examples/nextjs/      # fungsi pemanggil siap tempel untuk project ticketing
├── ecosystem.config.cjs  # PM2 (1 instance, fork mode)
├── Dockerfile
├── docker-compose.yml
├── .yarnrc.yml           # konfigurasi Yarn 4 (node-modules linker)
├── yarn.lock             # lockfile dependency (package manager: Yarn 4)
├── .env.example
└── .gitignore
```

---

## Instalasi & konfigurasi

Kebutuhan: **Node.js 20+** (disarankan 22 LTS) dan **Yarn 4** (dipin lewat field `packageManager` di `package.json`; aktifkan dengan `corepack enable`, atau pakai Yarn 4 yang sudah terpasang). Tidak perlu database, Redis, atau build tools native.

```bash
corepack enable         # sekali saja, agar `yarn` memakai versi dari package.json
yarn install --immutable
cp .env.example .env    # lalu edit .env
```

Isi minimal agar bisa start: `API_TOKEN` (≥ 16 karakter). Untuk langsung jalan tanpa WhatsApp (hanya Telegram), isi juga `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, dan `TELEGRAM_ONLY=true` — lihat [Mode Telegram-only](#mode-telegram-only) dan lewati bagian pairing. Buat token acak:

```bash
openssl rand -hex 32
```

### Variabel environment

| Variabel               | Wajib | Default        | Keterangan                                                                   |
| ---------------------- | ----- | -------------- | ---------------------------------------------------------------------------- |
| `API_TOKEN`            | ya    | —              | Bearer token untuk semua endpoint kecuali `/health`. Minimal 16 karakter.    |
| `HOST`                 | tidak | `127.0.0.1`    | Alamat bind. Biarkan loopback bila Next.js di VPS yang sama.                 |
| `PORT`                 | tidak | `3001`         | Port HTTP.                                                                   |
| `AUTH_DIR`             | tidak | `./auth_state` | Folder multi-file auth state Baileys. Harus persisten (volume).              |
| `DEFAULT_GROUP_JID`    | tidak | —              | JID grup tujuan default (`...@g.us`). Boleh kosong bila `to` selalu dikirim. |
| `DEFAULT_GROUP_JIDS`   | tidak | —              | Beberapa JID grup default dipisah koma (maks. 10). Jika diisi, **menggantikan** `DEFAULT_GROUP_JID`. |
| `SEND_TIMEOUT_MS`      | tidak | `15000`        | Batas total satu request `/send` (antre + gap + composing + retry + ACK).    |
| `MIN_GAP_MS`           | tidak | `1500`         | Jeda minimal sejak percobaan kirim sebelumnya selesai.                       |
| `MAX_RETRIES`          | tidak | `2`            | Retry cepat maksimal setelah percobaan pertama (0–5).                        |
| `TELEGRAM_BOT_TOKEN`   | tidak | —              | Token bot dari @BotFather. Harus diisi bersama `TELEGRAM_CHAT_ID`.           |
| `TELEGRAM_CHAT_ID`     | tidak | —              | ID chat/grup admin penerima mirror/log + fallback (mode WhatsApp) & alert.  |
| `TELEGRAM_ONLY`        | tidak | `false`        | `true` = WhatsApp dinonaktifkan total, Telegram jadi channel utama. Wajib isi kedua variabel Telegram di atas. Lihat [Mode Telegram-only](#mode-telegram-only). |
| `LOG_LEVEL`            | tidak | `info`         | `fatal \| error \| warn \| info \| debug \| silent`.                         |
| `RATE_LIMIT_WINDOW_MS` | tidak | `60000`        | Jendela rate limit per IP (endpoint selain `/health`).                       |
| `RATE_LIMIT_MAX`       | tidak | `60`           | Maksimum request per jendela per IP.                                         |
| `TRUST_PROXY`          | tidak | `0`            | Jumlah hop reverse proxy tepercaya (isi `1` di belakang nginx/Caddy).        |

Catatan:

- Nilai kosong (`KEY=`) dianggap tidak di-set, jadi default berlaku.
- `TELEGRAM_BOT_TOKEN` dan `TELEGRAM_CHAT_ID` harus diisi keduanya atau dikosongkan keduanya; jika hanya salah satu, service menolak start.
- `TELEGRAM_ONLY=true` mewajibkan `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID`; jika tidak, service menolak start.
- Config dibaca sekali saat start. Setelah mengubah `.env` (mis. mengisi `DEFAULT_GROUP_JID` atau `TELEGRAM_ONLY`), **restart** proses/container.
- `auth_state/` dan `.env` sudah masuk `.gitignore`. Jangan pernah commit isinya.

---

## Menjalankan

```bash
yarn dev         # development: tsx watch src/index.ts
yarn build       # compile TypeScript -> dist/
yarn start       # production: node dist/index.js
yarn test        # unit test (vitest)
yarn typecheck
```

Saat start, log JSON akan muncul. Contoh baris penting:

```json
{"level":30,"component":"whatsapp","msg":"starting WhatsApp connection"}
{"level":30,"host":"127.0.0.1","port":3001,"msg":"ops-notifier listening"}
```

Cek cepat:

```bash
curl http://127.0.0.1:3001/health
# {"ok":true}
```

---

## Pairing pertama kali (scan QR)

1. **Siapkan `.env`** dengan `API_TOKEN`. `DEFAULT_GROUP_JID` boleh dikosongkan dulu. Jika ingin alert/fallback Telegram, isi `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID`.
2. **Jalankan service** (`yarn start`, `yarn dev`, `pm2 start ecosystem.config.cjs`, atau `docker compose up -d --build`).
3. Beberapa detik kemudian status menjadi `needs_qr`:

   ```bash
   curl -s -H "Authorization: Bearer $API_TOKEN" http://127.0.0.1:3001/status
   # {"status":"needs_qr","lastSentAt":null}
   ```

4. **Ambil QR dan simpan sebagai PNG** (QR berupa teks + data URL PNG; QR berganti kira-kira setiap 20 detik, jadi lakukan cepat):

   ```bash
   # Opsi A: node (tanpa dependensi tambahan)
   # Ditulis dengan kutip tunggal dan tanpa tanda "!" agar aman dari history
   # expansion bash ("event not found") saat ditempel di terminal interaktif.
   curl -s -H "Authorization: Bearer $API_TOKEN" http://127.0.0.1:3001/qr > qr.json
   node -e 'const fs=require("fs");const j=JSON.parse(fs.readFileSync("qr.json","utf8"));if(j.dataUrl){fs.writeFileSync("qr.png",Buffer.from(j.dataUrl.split(",")[1],"base64"));console.log("qr.png tersimpan")}else{console.error("QR belum siap / status bukan needs_qr:",JSON.stringify(j));process.exit(1)}'

   # Opsi B: butuh jq + base64
   curl -s -H "Authorization: Bearer $API_TOKEN" http://127.0.0.1:3001/qr > qr.json
   jq -r '.dataUrl // empty' qr.json | sed 's#^data:image/png;base64,##' | base64 -d > qr.png
   ```

   Buka `qr.png` (mis. `scp` ke laptop Anda), atau kalau service jalan di laptop/VPS dengan desktop, buka langsung filenya. Jika QR sudah kedaluwarsa, ulangi perintah di atas untuk mengambil QR terbaru.

5. **Scan dari HP** yang nomornya akan dipakai sebagai pengirim: WhatsApp → **Setelan → Perangkat Tertaut → Tautkan perangkat** → arahkan kamera ke `qr.png`.
   > Gunakan nomor khusus/terpisah bila memungkinkan, dan jadikan akun itu anggota grup teknisi. Service ini hanya mengirim, tidak membaca/membalas chat.
6. Setelah scan berhasil, Baileys memutus koneksi sekali (`restartRequired` 515) lalu langsung reconnect otomatis. Status berubah menjadi `connected`:

   ```bash
   curl -s -H "Authorization: Bearer $API_TOKEN" http://127.0.0.1:3001/status
   # {"status":"connected","lastSentAt":null}
   ```

7. Sesi tersimpan di `AUTH_DIR` (`./auth_state` atau volume Docker `/app/auth_state`). Restart berikutnya tidak perlu scan lagi selama sesi masih valid.
8. Jika semua QR kedaluwarsa sebelum sempat di-scan, service otomatis reconnect dengan backoff dan menampilkan QR baru di `GET /qr` — cukup ulangi langkah 4. Jika status menjadi `logged_out`, ikuti [Troubleshooting](#troubleshooting).

**Lupa/hapus sesi (pairing ulang):** hentikan service, kosongkan folder auth state, jalankan lagi, lalu scan QR baru.

```bash
# lokal / PM2
pm2 stop ops-notifier && rm -rf auth_state/* && pm2 start ops-notifier

# Docker (nama volume = <nama-folder-project>_ops_auth_state; cek: docker volume ls | grep ops_auth_state)
docker compose down && docker volume rm <nama-folder-project>_ops_auth_state && docker compose up -d
```

---

## Mencari JID grup lewat GET /groups

Saat status `connected`, panggil:

```bash
curl -s -H "Authorization: Bearer $API_TOKEN" http://127.0.0.1:3001/groups | jq
```

```json
{
  "groups": [
    {
      "jid": "120363012345678901@g.us",
      "name": "Teknisi IT",
      "participants": 12
    },
    {
      "jid": "120363098765432109@g.us",
      "name": "Teknisi Lapangan",
      "participants": 8
    }
  ]
}
```

Salin `jid` grup teknisi ke `.env`:

```dotenv
DEFAULT_GROUP_JID=120363012345678901@g.us
```

Restart service, lalu uji kirim:

```bash
curl -s -X POST http://127.0.0.1:3001/send \
  -H "Authorization: Bearer $API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"ticketId":"T-1001","message":"Tes notifikasi ops-notifier"}'
```

Akun WhatsApp harus sudah menjadi anggota grup tersebut. Jika belum, `sendMessage` akan gagal (`send_error`).

---

## Referensi API + contoh curl

Semua endpoint kecuali `/health` wajib memakai header:

```
Authorization: Bearer <API_TOKEN>
```

Token salah/tidak ada → `401 {"error":"unauthorized"}`. Melebihi rate limit → `429 {"error":"rate_limited"}`.

Variabel bantu untuk contoh di bawah:

```bash
export WA_URL=http://127.0.0.1:3001
export API_TOKEN=token-yang-sama-dengan-dot-env
```

### 1. `POST /send`

Body JSON:

| Field      | Tipe   | Wajib | Keterangan                                                                                    |
| ---------- | ------ | ----- | --------------------------------------------------------------------------------------------- |
| `message`  | string | ya    | Teks pesan (1–65.536 karakter, tidak boleh kosong/spasi saja).                                |
| `ticketId` | string | tidak | ID tiket (maks. 128, tanpa karakter kontrol). Jika diisi, dipakai untuk idempotency 24 jam.    |
| `threadId` | integer \| string digit | tidak | **Opsional:** ID topic/thread Telegram (integer positif atau string digit positif, mis. `12345` / `"12345"`). Kosong/`null` = tidak mengirim `message_thread_id` (perilaku lama). Nilai tidak valid → `400`. Dipakai untuk pengiriman Telegram (mode Telegram-only maupun mirror Telegram di mode WhatsApp); pengiriman WhatsApp mengabaikannya. Detail: [`docs/API.md` §4.8](docs/API.md#48-mengirim-ke-topicthread-telegram-threadid). |
| `channel`  | `"whatsapp"` \| `"telegram"` \| `"both"` | tidak | Routing channel, default `"both"` (perilaku lama). Mode WhatsApp: `"whatsapp"` hanya WhatsApp (tanpa Telegram, `fallback:"disabled"`), `"telegram"` hanya Telegram (tanpa `to`/WhatsApp; kredensial kosong → `503 telegram_disabled`), `"both"` = WhatsApp + mirror/fallback Telegram. Mode Telegram-only: kosong/`"telegram"`/`"both"` = Telegram; `"whatsapp"` → `400`. |
| `to`       | string \| string[] | tidak | Satu JID grup (`...@g.us`) atau array 1–10 JID grup unik. Jika kosong dipakai `DEFAULT_GROUP_JIDS` (atau `DEFAULT_GROUP_JID`). Hanya JID grup yang diterima. Tidak diperlukan/diabaikan untuk mode Telegram-only atau `channel:"telegram"`. Array duplikat / kosong / >10 / ada JID invalid → `400`. |

**Sukses — HTTP 200**

```bash
curl -s -X POST http://127.0.0.1:3001/send \
  -H "Authorization: Bearer $API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"ticketId":"T-1042","message":"🎫 Tiket baru #1042: printer lantai 2 macet."}'
```

```json
{
  "status": "sent",
  "channel": "whatsapp",
  "messageId": "3EB0C5F1A2B3C4D5E6F70819",
  "sentAt": "2026-12-21T04:15:02.418Z"
}
```

Jika `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID` diisi di mode WhatsApp, pesan juga di-mirror/di-log ke Telegram dan response sukses menyertakan `"telegram": "sent" | "duplicate" | "failed"` (contoh: `"telegram": "sent"`) — hanya untuk `channel:"both"`/default. Jika kredensial Telegram kosong, field `telegram` tidak ada. Jika mirror Telegram gagal, WhatsApp tetap sukses (`status: "sent"`, `telegram: "failed"`).

**Routing channel (`channel`, opsional, default `"both"`):**

- `channel:"whatsapp"` (mode WhatsApp): hanya WhatsApp (1..10 target); tetap memakai mutex/`MIN_GAP_MS`/idempotency per JID; **tidak** menjalankan Telegram mirror/fallback; response sukses tanpa field `telegram`; kegagalan `fallback:"disabled"`.
- `channel:"telegram"` (mode WhatsApp): hanya Telegram, skip seluruh fase WhatsApp/tidak butuh `to`; memakai `threadId`/`button`, retry internal Telegram, dan key idempotency Telegram yang sama dengan mirror `"both"` (replay tidak mengirim dobel). Sukses: `200 {status:"sent",channel:"telegram",messageId,sentAt,duplicate?}`; gagal: `502/504 {status:"failed",error,fallback:"telegram_failed"}`; kredensial Telegram kosong: `503 {status:"failed",error:"telegram_disabled",fallback:"disabled"}`.
- `channel:"both"`/tidak dikirim: perilaku lama (WhatsApp + mirror/fallback Telegram).
- Mode `TELEGRAM_ONLY=true`: channel kosong/`"telegram"`/`"both"` = Telegram; `channel:"whatsapp"` → `400 invalid_request` issue path `channel`.
- `threadId`/`button` hanya memengaruhi Telegram (channel `telegram` maupun mirror `both`); `to` hanya untuk WhatsApp (channel `whatsapp`/`both`).

**Duplikat (ticketId + isi pesan sama sudah sukses dalam 24 jam) — HTTP 200**

Pesan **tidak dikirim ulang**; response sukses sebelumnya dikembalikan dengan `duplicate: true`:

```json
{
  "status": "sent",
  "channel": "whatsapp",
  "messageId": "3EB0C5F1A2B3C4D5E6F70819",
  "sentAt": "2026-12-21T04:15:02.418Z",
  "duplicate": true
}
```

**Gagal — HTTP 502 / 503 / 504**

```json
{ "status": "failed", "error": "send_error", "fallback": "telegram_sent" }
{ "status": "failed", "error": "whatsapp_disconnected", "fallback": "disabled" }
{ "status": "failed", "error": "send_timeout", "fallback": "telegram_failed" }
```

| HTTP  | `error`                 | Kapan                                                                                       | `fallback`                                         |
| ----- | ----------------------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `502` | `send_error`            | WhatsApp menolak pesan (NACK/4xx) atau error pengiriman setelah retry habis                 | `telegram_sent` \| `telegram_failed` \| `disabled` |
| `503` | `whatsapp_disconnected` | Status bukan `connected` (langsung gagal, tanpa antre) atau koneksi putus saat menunggu ACK | idem                                               |
| `504` | `send_timeout`          | `SEND_TIMEOUT_MS` habis saat antre, menunggu ACK, atau jatah retry tidak cukup              | idem                                               |

`fallback` selalu menunjukkan hasil Telegram: `telegram_sent` (terkirim), `telegram_failed` (gagal), `disabled` (Telegram tidak dikonfigurasi). **Status tetap `failed`** untuk channel WhatsApp.

**Multi-target WhatsApp (`to` array / `DEFAULT_GROUP_JIDS`)** — jika target efektif lebih dari satu, response memakai bentuk `results[]`. Target diproses **berurutan** dalam satu request (bukan paralel) memakai mutex & `MIN_GAP_MS` yang sama; budget `SEND_TIMEOUT_MS` dipakai bersama. Idempotency disimpan **per target** (`ticketId + pesan + JID`), sehingga pesan/tiket yang sama ke grup berbeda tetap terkirim, dan retry setelah sukses parsial hanya mengirim ke target yang belum sukses.

```bash
curl -s -X POST "$WA_URL/send" -H "Authorization: Bearer $API_TOKEN" -H "Content-Type: application/json" \
  -d '{"to":["120363012345678901@g.us","120363098765432109@g.us"],"ticketId":"T-1042","message":"Tiket baru #1042"}'
```

```jsonc
// Semua target sukses — HTTP 200 (tambahan "telegram":"sent" bila Telegram dikonfigurasi)
{
  "status": "sent",
  "channel": "whatsapp",
  "telegram": "sent",
  "results": [
    { "to": "120363012345678901@g.us", "status": "sent", "channel": "whatsapp", "messageId": "MSG-A", "sentAt": "..." },
    { "to": "120363098765432109@g.us", "status": "sent", "channel": "whatsapp", "messageId": "MSG-B", "sentAt": "..." }
  ]
}

// Sebagian sukses, sebagian gagal — HTTP 207 (fallback Telegram dikirim SEKALI per request)
{
  "status": "partial",
  "channel": "whatsapp",
  "fallback": "telegram_sent",
  "results": [
    { "to": "120363012345678901@g.us", "status": "sent", "channel": "whatsapp", "messageId": "MSG-A", "sentAt": "..." },
    { "to": "120363098765432109@g.us", "status": "failed", "error": "send_error", "fallback": "telegram_sent" }
  ]
}

// Semua target gagal — HTTP 502/503/504 (error mengikuti prioritas send_timeout > send_error > whatsapp_disconnected)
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

Response duplikat multi-target tetap `200` dengan `status: "sent"`; tiap item di `results` yang berasal dari cache punya `duplicate: true`. Jika target efektif hanya **satu** (termasuk `to:["satu-jid"]`), bentuk response tetap sama persis dengan kontrak lama di atas (**tanpa** `results`). `to` yang eksplisit selalu menggantikan `DEFAULT_GROUP_JID(S)`. Multi-target ini fitur mode WhatsApp; di `TELEGRAM_ONLY=true`, `to` tetap diabaikan dan Telegram tetap satu chat + satu `threadId` per request.

**Mode `TELEGRAM_ONLY=true`** — tidak ada percobaan ke WhatsApp sama sekali; Telegram adalah channel utama:

```json
// sukses — HTTP 200 (messageId = message_id dari Telegram)
{ "status": "sent", "channel": "telegram", "messageId": "4242", "sentAt": "2026-12-21T04:15:02.418Z" }

// duplikat — HTTP 200 (tidak dikirim ulang)
{ "status": "sent", "channel": "telegram", "messageId": "4242", "sentAt": "2026-12-21T04:15:02.418Z", "duplicate": true }

// gagal permanen — HTTP 502; timeout / jatah retry habis — HTTP 504
{ "status": "failed", "error": "send_error", "fallback": "telegram_failed" }
{ "status": "failed", "error": "send_timeout", "fallback": "telegram_failed" }
```

`to` dan `DEFAULT_GROUP_JID` tidak diperlukan. Idempotency `ticketId + pesan` tetap berlaku untuk pengiriman Telegram yang sukses. Detail di [Mode Telegram-only](#mode-telegram-only).

**Topic Telegram (`threadId`, opsional):** jika `TELEGRAM_CHAT_ID` adalah supergroup dengan fitur **Topics** aktif, tambahkan `"threadId": 12345` (integer positif atau string digit `"12345"`) untuk mengirim ke topic tertentu (mis. "Tiket Baru", "Aktivitas Teknisi"). Tanpa `threadId`, pesan masuk ke chat utama persis seperti sebelumnya. `threadId` ikut menjadi bagian key idempotency: pesan sama ke topic berbeda dikirim ke masing-masing topic, sedangkan replay `ticketId + message + threadId` yang sama → `duplicate: true`. Nilai tidak valid (`0`, negatif, desimal, `"abc"`, object, dll.) → `400 { "error": "invalid_request", "issues": [{ "path": "threadId", "message": "threadId must be a positive integer" }] }`. Cara mendapatkan ID topic, prasyarat, dan contoh lengkap: [`docs/API.md` §4.8](docs/API.md#48-mengirim-ke-topicthread-telegram-threadid).

**Update perkembangan tiket (tanpa fitur edit pesan):** service ini tidak menyediakan endpoint edit pesan. Untuk mengabari perkembangan tiket, panggil `POST /send` lagi dengan `ticketId` yang **sama** dan teks yang **berbeda** (sertakan penanda revisi deterministik, mis. `rev N` dari data tiket) → terkirim sebagai **pesan baru**; teks yang sama persis dalam 24 jam → `duplicate: true` dan tidak dikirim ulang. Pola lengkap, tabel skenario, dan contoh kode ada di [`docs/API.md` §5.4](docs/API.md#54-pola-update-perkembangan-tiket-tanpa-fitur-edit-pesan).

**Input salah — HTTP 400**

```bash
curl -s -X POST http://127.0.0.1:3001/send \
  -H "Authorization: Bearer $API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"to":"628123456789@s.whatsapp.net","message":"halo"}'
```

```json
{
  "error": "invalid_request",
  "issues": [
    {
      "path": "to",
      "message": "to must be a WhatsApp group JID (for example 120363012345678901@g.us)"
    }
  ]
}
```

JSON rusak → `400 {"error":"invalid_json"}`. Body > 100kb → `413 {"error":"payload_too_large"}`.

<details>
<summary>Contoh semua varian curl POST /send</summary>

```bash
# Memakai DEFAULT_GROUP_JID, dengan ticketId
curl -s -X POST "$WA_URL/send" -H "Authorization: Bearer $API_TOKEN" -H "Content-Type: application/json" \
  -d '{"ticketId":"T-1042","message":"Tiket baru #1042"}'

# Menentukan grup secara eksplisit lewat "to"
curl -s -X POST "$WA_URL/send" -H "Authorization: Bearer $API_TOKEN" -H "Content-Type: application/json" \
  -d '{"to":"120363012345678901@g.us","ticketId":"T-1042","message":"Tiket baru #1042"}'

# Tanpa ticketId (tidak di-dedupe)
curl -s -X POST "$WA_URL/send" -H "Authorization: Bearer $API_TOKEN" -H "Content-Type: application/json" \
  -d '{"message":"Pesan uji coba"}'
```

</details>

### 2. `GET /status`

```bash
curl -s -H "Authorization: Bearer $API_TOKEN" http://127.0.0.1:3001/status
```

```json
{ "status": "connected", "lastSentAt": "2026-12-21T04:15:02.418Z" }
```

`lastSentAt` adalah waktu (ISO-8601) pesan terakhir yang sukses terkirim di proses ini, atau `null` bila belum ada / setelah restart. Contoh saat belum terhubung:

```json
{ "status": "needs_qr", "lastSentAt": null }
```

Saat `TELEGRAM_ONLY=true`, WhatsApp tidak berjalan sehingga statusnya selalu:

```json
{ "status": "telegram_only", "lastSentAt": "2026-12-21T04:15:02.418Z" }
```

### 3. `GET /qr`

Hanya tersedia saat status `needs_qr`.

```bash
curl -s -H "Authorization: Bearer $API_TOKEN" http://127.0.0.1:3001/qr
```

```json
{
  "status": "needs_qr",
  "qr": "2@KQ2YUIr9BsktALGDj0qOqlhvKGmZRp94924jVQEIbvmEww25yfG7kxpI3RYx3/otLu9p+7DthIOIPWTIaa1oZ56yQeoW93tgHh0=,KgcezNWCZ2WmlyakbKON9By4x9VSmm2J+RYdZJt5VCQ=,taeKNbduMGLXk0X1p5Mh+jc9yCzI4ffSCWZctm47f0Y=,ZmlUB1sBbOg+bQ41tL3Hi6dTSUzQx+Ok/qkU7KXJyk=",
  "dataUrl": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAUAAAADwCAYAAABx2QwY...",
  "updatedAt": "2026-12-21T03:52:40.066Z"
}
```

Saat status lain (mis. sudah `connected` atau `logged_out`) → **HTTP 409**:

```json
{ "status": "connected", "error": "qr_not_available" }
```

Pada `TELEGRAM_ONLY=true` selalu `409 { "status": "telegram_only", "error": "qr_not_available" }` karena tidak ada pairing WhatsApp.

`dataUrl` bisa `null` sangat singkat tepat setelah QR baru muncul (sedang dirender); `qr` (teks) sudah tersedia dan bisa di-render sendiri bila perlu.

### 4. `GET /groups`

```bash
curl -s -H "Authorization: Bearer $API_TOKEN" http://127.0.0.1:3001/groups
```

```json
{
  "groups": [
    {
      "jid": "120363012345678901@g.us",
      "name": "Teknisi IT",
      "participants": 12
    }
  ]
}
```

Saat belum `connected` → **HTTP 503**:

```json
{ "status": "connecting", "error": "whatsapp_disconnected" }
```

Jika query ke WhatsApp gagal/timeout (15 detik) → **HTTP 502**:

```json
{ "status": "connected", "error": "group_fetch_failed" }
```

Pada `TELEGRAM_ONLY=true`, endpoint ini tidak tersedia → **HTTP 503**:

```json
{ "status": "telegram_only", "error": "whatsapp_disabled" }
```

### 5. `GET /health`

Tanpa auth, tanpa rate limit, tanpa log. Hanya untuk mengecek proses hidup.

```bash
curl -s http://127.0.0.1:3001/health
```

```json
{ "ok": true }
```

`/health` tidak mengecek koneksi WhatsApp — gunakan `GET /status` untuk itu.

---

## Fallback Telegram (dan mirror/log di mode WhatsApp)

Aktif hanya jika `TELEGRAM_BOT_TOKEN` **dan** `TELEGRAM_CHAT_ID` diisi. Jika kosong keduanya, mode WhatsApp berjalan tanpa Telegram (`fallback: "disabled"`).

- **Mode WhatsApp (`TELEGRAM_ONLY=false`) — Telegram ON bersamaan dengan WhatsApp:** setiap `POST /send` mengirim ke grup WhatsApp dan **juga** mengirim teks `message` yang sama ke `TELEGRAM_CHAT_ID` (dipotong menjadi 4.096 karakter bila lebih panjang), **sekali per request** (bukan per target multi-target). `threadId`/`button` diteruskan ke pengiriman Telegram mirror ini, dan mirror punya idempotency sendiri selama 24 jam (`ticketId + pesan + threadId + button`).
  - Jika WhatsApp sukses: response tetap `200` dan menyertakan field `telegram: "sent" | "duplicate" | "failed"` (field tidak ada bila kredensial Telegram kosong). Jika mirror Telegram gagal, WhatsApp tetap dianggap terkirim (`status: "sent"`, `telegram: "failed"`); replay payload yang sama akan mengulang mirror tanpa mengirim ulang WhatsApp.
  - Jika WhatsApp gagal (setelah retry) atau sedang tidak `connected`: Telegram tetap menerima pesan (fallback); response tetap `status: "failed"` dengan `fallback: "telegram_sent" | "telegram_failed" | "disabled"` (atau `207 partial` untuk multi-target).
  - Timeout request Telegram mirror/fallback 5 detik (satu percobaan, tanpa retry internal).
- Saat status berubah menjadi `needs_qr` atau `logged_out`, dikirim peringatan sistem ke chat yang sama. Alert di-dedupe: QR yang berganti tiap 20 detik atau reconnect berulang tidak akan spam; alert dikirim sekali sampai koneksi kembali `connected`.
- Di mode Telegram-only (`TELEGRAM_ONLY=true`), Telegram adalah channel utama (bukan mirror) dengan retry internal sendiri; lihat bagian berikut.

Menyiapkan bot:

1. Buat bot di [@BotFather](https://t.me/BotFather) → salin token ke `TELEGRAM_BOT_TOKEN`.
2. Kirim pesan apa saja ke bot (atau tambahkan bot ke grup admin), lalu ambil chat id (mis. `https://api.telegram.org/bot<TOKEN>/getUpdates` → `result[0].message.chat.id`; untuk grup biasanya negatif, mis. `-1001234567890`). Isi ke `TELEGRAM_CHAT_ID`.
3. Restart service.

> Saat `TELEGRAM_ONLY=true`, Telegram bukan lagi fallback melainkan channel utama; lihat bagian berikut.

---

## Mode Telegram-only

Untuk menjalankan notifikasi hanya lewat Telegram — misalnya saat JID grup WhatsApp belum ada atau nomor pengirim belum siap di-pair — set:

```dotenv
TELEGRAM_BOT_TOKEN=123456789:AA...
TELEGRAM_CHAT_ID=-1001234567890
TELEGRAM_ONLY=true
```

`DEFAULT_GROUP_JID` tidak perlu diisi. `TELEGRAM_BOT_TOKEN` dan `TELEGRAM_CHAT_ID` wajib diisi; jika tidak, service menolak start.

**Yang terjadi saat `TELEGRAM_ONLY=true`:**

- Baileys **tidak dijalankan sama sekali**: tidak ada koneksi WebSocket ke WhatsApp, tidak ada QR/pairing, tidak ada alert "butuh pairing" ke Telegram, dan folder `AUTH_DIR` tidak disentuh.
- Setiap `POST /send` langsung dikirim ke `TELEGRAM_CHAT_ID` lewat Bot API `sendMessage` (teks > 4.096 karakter dipotong). Tidak ada presence `composing` dan tidak ada channel cadangan kedua. Jika `threadId` dikirim, `message_thread_id` disertakan sehingga pesan masuk ke topic tersebut; tanpa `threadId`, payload ke Telegram sama persis seperti sebelumnya.
- Pipeline tetap sama pengamanannya: idempotency `ticketId [+ threadId] + pesan` (TTL 24 jam, hanya yang sukses yang di-cache), antrean FIFO (mutex), `MIN_GAP_MS`, retry dengan jeda 1–2 detik maksimal `MAX_RETRIES` selama sisa waktu cukup, dan batas total `SEND_TIMEOUT_MS`.
- `ticketId` + pesan yang sama yang dikirim ulang dalam 24 jam → `200` dengan `duplicate: true`; Telegram tidak dikirimi pesan kedua. Bila `threadId` diberikan, `threadId` menjadi komponen tambahan key: topic berbeda = key berbeda (keduanya terkirim), replay dengan `threadId` sama = duplikat.
- `GET /status` → `{ "status": "telegram_only", "lastSentAt": ... }`; `GET /qr` → `409 qr_not_available`; `GET /groups` → `503 whatsapp_disabled`. `/health` dan autentikasi Bearer tetap sama.
- Klasifikasi error Telegram: `429` (rate limit), `5xx`, timeout, dan error jaringan → di-retry; `4xx` lain (chat id salah, bot diblokir/dikeluarkan dari grup) → gagal permanen tanpa retry → `502 send_error`.
- Saat gagal, `fallback` selalu `telegram_failed` karena tidak ada channel lain; `error` bernilai `send_error` (HTTP 502) atau `send_timeout` (HTTP 504).

**Contoh `.env` Telegram-only:**

```dotenv
API_TOKEN=<token-acak>
PORT=3001
TELEGRAM_BOT_TOKEN=123456789:AA...
TELEGRAM_CHAT_ID=-1001234567890
TELEGRAM_ONLY=true
SEND_TIMEOUT_MS=15000
MIN_GAP_MS=1500
MAX_RETRIES=2
```

**Tes:**

```bash
curl -s -H "Authorization: Bearer $API_TOKEN" http://127.0.0.1:3001/status
# {"status":"telegram_only","lastSentAt":null}

curl -s -X POST http://127.0.0.1:3001/send \
  -H "Authorization: Bearer $API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"ticketId":"TEST-TG-001","message":"Tes ops-notifier via Telegram."}'
# 200 {"status":"sent","channel":"telegram","messageId":"4242","sentAt":"..."}

# kirim ulang body yang sama -> tidak dikirim dua kali
# 200 {...,"duplicate":true}
```

**Kembali ke mode WhatsApp:** kosongkan atau `false`-kan `TELEGRAM_ONLY`, isi `DEFAULT_GROUP_JID`, restart service, lalu ikuti langkah [pairing](#pairing-pertama-kali-scan-qr). Cache idempotency ada di memori sehingga otomatis kosong setelah restart. `TELEGRAM_*` boleh tetap diisi — Telegram lalu kembali berperan sebagai fallback + pengirim alert.

---

## Testing

```bash
yarn test
```

Unit test (vitest, tanpa jaringan, WhatsApp di-mock):

- `test/idempotency.test.ts` — TTL 24 jam, expiry, eviksi saat penuh, key `ticketId + hash(pesan)` stabil (termasuk bentuk key lama tanpa `threadId`), key dengan `threadId` terpisah antar topic, dan tidak menyimpan teks pesan mentah.
- `test/send.test.ts` — dengan transport WhatsApp palsu dan jam virtual:
  - sukses: composing → jeda → kirim → `200 {status:"sent", ...}`;
  - duplikat berurutan dan **duplikat bersamaan** (hanya satu kiriman ke WhatsApp);
  - kegagalan tidak di-cache; retry retryable dengan jeda, berhenti di `MAX_RETRIES`, NACK permanen tidak di-retry;
  - timeout ACK → `504 send_timeout` + fallback; retry berhenti saat sisa waktu tidak cukup → `504`; antrean yang terlalu lama → `504` tanpa mengirim;
  - status tidak `connected` → langsung `503 whatsapp_disconnected` tanpa menunggu;
  - request bersamaan diproses berurutan dengan jeda `MIN_GAP_MS`;
  - multi-target: pengiriman berurutan dengan gap antar target, idempotency per JID, replay semua target `duplicate: true`, parsial `207` + fallback sekali, gagal semua `502` + fallback sekali, budget habis di tengah batch → target sisa `send_timeout`, dan disconnected gagal cepat tanpa mengirim.
- `test/whatsapp-ack.test.ts` — konfirmasi ACK server dengan socket palsu: ACK yang cocok, ACK yang datang sebelum `sendMessage()` selesai, NACK (`error` di ACK) tidak di-retry, timeout, koneksi putus sebelum ACK, pemetaan error 4xx/408.
- `test/whatsapp-policy.test.ts` — policy reconnect (515 langsung, 401/403/411/440 berhenti, backoff 1s→30s, QR habis saat pairing tetap retry) dan teks alert sistem.
- `test/telegram-only.test.ts` — mode `TELEGRAM_ONLY`: sukses `channel:"telegram"`, idempotency (berurutan, bersamaan, gagal tidak di-cache), retry & timeout dengan jam virtual, error permanen tidak di-retry, serialisasi + `MIN_GAP_MS`, serta `threadId` (forwarding, replay per topic, topic berbeda = key berbeda, log berisi `threadId` tanpa isi pesan).
- `test/thread-id.test.ts` — test full-stack HTTP → sender → Telegram (fetch palsu) untuk `threadId`: tanpa `threadId` tidak ada `message_thread_id`, integer & string digit, nilai invalid → `400`, replay → `duplicate: true` tanpa panggilan kedua, topic berbeda → keduanya terkirim, idempotency tanpa `threadId` tetap jalan, error topic Telegram → `502 send_error` tanpa retry.
- `test/routes.test.ts` — `/health` publik, Bearer auth (401), validasi zod (400) termasuk `threadId` (integer/string digit/`null`/kosong/invalid), JSON rusak, pass-through 502/503/504, `/qr` hanya saat `needs_qr`, `/groups`, rate limit 429, 404, serta mode `TELEGRAM_ONLY` (tanpa `to`, `/status`, `/qr`, `/groups`).
- `test/config.test.ts`, `test/telegram.test.ts` — validasi env (termasuk `TELEGRAM_ONLY`, `DEFAULT_GROUP_JIDS`), perilaku Telegram untuk `sendFallback`, `sendPrimary` (message_id, klasifikasi retryable, batas timeout, `message_thread_id` hanya saat `threadId` ada), dan truncation.

---

## Deploy

### PM2 (VPS)

```bash
cd /opt/ops-notifier
yarn install --immutable
yarn build
cp .env.example .env && nano .env

pm2 start ecosystem.config.cjs
pm2 save
pm2 startup     # ikuti perintah yang dicetak agar auto-start saat reboot

pm2 logs ops-notifier
pm2 status
```

- `ecosystem.config.cjs` memakai **1 instance, mode fork**. Jangan pakai cluster mode atau menambah instance dengan `auth_state` yang sama — dua socket dengan kredensial yang sama akan saling menendang (`440 connectionReplaced`).
- `.env` dimuat oleh aplikasi dari `cwd` (`__dirname`).
- Update: `git pull && yarn install --immutable && yarn build && pm2 restart ops-notifier`.
- Pairing: ikuti [langkah pairing](#pairing-pertama-kali-scan-qr) dari VPS (curl ke `127.0.0.1:3001`).

### Docker Compose

```bash
cp .env.example .env && nano .env      # isi API_TOKEN, DEFAULT_GROUP_JID, dll.
docker compose up -d --build
docker compose logs -f ops-notifier
curl http://127.0.0.1:3001/health
```

- `Dockerfile` memakai Corepack + Yarn 4: `yarn install --immutable` di stage build dan runtime, `yarn build` di stage build, lalu `yarn cache clean` di stage runtime.
- `docker-compose.yml` meng-override `HOST=0.0.0.0`, `PORT=3001`, `AUTH_DIR=/app/auth_state` di dalam container.
- Port hanya dipublikasikan di loopback VPS: `127.0.0.1:3001:3001`.
- Auth state disimpan di named volume `ops_auth_state` → persisten saat container dibuat ulang / update image.
- Update: `git pull && docker compose up -d --build`.
- Pairing: jalankan `curl` dari host VPS ke `127.0.0.1:3001` seperti biasa; log container memperlihatkan aktivitas.
- Reset sesi: `docker compose down && docker volume rm <nama-volume>`; cari nama volume dengan `docker volume ls | grep ops_auth_state` (biasanya `<nama-folder-project>_ops_auth_state`).
- Backup auth state (opsional): `docker run --rm -v <nama-volume>:/auth:ro -v "$PWD:/backup" alpine tar czf /backup/auth-state-backup.tgz -C /auth .` — simpan file backup di tempat aman.

### Topologi & keamanan jaringan

- Default `HOST=127.0.0.1`: hanya proses di VPS yang sama (mis. Next.js) yang bisa memanggil. Ini yang disarankan.
- Jangan ekspos port ini langsung ke internet. Jika Next.js berada di mesin lain, gunakan SSH tunnel / VPN / private network, atau reverse proxy HTTPS (nginx/Caddy) dengan IP allowlist; set `TRUST_PROXY=1` bila di belakang proxy tersebut.
- Jika Next.js berada di container Docker lain: gabungkan kedua service ke network Docker yang sama, panggil `http://ops-notifier:3001`, dan hapus port mapping publik.
- Service ini stateful: jangan deploy ke platform serverless atau lebih dari satu replika.

---

## Integrasi Next.js

> Untuk project OPS Next.js yang memakai mode Telegram-only, bagikan file **[`docs/API.md`](docs/API.md)** — dokumen itu berdiri sendiri: kontrak semua endpoint, tabel keputusan error, aturan idempotency & timeout, contoh Route Handler/Server Action, tipe TypeScript, dan klien siap tempel.

Contoh fungsi siap tempel ada di [`examples/nextjs/ops-notifier.ts`](examples/nextjs/ops-notifier.ts) (klien fetch) dan [`examples/nextjs/usage.example.ts`](examples/nextjs/usage.example.ts) (pemakaian + Route Handler).

1. Salin `examples/nextjs/ops-notifier.ts` ke project ticketing, mis. `src/lib/ops-notifier.ts`.
2. Tambah env di Next.js (server-side saja):

   ```dotenv
   OPS_NOTIFIER_URL=http://127.0.0.1:3001
   OPS_NOTIFIER_API_TOKEN=<sama dengan API_TOKEN di ops-notifier>
   OPS_NOTIFIER_SEND_TIMEOUT_MS=15000   # samakan dengan SEND_TIMEOUT_MS ops-notifier
   ```

3. Panggil dari server (Route Handler / Server Action), bukan dari browser:

   ```ts
   import { notifyTicket } from "@/lib/ops-notifier";

   const result = await notifyTicket({
     ticketId: ticket.id,
     message: `🎫 Tiket baru #${ticket.id}: ${ticket.title}`,
   });

   if (result.ok) {
     // Terkirim. result.channel === "whatsapp" (mode normal) atau "telegram" (TELEGRAM_ONLY).
     // result.duplicate === true berarti sudah pernah sukses sebelumnya.
   } else if (result.fallback === "telegram_sent") {
     // WhatsApp gagal, tapi teknisi sudah menerima pesan yang sama via Telegram.
   } else {
     // Gagal total: tandai notifikasi tiket gagal; tampilkan tombol "Kirim ulang".
     // Kirim ulang dengan ticketId + pesan yang sama aman (didedupe 24 jam).
   }
   ```

Poin penting di klien contoh:

- **Timeout fetch = `SEND_TIMEOUT_MS` + 6000 ms.** `SEND_TIMEOUT_MS` membatasi fase WhatsApp; setelah itu ops-notifier masih bisa mencoba fallback Telegram (timeout 5 detik) sebelum menjawab `failed`. Jadi response terburuk ≈ `SEND_TIMEOUT_MS + 5 detik`; klien harus menunggu sedikit lebih lama agar sempat membaca field `fallback`.
- **Kompatibel dengan mode Telegram-only.** Saat `TELEGRAM_ONLY=true`, response sukses berbentuk `200 { status: "sent", channel: "telegram", messageId, sentAt }`; klien contoh tetap mengembalikan `ok: true` dengan `channel: "telegram"`. Saat gagal total, `error` berisi `send_error`/`send_timeout` dan `fallback: "telegram_failed"` — tetap masuk cabang gagal.
- **`failed` bukan sukses.** Klien mengembalikan `ok: false` beserta `error` dan `fallback`; keputusan (tandai gagal, tampilkan info fallback, izinkan retry) ada di Next.js.
- **Idempotency** bekerja paling baik bila `ticketId` diisi dan pesan diformat deterministik (jangan sertakan timestamp yang berubah-ubah di dalam `message`, karena isi pesan ikut menentukan key dedupe).
- Next.js self-hosted di VPS yang sama → `http://127.0.0.1:3001` (atau `http://ops-notifier:3001` bila satu network Docker).

---

## Keputusan desain penting

1. **Versi Baileys dipin persis (`7.2.4`).** API Baileys sering berubah dan dokumentasi resmi (baileys.wiki + tipe di paket terpasang) yang dipakai saat membangun service ini. Jangan meng-upgrade Baileys (`yarn up @whiskeysockets/baileys`) tanpa membaca rilis terbaru dan menguji ulang; `package.json` sengaja tidak memakai `^`.
2. **Lifecycle koneksi Baileys v7 (`autoConnect: false` + `reconnect`).** Socket dibuat sekali seumur proses; Baileys yang melakukan reconnect dengan backoff (1s → 2s → … → 30s + jitter) sehingga cache/sesi tidak dibuang tiap disconnect. Policy kustom (`reconnectPolicy` di `src/whatsapp.ts`):
   - `restartRequired` (515, normal setelah pairing) → reconnect seketika;
   - `loggedOut` (401), `forbidden` (403), `multideviceMismatch` (411), `connectionReplaced` (440) → **berhenti**, status `logged_out`, alert Telegram;
   - selain itu (termasuk QR habis saat belum pairing) → backoff dan coba lagi, sehingga QR baru muncul otomatis di `GET /qr`.
3. **`useMultiFileAuthState` sesuai permintaan.** Dokumentasi Baileys menyarankan `useSqliteAuthState`/store database untuk produksi. Multi-file dipilih karena sederhana dan mudah dipasang sebagai volume. Mitigasi: hanya satu instance, volume persisten, folder di-`.gitignore`, dan versi 7.2.4 sudah menulis file secara atomik dengan `.bak`. Jika suatu saat butuh ketahanan lebih, `AUTH_DIR` bisa dimigrasikan ke `useSqliteAuthState` tanpa mengubah API luar.
4. **Sukses = ACK server WhatsApp, bukan sekadar `sendMessage()` selesai.** Di Baileys 7.2.4, `sock.sendMessage()` untuk pesan biasa selesai setelah stanza ditulis ke WebSocket; konfirmasi server datang belakangan sebagai stanza `<ack class="message">`. `src/whatsapp.ts` mendengarkan event low-level `CB:ack,class:message` pada `sock.ws` (mekanisme yang sama dipakai internal Baileys), lalu:
   - ACK tanpa `error` → sukses (`messageId` dari `sendMessage`);
   - ACK dengan `error` (NACK) → `send_error` **tidak di-retry** (mengulang pesan yang ditolak server cenderung ditolak lagi dan memperburuk kesehatan akun);
   - koneksi putus sebelum ACK → `whatsapp_disconnected`.
     Jika Baileys di-upgrade dan nama event berubah, sesuaikan konstanta `MESSAGE_ACK_EVENT` di `src/whatsapp.ts`.
5. **`SEND_TIMEOUT_MS` adalah anggaran total request, dihitung sejak request masuk.** Termasuk menunggu mutex, sisa `MIN_GAP_MS`, composing 1–2 detik, retry, dan menunggu ACK. Jika sisa waktu tidak cukup untuk jeda retry + percobaan berikutnya (minimal 500 ms), loop berhenti dan hasilnya `504 send_timeout` (bukan `502 send_error`). Setelah fase WhatsApp, mirror/fallback Telegram berjalan sekali dengan timeout sendiri 5 detik → response terburuk ≈ `SEND_TIMEOUT_MS + 5 detik`.
6. **Retry hanya untuk kegagalan sementara.** Yang di-retry: error tulis WebSocket, timeout ACK, error transient lain. Yang tidak: NACK server dan penolakan 4xx permanen, serta koneksi yang sudah tidak `connected` (langsung `503`). Retry memakai pesan yang sama dengan ID pesan baru; jeda retry `max(acak 1–2 dtk, sisa MIN_GAP_MS)` sehingga retry tidak pernah lebih rapat dari `MIN_GAP_MS`.
7. **Idempotency di memori.** Key WhatsApp = `ticketId + SHA-256(message) + JID target` (Telegram-only memakai `ticketId [+ threadId] + SHA-256(message)`); hanya response sukses yang disimpan, TTL 24 jam; teks pesan tidak disimpan (hanya hash). Pengecekan dilakukan sebelum antre **dan** dicek ulang di dalam mutex, sehingga dua request identik yang datang bersamaan hanya mengirim sekali. Konsekuensi: cache hilang saat restart, dan request tanpa `ticketId` tidak pernah di-dedupe. Karena JID target bagian dari key, tiket/pesan sama ke dua grup berbeda tetap terkirim ke keduanya.
8. **Ambigu saat `send_timeout`.** Jika ACK tidak datang dalam batas waktu, pesan mungkin saja tetap sampai ke grup sesaat kemudian. Ini tidak bisa dihindari pada pengiriman sinkron. Next.js dapat menunggu sebentar / memeriksa grup sebelum mengirim ulang manual; kirim ulang dengan `ticketId` + pesan sama setelah notifikasi sukses tercatat akan otomatis di-dedupe.
9. **Hanya JID grup; multi-target eksplisit dan berurutan.** `to` (string atau array 1–10 JID unik) dan `DEFAULT_GROUP_JID(S)` wajib berakhiran `@g.us`; nomor pribadi, broadcast, dan status ditolak `400`. Tidak ada broadcast massal implisit/paralel: multi-target diproses berurutan dalam satu request di bawah mutex yang sama, tiap target kena `MIN_GAP_MS` dan composing sendiri, budget `SEND_TIMEOUT_MS` dipakai bersama, fallback Telegram dikirim sekali per request, dan idempotency disimpan per `ticketId + pesan + JID target` (single-target tetap kompatibel dengan bentuk response lama).
10. **Composing sekali per request.** Presence `composing` dikirim sebelum percobaan pertama lalu menunggu acak 1–2 detik. Kegagalan mengirim presence tidak pernah memblokir pengiriman pesan. Retry tidak mengulang composing (cukup jeda retry).
11. **Keamanan.** Bind default `127.0.0.1`; perbandingan token memakai SHA-256 + `timingSafeEqual` (konstan waktu, tidak membocorkan panjang); rate limit per IP (`express-rate-limit`, in-memory); body limit 100kb; `x-powered-by` dimatikan. Log pino hanya berisi metadata (`ticketId`, `messageId`, `status`, `error`, `fallback`, durasi) — tidak pernah token, header Authorization, isi auth state, atau isi pesan. Logger Baileys dikunci di level `warn` karena log debug-nya bisa memuat isi chat. Token bot Telegram tidak pernah di-log (URL request tidak pernah dicetak).
12. **`GET /groups` live.** Diambil langsung dari WhatsApp saat diminta (timeout 15 detik), diurutkan berdasarkan nama. Volume kecil (10 pesan/hari) sehingga tidak perlu cache.
13. **Tanpa database/Redis/BullMQ.** Semua state (koneksi, cache idempotency, `lastSentAt`) ada di memori proses; yang perlu persisten hanyalah `auth_state`.
14. **Topic Telegram lewat `threadId` opsional (tanpa breaking change).** `POST /send` menerima `threadId` (integer positif atau string digit positif; dinormalisasi ke integer). Field ini diteruskan ke Bot API sebagai `message_thread_id` bila diberikan — di mode Telegram-only maupun mirror Telegram di mode WhatsApp (pengiriman WhatsApp mengabaikannya) — tanpa `threadId`, payload Telegram dan key idempotency sama persis dengan sebelumnya. Dengan `threadId`, key mirror/Telegram-only menjadi `ticketId + threadId + SHA-256(message)` sehingga topic berbeda tidak saling menimpa; replay `ticketId + message + threadId` yang sama tetap `duplicate: true`. Validasi dilakukan di schema zod yang sama (`400` dengan pesan `threadId must be a positive integer`); `ticketId` menolak karakter kontrol agar segmen key tidak ambigu. Error Telegram terkait topic (mis. `message thread not found`, `TOPIC_CLOSED`) adalah `4xx` permanen → `502 send_error` tanpa retry di Telegram-only, atau `telegram: "failed"` di mirror WhatsApp. Log pengiriman menyertakan `threadId` untuk korelasi (tetap tanpa isi pesan/token).
15. **Mode Telegram-only eksplisit (`TELEGRAM_ONLY=true`), bukan "WA kebetulan belum connected".** Di mode ini Baileys tidak dibuat sama sekali (tidak ada socket, QR, pairing, alert pairing, atau sentuhan ke `auth_state`), sehingga tidak ada state WhatsApp setengah jalan yang membingungkan. `POST /send` tidak lagi mewajibkan `to`/`DEFAULT_GROUP_JID`; Telegram menjadi channel utama dan response suksesnya jujur: `200 { status: "sent", channel: "telegram", messageId: <message_id Telegram>, sentAt }`. Kegagalan Telegram diklasifikasi: `429`/`5xx`/timeout/jaringan di-retry, `4xx` lain permanen; bila gagal final → `502/504 { status: "failed", error, fallback: "telegram_failed" }`. Idempotency `ticketId + pesan` berlaku untuk pengiriman Telegram yang sukses (menutup celah duplikat saat retry manual di mode ini), sedangkan pada mode normal idempotency hanya menyimpan pengiriman WhatsApp yang sukses — fallback Telegram tidak di-cache. Mengganti mode cukup lewat env + restart; tidak ada perubahan kode/klien.

16. **Mode WhatsApp + Telegram ON (mirror/log) saat `TELEGRAM_ONLY=false` dan kredensial Telegram diisi.** Setiap `POST /send` mengirim ke grup WhatsApp target dan **juga** mengirim teks yang sama ke `TELEGRAM_CHAT_ID` sekali per request (bukan per target), dengan `threadId`/`button` diteruskan ke Telegram dan idempotency mirror sendiri (`ticketId + pesan + threadId + button`, 24 jam, memori). Jika WhatsApp sukses, response `200` menyertakan `telegram: "sent" | "duplicate" | "failed"`; kegagalan mirror tidak membatalkan status sukses WhatsApp dan replay payload sama akan mengulang mirror tanpa mengirim ulang WhatsApp. Jika WhatsApp gagal, Telegram tetap menerima pesan sebagai fallback dan response `failed`/`partial` memakai `fallback` (`telegram_sent` | `telegram_failed` | `disabled`). Jika kredensial Telegram kosong, mode WhatsApp hanya mengirim ke WhatsApp (`fallback: "disabled"`, tanpa field `telegram`). Mirror/fallback Telegram memakai satu percobaan dengan timeout 5 detik (tanpa retry internal), setelah fase WhatsApp.

17. **Routing channel eksplisit (`channel`) dan mode Telegram-only aman.** Field opsional `channel` (`"whatsapp" | "telegram" | "both"`, default `"both"`; kosong = default) memisahkan channel tanpa mengubah request lama. Di mode WhatsApp `channel:"whatsapp"` hanya mengirim WhatsApp dan memakai `fallback:"disabled"` (tidak menyentuh cache/idempotency Telegram); `channel:"telegram"` hanya mengirim Telegram lewat pipeline Telegram (retry internal, `threadId`/`button`, idempotency Telegram yang sama dengan mirror `"both"`, tidak butuh `to`; kredensial kosong → `503 telegram_disabled` fallback `disabled`); `channel:"both"` = perilaku v1.3. Di `TELEGRAM_ONLY=true`, `channel:"whatsapp"` ditolak `400` dengan issue path `channel`. Key WhatsApp tetap `ticketId + pesan + JID`, key Telegram tetap `ticketId + pesan + threadId + button`.

---

## Troubleshooting

| Gejala                                                      | Kemungkinan penyebab & solusi                                                                                                                                                                 |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /health` OK tapi `/send` → `503 whatsapp_disconnected` | Cek `GET /status`. `needs_qr` → scan QR. `logged_out` → reset `auth_state` lalu pairing ulang. `connecting` → tunggu / cek koneksi keluar ke `web.whatsapp.com:443`.                          |
| Status `needs_qr` lama, QR tidak bisa di-scan               | QR berganti tiap ±20 detik. Ambil ulang `GET /qr` tepat sebelum scan. Pastikan jam server sinkron (NTP).                                                                                      |
| `logged_out` (401)                                          | Perangkat dihapus dari HP / sesi dicabut. Hentikan service, kosongkan `auth_state`, start, scan QR baru.                                                                                      |
| `logged_out` dengan kode 440                                | Ada proses/container lain yang memakai `auth_state` sama. Pastikan hanya satu instance.                                                                                                       |
| `logged_out` dengan kode 403 / 411                          | Akun dibatasi atau mismatch multi-device. Cek aplikasi WhatsApp di HP; pairing ulang bila perlu.                                                                                              |
| Start gagal: `AuthFileCorruptError`                         | File di `auth_state` rusak. Coba pulihkan dari file `.bak` di folder yang sama, atau kosongkan folder dan pairing ulang.                                                                      |
| Bot tidak menerima pesan padahal chat ada                   | Akun pengirim harus anggota grup; pastikan `DEFAULT_GROUP_JID` benar (ambil dari `GET /groups`) dan akun tidak dibatasi WhatsApp.                                                             |
| `502 send_error` berulang                                   | Baca log (`serverCode`/reason). NACK 463/479 dll. tidak di-retry; cek pesan/akun. Fallback Telegram tetap terkirim bila aktif.                                                                |
| `504 send_timeout` sesekali                                 | Jaringan lambat atau WhatsApp lambat membalas ACK. Retry dari Next.js dengan `ticketId` sama aman bila sebelumnya sukses; jika timeout berulang, naikkan `SEND_TIMEOUT_MS` dan timeout klien. |
| Fallback Telegram tidak jalan (`fallback:"disabled"`)       | Isi `TELEGRAM_BOT_TOKEN` dan `TELEGRAM_CHAT_ID`, restart. Jika `telegram_failed`, cek log `Telegram sendMessage failed` (chat id salah / bot belum memulai chat / diblokir).                  |
| `429 rate_limited`                                          | Melebihi `RATE_LIMIT_MAX` per `RATE_LIMIT_WINDOW_MS` per IP. Naikkan bila perlu; untuk 10 pesan/hari default 60/menit sudah longgar.                                                          |
| Next.js kena `TimeoutError` saat fallback Telegram aktif    | Timeout fetch klien harus `SEND_TIMEOUT_MS + 6000` (timeout Telegram 5 detik).                                                                                                                |
| `EADDRINUSE`                                                | Port dipakai proses lain; ubah `PORT` atau hentikan proses lama.                                                                                                                              |
| `yarn start` di PM2/Docker tidak menemukan `.env`             | PM2: jalankan dari folder project (config memakai `cwd: __dirname`). Docker: env diambil dari `env_file: .env` oleh Compose, bukan file di dalam image.                                       |
| `POST /send` → `400` "`to` is empty and DEFAULT_GROUP_JID is not configured" | Mode WhatsApp (biasa): isi `DEFAULT_GROUP_JID` atau kirim `to`. Jika memang ingin tanpa WhatsApp, set `TELEGRAM_ONLY=true` + kedua env Telegram, lalu restart.                                  |
| Start gagal: `TELEGRAM_ONLY=true requires both TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID` | Isi kedua env Telegram, atau set `TELEGRAM_ONLY=false`.                                                                                                                      |
| `GET /status` menunjukkan `telegram_only` padahal ingin WhatsApp | `TELEGRAM_ONLY=true` masih aktif di `.env`. Set `false`, isi `DEFAULT_GROUP_JID`, restart, lalu pairing.                                                                     |
| Mode Telegram-only: `/send` → `502 send_error`              | Telegram menolak permanen (4xx): chat id salah, bot belum memulai chat / belum jadi anggota grup, atau diblokir. Cek log `Telegram sendMessage failed` (field `description`).               |
| `POST /send` → `400` issue `threadId must be a positive integer` | `threadId` bukan bilangan bulat positif (0, negatif, desimal, `"abc"`, object, dll.). Kirim integer positif / string digit, atau kosongkan/`null` untuk chat utama. Lihat [`docs/API.md` §4.8](docs/API.md#48-mengirim-ke-topicthread-telegram-threadid). |
| `/send` ke topic → `502 send_error` (`message thread not found` / `TOPIC_CLOSED` / `chat is not a forum`) | ID topic salah, topic ditutup, `TELEGRAM_CHAT_ID` bukan supergroup dengan Topics aktif, atau bot tidak punya izin mengirim di topic. Cek `description` di log; ambil ulang ID topic dari link pesan topic. |

Log produksi berupa JSON satu baris per event; filter dengan `pm2 logs ops-notifier` atau `docker compose logs -f ops-notifier`, lalu `jq` bila perlu.
