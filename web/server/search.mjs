import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const SAFE_ID_RE = /^[A-Za-z0-9._-]+$/;
const VALID_ARCHIVES = new Set(["munger", "buffett"]);

export function stripViDiacritics(str) {
  return String(str || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toLowerCase();
}

export function normalizeText(str) {
  return String(str || "")
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[‐‑–—]/g, "-")
    .trim();
}

export function buildSafeFtsQuery(rawInput, mode = "AND") {
  const clean = String(rawInput || "").slice(0, 240);
  const tokens = clean.match(/[\p{L}\p{N}]+/gu) || [];
  const filtered = [];
  const seen = new Set();
  for (const tok of tokens) {
    const t = tok.trim();
    if (t.length < 2 || t.length > 60) continue;
    const low = t.toLowerCase();
    if (["and", "or", "not", "near"].includes(low)) continue;
    if (seen.has(low)) continue;
    seen.add(low);
    filtered.push(`"${t.replaceAll('"', "")}"`);
    if (filtered.length >= 10) break;
  }
  if (!filtered.length) return "";
  return mode === "OR" ? filtered.join(" OR ") : filtered.join(" ");
}

export function buildSafeFtsOrFromTerms(terms) {
  const parts = [];
  const seen = new Set();
  for (const term of terms || []) {
    const words = String(term || "").match(/[\p{L}\p{N}]+/gu) || [];
    const safeWords = words
      .map((w) => w.trim())
      .filter((w) => w.length >= 2 && w.length <= 50 && !["and", "or", "not", "near"].includes(w.toLowerCase()));
    if (!safeWords.length) continue;
    const expr = safeWords.length === 1 ? `"${safeWords[0]}"` : `"${safeWords.join(" ")}"`;
    const key = expr.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    parts.push(expr);
    if (parts.length >= 12) break;
  }
  return parts.join(" OR ");
}

export class ArchiveEngine {
  constructor({ sqlitePath, siteMirrorDir, knowledgePath }) {
    this.sqlitePath = sqlitePath;
    this.siteMirrorDir = siteMirrorDir;
    this.knowledgePath = knowledgePath;
    this.db = new DatabaseSync(sqlitePath, { readOnly: true });
    this.knowledge = null;
    this.speakersByArchive = { munger: [], buffett: [] };
    this.ideaByKey = new Map();
    this.personByKey = new Map();
    this.pillarById = new Map();
    this.quotesByIdeaKey = new Map();
    this._loadSpeakers();
    this.reloadKnowledge();
  }

  _loadSpeakers() {
    for (const arch of VALID_ARCHIVES) {
      try {
        const catPath = path.join(this.siteMirrorDir, arch, "data", "catalog.json");
        if (fs.existsSync(catPath)) {
          const cat = JSON.parse(fs.readFileSync(catPath, "utf8"));
          this.speakersByArchive[arch] = Array.isArray(cat.speakers) ? cat.speakers : [];
        }
      } catch {
        this.speakersByArchive[arch] = [];
      }
    }
  }

  reloadKnowledge() {
    if (!fs.existsSync(this.knowledgePath)) {
      this.knowledge = null;
      return false;
    }
    const raw = fs.readFileSync(this.knowledgePath, "utf8");
    const k = JSON.parse(raw);
    this.knowledge = k;
    this.ideaByKey.clear();
    this.personByKey.clear();
    this.pillarById.clear();
    this.quotesByIdeaKey.clear();

    for (const p of k.pillars || []) this.pillarById.set(p.id, p);
    for (const it of k.ideas || []) this.ideaByKey.set(it.key, it);
    for (const pe of k.people || []) this.personByKey.set(pe.key, pe);
    for (const q of k.quotes || []) {
      for (const ik of q.idea_keys || []) {
        if (!this.quotesByIdeaKey.has(ik)) this.quotesByIdeaKey.set(ik, []);
        this.quotesByIdeaKey.get(ik).push(q);
      }
    }
    return true;
  }

  close() {
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }

  _enrichPassagesWithVi(rows) {
    if (!Array.isArray(rows) || !rows.length) return rows;
    const docCache = new Map();
    const loadEntry = (archive, docId) => {
      if (!VALID_ARCHIVES.has(archive) || !SAFE_ID_RE.test(docId || "")) return null;
      const key = `${archive}:${docId}`;
      if (docCache.has(key)) return docCache.get(key);
      let entry = null;
      try {
        const baseDir = path.resolve(this.siteMirrorDir, archive, "data", "doc");
        const docPath = path.resolve(baseDir, `${docId}.json`);
        if (docPath.startsWith(baseDir + path.sep) && fs.existsSync(docPath)) {
          const rawDoc = JSON.parse(fs.readFileSync(docPath, "utf8"));
          const blocks = Array.isArray(rawDoc.blocks) ? rawDoc.blocks : [];
          const metaVi = this.db
            .prepare("SELECT title_vi FROM doc_meta_vi WHERE archive = ? AND doc_id = ?")
            .get(archive, docId);
          const viRows = this.db
            .prepare("SELECT chunk FROM doc_chunks_vi WHERE archive = ? AND doc_id = ? ORDER BY chunk_idx ASC")
            .all(archive, docId);
          const blocksVi = viRows && viRows.length ? safeParseJsonArray(viRows.map((r) => r.chunk).join("")) : null;
          entry = { titleVi: metaVi?.title_vi || null, blocks, blocksVi };
        }
      } catch {
        entry = null;
      }
      docCache.set(key, entry);
      return entry;
    };

    return rows.map((r) => {
      const entry = loadEntry(r.archive, r.doc_id);
      return {
        ...r,
        doc_title_vi: entry?.titleVi || null,
        text_vi: entry ? extractPassageVi(entry.blocks, entry.blocksVi, Number(r.block_index), r.text) : null,
      };
    });
  }

  searchArchive({ q, archive = "all", scope = "principal", yearFrom = null, yearTo = null, limit = 20, offset = 0 }) {
    const ftsQuery = buildSafeFtsQuery(q, "AND");
    if (!ftsQuery) {
      return { query: q, ftsQuery: "", total: 0, results: [] };
    }
    const safeLimit = Math.min(Math.max(1, Number(limit) || 20), 50);
    const safeOffset = Math.max(0, Number(offset) || 0);

    const where = ["passages_fts MATCH ?"];
    const params = [ftsQuery];

    if (VALID_ARCHIVES.has(archive)) {
      where.push("p.archive = ?");
      params.push(archive);
    }
    if (scope === "principal") {
      where.push("p.is_principal = 1");
    }
    if (Number.isInteger(yearFrom) && yearFrom >= 1900 && yearFrom <= 2100) {
      where.push("d.year >= ?");
      params.push(yearFrom);
    }
    if (Number.isInteger(yearTo) && yearTo >= 1900 && yearTo <= 2100) {
      where.push("d.year <= ?");
      params.push(yearTo);
    }

    const whereSql = where.join(" AND ");
    const countRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM passages_fts
         JOIN passages p ON p.id = passages_fts.rowid
         JOIN documents d ON d.archive = p.archive AND d.id = p.doc_id
         WHERE ${whereSql}`
      )
      .get(...params);

    const rows = this.db
      .prepare(
        `SELECT
           p.archive, p.doc_id, p.block_index, p.speaker, p.is_principal,
           p.text, p.scene, p.score, p.idea_slugs_json,
           d.title AS doc_title, d.date, d.year, d.section, d.text_type, d.source_url,
           bm25(passages_fts) AS rank
         FROM passages_fts
         JOIN passages p ON p.id = passages_fts.rowid
         JOIN documents d ON d.archive = p.archive AND d.id = p.doc_id
         WHERE ${whereSql}
         ORDER BY p.is_principal DESC, rank ASC, COALESCE(p.score, 0) DESC
         LIMIT ? OFFSET ?`
      )
      .all(...params, safeLimit, safeOffset);

    const results = rows.map((r) => ({
      archive: r.archive,
      doc_id: r.doc_id,
      block_index: r.block_index,
      speaker: r.speaker,
      is_principal: Boolean(r.is_principal),
      text: r.text,
      scene: r.scene || "",
      score: r.score,
      doc_title: r.doc_title,
      date: r.date,
      year: r.year,
      section: r.section,
      text_type: r.text_type,
      source_url: r.source_url,
      idea_slugs: safeParseJsonArray(r.idea_slugs_json),
    }));

    return {
      query: q,
      ftsQuery,
      total: Number(countRow?.cnt || 0),
      limit: safeLimit,
      offset: safeOffset,
      results: this._enrichPassagesWithVi(results),
    };
  }

  getModelPassages({ archive, slug, limit = 18, offset = 0 }) {
    if (!VALID_ARCHIVES.has(archive) || !SAFE_ID_RE.test(slug || "")) {
      return null;
    }
    const safeLimit = Math.min(Math.max(1, Number(limit) || 18), 50);
    const safeOffset = Math.max(0, Number(offset) || 0);
    const likePattern = `%"${slug}"%`;

    const countRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM passages p
         WHERE p.archive = ? AND p.is_principal = 1 AND p.idea_slugs_json LIKE ?`
      )
      .get(archive, likePattern);

