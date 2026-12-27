import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateGroundedAiAnswer } from "./ai.mjs";
import { loadConfig } from "./config.mjs";
import { ArchiveEngine } from "./search.mjs";
import {
  BanStore,
  BLOCKED_BOT_RE,
  DailyCapTracker,
  HONEYPOT_PATHS,
  SOCIAL_PREVIEW_BOT_RE,
  SOCIAL_PREVIEW_PATHS,
  SlidingWindowLimiter,
  applySecurityHeaders,
  buildCspHeader,
  extractInlineScriptHashes,
  getClientIp,
  isAllowedOrigin,
  timingSafeSecretMatch,
  verifyTurnstileToken,
} from "./security.mjs";

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".ico": "image/x-icon",
};

const MAX_BODY_BYTES = 8 * 1024;

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(body);
}

function sendBanned(res, reqPath, retryAfterSec = 3600) {
  const sec = Math.max(60, Math.round(retryAfterSec));
  const headers = {
    "Cache-Control": "no-store, max-age=0",
    "Retry-After": String(sec),
  };
  if (reqPath === "/" || reqPath.endsWith(".html")) {
    res.writeHead(403, { "Content-Type": "text/html; charset=utf-8", ...headers });
    res.end(
      `<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>403 — Truy cập bị hạn chế</title></head><body style="font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;padding:24px;background:#faf7f2;color:#1f1c18;"><main style="max-width:480px;background:#fff;border:1px solid #d7cfc2;border-radius:12px;padding:28px;text-align:center;"><h1>Truy cập tạm thời bị hạn chế</h1><p>Hệ thống phát hiện dấu hiệu truy cập tự động từ địa chỉ IP của bạn. Vui lòng thử lại sau.</p></main></body></html>`
    );
    return;
  }
  sendJson(res, 403, { error: "ip_banned", retryAfterSec: sec }, headers);
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error("Payload too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(Object.assign(new Error("Invalid JSON body"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function serveStaticFile(res, publicDir, urlPath) {
  let rel = urlPath === "/" ? "/index.html" : urlPath;
  try {
    rel = decodeURIComponent(rel);
  } catch {
    sendJson(res, 400, { error: "bad_path" });
    return;
  }
  if (rel.includes("\0") || rel.includes("\\")) {
    sendJson(res, 403, { error: "forbidden" });
    return;
  }
  const safeBase = path.resolve(publicDir);
  const candidate = path.resolve(safeBase, "." + rel);
  if (candidate !== safeBase && !candidate.startsWith(safeBase + path.sep)) {
    sendJson(res, 403, { error: "forbidden" });
    return;
  }
  if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
    // Fallback to index.html for unknown non-API, non-asset paths (SPA hash routes work on /)
    if (!rel.startsWith("/api/") && !path.extname(rel)) {
      const idx = path.join(safeBase, "index.html");
      if (fs.existsSync(idx)) {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-cache",
        });
        fs.createReadStream(idx).pipe(res);
        return;
      }
    }
    sendJson(res, 404, { error: "not_found" });
    return;
  }
  const ext = path.extname(candidate).toLowerCase();
  const mime = MIME_TYPES[ext] || "application/octet-stream";
  const cacheControl =
    ext === ".html"
      ? "no-cache"
      : ext === ".webp" || ext === ".svg" || ext === ".woff2"
      ? "public, max-age=86400"
      : "public, max-age=300";
  res.writeHead(200, {
    "Content-Type": mime,
    "Cache-Control": cacheControl,
  });
  fs.createReadStream(candidate).pipe(res);
}

