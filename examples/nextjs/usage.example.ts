/**
 * Contoh pemakaian notifyTicket() di project ticketing Next.js.
 * File ini hanya contoh; sesuaikan nama fungsi DB dengan project Anda.
 *
 * Mode Telegram-only (TELEGRAM_ONLY=true):
 *   - Pesan dikirim sebagai TEKS POLOS (tanpa parse_mode) -> jangan pakai
 *     sintaks bold WhatsApp seperti *teks*.
 *   - Tidak ada fitur edit pesan. "Update tiket" = panggil POST /send lagi
 *     dengan ticketId yang SAMA + teks yang BERBEDA (lihat notifyTicketUpdate).
 *   - Topic Telegram (opsional): kirim `threadId` (angka positif / string digit)
 *     untuk mengarah ke topic tertentu di supergroup yang Topics-nya aktif.
 *     Tanpa threadId, pesan masuk ke chat utama seperti sebelumnya.
 */
import { notifyTicket, type NotifyResult } from './ops-notifier';

/**
 * ID topic Telegram per jenis notifikasi (opsional, dari env server OPS).
 * Contoh: TELEGRAM_TOPIC_TIKET_BARU=12345. Biarkan kosong/tidak di-set untuk
 * mengirim ke chat utama (tanpa message_thread_id). Nilai string digit boleh
 * langsung diteruskan; ops-notifier yang menormalisasi & memvalidasinya.
 */
export const TOPICS = {
  tiketBaru: process.env.TELEGRAM_TOPIC_TIKET_BARU,
  aktivitasTeknisi: process.env.TELEGRAM_TOPIC_AKTIVITAS_TEKNISI,
  auditHapus: process.env.TELEGRAM_TOPIC_AUDIT_HAPUS,
} as const;

export interface NotifyOptions {
  /** ID topic Telegram; kosongkan untuk chat utama. */
  threadId?: number | string;
}

export interface Ticket {
  id: string;
  title: string;
  priority: 'low' | 'medium' | 'high' | 'urgent';
  reporterName: string;
  url: string;
  /** Naik 1 setiap tiket diubah; TERSIMPAN di database. Dipakai di pesan update. */
  revision: number;
  /** ISO-8601 waktu perubahan terakhir tiket (dari database). */
  updatedAt: string;
}

export interface TicketUpdate {
  /** Nomor revisi record update ini; naik 1 setiap tiket diubah. TERSIMPAN di database. */
  revision: number;
  status: string;
  summary: string;
  /** ISO-8601 dari record update, BUKAN waktu saat tombol diklik. */
  updatedAt: string;
}

/** Notifikasi tiket baru. Render deterministik dari data tiket yang tersimpan. */
export function renderTicketMessage(ticket: Ticket): string {
  return [
    `🎫 Tiket baru #${ticket.id}`,
    `Judul: ${ticket.title}`,
    `Prioritas: ${ticket.priority.toUpperCase()}`,
    `Pelapor: ${ticket.reporterName}`,
    `Lihat: ${ticket.url}`,
  ].join('\n');
}

/**
 * Pesan update perkembangan tiket. Dikirim sebagai pesan BARU (bukan edit).
 * Penanda revisi wajib ada supaya dua update dengan status yang sama
 * (mis. DIPROSES -> SELESAI -> DIPROSES) tetap punya teks berbeda dan tidak
 * dianggap duplikat oleh idempotency 24 jam ops-notifier.
 */
export function renderTicketUpdateMessage(ticket: Ticket, update: TicketUpdate): string {
  return [
    `🔄 Update tiket #${ticket.id} (rev ${update.revision})`,
    `Status: ${update.status.toUpperCase()}`,
    `Catatan: ${update.summary}`,
    `Diperbarui: ${update.updatedAt}`,
    `Lihat: ${ticket.url}`,
  ].join('\n');
}

type NotifyOutcome =
  | { delivered: true; channel: 'whatsapp'; messageId: string; duplicate: boolean }
  | { delivered: true; channel: 'telegram'; messageId: string; duplicate: boolean }
  | { delivered: true; channel: 'telegram_fallback'; whatsappError: string }
  | { delivered: false; whatsappError: string; fallback: string };