    const rows = this.db
      .prepare(
        `SELECT
           p.archive, p.doc_id, p.block_index, p.speaker, p.text, p.scene, p.score,
           p.idea_slugs_json, p.people_slugs_json,
           d.title AS doc_title, d.date, d.year, d.section, d.text_type, d.source_url
         FROM passages p
         JOIN documents d ON d.archive = p.archive AND d.id = p.doc_id
         WHERE p.archive = ? AND p.is_principal = 1 AND p.idea_slugs_json LIKE ?
         ORDER BY COALESCE(p.score, 0) DESC, d.year ASC
         LIMIT ? OFFSET ?`
      )
      .all(archive, likePattern, safeLimit, safeOffset);

    // Filter exact JSON membership to prevent substring false positives
    const filtered = rows
      .filter((r) => safeParseJsonArray(r.idea_slugs_json).includes(slug))
      .map((r) => ({
        archive: r.archive,
        doc_id: r.doc_id,
        block_index: r.block_index,
        speaker: r.speaker,
        text: r.text,
        scene: r.scene || "",
        score: r.score,
        doc_title: r.doc_title,
        date: r.date,
        year: r.year,
        section: r.section,
        text_type: r.text_type,
        source_url: r.source_url,
      }));

    return {
      archive,
      slug,
      total: Number(countRow?.cnt || 0),
      results: this._enrichPassagesWithVi(filtered),
    };
  }

  getPersonPassages({ archive, slug, limit = 18, offset = 0 }) {
    if (!VALID_ARCHIVES.has(archive) || !SAFE_ID_RE.test(slug || "")) {
      return null;
    }
    const safeLimit = Math.min(Math.max(1, Number(limit) || 18), 50);
    const safeOffset = Math.max(0, Number(offset) || 0);
    const likePattern = `%"${slug}"%`;

    const countRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM passages p
         WHERE p.archive = ? AND p.is_principal = 1 AND p.people_slugs_json LIKE ?`
      )
      .get(archive, likePattern);

    const rows = this.db
      .prepare(
        `SELECT
           p.archive, p.doc_id, p.block_index, p.speaker, p.text, p.scene, p.score,
           p.people_slugs_json,
           d.title AS doc_title, d.date, d.year, d.section, d.text_type, d.source_url
         FROM passages p
         JOIN documents d ON d.archive = p.archive AND d.id = p.doc_id
         WHERE p.archive = ? AND p.is_principal = 1 AND p.people_slugs_json LIKE ?
         ORDER BY COALESCE(p.score, 0) DESC, d.year ASC
         LIMIT ? OFFSET ?`
      )
      .all(archive, likePattern, safeLimit, safeOffset);

    const filtered = rows
      .filter((r) => safeParseJsonArray(r.people_slugs_json).includes(slug))
      .map((r) => ({
        archive: r.archive,
        doc_id: r.doc_id,
        block_index: r.block_index,
        speaker: r.speaker,
        text: r.text,
        scene: r.scene || "",
        score: r.score,
        doc_title: r.doc_title,
        date: r.date,
        year: r.year,
        section: r.section,
        text_type: r.text_type,
        source_url: r.source_url,
      }));

    return {
      archive,
      slug,
      total: Number(countRow?.cnt || 0),
      results: this._enrichPassagesWithVi(filtered),
    };
  }

  getDocument({ archive, id }) {
    if (!VALID_ARCHIVES.has(archive) || !SAFE_ID_RE.test(id || "")) {
      return null;
    }
    const row = this.db
      .prepare(
        `SELECT archive, id, title, date, year, section, section_name, category,
                venue, text_type, completeness, words, mwords, np, source, source_url, notes
         FROM documents
         WHERE archive = ? AND id = ?`
      )
      .get(archive, id);
    if (!row) return null;

    const baseDir = path.resolve(this.siteMirrorDir, archive, "data", "doc");
    const docPath = path.resolve(baseDir, `${id}.json`);
    if (!docPath.startsWith(baseDir + path.sep) || !fs.existsSync(docPath)) {
      return null;
    }
    const rawDoc = JSON.parse(fs.readFileSync(docPath, "utf8"));
    const blocks = Array.isArray(rawDoc.blocks) ? rawDoc.blocks : [];

    let metaVi = null;
    let blocksVi = null;
    try {
      metaVi = this.db
        .prepare("SELECT title_vi, translated_blocks, total_blocks FROM doc_meta_vi WHERE archive = ? AND doc_id = ?")
        .get(archive, id) || null;
      const viRows = this.db
        .prepare("SELECT chunk FROM doc_chunks_vi WHERE archive = ? AND doc_id = ? ORDER BY chunk_idx ASC")
        .all(archive, id);
      if (viRows && viRows.length) {
        blocksVi = safeParseJsonArray(viRows.map((r) => r.chunk).join(""));
      }
    } catch {
      metaVi = null;
      blocksVi = null;
    }

    const nonEmptyCount = blocks.filter((b) => Array.isArray(b) && b.length >= 4 && String(b[2] || "").trim()).length;
    const translatedCount = Array.isArray(blocksVi)
      ? blocksVi.filter((v) => typeof v === "string" && v.trim()).length
      : Number(metaVi?.translated_blocks || 0);
    const totalBlocks = Number(metaVi?.total_blocks || nonEmptyCount);
    const status = translatedCount <= 0 ? "none" : translatedCount >= nonEmptyCount ? "full" : "partial";

    return {
      meta: { ...row, title_vi: metaVi?.title_vi || null },
      speakers: this.speakersByArchive[archive] || [],
      blocks,
      blocks_vi: blocksVi,
      translation: {
        status,
        translatedBlocks: translatedCount,
        totalBlocks,
      },
    };
  }

  getLibrary({ archive = "all", section = "", q = "", year = null, limit = 40, offset = 0 }) {
    const safeLimit = Math.min(Math.max(1, Number(limit) || 40), 100);
    const safeOffset = Math.max(0, Number(offset) || 0);
    const where = ["1=1"];
    const params = [];

    if (VALID_ARCHIVES.has(archive)) {
      where.push("d.archive = ?");
      params.push(archive);
    }
    if (section && SAFE_ID_RE.test(section)) {
      where.push("d.section = ?");
      params.push(section);
    }
    if (Number.isInteger(year) && year >= 1900 && year <= 2100) {
      where.push("d.year = ?");
      params.push(year);
    }
    const qClean = String(q || "").trim();
    if (qClean) {
      where.push("(d.title LIKE ? OR d.venue LIKE ? OR d.source LIKE ? OR COALESCE(v.title_vi, '') LIKE ?)");
      const pat = `%${qClean}%`;
      params.push(pat, pat, pat, pat);
    }

    const whereSql = where.join(" AND ");
    const countRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM documents d
         LEFT JOIN doc_meta_vi v ON v.archive = d.archive AND v.doc_id = d.id
         WHERE ${whereSql}`
      )
      .get(...params);

    const rows = this.db
      .prepare(
        `SELECT d.archive, d.id, d.title, d.date, d.year, d.section, d.section_name, d.category,
                d.venue, d.text_type, d.completeness, d.words, d.mwords, d.np, d.source_url,
                v.title_vi, COALESCE(v.translated_blocks, 0) AS translated_blocks, COALESCE(v.total_blocks, 0) AS total_blocks
         FROM documents d
         LEFT JOIN doc_meta_vi v ON v.archive = d.archive AND v.doc_id = d.id
         WHERE ${whereSql}
         ORDER BY d.year DESC, d.date DESC, d.title ASC
         LIMIT ? OFFSET ?`
      )
      .all(...params, safeLimit, safeOffset);

    return {
      total: Number(countRow?.cnt || 0),
      limit: safeLimit,
      offset: safeOffset,
      items: rows,
    };
  }

  smartBilingualAnswer({ question, lang = "both" }) {
    const qRaw = String(question || "").trim().slice(0, 400);
    const qLow = normalizeText(qRaw);
    const qNoDia = stripViDiacritics(qRaw);
    const tokens = (qNoDia.match(/[a-z0-9]+/g) || []).filter((t) => t.length >= 2);
    const stopWords = new Set([
      "la", "gi", "cua", "va", "co", "khong", "nhu", "the", "nao", "lam", "sao", "de",
      "trong", "cho", "khi", "voi", "mot", "nhung", "cac", "nay", "kia", "that", "what",
      "how", "why", "who", "when", "where", "should", "would", "could", "can", "about",
      "with", "from", "into", "over", "their", "your", "this", "that", "have", "does",
      "munger", "buffett", "charlie", "warren", "toi", "minh", "ban", "anh", "em", "nen",
      "noi", "day", "hoc", "hoi", "muon", "duoc", "nguoi", "chuyen", "viec",
    ]);
    const meaningfulTokens = tokens.filter((t) => !stopWords.has(t));

    if (!this.knowledge) {
      const ftsHits = this.searchArchive({ q: qRaw, scope: "principal", limit: 10 }).results;
      return {
        mode: "smart",
        lang,
        question: qRaw,
        matchedPillars: [],
        matchedModels: [],
        matchedPlaybooks: [],
        matchedGlossary: [],
        mungerPerspective: { curatedQuotes: [], archiveCitations: ftsHits.filter((r) => r.archive === "munger").slice(0, 4) },
        buffettPerspective: { curatedQuotes: [], archiveCitations: ftsHits.filter((r) => r.archive === "buffett").slice(0, 4) },
        actionStepsVi: [],
        actionStepsEn: [],
        archiveHits: ftsHits,
        ftsTermsUsed: [],
      };
    }

    const conceptScores = new Map();
    const ideaScores = new Map();
    const pillarScores = new Map();
    const ftsSeedTerms = [];

    const addIdeaScore = (key, pts) => {
      if (this.ideaByKey.has(key)) {
        ideaScores.set(key, (ideaScores.get(key) || 0) + pts);
      }
    };

    // 1. Score vi_en_concepts
    for (const c of this.knowledge.vi_en_concepts || []) {
      let score = 0;
      const labelNo = stripViDiacritics(c.label_vi);
      if (qNoDia.includes(labelNo) && labelNo.length >= 4) score += 10;
      for (const term of c.vi_terms || []) {
        const tn = stripViDiacritics(term);
        if (!tn) continue;
        if (qNoDia.includes(tn)) {
          score += tn.includes(" ") ? 8 : 4;
        } else {
          const tWords = tn.split(/\s+/).filter((w) => w.length >= 3 && !stopWords.has(w));
          if (tWords.length >= 2) {
            const matched = tWords.filter((w) => meaningfulTokens.includes(w)).length;
            if (matched === tWords.length) score += 6;
            else if (matched >= 1 && tWords.length <= 3) score += 2;
          }
        }
      }
      if (score > 0) {
        conceptScores.set(c.id, score);
        for (const ik of c.idea_keys || []) addIdeaScore(ik, score * 1.3);
        for (const pid of c.pillar_ids || []) {
          pillarScores.set(pid, (pillarScores.get(pid) || 0) + score);
        }
        for (const et of c.en_fts_terms || []) ftsSeedTerms.push({ term: et, score });
      }
    }

    // 2. Score all 153 ideas directly (VI + EN + keywords)
    for (const it of this.knowledge.ideas || []) {
      let score = 0;
      const nVi = stripViDiacritics(it.name_vi);
      const nEn = normalizeText(it.name_en);
      if (nVi && qNoDia.includes(nVi)) score += 14;
      if (nEn && qLow.includes(nEn)) score += 14;

      for (const kw of it.vi_keywords || []) {
        const kn = stripViDiacritics(kw);
        if (!kn || kn.length < 3) continue;
        if (qNoDia.includes(kn)) score += kn.includes(" ") ? 7 : 3;
      }

      const hay = stripViDiacritics(
        `${it.name_vi} ${it.name_en} ${it.desc_vi} ${it.desc_en} ${it.simple_explainer_vi}`
      );
      for (const tok of meaningfulTokens) {
        if (tok.length >= 3 && hay.includes(tok)) {
          score += 1.2;
        }
      }
      if (score > 1.5) addIdeaScore(it.key, score);
    }

    // 3. Score glossary terms
    const glossaryMatches = [];
    for (const g of this.knowledge.glossary || []) {
      let score = 0;
      const gVi = stripViDiacritics(g.term_vi);
      const gEn = normalizeText(g.term_en);
      if (gVi && qNoDia.includes(gVi)) score += 12;
      if (gEn && qLow.includes(gEn)) score += 12;
      const hay = stripViDiacritics(`${g.term_vi} ${g.term_en} ${g.short_def_vi}`);
      for (const tok of meaningfulTokens) {
        if (tok.length >= 3 && hay.includes(tok)) score += 1.4;
      }
      if (score >= 4) {
        glossaryMatches.push({ item: g, score });
        for (const ik of g.related_idea_keys || []) addIdeaScore(ik, score * 0.7);
      }
    }
    glossaryMatches.sort((a, b) => b.score - a.score);

    // 4. Score playbooks
    const playbookMatches = [];
    for (const pb of this.knowledge.playbooks || []) {
      let score = 0;
      const hay = stripViDiacritics(
        `${pb.title_vi} ${pb.title_en} ${pb.subtitle_vi} ${pb.audience_vi}`
      );
      for (const tok of meaningfulTokens) {
        if (tok.length >= 3 && hay.includes(tok)) score += 2;
      }
      for (const st of pb.steps || []) {
        for (const ik of st.idea_keys || []) {
          if (ideaScores.get(ik)) score += Math.min(ideaScores.get(ik), 8) * 0.4;
        }
      }
      if (score >= 3) playbookMatches.push({ item: pb, score });
    }
    playbookMatches.sort((a, b) => b.score - a.score);

    // Rank ideas & ensure balance between Munger & Buffett when both score well
    const rankedIdeas = [...ideaScores.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([key, score]) => ({ ...this.ideaByKey.get(key), _score: Number(score.toFixed(1)) }));

    const matchedModels = rankedIdeas.slice(0, 6);
    for (const m of matchedModels) {
      pillarScores.set(m.pillar, (pillarScores.get(m.pillar) || 0) + m._score * 0.8);
    }

    const matchedPillars = [...pillarScores.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([pid]) => this.pillarById.get(pid))
      .filter(Boolean);

    // Collect curated bilingual quotes for Munger & Buffett
    const mungerQuoteMap = new Map();
    const buffettQuoteMap = new Map();
    for (const m of matchedModels) {
      for (const q of this.quotesByIdeaKey.get(m.key) || []) {
        if (q.archive === "munger" && !mungerQuoteMap.has(q.id)) mungerQuoteMap.set(q.id, q);
        if (q.archive === "buffett" && !buffettQuoteMap.has(q.id)) buffettQuoteMap.set(q.id, q);
      }
    }

    // Build FTS5 expanded query from concepts + matched model English names + user ASCII words
    ftsSeedTerms.sort((a, b) => b.score - a.score);
    const expandedTerms = ftsSeedTerms.slice(0, 6).map((x) => x.term);
    for (const m of matchedModels.slice(0, 3)) {
      expandedTerms.push(m.name_en.replace(/\(.*?\)/g, "").trim());
    }
    const rawAsciiWords = (qRaw.match(/\b[A-Za-z]{3,30}\b/g) || []).filter(
      (w) => !stopWords.has(w.toLowerCase())
    );
    for (const w of rawAsciiWords.slice(0, 4)) expandedTerms.push(w);

    const orFts = buildSafeFtsOrFromTerms(expandedTerms);
    let archiveHits = [];
    let mungerCitations = [];
    let buffettCitations = [];

    if (orFts) {
      const fetchByArch = (arch, lim) => {
        try {
          return this.db
            .prepare(
              `SELECT
                 p.archive, p.doc_id, p.block_index, p.speaker, p.text, p.scene, p.score,
                 d.title AS doc_title, d.date, d.year, d.source_url,
                 bm25(passages_fts) AS rank
               FROM passages_fts
               JOIN passages p ON p.id = passages_fts.rowid
               JOIN documents d ON d.archive = p.archive AND d.id = p.doc_id
               WHERE passages_fts MATCH ? AND p.archive = ? AND p.is_principal = 1
                 AND length(p.text) BETWEEN 90 AND 900
               ORDER BY rank ASC, COALESCE(p.score, 0) DESC
               LIMIT ?`
            )
            .all(orFts, arch, lim);
        } catch {
          return [];
        }
      };
      mungerCitations = fetchByArch("munger", 4);
      buffettCitations = fetchByArch("buffett", 4);
      const enrichedAll = this._enrichPassagesWithVi([...mungerCitations, ...buffettCitations]);
      const mLen = mungerCitations.length;
      mungerCitations = enrichedAll.slice(0, mLen);
      buffettCitations = enrichedAll.slice(mLen);
      archiveHits = enrichedAll;
    } else {
      archiveHits = this.searchArchive({ q: qRaw, scope: "principal", limit: 8 }).results;
      mungerCitations = archiveHits.filter((r) => r.archive === "munger").slice(0, 4);
      buffettCitations = archiveHits.filter((r) => r.archive === "buffett").slice(0, 4);
    }

    // Synthesize actionable steps from top matched models
    const actionStepsVi = [];
    const actionStepsEn = [];
    for (const m of matchedModels.slice(0, 3)) {
      if (m.life_application_vi?.[0]) {
        actionStepsVi.push({
          modelKey: m.key,
          modelNameVi: m.name_vi,
          archive: m.archive,
          text: m.life_application_vi[0],
        });
      }
      if (m.life_application_en?.[0]) {
        actionStepsEn.push({
          modelKey: m.key,
          modelNameEn: m.name_en,
          archive: m.archive,
          text: m.life_application_en[0],
        });
      }
    }

    return {
      mode: "smart",
      lang,
      question: qRaw,
      matchedPillars,
      matchedModels,
      matchedPlaybooks: playbookMatches.slice(0, 2).map((x) => x.item),
      matchedGlossary: glossaryMatches.slice(0, 4).map((x) => x.item),
      mungerPerspective: {
        curatedQuotes: [...mungerQuoteMap.values()].slice(0, 4),
        archiveCitations: mungerCitations,
      },
      buffettPerspective: {
        curatedQuotes: [...buffettQuoteMap.values()].slice(0, 4),
        archiveCitations: buffettCitations,
      },
      actionStepsVi,
      actionStepsEn,
      archiveHits,
      ftsTermsUsed: [...new Set(expandedTerms)].slice(0, 10),
    };
  }
}

function extractPassageVi(blocks, blocksVi, blockIndex, passageText) {
  if (!Array.isArray(blocks) || !Array.isArray(blocksVi)) return null;
  if (!Number.isInteger(blockIndex) || blockIndex < 0 || blockIndex >= blocks.length) return null;
  const normTarget = String(passageText || "").replace(/\s+/g, " ").trim();
  const accEn = [];
  const accVi = [];
  for (let j = blockIndex; j < blocks.length && j - blockIndex < 15; j += 1) {
    const blk = blocks[j];
    const enPart = Array.isArray(blk) && blk.length > 2 ? String(blk[2] || "").replace(/\s+/g, " ").trim() : "";
    if (enPart) {
      accEn.push(enPart);
      if (typeof blocksVi[j] === "string" && blocksVi[j].trim()) {
        accVi.push(blocksVi[j].trim());
      }
    }
    const joined = accEn.join(" ");
    if (joined === normTarget || joined.length >= Math.max(1, normTarget.length - 2)) break;
  }
  return accVi.length ? accVi.join(" ") : null;
}

function safeParseJsonArray(raw) {
  try {
    const val = JSON.parse(raw || "[]");
    return Array.isArray(val) ? val : [];
  } catch {
    return [];
  }
}
