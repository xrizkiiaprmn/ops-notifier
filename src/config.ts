import { z } from "zod";
import type { LogLevel } from "./logger.js";

/** Group JIDs look like `120363012345678901@g.us` (older ones may contain a hyphen). */
export const GROUP_JID_REGEX = /^[0-9]+(-[0-9]+)?@g\.us$/;

/** Maximum number of group targets accepted by one send request (and DEFAULT_GROUP_JIDS). */
export const MAX_GROUP_TARGETS = 10;

/** Idempotency window for ticketId + message. */
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

const LOG_LEVELS = [
  "fatal",
  "error",
  "warn",
  "info",
  "debug",
  "silent",
] as const;

/** Treat empty/whitespace env values (e.g. `KEY=` in .env) as "not set". */
const blankToUndefined = (value: unknown): unknown =>
  typeof value === "string" && value.trim() === "" ? undefined : value;

const optionalText = z.preprocess(
  blankToUndefined,
  z.string().trim().optional(),
);

const groupJidListFromEnv = z.preprocess(
  blankToUndefined,
  z
    .string()
    .trim()
    .transform((value) => {
      const seen = new Set<string>();
      const targets: string[] = [];
      for (const part of value.split(',')) {
        const jid = part.trim();
        if (jid && !seen.has(jid)) {
          seen.add(jid);
          targets.push(jid);
        }
      }
      return targets;
    })
    .pipe(
      z
        .array(
          z
            .string()
            .regex(
              GROUP_JID_REGEX,
              "DEFAULT_GROUP_JIDS must be a comma-separated list of WhatsApp group JIDs ending in @g.us",
            ),
        )
        .min(1, "DEFAULT_GROUP_JIDS must contain at least one group JID")
        .max(
          MAX_GROUP_TARGETS,
          `DEFAULT_GROUP_JIDS must contain at most ${MAX_GROUP_TARGETS} group JIDs`,
        ),
    )
    .optional(),
);

const intFromEnv = (min: number, max: number, fallback: number) =>
  z.preprocess(
    blankToUndefined,
    z.coerce.number().int().min(min).max(max).default(fallback),
  );

const booleanFromEnv = (fallback: boolean) =>
  z.preprocess((value) => {
    const raw = blankToUndefined(value);
    if (raw === undefined) return undefined;
    if (typeof raw !== "string") return raw;
    const normalized = raw.trim().toLowerCase();
    if (["true", "1", "yes", "on"].includes(normalized)) return true;
    if (["false", "0", "no", "off"].includes(normalized)) return false;
    return raw; // let zod reject unknown values
  }, z.boolean().default(fallback));

const envSchema = z
  .object({
    API_TOKEN: z.preprocess(
      blankToUndefined,
      z
        .string()
        .min(
          16,
          "API_TOKEN must be at least 16 characters; generate one with: openssl rand -hex 32",
        ),
    ),
    HOST: z.preprocess(
      blankToUndefined,
      z.string().trim().min(1).default("127.0.0.1"),
    ),
    PORT: intFromEnv(1, 65535, 3001),
    AUTH_DIR: z.preprocess(
      blankToUndefined,
      z.string().trim().min(1).default("./auth_state"),
    ),
    DEFAULT_GROUP_JID: z.preprocess(
      blankToUndefined,
      z
        .string()
        .trim()
        .regex(
          GROUP_JID_REGEX,
          "DEFAULT_GROUP_JID must be a WhatsApp group JID ending in @g.us",
        )
        .optional(),
    ),
    DEFAULT_GROUP_JIDS: groupJidListFromEnv,
    SEND_TIMEOUT_MS: intFromEnv(1_000, 120_000, 15_000),
    MIN_GAP_MS: intFromEnv(0, 60_000, 1_500),
    MAX_RETRIES: intFromEnv(0, 5, 2),

    TELEGRAM_BOT_TOKEN: optionalText,
    TELEGRAM_CHAT_ID: optionalText,
    // true = WhatsApp is disabled entirely; every /send goes to Telegram.
    TELEGRAM_ONLY: booleanFromEnv(false),

    // Optional tuning knobs (documented in .env.example).
    RATE_LIMIT_WINDOW_MS: intFromEnv(1_000, 3_600_000, 60_000),
    RATE_LIMIT_MAX: intFromEnv(1, 100_000, 60),
    TRUST_PROXY: intFromEnv(0, 10, 0),
    LOG_LEVEL: z.preprocess(
      blankToUndefined,
      z.enum(LOG_LEVELS).default("info"),
    ),
  })
  .superRefine((env, ctx) => {
    const hasToken = env.TELEGRAM_BOT_TOKEN !== undefined;
    const hasChat = env.TELEGRAM_CHAT_ID !== undefined;
    if (hasToken !== hasChat) {
      ctx.addIssue({
        code: "custom",
        path: [hasToken ? "TELEGRAM_CHAT_ID" : "TELEGRAM_BOT_TOKEN"],
        message:
          "Set both TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID to enable Telegram, or leave both empty.",
      });
    }
    if (env.TELEGRAM_ONLY && (!hasToken || !hasChat)) {
      ctx.addIssue({
        code: "custom",
        path: ["TELEGRAM_ONLY"],
        message:
          "TELEGRAM_ONLY=true requires both TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID.",
      });
    }
  });

export interface TelegramConfig {
  botToken: string;
  chatId: string;
}

export interface AppConfig {
  apiToken: string;
  host: string;
  port: number;
  authDir: string;
  defaultGroupJid?: string;
  /** Multiple default targets when DEFAULT_GROUP_JIDS is set (takes precedence over DEFAULT_GROUP_JID). */
  defaultGroupJids?: string[];
  sendTimeoutMs: number;
  minGapMs: number;
  maxRetries: number;
  telegram: TelegramConfig | null;
  /** When true WhatsApp is disabled (no socket, no pairing) and Telegram is the primary channel. */
  telegramOnly: boolean;
  rateLimit: { windowMs: number; max: number };
  trustProxy: number;
  logLevel: LogLevel;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map(
        (issue) => `  - ${issue.path.join(".") || "(env)"}: ${issue.message}`,
      )
      .join("\n");
    throw new ConfigError(`Invalid environment configuration:\n${details}`);
  }

  const e = parsed.data;
  const config: AppConfig = {
    apiToken: e.API_TOKEN,
    host: e.HOST,
    port: e.PORT,
    authDir: e.AUTH_DIR,
    sendTimeoutMs: e.SEND_TIMEOUT_MS,
    minGapMs: e.MIN_GAP_MS,
    maxRetries: e.MAX_RETRIES,
    telegram:
      e.TELEGRAM_BOT_TOKEN && e.TELEGRAM_CHAT_ID
        ? { botToken: e.TELEGRAM_BOT_TOKEN, chatId: e.TELEGRAM_CHAT_ID }
        : null,
    telegramOnly: e.TELEGRAM_ONLY,
    rateLimit: { windowMs: e.RATE_LIMIT_WINDOW_MS, max: e.RATE_LIMIT_MAX },
    trustProxy: e.TRUST_PROXY,
    logLevel: e.LOG_LEVEL,
  };
  if (e.DEFAULT_GROUP_JIDS !== undefined) {
    config.defaultGroupJids = e.DEFAULT_GROUP_JIDS;
  } else if (e.DEFAULT_GROUP_JID !== undefined) {
    config.defaultGroupJid = e.DEFAULT_GROUP_JID;
  }
  return config;
}
