// Munger & Buffett Bilingual Wisdom Web App
// Zero-dependency ESM client adhering to Modern Web Guidance:
// - dark-mode-toggle (2-state toggle syncing <meta name="color-scheme">)
// - dialog (native <dialog> + closedby="any" Safari fallback)
// - tabs (accessible role="tablist" + hidden="until-found" + beforematch)
// - ime-safe-enter-submit (isComposing || keyCode === 229)
// - sanitize-untrusted-html (native setHTML + safe DOM creation)

const appEl = document.getElementById("app");
const liveStatus = document.getElementById("live-status");
const readerDialog = document.getElementById("reader-dialog");
const readerMeta = document.getElementById("reader-dialog-meta");
const readerTitle = document.getElementById("reader-dialog-title");
const readerToolbar = document.getElementById("reader-dialog-toolbar");
const readerBody = document.getElementById("reader-dialog-body");
const readerFoot = document.getElementById("reader-dialog-foot");

const state = {
  lang: readStorage("mb-lang") || "both", // "vi" | "both" | "en"
  knowledge: null,
  config: { aiEnabled: false, turnstileEnabled: false, turnstileSiteKey: "", dailyAiRemaining: 0 },
  ideaByKey: new Map(),
  personByKey: new Map(),
  pillarById: new Map(),
  quotesByIdeaKey: new Map(),
  playbookChecks: readJsonStorage("mb-playbooks") || {},
  askMode: "smart", // "smart" | "search" | "ai"
  turnstileWidgetId: null,
  turnstileToken: "",
  turnstileScriptPromise: null,
  featuredPairIdx: 0,
};

const VALID_LANGS = new Set(["vi", "both", "en"]);
if (!VALID_LANGS.has(state.lang)) state.lang = "both";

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

function escAttr(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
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

// Safe DOM builder (avoids untrusted innerHTML completely)
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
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

// Safe Markdown-to-DOM renderer for AI answers & reader inline formatting (no raw HTML execution)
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
        if (href) {
          nodes.push(h("a", { href, target: "_blank", rel: "noopener noreferrer", class: "accent-link" }, lm[1]));
        } else {
          nodes.push(lm[1]);
        }
      } else {
        nodes.push(tok);
      }
    }
    last = m.index + tok.length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

// Language helper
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
    h("div", {}, h("span", { class: "col-label" }, "Tiếng Việt"), h(viTag, { class: viClass, lang: "vi" }, viText || "")),
    h("div", { class: "col-en" }, h("span", { class: "col-label" }, "English"), h(enTag, { class: enClass, lang: "en" }, enText || ""))
  );
}

// ---------- Dark mode 2-state toggle (Modern Web Guidance compliant) ----------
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
  const sub = document.querySelector('[data-i18n="brandSub"]');
  if (sub) sub.textContent = state.lang === "en" ? "Bilingual Wisdom" : "Trí tuệ Song ngữ";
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

// ---------- Native <dialog> fallback for Safari closedby="any" ----------
if (readerDialog) {
  readerDialog.addEventListener("close", () => {
    readerDialog.returnValue = "";
  });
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

async function openDocumentReader(archive, docId, focusBlock = null) {
  readerMeta.textContent = archive === "munger" ? "Charlie Munger Archive" : "Warren Buffett Archive";
  readerTitle.textContent = t("Đang tải văn bản gốc…", "Loading original document…");
  readerToolbar.replaceChildren();
  readerBody.replaceChildren(h("p", { class: "muted" }, t("Vui lòng chờ giây lát…", "Please wait…")));
  readerFoot.replaceChildren();
  if (!readerDialog.open) readerDialog.showModal();

  try {
    const resp = await fetch(`/api/doc/${encodeURIComponent(archive)}/${encodeURIComponent(docId)}`);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    const { meta, speakers, blocks } = data;
    readerMeta.textContent = `${archive === "munger" ? "Charlie Munger" : "Warren Buffett"} · ${meta.date || meta.year || ""} · ${nf(meta.words)} ${t("từ", "words")}`;
    readerTitle.textContent = meta.title || docId;

    const hasDialog = blocks.some((b) => Array.isArray(b) && b[1] >= 0);
    const hasOther = hasDialog && blocks.some((b) => Array.isArray(b) && !b[3] && b[0] === "p");
    readerBody.classList.remove("only-principal");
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
    readerToolbar.appendChild(
      h("span", { class: "badge badge-neutral" }, meta.section_name || meta.section || "")
    );
    if (meta.text_type) {
      readerToolbar.appendChild(h("span", { class: "badge badge-gold" }, meta.text_type));
    }

    readerBody.replaceChildren();
    let prevSp = -2;
    blocks.forEach((b, idx) => {
      if (!Array.isArray(b) || b.length < 4) return;
      const [type, spIdx, text, isPrincipal] = b;
      const isFocus = focusBlock !== null && idx === Number(focusBlock);
      if (String(type).startsWith("h")) {
        const lvl = Math.min(3, Math.max(2, Number(String(type).slice(1)) || 2));
        const el = h(`h${lvl}`, { id: `rd-b${idx}` }, ...parseInline(String(text || "")));
        readerBody.appendChild(el);
        prevSp = -2;
        return;
      }
      if (type === "t") {
        const wrap = h("div", { class: "table-scroll", id: `rd-b${idx}` });
        const rows = String(text || "").split("\n").map((l) => l.trim()).filter((l) => l.startsWith("|"))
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
          wrap.appendChild(h("p", { class: "reader-para" }, String(text || "")));
        }
        readerBody.appendChild(wrap);
        return;
      }
      if (type === "n") {
        readerBody.appendChild(
          h("p", { id: `rd-b${idx}`, class: `reader-para reader-note${isFocus ? " is-focus" : ""}` }, ...parseInline(String(text || "")))
        );
        return;
      }
      const cls = `reader-para${hasDialog && !isPrincipal ? " is-other" : ""}${type === "q" ? " reader-bq" : ""}${isFocus ? " is-focus" : ""}`;
      const pEl = h("p", { id: `rd-b${idx}`, class: cls });
      if (typeof spIdx === "number" && spIdx >= 0 && spIdx !== prevSp) {
        pEl.appendChild(h("span", { class: "reader-speaker" }, speakers[spIdx] || `Speaker ${spIdx}`));
      }
      prevSp = typeof spIdx === "number" ? spIdx : -1;
      if (type === "l") {
        const lines = String(text || "").split("\n").filter((l) => l.trim());
        const isOl = /^\s*\d+[.)]\s/.test(lines[0] || "");
        const list = h(isOl ? "ol" : "ul");
        lines.forEach((ln) => list.appendChild(h("li", {}, ...parseInline(ln.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "")))));
        pEl.appendChild(list);
      } else {
        parseInline(String(text || "")).forEach((n) => pEl.appendChild(typeof n === "string" ? document.createTextNode(n) : n));
      }
      readerBody.appendChild(pEl);
    });

    const footParts = [];
    if (meta.source) footParts.push(h("span", {}, `${t("Nguồn", "Source")}: ${meta.source}`));
    const srcHref = safeUrl(meta.source_url);
    if (srcHref) {
      footParts.push(h("a", { href: srcHref, target: "_blank", rel: "noopener noreferrer", class: "accent-link" }, t("Mở liên kết nguồn gốc ↗", "Open original source ↗")));
    }
    readerFoot.replaceChildren(...footParts);

    if (focusBlock !== null) {
      requestAnimationFrame(() => {
        const targetEl = document.getElementById(`rd-b${focusBlock}`);
        targetEl?.scrollIntoView({ block: "center" });
      });
    } else {
      readerBody.scrollTop = 0;
    }
  } catch {
    readerTitle.textContent = t("Không thể mở văn bản", "Could not load document");
    readerBody.replaceChildren(h("p", { class: "muted" }, t("Đã xảy ra lỗi khi tải nội dung gốc.", "An error occurred loading the original text.")));
  }
}

