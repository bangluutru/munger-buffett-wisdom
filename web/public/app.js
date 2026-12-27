// Munger & Buffett — Almanack & Letters Bilingual WebApp
// Zero-dependency ESM client adhering to strict CSP (zero inline style / unsafe-inline)
// and Modern Web Guidance:
// - dark-mode-toggle (2-state toggle syncing <meta name="color-scheme">)
// - dialog (native <dialog> + closedby="any" Safari fallback)
// - tabs (accessible role="tablist" + hidden="until-found" + beforematch)
// - ime-safe-enter-submit (isComposing || keyCode === 229)
// - responsive-design & css-layout (master-detail desktop, full-page/dialog mobile)

const appEl = document.getElementById("app");
const liveStatus = document.getElementById("live-status");
const readerDialog = document.getElementById("reader-dialog");
const readerMeta = document.getElementById("reader-dialog-meta");
const readerTitle = document.getElementById("reader-dialog-title");
const readerSubtitle = document.getElementById("reader-dialog-subtitle");
const readerToolbar = document.getElementById("reader-dialog-toolbar");
const readerBody = document.getElementById("reader-dialog-body");
const readerFoot = document.getElementById("reader-dialog-foot");
const sidebarContext = document.getElementById("sidebar-context");
const sidebarFooterCard = document.getElementById("sidebar-footer-card");
const topbarSearchForm = document.getElementById("topbar-search-form");
const topbarSearchInput = document.getElementById("topbar-search-input");

const ROMAN = ["I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X"];
const DESKTOP_MQ = window.matchMedia("(min-width: 64rem)");

const state = {
  lang: readStorage("mb-lang") || "both", // "vi" | "both" | "en"
  showReaderVi: readStorage("mb-reader-show-vi") !== "false",
  knowledge: null,
  config: { aiEnabled: false, turnstileEnabled: false, turnstileSiteKey: "", dailyAiRemaining: 0 },
  ideaByKey: new Map(),
  personByKey: new Map(),
  pillarById: new Map(),
  quotesByIdeaKey: new Map(),
  playbookChecks: readJsonStorage("mb-playbooks") || {},
  recentChats: readJsonStorage("mb-recent-chats") || [],
  lastRead: readJsonStorage("mb-last-read") || null,
  askMode: "smart", // "smart" | "search" | "ai"
  turnstileWidgetId: null,
  turnstileToken: "",
  turnstileScriptPromise: null,
  featuredQuoteIdx: 0,
  currentView: "home",
  activePillarId: "",
  activeModelKey: "",
  activePlaybookId: "",
  libraryArchive: "all",
  librarySection: "",
  libraryQuery: "",
  activeDocKey: "",
};

const VALID_LANGS = new Set(["vi", "both", "en"]);
if (!VALID_LANGS.has(state.lang)) state.lang = "both";
if (!Array.isArray(state.recentChats)) state.recentChats = [];

function readStorage(k) {
  try { return localStorage.getItem(k); } catch { return null; }
}
function writeStorage(k, v) {
  try {
    if (v === null) localStorage.removeItem(k);
    else localStorage.setItem(k, v);
  } catch { /* ignore */ }
}
function readJsonStorage(k) {
  try {
    const raw = localStorage.getItem(k);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

function saveRecentChat(q) {
  const clean = String(q || "").trim();
  if (!clean) return;
  state.recentChats = [clean, ...state.recentChats.filter((x) => x !== clean)].slice(0, 6);
  writeStorage("mb-recent-chats", JSON.stringify(state.recentChats));
}

function saveLastRead(doc) {
  if (!doc || !doc.archive || !doc.id) return;
  state.lastRead = {
    archive: doc.archive,
    id: doc.id,
    title: doc.title || doc.id,
    date: doc.date || doc.year || "",
    words: doc.words || 0,
  };
  writeStorage("mb-last-read", JSON.stringify(state.lastRead));
  renderSidebarFooterCard();
}

function announce(msg) {
  if (!liveStatus) return;
  liveStatus.textContent = "";
  requestAnimationFrame(() => { liveStatus.textContent = msg; });
}

function stripVi(str) {
  return String(str || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toLowerCase();
}

function nf(n) {
  return Number(n || 0).toLocaleString("vi-VN");
}

function safeUrl(raw) {
  if (!raw) return "";
  try {
    const u = new URL(raw, location.origin);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : "";
  } catch {
    return "";
  }
}

// Safe DOM builder (zero innerHTML, zero inline style)
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false || k === "style") continue;
    if (k === "class") el.className = v;
    else if (k === "dataset" && typeof v === "object") {
      for (const [dk, dv] of Object.entries(v)) el.dataset[dk] = String(dv);
    } else if (k.startsWith("on") && typeof v === "function") {
      el.addEventListener(k.slice(2).toLowerCase(), v);
    } else if (v === true) {
      el.setAttribute(k, "");
    } else {
      el.setAttribute(k, String(v));
    }
  }
  const append = (child) => {
    if (child === null || child === undefined || child === false) return;
    if (Array.isArray(child)) child.forEach(append);
    else if (child instanceof Node) el.appendChild(child);
    else el.appendChild(document.createTextNode(String(child)));
  };
  children.forEach(append);
  return el;
}

// Bespoke Engraving Mask Icon helpers (zero inline SVG paths, zero emoticons, zero inline style)
const PILLAR_ICON_MAP = {
  "thinking-decisions": "pillar-thinking",
  "psychology-biases": "pillar-psychology",
  "value-investing": "pillar-investing",
  "business-moats": "pillar-moats",
  "leadership-character": "pillar-leadership",
  "life-happiness": "pillar-life",
  "macro-society": "pillar-macro",
};

const PLAYBOOK_ICON_MAP = {
  "avoid-big-mistakes": "pb-mistakes",
  "personal-finance-investing": "pb-finance",
  "evaluate-business-career": "pb-career",
  "spot-psychology-traps": "pb-traps",
  "lifelong-learning-reading": "pb-learning",
  "calm-wealth-and-life": "pb-inner",
};

const ICON_ALIASES = {
  book: "nav-home",
  chat: "nav-ask",
  refresh: "ui-refresh",
  expand: "ui-expand",
  alert: "emblem-trap",
  sparkles: "emblem-spark",
  search: "ui-search",
  arrowRight: "arrow-right",
  arrowLeft: "arrow-left",
  external: "external",
};

function engravedIcon(name, sizeClass = "engraved-icon-sm") {
  const resolved = ICON_ALIASES[name] || name;
  return h("span", {
    class: `engraved-icon ${sizeClass}`,
    dataset: { icon: resolved },
    "aria-hidden": "true",
  });
}

function emblemPlate(name, variantClass = "") {
  const resolved = ICON_ALIASES[name] || name;
  return h(
    "span",
    { class: `emblem-plate${variantClass ? ` ${variantClass}` : ""}`, "aria-hidden": "true" },
    engravedIcon(resolved, "engraved-icon-plate")
  );
}

function pillarIconName(pillar) {
  if (!pillar) return "pillar-thinking";
  return PILLAR_ICON_MAP[pillar.id] || (typeof pillar.icon === "string" && pillar.icon.startsWith("pillar-") ? pillar.icon : "pillar-thinking");
}

function playbookIconName(pb) {
  if (!pb) return "pb-mistakes";
  return PLAYBOOK_ICON_MAP[pb.id] || (typeof pb.icon === "string" && pb.icon.startsWith("pb-") ? pb.icon : "pb-mistakes");
}

function svgIcon(name, size = 16) {
  const cls = size <= 14 ? "engraved-icon-xs" : size >= 20 ? "engraved-icon-nav" : "engraved-icon-sm";
  return engravedIcon(name, cls);
}

