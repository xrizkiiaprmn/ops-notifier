import { createHash, timingSafeEqual } from 'node:crypto';
import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import type { Logger } from 'pino';
import { z } from 'zod';
import { GROUP_JID_REGEX, MAX_GROUP_TARGETS, type AppConfig } from './config.js';
import { describeError } from './errors.js';
import type { GroupInfo, NotificationSender, QrInfo, SendRequestInput, ServiceStatus } from './types.js';

export interface RoutesDeps {
  config: AppConfig;
  logger: Logger;
  sendService: NotificationSender;
  whatsapp: {
    getStatus(): ServiceStatus;
    getQr(): QrInfo | null;
    listGroups(): Promise<GroupInfo[]>;
  };
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/**
 * Bearer token check with a timing-safe comparison. Both sides are hashed to a
 * fixed 32 bytes first, so neither the content nor the length of the expected
 * token leaks through timing.
 */
export function createBearerAuth(expectedToken: string): RequestHandler {
  const expectedDigest = sha256(expectedToken);
  return (req: Request, res: Response, next: NextFunction) => {
    const header = (req.get('authorization') ?? '').trim();
    const match = /^Bearer\s+(.+)$/i.exec(header);
    const provided = match?.[1]?.trim() ?? '';
    const ok = provided.length > 0 && timingSafeEqual(expectedDigest, sha256(provided));
    if (!ok) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    next();
  };
}

const blankToUndefined = (value: unknown): unknown =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

export const INVALID_THREAD_ID_MESSAGE = 'threadId must be a positive integer';

/**
 * Optional Telegram forum topic / thread id.
 * - positive integer (e.g. 123) or positive digit string (e.g. "123") -> number
 * - undefined / null / "" / whitespace -> undefined (no message_thread_id sent)
 * - 0, negatives, decimals, non-digit strings, other types, unsafe integers
 *   -> validation issue "threadId must be a positive integer"
 */
const threadIdSchema = z.unknown().transform((value, ctx) => {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return undefined;
    if (/^[0-9]+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
    }
    ctx.addIssue({ code: 'custom', message: INVALID_THREAD_ID_MESSAGE });
    return z.NEVER;
  }
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value;
  ctx.addIssue({ code: 'custom', message: INVALID_THREAD_ID_MESSAGE });
  return z.NEVER;
});

const INVALID_BUTTON_URL_MESSAGE = 'button.url must be a valid http(s) URL';

const buttonSchema = z.object({
  text: z
    .string()
    .trim()
    .min(1, 'button.text is required')
    .max(64, 'button.text must be at most 64 characters'),
  url: z
    .string()
    .trim()
    .min(1, 'button.url is required')
    .max(2048, 'button.url must be at most 2048 characters')
    .refine((value) => {
      try {
        const parsed = new URL(value);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
      } catch {
        return false;
      }
    }, INVALID_BUTTON_URL_MESSAGE),
});

const groupJidSchema = z
  .string()
  .trim()
  .regex(GROUP_JID_REGEX, 'to must be a WhatsApp group JID (for example 120363012345678901@g.us)');

const toSchema = z.preprocess(
  blankToUndefined,
  z
    .union([
      groupJidSchema,
      z
        .array(groupJidSchema)
        .min(1, 'to must contain at least one WhatsApp group JID')
        .max(MAX_GROUP_TARGETS, `to must contain at most ${MAX_GROUP_TARGETS} group JIDs`)
        .refine((targets) => new Set(targets).size === targets.length, {
          message: 'to must not contain duplicate group JIDs',
        }),
    ])
    .optional(),
);

const channelSchema = z.preprocess(
  (value) => {
    if (typeof value === 'string') {
      const trimmed = value.trim();
      return trimmed === '' ? undefined : trimmed;
    }
    return value;
  },
  z.enum(['whatsapp', 'telegram', 'both']).optional(),
);

export const sendBodySchema = z.object({
  channel: channelSchema,
  to: toSchema,
  message: z
    .string()
    .min(1, 'message is required')
    .max(65_536, 'message is too long (max 65536 characters)')
    .refine((value) => value.trim().length > 0, 'message must not be blank'),
  ticketId: z.preprocess(
    blankToUndefined,
    z
      .string()
      .trim()
      .min(1)
      .max(128)
      // Control characters (including NUL, the idempotency-key separator) are never
      // valid in a ticket id and would make key segments ambiguous.
      .refine((value) => !/[\u0000-\u001f\u007f]/.test(value), 'ticketId must not contain control characters')
      .optional(),
  ),
  threadId: threadIdSchema.optional(),
  button: z.preprocess(
    (value) =>
      value === null || (typeof value === 'string' && value.trim() === '') ? undefined : value,
    buttonSchema.optional(),
  ),
});

