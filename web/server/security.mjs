import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const SOCIAL_PREVIEW_BOT_RE =
  /(facebookexternalhit|twitterbot|telegrambot|discordbot|slackbot|linkedinbot|whatsapp|zalo|line-poker|line\/)/i;

export const SOCIAL_PREVIEW_PATHS = new Set([
  "/",
  "/index.html",
  "/assets/favicon.svg",
  "/assets/munger-engraving.webp",
  "/assets/buffett-engraving.webp",
]);

export const BLOCKED_BOT_RE =
  /(^$|\b(curl|wget|python-requests|python-urllib|python\/|aiohttp|httpx|scrapy|go-http-client|java\/|okhttp|axios\/|node-fetch|undici|libwww-perl|lwp-trivial|php\/|guzzlehttp|ruby|mechanize|gptbot|chatgpt-user|oai-searchbot|claudebot|claude-web|anthropic-ai|ccbot|bytespider|amazonbot|meta-externalagent|facebookbot|perplexitybot|google-extended|applebot-extended|diffbot|semrushbot|ahrefsbot|petalbot|mj12bot|dotbot|httrack|webcopier|teleport|offline explorer|sitegrabber|archive\.org_bot|heritrix|nutch|colly|phantomjs|slimerjs|headlesschrome|playwright|puppeteer|selenium|webdriver)\b)/i;

export const HONEYPOT_PATHS = new Set([
  "/wp-login.php",
  "/.env",
  "/api/dump",
  "/export.json",
  "/api/export-all.json",
  "/backup.sql",
]);

export function extractInlineScriptHashes(indexHtmlPath) {
  if (!fs.existsSync(indexHtmlPath)) return [];
  const html = fs.readFileSync(indexHtmlPath, "utf8");
  const hashes = [];
  const re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html))) {
    const body = m[1];
    if (!body) continue;
    const digest = crypto.createHash("sha256").update(body, "utf8").digest("base64");
    hashes.push(`'sha256-${digest}'`);
  }
  return hashes;
}

export function buildCspHeader(scriptHashes) {
  const hashPart = scriptHashes.length ? " " + scriptHashes.join(" ") : "";
  return [
    "default-src 'self'",
    `script-src 'self'${hashPart} https://challenges.cloudflare.com`,
    "style-src 'self' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data:",
    "connect-src 'self' https://challenges.cloudflare.com",
    "frame-src https://challenges.cloudflare.com",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
  ].join("; ");
}

export function applySecurityHeaders(res, cspHeader, isApiOrPrivate = false) {
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader(
    "X-Robots-Tag",
    isApiOrPrivate ? "noindex, nofollow, noai, noimageai" : "noai, noimageai"
  );
  if (cspHeader && !isApiOrPrivate) {
    res.setHeader("Content-Security-Policy", cspHeader);
  }
}

export function getClientIp(req, config) {
  if (config.trustProxy === "cloudflare") {
    const cfIp = String(req.headers["cf-connecting-ip"] || "").trim();
    if (cfIp) return cfIp;
  }
  if (config.trustProxy === "true") {
    const xff = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
    if (xff) return xff;
  }
  const sock = String(req.socket?.remoteAddress || "").trim();
  return sock.startsWith("::ffff:") ? sock.slice(7) : sock || "unknown";
}

export function hashIp(ip, salt = "mb-shield-v1") {
  return crypto
    .createHash("sha256")
    .update(`${salt}:${ip}`, "utf8")
    .digest("hex")
    .slice(0, 20);
}

export function computeBanDurationSec(offenseCount, severe) {
  if (severe) {
    if (offenseCount <= 1) return 24 * 3600;
    if (offenseCount === 2) return 72 * 3600;
    return 7 * 24 * 3600;
  }
  if (offenseCount <= 1) return 2 * 3600;
  if (offenseCount === 2) return 6 * 3600;
  if (offenseCount === 3) return 24 * 3600;
  return 7 * 24 * 3600;
}

export class BanStore {
  constructor(filePath, salt = "mb-shield-v1") {
    this.filePath = filePath;
    this.salt = salt;
    this.bans = new Map();
    this.offenses = new Map();
    this._load();
  }

