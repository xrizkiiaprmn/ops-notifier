import dotenv from 'dotenv';
import type { Server } from 'node:http';
import { buildSystemAlert } from './alerts.js';
import { createApp } from './app.js';
import { ConfigError, IDEMPOTENCY_TTL_MS, loadConfig, type AppConfig } from './config.js';
import { describeError } from './errors.js';
import { IdempotencyStore } from './idempotency.js';
import { createLogger } from './logger.js';
import { SendService } from './send.js';
import { TelegramOnlySender } from './send-telegram.js';
import { TelegramNotifier } from './telegram.js';
import type {
  NotificationSender,
  SendSuccessResponse,
  TelegramSendSuccessResponse,
  WaConnectionStatus,
} from './types.js';
import { WhatsAppService } from './whatsapp.js';

// Load .env from the working directory (real environment variables win).
dotenv.config({ quiet: true });

async function main(): Promise<void> {
  let config: AppConfig;
  try {
    config = loadConfig(process.env);
  } catch (err) {
    const message = err instanceof ConfigError ? err.message : describeError(err).message;
    process.stderr.write(`${message}\n`);
    process.exit(1);
  }

  const logger = createLogger(config.logLevel);

  const telegram = new TelegramNotifier(
    config.telegram?.botToken ?? null,
    config.telegram?.chatId ?? null,
    logger.child({ component: 'telegram' }),
  );

  let whatsapp: WhatsAppService | null = null;
  let sendService: NotificationSender;
  let statusSource: Parameters<typeof createApp>[0]['whatsapp'];

  if (config.telegramOnly) {
    // TELEGRAM_ONLY=true: WhatsApp is disabled entirely. No socket, no auth
    // state, no pairing QR and no pairing alerts; every /send goes to Telegram.
    logger.warn(
      { authDirIgnored: config.authDir },
      'TELEGRAM_ONLY=true: WhatsApp dinonaktifkan, semua notifikasi dikirim lewat Telegram',
    );
    sendService = new TelegramOnlySender({
      telegram,
      idempotency: new IdempotencyStore<TelegramSendSuccessResponse>(IDEMPOTENCY_TTL_MS),
      logger: logger.child({ component: 'send' }),
      sendTimeoutMs: config.sendTimeoutMs,
      minGapMs: config.minGapMs,
      maxRetries: config.maxRetries,
    });
    statusSource = {
      getStatus: () => 'telegram_only',
      getQr: () => null,
      listGroups: async () => {
        throw new Error('WhatsApp is disabled (TELEGRAM_ONLY=true)');
      },
    };
  } else {
    const wa = new WhatsAppService({
      authDir: config.authDir,
      logger: logger.child({ component: 'whatsapp' }),
    });
    whatsapp = wa;

    // Telegram system alerts on entering needs_qr / logged_out. Deduplicated so
    // QR refreshes and reconnect loops do not spam the admin; reset on connect.
    let lastAlerted: WaConnectionStatus | null = null;
    wa.setStatusListener((change) => {
      if (change.current === 'connected') {
        lastAlerted = null;
        return;
      }
      if (change.current !== 'needs_qr' && change.current !== 'logged_out') return;
      if (lastAlerted === change.current) return;
      lastAlerted = change.current;
      if (telegram.enabled) {
        logger.info({ status: change.current, reasonCode: change.reasonCode }, 'sending Telegram system alert');
      }
      void telegram.sendSystemAlert(buildSystemAlert(change));
    });

    try {
      await wa.start();
    } catch (err) {
      logger.fatal({ err: describeError(err) }, 'failed to start WhatsApp service (auth state unreadable?)');
      process.exit(1);
    }

    sendService = new SendService({
      transport: wa,
      telegram,
      idempotency: new IdempotencyStore<SendSuccessResponse>(IDEMPOTENCY_TTL_MS),
      logger: logger.child({ component: 'send' }),
      sendTimeoutMs: config.sendTimeoutMs,
      minGapMs: config.minGapMs,
      maxRetries: config.maxRetries,
    });
    statusSource = wa;
  }

  const app = createApp({
    config,
    logger: logger.child({ component: 'http' }),
    sendService,
    whatsapp: statusSource,
  });

  const server: Server = app.listen(config.port, config.host, () => {
    logger.info(
      {
        host: config.host,
        port: config.port,
        mode: config.telegramOnly ? 'telegram_only' : 'whatsapp',
        defaultGroupConfigured:
          config.defaultGroupJid !== undefined || (config.defaultGroupJids?.length ?? 0) > 0,
        defaultGroupCount: config.defaultGroupJids?.length ?? (config.defaultGroupJid ? 1 : 0),
        telegramEnabled: telegram.enabled,
        sendTimeoutMs: config.sendTimeoutMs,
        minGapMs: config.minGapMs,
        maxRetries: config.maxRetries,
      },
      'ops-notifier listening',
    );
  });

  server.on('error', (err: unknown) => {
    logger.fatal({ err: describeError(err) }, 'HTTP server error');
    process.exit(1);
  });

  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'shutting down');

    // Matches Docker's default stop timeout and PM2's kill_timeout.
    const forceExit = setTimeout(() => {
      logger.warn('graceful shutdown timed out; forcing exit');
      process.exit(1);
    }, 8_000);
    forceExit.unref();

    server.close((closeErr) => {
      void (async () => {
        try {
          await whatsapp?.stop();
        } catch (err) {
          logger.warn({ reason: describeError(err).message }, 'error while stopping WhatsApp');
        }
        if (closeErr) logger.warn({ reason: describeError(closeErr).message }, 'HTTP server closed with error');
        logger.info('shutdown complete');
        process.exit(closeErr ? 1 : 0);
      })();
    });
    // Do not let idle keep-alive connections delay shutdown.
    server.closeIdleConnections();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (reason: unknown) => {
    logger.error({ reason: describeError(reason) }, 'unhandled promise rejection');
  });
  process.on('uncaughtException', (err: unknown) => {
    logger.fatal({ err: describeError(err) }, 'uncaught exception');
    process.exit(1);
  });
}

main().catch((err: unknown) => {
  process.stderr.write(`Fatal startup error: ${describeError(err).message}\n`);
  process.exit(1);
});