/** Logs method, path, status and duration only. Never logs bodies, headers or query strings. */
export function requestLogger(logger: Logger): RequestHandler {
  return (req, res, next) => {
    if (req.path === '/health') {
      next();
      return;
    }
    const startedAt = process.hrtime.bigint();
    res.on('finish', () => {
      const durationMs = Math.round(Number(process.hrtime.bigint() - startedAt) / 1e4) / 100;
      const entry = { method: req.method, path: req.path, statusCode: res.statusCode, durationMs };
      if (res.statusCode >= 500) logger.error(entry, 'http request');
      else if (res.statusCode >= 400) logger.warn(entry, 'http request');
      else logger.info(entry, 'http request');
    });
    next();
  };
}

export function createRateLimiter(config: AppConfig): RequestHandler {
  return rateLimit({
    windowMs: config.rateLimit.windowMs,
    limit: config.rateLimit.max,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler: (_req, res) => {
      res.status(429).json({ error: 'rate_limited' });
    },
    // Rate limiting keys on the socket address unless TRUST_PROXY is set.
    // Disable the X-Forwarded-For warning so a local reverse proxy does not
    // flood the logs when TRUST_PROXY is intentionally left at 0.
    validate: { xForwardedForHeader: false },
  });
}

export function createApiRouter(deps: RoutesDeps): Router {
  const router = Router();
  const { config, logger, sendService, whatsapp } = deps;

  // POST /send -------------------------------------------------------------
  router.post('/send', async (req: Request, res: Response, next: NextFunction) => {
    const parsed = sendBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'invalid_request',
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.join('.') || '(body)',
          message: issue.message,
        })),
      });
      return;
    }

    const channel = parsed.data.channel ?? 'both';

    // In TELEGRAM_ONLY mode WhatsApp is disabled entirely; asking for it
    // explicitly is a client error rather than a silent Telegram send.
    if (config.telegramOnly && channel === 'whatsapp') {
      res.status(400).json({
        error: 'invalid_request',
        issues: [
          {
            path: 'channel',
            message: 'channel "whatsapp" is not available when TELEGRAM_ONLY=true',
          },
        ],
      });
      return;
    }

    const needsWhatsAppTargets = !config.telegramOnly && channel !== 'telegram';
    let resolvedTargets: string[] = [];
    if (needsWhatsAppTargets) {
      if (parsed.data.to !== undefined) {
        resolvedTargets = Array.isArray(parsed.data.to) ? parsed.data.to : [parsed.data.to];
      } else if (config.defaultGroupJids !== undefined) {
        resolvedTargets = [...config.defaultGroupJids];
      } else if (config.defaultGroupJid !== undefined) {
        resolvedTargets = [config.defaultGroupJid];
      }
    }

    // WhatsApp targets are only required for channel "whatsapp"/"both" in
    // WhatsApp mode. Telegram-only routing never needs `to`.
    if (needsWhatsAppTargets && resolvedTargets.length === 0) {
      res.status(400).json({
        error: 'invalid_request',
        issues: [{ path: 'to', message: 'to is empty and DEFAULT_GROUP_JID is not configured' }],
      });
      return;
    }

    const input: SendRequestInput = { message: parsed.data.message };
    if (parsed.data.channel !== undefined) input.channel = parsed.data.channel;
    if (resolvedTargets.length === 1) input.to = resolvedTargets[0];
    else if (resolvedTargets.length > 1) input.to = resolvedTargets;
    if (parsed.data.ticketId !== undefined) input.ticketId = parsed.data.ticketId;
    // Normalized positive integer; omitted entirely when not provided.
    if (parsed.data.threadId !== undefined) input.threadId = parsed.data.threadId;
    if (parsed.data.button !== undefined) input.button = parsed.data.button;

    try {
      const outcome = await sendService.send(input);
      res.status(outcome.httpStatus).json(outcome.body);
    } catch (err) {
      next(err);
    }
  });

  // GET /status ------------------------------------------------------------
  router.get('/status', (_req: Request, res: Response) => {
    res.json({
      status: whatsapp.getStatus(),
      lastSentAt: sendService.getLastSentAt(),
    });
  });

  // GET /qr ----------------------------------------------------------------
  router.get('/qr', (_req: Request, res: Response) => {
    const status = whatsapp.getStatus();
    const qr = whatsapp.getQr();
    if (status !== 'needs_qr' || !qr) {
      res.status(409).json({ status, error: 'qr_not_available' });
      return;
    }
    res.json({ status, qr: qr.qr, dataUrl: qr.dataUrl, updatedAt: qr.updatedAt });
  });

  // GET /groups ------------------------------------------------------------
  router.get('/groups', async (_req: Request, res: Response) => {
    const status = whatsapp.getStatus();
    if (status === 'telegram_only') {
      res.status(503).json({ status, error: 'whatsapp_disabled' });
      return;
    }
    if (status !== 'connected') {
      res.status(503).json({ status, error: 'whatsapp_disconnected' });
      return;
    }
    try {
      const groups = await whatsapp.listGroups();
      res.json({ groups });
    } catch (err) {
      logger.warn({ reason: describeError(err).message }, 'failed to fetch WhatsApp groups');
      res.status(502).json({ status, error: 'group_fetch_failed' });
    }
  });

  return router;
}
