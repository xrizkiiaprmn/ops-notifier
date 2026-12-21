/**
 * Konfigurasi PM2 untuk ops-notifier.
 *
 *   yarn build
 *   pm2 start ecosystem.config.cjs
 *   pm2 save
 *   pm2 logs ops-notifier
 *
 * PENTING: selalu 1 instance (exec_mode "fork"). Dua proses dengan auth_state
 * yang sama akan saling menendang koneksi WhatsApp (DisconnectReason 440).
 * File .env dimuat sendiri oleh aplikasi (dotenv) dari folder cwd.
 */
module.exports = {
  apps: [
    {
      name: 'ops-notifier',
      script: 'dist/index.js',
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      max_memory_restart: '300M',
      // Beri waktu untuk graceful shutdown (server.close + socket WhatsApp ditutup).
      kill_timeout: 10000,
      env: {
        NODE_ENV: 'production',
      },
      time: true,
      log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
      merge_logs: true,
    },
  ],
};
