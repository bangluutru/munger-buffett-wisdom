import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
export const WEB_DIR = path.resolve(SERVER_DIR, "..");
export const ARCHIVE_ROOT = path.resolve(WEB_DIR, "..");

function parseEnvFile(envPath) {
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    if (!/^[A-Z0-9_]+$/.test(key)) continue;
    if (Object.prototype.hasOwnProperty.call(process.env, key)) continue;
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    process.env[key] = val;
  }
}

export function parsePositiveInt(raw, name, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    if (fallback === undefined) throw new Error(`${name} must be a positive integer`);
    return fallback;
  }
  const str = String(raw).trim();
  if (!/^\d+$/.test(str)) {
    throw new Error(`${name} must be a positive integer (got ${JSON.stringify(raw)})`);
  }
  const num = Number(str);
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw new Error(`${name} must be > 0 (got ${JSON.stringify(raw)})`);
  }
  return num;
}

export function parseOriginSet(raw) {
  const out = new Set();
  if (!raw || !String(raw).trim()) return out;
  for (const part of String(raw).split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (trimmed === "*" || trimmed.toLowerCase() === "null") {
      throw new Error(`Invalid ALLOWED_ORIGINS entry: ${JSON.stringify(trimmed)}`);
    }
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error(`Malformed ALLOWED_ORIGINS URL: ${JSON.stringify(trimmed)}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`Unsupported ALLOWED_ORIGINS scheme: ${JSON.stringify(trimmed)}`);
    }
    if (parsed.origin === "null") {
      throw new Error(`Opaque origin rejected in ALLOWED_ORIGINS: ${JSON.stringify(trimmed)}`);
    }
    out.add(parsed.origin);
  }
  return out;
}

export function parseHostnameSet(raw) {
  const out = new Set();
  if (!raw || !String(raw).trim()) return out;
  for (const part of String(raw).split(",")) {
    const h = part.trim().toLowerCase();
    if (!h) continue;
    if (!/^[a-z0-9.-]+$/.test(h)) {
      throw new Error(`Invalid TURNSTILE_HOSTNAMES entry: ${JSON.stringify(part)}`);
    }
    out.add(h);
  }
  return out;
}

export function loadConfig(overrides = {}) {
  if (!overrides.skipDotEnv) {
    parseEnvFile(path.join(WEB_DIR, ".env"));
  }
  const env = { ...process.env, ...(overrides.env || {}) };
  const nodeEnv = String(env.NODE_ENV || "development").trim().toLowerCase();
  const isProd = nodeEnv === "production";
  const host = String(env.HOST || "127.0.0.1").trim();
  const port = parsePositiveInt(env.PORT, "PORT", 3456);
  const trustProxy = String(env.TRUST_PROXY || "false").trim().toLowerCase();
  if (!new Set(["false", "true", "cloudflare"]).has(trustProxy)) {
    throw new Error(`TRUST_PROXY must be false, true, or cloudflare (got ${JSON.stringify(trustProxy)})`);
  }

  const allowedOrigins = parseOriginSet(env.ALLOWED_ORIGINS);
  if (!isProd && allowedOrigins.size === 0) {
    allowedOrigins.add(`http://127.0.0.1:${port}`);
    allowedOrigins.add(`http://localhost:${port}`);
  }

  const geminiApiKey = String(env.GEMINI_API_KEY || "").trim();
  const geminiModel = String(env.GEMINI_MODEL || "gemini-2.5-flash").trim();
  if (!/^[a-zA-Z0-9._-]+$/.test(geminiModel)) {
    throw new Error(`Invalid GEMINI_MODEL: ${JSON.stringify(geminiModel)}`);
  }

  const turnstileSiteKey = String(env.TURNSTILE_SITE_KEY || "").trim();
  const turnstileSecret = String(env.TURNSTILE_SECRET || "").trim();
  const turnstileHostnames = parseHostnameSet(env.TURNSTILE_HOSTNAMES);
  const adminSecret = String(env.ADMIN_SECRET || "").trim();

  const aiRateLimitMax = parsePositiveInt(env.AI_RATE_LIMIT_MAX, "AI_RATE_LIMIT_MAX", 10);
  const aiRateLimitWindowSec = parsePositiveInt(
    env.AI_RATE_LIMIT_WINDOW_SEC,
    "AI_RATE_LIMIT_WINDOW_SEC",
    60
  );
  const dailyAiCap = parsePositiveInt(env.DAILY_AI_CAP, "DAILY_AI_CAP", 200);
  const searchRateLimitMax = parsePositiveInt(
    env.SEARCH_RATE_LIMIT_MAX,
    "SEARCH_RATE_LIMIT_MAX",
    60
  );
  const generalBurstLimit = parsePositiveInt(
    env.GENERAL_BURST_LIMIT,
    "GENERAL_BURST_LIMIT",
    180
  );

  // Fail-closed production checks (sharp-edges)
  if (isProd) {
    if (allowedOrigins.size === 0) {
      throw new Error("ALLOWED_ORIGINS must be explicitly set when NODE_ENV=production");
    }
    if (geminiApiKey) {
      if (!turnstileSiteKey || !turnstileSecret || turnstileHostnames.size === 0) {
        throw new Error(
          "TURNSTILE_SITE_KEY, TURNSTILE_SECRET, and TURNSTILE_HOSTNAMES are required in production when GEMINI_API_KEY is enabled"
        );
      }
      if (turnstileHostnames.has("localhost") || turnstileHostnames.has("127.0.0.1")) {
        throw new Error(
          "Production TURNSTILE_HOSTNAMES must NOT contain localhost or 127.0.0.1"
        );
      }
    }
  }

  const turnstileConfigured = Boolean(
    turnstileSiteKey && turnstileSecret && turnstileHostnames.size > 0
  );

  return {
    nodeEnv,
    isProd,
    host,
    port,
    trustProxy,
    allowedOrigins,
    geminiApiKey,
    geminiModel,
    aiEnabled: Boolean(geminiApiKey),
    turnstileSiteKey,
    turnstileSecret,
    turnstileHostnames,
    turnstileEnabled: turnstileConfigured,
    adminSecret,
    aiRateLimitMax,
    aiRateLimitWindowSec,
    dailyAiCap,
    searchRateLimitMax,
    generalBurstLimit,
    webDir: WEB_DIR,
    publicDir: path.join(WEB_DIR, "public"),
    dataDir: path.join(WEB_DIR, "data"),
    bansFile: overrides.bansFile || path.join(WEB_DIR, "data", "bans.json"),
    sqlitePath: overrides.sqlitePath || path.join(ARCHIVE_ROOT, "exports", "archive.sqlite"),
    siteMirrorDir: overrides.siteMirrorDir || path.join(ARCHIVE_ROOT, "site"),
    knowledgePath: overrides.knowledgePath || path.join(WEB_DIR, "data", "knowledge.json"),
    disableBotFilterForTest: Boolean(overrides.disableBotFilterForTest),
  };
}