// Safe Markdown renderer for AI answers
function renderSafeMarkdownInto(container, markdown) {
  container.replaceChildren();
  const blocks = String(markdown || "").replace(/\r\n/g, "\n").split(/\n{2,}/);
  for (const rawBlock of blocks) {
    const block = rawBlock.trim();
    if (!block) continue;
    if (/^###\s+/.test(block)) {
      container.appendChild(h("h4", {}, ...parseInline(block.replace(/^###\s+/, ""))));
    } else if (/^#{1,2}\s+/.test(block)) {
      container.appendChild(h("h3", {}, ...parseInline(block.replace(/^#{1,2}\s+/, ""))));
    } else if (block.split("\n").every((l) => /^\s*[-*•]\s+/.test(l))) {
      const ul = h("ul");
      for (const line of block.split("\n")) {
        ul.appendChild(h("li", {}, ...parseInline(line.replace(/^\s*[-*•]\s+/, ""))));
      }
      container.appendChild(ul);
    } else if (block.split("\n").every((l) => /^\s*\d+[.)]\s+/.test(l))) {
      const ol = h("ol");
      for (const line of block.split("\n")) {
        ol.appendChild(h("li", {}, ...parseInline(line.replace(/^\s*\d+[.)]\s+/, ""))));
      }
      container.appendChild(ol);
    } else if (block.startsWith(">")) {
      const text = block.split("\n").map((l) => l.replace(/^>\s?/, "")).join(" ");
      container.appendChild(h("blockquote", { class: "reader-bq" }, ...parseInline(text)));
    } else {
      container.appendChild(h("p", {}, ...parseInline(block.replace(/\n/g, " "))));
    }
  }
}

function parseInline(text) {
  const nodes = [];
  const re = /(\*\*[^*]+\*\*|\*[^*\n]+\*|\[[^\]]+\]\((https?:\/\/[^\s)]+)\))/g;
  let last = 0;
  let m;
  while ((m = re.exec(text))) {
    if (m.index > last) nodes.push(text.slice(last, m.index));
    const tok = m[0];
    if (tok.startsWith("**") && tok.endsWith("**")) {
      nodes.push(h("strong", {}, tok.slice(2, -2)));
    } else if (tok.startsWith("*") && tok.endsWith("*")) {
      nodes.push(h("em", {}, tok.slice(1, -1)));
    } else if (tok.startsWith("[")) {
      const lm = tok.match(/^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/);
      if (lm) {
        const href = safeUrl(lm[2]);
        nodes.push(href ? h("a", { href, target: "_blank", rel: "noopener noreferrer", class: "accent-link" }, lm[1]) : lm[1]);
      } else {
        nodes.push(tok);
      }
    }
    last = m.index + tok.length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

function t(vi, en) {
  if (state.lang === "en") return en || vi;
  return vi || en;
}

function renderBilingualText(viText, enText, { viTag = "p", enTag = "p", viClass = "", enClass = "lang-en-part" } = {}) {
  if (state.lang === "vi") {
    return h(viTag, { class: viClass, lang: "vi" }, viText || enText || "");
  }
  if (state.lang === "en") {
    return h(enTag, { class: `${viClass} ${enClass}`.trim(), lang: "en" }, enText || viText || "");
  }
  return h(
    "div",
    { class: "bilingual-grid has-both" },
    h("div", {}, h("span", { class: "col-label" }, "TIẾNG VIỆT"), h(viTag, { class: viClass, lang: "vi" }, viText || "")),
    h("div", { class: "col-en" }, h("span", { class: "col-label" }, "ENGLISH ORIGINAL"), h(enTag, { class: enClass, lang: "en" }, enText || ""))
  );
}

// ---------- Dark mode 2-state toggle (Modern Web Guidance) ----------
const metaScheme = document.querySelector('meta[name="color-scheme"]');
const themeToggle = document.getElementById("theme-toggle");

function getSystemScheme() {
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}
function getRenderedScheme() {
  const c = metaScheme.content;
  if (c === "dark" || c === "light") return c;
  return getSystemScheme();
}
function applyStoredScheme(val) {
  metaScheme.content = val === "dark" || val === "light" ? val : "light dark";
}
themeToggle?.addEventListener("click", () => {
  const target = getRenderedScheme() === "dark" ? "light" : "dark";
  const sys = getSystemScheme();
  if (target === sys) {
    writeStorage("color-scheme", null);
    metaScheme.content = "light dark";
  } else {
    writeStorage("color-scheme", target);
    metaScheme.content = target;
  }
});
window.addEventListener("storage", (e) => {
  if (e.key === "color-scheme") applyStoredScheme(e.newValue);
});

// ---------- Language switch ----------
function syncLangButtons() {
  document.documentElement.lang = state.lang === "en" ? "en" : "vi";
  document.querySelectorAll(".lang-btn").forEach((btn) => {
    btn.setAttribute("aria-pressed", String(btn.dataset.lang === state.lang));
  });
  const map = state.lang === "en"
    ? {
        navHeading: "Library",
        navHome: "Reading Home",
        navAsk: "Omaha Chat & Q&A",
        navPillars: "7 Pillars & 153 Models",
        navPlaybooks: "6 Life Playbooks",
        navGlossary: "Glossary & People",
        navLibrary: "1,090 Documents",
        brandSub: "Almanack & Letters",
      }
    : {
        navHeading: "Kho tri thức",
        navHome: "Trang chủ đọc sách",
        navAsk: "Trò chuyện & Hỏi đáp",
        navPillars: "7 Trụ cột & 153 Mô hình",
        navPlaybooks: "6 Hành trình áp dụng",
        navGlossary: "Từ điển & Nhân vật",
        navLibrary: "Thư viện 1.090 văn bản",
        brandSub: "Almanack & Letters",
      };
  for (const [key, val] of Object.entries(map)) {
    const el = document.querySelector(`[data-i18n="${key}"]`);
    if (el) el.textContent = val;
  }
}

document.querySelectorAll(".lang-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const next = btn.dataset.lang;
    if (!VALID_LANGS.has(next) || next === state.lang) return;
    state.lang = next;
    writeStorage("mb-lang", next);
    syncLangButtons();
    renderRoute();
    announce(next === "vi" ? "Đã chuyển sang tiếng Việt" : next === "en" ? "Switched to English" : "Đã bật chế độ song ngữ Anh–Việt");
  });
});

// ---------- Shell Sync (Sidebar, Topbar Search, Mobile Nav) ----------
function renderSidebarFooterCard() {
  if (!sidebarFooterCard || !state.knowledge) return;
  if (state.lastRead) {
    const lr = state.lastRead;
    sidebarFooterCard.replaceChildren(
      h("span", { class: "sidebar-card-kicker" }, t("Đang đọc dở", "Continue reading")),
      h("span", { class: "sidebar-card-title" }, lr.title),
      h("span", { class: "sidebar-card-meta" }, `${lr.archive === "munger" ? "Munger" : "Buffett"}${lr.date ? ` · ${lr.date}` : ""}`),
      h("button", {
        type: "button",
        class: "btn btn-secondary btn-sm mt-sm",
        onClick: () => openDocumentReader(lr.archive, lr.id),
      }, svgIcon("book", 14), t("Đọc tiếp", "Resume"))
    );
  } else {
    sidebarFooterCard.replaceChildren(
      h("span", { class: "sidebar-card-kicker" }, t("Kho lưu trữ 1951–2026", "Archive 1951–2026")),
      h("span", { class: "sidebar-card-title" }, t("1.090 văn bản nguyên bản", "1,090 original documents")),
      h("span", { class: "sidebar-card-meta" }, `7,39M ${t("từ", "words")} · 153 ${t("mô hình", "models")}`),
      h("a", { href: "#/library", class: "btn btn-secondary btn-sm mt-sm" }, svgIcon("book", 14), t("Mở thư viện", "Open library"))
    );
  }
}

function updateShell(navSection) {
  document.querySelectorAll(".sidebar-nav a, .mobile-bottom-nav a").forEach((a) => {
    if (a.dataset.nav === navSection) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  });

  if (topbarSearchInput) {
    if (navSection === "library") {
      topbarSearchInput.placeholder = t("Tìm tiêu đề thư, năm, bài phát biểu...", "Search letters, years, speeches...");
    } else if (navSection === "pillars") {
      topbarSearchInput.placeholder = t("Tìm mô hình (VD: inversion, moat)...", "Search models (e.g. inversion, moat)...");
    } else {
      topbarSearchInput.placeholder = t("Hỏi nhanh Munger & Buffett hoặc tìm mô hình...", "Ask Munger & Buffett or search...");
    }
  }

  if (!sidebarContext || !state.knowledge) return;
  const k = state.knowledge;
  if (navSection === "ask" && state.recentChats.length) {
    sidebarContext.replaceChildren(
      h("span", { class: "sidebar-section-label" }, t("Câu hỏi gần đây", "Recent conversations")),
      ...state.recentChats.slice(0, 5).map((q) =>
        h("a", { href: `#/ask/${encodeURIComponent(q)}`, class: "sidebar-ctx-link" },
          h("span", { class: "sidebar-ctx-text" }, q)
        )
      )
    );
  } else {
    sidebarContext.replaceChildren(
      h("span", { class: "sidebar-section-label" }, t("7 Trụ cột tri thức", "7 Wisdom pillars")),
      ...k.pillars.map((p) =>
        h("a", {
          href: `#/pillars/${p.id}`,
          class: `sidebar-ctx-link${state.activePillarId === p.id && navSection === "pillars" ? " is-active" : ""}`,
        },
        h("span", { class: "sidebar-ctx-label" },
          engravedIcon(pillarIconName(p), "engraved-icon-sm"),
          h("span", { class: "sidebar-ctx-text" }, t(p.name_vi, p.name_en))
        ),
        h("span", { class: "sidebar-ctx-count" }, String(p.idea_count))
        )
      )
    );
  }

  renderSidebarFooterCard();
}

topbarSearchForm?.addEventListener("submit", (e) => {
  e.preventDefault();
  const q = topbarSearchInput?.value.trim() || "";
  if (!q) return;
  if (state.currentView === "library") {
    state.libraryQuery = q;
    renderLibrary();
  } else {
    location.hash = `#/ask/${encodeURIComponent(q)}`;
  }
});
if (topbarSearchInput && topbarSearchForm) {
  attachImeSafeEnter(topbarSearchInput, topbarSearchForm);
}

// ---------- Native <dialog> Reader ----------
if (readerDialog) {
  readerDialog.addEventListener("close", () => { readerDialog.returnValue = ""; });
  if (!("closedBy" in HTMLDialogElement.prototype)) {
    const isOutside = (e, dlg) => {
      const r = dlg.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    let pressedOut = false;
    readerDialog.addEventListener("pointerdown", (e) => { pressedOut = isOutside(e, readerDialog); });
    readerDialog.addEventListener("pointerup", (e) => {
      if (pressedOut && isOutside(e, readerDialog)) readerDialog.close();
    });
  }
}

function formatTitleWithYear(title, year) {
  const cleanTitle = String(title || "").trim();
  const y = year ? String(year).trim() : "";
  if (!y) return cleanTitle;
  if (/\(\s*(?:19|20)\d{2}\s*\)/.test(cleanTitle) || cleanTitle.includes(y)) {
    return cleanTitle;
  }
  return `${cleanTitle} (${y})`;
}

function translationBadge(tr) {
  if (!tr || !tr.totalBlocks) return null;
  if (tr.status === "full") {
    return h("span", { class: "badge badge-translated" }, t("Song ngữ 100%", "Bilingual 100%"));
  }
  if (tr.status === "partial") {
    return h("span", { class: "badge badge-gold mono" }, t(`Song ngữ ${tr.translatedBlocks}/${tr.totalBlocks} đoạn`, `Partial ${tr.translatedBlocks}/${tr.totalBlocks}`));
  }
  return h("span", { class: "badge badge-neutral" }, t("Nguyên bản EN", "English original"));
}

function renderSingleBlockCell(type, spIdx, prevSp, text, speakers, clsExtra = "") {
  const raw = String(text || "");
  if (String(type).startsWith("h")) {
    const lvl = Math.min(3, Math.max(2, Number(String(type).slice(1)) || 2));
    return h(`h${lvl}`, { class: clsExtra }, ...parseInline(raw));
  }
  if (type === "t") {
    const wrap = h("div", { class: `table-scroll ${clsExtra}`.trim() });
    const rows = raw.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("|"))
      .map((l) => l.replace(/^\||\|$/g, "").split("|").map((c) => c.trim()));
    if (rows.length >= 2) {
      const isSep = rows[1].every((c) => /^:?-{2,}:?$/.test(c));
      const bodyRows = isSep ? rows.slice(2) : rows.slice(1);
      const table = h("table", {},
        h("thead", {}, h("tr", {}, ...rows[0].map((c) => h("th", { scope: "col" }, c)))),
        h("tbody", {}, ...bodyRows.map((r) => h("tr", {}, ...r.map((c) => h("td", {}, c)))))
      );
      wrap.appendChild(table);
    } else {
      wrap.appendChild(h("p", { class: "reader-para" }, raw));
    }
    return wrap;
  }
  if (type === "n") {
    return h("p", { class: `reader-para reader-note ${clsExtra}`.trim() }, ...parseInline(raw));
  }
  const pEl = h("p", { class: `reader-para${type === "q" ? " reader-bq" : ""} ${clsExtra}`.trim() });
  if (typeof spIdx === "number" && spIdx >= 0 && spIdx !== prevSp) {
    pEl.appendChild(h("span", { class: "reader-speaker" }, speakers[spIdx] || `Speaker ${spIdx}`));
  }
  if (type === "l") {
    const lines = raw.split("\n").filter((l) => l.trim());
    const isOl = /^\s*\d+[.)]\s/.test(lines[0] || "");
    const list = h(isOl ? "ol" : "ul");
    lines.forEach((ln) => list.appendChild(h("li", {}, ...parseInline(ln.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "")))));
    pEl.appendChild(list);
  } else {
    parseInline(raw).forEach((n) => pEl.appendChild(typeof n === "string" ? document.createTextNode(n) : n));
  }
  return pEl;
}

function renderDocumentBlocks(container, speakers, blocks, hasDialog, focusBlock = null, blocksVi = null) {
  container.replaceChildren();
  const hasVi = Array.isArray(blocksVi) && blocksVi.some((v) => typeof v === "string" && v.trim());
  container.classList.toggle("is-parallel", hasVi);
  container.classList.toggle("hide-translation", hasVi && !state.showReaderVi);

  if (hasVi) {
    container.appendChild(
      h("div", { class: "reader-columns-head", "aria-hidden": "true" },
        h("span", {}, t("Bản dịch Tiếng Việt", "Vietnamese Translation")),
        h("span", {}, t("Bản gốc Tiếng Anh · English Original", "English Original"))
      )
    );
  } else {
    container.appendChild(
      h("p", { class: "reader-status-banner" },
        t(
          "Bản dịch tiếng Việt cho tài liệu này đang nằm trong hàng đợi dịch toàn kho — hiện hiển thị nguyên bản tiếng Anh.",
          "Vietnamese translation for this document is queued — displaying original English."
        )
      )
    );
  }

  let prevSp = -2;
  blocks.forEach((b, idx) => {
    if (!Array.isArray(b) || b.length < 4) return;
    const [type, spIdx, text, isPrincipal] = b;
    const isFocus = focusBlock !== null && idx === Number(focusBlock);
    const isHeading = String(type).startsWith("h");
    const isOther = hasDialog && !isPrincipal && !isHeading && type !== "n";

    if (!hasVi) {
      const cell = renderSingleBlockCell(
        type,
        spIdx,
        prevSp,
        text,
        speakers,
        `${isOther ? "is-other" : ""}${isFocus ? " is-focus" : ""}`.trim()
      );
      cell.id = `rd-b${idx}`;
      container.appendChild(cell);
      prevSp = isHeading ? -2 : (typeof spIdx === "number" ? spIdx : -1);
      return;
    }

    const viRaw = blocksVi[idx];
    const hasRowVi = typeof viRaw === "string" && viRaw.trim().length > 0;
    const viCell = h("div", { class: "reader-col-vi", lang: "vi" },
      h("span", { class: "reader-col-tag" }, "Tiếng Việt"),
      hasRowVi
        ? renderSingleBlockCell(type, spIdx, prevSp, viRaw, speakers)
        : h("p", { class: "reader-vi-pending" }, t("Đoạn này chưa được dịch — đối chiếu bản gốc bên cạnh.", "Not translated yet — see original English."))
    );
    const enCell = h("div", { class: "reader-col-en", lang: "en" },
      h("span", { class: "reader-col-tag" }, "English Original"),
      renderSingleBlockCell(type, spIdx, prevSp, text, speakers)
    );

    const rowCls = `reader-row${isHeading ? " is-heading" : ""}${isOther ? " is-other" : ""}${isFocus ? " is-focus" : ""}`;
    container.appendChild(h("div", { id: `rd-b${idx}`, class: rowCls }, viCell, enCell));
    prevSp = isHeading ? -2 : (typeof spIdx === "number" ? spIdx : -1);
  });
  return hasVi;
}

function makeToggleViButton(bodyEl, dialogEl = null) {
  const syncLabel = (btn) => {
    const showing = state.showReaderVi;
    btn.className = showing ? "btn btn-secondary btn-sm" : "btn btn-primary btn-sm";
    btn.setAttribute("aria-pressed", String(showing));
    btn.textContent = showing
      ? t("Ẩn bản dịch", "Hide Vietnamese")
      : t("Hiện bản dịch", "Show Vietnamese");
  };
  const btn = h("button", {
    type: "button",
    class: state.showReaderVi ? "btn btn-secondary btn-sm" : "btn btn-primary btn-sm",
    onClick: () => {
      state.showReaderVi = !state.showReaderVi;
      writeStorage("mb-reader-show-vi", state.showReaderVi ? "true" : "false");
      bodyEl.classList.toggle("hide-translation", !state.showReaderVi);
      if (dialogEl) dialogEl.classList.toggle("is-bilingual", state.showReaderVi);
      syncLabel(btn);
      announce(state.showReaderVi ? "Đã hiện bản dịch tiếng Việt song song" : "Đã ẩn bản dịch, chỉ hiện tiếng Anh gốc");
    },
  });
  syncLabel(btn);
  return btn;
}

async function openDocumentReader(archive, docId, focusBlock = null) {
  readerMeta.textContent = archive === "munger" ? "Charlie Munger Archive" : "Warren Buffett Archive";
  readerTitle.textContent = t("Đang tải văn bản…", "Loading document…");
  if (readerSubtitle) {
    readerSubtitle.textContent = "";
    readerSubtitle.hidden = true;
  }
  readerToolbar.replaceChildren();
  readerDialog.classList.remove("is-bilingual");
  readerBody.classList.remove("is-parallel", "hide-translation", "only-principal");
  readerBody.replaceChildren(h("p", { class: "muted" }, t("Vui lòng chờ giây lát…", "Please wait…")));
  readerFoot.replaceChildren();
  if (!readerDialog.open) readerDialog.showModal();

  try {
    const resp = await fetch(`/api/doc/${encodeURIComponent(archive)}/${encodeURIComponent(docId)}`);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    const { meta, speakers, blocks, blocks_vi: blocksVi, translation } = data;
    const displayTitle = meta.title_vi && state.lang !== "en" ? meta.title_vi : (meta.title || docId);
    saveLastRead({ archive, id: docId, title: meta.title_vi || meta.title || docId, date: meta.date || meta.year || "", words: meta.words || 0 });

    readerMeta.textContent = `${archive === "munger" ? "Charlie Munger" : "Warren Buffett"} · ${meta.date || meta.year || ""} · ${nf(meta.words)} ${t("từ", "words")}`;
    readerTitle.textContent = displayTitle;
    if (readerSubtitle) {
      if (meta.title_vi && state.lang === "both" && meta.title && meta.title !== meta.title_vi) {
        readerSubtitle.textContent = meta.title;
        readerSubtitle.hidden = false;
      } else {
        readerSubtitle.textContent = "";
        readerSubtitle.hidden = true;
      }
    }

    const hasDialog = blocks.some((b) => Array.isArray(b) && b[1] >= 0);
    const hasOther = hasDialog && blocks.some((b) => Array.isArray(b) && !b[3] && b[0] === "p");
    const hasVi = renderDocumentBlocks(readerBody, speakers, blocks, hasDialog, focusBlock, blocksVi);
    readerDialog.classList.toggle("is-bilingual", hasVi && state.showReaderVi);

    if (hasVi) {
      readerToolbar.appendChild(makeToggleViButton(readerBody, readerDialog));
    }
    const trBadge = translationBadge(translation);
    if (trBadge) readerToolbar.appendChild(trBadge);

    if (hasOther) {
      const toggleBtn = h("button", {
        type: "button",
        class: "btn btn-secondary btn-sm",
        "aria-pressed": "false",
        onClick: (e) => {
          const on = readerBody.classList.toggle("only-principal");
          e.currentTarget.setAttribute("aria-pressed", String(on));
          e.currentTarget.textContent = on
            ? t("Hiện tất cả người nói", "Show all speakers")
            : (archive === "munger" ? t("Chỉ hiện lời Munger", "Munger only") : t("Chỉ hiện lời Buffett", "Buffett only"));
        },
      }, archive === "munger" ? t("Chỉ hiện lời Munger", "Munger only") : t("Chỉ hiện lời Buffett", "Buffett only"));
      readerToolbar.appendChild(toggleBtn);
    }
    if (meta.section_name || meta.section) {
      readerToolbar.appendChild(h("span", { class: "badge badge-neutral dialog-meta-pill" }, meta.section_name || meta.section));
    }
    if (meta.text_type) {
      readerToolbar.appendChild(h("span", { class: "badge badge-gold dialog-meta-pill" }, meta.text_type));
    }

    const footParts = [];
    if (meta.source) footParts.push(h("span", {}, `${t("Nguồn", "Source")}: ${meta.source}`));
    const srcHref = safeUrl(meta.source_url);
    if (srcHref) {
      footParts.push(h("a", { href: srcHref, target: "_blank", rel: "noopener noreferrer", class: "accent-link inline-icon-link" }, t("Mở liên kết nguồn gốc", "Open original source"), engravedIcon("external", "engraved-icon-xs")));
    }
    readerFoot.replaceChildren(...footParts);

    if (focusBlock !== null) {
      requestAnimationFrame(() => document.getElementById(`rd-b${focusBlock}`)?.scrollIntoView({ block: "start" }));
    } else {
      readerBody.scrollTop = 0;
    }
  } catch {
    readerTitle.textContent = t("Không thể mở văn bản", "Could not load document");
    readerBody.replaceChildren(h("p", { class: "muted" }, t("Đã xảy ra lỗi khi tải nội dung gốc.", "An error occurred loading the original text.")));
  }
}

// ---------- Accessible Tabs ----------
function wireTabs(tablistEl, onSelect) {
  const tabs = [...tablistEl.querySelectorAll('[role="tab"]')];
  const panels = tabs.map((tab) => document.getElementById(tab.dataset.panel));

  const activate = (idx, focusTab = false) => {
    tabs.forEach((tab, i) => {
      const selected = i === idx;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
      const panel = panels[i];
      if (panel) {
        if (selected) {
          panel.removeAttribute("hidden");
          panel.tabIndex = 0;
        } else {
          panel.setAttribute("hidden", "until-found");
          panel.removeAttribute("tabindex");
        }
      }
    });
    if (focusTab) tabs[idx]?.focus();
    tabs[idx]?.scrollIntoView({ block: "nearest", inline: "nearest" });
    onSelect?.(tabs[idx].dataset.tab, idx);
  };

  tabs.forEach((tab, i) => {
    tab.addEventListener("click", () => activate(i, false));
    tab.addEventListener("keydown", (e) => {
      let next = null;
      if (e.key === "ArrowRight") next = (i + 1) % tabs.length;
      else if (e.key === "ArrowLeft") next = (i - 1 + tabs.length) % tabs.length;
      else if (e.key === "Home") next = 0;
      else if (e.key === "End") next = tabs.length - 1;
      if (next !== null) {
        e.preventDefault();
        activate(next, true);
      }
    });
  });

  panels.forEach((panel, i) => {
    panel?.addEventListener("beforematch", () => activate(i, false));
  });
}

// ---------- IME-safe Enter ----------
function attachImeSafeEnter(el, form) {
  el.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey) {
      if (el.tagName === "TEXTAREA") event.preventDefault();
      if (event.isComposing || event.keyCode === 229) return;
      if (el.tagName === "TEXTAREA") form.requestSubmit();
    }
  });
}

