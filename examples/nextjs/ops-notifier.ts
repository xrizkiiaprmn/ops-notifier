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