function toOutcome(result: NotifyResult): NotifyOutcome {
  if (result.ok) {
    // result.duplicate === true: ticketId + pesan ini sudah pernah sukses (<= 24 jam),
    // jadi TIDAK dikirim lagi. Tetap perlakukan sebagai sukses.
    // result.channel: 'telegram' (mode TELEGRAM_ONLY) atau 'whatsapp' (mode normal).
    return { delivered: true, channel: result.channel, messageId: result.messageId, duplicate: result.duplicate };
  }

  // PENTING: "failed" tidak pernah berarti sukses WhatsApp. Keputusan ada di OPS:
  switch (result.fallback) {
    case 'telegram_sent':
      // Mode WhatsApp: WhatsApp gagal, tetapi pesan yang sama sudah terkirim via Telegram.
      return { delivered: true, channel: 'telegram_fallback', whatsappError: result.error };

    case 'telegram_failed':
    case 'disabled':
    case 'unknown':
    default:
      // Tidak ada channel yang berhasil (termasuk mode TELEGRAM_ONLY: Telegram satu-satunya
      // channel dan ia gagal / kena timeout). Tandai notifikasi gagal dan tampilkan tombol
      // "Kirim ulang" di UI (pakai ticketId + pesan yang sama persis).
      return { delivered: false, whatsappError: result.error, fallback: result.fallback };
  }
}

/**
 * Notifikasi tiket baru. Panggil dari Route Handler, Server Action, atau job
 * setelah tiket dibuat. Kirim ulang dengan ticketId + pesan yang sama aman
 * (dalam 24 jam akan mendapat duplicate: true tanpa mengirim pesan kedua).
 */
export async function notifyNewTicket(ticket: Ticket, options: NotifyOptions = {}): Promise<NotifyOutcome> {
  const result = await notifyTicket({
    ticketId: ticket.id,
    message: renderTicketMessage(ticket),
    // Contoh: arahkan tiket baru ke topic "Tiket Baru" (jika env diisi).
    threadId: options.threadId,
  });
  return toOutcome(result);
}

/**
 * Update perkembangan tiket = pesan BARU dengan ticketId yang sama dan teks berbeda.
 * Semua bahan pesan berasal dari record yang tersimpan; memanggil ulang untuk
 * update yang sama (tombol "Kirim ulang update") menghasilkan teks identik,
 * sehingga tidak mengirim pesan ganda dalam 24 jam.
 */
export async function notifyTicketUpdate(
  ticket: Ticket,
  update: TicketUpdate,
  options: NotifyOptions = {},
): Promise<NotifyOutcome> {
  const result = await notifyTicket({
    ticketId: ticket.id, // ticketId TETAP sama dengan notifikasi awal
    message: renderTicketUpdateMessage(ticket, update),
    // Boleh topic yang sama dengan tiket baru atau topic lain (mis. Aktivitas Teknisi):
    // threadId ikut menjadi bagian key idempotency, jadi pesan yang sama ke topic
    // berbeda tetap terkirim ke masing-masing topic.
    threadId: options.threadId,
  });
  return toOutcome(result);
}

/* ----------------------------------------------------------------------------
Contoh Route Handler Next.js (App Router):

// app/api/tickets/[id]/notify/route.ts
import { NextResponse } from 'next/server';
import { notifyNewTicket, TOPICS } from '@/lib/notify-ticket'; // berisi kode di atas

export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ticket = await getTicketFromDb(id); // ganti dengan query DB Anda
  if (!ticket) return NextResponse.json({ error: 'ticket_not_found' }, { status: 404 });

  // TOPICS.tiketBaru berasal dari env (mis. TELEGRAM_TOPIC_TIKET_BARU=12345).
  // Jika tidak di-set, threadId undefined -> pesan ke chat utama (perilaku lama).
  const outcome = await notifyNewTicket(ticket, { threadId: TOPICS.tiketBaru });
  if (outcome.delivered) {
    return NextResponse.json(outcome); // 200: terkirim via Telegram
  }
  return NextResponse.json(outcome, { status: 502 }); // gagal, izinkan user mencoba lagi
}

// app/api/tickets/[id]/notify-update/route.ts  (contoh update)
// Body: { "summary": "Sedang dicek tim jaringan", "status": "in_progress" }
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ticket = await getTicketFromDb(id);
  if (!ticket) return NextResponse.json({ error: 'ticket_not_found' }, { status: 404 });

  const body = await request.json();
  // Simpan update ke DB DULU: di sana revision (naik 1) dan updatedAt ditentukan.
  // Render pesan memakai record tersimpan itu, bukan waktu saat tombol diklik.
  const storedUpdate = await createTicketUpdateInDb(ticket.id, {
    status: String(body.status ?? ''),
    summary: String(body.summary ?? ''),
  });

  // Update tiket bisa diarahkan ke topic yang sama atau topic lain, mis. Aktivitas Teknisi.
  const outcome = await notifyTicketUpdate(ticket, storedUpdate, { threadId: TOPICS.aktivitasTeknisi });
  return NextResponse.json(outcome, { status: outcome.delivered ? 200 : 502 });
}

Pastikan Route Handler berjalan di runtime Node.js (default), bukan Edge,
dan token hanya dipakai di server.
---------------------------------------------------------------------------- */
