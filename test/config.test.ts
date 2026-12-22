import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";

const TOKEN = "0123456789abcdef0123456789abcdef";

describe("loadConfig", () => {
  it("applies sensible defaults when only API_TOKEN is set", () => {
    const config = loadConfig({ API_TOKEN: TOKEN });

    expect(config).toEqual({
      apiToken: TOKEN,
      host: "127.0.0.1",
      port: 3001,
      authDir: "./auth_state",
      sendTimeoutMs: 15_000,
      minGapMs: 1_500,
      maxRetries: 2,
      telegram: null,
      telegramOnly: false,
      rateLimit: { windowMs: 60_000, max: 60 },
      trustProxy: 0,
      logLevel: "info",
    });
    expect(config.defaultGroupJid).toBeUndefined();
  });

  it("parses numbers, group JID and Telegram settings from strings", () => {
    const config = loadConfig({
      API_TOKEN: TOKEN,
      HOST: "0.0.0.0",
      PORT: "8080",
      AUTH_DIR: "/data/auth",
      DEFAULT_GROUP_JID: "120363012345678901@g.us",
      SEND_TIMEOUT_MS: "20000",
      MIN_GAP_MS: "0",
      MAX_RETRIES: "0",
      TELEGRAM_BOT_TOKEN: "123:abc",
      TELEGRAM_CHAT_ID: "-100123",
      TELEGRAM_ONLY: "true",
      LOG_LEVEL: "debug",
    });

    expect(config.host).toBe("0.0.0.0");
    expect(config.port).toBe(8080);
    expect(config.authDir).toBe("/data/auth");
    expect(config.defaultGroupJid).toBe("120363012345678901@g.us");
    expect(config.sendTimeoutMs).toBe(20_000);
    expect(config.minGapMs).toBe(0);
    expect(config.maxRetries).toBe(0);
    expect(config.telegram).toEqual({ botToken: "123:abc", chatId: "-100123" });
    expect(config.telegramOnly).toBe(true);
    expect(config.logLevel).toBe("debug");
  });

  it('treats empty .env values as "not set" instead of zero or empty strings', () => {
    const config = loadConfig({
      API_TOKEN: TOKEN,
      HOST: "",
      PORT: "",
      AUTH_DIR: "  ",
      DEFAULT_GROUP_JID: "",
      SEND_TIMEOUT_MS: "",
      MIN_GAP_MS: "",
      MAX_RETRIES: "",
      TELEGRAM_BOT_TOKEN: "",
      TELEGRAM_CHAT_ID: "   ",
      TELEGRAM_ONLY: "",
      LOG_LEVEL: "",
    });

    expect(config.host).toBe("127.0.0.1");
    expect(config.port).toBe(3001);
    expect(config.authDir).toBe("./auth_state");
    expect(config.defaultGroupJid).toBeUndefined();
    expect(config.sendTimeoutMs).toBe(15_000);
    expect(config.minGapMs).toBe(1_500);
    expect(config.maxRetries).toBe(2);
    expect(config.telegram).toBeNull();
    expect(config.telegramOnly).toBe(false);
    expect(config.logLevel).toBe("info");
  });

  it("parses TELEGRAM_ONLY boolean variants when Telegram is configured", () => {
    const telegram = { TELEGRAM_BOT_TOKEN: "123:abc", TELEGRAM_CHAT_ID: "-100123" };
    for (const value of ["true", "TRUE", "1", "yes", "on"]) {
      const config = loadConfig({ API_TOKEN: TOKEN, ...telegram, TELEGRAM_ONLY: value });
      expect(config.telegramOnly, value).toBe(true);
    }
    for (const value of ["false", "0", "no", "off"]) {
      const config = loadConfig({ API_TOKEN: TOKEN, ...telegram, TELEGRAM_ONLY: value });
      expect(config.telegramOnly, value).toBe(false);
    }
  });

  it("requires both Telegram credentials when TELEGRAM_ONLY=true", () => {
    expect(() =>
      loadConfig({ API_TOKEN: TOKEN, TELEGRAM_ONLY: "true" }),
    ).toThrowError(/TELEGRAM_ONLY/);
    expect(() =>
      loadConfig({
        API_TOKEN: TOKEN,
        TELEGRAM_ONLY: "true",
        TELEGRAM_BOT_TOKEN: "123:abc",
      }),
    ).toThrowError(ConfigError);
  });

  it("rejects unknown TELEGRAM_ONLY values", () => {
    expect(() =>
      loadConfig({
        API_TOKEN: TOKEN,
        TELEGRAM_BOT_TOKEN: "123:abc",
        TELEGRAM_CHAT_ID: "-100123",
        TELEGRAM_ONLY: "maybe",
      }),
    ).toThrowError(/TELEGRAM_ONLY/);
  });

  it("rejects a missing or too short API_TOKEN", () => {
    expect(() => loadConfig({})).toThrowError(ConfigError);
    expect(() => loadConfig({ API_TOKEN: "short" })).toThrowError(/API_TOKEN/);
  });

  it("rejects a DEFAULT_GROUP_JID that is not a group JID", () => {
    expect(() =>
      loadConfig({
        API_TOKEN: TOKEN,
        DEFAULT_GROUP_JID: "628123456789@s.whatsapp.net",
      }),
    ).toThrowError(/DEFAULT_GROUP_JID/);
    expect(() =>
      loadConfig({ API_TOKEN: TOKEN, DEFAULT_GROUP_JID: "120363012345678901" }),
    ).toThrowError(/DEFAULT_GROUP_JID/);
  });

  it("requires TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID to be set together", () => {
    expect(() =>
      loadConfig({ API_TOKEN: TOKEN, TELEGRAM_BOT_TOKEN: "123:abc" }),
    ).toThrowError(/TELEGRAM_CHAT_ID/);
    expect(() =>
      loadConfig({ API_TOKEN: TOKEN, TELEGRAM_CHAT_ID: "-100123" }),
    ).toThrowError(/TELEGRAM_BOT_TOKEN/);
  });

  it("parses DEFAULT_GROUP_JIDS, trims/dedupes and takes precedence over DEFAULT_GROUP_JID", () => {
    const a = "120363012345678901@g.us";
    const b = "120363012345678902@g.us";
    const legacy = "120363012345678903@g.us";
    const config = loadConfig({
      API_TOKEN: TOKEN,
      DEFAULT_GROUP_JIDS: ` ${a} , ${b}, ${a} `,
      DEFAULT_GROUP_JID: legacy,
    });

    expect(config.defaultGroupJids).toEqual([a, b]);
    expect(config.defaultGroupJid).toBeUndefined();
  });

  it("rejects invalid DEFAULT_GROUP_JIDS entries, empty lists and too many targets", () => {
    const valid = "120363012345678901@g.us";
    for (const value of [
      "not-a-jid",
      `${valid}, 628123456789@s.whatsapp.net`,
      " , ",
      Array.from({ length: 11 }, (_, index) => `1203630123456789${String(index).padStart(2, "0")}@g.us`).join(","),
    ]) {
      expect(() => loadConfig({ API_TOKEN: TOKEN, DEFAULT_GROUP_JIDS: value }), value).toThrowError(
        /DEFAULT_GROUP_JIDS/,
      );
    }
  });

  it("rejects out-of-range or non-numeric values", () => {
    const invalid: Array<Record<string, string>> = [
      { PORT: "0" },
      { PORT: "abc" },
      { SEND_TIMEOUT_MS: "500" },
      { MIN_GAP_MS: "-1" },
      { MAX_RETRIES: "6" },
      { RATE_LIMIT_MAX: "0" },
      { LOG_LEVEL: "verbose" },
    ];
    for (const extra of invalid) {
      expect(
        () => loadConfig({ API_TOKEN: TOKEN, ...extra }),
        JSON.stringify(extra),
      ).toThrowError(ConfigError);
    }
  });
});
