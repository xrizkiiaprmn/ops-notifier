import type { StatusChange } from './whatsapp.js';

/**
 * Telegram system alert text for connection states that need a human.
 * Contains no message contents or secrets.
 */
export function buildSystemAlert(change: StatusChange): string {
  if (change.current === 'needs_qr') {
    return [
      '⚠️ ops-notifier: WhatsApp butuh pairing (QR).',
      'Buka GET /qr untuk mengambil QR terbaru, lalu scan dari WhatsApp > Perangkat Tertaut > Tautkan perangkat.',
    ].join('\n');
  }

  const code = change.reasonCode;
  if (code === 401) {
    return [
      '🚨 ops-notifier: WhatsApp logged out (401). Sesi tidak berlaku lagi dan auto-reconnect dimatikan.',
      'Hentikan service, kosongkan folder auth_state, jalankan lagi, lalu scan QR di GET /qr.',
    ].join('\n');
  }
  if (code === 440) {
    return [
      '🚨 ops-notifier: sesi WhatsApp diambil alih proses lain (440 connectionReplaced). Auto-reconnect dimatikan.',
      'Pastikan hanya satu instance ops-notifier yang berjalan dengan auth_state yang sama.',
    ].join('\n');
  }
  if (code === 403) {
    return [
      '🚨 ops-notifier: WhatsApp menolak sesi (403 forbidden). Auto-reconnect dimatikan.',
      'Periksa status nomor di aplikasi WhatsApp; pairing ulang mungkin diperlukan.',
    ].join('\n');
  }
  if (code === 411) {
    return [
      '🚨 ops-notifier: WhatsApp melaporkan multi-device mismatch (411). Auto-reconnect dimatikan.',
      'Perangkat perlu ditautkan ulang: kosongkan folder auth_state, jalankan lagi, lalu scan QR di GET /qr.',
    ].join('\n');
  }
  return [
    `🚨 ops-notifier: koneksi WhatsApp berhenti permanen${code !== undefined ? ` (kode ${code})` : ''}. Auto-reconnect dimatikan.`,
    'Cek log service untuk detailnya.',
  ].join('\n');
}