  _load() {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const data = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      const now = Date.now();
      for (const rec of data.bans || []) {
        if (rec?.ipHash && rec.until > now) {
          this.bans.set(rec.ipHash, {
            ipHash: rec.ipHash,
            reason: rec.reason || "banned",
            until: rec.until,
            offenses: Number(rec.offenses || 1),
            path: rec.path || "",
            createdAt: rec.createdAt || now,
          });
          this.offenses.set(rec.ipHash, Number(rec.offenses || 1));
        }
      }
    } catch {
      // Ignore corrupt ban store; start clean in memory
    }
  }

  _persist() {
    try {
      const dir = path.dirname(this.filePath);
      fs.mkdirSync(dir, { recursive: true });
      const now = Date.now();
      const active = [...this.bans.values()].filter((b) => b.until > now);
      const tmp = `${this.filePath}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify({ updatedAt: now, bans: active }, null, 2) + "\n", "utf8");
      fs.renameSync(tmp, this.filePath);
    } catch {
      // Non-fatal in read-only environments
    }
  }

  keyFor(ip) {
    return hashIp(ip, this.salt);
  }

  check(ip) {
    const key = this.keyFor(ip);
    const rec = this.bans.get(key);
    if (!rec) return null;
    if (rec.until <= Date.now()) {
      this.bans.delete(key);
      return null;
    }
    return rec;
  }

  ban(ip, reason, severe = true, reqPath = "") {
    const key = this.keyFor(ip);
    const count = (this.offenses.get(key) || 0) + 1;
    this.offenses.set(key, count);
    const durationSec = computeBanDurationSec(count, severe);
    const now = Date.now();
    const rec = {
      ipHash: key,
      reason,
      until: now + durationSec * 1000,
      offenses: count,
      path: String(reqPath || "").slice(0, 120),
      createdAt: now,
    };
    this.bans.set(key, rec);
    this._persist();
    return { ...rec, retryAfterSec: durationSec };
  }

  list() {
    const now = Date.now();
    const out = [];
    for (const [k, rec] of this.bans.entries()) {
      if (rec.until <= now) {
        this.bans.delete(k);
        continue;
      }
      out.push({
        ipHash: rec.ipHash,
        reason: rec.reason,
        offenses: rec.offenses,
        path: rec.path,
        until: rec.until,
        retryAfterSec: Math.ceil((rec.until - now) / 1000),
      });
    }
    return out;
  }

  unban({ ip, ipHash, all } = {}) {
    if (all === true) {
      const removed = this.bans.size;
      this.bans.clear();
      this.offenses.clear();
      this._persist();
      return removed;
    }
    const targetHash = ipHash ? String(ipHash).trim() : ip ? this.keyFor(String(ip).trim()) : "";
    if (!targetHash) return 0;
    const existed = this.bans.delete(targetHash);
    this.offenses.delete(targetHash);
    this._persist();
    return existed ? 1 : 0;
  }
}

export class SlidingWindowLimiter {
  constructor() {
    this.buckets = new Map();
  }

  bump(key, windowSec, maxCount) {
    const now = Date.now();
    const winMs = windowSec * 1000;
    if (this.buckets.size > 4000) {
      for (const [k, arr] of this.buckets.entries()) {
        const kept = arr.filter((t) => t > now - winMs);
        if (kept.length) this.buckets.set(k, kept);
        else this.buckets.delete(k);
      }
    }
    const arr = (this.buckets.get(key) || []).filter((t) => t > now - winMs);
    if (arr.length >= maxCount) {
      this.buckets.set(key, arr);
      const oldest = arr[0];
      const retryAfterSec = Math.max(1, Math.ceil((oldest + winMs - now) / 1000));
      return { allowed: false, count: arr.length, retryAfterSec };
    }
    arr.push(now);
    this.buckets.set(key, arr);
    return { allowed: true, count: arr.length, retryAfterSec: 0 };
  }
}

export class DailyCapTracker {
  constructor() {
    this.day = "";
    this.count = 0;
  }

  _roll() {
    const today = new Date().toISOString().slice(0, 10);
    if (this.day !== today) {
      this.day = today;
      this.count = 0;
    }
  }

  remaining(cap) {
    this._roll();
    return Math.max(0, cap - this.count);
  }

  consume(cap) {
    this._roll();
    if (this.count >= cap) {
      const now = new Date();
      const nextUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
      const retryAfterSec = Math.max(60, Math.ceil((nextUtc - now.getTime()) / 1000));
      return { allowed: false, used: this.count, cap, retryAfterSec };
    }
    this.count += 1;
    return { allowed: true, used: this.count, cap, retryAfterSec: 0 };
  }
}

export function timingSafeSecretMatch(provided, expected) {
  if (!expected || !provided) return false;
  const a = crypto.createHash("sha256").update(String(provided), "utf8").digest();
  const b = crypto.createHash("sha256").update(String(expected), "utf8").digest();
  return crypto.timingSafeEqual(a, b);
}

export function isAllowedOrigin(originHeader, allowedOrigins) {
  if (!originHeader || typeof originHeader !== "string") return false;
  const trimmed = originHeader.trim();
  if (!trimmed || trimmed.toLowerCase() === "null") return false;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (parsed.origin === "null") return false;
  return allowedOrigins.has(parsed.origin);
}

export async function verifyTurnstileToken({
  secret,
  token,
  remoteIp,
  expectedAction,
  expectedHostnames,
  fetchImpl = fetch,
}) {
  if (!secret || !expectedHostnames || expectedHostnames.size === 0) {
    return { ok: false, errorCodes: ["turnstile_misconfigured"] };
  }
  const cleanToken = typeof token === "string" ? token.trim() : "";
  if (!cleanToken || cleanToken.length > 2048) {
    return { ok: false, errorCodes: ["missing-input-response"] };
  }
  const body = new URLSearchParams({ secret, response: cleanToken });
  if (remoteIp && remoteIp !== "unknown") body.set("remoteip", remoteIp);

  let data;
  try {
    const resp = await fetchImpl("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      signal: AbortSignal.timeout(10_000),
      body,
    });
    if (!resp.ok) return { ok: false, errorCodes: [`http_${resp.status}`] };
    data = await resp.json();
  } catch {
    return { ok: false, errorCodes: ["siteverify_unreachable"] };
  }

  if (data?.success !== true) {
    return { ok: false, errorCodes: data?.["error-codes"] || ["turnstile_failed"] };
  }
  if (expectedAction && data.action !== expectedAction) {
    return { ok: false, errorCodes: ["action_mismatch"] };
  }
  const hostname = typeof data.hostname === "string" ? data.hostname.trim().toLowerCase() : "";
  if (!hostname || !expectedHostnames.has(hostname)) {
    return { ok: false, errorCodes: ["hostname_mismatch"] };
  }
  return { ok: true };
}