// ---------- Reusable Components ----------
function speakerBadge(archive) {
  return h(
    "span",
    { class: `badge ${archive === "munger" ? "badge-munger" : "badge-buffett"}` },
    archive === "munger" ? "Charlie Munger" : "Warren Buffett"
  );
}

function modelCard(it) {
  const pillar = state.pillarById.get(it.pillar);
  return h(
    "a",
    { href: `#/model/${it.archive}/${it.slug}`, class: "card model-card" },
    h("div", { class: "badges" },
      speakerBadge(it.archive),
      it.is_model ? h("span", { class: "badge badge-gold" }, t("Mô hình tư duy", "Mental Model")) : h("span", { class: "badge badge-neutral" }, t("Chủ đề", "Theme")),
      pillar ? h("span", { class: "badge badge-neutral inline-icon-link" }, engravedIcon(pillarIconName(pillar), "engraved-icon-xs"), t(pillar.name_vi, pillar.name_en)) : null
    ),
    h("h3", { class: "card-title" }, t(it.name_vi, it.name_en)),
    state.lang === "both" ? h("p", { class: "card-subtitle", lang: "en" }, it.name_en) : null,
    h("p", { class: "card-desc" }, t(it.simple_explainer_vi || it.desc_vi, it.simple_explainer_en || it.desc_en)),
    h("div", { class: "card-foot" },
      h("span", { class: "tabular" }, `${nf(it.passage_count)} ${t("đoạn trích", "passages")}`),
      h("span", { class: "accent-cta inline-icon-link" }, t("Đọc mô hình", "Learn"), engravedIcon("arrow-right", "engraved-icon-xs"))
    )
  );
}

function quoteCard(q) {
  const isM = q.archive === "munger";
  const avatar = isM ? "./assets/munger-engraving-face.webp" : "./assets/buffett-engraving-face.webp";
  const who = isM ? "Charlie Munger" : "Warren Buffett";
  const titleShow = state.lang === "en" ? q.doc_title_en : (q.doc_title_vi || q.doc_title_en);

  const body = [];
  if (state.lang === "vi") {
    body.push(h("p", { class: "quote-text-vi", lang: "vi" }, `“${q.text_vi}”`));
  } else if (state.lang === "en") {
    body.push(h("p", { class: "quote-text-vi", lang: "en" }, `“${q.text_en}”`));
  } else {
    body.push(h("p", { class: "quote-text-vi", lang: "vi" }, `“${q.text_vi}”`));
    body.push(h("p", { class: "quote-text-en", lang: "en" }, `“${q.text_en}”`));
  }

  const takeaway = t(q.takeaway_vi, q.takeaway_en);
  return h(
    "article",
    { class: `quote-card ${isM ? "is-munger" : "is-buffett"}` },
    h("div", { class: "quote-head" },
      h("img", { src: avatar, alt: "", class: "quote-avatar", width: "40", height: "40" }),
      h("div", {},
        h("div", { class: "quote-who" }, who),
        h("div", { class: "quote-source" }, formatTitleWithYear(titleShow, q.year))
      )
    ),
    ...body,
    takeaway ? h("div", { class: "quote-takeaway" }, h("strong", {}, t("Ứng dụng: ", "Takeaway: ")), takeaway) : null,
    h("div", { class: "quote-actions" },
      h("button", {
        type: "button",
        class: "btn btn-secondary btn-sm",
        onClick: () => openDocumentReader(q.archive, q.doc_id, q.block_index),
      }, svgIcon("book", 14), t("Mở nguyên văn", "Open source")),
      h("div", { class: "badges" },
        ...(q.idea_keys || []).slice(0, 2).map((ik) => {
          const it = state.ideaByKey.get(ik);
          return it ? h("a", { href: `#/model/${it.archive}/${it.slug}`, class: "chip" }, t(it.name_vi, it.name_en)) : null;
        })
      )
    )
  );
}

function rawCitationCard(c) {
  const isM = c.archive === "munger";
  const avatar = isM ? "./assets/munger-engraving-face.webp" : "./assets/buffett-engraving-face.webp";
  const titleShow = state.lang === "en" ? c.doc_title : (c.doc_title_vi || c.doc_title);
  const body = [];
  if (c.text_vi) {
    if (state.lang === "vi") {
      body.push(h("p", { class: "quote-text-vi", lang: "vi" }, `“${c.text_vi}”`));
    } else if (state.lang === "en") {
      body.push(h("p", { class: "quote-text-vi", lang: "en" }, `“${c.text}”`));
    } else {
      body.push(h("p", { class: "quote-text-vi", lang: "vi" }, `“${c.text_vi}”`));
      body.push(h("p", { class: "quote-text-en", lang: "en" }, `“${c.text}”`));
    }
  } else {
    body.push(h("p", { class: "quote-text-en", lang: "en" }, `“${c.text}”`));
  }
  return h(
    "article",
    { class: `quote-card ${isM ? "is-munger" : "is-buffett"}` },
    h("div", { class: "quote-head" },
      h("img", { src: avatar, alt: "", class: "quote-avatar", width: "40", height: "40" }),
      h("div", {},
        h("div", { class: "quote-who" }, c.speaker || (isM ? "Charlie Munger" : "Warren Buffett")),
        h("div", { class: "quote-source" }, formatTitleWithYear(titleShow, c.year))
      )
    ),
    ...body,
    h("div", { class: "quote-actions" },
      h("button", {
        type: "button",
        class: "btn btn-secondary btn-sm",
        onClick: () => openDocumentReader(c.archive, c.doc_id, c.block_index),
      }, svgIcon("book", 14), t("Mở bài viết gốc", "Open document")),
      c.source_url && safeUrl(c.source_url)
        ? h("a", { href: safeUrl(c.source_url), target: "_blank", rel: "noopener noreferrer", class: "muted ext-link-sm inline-icon-link" }, t("Nguồn ngoài", "External"), engravedIcon("external", "engraved-icon-xs"))
        : null
    )
  );
}

function playbookCard(pb, { asButton = false, selected = false, onClick = null } = {}) {
  const checkedMap = state.playbookChecks[pb.id] || {};
  const total = (pb.checklist_vi || []).length;
  const done = Object.values(checkedMap).filter(Boolean).length;
  const pct = total ? Math.round((done / total) * 100) : 0;

  const inner = [
    h("div", { class: "toolbar-inline" },
      emblemPlate(playbookIconName(pb), "emblem-plate-gold"),
      h("div", { class: "badges" },
        h("span", { class: "badge badge-gold mono" }, `${pb.read_minutes} ${t("phút", "min")}`),
        h("span", { class: "badge badge-neutral" }, `${(pb.steps || []).length} ${t("bước", "steps")}`)
      )
    ),
    h("h3", { class: "card-title" }, t(pb.title_vi, pb.title_en)),
    h("p", { class: "card-desc" }, t(pb.subtitle_vi, pb.subtitle_en)),
    h("div", { class: "playbook-progress-wrap" },
      h("progress", { class: "progress-bar", max: "100", value: String(pct), "aria-label": t("Tiến độ thực hành", "Checklist progress") }),
      h("span", { class: "muted text-xs tabular" }, `${done}/${total} ${t("mục hoàn thành", "done")} (${pct}%)`)
    ),
  ];

  if (asButton) {
    return h("button", {
      type: "button",
      class: `master-item${selected ? " is-selected" : ""}`,
      onClick,
    }, ...inner);
  }
  return h("a", { href: `#/playbooks/${pb.id}`, class: "playbook-card" }, ...inner);
}

