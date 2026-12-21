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
 *   Jika WhatsApp gagal, ia masih mencoba fallback Telegram (maksimal ~5 detik).
 *   Jadi fetch di sisi Next.js memakai timeout SEND_TIMEOUT_MS + 6000 ms agar
 *   response "failed" + field "fallback" sempat diterima, bukan keburu abort.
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
 * Jangan panggil fungsi ini dari komponen client / browser: token API hanya
 * boleh hidup di server (Route Handler, Server Action, atau server kamu).
 */

export type NotifyError =
  | "whatsapp_disconnected"
  | "send_timeout"
  | "send_error";
export type NotifyFallback = "telegram_sent" | "telegram_failed" | "disabled";

export type NotifyResult =
  | {
      ok: true;
      /**
       * Channel yang benar-benar mengirim pesan:
       * - "whatsapp": terkirim ke grup WhatsApp.
       * - "telegram": mode TELEGRAM_ONLY (WhatsApp dinonaktifkan).
       */
      channel: "whatsapp" | "telegram";
      /** ID pesan dari channel pengirim (message id WhatsApp atau message_id Telegram). */
      messageId: string;
      /** Waktu pesan terkirim (ISO-8601). */
      sentAt: string;
      /** true jika request ini adalah duplikat (ticketId + isi pesan sama dalam 24 jam). */
      duplicate: boolean;
    }
  | {
      ok: false;
      /**
       * Penyebab kegagalan.
       * - whatsapp_disconnected / send_timeout / send_error: jawaban resmi ops-notifier.
       * - invalid_request: HTTP 400 dari ops-notifier, payload ditolak validasi
       *   (mis. message kosong atau threadId bukan bilangan bulat positif);
       *   lihat `issues` untuk detailnya. Jangan retry tanpa memperbaiki payload.
       * - network_error: ops-notifier tidak bisa dihubungi / koneksi terputus.
       * - config_error: env Next.js belum diisi.
       * - invalid_response: response ops-notifier tidak dikenali.
       */
      error:
        | NotifyError
        | "network_error"
        | "config_error"
        | "invalid_request"
        | "invalid_response";
      /**
       * Hasil fallback Telegram yang dilakukan ops-notifier.
       * - telegram_sent: teknisi kemungkinan besar sudah menerima pesan lewat Telegram.
       * - telegram_failed: WhatsApp gagal DAN Telegram gagal.
       * - disabled: fallback Telegram tidak dikonfigurasi.
       * - unknown: ops-notifier tidak memberi jawaban yang valid (mis. network_error).
       */
      fallback: NotifyFallback | "unknown";
      httpStatus?: number;
      /** Detail validasi saat error === "invalid_request" (dari issues[] ops-notifier). */
      issues?: Array<{ path: string; message: string }>;
    };

export interface NotifyTicketInput {
  /** ID tiket dari sistem ticketing. Dipakai juga untuk idempotency (wajib untuk dedupe). */
  ticketId: string;
  /** Isi pesan yang akan dikirim ke grup teknisi. */
  message: string;
  /** Opsional. JID grup; default-nya DEFAULT_GROUP_JID di ops-notifier. */
  to?: string;
  /**
   * Opsional. ID topic/thread Telegram (forum supergroup), angka positif atau
   * string digit positif, mis. 12345 atau "12345". Kosong/null = tidak dikirim
   * (perilaku lama). Hanya berlaku di mode Telegram-only.
   */
  threadId?: number | string;
}

const WA_ERRORS: readonly string[] = [
  "whatsapp_disconnected",
  "send_timeout",
  "send_error",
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

  const body: Record<string, string | number> = {
    ticketId: input.ticketId,
    message: input.message,
  };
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

  return {
    ok: false,
    error: "invalid_response",
    fallback: "unknown",
    httpStatus: response.status,
  };
}