// ---------- Accessible Tabs helper ----------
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

// ---------- IME-safe Enter helper ----------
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
    h(
      "div",
      { class: "badges" },
      speakerBadge(it.archive),
      it.is_model ? h("span", { class: "badge badge-gold" }, t("Mô hình tư duy", "Mental Model")) : h("span", { class: "badge badge-neutral" }, t("Chủ đề", "Theme")),
      pillar ? h("span", { class: "badge badge-neutral" }, `${pillar.icon} ${t(pillar.name_vi, pillar.name_en)}`) : null
    ),
    h("h3", { class: "card-title" }, t(it.name_vi, it.name_en)),
    state.lang === "both" ? h("p", { class: "card-subtitle", lang: "en" }, it.name_en) : null,
    h("p", { class: "card-desc" }, t(it.simple_explainer_vi || it.desc_vi, it.simple_explainer_en || it.desc_en)),
    h(
      "div",
      { class: "card-foot" },
      h("span", {}, `${nf(it.passage_count)} ${t("đoạn trích gốc", "passages")}`),
      h("span", { class: "accent-cta" }, t("Xem chi tiết →", "Learn →"))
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
    h(
      "div",
      { class: "quote-head" },
      h("img", { src: avatar, alt: "", class: "quote-avatar", width: "38", height: "38" }),
      h("div", {},
        h("div", { class: "quote-who" }, who),
        h("div", { class: "quote-source" }, `${titleShow}${q.year ? ` (${q.year})` : ""}`)
      )
    ),
    ...body,
    takeaway ? h("div", { class: "quote-takeaway" }, h("strong", {}, t("Ứng dụng: ", "Takeaway: ")), takeaway) : null,
    h(
      "div",
      { class: "quote-actions" },
      h("button", {
        type: "button",
        class: "btn btn-secondary btn-sm",
        onClick: () => openDocumentReader(q.archive, q.doc_id, q.block_index),
      }, t("Đọc nguyên văn trong ngữ cảnh", "Read in context")),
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
  return h(
    "article",
    { class: `quote-card ${isM ? "is-munger" : "is-buffett"}` },
    h(
      "div",
      { class: "quote-head" },
      h("img", { src: avatar, alt: "", class: "quote-avatar", width: "38", height: "38" }),
      h("div", {},
        h("div", { class: "quote-who" }, c.speaker || (isM ? "Charlie Munger" : "Warren Buffett")),
        h("div", { class: "quote-source" }, `${c.doc_title}${c.year ? ` (${c.year})` : ""}`)
      )
    ),
    h("p", { class: "quote-text-en quote-text-plain", lang: "en" }, `“${c.text}”`),
    h(
      "div",
      { class: "quote-actions" },
      h("button", {
        type: "button",
        class: "btn btn-secondary btn-sm",
        onClick: () => openDocumentReader(c.archive, c.doc_id, c.block_index),
      }, t("Mở bài viết gốc", "Open source document")),
      c.source_url && safeUrl(c.source_url)
        ? h("a", { href: safeUrl(c.source_url), target: "_blank", rel: "noopener noreferrer", class: "muted ext-link-sm" }, t("Nguồn ngoài ↗", "External ↗"))
        : null
    )
  );
}

// ---------- Views ----------
function renderHome() {
  const k = state.knowledge;
  document.title = t("Munger & Buffett — Trí tuệ Song ngữ Anh–Việt", "Munger & Buffett — Bilingual Wisdom");

  const searchInput = h("input", {
    id: "hero-ask-input",
    type: "search",
    placeholder: t("Ví dụ: Làm sao tránh sai lầm khi đầu tư? Hoặc gõ 'inversion'...", "E.g. How to avoid bad decisions? Or type 'moat'..."),
    "aria-label": t("Đặt câu hỏi hoặc tìm kiếm tri thức", "Ask a question or search wisdom"),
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
    h("label", { for: "hero-ask-input", class: "visually-hidden" }, t("Đặt câu hỏi hoặc tìm kiếm tri thức", "Ask or search")),
    searchInput,
    h("button", { type: "submit", class: "btn btn-primary" }, t("Hỏi & Tra cứu", "Ask & Search"))
  );
  attachImeSafeEnter(searchInput, searchForm);

  const starters = [
    t("Làm sao tránh sai lầm lớn khi ra quyết định?", "How to avoid big mistakes?"),
    t("Khi thị trường sập thì nên làm gì?", "What to do in a market crash?"),
    t("Cách chọn công việc và đối tác đúng", "How to choose career & partners"),
    t("Bẫy tâm lý khiến con người hay bị lừa", "Psychological traps & biases"),
    t("Sức mạnh của lãi kép và tiết kiệm", "Power of compounding"),
  ];

  // Featured Munger & Buffett quote pair
  const mQuotes = k.quotes.filter((q) => q.archive === "munger");
  const bQuotes = k.quotes.filter((q) => q.archive === "buffett");
  const featContainer = h("div", { class: "quote-grid two-col" });
  const paintFeatured = () => {
    const mq = mQuotes[state.featuredPairIdx % mQuotes.length];
    const bq = bQuotes[state.featuredPairIdx % bQuotes.length];
    featContainer.replaceChildren(mq ? quoteCard(mq) : "", bq ? quoteCard(bq) : "");
  };
  paintFeatured();

  // Spotlight flagship models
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
    h(
      "div",
      { class: "wrap" },
      h(
        "section",
        { class: "hero" },
        h(
          "div",
          {},
          h("p", { class: "page-kicker" }, "Charlie Munger (1924–2023) & Warren Buffett (1930–)"),
          h(
            "h1",
            { id: "main-content", class: "hero-title", tabindex: "-1" },
            state.lang === "en"
              ? ["Timeless wisdom to ", h("em", {}, "think clearly"), " & live well"]
              : ["Trí tuệ vượt thời gian để ", h("em", {}, "tư duy tỉnh táo"), " & sống vững vàng"]
          ),
          h(
            "p",
            { class: "hero-lede" },
            t(
              "Học hỏi 153 mô hình tư duy, 400 trích dẫn song ngữ Anh–Việt tinh hoa và tra cứu toàn văn 7,39 triệu từ từ hơn 75 năm thư cổ đông, bài giảng và phỏng vấn — dễ hiểu và áp dụng ngay vào đời sống.",
              "Explore 153 mental models, 400 curated bilingual quotes, and full-text search across 7.39 million words spanning 75 years of letters, talks, and interviews."
            )
          ),
          searchForm,
          h(
            "div",
            { class: "starter-chips" },
            ...starters.map((s) =>
              h("button", { type: "button", class: "chip", onClick: () => { location.hash = `#/ask/${encodeURIComponent(s)}`; } }, s)
            )
          ),
          h(
            "div",
            { class: "stat-strip" },
            h("span", {}, h("strong", {}, nf(k.stats.total_docs)), ` ${t("tài liệu gốc", "original docs")}`),
            h("span", {}, h("strong", {}, "7,39M"), ` ${t("từ", "words")}`),
            h("span", {}, h("strong", {}, String(k.stats.translated_ideas)), ` ${t("mô hình & chủ đề", "models & themes")}`),
            h("span", {}, h("strong", {}, String(k.stats.translated_quotes)), ` ${t("trích dẫn song ngữ", "bilingual quotes")}`),
            h("span", {}, h("strong", {}, String(k.stats.translated_people)), ` ${t("nhân vật", "people")}`)
          )
        ),
        h(
          "div",
          { class: "hero-portraits" },
          h(
            "figure",
            { class: "portrait-card" },
            h("img", { src: "./assets/munger-engraving.webp", alt: "Chân dung Charlie Munger", width: "989", height: "903" }),
            h("figcaption", {}, h("span", { class: "portrait-name" }, "Charlie Munger"), h("span", { class: "portrait-years" }, "1924–2023 · 480 docs"))
          ),
          h(
            "figure",
            { class: "portrait-card" },
            h("img", { src: "./assets/buffett-engraving.webp", alt: "Chân dung Warren Buffett", width: "989", height: "903" }),
            h("figcaption", {}, h("span", { class: "portrait-name" }, "Warren Buffett"), h("span", { class: "portrait-years" }, "1930– · 610 docs"))
          )
        )
      ),

      h(
        "section",
        { class: "page-section" },
        h(
          "div",
          { class: "section-head" },
          h("h2", { class: "section-title" }, t("7 Trụ cột Tri thức", "7 Wisdom Pillars")),
          h("a", { href: "#/pillars", class: "section-link" }, t("Xem tất cả 153 mô hình →", "Browse all 153 →"))
        ),
        h(
          "div",
          { class: "pillar-grid" },
          ...k.pillars.map((p) =>
            h(
              "a",
              { href: `#/pillars/${p.id}`, class: "pillar-card" },
              h("div", { class: "pillar-top" }, h("span", { class: "pillar-icon", "aria-hidden": "true" }, p.icon), h("span", { class: "pillar-count" }, `${p.idea_count} ${t("chủ đề", "topics")}`)),
              h("h3", { class: "pillar-name" }, t(p.name_vi, p.name_en)),
              state.lang === "both" ? h("p", { class: "card-subtitle", lang: "en" }, p.name_en) : null,
              h("p", { class: "pillar-tagline" }, t(p.tagline_vi, p.tagline_en))
            )
          )
        )
      ),

      h(
        "section",
        { class: "page-section" },
        h(
          "div",
          { class: "section-head" },
          h("h2", { class: "section-title" }, t("Trích dẫn Song ngữ Tiêu biểu", "Featured Bilingual Quotes")),
          h(
            "button",
            {
              type: "button",
              class: "btn btn-secondary btn-sm",
              onClick: () => {
                state.featuredPairIdx = (state.featuredPairIdx + 1) % Math.max(1, Math.min(mQuotes.length, bQuotes.length));
                paintFeatured();
              },
            },
            t("Xem cặp trích dẫn khác ↻", "Show another pair ↻")
          )
        ),
        featContainer
      ),

      h(
        "section",
        { class: "page-section" },
        h(
          "div",
          { class: "section-head" },
          h("h2", { class: "section-title" }, t("6 Hành trình Áp dụng vào Đời sống", "6 Practical Life Playbooks")),
          h("a", { href: "#/playbooks", class: "section-link" }, t("Mở tất cả hành trình →", "Open playbooks →"))
        ),
        h("div", { class: "playbook-grid" }, ...k.playbooks.map((pb) => playbookCard(pb)))
      ),

      h(
        "section",
        { class: "page-section" },
        h(
          "div",
          { class: "section-head" },
          h("h2", { class: "section-title" }, t("Mô hình Tư duy Nên học trước", "Essential Mental Models")),
          h("a", { href: "#/pillars", class: "section-link" }, t("Khám phá toàn bộ →", "Explore all →"))
        ),
        h("div", { class: "model-grid" }, ...spotlightModels.map((m) => modelCard(m)))
      )
    )
  );
}

function playbookCard(pb) {
  const checkedMap = state.playbookChecks[pb.id] || {};
  const total = (pb.checklist_vi || []).length;
  const done = Object.values(checkedMap).filter(Boolean).length;
  const pct = total ? Math.round((done / total) * 100) : 0;
  return h(
    "a",
    { href: `#/playbooks/${pb.id}`, class: "playbook-card" },
    h("div", { class: "badges" }, h("span", { class: "badge badge-gold" }, `${pb.read_minutes} ${t("phút đọc", "min read")}`), h("span", { class: "badge badge-neutral" }, `${(pb.steps || []).length} ${t("bước", "steps")}`)),
    h("h3", { class: "card-title" }, t(pb.title_vi, pb.title_en)),
    h("p", { class: "card-desc" }, t(pb.subtitle_vi, pb.subtitle_en)),
    h("div", { class: "playbook-progress-wrap" },
      h("progress", { class: "progress-bar", max: "100", value: String(pct), "aria-label": t("Tiến độ thực hành", "Checklist progress") }),
      h("span", { class: "muted text-xs" }, `${done}/${total} ${t("mục đã hoàn thành", "checklist items done")}`)
    )
  );
}

function renderPillars(selectedPillar = "") {
  const k = state.knowledge;
  const pObj = selectedPillar ? state.pillarById.get(selectedPillar) : null;
  document.title = pObj ? `${t(pObj.name_vi, pObj.name_en)} | Munger · Buffett` : `${t("Mô hình & Chủ đề", "Models & Themes")} | Munger · Buffett`;

  let archFilter = "all";
  let kindFilter = "all";
  let qFilter = "";

  const grid = h("div", { class: "model-grid" });
  const countEl = h("p", { class: "muted text-meta mb-md" });

  const paint = () => {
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
    grid.replaceChildren(
      ...(items.length
        ? items.map((it) => modelCard(it))
        : [h("div", { class: "empty-state" }, t("Không tìm thấy mô hình phù hợp. Hãy thử từ khóa ngắn hơn.", "No matching models found."))])
    );
  };

  const searchField = h("input", {
    id: "pillar-search",
    type: "search",
    class: "field field-grow",
    placeholder: t("Lọc theo tên hoặc khái niệm (VD: lãi kép, lừa đảo, moats...)", "Filter by name or concept..."),
    onInput: (e) => { qFilter = e.target.value; paint(); },
  });
  const archSel = h("select", { class: "field", "aria-label": t("Lọc theo tác giả", "Filter by author"), onChange: (e) => { archFilter = e.target.value; paint(); } },
    h("option", { value: "all" }, t("Cả Munger & Buffett", "Both authors")),
    h("option", { value: "munger" }, "Charlie Munger"),
    h("option", { value: "buffett" }, "Warren Buffett")
  );
  const kindSel = h("select", { class: "field", "aria-label": t("Lọc theo loại", "Filter by type"), onChange: (e) => { kindFilter = e.target.value; paint(); } },
    h("option", { value: "all" }, t("Mô hình & Chủ đề", "Models & Themes")),
    h("option", { value: "model" }, t("Chỉ Mô hình tư duy", "Mental models only")),
    h("option", { value: "theme" }, t("Chỉ Chủ đề thực tiễn", "Themes only"))
  );

  paint();

  appEl.replaceChildren(
    h(
      "div",
      { class: "wrap" },
      h(
        "div",
        { class: "page-header" },
        selectedPillar ? h("a", { href: "#/pillars", class: "crumb" }, `← ${t("Tất cả 7 trụ cột", "All 7 pillars")}`) : null,
        h("h1", { id: "main-content", class: "page-title", tabindex: "-1" }, pObj ? `${pObj.icon} ${t(pObj.name_vi, pObj.name_en)}` : t("7 Trụ cột & 153 Mô hình Tư duy", "7 Pillars & 153 Mental Models")),
        h("p", { class: "page-sub" }, pObj ? t(pObj.description_vi, pObj.description_en) : t("Mọi mô hình tư duy và chủ đề cốt lõi được phân loại rõ ràng, kèm giải thích dễ hiểu và cách áp dụng thực tế.", "Every core mental model and theme organized clearly with simple explainers and practical applications."))
      ),
      h(
        "div",
        { class: "starter-chips chips-top" },
        h("a", { href: "#/pillars", class: `chip${!selectedPillar ? " chip-active" : ""}` }, `${t("Tất cả", "All")} (${k.ideas.length})`),
        ...k.pillars.map((p) =>
          h("a", { href: `#/pillars/${p.id}`, class: `chip${selectedPillar === p.id ? " chip-active" : ""}` }, `${p.icon} ${t(p.name_vi, p.name_en)} (${p.idea_count})`)
        )
      ),
      h("div", { class: "filter-bar" }, h("label", { for: "pillar-search", class: "visually-hidden" }, t("Tìm mô hình", "Filter models")), searchField, archSel, kindSel),
      countEl,
      grid
    )
  );
}

function renderModelDetail(archive, slug) {
  const it = state.ideaByKey.get(`${archive}:${slug}`);
  if (!it) { renderNotFound(); return; }
  const pillar = state.pillarById.get(it.pillar);
  const curated = state.quotesByIdeaKey.get(it.key) || [];
  const counterparts = (it.related_counterparts || []).map((k) => state.ideaByKey.get(k)).filter(Boolean);
  document.title = `${t(it.name_vi, it.name_en)} | Munger · Buffett`;

  const moreContainer = h("div", { class: "stack" });
  const loadMoreBtn = h("button", {
    type: "button",
    class: "btn btn-secondary",
    onClick: async () => {
      loadMoreBtn.disabled = true;
      loadMoreBtn.textContent = t("Đang tải từ kho gốc…", "Loading archive…");
      try {
        const resp = await fetch(`/api/model-passages/${encodeURIComponent(archive)}/${encodeURIComponent(slug)}?limit=10`);
        if (!resp.ok) throw new Error();
        const data = await resp.json();
        moreContainer.replaceChildren(
          h("p", { class: "muted text-note" }, `${t("Hiển thị", "Showing")} ${data.results.length} / ${nf(data.total)} ${t("đoạn trích tiếng Anh gốc", "original English passages")}`),
          h("div", { class: "quote-grid" }, ...data.results.map((r) => rawCitationCard(r)))
        );
        loadMoreBtn.hidden = true;
      } catch {
        loadMoreBtn.disabled = false;
        loadMoreBtn.textContent = t("Thử tải lại trích dẫn gốc", "Retry loading passages");
      }
    },
  }, t(`Khám phá thêm trong ${nf(it.passage_count)} trích dẫn gốc (EN)`, `Explore more from ${nf(it.passage_count)} original passages`));

  const appsVi = it.life_application_vi || [];
  const appsEn = it.life_application_en || [];
  const appItems = appsVi.map((vi, idx) =>
    h(
      "li",
      { class: "action-item" },
      h("span", { class: "action-num" }, String(idx + 1)),
      h("div", {}, renderBilingualText(vi, appsEn[idx] || ""))
    )
  );

  appEl.replaceChildren(
    h(
      "div",
      { class: "wrap" },
      h(
        "div",
        { class: "page-header" },
        pillar ? h("a", { href: `#/pillars/${pillar.id}`, class: "crumb" }, `← ${pillar.icon} ${t(pillar.name_vi, pillar.name_en)}`) : h("a", { href: "#/pillars", class: "crumb" }, `← ${t("Tất cả mô hình", "All models")}`),
        h("div", { class: "badges mb-xs" }, speakerBadge(it.archive), h("span", { class: "badge badge-gold" }, it.is_model ? t("Mô hình tư duy", "Mental Model") : t("Chủ đề cốt lõi", "Core Theme")), h("span", { class: "badge badge-neutral" }, `${nf(it.passage_count)} ${t("đoạn trích gốc", "passages")}`)),
        h("h1", { id: "main-content", class: "page-title", tabindex: "-1" }, t(it.name_vi, it.name_en)),
        state.lang === "both" ? h("p", { class: "page-sub serif-italic", lang: "en" }, it.name_en) : null
      ),
      h(
        "div",
        { class: "stack" },
        h(
          "section",
          { class: "callout callout-explainer" },
          h("h2", {}, t("Hiểu đơn giản trong 10 giây", "Simple Explanation")),
          renderBilingualText(it.simple_explainer_vi, it.simple_explainer_en)
        ),
        h(
          "section",
          {},
          h("h2", { class: "section-title mb-md" }, t("Cách áp dụng vào cuộc sống", "How to Apply in Daily Life")),
          h("ol", { class: "action-list" }, ...appItems)
        ),
        h(
          "section",
          { class: "callout callout-trap" },
          h("h2", {}, `⚠ ${t("Cái bẫy thường gặp", "Common Trap")}`),
          renderBilingualText(it.common_trap_vi, it.common_trap_en)
        ),
        counterparts.length
          ? h(
              "section",
              { class: "callout" },
              h("h2", {}, t("Góc nhìn đối chiếu từ người đồng hành", "Companion Perspective")),
              h("div", { class: "model-grid" }, ...counterparts.map((c) => modelCard(c)))
            )
          : null,
        h(
          "section",
          { class: "page-section pb-0" },
          h("h2", { class: "section-title mb-md" }, t("Trích dẫn Song ngữ Tinh hoa", "Curated Bilingual Quotes")),
          curated.length
            ? h("div", { class: "quote-grid" }, ...curated.map((q) => quoteCard(q)))
            : h("p", { class: "muted" }, t("Chưa có trích dẫn dịch sẵn cho mục này. Nhấn nút bên dưới để đọc trích dẫn gốc.", "Click below to load original passages."))
        ),
        h("section", { class: "stack-sm" }, loadMoreBtn, moreContainer)
      )
    )
  );
}

function renderAsk(initialQuery = "") {
  document.title = `${t("Hỏi & Tra cứu Tri thức", "Ask & Search Wisdom")} | Munger · Buffett`;

  const inputEl = h("textarea", {
    id: "ask-input",
    rows: "2",
    maxlength: "400",
    placeholder: t("Đặt câu hỏi đời thường hoặc khái niệm đầu tư (VD: Có nên vay nợ để đầu tư? / Circle of competence là gì?)", "Ask a life/investing question or search any phrase..."),
  });
  inputEl.value = initialQuery;

  const submitBtn = h("button", { type: "submit", class: "btn btn-primary" }, t("Tra cứu ngay", "Search now"));
  const turnstileBox = h("div", { id: "turnstile-mount", class: "turnstile-wrap", hidden: true });
  const resultsEl = h("div", { class: "stack" });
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

  const tabSmart = h("button", { type: "button", role: "tab", id: "tab-smart", "aria-selected": String(state.askMode === "smart"), dataset: { tab: "smart", panel: "panel-ask-note" } }, t("Hỏi-Đáp Thông minh (Miễn phí)", "Smart Bilingual Q&A"));
  const tabSearch = h("button", { type: "button", role: "tab", id: "tab-search", "aria-selected": String(state.askMode === "search"), dataset: { tab: "search", panel: "panel-search-note" } }, t("Tìm toàn văn 7,39M từ", "Full-Text 7.39M Words"));
  const tabAi = h("button", { type: "button", role: "tab", id: "tab-ai", "aria-selected": String(state.askMode === "ai"), dataset: { tab: "ai", panel: "panel-ai-note" } }, t("Hỏi AI trực tiếp (RAG)", "Live AI RAG"));

  const tablist = h("div", { class: "tablist", role: "tablist", "aria-label": t("Chế độ tra cứu", "Query mode") }, tabSmart, tabSearch, tabAi);

  const panelSmart = h("div", { role: "tabpanel", id: "panel-ask-note", "aria-labelledby": "tab-smart", hidden: state.askMode !== "smart" },
    h("div", { class: "tabpanel-inner muted text-note" }, t("Phân tích câu hỏi tiếng Việt hoặc tiếng Anh, ánh xạ sang mô hình tư duy phù hợp nhất, đối chiếu góc nhìn Munger vs Buffett và trích xuất dẫn chứng từ SQLite FTS5 — tức thì và không tốn phí API.", "Maps Vietnamese or English questions to mental models, Munger vs. Buffett perspectives, practical steps, and FTS5 citations instantaneously."))
  );
  const panelSearch = h("div", { role: "tabpanel", id: "panel-search-note", "aria-labelledby": "tab-search", hidden: state.askMode !== "search" },
    h("div", { class: "tabpanel-inner muted text-note" }, t("Tìm kiếm chính xác cụm từ trong toàn bộ 126.361 đoạn trích gốc (tiếng Anh). Ví dụ: \"deserved trust\", lollapalooza, margin of safety, intrinsic value.", "Exact full-text search across all 126,361 original English passages."))
  );
  const panelAi = h("div", { role: "tabpanel", id: "panel-ai-note", "aria-labelledby": "tab-ai", hidden: state.askMode !== "ai" },
    h("div", { class: "tabpanel-inner muted text-note" },
      state.config.aiEnabled
        ? t(`Đang bật Gemini RAG (${state.config.aiModel}). Còn lại ${state.config.dailyAiRemaining} lượt hôm nay. Câu trả lời chỉ bám sát trích dẫn gốc đã kiểm chứng.`, `Gemini RAG enabled (${state.config.aiModel}). ${state.config.dailyAiRemaining} daily calls remaining.`)
        : state.config.turnstileEnabled
        ? t("Chế độ AI trực tiếp (kèm khiên Turnstile Mức 2) đã sẵn sàng — chưa gắn GEMINI_API_KEY trên máy chủ (chạy `npx wrangler secret put GEMINI_API_KEY` để kích hoạt). Khi gửi câu hỏi, hệ thống tự động trả kết quả Hỏi-Đáp Thông minh.", "Live AI (with Turnstile Level 2 shield) is ready — GEMINI_API_KEY is not set yet. Falls back cleanly to Smart Q&A.")
        : t("Chế độ AI trực tiếp chưa cấu hình GEMINI_API_KEY trên máy chủ (xem web/.env.example). Khi gửi câu hỏi, hệ thống sẽ tự động trả lời bằng Hỏi-Đáp Thông minh.", "Live AI is not configured yet (set GEMINI_API_KEY in web/.env). Falls back cleanly to Smart Q&A.")
    )
  );

  // Filters for full-text mode
  let sArchive = "all";
  let sScope = "principal";
  const searchFilters = h(
    "div",
    { class: "filter-bar", hidden: state.askMode !== "search" },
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
    statusEl.textContent = t("Đang tra cứu kho tri thức…", "Searching wisdom archive…");
    resultsEl.replaceChildren();
    try {
      if (state.askMode === "search") {
        const params = new URLSearchParams({ q, archive: sArchive, scope: sScope, limit: "24" });
        const resp = await fetch(`/api/search?${params}`);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const data = await resp.json();
        statusEl.textContent = `${t("Tìm thấy", "Found")} ${nf(data.total)} ${t("đoạn trích khớp với", "passages matching")} “${q}”`;
        announce(statusEl.textContent);
        resultsEl.replaceChildren(
          data.results.length
            ? h("div", { class: "quote-grid" }, ...data.results.map((r) => rawCitationCard(r)))
            : h("div", { class: "empty-state" }, t("Không tìm thấy kết quả. Hãy thử từ khóa tiếng Anh ngắn gọn hơn (VD: moat, trust, compounding).", "No exact matches. Try shorter English terms."))
        );
      } else {
        const payload = {
          question: q,
          lang: state.lang,
          mode: state.askMode,
          turnstileToken: state.turnstileToken || undefined,
        };
        const resp = await fetch("/api/ask", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = await resp.json();
        if (state.turnstileWidgetId !== null && window.turnstile?.reset) {
          window.turnstile.reset(state.turnstileWidgetId);
          state.turnstileToken = "";
        }
        if (!resp.ok) {
          if (data.fallback) {
            statusEl.textContent = data.message || t("Hiển thị kết quả Hỏi-Đáp thông minh.", "Showing Smart Q&A result.");
            paintSmartResult(resultsEl, data.fallback);
            return;
          }
          throw new Error(data.error || `HTTP ${resp.status}`);
        }
        statusEl.textContent = data.mode === "ai"
          ? t(`Đã tổng hợp bằng Gemini RAG (${data.aiModel}).`, `Synthesized with Gemini RAG (${data.aiModel}).`)
          : t(`Tìm thấy ${data.matchedModels.length} mô hình liên quan & ${data.archiveHits.length} dẫn chứng gốc.`, `Found ${data.matchedModels.length} related models & ${data.archiveHits.length} archive citations.`);
        announce(statusEl.textContent);
        paintSmartResult(resultsEl, data);
      }
    } catch (err) {
      statusEl.textContent = `${t("Lỗi tra cứu", "Search error")}: ${err.message}`;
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
    h(
      "div",
      { class: "wrap" },
      h(
        "div",
        { class: "page-header" },
        h("h1", { id: "main-content", class: "page-title", tabindex: "-1" }, t("Hỏi & Tra cứu Tri thức", "Ask & Search Wisdom")),
        h("p", { class: "page-sub" }, t("Đặt câu hỏi bằng tiếng Việt hoặc tiếng Anh để đối chiếu cách Charlie Munger & Warren Buffett suy nghĩ và áp dụng vào tình huống thực tế của bạn.", "Ask in Vietnamese or English to compare Munger & Buffett perspectives and extract practical steps."))
      ),
      tablist,
      panelSmart,
      panelSearch,
      panelAi,
      form,
      searchFilters,
      turnstileBox,
      h("div", { class: "starter-chips" }, ...starters.map((s) => h("button", { type: "button", class: "chip", onClick: () => { inputEl.value = s; runAsk(s); } }, s))),
      h("div", { class: "my-ask-status" }, statusEl),
      resultsEl
    )
  );

  if (initialQuery) runAsk(initialQuery);
}

function paintSmartResult(container, data) {
  const sections = [];

  if (data.aiAnswer) {
    const aiBody = h("div", {});
    renderSafeMarkdownInto(aiBody, data.aiAnswer);
    sections.push(
      h(
        "section",
        { class: "ai-answer-box" },
        h("p", { class: "page-kicker" }, `Gemini RAG · ${data.aiModel || ""}`),
        aiBody
      )
    );
  }

  const actions = state.lang === "en" ? data.actionStepsEn : data.actionStepsVi;
  if (actions?.length) {
    sections.push(
      h(
        "section",
        { class: "callout callout-explainer" },
        h("h2", {}, t("Bước hành động áp dụng ngay", "Actionable Steps Right Now")),
        h("ol", { class: "action-list mt-sm" },
          ...actions.map((a, i) =>
            h("li", { class: "action-item" },
              h("span", { class: "action-num" }, String(i + 1)),
              h("div", {},
                h("strong", {}, `${a.modelNameVi || a.modelNameEn}: `),
                a.text
              )
            )
          )
        )
      )
    );
  }

  if (data.matchedModels?.length) {
    sections.push(
      h("section", {},
        h("h2", { class: "section-title mb-md" }, t("Mô hình Tư duy liên quan nhất", "Top Matching Mental Models")),
        h("div", { class: "model-grid" }, ...data.matchedModels.map((m) => modelCard(m)))
      )
    );
  }

  const mCur = data.mungerPerspective?.curatedQuotes || [];
  const mCit = data.mungerPerspective?.archiveCitations || [];
  const bCur = data.buffettPerspective?.curatedQuotes || [];
  const bCit = data.buffettPerspective?.archiveCitations || [];

  if (mCur.length || mCit.length || bCur.length || bCit.length) {
    sections.push(
      h("section", {},
        h("h2", { class: "section-title mb-md" }, t("Đối chiếu góc nhìn: Charlie Munger vs Warren Buffett", "Munger vs. Buffett Perspective")),
        h(
          "div",
          { class: "perspective-grid" },
          h("div", { class: "perspective-col" },
            h("div", { class: "perspective-head" }, h("img", { src: "./assets/munger-engraving-face.webp", alt: "", class: "quote-avatar" }), h("h3", {}, "Charlie Munger")),
            ...(mCur.slice(0, 2).map((q) => quoteCard(q))),
            ...(mCit.slice(0, 2).map((c) => rawCitationCard(c))),
            (!mCur.length && !mCit.length) ? h("p", { class: "muted" }, t("Chưa có trích dẫn Munger khớp trực tiếp.", "No direct Munger hits.")) : null
          ),
          h("div", { class: "perspective-col" },
            h("div", { class: "perspective-head" }, h("img", { src: "./assets/buffett-engraving-face.webp", alt: "", class: "quote-avatar" }), h("h3", {}, "Warren Buffett")),
            ...(bCur.slice(0, 2).map((q) => quoteCard(q))),
            ...(bCit.slice(0, 2).map((c) => rawCitationCard(c))),
            (!bCur.length && !bCit.length) ? h("p", { class: "muted" }, t("Chưa có trích dẫn Buffett khớp trực tiếp.", "No direct Buffett hits.")) : null
          )
        )
      )
    );
  }

  if (data.matchedPlaybooks?.length) {
    sections.push(
      h("section", {},
        h("h2", { class: "section-title mb-md" }, t("Hành trình thực hành gợi ý", "Suggested Life Playbooks")),
        h("div", { class: "playbook-grid" }, ...data.matchedPlaybooks.map((pb) => playbookCard(pb)))
      )
    );
  }

  if (!sections.length) {
    sections.push(h("div", { class: "empty-state" }, t("Không tìm thấy mô hình tương ứng. Bạn có thể chuyển sang tab 'Tìm toàn văn 7,39M từ' để tra trực tiếp từ khóa tiếng Anh.", "No direct model match. Try the Full-Text Search tab.")));
  }

  container.replaceChildren(...sections);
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

function renderPlaybooks(selectedId = "") {
  const k = state.knowledge;
  if (!selectedId) {
    document.title = `${t("6 Hành trình Sống", "6 Life Playbooks")} | Munger · Buffett`;
    appEl.replaceChildren(
      h("div", { class: "wrap" },
        h("div", { class: "page-header" },
          h("h1", { id: "main-content", class: "page-title", tabindex: "-1" }, t("6 Hành trình Áp dụng vào Cuộc sống", "6 Practical Life Playbooks")),
          h("p", { class: "page-sub" }, t("Mỗi hành trình là một bản hướng dẫn từng bước kết nối các mô hình tư duy của Munger & Buffett với quyết định thật trong công việc, tài chính và hạnh phúc cá nhân.", "Step-by-step guides connecting Munger & Buffett mental models to everyday decisions."))
        ),
        h("div", { class: "playbook-grid" }, ...k.playbooks.map((pb) => playbookCard(pb)))
      )
    );
    return;
  }

  const pb = k.playbooks.find((x) => x.id === selectedId);
  if (!pb) { renderNotFound(); return; }
  document.title = `${t(pb.title_vi, pb.title_en)} | Munger · Buffett`;

  const checks = state.playbookChecks[pb.id] || {};
  const listVi = pb.checklist_vi || [];
  const listEn = pb.checklist_en || [];
  const progText = h("span", { class: "muted text-sm" });
  const progBar = h("progress", { class: "progress-bar mb-md", max: "100", value: "0", "aria-label": t("Tiến độ thực hành", "Checklist progress") });

  const updateProg = () => {
    const done = Object.values(state.playbookChecks[pb.id] || {}).filter(Boolean).length;
    const pct = listVi.length ? Math.round((done / listVi.length) * 100) : 0;
    progBar.value = pct;
    progText.textContent = `${done}/${listVi.length} ${t("mục đã hoàn thành", "completed")} (${pct}%)`;
  };
  updateProg();

  appEl.replaceChildren(
    h("div", { class: "wrap" },
      h("div", { class: "page-header" },
        h("a", { href: "#/playbooks", class: "crumb" }, `← ${t("Tất cả hành trình", "All playbooks")}`),
        h("div", { class: "badges mb-xs" }, h("span", { class: "badge badge-gold" }, `${pb.read_minutes} ${t("phút đọc", "min read")}`), h("span", { class: "badge badge-neutral" }, t(pb.audience_vi, pb.audience_en))),
        h("h1", { id: "main-content", class: "page-title", tabindex: "-1" }, t(pb.title_vi, pb.title_en)),
        h("p", { class: "page-sub" }, t(pb.subtitle_vi, pb.subtitle_en))
      ),
      h("div", { class: "stack" },
        h("section", {},
          h("h2", { class: "section-title mb-md" }, t("Lộ trình từng bước", "Step-by-Step Guide")),
          h("ol", { class: "action-list" },
            ...(pb.steps || []).map((st, idx) =>
              h("li", { class: "action-item" },
                h("span", { class: "action-num" }, String(idx + 1)),
                h("div", { class: "stack-sm" },
                  h("h3", { class: "step-heading" }, t(st.title_vi, st.title_en)),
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
        h("section", { class: "callout" },
          h("div", { class: "section-head mb-sm" }, h("h2", {}, t("Checklist Thực hành Cá nhân", "Personal Action Checklist")), progText),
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
      )
    )
  );
}

function renderGlossary() {
  const k = state.knowledge;
  document.title = `${t("Từ điển & Nhân vật", "Glossary & People")} | Munger · Buffett`;

  let gQuery = "";
  let pQuery = "";
  let pCat = "all";

  const gGrid = h("div", { class: "glossary-grid" });
  const pGrid = h("div", { class: "model-grid" });

  const paintGlossary = () => {
    const q = stripVi(gQuery.trim());
    const items = (k.glossary || []).filter((g) => {
      if (!q) return true;
      return stripVi(`${g.term_vi} ${g.term_en} ${g.short_def_vi} ${g.short_def_en}`).includes(q);
    });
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
        : [h("div", { class: "empty-state" }, t("Không tìm thấy thuật ngữ phù hợp.", "No matching glossary terms."))])
    );
  };

  const paintPeople = () => {
    const q = stripVi(pQuery.trim());
    const items = (k.people || []).filter((p) => {
      if (pCat !== "all" && p.category !== pCat) return false;
      if (!q) return true;
      return stripVi(`${p.name} ${p.role_vi} ${p.desc_vi} ${p.desc_en}`).includes(q);
    }).sort((a, b) => b.passage_count - a.passage_count);
    pGrid.replaceChildren(
      ...(items.length
        ? items.map((p) =>
            h("a", { href: `#/person/${p.archive}/${p.slug}`, class: "card model-card" },
              h("div", { class: "badges" }, speakerBadge(p.archive), h("span", { class: "badge badge-neutral" }, p.role_vi)),
              h("h3", { class: "card-title" }, p.name),
              h("p", { class: "card-desc" }, t(p.desc_vi, p.desc_en)),
              h("div", { class: "card-foot" },
                h("span", {}, `${nf(p.passage_count)} ${t("đoạn nhắc đến", "passages")}`),
                h("span", { class: "accent-cta" }, t("Xem trích dẫn →", "View →"))
              )
            )
          )
        : [h("div", { class: "empty-state" }, t("Không tìm thấy nhân vật phù hợp.", "No matching people."))])
    );
  };

  const tabGloss = h("button", { type: "button", role: "tab", id: "tab-gloss", "aria-selected": "true", dataset: { tab: "gloss", panel: "panel-gloss" } }, `${t("Từ điển thuật ngữ", "Glossary")} (${k.glossary.length})`);
  const tabPeople = h("button", { type: "button", role: "tab", id: "tab-people", "aria-selected": "false", dataset: { tab: "people", panel: "panel-people" } }, `${t("178 Nhân vật", "178 People")} (${k.people.length})`);
  const tablist = h("div", { class: "tablist", role: "tablist", "aria-label": t("Từ điển và nhân vật", "Glossary and people") }, tabGloss, tabPeople);

  const panelGloss = h("div", { role: "tabpanel", id: "panel-gloss", "aria-labelledby": "tab-gloss", tabindex: "0" },
    h("div", { class: "tabpanel-inner stack" },
      h("div", { class: "filter-bar" },
        h("label", { for: "gloss-q", class: "visually-hidden" }, t("Tìm thuật ngữ", "Search glossary")),
        h("input", { id: "gloss-q", type: "search", class: "field field-grow", placeholder: t("Tìm thuật ngữ (VD: moat, biên an toàn, float...)", "Search glossary terms..."), onInput: (e) => { gQuery = e.target.value; paintGlossary(); } })
      ),
      gGrid
    )
  );

  const panelPeople = h("div", { role: "tabpanel", id: "panel-people", "aria-labelledby": "tab-people", hidden: "until-found" },
    h("div", { class: "tabpanel-inner stack" },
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
    h("div", { class: "wrap" },
      h("div", { class: "page-header" },
        h("h1", { id: "main-content", class: "page-title", tabindex: "-1" }, t("Từ điển Thuật ngữ & Nhân vật", "Glossary & Influential People")),
        h("p", { class: "page-sub" }, t("Tra cứu nhanh các khái niệm đầu tư/tâm lý chuẩn hóa song ngữ Anh–Việt và những người thường xuyên được Munger & Buffett nhắc đến.", "Standardized bilingual definitions and the people Munger & Buffett reference most often."))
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
  document.title = `${p.name} | Munger · Buffett`;

  const container = h("div", { class: "quote-grid" }, h("p", { class: "muted" }, t("Đang tải các đoạn nhắc đến…", "Loading passages…")));
  appEl.replaceChildren(
    h("div", { class: "wrap" },
      h("div", { class: "page-header" },
        h("a", { href: "#/glossary", class: "crumb" }, `← ${t("Quay lại Từ điển & Nhân vật", "Back to Glossary & People")}`),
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

function renderLibrary() {
  const k = state.knowledge;
  document.title = `${t("Thư viện 1.090 Tài liệu gốc", "Original Library")} | Munger · Buffett`;

  let archive = "all";
  let section = "";
  let q = "";
  let offset = 0;
  const limit = 30;

  const listEl = h("div", { class: "doc-list" });
  const countEl = h("p", { class: "muted text-meta" });
  const moreBtn = h("button", { type: "button", class: "btn btn-secondary", hidden: true });

  const sectSel = h("select", { class: "field", "aria-label": t("Bộ sưu tập", "Collection"), onChange: (e) => { section = e.target.value; offset = 0; load(false); } });
  const refillSections = () => {
    sectSel.replaceChildren(h("option", { value: "" }, t("Tất cả bộ sưu tập", "All collections")));
    Object.values(k.sections || {}).forEach((s) => {
      if (archive !== "all" && s.archive !== archive) return;
      sectSel.appendChild(h("option", { value: s.dir }, `${archive === "all" ? (s.archive === "munger" ? "[M] " : "[B] ") : ""}${t(s.name_vi, s.name_en)}`));
    });
  };
  refillSections();

  async function load(append) {
    const params = new URLSearchParams({ archive, section, q, limit: String(limit), offset: String(offset) });
    const resp = await fetch(`/api/library?${params}`);
    if (!resp.ok) return;
    const data = await resp.json();
    countEl.textContent = `${nf(data.total)} ${t("tài liệu gốc", "original documents")}`;
    const rows = data.items.map((d) =>
      h("button", {
        type: "button",
        class: "doc-row",
        onClick: () => openDocumentReader(d.archive, d.id),
      },
      h("span", { class: "doc-row-title" }, d.title),
      speakerBadge(d.archive),
      h("span", { class: "doc-row-meta" }, `${d.date || d.year || ""} · ${k.sections?.[`${d.archive}:${d.section}`]?.name_vi || d.section_name || d.section} · ${nf(d.words)} ${t("từ", "words")}`)
      )
    );
    if (append) listEl.append(...rows);
    else listEl.replaceChildren(...(rows.length ? rows : [h("div", { class: "empty-state border-0" }, t("Không tìm thấy tài liệu.", "No documents found."))]));
    moreBtn.hidden = offset + data.items.length >= data.total;
    moreBtn.textContent = t(`Xem thêm (${nf(data.total - (offset + data.items.length))} còn lại)`, "Load more");
    moreBtn.onclick = () => { offset += limit; load(true); };
  }

  appEl.replaceChildren(
    h("div", { class: "wrap" },
      h("div", { class: "page-header" },
        h("h1", { id: "main-content", class: "page-title", tabindex: "-1" }, t("Thư viện 1.090 Tài liệu gốc (EN)", "Original 1,090-Document Library")),
        h("p", { class: "page-sub" }, t("Mở bất kỳ bức thư cổ đông, phiên họp, bài giảng hay phỏng vấn nào để đọc toàn văn nguyên bản ngay trong trình đọc gọn gàng.", "Open any letter, meeting transcript, speech, or interview in the distraction-free reader."))
      ),
      h("div", { class: "filter-bar" },
        h("label", { for: "lib-q", class: "visually-hidden" }, t("Tìm tài liệu", "Filter documents")),
        h("input", { id: "lib-q", type: "search", class: "field field-grow", placeholder: t("Tìm tiêu đề, năm hoặc nơi phát biểu...", "Filter by title or venue..."), onInput: (e) => { q = e.target.value; offset = 0; load(false); } }),
        h("select", { class: "field", "aria-label": t("Kho lưu trữ", "Archive"), onChange: (e) => { archive = e.target.value; section = ""; offset = 0; refillSections(); load(false); } },
          h("option", { value: "all" }, t("Cả hai kho (1.090)", "Both archives (1,090)")),
          h("option", { value: "munger" }, "Charlie Munger (480)"),
          h("option", { value: "buffett" }, "Warren Buffett (610)")
        ),
        sectSel
      ),
      h("div", { class: "mb-sm" }, countEl),
      listEl,
      h("div", { class: "mt-md text-center" }, moreBtn)
    )
  );
  load(false);
}

function renderNotFound() {
  appEl.replaceChildren(
    h("div", { class: "wrap page-section" },
      h("div", { class: "empty-state" },
        h("h1", { id: "main-content", tabindex: "-1" }, t("Không tìm thấy trang", "Page not found")),
        h("p", { class: "my-md" }, t("Liên kết này không tồn tại trong kho tri thức.", "This route does not exist.")),
        h("a", { href: "#/", class: "btn btn-primary" }, t("Về trang chủ", "Go home"))
      )
    )
  );
}

// ---------- Router ----------
function updateNavActive(section) {
  document.querySelectorAll(".primary-nav a").forEach((a) => {
    if (a.dataset.nav === section) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  });
}

function renderRoute() {
  if (!state.knowledge) return;
  const raw = location.hash.replace(/^#\/?/, "");
  const parts = raw.split("/").filter(Boolean);
  const view = parts[0] || "home";

  if (view === "home") {
    updateNavActive("home");
    renderHome();
  } else if (view === "pillars") {
    updateNavActive("pillars");
    renderPillars(parts[1] ? decodeURIComponent(parts[1]) : "");
  } else if (view === "model" && parts[1] && parts[2]) {
    updateNavActive("pillars");
    renderModelDetail(decodeURIComponent(parts[1]), decodeURIComponent(parts[2]));
  } else if (view === "ask") {
    updateNavActive("ask");
    const q = parts.length > 1 ? decodeURIComponent(raw.slice(4)) : "";
    renderAsk(q);
  } else if (view === "playbooks") {
    updateNavActive("playbooks");
    renderPlaybooks(parts[1] ? decodeURIComponent(parts[1]) : "");
  } else if (view === "glossary") {
    updateNavActive("glossary");
    renderGlossary();
  } else if (view === "person" && parts[1] && parts[2]) {
    updateNavActive("glossary");
    renderPersonDetail(decodeURIComponent(parts[1]), decodeURIComponent(parts[2]));
  } else if (view === "library") {
    updateNavActive("library");
    renderLibrary();
  } else {
    updateNavActive("");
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
      h("div", { class: "wrap page-section" },
        h("div", { class: "empty-state" },
          h("h1", { id: "main-content", tabindex: "-1" }, "Chưa thể tải kho tri thức"),
          h("p", { class: "mt-sm" }, String(err.message || err))
        )
      )
    );
  }
}

bootstrap();