// ---------- VIEW 1: Home (Trang chủ đọc sách) ----------
function renderHome() {
  const k = state.knowledge;
  document.title = t("Munger & Buffett — Almanack & Letters", "Munger & Buffett — Almanack & Letters");

  const searchInput = h("input", {
    id: "hero-ask-input",
    type: "search",
    placeholder: t("Đặt câu hỏi đời thường hoặc gõ khái niệm (VD: inversion, moat, lãi kép)...", "Ask a life/investing question or search 'inversion', 'moat'..."),
    "aria-label": t("Đặt câu hỏi hoặc tìm kiếm tri thức", "Ask or search wisdom"),
    maxlength: "300",
  });
  const searchForm = h(
    "form",
    {
      class: "search-box",
      role: "search",
      onSubmit: (e) => {
        e.preventDefault();
        const q = searchInput.value.trim();
        if (!q) { searchInput.focus(); return; }
        location.hash = `#/ask/${encodeURIComponent(q)}`;
      },
    },
    h("label", { for: "hero-ask-input", class: "visually-hidden" }, t("Đặt câu hỏi", "Ask a question")),
    searchInput,
    h("button", { type: "submit", class: "btn btn-primary" }, svgIcon("chat", 16), t("Hỏi Munger & Buffett", "Ask & Search"))
  );
  attachImeSafeEnter(searchInput, searchForm);

  const starters = [
    t("Làm sao tránh sai lầm lớn khi ra quyết định?", "How to avoid big mistakes?"),
    t("Khi thị trường sập nên làm gì?", "What to do in a market crash?"),
    t("Cách chọn công việc và đối tác đúng", "Choosing career & partners"),
    t("Bẫy tâm lý khiến con người hay bị lừa", "Psychological traps & biases"),
    t("Sức mạnh của lãi kép và tiết kiệm", "Power of compounding"),
  ];

  // Trang sách hôm nay (parallel white bilingual reading sheet)
  const quotes = k.quotes || [];
  const dailyContainer = h("div", {});
  const paintDaily = () => {
    const q = quotes[state.featuredQuoteIdx % Math.max(1, quotes.length)];
    if (!q) return;
    const isM = q.archive === "munger";
    const avatar = isM ? "./assets/munger-engraving-face.webp" : "./assets/buffett-engraving-face.webp";
    const titleShow = state.lang === "en" ? q.doc_title_en : (q.doc_title_vi || q.doc_title_en);
    const takeaway = t(q.takeaway_vi, q.takeaway_en);

    dailyContainer.replaceChildren(
      h("article", { class: "daily-page" },
        h("div", { class: "daily-head" },
          h("div", { class: "daily-author" },
            h("img", { src: avatar, alt: "", class: "quote-avatar", width: "40", height: "40" }),
            h("div", {},
              h("div", { class: "quote-who" }, isM ? "Charlie Munger" : "Warren Buffett"),
              h("div", { class: "quote-source" }, formatTitleWithYear(titleShow, q.year))
            )
          ),
          h("div", { class: "badges" },
            speakerBadge(q.archive),
            h("button", {
              type: "button",
              class: "btn btn-secondary btn-sm",
              onClick: () => {
                state.featuredQuoteIdx = (state.featuredQuoteIdx + 1) % quotes.length;
                paintDaily();
              },
            }, svgIcon("refresh", 14), t("Trang khác", "Next page"))
          )
        ),
        renderBilingualText(`“${q.text_vi}”`, `“${q.text_en}”`, { viClass: "reading-vi", enClass: "reading-en" }),
        takeaway ? h("div", { class: "daily-takeaway" }, h("strong", {}, t("Ứng dụng ngay hôm nay: ", "Daily takeaway: ")), takeaway) : null,
        h("div", { class: "quote-actions mt-md" },
          h("button", {
            type: "button",
            class: "btn btn-primary btn-sm",
            onClick: () => openDocumentReader(q.archive, q.doc_id, q.block_index),
          }, svgIcon("book", 14), t("Mở nguyên văn trong thư viện", "Open full letter")),
          h("div", { class: "badges" },
            ...(q.idea_keys || []).slice(0, 3).map((ik) => {
              const it = state.ideaByKey.get(ik);
              return it ? h("a", { href: `#/model/${it.archive}/${it.slug}`, class: "chip" }, t(it.name_vi, it.name_en)) : null;
            })
          )
        )
      )
    );
  };
  paintDaily();

  const spotlightKeys = [
    "munger:inversion",
    "buffett:economic-moats",
    "munger:incentives",
    "buffett:margin-of-safety",
    "munger:lollapalooza",
    "buffett:the-inner-scorecard",
  ];
  const spotlightModels = spotlightKeys.map((key) => state.ideaByKey.get(key)).filter(Boolean);

  appEl.replaceChildren(
    h("div", { class: "canvas" },
      h("section", { class: "hero" },
        h("div", {},
          h("p", { class: "page-kicker" }, "ALMANACK & LETTERS · 1951–2026"),
          h("h1", { id: "main-content", class: "hero-title", tabindex: "-1" },
            state.lang === "en"
              ? ["Timeless wisdom to ", h("em", {}, "think clearly"), " & live well"]
              : ["Trí tuệ vượt thời gian để ", h("em", {}, "tư duy tỉnh táo"), " & sống vững vàng"]
          ),
          h("p", { class: "hero-lede" },
            t(
              "Đọc như một cuốn sách mở: 153 mô hình tư duy, 400 trích dẫn song ngữ Anh–Việt tinh hoa và đối thoại trực tiếp với kho 7,39 triệu từ của Charlie Munger & Warren Buffett.",
              "Designed as an open reading desk: 153 mental models, 400 curated bilingual quotes, and full-text Q&A across 7.39 million words by Charlie Munger & Warren Buffett."
            )
          ),
          searchForm,
          h("div", { class: "starter-chips" },
            ...starters.map((s) =>
              h("button", { type: "button", class: "chip", onClick: () => { location.hash = `#/ask/${encodeURIComponent(s)}`; } }, s)
            )
          ),
          h("div", { class: "stat-strip" },
            h("span", {}, h("strong", {}, nf(k.stats.total_docs)), ` ${t("văn bản gốc", "original docs")}`),
            h("span", {}, h("strong", {}, "7,39M"), ` ${t("từ", "words")}`),
            h("span", {}, h("strong", {}, String(k.stats.translated_ideas)), ` ${t("mô hình & chủ đề", "models")}`),
            h("span", {}, h("strong", {}, String(k.stats.translated_quotes)), ` ${t("trích dẫn song ngữ", "bilingual quotes")}`),
            h("span", {}, h("strong", {}, String(k.stats.translated_people)), ` ${t("nhân vật", "people")}`)
          )
        ),
        h("div", { class: "hero-portraits" },
          h("figure", { class: "portrait-card" },
            h("img", { src: "./assets/munger-engraving.webp", alt: "Chân dung Charlie Munger", width: "989", height: "903" }),
            h("figcaption", {}, h("span", { class: "portrait-name" }, "Charlie Munger"), h("span", { class: "portrait-years" }, "1924–2023 · 480 docs"))
          ),
          h("figure", { class: "portrait-card" },
            h("img", { src: "./assets/buffett-engraving.webp", alt: "Chân dung Warren Buffett", width: "989", height: "903" }),
            h("figcaption", {}, h("span", { class: "portrait-name" }, "Warren Buffett"), h("span", { class: "portrait-years" }, "1930– · 610 docs"))
          )
        )
      ),

      h("section", { class: "page-section" },
        h("div", { class: "section-head" },
          h("div", {},
            h("p", { class: "page-kicker" }, t("Góc đọc sách song ngữ", "Daily Bilingual Reading")),
            h("h2", { class: "section-title" }, t("Trang sách hôm nay", "Today's Reading Page"))
          ),
          h("a", { href: "#/ask", class: "section-link inline-icon-link" }, t("Hỏi đáp cùng hai ông", "Open Omaha Chat"), engravedIcon("arrow-right", "engraved-icon-xs"))
        ),
        dailyContainer
      ),

      h("section", { class: "page-section" },
        h("div", { class: "section-head" },
          h("div", {},
            h("p", { class: "page-kicker" }, t("Mục lục 7 chương", "7 Chapters")),
            h("h2", { class: "section-title" }, t("7 Trụ cột Tri thức", "7 Wisdom Pillars"))
          ),
          h("a", { href: "#/pillars", class: "section-link inline-icon-link" }, t("Mở toàn bộ 153 mô hình", "Browse all 153"), engravedIcon("arrow-right", "engraved-icon-xs"))
        ),
        h("div", { class: "chapter-grid" },
          ...k.pillars.map((p, idx) =>
            h("a", { href: `#/pillars/${p.id}`, class: "chapter-card" },
              h("div", { class: "chapter-top" },
                emblemPlate(pillarIconName(p), idx % 2 === 1 ? "emblem-plate-munger" : ""),
                h("div", { class: "chapter-top-right" },
                  h("span", { class: "chapter-roman" }, `${t("CHƯƠNG", "CH.")} ${ROMAN[idx] || idx + 1}`),
                  h("span", { class: "badge badge-neutral mono" }, `${p.idea_count}`)
                )
              ),
              h("h3", { class: "chapter-name" }, t(p.name_vi, p.name_en)),
              state.lang === "both" ? h("p", { class: "card-subtitle", lang: "en" }, p.name_en) : null,
              h("p", { class: "card-desc" }, t(p.tagline_vi, p.tagline_en))
            )
          )
        )
      ),

      h("section", { class: "page-section" },
        h("div", { class: "section-head" },
          h("h2", { class: "section-title" }, t("6 Hành trình Áp dụng vào Đời sống", "6 Practical Life Playbooks")),
          h("a", { href: "#/playbooks", class: "section-link inline-icon-link" }, t("Xem tất cả hành trình", "Open all playbooks"), engravedIcon("arrow-right", "engraved-icon-xs"))
        ),
        h("div", { class: "playbook-grid" }, ...k.playbooks.map((pb) => playbookCard(pb)))
      ),

      h("section", { class: "page-section" },
        h("div", { class: "section-head" },
          h("h2", { class: "section-title" }, t("Mô hình Tư duy Nên đọc trước", "Essential Mental Models")),
          h("a", { href: "#/pillars", class: "section-link inline-icon-link" }, t("Khám phá toàn bộ", "Explore all"), engravedIcon("arrow-right", "engraved-icon-xs"))
        ),
        h("div", { class: "model-grid" }, ...spotlightModels.map((m) => modelCard(m)))
      )
    )
  );
}

