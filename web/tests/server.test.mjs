import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../server/config.mjs";
import { createAppServer } from "../server/index.mjs";
import { extractInlineScriptHashes, isAllowedOrigin, verifyTurnstileToken } from "../server/security.mjs";

const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function makeTempBansPath() {
  return path.join(os.tmpdir(), `mb-bans-test-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
}

async function withServer(overrides = {}, fn) {
  const bansFile = makeTempBansPath();
  const { env: extraEnv, ...restOverrides } = overrides;
  const { server, config, engine } = createAppServer({
    skipDotEnv: true,
    bansFile,
    ...restOverrides,
    env: {
      PORT: "3456",
      HOST: "127.0.0.1",
      NODE_ENV: "development",
      ADMIN_SECRET: "test-admin-secret-xyz",
      ALLOWED_ORIGINS: "http://127.0.0.1:9999,http://localhost:9999",
      SEARCH_RATE_LIMIT_MAX: "50",
      GENERAL_BURST_LIMIT: "120",
      ...(extraEnv || {}),
    },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await fn({ baseUrl, port, config, engine });
  } finally {
    server.close();
    engine.close();
    if (fs.existsSync(bansFile)) fs.unlinkSync(bansFile);
  }
}

test("config validation fails closed on dangerous or zero values", () => {
  assert.throws(() =>
    loadConfig({ skipDotEnv: true, env: { AI_RATE_LIMIT_MAX: "0" } })
  );
  assert.throws(() =>
    loadConfig({ skipDotEnv: true, env: { DAILY_AI_CAP: "-5" } })
  );
  assert.throws(() =>
    loadConfig({ skipDotEnv: true, env: { NODE_ENV: "production", ALLOWED_ORIGINS: "" } })
  );
  assert.throws(() =>
    loadConfig({
      skipDotEnv: true,
      env: {
        NODE_ENV: "production",
        ALLOWED_ORIGINS: "https://example.com",
        GEMINI_API_KEY: "dummy-key",
      },
    })
  );
  assert.throws(() =>
    loadConfig({
      skipDotEnv: true,
      env: {
        NODE_ENV: "production",
        ALLOWED_ORIGINS: "https://example.com",
        GEMINI_API_KEY: "dummy-key",
        TURNSTILE_SITE_KEY: "site",
        TURNSTILE_SECRET: "sec",
        TURNSTILE_HOSTNAMES: "example.com,localhost",
      },
    })
  );
  assert.throws(() =>
    loadConfig({ skipDotEnv: true, env: { ALLOWED_ORIGINS: "null" } })
  );
});

test("isAllowedOrigin strictly rejects opaque null, prefix spoofing, and bad schemes", () => {
  const allowed = new Set(["https://wisdom.example.com"]);
  assert.equal(isAllowedOrigin("https://wisdom.example.com", allowed), true);
  assert.equal(isAllowedOrigin("https://wisdom.example.com:443", allowed), true);
  assert.equal(isAllowedOrigin("https://wisdom.example.com.evil.com", allowed), false);
  assert.equal(isAllowedOrigin("http://wisdom.example.com", allowed), false);
  assert.equal(isAllowedOrigin("null", allowed), false);
  assert.equal(isAllowedOrigin("", allowed), false);
});

test("canonical Turnstile verification enforces success, action, and hostname", async () => {
  const okFetch = async () =>
    new Response(
      JSON.stringify({ success: true, action: "ask_ai", hostname: "wisdom.example.com" }),
      { status: 200 }
    );
  const badActionFetch = async () =>
    new Response(
      JSON.stringify({ success: true, action: "other", hostname: "wisdom.example.com" }),
      { status: 200 }
    );
  const badHostFetch = async () =>
    new Response(
      JSON.stringify({ success: true, action: "ask_ai", hostname: "evil.example.com" }),
      { status: 200 }
    );
  const hosts = new Set(["wisdom.example.com"]);

  assert.equal(
    (await verifyTurnstileToken({ secret: "s", token: "tok", expectedAction: "ask_ai", expectedHostnames: hosts, fetchImpl: okFetch })).ok,
    true
  );
  assert.equal(
    (await verifyTurnstileToken({ secret: "s", token: "tok", expectedAction: "ask_ai", expectedHostnames: hosts, fetchImpl: badActionFetch })).ok,
    false
  );
  assert.equal(
    (await verifyTurnstileToken({ secret: "s", token: "tok", expectedAction: "ask_ai", expectedHostnames: hosts, fetchImpl: badHostFetch })).ok,
    false
  );
  assert.equal(
    (await verifyTurnstileToken({ secret: "s", token: "", expectedAction: "ask_ai", expectedHostnames: hosts, fetchImpl: okFetch })).ok,
    false
  );
});

test("HTTP security headers, CSP without unsafe-inline, robots.txt, and social preview", async () => {
  await withServer({}, async ({ baseUrl }) => {
    const home = await fetch(`${baseUrl}/`, { headers: { "User-Agent": BROWSER_UA } });
    assert.equal(home.status, 200);
    const csp = home.headers.get("content-security-policy") || "";
    const scriptSrc = csp.split(";").find((d) => d.trim().startsWith("script-src")) || "";
    assert.ok(scriptSrc.includes("'sha256-"), "script-src must pin inline script hash");
    assert.ok(!scriptSrc.includes("'unsafe-inline'"), "script-src must not allow unsafe-inline");
    assert.equal(home.headers.get("x-frame-options"), "DENY");
    assert.equal(home.headers.get("x-content-type-options"), "nosniff");

    const robots = await fetch(`${baseUrl}/robots.txt`, { headers: { "User-Agent": "GPTBot/1.0" } });
    assert.equal(robots.status, 200);
    const rtxt = await robots.text();
    assert.ok(rtxt.includes("GPTBot") && rtxt.includes("ClaudeBot"));

    // Social preview allowed on / only
    const fbHome = await fetch(`${baseUrl}/`, { headers: { "User-Agent": "facebookexternalhit/1.1" } });
    assert.equal(fbHome.status, 200);
    const fbApi = await fetch(`${baseUrl}/api/search?q=moat`, { headers: { "User-Agent": "facebookexternalhit/1.1" } });
    assert.equal(fbApi.status, 403);
  });
});

test("honeypot triggers IP ban and admin unban restores access", async () => {
  await withServer({}, async ({ baseUrl }) => {
    const hp = await fetch(`${baseUrl}/wp-login.php`, { headers: { "User-Agent": BROWSER_UA } });
    assert.equal(hp.status, 403);
    assert.ok(Number(hp.headers.get("retry-after")) >= 3600);

    // Subsequent normal request is banned
    const blocked = await fetch(`${baseUrl}/`, { headers: { "User-Agent": BROWSER_UA } });
    assert.equal(blocked.status, 403);

    // Unauthorized admin call fails 401
    const unauth = await fetch(`${baseUrl}/api/admin/bans`, { headers: { "User-Agent": BROWSER_UA } });
    assert.equal(unauth.status, 401);

    // Authorized admin lists bans
    const listResp = await fetch(`${baseUrl}/api/admin/bans`, {
      headers: {
        "User-Agent": BROWSER_UA,
        Authorization: "Bearer test-admin-secret-xyz",
      },
    });
    assert.equal(listResp.status, 200);
    const listData = await listResp.json();
    assert.equal(listData.bans.length, 1);

    // Unban
    const unbanResp = await fetch(`${baseUrl}/api/admin/unban`, {
      method: "POST",
      headers: {
        "User-Agent": BROWSER_UA,
        Authorization: "Bearer test-admin-secret-xyz",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ all: true }),
    });
    assert.equal(unbanResp.status, 200);

    const restored = await fetch(`${baseUrl}/`, { headers: { "User-Agent": BROWSER_UA } });
    assert.equal(restored.status, 200);
  });
});

test("FTS5 search sanitization, cross-site blocking, and Origin check on POST /api/ask", async () => {
  await withServer({}, async ({ baseUrl }) => {
    // Cross-site blocked
    const cs = await fetch(`${baseUrl}/api/search?q=moat`, {
      headers: { "User-Agent": BROWSER_UA, "Sec-Fetch-Site": "cross-site" },
    });
    assert.equal(cs.status, 403);

    // Valid search & nasty FTS5 injection string handled safely
    const s1 = await fetch(`${baseUrl}/api/search?q=lollapalooza`, { headers: { "User-Agent": BROWSER_UA } });
    assert.equal(s1.status, 200);
    const d1 = await s1.json();
    assert.ok(d1.total > 0);
    assert.ok(typeof d1.results[0].doc_title_vi === "string" && d1.results[0].doc_title_vi.trim().length > 0, "search result should include doc_title_vi");
    assert.ok(typeof d1.results[0].text_vi === "string" && d1.results[0].text_vi.trim().length > 0, "search result should include text_vi");

    const mp = await fetch(`${baseUrl}/api/model-passages/munger/inversion?limit=3`, { headers: { "User-Agent": BROWSER_UA } });
    assert.equal(mp.status, 200);
    const mpData = await mp.json();
    assert.ok(mpData.results.length > 0);
    assert.ok(typeof mpData.results[0].doc_title_vi === "string" && mpData.results[0].doc_title_vi.trim().length > 0, "model passage should include doc_title_vi");
    assert.ok(typeof mpData.results[0].text_vi === "string" && mpData.results[0].text_vi.trim().length > 0, "model passage should include text_vi");

    const s2 = await fetch(`${baseUrl}/api/search?q=${encodeURIComponent('"OR NOT ()* --')}`, {
      headers: { "User-Agent": BROWSER_UA },
    });
    assert.equal(s2.status, 200);

    // POST /api/ask rejects disallowed origin & non-JSON
    const badOrigin = await fetch(`${baseUrl}/api/ask`, {
      method: "POST",
      headers: {
        "User-Agent": BROWSER_UA,
        "Content-Type": "application/json",
        Origin: "https://attacker.example",
      },
      body: JSON.stringify({ question: "moat" }),
    });
    assert.equal(badOrigin.status, 403);

    const okAsk = await fetch(`${baseUrl}/api/ask`, {
      method: "POST",
      headers: {
        "User-Agent": BROWSER_UA,
        "Content-Type": "application/json",
        Origin: "http://127.0.0.1:9999",
      },
      body: JSON.stringify({ question: "Làm sao tránh sai lầm khi đầu tư?", mode: "smart", lang: "both" }),
    });
    assert.equal(okAsk.status, 200);
    const askData = await okAsk.json();
    assert.equal(askData.mode, "smart");
    assert.ok(Array.isArray(askData.archiveHits));
    assert.ok(askData.archiveHits.length > 0);
    assert.ok(typeof askData.archiveHits[0].doc_title_vi === "string" && askData.archiveHits[0].doc_title_vi.trim().length > 0, "ask citation should include doc_title_vi");
    assert.ok(typeof askData.archiveHits[0].text_vi === "string" && askData.archiveHits[0].text_vi.trim().length > 0, "ask citation should include text_vi");
  });
});

test("AI mode enforces rate limits, Turnstile fail-closed, and mock Gemini synthesis", async () => {
  const mockFetch = async (url, init) => {
    if (String(url).includes("turnstile/v0/siteverify")) {
      return new Response(
        JSON.stringify({ success: true, action: "ask_ai", hostname: "127.0.0.1" }),
        { status: 200 }
      );
    }
    if (String(url).includes("generativelanguage.googleapis.com")) {
      assert.equal(new Headers(init.headers).get("x-goog-api-key"), "mock-key");
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: "Câu trả lời mẫu có trích dẫn [1]." }] } }],
        }),
        { status: 200 }
      );
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  await withServer(
    {
      fetchImpl: mockFetch,
      env: {
        GEMINI_API_KEY: "mock-key",
        TURNSTILE_SITE_KEY: "site-key",
        TURNSTILE_SECRET: "sec-key",
        TURNSTILE_HOSTNAMES: "127.0.0.1",
        AI_RATE_LIMIT_MAX: "2",
        AI_RATE_LIMIT_WINDOW_SEC: "60",
        DAILY_AI_CAP: "5",
      },
    },
    async ({ baseUrl }) => {
      const r1 = await fetch(`${baseUrl}/api/ask`, {
        method: "POST",
        headers: {
          "User-Agent": BROWSER_UA,
          "Content-Type": "application/json",
          Origin: "http://127.0.0.1:9999",
        },
        body: JSON.stringify({ question: "inversion", mode: "ai", lang: "vi", turnstileToken: "valid" }),
      });
      assert.equal(r1.status, 200);
      const d1 = await r1.json();
      assert.equal(d1.mode, "ai");
      assert.ok(d1.aiAnswer.includes("[1]"));

      const r2 = await fetch(`${baseUrl}/api/ask`, {
        method: "POST",
        headers: {
          "User-Agent": BROWSER_UA,
          "Content-Type": "application/json",
          Origin: "http://127.0.0.1:9999",
        },
        body: JSON.stringify({ question: "moat", mode: "ai", lang: "vi", turnstileToken: "valid" }),
      });
      assert.equal(r2.status, 200);

      // 3rd call hits AI_RATE_LIMIT_MAX=2 -> 429
      const r3 = await fetch(`${baseUrl}/api/ask`, {
        method: "POST",
        headers: {
          "User-Agent": BROWSER_UA,
          "Content-Type": "application/json",
          Origin: "http://127.0.0.1:9999",
        },
        body: JSON.stringify({ question: "trust", mode: "ai", lang: "vi", turnstileToken: "valid" }),
      });
      assert.equal(r3.status, 429);
    }
  );
});

test("document reader returns valid blocks and blocks path traversal", async () => {
  await withServer({}, async ({ baseUrl }) => {
    const ok = await fetch(`${baseUrl}/api/doc/munger/1971-03-letter-to-anthony-beilenson-on-trading-stamps`, {
      headers: { "User-Agent": BROWSER_UA },
    });
    assert.equal(ok.status, 200);
    const data = await ok.json();
    assert.ok(Array.isArray(data.blocks) && data.blocks.length > 0);
    assert.ok(data.translation && ["none", "partial", "full"].includes(data.translation.status));
    assert.ok(data.blocks_vi === null || (Array.isArray(data.blocks_vi) && data.blocks_vi.length === data.blocks.length));

    const bad = await fetch(`${baseUrl}/api/doc/munger/..%2F..%2Fcatalog`, {
      headers: { "User-Agent": BROWSER_UA },
    });
    assert.ok(bad.status === 400 || bad.status === 403 || bad.status === 404);
  });
});

test("Cloudflare Worker CSP inline script SHA-256 hash matches public/index.html", () => {
  const htmlPath = path.resolve(import.meta.dirname, "../public/index.html");
  const workerPath = path.resolve(import.meta.dirname, "../worker/index.mjs");
  const hashes = extractInlineScriptHashes(htmlPath);
  assert.equal(hashes.length, 1, "Expected exactly 1 inline FOUC-prevention script");
  const workerSrc = fs.readFileSync(workerPath, "utf8");
  assert.ok(
    workerSrc.includes(hashes[0]),
    `Worker CSP must pin exact inline script hash ${hashes[0]}`
  );
  assert.ok(
    !workerSrc.includes("'unsafe-inline'"),
    "Worker CSP must not contain unsafe-inline"
  );
});

test("single bot-UA request is blocked 403 without locking out a human browser on the same IP", async () => {
  await withServer({}, async ({ baseUrl }) => {
    const bot = await fetch(`${baseUrl}/`, { headers: { "User-Agent": "curl/8.4.0" } });
    assert.equal(bot.status, 403);

    const human = await fetch(`${baseUrl}/`, { headers: { "User-Agent": BROWSER_UA } });
    assert.equal(human.status, 200);

    const icon = await fetch(`${baseUrl}/assets/icons/nav-home.webp`, { headers: { "User-Agent": BROWSER_UA } });
    assert.equal(icon.status, 200);
    assert.ok((icon.headers.get("content-type") || "").includes("image/webp"));
  });
});
