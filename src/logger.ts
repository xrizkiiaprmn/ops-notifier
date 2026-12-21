import pino, { type Logger } from 'pino';

export type LogLevel = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'silent';

/**
 * Logger for HTTP/send logs. Redaction is a second line of defence: the code
 * never logs tokens, Authorization headers, auth state or message contents.
 */
export function createLogger(level: LogLevel): Logger {
  return pino({
    name: 'ops-notifier',
    level,
    redact: {
      paths: [
        'req.headers.authorization',
        'headers.authorization',
        'authorization',
        'token',
        'apiToken',
        '*.token',
        '*.apiToken',
        '*.authorization',
        '*.headers.authorization',
      ],
      censor: '[redacted]',
    },
  });
}

/**
 * Baileys is chatty at debug/trace level and some of its debug logs include
 * chat content. Keep its logger pinned at warn regardless of LOG_LEVEL.
 */
export function createBaileysLogger(logger: Logger): Logger {
  return logger.child({ component: 'baileys' }, { level: 'warn' });
}

export function createSilentLogger(): Logger {
  return pino({ level: 'silent' });
}