// ---------- VIEW 2: Ask / Chat (Phòng đối thoại Omaha) ----------
function renderAsk(initialQuery = "") {
  document.title = `${t("Trò chuyện cùng Munger & Buffett", "Omaha Chat & Q&A")} | Almanack & Letters`;

  const inputEl = h("textarea", {
    id: "ask-input",
    rows: "2",
    maxlength: "400",
    placeholder: t("Đặt câu hỏi đời thường hoặc khái niệm đầu tư (VD: Có nên vay nợ để đầu tư? / Circle of competence là gì?)", "Ask a life or investing question..."),
  });
  inputEl.value = initialQuery;

  const submitBtn = h("button", { type: "submit", class: "btn btn-primary" }, svgIcon("chat", 16), t("Gửi câu hỏi", "Send"));
  const turnstileBox = h("div", { id: "turnstile-mount", class: "turnstile-wrap", hidden: true });
  const resultsEl = h("div", { class: "chat-stream" });
  const statusEl = h("p", { class: "muted text-meta" });

  const form = h(
    "form",
    {
      class: "search-box",
      role: "search",
      onSubmit: (e) => {
        e.preventDefault();
        runAsk(inputEl.value.trim());
      },
    },
    h("label", { for: "ask-input", class: "visually-hidden" }, t("Câu hỏi hoặc từ khóa", "Question or keywords")),
    inputEl,
    submitBtn
  );
  attachImeSafeEnter(inputEl, form);

  const tabSmart = h("button", { type: "button", role: "tab", id: "tab-smart", "aria-selected": String(state.askMode === "smart"), dataset: { tab: "smart", panel: "panel-ask-note" } }, t("Đối thoại cùng 2 ông", "Smart Bilingual Chat"));
  const tabSearch = h("button", { type: "button", role: "tab", id: "tab-search", "aria-selected": String(state.askMode === "search"), dataset: { tab: "search", panel: "panel-search-note" } }, t("Tìm toàn văn 7,39M từ", "Full-Text 7.39M Words"));
  const tabAi = h("button", { type: "button", role: "tab", id: "tab-ai", "aria-selected": String(state.askMode === "ai"), dataset: { tab: "ai", panel: "panel-ai-note" } }, t("Hỏi AI trực tiếp (RAG)", "Live AI RAG"));
  const tablist = h("div", { class: "tablist", role: "tablist", "aria-label": t("Chế độ tra cứu", "Query mode") }, tabSmart, tabSearch, tabAi);

  const panelSmart = h("div", { role: "tabpanel", id: "panel-ask-note", "aria-labelledby": "tab-smart", hidden: state.askMode !== "smart" },
    h("div", { class: "tabpanel-note" }, t("Đặt câu hỏi tiếng Việt hoặc tiếng Anh để đối chiếu song song góc nhìn Charlie Munger (Slate Navy) vs Warren Buffett (Burgundy), rút 3 bước hành động thực tế và trích dẫn gốc FTS5 — tức thì, miễn phí.", "Ask in Vietnamese or English to compare Munger vs. Buffett side by side with actionable steps and FTS5 citations."))
  );
  const panelSearch = h("div", { role: "tabpanel", id: "panel-search-note", "aria-labelledby": "tab-search", hidden: state.askMode !== "search" },
    h("div", { class: "tabpanel-note" }, t("Tìm chính xác cụm từ trong 126.361 đoạn trích tiếng Anh gốc (VD: \"deserved trust\", lollapalooza, margin of safety, intrinsic value).", "Exact full-text search across 126,361 original English passages."))
  );
  const panelAi = h("div", { role: "tabpanel", id: "panel-ai-note", "aria-labelledby": "tab-ai", hidden: state.askMode !== "ai" },
    h("div", { class: "tabpanel-note" },
      state.config.aiEnabled
        ? t(`Đang bật Gemini RAG (${state.config.aiModel}). Còn lại ${state.config.dailyAiRemaining} lượt hôm nay.`, `Gemini RAG enabled (${state.config.aiModel}). ${state.config.dailyAiRemaining} daily calls left.`)
        : state.config.turnstileEnabled
        ? t("Khiên Turnstile Mức 2 đã kích hoạt — GEMINI_API_KEY chưa gắn trên máy chủ (đặt bằng `wrangler secret put GEMINI_API_KEY`). Khi gửi, hệ thống tự động trả lời bằng chế độ Đối thoại Thông minh.", "Turnstile Level 2 shield is live — GEMINI_API_KEY is not set yet. Falls back cleanly to Smart Chat.")
        : t("Live AI chưa cấu hình GEMINI_API_KEY trên máy chủ. Khi gửi, hệ thống tự động trả lời bằng chế độ Đối thoại Thông minh.", "Live AI is not configured yet. Falls back cleanly to Smart Chat.")
    )
  );

  let sArchive = "all";
  let sScope = "principal";
  const searchFilters = h("div", { class: "filter-bar", hidden: state.askMode !== "search" },
    h("select", { class: "field", "aria-label": t("Kho lưu trữ", "Archive"), onChange: (e) => { sArchive = e.target.value; } },
      h("option", { value: "all" }, t("Cả Munger & Buffett", "Both archives")),
      h("option", { value: "munger" }, "Charlie Munger"),
      h("option", { value: "buffett" }, "Warren Buffett")
    ),
    h("select", { class: "field", "aria-label": t("Người phát ngôn", "Speaker scope"), onChange: (e) => { sScope = e.target.value; } },
      h("option", { value: "principal" }, t("Chỉ lời Munger / Buffett", "Principal words only")),
      h("option", { value: "all" }, t("Tất cả người nói", "All speakers"))
    )
  );

  wireTabs(tablist, (mode) => {
    state.askMode = mode;
    searchFilters.hidden = mode !== "search";
    const showTs = mode === "ai" && state.config.aiEnabled && state.config.turnstileEnabled;
    turnstileBox.hidden = !showTs;
    if (showTs) ensureTurnstileRendered(turnstileBox);
  });

  async function runAsk(q) {
    if (!q) { inputEl.focus(); return; }
    submitBtn.disabled = true;
    saveRecentChat(q);
    updateShell("ask");
    statusEl.textContent = t("Đang lắng nghe kho tri thức…", "Consulting the archive…");
    resultsEl.replaceChildren(
      h("div", { class: "chat-user-row" }, h("div", { class: "chat-user-bubble" }, q))
    );
    try {
      if (state.askMode === "search") {
        const params = new URLSearchParams({ q, archive: sArchive, scope: sScope, limit: "24" });
        const resp = await fetch(`/api/search?${params}`);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const data = await resp.json();
        statusEl.textContent = `${t("Tìm thấy", "Found")} ${nf(data.total)} ${t("đoạn trích khớp", "matching passages")}`;
        announce(statusEl.textContent);
        resultsEl.appendChild(
          data.results.length
            ? h("div", { class: "quote-grid" }, ...data.results.map((r) => rawCitationCard(r)))
            : h("div", { class: "empty-state" }, t("Không tìm thấy kết quả. Hãy thử từ khóa tiếng Anh ngắn hơn.", "No exact matches."))
        );
      } else {
        const resp = await fetch("/api/ask", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ question: q, lang: state.lang, mode: state.askMode, turnstileToken: state.turnstileToken || undefined }),
        });
        const data = await resp.json();
        if (state.turnstileWidgetId !== null && window.turnstile?.reset) {
          window.turnstile.reset(state.turnstileWidgetId);
          state.turnstileToken = "";
        }
        if (!resp.ok) {
          if (data.fallback) {
            statusEl.textContent = data.message || t("Hiển thị kết quả Đối thoại Thông minh.", "Showing Smart Chat result.");
            paintChatResponse(resultsEl, data.fallback);
            return;
          }
          throw new Error(data.error || `HTTP ${resp.status}`);
        }
        statusEl.textContent = data.mode === "ai"
          ? t(`Đã tổng hợp bằng Gemini RAG (${data.aiModel}).`, `Synthesized with Gemini RAG (${data.aiModel}).`)
          : t(`Tìm thấy ${data.matchedModels.length} mô hình liên quan & ${data.archiveHits.length} dẫn chứng gốc.`, `Found ${data.matchedModels.length} models & ${data.archiveHits.length} citations.`);
        announce(statusEl.textContent);
        paintChatResponse(resultsEl, data);
      }
    } catch (err) {
      statusEl.textContent = `${t("Lỗi tra cứu", "Error")}: ${err.message}`;
    } finally {
      submitBtn.disabled = false;
    }
  }

  const starters = [
    t("Làm sao tránh sai lầm lớn khi ra quyết định?", "How to avoid big mistakes?"),
    t("Có nên dùng đòn bẩy vay nợ để đầu tư?", "Should I use leverage?"),
    t("Cách vượt qua nỗi sợ thua lỗ và đố kỵ", "Overcoming fear and envy"),
    t("Làm thế nào để học giỏi suốt đời?", "How to become a lifelong learner?"),
    t("Chiến lược chọn cổ phiếu có con hào kinh tế", "Economic moat investing"),
    t("Sống thế nào để ít hối tiếc và tự do?", "How to live with inner scorecard?"),
  ];

  appEl.replaceChildren(
    h("div", { class: "canvas-reading" },
      h("div", { class: "page-header" },
        h("div", { class: "heading-with-emblem" },
          emblemPlate("emblem-salon", "emblem-plate-lg"),
          h("div", {},
            h("p", { class: "page-kicker" }, t("Phòng đối thoại Omaha", "Omaha Dialogue Room")),
            h("h1", { id: "main-content", class: "page-title", tabindex: "-1" }, t("Trò chuyện cùng Munger & Buffett", "Chat with Munger & Buffett"))
          )
        ),
        h("p", { class: "page-sub" }, t("Đặt câu hỏi bằng tiếng Việt hoặc tiếng Anh để đối chiếu song song hai bộ óc vĩ đại nhất thế kỷ 20 và rút ra bước hành động cụ thể.", "Compare two great minds side by side and get practical steps grounded in original documents."))
      ),
      tablist,
      panelSmart,
      panelSearch,
      panelAi,
      searchFilters,
      h("div", { class: "my-ask-status" }, statusEl),
      resultsEl,
      h("div", { class: "chat-composer-wrap" },
        form,
        turnstileBox,
        h("div", { class: "starter-chips" },
          ...starters.map((s) => h("button", { type: "button", class: "chip", onClick: () => { inputEl.value = s; runAsk(s); } }, s))
        )
      )
    )
  );

  if (initialQuery) runAsk(initialQuery);
}

function paintChatResponse(container, data) {
  if (data.aiAnswer) {
    const aiBody = h("div", {});
    renderSafeMarkdownInto(aiBody, data.aiAnswer);
    container.appendChild(
      h("section", { class: "ai-answer-box" },
        h("p", { class: "page-kicker inline-icon-heading" }, engravedIcon("emblem-spark", "engraved-icon-sm"), ` Gemini RAG · ${data.aiModel || ""}`),
        aiBody
      )
    );
  }

  const mCur = data.mungerPerspective?.curatedQuotes || [];
  const mCit = data.mungerPerspective?.archiveCitations || [];
  const bCur = data.buffettPerspective?.curatedQuotes || [];
  const bCit = data.buffettPerspective?.archiveCitations || [];

  if (mCur.length || mCit.length || bCur.length || bCit.length) {
    container.appendChild(
      h("section", { class: "chat-voices-grid" },
        h("div", { class: "voice-panel is-munger" },
          h("div", { class: "voice-head" },
            h("img", { src: "./assets/munger-engraving-face.webp", alt: "", class: "quote-avatar", width: "40", height: "40" }),
            h("div", {},
              h("div", { class: "voice-title" }, "Charlie Munger"),
              h("span", { class: "badge badge-munger" }, t("Đa ngành & Đảo ngược", "Latticework & Inversion"))
            )
          ),
          ...mCur.slice(0, 2).map((q) => quoteCard(q)),
          ...mCit.slice(0, 2).map((c) => rawCitationCard(c)),
          (!mCur.length && !mCit.length) ? h("p", { class: "muted text-sm" }, t("Chưa có trích dẫn Munger khớp trực tiếp.", "No direct Munger hits.")) : null
        ),
        h("div", { class: "voice-panel is-buffett" },
          h("div", { class: "voice-head" },
            h("img", { src: "./assets/buffett-engraving-face.webp", alt: "", class: "quote-avatar", width: "40", height: "40" }),
            h("div", {},
              h("div", { class: "voice-title" }, "Warren Buffett"),
              h("span", { class: "badge badge-buffett" }, t("Lãi kép & Biên an toàn", "Compounding & Moats"))
            )
          ),
          ...bCur.slice(0, 2).map((q) => quoteCard(q)),
          ...bCit.slice(0, 2).map((c) => rawCitationCard(c)),
          (!bCur.length && !bCit.length) ? h("p", { class: "muted text-sm" }, t("Chưa có trích dẫn Buffett khớp trực tiếp.", "No direct Buffett hits.")) : null
        )
      )
    );
  }

  const actions = state.lang === "en" ? data.actionStepsEn : data.actionStepsVi;
  if (actions?.length) {
    container.appendChild(
      h("section", { class: "stack-sm" },
        h("h2", { class: "section-title" }, t("3 bước áp dụng ngay hôm nay", "Actionable Steps")),
        h("div", { class: "steps-three-grid" },
          ...actions.slice(0, 3).map((a, i) =>
            h("article", { class: "step-card" },
              h("span", { class: "step-num" }, String(i + 1)),
              h("strong", {}, a.modelNameVi || a.modelNameEn || ""),
              h("p", { class: "text-sm" }, a.text)
            )
          )
        )
      )
    );
  }

  if (data.matchedModels?.length) {
    container.appendChild(
      h("section", { class: "stack-sm" },
        h("h2", { class: "section-title" }, t("Mô hình tư duy liên quan", "Related Mental Models")),
        h("div", { class: "model-grid" }, ...data.matchedModels.map((m) => modelCard(m)))
      )
    );
  }

  if (data.matchedPlaybooks?.length) {
    container.appendChild(
      h("section", { class: "stack-sm" },
        h("h2", { class: "section-title" }, t("Hành trình thực hành gợi ý", "Suggested Life Playbooks")),
        h("div", { class: "playbook-grid" }, ...data.matchedPlaybooks.map((pb) => playbookCard(pb)))
      )
    );
  }
}

function ensureTurnstileRendered(mountEl) {
  if (!state.config.turnstileEnabled || !state.config.turnstileSiteKey) return;
  const load = () => {
    if (window.turnstile?.render) return Promise.resolve();
    state.turnstileScriptPromise ||= new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
      s.async = true;
      s.defer = true;
      s.onload = resolve;
      s.onerror = reject;
      document.head.appendChild(s);
    });
    return state.turnstileScriptPromise;
  };
  load().then(() => {
    if (state.turnstileWidgetId !== null) return;
    state.turnstileWidgetId = window.turnstile.render(mountEl, {
      sitekey: state.config.turnstileSiteKey,
      action: "ask_ai",
      callback: (token) => { state.turnstileToken = token; },
      "expired-callback": () => { state.turnstileToken = ""; },
      "error-callback": () => { state.turnstileToken = ""; },
    });
  }).catch(() => { /* fail-closed on backend */ });
}