export function createAppServer(overrides = {}) {
  const config = loadConfig(overrides);
  const engine = new ArchiveEngine({
    sqlitePath: config.sqlitePath,
    siteMirrorDir: config.siteMirrorDir,
    knowledgePath: config.knowledgePath,
  });
  const banStore = new BanStore(config.bansFile, config.adminSecret || "mb-local-salt");
  const generalLimiter = new SlidingWindowLimiter();
  const searchLimiter = new SlidingWindowLimiter();
  const aiLimiter = new SlidingWindowLimiter();
  const dailyAiCap = new DailyCapTracker();
  const fetchImpl = overrides.fetchImpl || fetch;

  const indexHtmlPath = path.join(config.publicDir, "index.html");
  const getCsp = () => buildCspHeader(extractInlineScriptHashes(indexHtmlPath));
  let cachedCsp = getCsp();

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", `http://${config.host}:${config.port}`);
    const pathname = reqUrl.pathname;
    const isApi = pathname.startsWith("/api/");
    const method = (req.method || "GET").toUpperCase();
    const ip = getClientIp(req, config);
    const ua = String(req.headers["user-agent"] || "").trim();

    if (!config.isProd) {
      cachedCsp = getCsp();
    }
    applySecurityHeaders(res, cachedCsp, isApi);

    // 1. Public robots.txt (always allowed so crawlers read disallow directives)
    if (pathname === "/robots.txt" && method === "GET") {
      serveStaticFile(res, config.publicDir, "/robots.txt");
      return;
    }

    // 2. Honeypots -> instant escalating IP ban (24h -> 72h -> 7d)
    if (HONEYPOT_PATHS.has(pathname)) {
      const rec = banStore.ban(ip, "honeypot", true, pathname);
      applySecurityHeaders(res, cachedCsp, true);
      sendBanned(res, pathname, rec.retryAfterSec);
      return;
    }

    // 3. Health endpoint (for local monitoring / shield probe)
    if (pathname === "/api/health" && method === "GET") {
      sendJson(res, 200, {
        ok: true,
        knowledgeLoaded: Boolean(engine.knowledge),
        aiEnabled: config.aiEnabled,
        turnstileEnabled: config.turnstileEnabled,
      });
      return;
    }

    // 4. Admin Ban/Unban Parity (requires ADMIN_SECRET Bearer token, timingSafeEqual)
    if (pathname === "/api/admin/bans" || pathname === "/api/admin/unban") {
      if (!config.adminSecret) {
        sendJson(res, 503, { error: "admin_disabled" });
        return;
      }
      const auth = String(req.headers["authorization"] || "");
      const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
      if (!timingSafeSecretMatch(token, config.adminSecret)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      if (pathname === "/api/admin/bans" && method === "GET") {
        sendJson(res, 200, { bans: banStore.list() });
        return;
      }
      if (pathname === "/api/admin/unban" && method === "POST") {
        try {
          const body = await readJsonBody(req);
          const removed = banStore.unban({
            ip: body.ip,
            ipHash: body.ipHash,
            all: body.all === true,
          });
          sendJson(res, 200, { ok: true, removed });
        } catch (err) {
          sendJson(res, err.status || 400, { error: err.message });
        }
        return;
      }
      sendJson(res, 405, { error: "method_not_allowed" });
      return;
    }

    // 5. Existing IP ban check
    const activeBan = banStore.check(ip);
    if (activeBan) {
      applySecurityHeaders(res, cachedCsp, true);
      sendBanned(res, pathname, Math.ceil((activeBan.until - Date.now()) / 1000));
      return;
    }

    // 6. Social preview bots allowed ONLY on homepage & OG assets
    const isSocialPreview =
      SOCIAL_PREVIEW_BOT_RE.test(ua) && SOCIAL_PREVIEW_PATHS.has(pathname);

    // 7. Block social preview bots outside allowlisted preview paths (403, no IP ban)
    if (!config.disableBotFilterForTest && !isSocialPreview && SOCIAL_PREVIEW_BOT_RE.test(ua)) {
      applySecurityHeaders(res, cachedCsp, true);
      sendJson(res, 403, { error: "social_bot_restricted" });
      return;
    }

    const isStaticAsset =
      pathname.startsWith("/assets/") ||
      pathname === "/styles.css" ||
      pathname === "/app.js" ||
      pathname === "/favicon.svg";

    // 8. Block CLI/Scraper/AI/Headless UAs (403 statelessly; only ban IP on sustained flood)
    if (!config.disableBotFilterForTest && !isSocialPreview) {
      if (ua.length < 10 || BLOCKED_BOT_RE.test(ua)) {
        const botFlood = generalLimiter.bump(`bot:${ip}`, 60, 15);
        if (!botFlood.allowed) {
          const rec = banStore.ban(ip, "bot_ua_flood", false, pathname);
          applySecurityHeaders(res, cachedCsp, true);
          sendBanned(res, pathname, rec.retryAfterSec);
          return;
        }
        applySecurityHeaders(res, cachedCsp, true);
        sendJson(res, 403, { error: "bot_ua_blocked" });
        return;
      }
    }

    // 9. General burst limiter (exempt static assets; soft 429 first, escalate to IP ban only on repeated strikes)
    if (!isSocialPreview && !isStaticAsset) {
      const burst = generalLimiter.bump(`gen:${ip}`, 60, config.generalBurstLimit);
      if (!burst.allowed) {
        const strike = generalLimiter.bump(`burst-strike:${ip}`, 60, 10);
        if (!strike.allowed) {
          const rec = banStore.ban(ip, "rate_burst", false, pathname);
          applySecurityHeaders(res, cachedCsp, true);
          sendBanned(res, pathname, rec.retryAfterSec);
          return;
        }
        applySecurityHeaders(res, cachedCsp, true);
        sendJson(
          res,
          429,
          { error: "rate_limited", retryAfterSec: burst.retryAfterSec },
          { "Retry-After": String(burst.retryAfterSec) }
        );
        return;
      }
    }

    // 9. API routes
    if (isApi) {
      // Block cross-site requests to /api/* (allow same-origin / same-site / absent Sec-Fetch-Site)
      const secFetchSite = String(req.headers["sec-fetch-site"] || "").trim().toLowerCase();
      if (secFetchSite === "cross-site") {
        sendJson(res, 403, { error: "cross_site_blocked" });
        return;
      }

      if (pathname === "/api/config" && method === "GET") {
        sendJson(res, 200, {
          aiEnabled: config.aiEnabled,
          aiModel: config.aiEnabled ? config.geminiModel : null,
          turnstileEnabled: config.turnstileEnabled,
          turnstileSiteKey: config.turnstileEnabled ? config.turnstileSiteKey : "",
          dailyAiRemaining: dailyAiCap.remaining(config.dailyAiCap),
          dailyAiCap: config.dailyAiCap,
        });
        return;
      }

      if (pathname === "/api/knowledge" && method === "GET") {
        if (!engine.knowledge) {
          sendJson(res, 503, { error: "knowledge_not_built" });
          return;
        }
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "private, max-age=300",
        });
        fs.createReadStream(config.knowledgePath).pipe(res);
        return;
      }

      // Apply search/API rate limit
      const sLimit = searchLimiter.bump(`api:${ip}`, 60, config.searchRateLimitMax);
      if (!sLimit.allowed) {
        sendJson(
          res,
          429,
          { error: "rate_limited", retryAfterSec: sLimit.retryAfterSec },
          { "Retry-After": String(sLimit.retryAfterSec) }
        );
        return;
      }

      if (pathname === "/api/search" && method === "GET") {
        const q = reqUrl.searchParams.get("q") || "";
        const archive = reqUrl.searchParams.get("archive") || "all";
        const scope = reqUrl.searchParams.get("scope") || "principal";
        const yearFrom = reqUrl.searchParams.has("yearFrom")
          ? Number.parseInt(reqUrl.searchParams.get("yearFrom"), 10)
          : null;
        const yearTo = reqUrl.searchParams.has("yearTo")
          ? Number.parseInt(reqUrl.searchParams.get("yearTo"), 10)
          : null;
        const limit = Number.parseInt(reqUrl.searchParams.get("limit") || "20", 10);
        const offset = Number.parseInt(reqUrl.searchParams.get("offset") || "0", 10);
        const data = engine.searchArchive({
          q,
          archive,
          scope,
          yearFrom: Number.isFinite(yearFrom) ? yearFrom : null,
          yearTo: Number.isFinite(yearTo) ? yearTo : null,
          limit,
          offset,
        });
        sendJson(res, 200, data);
        return;
      }

      if (pathname === "/api/library" && method === "GET") {
        const archive = reqUrl.searchParams.get("archive") || "all";
        const section = reqUrl.searchParams.get("section") || "";
        const q = reqUrl.searchParams.get("q") || "";
        const yearRaw = reqUrl.searchParams.get("year");
        const year = yearRaw ? Number.parseInt(yearRaw, 10) : null;
        const limit = Number.parseInt(reqUrl.searchParams.get("limit") || "40", 10);
        const offset = Number.parseInt(reqUrl.searchParams.get("offset") || "0", 10);
        sendJson(
          res,
          200,
          engine.getLibrary({
            archive,
            section,
            q,
            year: Number.isFinite(year) ? year : null,
            limit,
            offset,
          })
        );
        return;
      }

      const docMatch = pathname.match(/^\/api\/doc\/(munger|buffett)\/([A-Za-z0-9._-]+)$/);
      if (docMatch && method === "GET") {
        const doc = engine.getDocument({ archive: docMatch[1], id: docMatch[2] });
        if (!doc) {
          sendJson(res, 404, { error: "doc_not_found" });
          return;
        }
        sendJson(res, 200, doc);
        return;
      }

      const modelMatch = pathname.match(/^\/api\/model-passages\/(munger|buffett)\/([A-Za-z0-9._-]+)$/);
      if (modelMatch && method === "GET") {
        const limit = Number.parseInt(reqUrl.searchParams.get("limit") || "18", 10);
        const offset = Number.parseInt(reqUrl.searchParams.get("offset") || "0", 10);
        const data = engine.getModelPassages({
          archive: modelMatch[1],
          slug: modelMatch[2],
          limit,
          offset,
        });
        if (!data) {
          sendJson(res, 404, { error: "not_found" });
          return;
        }
        sendJson(res, 200, data);
        return;
      }

      const personMatch = pathname.match(/^\/api\/person-passages\/(munger|buffett)\/([A-Za-z0-9._-]+)$/);
      if (personMatch && method === "GET") {
        const limit = Number.parseInt(reqUrl.searchParams.get("limit") || "18", 10);
        const offset = Number.parseInt(reqUrl.searchParams.get("offset") || "0", 10);
        const data = engine.getPersonPassages({
          archive: personMatch[1],
          slug: personMatch[2],
          limit,
          offset,
        });
        if (!data) {
          sendJson(res, 404, { error: "not_found" });
          return;
        }
        sendJson(res, 200, data);
        return;
      }

      if (pathname === "/api/ask" && method === "POST") {
        const ct = String(req.headers["content-type"] || "").toLowerCase();
        if (!ct.startsWith("application/json")) {
          sendJson(res, 415, { error: "unsupported_media_type" });
          return;
        }
        const origin = req.headers["origin"];
        if (!isAllowedOrigin(origin, config.allowedOrigins)) {
          sendJson(res, 403, { error: "origin_not_allowed" });
          return;
        }

        let body;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          sendJson(res, err.status || 400, { error: err.message });
          return;
        }

        const question = typeof body.question === "string" ? body.question.trim() : "";
        if (!question || question.length < 2 || question.length > 400) {
          sendJson(res, 400, { error: "invalid_question" });
          return;
        }
        const lang = ["vi", "en", "both"].includes(body.lang) ? body.lang : "both";
        const mode = body.mode === "ai" ? "ai" : "smart";

        const smart = engine.smartBilingualAnswer({ question, lang });

        if (mode === "smart") {
          sendJson(res, 200, smart);
          return;
        }

        // Live AI RAG path (Mức 2 protected)
        if (!config.aiEnabled) {
          sendJson(res, 503, {
            error: "ai_not_configured",
            message: "Chưa cấu hình GEMINI_API_KEY trên máy chủ. Đang trả kết quả Hỏi-Đáp thông minh.",
            fallback: smart,
          });
          return;
        }

        const aiRl = aiLimiter.bump(
          `ai:${ip}`,
          config.aiRateLimitWindowSec,
          config.aiRateLimitMax
        );
        if (!aiRl.allowed) {
          sendJson(
            res,
            429,
            { error: "ai_rate_limited", retryAfterSec: aiRl.retryAfterSec },
            { "Retry-After": String(aiRl.retryAfterSec) }
          );
          return;
        }

        if (config.turnstileEnabled) {
          const ts = await verifyTurnstileToken({
            secret: config.turnstileSecret,
            token: body.turnstileToken,
            remoteIp: ip,
            expectedAction: "ask_ai",
            expectedHostnames: config.turnstileHostnames,
            fetchImpl,
          });
          if (!ts.ok) {
            sendJson(res, 403, {
              error: "turnstile_failed",
              codes: ts.errorCodes || ["turnstile_failed"],
            });
            return;
          }
        }

        const cap = dailyAiCap.consume(config.dailyAiCap);
        if (!cap.allowed) {
          sendJson(
            res,
            429,
            { error: "daily_ai_cap_reached", retryAfterSec: cap.retryAfterSec },
            { "Retry-After": String(cap.retryAfterSec) }
          );
          return;
        }

        try {
          const ai = await generateGroundedAiAnswer({
            apiKey: config.geminiApiKey,
            model: config.geminiModel,
            question,
            lang,
            smartContext: smart,
            fetchImpl,
          });
          sendJson(res, 200, {
            ...smart,
            mode: "ai",
            aiAnswer: ai.answerText,
            aiCitations: ai.citations,
            aiModel: ai.model,
            dailyAiRemaining: dailyAiCap.remaining(config.dailyAiCap),
          });
        } catch (err) {
          sendJson(res, 502, {
            error: "ai_upstream_error",
            message: err.message,
            fallback: smart,
          });
        }
        return;
      }

      sendJson(res, 404, { error: "api_not_found" });
      return;
    }

    // 10. Static assets
    if (method !== "GET" && method !== "HEAD") {
      sendJson(res, 405, { error: "method_not_allowed" });
      return;
    }
    serveStaticFile(res, config.publicDir, pathname);
  });

  return { server, config, engine, banStore };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { server, config } = createAppServer();
  server.listen(config.port, config.host, () => {
    console.log(
      `[server] Munger & Buffett Wisdom Web listening on http://${config.host}:${config.port}`
    );
    console.log(
      `[server] Mode=${config.nodeEnv} AI=${config.aiEnabled ? "enabled" : "smart-local"} ` +
        `Turnstile=${config.turnstileEnabled ? "enabled" : "off"} ` +
        `Admin=${config.adminSecret ? "enabled" : "disabled"}`
    );
  });
}