// ---------- VIEW 3: 7 Pillars & 153 Models (Master-Detail on Desktop) ----------
function buildModelDetailContent(it) {
  const pillar = state.pillarById.get(it.pillar);
  const curated = state.quotesByIdeaKey.get(it.key) || [];
  const counterparts = (it.related_counterparts || []).map((k) => state.ideaByKey.get(k)).filter(Boolean);

  const moreContainer = h("div", { class: "stack-sm" });
  const loadMoreBtn = h("button", {
    type: "button",
    class: "btn btn-secondary btn-sm",
    onClick: async () => {
      loadMoreBtn.disabled = true;
      loadMoreBtn.textContent = t("Đang tải từ kho D1…", "Loading archive…");
      try {
        const resp = await fetch(`/api/model-passages/${encodeURIComponent(it.archive)}/${encodeURIComponent(it.slug)}?limit=10`);
        if (!resp.ok) throw new Error();
        const data = await resp.json();
        moreContainer.replaceChildren(
          h("p", { class: "muted text-xs tabular" }, `${t("Hiển thị", "Showing")} ${data.results.length} / ${nf(data.total)} ${t("đoạn trích song ngữ từ kho lưu trữ", "bilingual passages from the archive")}`),
          h("div", { class: "quote-grid" }, ...data.results.map((r) => rawCitationCard(r)))
        );
        loadMoreBtn.hidden = true;
      } catch {
        loadMoreBtn.disabled = false;
        loadMoreBtn.textContent = t("Thử tải lại trích dẫn gốc", "Retry");
      }
    },
  }, svgIcon("book", 14), t(`Tải thêm từ ${nf(it.passage_count)} đoạn trích song ngữ`, `Load from ${nf(it.passage_count)} bilingual passages`));

  const appsVi = it.life_application_vi || [];
  const appsEn = it.life_application_en || [];

  return h("div", { class: "stack-md" },
    h("div", { class: "stack-sm" },
      h("div", { class: "badges" },
        speakerBadge(it.archive),
        h("span", { class: "badge badge-gold" }, it.is_model ? t("Mô hình tư duy", "Mental Model") : t("Chủ đề", "Theme")),
        pillar ? h("span", { class: "badge badge-neutral inline-icon-link" }, engravedIcon(pillarIconName(pillar), "engraved-icon-xs"), t(pillar.name_vi, pillar.name_en)) : null,
        h("span", { class: "badge badge-neutral mono" }, `${nf(it.passage_count)}`)
      ),
      h("h2", { class: "page-title" }, t(it.name_vi, it.name_en)),
      state.lang === "both" ? h("p", { class: "muted serif-italic", lang: "en" }, it.name_en) : null,
      h("div", { class: "detail-actions" },
        h("a", {
          href: `#/ask/${encodeURIComponent(t(it.name_vi, it.name_en))}`,
          class: "btn btn-primary btn-sm",
        }, svgIcon("chat", 14), t(`Hỏi ${it.archive === "munger" ? "Munger" : "Buffett"} về mô hình này`, "Ask about this model"))
      )
    ),
    h("section", { class: "callout callout-explainer" },
      h("h3", {}, t("Hiểu đơn giản trong 10 giây", "Simple Explanation")),
      renderBilingualText(it.simple_explainer_vi, it.simple_explainer_en)
    ),
    h("section", { class: "callout callout-apply" },
      h("h3", {}, t("Cách áp dụng vào cuộc sống", "How to Apply")),
      h("ol", { class: "action-list mt-sm" },
        ...appsVi.map((vi, idx) =>
          h("li", { class: "action-item" },
            h("span", { class: "action-num" }, String(idx + 1)),
            h("div", {}, renderBilingualText(vi, appsEn[idx] || ""))
          )
        )
      )
    ),
    h("section", { class: "callout callout-trap" },
      h("h3", { class: "inline-icon-heading" }, engravedIcon("emblem-trap", "engraved-icon-md"), t("Cái bẫy thường gặp", "Common Trap")),
      renderBilingualText(it.common_trap_vi, it.common_trap_en)
    ),
    counterparts.length
      ? h("section", { class: "stack-sm" },
          h("h3", {}, t("Góc nhìn đối chiếu từ người đồng hành", "Companion Perspective")),
          h("div", { class: "badges" },
            ...counterparts.map((c) => h("a", { href: `#/model/${c.archive}/${c.slug}`, class: "chip" }, `${c.archive === "munger" ? "Munger" : "Buffett"}: ${t(c.name_vi, c.name_en)}`))
          )
        )
      : null,
    h("section", { class: "stack-sm" },
      h("h3", {}, t("Trích dẫn Song ngữ Tinh hoa", "Curated Bilingual Quotes")),
      curated.length
        ? h("div", { class: "quote-grid" }, ...curated.map((q) => quoteCard(q)))
        : h("p", { class: "muted text-sm" }, t("Chưa có trích dẫn dịch sẵn cho mục này. Nhấn nút bên dưới để đọc trích dẫn gốc.", "Click below to load original passages."))
    ),
    h("section", { class: "stack-sm" }, loadMoreBtn, moreContainer)
  );
}

function renderPillars(selectedPillar = "", selectedModelKey = "") {
  const k = state.knowledge;
  state.activePillarId = selectedPillar;
  const pObj = selectedPillar ? state.pillarById.get(selectedPillar) : null;
  document.title = pObj ? `${t(pObj.name_vi, pObj.name_en)} | Almanack & Letters` : `${t("7 Trụ cột & 153 Mô hình", "7 Pillars & 153 Models")} | Almanack & Letters`;

  let archFilter = "all";
  let kindFilter = "all";
  let qFilter = "";
  let currentKey = selectedModelKey;

  const listEl = h("div", { class: "master-scroll" });
  const detailEl = h("div", { class: "detail-sticky only-desktop-detail" });
  const countEl = h("p", { class: "muted text-xs tabular" });

  const paintDetail = (it) => {
    if (!it) {
      detailEl.replaceChildren(h("div", { class: "empty-state" }, t("Chọn một mô hình bên trái để đọc chi tiết.", "Select a model on the left to inspect.")));
      return;
    }
    detailEl.replaceChildren(buildModelDetailContent(it));
  };

  const paintList = () => {
    const qNorm = stripVi(qFilter.trim());
    const items = k.ideas.filter((it) => {
      if (selectedPillar && it.pillar !== selectedPillar) return false;
      if (archFilter !== "all" && it.archive !== archFilter) return false;
      if (kindFilter === "model" && !it.is_model) return false;
      if (kindFilter === "theme" && it.is_model) return false;
      if (qNorm) {
        const hay = stripVi(`${it.name_vi} ${it.name_en} ${it.desc_vi} ${it.simple_explainer_vi} ${(it.vi_keywords || []).join(" ")}`);
        if (!qNorm.split(/\s+/).every((tok) => hay.includes(tok))) return false;
      }
      return true;
    }).sort((a, b) => b.passage_count - a.passage_count);

    countEl.textContent = `${nf(items.length)} ${t("mô hình & chủ đề", "models & themes")}`;
    if (!items.length) {
      listEl.replaceChildren(h("div", { class: "empty-state" }, t("Không tìm thấy mô hình phù hợp.", "No matching models.")));
      paintDetail(null);
      return;
    }

    if (!currentKey || !items.some((x) => x.key === currentKey)) {
      currentKey = items[0].key;
    }
    const activeItem = items.find((x) => x.key === currentKey) || items[0];

    listEl.replaceChildren(
      ...items.map((it) => {
        const isSel = it.key === currentKey;
        return h("button", {
          type: "button",
          class: `master-item${isSel ? " is-selected" : ""}`,
          onClick: () => {
            if (!DESKTOP_MQ.matches) {
              location.hash = `#/model/${it.archive}/${it.slug}`;
              return;
            }
            currentKey = it.key;
            state.activeModelKey = it.key;
            paintList();
          },
        },
        h("div", { class: "badges" },
          speakerBadge(it.archive),
          it.is_model ? h("span", { class: "badge badge-gold" }, t("Mô hình", "Model")) : null
        ),
        h("span", { class: "master-item-title" }, t(it.name_vi, it.name_en)),
        h("span", { class: "master-item-meta" }, `${nf(it.passage_count)} ${t("đoạn trích", "passages")}`)
        );
      })
    );

    paintDetail(activeItem);
  };

  const searchField = h("input", {
    id: "pillar-search",
    type: "search",
    class: "field field-grow",
    placeholder: t("Lọc nhanh theo tên hoặc khái niệm...", "Filter by name or concept..."),
    onInput: (e) => { qFilter = e.target.value; paintList(); },
  });
  const archSel = h("select", { class: "field", "aria-label": t("Tác giả", "Author"), onChange: (e) => { archFilter = e.target.value; paintList(); } },
    h("option", { value: "all" }, t("Cả hai ông", "Both authors")),
    h("option", { value: "munger" }, "Charlie Munger"),
    h("option", { value: "buffett" }, "Warren Buffett")
  );
  const kindSel = h("select", { class: "field", "aria-label": t("Loại", "Type"), onChange: (e) => { kindFilter = e.target.value; paintList(); } },
    h("option", { value: "all" }, t("Tất cả loại", "Models & Themes")),
    h("option", { value: "model" }, t("Chỉ Mô hình", "Models only")),
    h("option", { value: "theme" }, t("Chỉ Chủ đề", "Themes only"))
  );

  paintList();

  appEl.replaceChildren(
    h("div", { class: "canvas" },
      h("div", { class: "page-header" },
        h("div", { class: "heading-with-emblem" },
          pObj ? emblemPlate(pillarIconName(pObj), "emblem-plate-lg") : null,
          h("div", {},
            h("p", { class: "page-kicker" }, t("Mạng lưới mô hình tư duy", "Mental Model Latticework")),
            h("h1", { id: "main-content", class: "page-title", tabindex: "-1" }, pObj ? t(pObj.name_vi, pObj.name_en) : t("7 Trụ cột & 153 Mô hình Tư duy", "7 Pillars & 153 Mental Models"))
          )
        ),
        h("p", { class: "page-sub" }, pObj ? t(pObj.description_vi, pObj.description_en) : t("Chọn một trụ cột và mô hình bên trái để đọc giải thích 10 giây, cái bẫy thường gặp và 3 bước áp dụng thực tế ngay bên phải.", "Browse models on the left and read concise explainers, traps, and applications on the right."))
      ),
      h("div", { class: "starter-chips chips-top" },
        h("a", { href: "#/pillars", class: `chip${!selectedPillar ? " chip-active" : ""}` }, `${t("Tất cả", "All")} (${k.ideas.length})`),
        ...k.pillars.map((p) =>
          h("a", { href: `#/pillars/${p.id}`, class: `chip${selectedPillar === p.id ? " chip-active" : ""}` }, engravedIcon(pillarIconName(p), "engraved-icon-xs"), `${t(p.name_vi, p.name_en)} (${p.idea_count})`)
        )
      ),
      h("div", { class: "filter-bar" }, h("label", { for: "pillar-search", class: "visually-hidden" }, t("Tìm mô hình", "Filter models")), searchField, archSel, kindSel, countEl),
      h("div", { class: "split-pane" }, listEl, detailEl)
    )
  );
}

function renderModelDetail(archive, slug) {
  const it = state.ideaByKey.get(`${archive}:${slug}`);
  if (!it) { renderNotFound(); return; }
  if (DESKTOP_MQ.matches) {
    state.activePillarId = it.pillar || "";
    updateShell("pillars");
    renderPillars(it.pillar || "", it.key);
    return;
  }
  document.title = `${t(it.name_vi, it.name_en)} | Almanack & Letters`;
  const pillar = state.pillarById.get(it.pillar);
  appEl.replaceChildren(
    h("div", { class: "canvas" },
      h("a", { href: pillar ? `#/pillars/${pillar.id}` : "#/pillars", class: "crumb" }, svgIcon("arrowLeft", 15), pillar ? t(pillar.name_vi, pillar.name_en) : t("Tất cả mô hình", "All models")),
      buildModelDetailContent(it)
    )
  );
}

// ---------- VIEW 4: 6 Life Playbooks (Master-Detail on Desktop) ----------
function buildPlaybookDetailContent(pb) {
  const checks = state.playbookChecks[pb.id] || {};
  const listVi = pb.checklist_vi || [];
  const listEn = pb.checklist_en || [];
  const progText = h("span", { class: "muted text-xs tabular" });
  const progBar = h("progress", { class: "progress-bar mb-sm", max: "100", value: "0", "aria-label": t("Tiến độ thực hành", "Checklist progress") });

  const updateProg = () => {
    const done = Object.values(state.playbookChecks[pb.id] || {}).filter(Boolean).length;
    const pct = listVi.length ? Math.round((done / listVi.length) * 100) : 0;
    progBar.value = pct;
    progText.textContent = `${done}/${listVi.length} ${t("hoàn thành", "done")} (${pct}%)`;
  };
  updateProg();

  return h("div", { class: "stack-md" },
    h("div", { class: "stack-sm" },
      h("div", { class: "heading-with-emblem" },
        emblemPlate(playbookIconName(pb), "emblem-plate-gold emblem-plate-lg"),
        h("div", {},
          h("div", { class: "badges mb-xs" },
            h("span", { class: "badge badge-gold mono" }, `${pb.read_minutes} ${t("phút đọc", "min read")}`),
            h("span", { class: "badge badge-neutral" }, t(pb.audience_vi, pb.audience_en))
          ),
          h("h2", { class: "page-title" }, t(pb.title_vi, pb.title_en))
        )
      ),
      h("p", { class: "muted" }, t(pb.subtitle_vi, pb.subtitle_en))
    ),
    h("section", { class: "stack-sm" },
      h("h3", {}, t("Lộ trình từng bước", "Step-by-Step Guide")),
      h("ol", { class: "action-list" },
        ...(pb.steps || []).map((st, idx) =>
          h("li", { class: "action-item" },
            h("span", { class: "action-num" }, String(idx + 1)),
            h("div", { class: "stack-sm" },
              h("h4", { class: "step-heading" }, t(st.title_vi, st.title_en)),
              renderBilingualText(st.action_vi, st.action_en),
              (st.idea_keys || []).length
                ? h("div", { class: "badges" }, ...st.idea_keys.map((ik) => {
                    const it = state.ideaByKey.get(ik);
                    return it ? h("a", { href: `#/model/${it.archive}/${it.slug}`, class: "chip" }, t(it.name_vi, it.name_en)) : null;
                  }))
                : null
            )
          )
        )
      )
    ),
    h("section", { class: "callout callout-apply" },
      h("div", { class: "toolbar-inline" }, h("h3", {}, t("Checklist Thực hành Cá nhân", "Action Checklist")), progText),
      progBar,
      h("ul", { class: "checklist" },
        ...listVi.map((itemVi, idx) => {
          const id = `chk-${pb.id}-${idx}`;
          const cb = h("input", {
            id,
            type: "checkbox",
            checked: Boolean(checks[idx]),
            onChange: (e) => {
              state.playbookChecks[pb.id] = state.playbookChecks[pb.id] || {};
              state.playbookChecks[pb.id][idx] = e.target.checked;
              writeStorage("mb-playbooks", JSON.stringify(state.playbookChecks));
              updateProg();
            },
          });
          return h("li", {}, h("label", { for: id }, cb, h("span", {}, t(itemVi, listEn[idx] || itemVi))));
        })
      )
    )
  );
}

function renderPlaybooks(selectedId = "") {
  const k = state.knowledge;
  if (!DESKTOP_MQ.matches && selectedId) {
    const pb = k.playbooks.find((x) => x.id === selectedId);
    if (!pb) { renderNotFound(); return; }
    document.title = `${t(pb.title_vi, pb.title_en)} | Almanack & Letters`;
    appEl.replaceChildren(
      h("div", { class: "canvas" },
        h("a", { href: "#/playbooks", class: "crumb" }, svgIcon("arrowLeft", 15), t("Tất cả hành trình", "All playbooks")),
        buildPlaybookDetailContent(pb)
      )
    );
    return;
  }

  document.title = `${t("6 Hành trình Áp dụng", "6 Life Playbooks")} | Almanack & Letters`;
  let activeId = selectedId || k.playbooks[0]?.id || "";
  const listEl = h("div", { class: "master-scroll" });
  const detailEl = h("div", { class: "detail-sticky only-desktop-detail" });

  const paint = () => {
    const activePb = k.playbooks.find((x) => x.id === activeId) || k.playbooks[0];
    listEl.replaceChildren(
      ...k.playbooks.map((pb) =>
        playbookCard(pb, {
          asButton: true,
          selected: pb.id === activePb?.id,
          onClick: () => {
            if (!DESKTOP_MQ.matches) { location.hash = `#/playbooks/${pb.id}`; return; }
            activeId = pb.id;
            paint();
          },
        })
      )
    );
    if (activePb) detailEl.replaceChildren(buildPlaybookDetailContent(activePb));
  };
  paint();

  appEl.replaceChildren(
    h("div", { class: "canvas" },
      h("div", { class: "page-header" },
        h("p", { class: "page-kicker" }, t("Hướng dẫn thực hành", "Practical Guides")),
        h("h1", { id: "main-content", class: "page-title", tabindex: "-1" }, t("6 Hành trình Áp dụng vào Cuộc sống", "6 Practical Life Playbooks")),
        h("p", { class: "page-sub" }, t("Mỗi hành trình kết nối các mô hình tư duy cốt lõi với quyết định thật về tài chính, sự nghiệp và hạnh phúc — kèm checklist lưu tự động trên trình duyệt.", "Step-by-step guides connecting mental models to everyday decisions with persisted checklists."))
      ),
      h("div", { class: "split-pane" }, listEl, detailEl)
    )
  );
}

// ---------- VIEW 5: Glossary & 178 People ----------
function renderGlossary() {
  const k = state.knowledge;
  document.title = `${t("Từ điển & Nhân vật", "Glossary & People")} | Almanack & Letters`;

  let gQuery = "";
  let pQuery = "";
  let pCat = "all";

  const gGrid = h("div", { class: "glossary-grid" });
  const pGrid = h("div", { class: "model-grid" });

  const paintGlossary = () => {
    const q = stripVi(gQuery.trim());
    const items = (k.glossary || []).filter((g) => !q || stripVi(`${g.term_vi} ${g.term_en} ${g.short_def_vi} ${g.short_def_en}`).includes(q));
    gGrid.replaceChildren(
      ...(items.length
        ? items.map((g) =>
            h("article", { class: "card" },
              h("div", { class: "badges" },
                g.who === "munger" ? speakerBadge("munger") : g.who === "buffett" ? speakerBadge("buffett") : h("span", { class: "badge badge-gold" }, "Munger & Buffett")
              ),
              h("h3", { class: "card-title" }, t(g.term_vi, g.term_en)),
              state.lang === "both" ? h("p", { class: "card-subtitle", lang: "en" }, g.term_en) : null,
              renderBilingualText(g.short_def_vi, g.short_def_en),
              g.example_vi ? h("div", { class: "quote-takeaway" }, h("strong", {}, t("Ví dụ: ", "Example: ")), t(g.example_vi, g.example_en)) : null,
              (g.related_idea_keys || []).length
                ? h("div", { class: "badges" }, ...g.related_idea_keys.slice(0, 2).map((ik) => {
                    const it = state.ideaByKey.get(ik);
                    return it ? h("a", { href: `#/model/${it.archive}/${it.slug}`, class: "chip" }, t(it.name_vi, it.name_en)) : null;
                  }))
                : null
            )
          )
        : [h("div", { class: "empty-state" }, t("Không tìm thấy thuật ngữ phù hợp.", "No matching terms."))])
    );
  };

  const paintPeople = () => {
    const q = stripVi(pQuery.trim());
    const items = (k.people || []).filter((p) => {
      if (pCat !== "all" && p.category !== pCat) return false;
      return !q || stripVi(`${p.name} ${p.role_vi} ${p.desc_vi} ${p.desc_en}`).includes(q);
    }).sort((a, b) => b.passage_count - a.passage_count);
    pGrid.replaceChildren(
      ...(items.length
        ? items.map((p) =>
            h("a", { href: `#/person/${p.archive}/${p.slug}`, class: "card model-card" },
              h("div", { class: "badges" }, speakerBadge(p.archive), h("span", { class: "badge badge-neutral" }, p.role_vi)),
              h("h3", { class: "card-title" }, p.name),
              h("p", { class: "card-desc" }, t(p.desc_vi, p.desc_en)),
              h("div", { class: "card-foot" },
                h("span", { class: "tabular" }, `${nf(p.passage_count)} ${t("lần nhắc", "mentions")}`),
                h("span", { class: "accent-cta inline-icon-link" }, t("Xem trích dẫn", "View"), engravedIcon("arrow-right", "engraved-icon-xs"))
              )
            )
          )
        : [h("div", { class: "empty-state" }, t("Không tìm thấy nhân vật phù hợp.", "No matching people."))])
    );
  };

  const tabGloss = h("button", { type: "button", role: "tab", id: "tab-gloss", "aria-selected": "true", dataset: { tab: "gloss", panel: "panel-gloss" } }, `${t("Từ điển thuật ngữ", "Glossary")} (${k.glossary.length})`);
  const tabPeople = h("button", { type: "button", role: "tab", id: "tab-people", "aria-selected": "false", dataset: { tab: "people", panel: "panel-people" } }, `${t("178 Nhân vật ảnh hưởng", "178 Influential People")} (${k.people.length})`);
  const tablist = h("div", { class: "tablist", role: "tablist", "aria-label": t("Từ điển và nhân vật", "Glossary and people") }, tabGloss, tabPeople);

  const panelGloss = h("div", { role: "tabpanel", id: "panel-gloss", "aria-labelledby": "tab-gloss", tabindex: "0" },
    h("div", { class: "stack-md" },
      h("div", { class: "filter-bar" },
        h("label", { for: "gloss-q", class: "visually-hidden" }, t("Tìm thuật ngữ", "Search glossary")),
        h("input", { id: "gloss-q", type: "search", class: "field field-grow", placeholder: t("Tìm thuật ngữ (VD: moat, biên an toàn, float...)", "Search glossary..."), onInput: (e) => { gQuery = e.target.value; paintGlossary(); } })
      ),
      gGrid
    )
  );

  const panelPeople = h("div", { role: "tabpanel", id: "panel-people", "aria-labelledby": "tab-people", hidden: "until-found" },
    h("div", { class: "stack-md" },
      h("div", { class: "filter-bar" },
        h("label", { for: "people-q", class: "visually-hidden" }, t("Tìm nhân vật", "Search people")),
        h("input", { id: "people-q", type: "search", class: "field field-grow", placeholder: t("Tìm tên hoặc vai trò (VD: Ben Graham, Ajit Jain...)", "Search name or role..."), onInput: (e) => { pQuery = e.target.value; paintPeople(); } }),
        h("select", { class: "field", "aria-label": t("Nhóm nhân vật", "Category"), onChange: (e) => { pCat = e.target.value; paintPeople(); } },
          h("option", { value: "all" }, t("Tất cả nhóm", "All categories")),
          h("option", { value: "partner" }, t("Cộng sự & Đối tác", "Partners")),
          h("option", { value: "investor" }, t("Nhà đầu tư", "Investors")),
          h("option", { value: "business-leader" }, t("Lãnh đạo doanh nghiệp", "Business leaders")),
          h("option", { value: "thinker-scientist" }, t("Nhà khoa học & Triết gia", "Thinkers & Scientists")),
          h("option", { value: "historical-figure" }, t("Nhân vật lịch sử", "Historical figures")),
          h("option", { value: "media-interviewer" }, t("Phỏng vấn & Báo chí", "Media & Interviewers"))
        )
      ),
      pGrid
    )
  );

  paintGlossary();
  paintPeople();
  wireTabs(tablist);

  appEl.replaceChildren(
    h("div", { class: "canvas" },
      h("div", { class: "page-header" },
        h("p", { class: "page-kicker" }, t("Sổ tay tham chiếu", "Reference Index")),
        h("h1", { id: "main-content", class: "page-title", tabindex: "-1" }, t("Từ điển Thuật ngữ & Nhân vật", "Glossary & Influential People")),
        h("p", { class: "page-sub" }, t("Chuẩn hóa song ngữ Anh–Việt các khái niệm cốt lõi và hồ sơ những người thường xuyên được Munger & Buffett nhắc đến.", "Standardized bilingual definitions and profiles of people referenced most often."))
      ),
      tablist,
      panelGloss,
      panelPeople
    )
  );
}

async function renderPersonDetail(archive, slug) {
  const p = state.personByKey.get(`${archive}:${slug}`);
  if (!p) { renderNotFound(); return; }
  document.title = `${p.name} | Almanack & Letters`;

  const container = h("div", { class: "quote-grid" }, h("p", { class: "muted" }, t("Đang tải các đoạn nhắc đến…", "Loading passages…")));
  appEl.replaceChildren(
    h("div", { class: "canvas" },
      h("div", { class: "page-header" },
        h("a", { href: "#/glossary", class: "crumb" }, svgIcon("arrowLeft", 15), t("Quay lại Từ điển & Nhân vật", "Back to Glossary & People")),
        h("div", { class: "badges mb-xs" }, speakerBadge(archive), h("span", { class: "badge badge-gold" }, p.role_vi)),
        h("h1", { id: "main-content", class: "page-title", tabindex: "-1" }, p.name),
        h("p", { class: "page-sub" }, t(p.desc_vi, p.desc_en))
      ),
      container
    )
  );
  try {
    const resp = await fetch(`/api/person-passages/${encodeURIComponent(archive)}/${encodeURIComponent(slug)}?limit=15`);
    const data = await resp.json();
    container.replaceChildren(...(data.results || []).map((r) => rawCitationCard(r)));
  } catch {
    container.replaceChildren(h("p", { class: "muted" }, t("Không thể tải trích dẫn gốc.", "Failed to load passages.")));
  }
}

// ---------- VIEW 6: Library (1,090 Documents + Inline Reader on Desktop) ----------
function renderLibrary() {
  const k = state.knowledge;
  document.title = `${t("Thư viện 1.090 văn bản gốc", "1,090-Document Library")} | Almanack & Letters`;

  let offset = 0;
  const limit = 30;
  const listEl = h("div", { class: "master-scroll" });
  const readerPane = h("div", { class: "detail-sticky only-desktop-detail" },
    h("div", { class: "empty-state" }, t("Chọn một văn bản bên trái để đọc trực tiếp tại đây.", "Select a document on the left to read inline."))
  );
  const countEl = h("p", { class: "muted text-xs tabular" });
  const moreBtn = h("button", { type: "button", class: "btn btn-secondary btn-sm mt-sm", hidden: true });

  const sectSel = h("select", { class: "field", "aria-label": t("Bộ sưu tập", "Collection"), onChange: (e) => { state.librarySection = e.target.value; offset = 0; load(false); } });
  const refillSections = () => {
    sectSel.replaceChildren(h("option", { value: "" }, t("Tất cả bộ sưu tập", "All collections")));
    Object.values(k.sections || {}).forEach((s) => {
      if (state.libraryArchive !== "all" && s.archive !== state.libraryArchive) return;
      sectSel.appendChild(h("option", { value: s.dir }, `${state.libraryArchive === "all" ? (s.archive === "munger" ? "[M] " : "[B] ") : ""}${t(s.name_vi, s.name_en)}`));
    });
  };
  refillSections();

  const pillsWrap = h("div", { class: "starter-chips chips-top" });
  const renderPills = () => {
    const opts = [
      ["all", `${t("Tất cả", "All")} (${nf(k.stats.total_docs)})`],
      ["buffett", "Buffett Letters (610)"],
      ["munger", "Munger & Wesco (480)"],
    ];
    pillsWrap.replaceChildren(
      ...opts.map(([val, label]) =>
        h("button", {
          type: "button",
          class: `chip${state.libraryArchive === val ? " chip-active" : ""}`,
          "aria-pressed": String(state.libraryArchive === val),
          onClick: () => {
            state.libraryArchive = val;
            state.librarySection = "";
            offset = 0;
            refillSections();
            renderPills();
            load(false);
          },
        }, label)
      )
    );
  };
  renderPills();

  async function loadInlineDoc(d) {
    state.activeDocKey = `${d.archive}:${d.id}`;
    listEl.querySelectorAll(".master-item").forEach((el) => {
      el.classList.toggle("is-selected", el.dataset.docKey === state.activeDocKey);
    });
    readerPane.replaceChildren(h("p", { class: "muted" }, t("Đang mở văn bản gốc…", "Loading document…")));
    try {
      const resp = await fetch(`/api/doc/${encodeURIComponent(d.archive)}/${encodeURIComponent(d.id)}`);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      const { meta, speakers, blocks, blocks_vi: blocksVi, translation } = data;
      saveLastRead({ archive: d.archive, id: d.id, title: meta.title_vi || meta.title || d.title, date: meta.date || meta.year || "", words: meta.words || d.words });

      const hasDialog = blocks.some((b) => Array.isArray(b) && b[1] >= 0);
      const hasOther = hasDialog && blocks.some((b) => Array.isArray(b) && !b[3] && b[0] === "p");
      const bodyEl = h("div", { class: "inline-reader-body" });
      const hasVi = renderDocumentBlocks(bodyEl, speakers, blocks, hasDialog, null, blocksVi);

      const toolbarItems = [];
      if (hasVi) {
        toolbarItems.push(makeToggleViButton(bodyEl, null));
      }
      if (hasOther) {
        toolbarItems.push(h("button", {
          type: "button",
          class: "btn btn-secondary btn-sm",
          "aria-pressed": "false",
          onClick: (e) => {
            const on = bodyEl.classList.toggle("only-principal");
            e.currentTarget.setAttribute("aria-pressed", String(on));
            e.currentTarget.textContent = on
              ? t("Hiện tất cả người nói", "Show all")
              : t(`Chỉ hiện lời ${d.archive === "munger" ? "Munger" : "Buffett"}`, "Principal only");
          },
        }, t(`Chỉ hiện lời ${d.archive === "munger" ? "Munger" : "Buffett"}`, "Principal only")));
      }
      toolbarItems.push(h("button", {
        type: "button",
        class: "btn btn-secondary btn-sm",
        onClick: () => openDocumentReader(d.archive, d.id),
      }, svgIcon("expand", 14), t("Mở toàn màn hình", "Fullscreen")));

      const trBadge = translationBadge(translation);
      const srcHref = safeUrl(meta.source_url);
      readerPane.replaceChildren(
        h("div", { class: "stack-sm" },
          h("div", { class: "toolbar-inline" },
            h("div", { class: "badges" },
              speakerBadge(d.archive),
              h("span", { class: "badge badge-neutral mono" }, meta.date || meta.year || ""),
              h("span", { class: "badge badge-gold mono" }, `${nf(meta.words)} ${t("từ", "words")}`),
              trBadge
            ),
            h("div", { class: "detail-actions" }, ...toolbarItems)
          ),
          h("h2", { class: "page-title" }, meta.title_vi && state.lang !== "en" ? meta.title_vi : (meta.title || d.title)),
          meta.title_vi && state.lang === "both" ? h("p", { class: "dialog-title-sub", lang: "en" }, meta.title || d.title) : null,
          srcHref ? h("a", { href: srcHref, target: "_blank", rel: "noopener noreferrer", class: "muted ext-link-sm inline-icon-link" }, t("Liên kết nguồn gốc", "Original source"), engravedIcon("external", "engraved-icon-xs")) : null
        ),
        bodyEl
      );
      readerPane.scrollTop = 0;
    } catch {
      readerPane.replaceChildren(h("p", { class: "muted" }, t("Không thể tải văn bản gốc.", "Failed to load document.")));
    }
  }

  async function load(append) {
    const params = new URLSearchParams({
      archive: state.libraryArchive,
      section: state.librarySection,
      q: state.libraryQuery,
      limit: String(limit),
      offset: String(offset),
    });
    const resp = await fetch(`/api/library?${params}`);
    if (!resp.ok) return;
    const data = await resp.json();
    countEl.textContent = `${nf(data.total)} ${t("văn bản", "docs")}`;
    const rows = data.items.map((d) => {
      const key = `${d.archive}:${d.id}`;
      const isFullVi = Number(d.total_blocks || 0) > 0 && Number(d.translated_blocks || 0) >= Number(d.total_blocks || 0);
      const isPartVi = Number(d.translated_blocks || 0) > 0 && !isFullVi;
      return h("button", {
        type: "button",
        class: `master-item${state.activeDocKey === key ? " is-selected" : ""}`,
        dataset: { docKey: key },
        onClick: () => {
          if (!DESKTOP_MQ.matches) openDocumentReader(d.archive, d.id);
          else loadInlineDoc(d);
        },
      },
      h("div", { class: "badges" },
        speakerBadge(d.archive),
        d.year ? h("span", { class: "badge badge-neutral mono" }, String(d.year)) : null,
        isFullVi ? h("span", { class: "badge badge-translated" }, t("Song ngữ", "Bilingual")) : isPartVi ? h("span", { class: "badge badge-gold" }, t("Dịch 1 phần", "Partial")) : null
      ),
      h("span", { class: "master-item-title" }, d.title_vi && state.lang !== "en" ? d.title_vi : d.title),
      h("span", { class: "master-item-meta" }, `${k.sections?.[`${d.archive}:${d.section}`]?.name_vi || d.section_name || d.section} · ${nf(d.words)} ${t("từ", "words")}`)
      );
    });
    if (append) listEl.append(...rows);
    else {
      listEl.replaceChildren(...(rows.length ? rows : [h("div", { class: "empty-state" }, t("Không tìm thấy văn bản.", "No documents found."))]));
      if (DESKTOP_MQ.matches && data.items.length) {
        const firstMatch = data.items.find((d) => `${d.archive}:${d.id}` === state.activeDocKey) || data.items[0];
        loadInlineDoc(firstMatch);
      }
    }
    moreBtn.hidden = offset + data.items.length >= data.total;
    moreBtn.textContent = t(`Xem thêm (${nf(data.total - (offset + data.items.length))} còn lại)`, "Load more");
    moreBtn.onclick = () => { offset += limit; load(true); };
  }

  const libSearch = h("input", {
    id: "lib-q",
    type: "search",
    class: "field field-grow",
    placeholder: t("Tìm tiêu đề, năm hoặc nơi phát biểu...", "Filter by title, year, or venue..."),
    onInput: (e) => { state.libraryQuery = e.target.value; offset = 0; load(false); },
  });
  libSearch.value = state.libraryQuery;

  appEl.replaceChildren(
    h("div", { class: "canvas" },
      h("div", { class: "page-header" },
        h("p", { class: "page-kicker" }, t("Kho lưu trữ nguyên bản 1951–2026", "Original Archive 1951–2026")),
        h("h1", { id: "main-content", class: "page-title", tabindex: "-1" }, t("Thư viện 1.090 Văn bản Song ngữ Anh–Việt", "1,090-Document Bilingual Library")),
        h("p", { class: "page-sub" }, t("Toàn bộ 1.090 thư cổ đông Berkshire, phiên họp Wesco & Daily Journal, bài phát biểu và phỏng vấn đã được dịch 100% sang tiếng Việt — đọc song song Anh–Việt và bật/tắt bản dịch linh hoạt.", "All 1,090 Berkshire letters, Wesco & Daily Journal meetings, speeches, and interviews fully translated for parallel VI–EN reading."))
      ),
      pillsWrap,
      h("div", { class: "filter-bar" },
        h("label", { for: "lib-q", class: "visually-hidden" }, t("Tìm văn bản", "Filter documents")),
        libSearch,
        sectSel,
        countEl
      ),
      h("div", { class: "split-pane split-pane-wide" },
        h("div", { class: "stack-sm" }, listEl, moreBtn),
        readerPane
      )
    )
  );
  load(false);
}

function renderNotFound() {
  appEl.replaceChildren(
    h("div", { class: "canvas page-section" },
      h("div", { class: "empty-state" },
        h("h1", { id: "main-content", tabindex: "-1" }, t("Không tìm thấy trang", "Page not found")),
        h("p", { class: "my-md" }, t("Liên kết này không tồn tại trong kho tri thức.", "This route does not exist.")),
        h("a", { href: "#/", class: "btn btn-primary" }, t("Về trang chủ", "Go home"))
      )
    )
  );
}

// ---------- Router ----------
function renderRoute() {
  if (!state.knowledge) return;
  const raw = location.hash.replace(/^#\/?/, "");
  const parts = raw.split("/").filter(Boolean);
  const view = parts[0] || "home";
  state.currentView = view;

  if (view === "home") {
    state.activePillarId = "";
    updateShell("home");
    renderHome();
  } else if (view === "pillars") {
    const pid = parts[1] ? decodeURIComponent(parts[1]) : "";
    state.activePillarId = pid;
    updateShell("pillars");
    renderPillars(pid);
  } else if (view === "model" && parts[1] && parts[2]) {
    updateShell("pillars");
    renderModelDetail(decodeURIComponent(parts[1]), decodeURIComponent(parts[2]));
  } else if (view === "ask") {
    updateShell("ask");
    const q = parts.length > 1 ? decodeURIComponent(raw.slice(4)) : "";
    renderAsk(q);
  } else if (view === "playbooks") {
    updateShell("playbooks");
    renderPlaybooks(parts[1] ? decodeURIComponent(parts[1]) : "");
  } else if (view === "glossary") {
    updateShell("glossary");
    renderGlossary();
  } else if (view === "person" && parts[1] && parts[2]) {
    updateShell("glossary");
    renderPersonDetail(decodeURIComponent(parts[1]), decodeURIComponent(parts[2]));
  } else if (view === "library") {
    updateShell("library");
    renderLibrary();
  } else {
    updateShell("");
    renderNotFound();
  }
  window.scrollTo(0, 0);
}

async function bootstrap() {
  syncLangButtons();
  try {
    const [cfgResp, knResp] = await Promise.all([fetch("/api/config"), fetch("/api/knowledge")]);
    if (cfgResp.ok) state.config = await cfgResp.json();
    if (!knResp.ok) throw new Error(`knowledge HTTP ${knResp.status}`);
    const k = await knResp.json();
    state.knowledge = k;
    k.pillars.forEach((p) => state.pillarById.set(p.id, p));
    k.ideas.forEach((it) => state.ideaByKey.set(it.key, it));
    k.people.forEach((p) => state.personByKey.set(p.key, p));
    k.quotes.forEach((q) => {
      for (const ik of q.idea_keys || []) {
        if (!state.quotesByIdeaKey.has(ik)) state.quotesByIdeaKey.set(ik, []);
        state.quotesByIdeaKey.get(ik).push(q);
      }
    });
    window.addEventListener("hashchange", renderRoute);
    renderRoute();
  } catch (err) {
    appEl.replaceChildren(
      h("div", { class: "canvas page-section" },
        h("div", { class: "empty-state" },
          h("h1", { id: "main-content", tabindex: "-1" }, "Chưa thể tải kho tri thức"),
          h("p", { class: "mt-sm" }, String(err.message || err))
        )
      )
    );
  }
}

bootstrap();
