"""Rolling, resumable, cross-archive deduplicated Vietnamese translation workflow.

Uses Antigravity's built-in `run_workflow` with explicit `model='pro'` (ZERO external API calls).
Translates 100% of blocks (all speakers, headings, lists, notes, tables) into natural editorial
Vietnamese matching Poor Charlie's Almanack / Berkshire Hathaway Letters terminology.

Checkpoints every completed chunk immediately into scripts/doc_translations/cache.sqlite
keyed by sha256(text.strip())[:16], so duplicate blocks shared across archives (23.4%)
are translated ONCE and reused everywhere automatically.

Args (JSON dict):
  wave: "1A" | "1B" | "2" | "3"  (default "1A")
  max_docs: int                   (default 20)
  max_chunks: int                 (default 140)
  concurrency: int                (default 6)
  only_section: str | None        (optional exact section filter, e.g. "03-shareholder-letters")
  only_doc_ids: list[str] | None  (optional exact list of doc_ids)
  model: str                      (default "pro")
"""

import asyncio
import hashlib
import json
import pathlib
import sqlite3
import time

ROOT = pathlib.Path(
    "/Users/tranhaibang/.gemini/antigravity/scratch/advantageous-divergence-archive"
).resolve()
ARCHIVE_DB = ROOT / "exports" / "archive.sqlite"
SITE_DIR = ROOT / "site"
CACHE_DB = ROOT / "scripts" / "doc_translations" / "cache.sqlite"

GLOSSARY = """SHARED VIETNAMESE TERMINOLOGY GLOSSARY (use these EXACT standard translations consistently):
- Circle of Competence -> Vòng tròn Năng lực
- Economic Moat / Moats -> Con hào Kinh tế
- Margin of Safety -> Biên an toàn
- Inversion -> Tư duy Đảo ngược
- Lollapalooza Effect -> Hiệu ứng Lollapalooza
- Mr. Market -> Ngài Thị trường (Mr. Market)
- Intrinsic Value -> Giá trị Nội tại
- Owner Earnings -> Lợi nhuận thực của Chủ sở hữu (Owner Earnings)
- Insurance Float -> Nguồn tiền nổi Bảo hiểm (Insurance Float)
- Ovarian Lottery -> Xổ số Buồng trứng (Ovarian Lottery)
- Inner Scorecard -> Bảng điểm Nội tâm (Inner Scorecard)
- Deprival Superreaction -> Phản ứng Thái quá khi Mất mát
- Man with a Hammer -> Người cầm Búa (Thiên kiến nghề nghiệp)
- Too-Hard Pile -> Chồng hồ sơ "Quá khó"
- Institutional Imperative -> Mệnh lệnh Thể chế
- Capital Allocation -> Phân bổ Vốn
- Compounding -> Lãi kép
- Opportunity Cost -> Chi phí Cơ hội
- Second-Order Effects -> Hệ quả Bậc hai
- Social Proof -> Bằng chứng Xã hội
- Incentives -> Động cơ Khuyến khích
- Return on Incremental Capital -> Tỷ suất sinh lời trên Vốn tăng thêm (ROIC tăng thêm)
- Look-Through Earnings -> Lợi nhuận Xuyên thấu (Look-Through Earnings)
- Deserved Trust -> Niềm tin Xứng đáng
- Latticework of Mental Models -> Mạng lưới Mô hình Tư duy
- Pari-Mutuel Betting -> Hệ thống Cược Pari-Mutuel
"""

WAVE_SECTIONS = {
    "1A": {
        "03-shareholder-letters",
        "02-partnership",
        "03-wesco-letters",
        "02-blue-chip-stamps",
        "01-wheeler-munger-partnership",
    },
    "1B": {
        "07-speeches",
        "07-speeches-and-talks",
        "08-essays",
        "08-writings",
        "05-special-communications",
        "12-correspondence",
        "01-early-writings",
        "06-corporate",
    },
    "2": {
        "04-annual-meetings",
        "05-berkshire-meetings",
        "04-wesco-meetings",
        "06-daily-journal",
    },
    "3": {
        "09-interviews",
        "10-outstanding-investor-digest",
        "11-testimony",
        "11-testimony-and-filings",
    },
}

CHUNK_SCHEMA = {
    "type": "object",
    "properties": {
        "items": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "i": {"type": "integer"},
                    "vi": {"type": "string"},
                },
                "required": ["i", "vi"],
            },
        }
    },
    "required": ["items"],
}

TITLE_SCHEMA = {
    "type": "object",
    "properties": {
        "items": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "key": {"type": "string"},
                    "title_vi": {"type": "string"},
                },
                "required": ["key", "title_vi"],
            },
        }
    },
    "required": ["items"],
}


def text_hash(txt):
    return hashlib.sha256(txt.strip().encode("utf-8")).hexdigest()[:16]


def doc_priority(archive, section, year):
    sub_ord = 5
    if archive == "buffett" and section == "03-shareholder-letters":
        sub_ord = 0
    elif archive == "munger" and section == "03-wesco-letters":
        sub_ord = 1
    elif archive == "buffett" and section == "02-partnership":
        sub_ord = 2
    elif archive == "munger" and section == "02-blue-chip-stamps":
        sub_ord = 3
    elif archive == "munger" and section == "01-wheeler-munger-partnership":
        sub_ord = 4
    elif archive == "munger" and section in {"07-speeches-and-talks", "08-writings"}:
        sub_ord = 1
    elif archive == "buffett" and section in {"08-essays", "07-speeches"}:
        sub_ord = 2
    return (sub_ord, -(int(year or 0)), 0 if archive == "buffett" else 1)


def open_cache():
    CACHE_DB.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(CACHE_DB), timeout=60.0)
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute("PRAGMA busy_timeout=60000;")
    conn.execute("PRAGMA synchronous=NORMAL;")
    conn.execute(
        """CREATE TABLE IF NOT EXISTS block_cache (
            text_hash TEXT PRIMARY KEY,
            text_vi TEXT NOT NULL,
            model TEXT NOT NULL,
            updated_at INTEGER NOT NULL
        )"""
    )
    conn.execute(
        """CREATE TABLE IF NOT EXISTS title_cache (
            archive TEXT NOT NULL,
            doc_id TEXT NOT NULL,
            title_vi TEXT NOT NULL,
            model TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (archive, doc_id)
        )"""
    )
    conn.commit()
    return conn


def load_doc_blocks(archive, doc_id):
    p = SITE_DIR / archive / "data" / "doc" / f"{doc_id}.json"
    return json.loads(p.read_text(encoding="utf-8")).get("blocks", [])


def write_rows_with_retry(conn, sql, rows, max_attempts=8):
    for attempt in range(1, max_attempts + 1):
        try:
            conn.executemany(sql, rows)
            conn.commit()
            return
        except sqlite3.OperationalError as err:
            if "locked" not in str(err).lower() and "busy" not in str(err).lower():
                raise
            if attempt == max_attempts:
                raise
            time.sleep(0.15 * attempt)


def build_prompt(doc_title, author_label, items_payload):
    return f"""Translate the following English archival document segments from "{doc_title}" ({author_label}) into natural, accurate, lucid Vietnamese suitable for a scholarly bilingual reading edition (Poor Charlie's Almanack / Berkshire Hathaway Letters style).

RULES:
1. Return EVERY single item in the input array with the EXACT same integer `i` and a faithful, complete Vietnamese translation `vi`. Do NOT skip, merge, summarize, or omit any segment.
2. Keep proper names, company names, ticker symbols, dates, exact dollar/percentage figures, and Markdown syntax (`**bold**`, `*italic*`, bullet/numbered line breaks, pipe table `| ... |` separators) intact. For Markdown pipe tables, translate headers/labels accurately while preserving every numeric cell and column count verbatim.
3. For standalone headings, translate concisely as crisp Vietnamese headings. For short salutations/signatures (e.g., "Dear Shareholders," / "Warren E. Buffett"), translate naturally ("Kính gửi các Cổ đông," / keep author name).
4. For Q&A dialogue, translate every speaker's words naturally with respectful Vietnamese pronouns suitable for Warren Buffett, Charlie Munger, shareholders, and interviewers.
5. Do NOT emit raw HTML tags or wrap the answer in commentary. Call `finish` with `{{"items": [{{"i": ..., "vi": "..."}}, ...]}}`.

{GLOSSARY}

INPUT SEGMENTS (JSON):
{json.dumps(items_payload, ensure_ascii=False)}"""


# ---- Workflow entry point ----
wave = str(args.get("wave", "1A"))
max_docs = int(args.get("max_docs", 20))
max_chunks = int(args.get("max_chunks", 140))
concurrency = int(args.get("concurrency", 6))
only_section = args.get("only_section")
only_sections = args.get("only_sections")
skip_first_docs = int(args.get("skip_first_docs", 0))
only_doc_ids = set(args.get("only_doc_ids") or [])
model_tier = str(args.get("model", "pro"))

phase(f"Plan Wave {wave} Translation Batch")
arch_conn = sqlite3.connect(f"file:{ARCHIVE_DB}?mode=ro", uri=True)
cache_conn = open_cache()
cached_hashes = {r[0] for r in cache_conn.execute("SELECT text_hash FROM block_cache").fetchall()}
cached_titles = {(r[0], r[1]) for r in cache_conn.execute("SELECT archive, doc_id FROM title_cache").fetchall()}

if only_sections:
    target_sections = set(only_sections)
elif only_section:
    target_sections = {only_section}
else:
    target_sections = WAVE_SECTIONS[wave]
rows = arch_conn.execute(
    "SELECT archive, id, title, year, section, words FROM documents"
).fetchall()
candidates = []
for archive, doc_id, title, year, section, words in rows:
    if only_doc_ids:
        if doc_id not in only_doc_ids:
            continue
    elif section not in target_sections:
        continue
    candidates.append({
        "archive": archive,
        "doc_id": doc_id,
        "title": title or doc_id,
        "year": year,
        "section": section,
        "words": int(words or 0),
    })
candidates.sort(key=lambda d: doc_priority(d["archive"], d["section"], d["year"]) + (d["doc_id"],))
if skip_first_docs > 0:
    candidates = candidates[skip_first_docs:]

chunks = []
docs_selected = []
titles_missing = []
seen_in_plan = set(cached_hashes)

for doc in candidates:
    if len(docs_selected) >= max_docs or len(chunks) >= max_chunks:
        break
    blocks = load_doc_blocks(doc["archive"], doc["doc_id"])
    missing = []
    for idx, b in enumerate(blocks):
        if not isinstance(b, list) or len(b) < 4:
            continue
        btype, _, raw_txt, _ = b[0], b[1], str(b[2] or "").strip(), b[3]
        if not raw_txt:
            continue
        h = text_hash(raw_txt)
        if h in seen_in_plan:
            continue
        seen_in_plan.add(h)
        missing.append({"i": idx, "t": btype, "en": raw_txt, "h": h})

    if not missing and (doc["archive"], doc["doc_id"]) in cached_titles:
        continue

    docs_selected.append(doc)
    if (doc["archive"], doc["doc_id"]) not in cached_titles:
        titles_missing.append(doc)

    cur_items = []
    cur_words = 0
    for m in missing:
        wc = len(m["en"].split())
        # Keep tables or huge single paragraphs isolated so output never truncates
        max_w = 1800
        max_n = 35
        if cur_items and (cur_words + wc > max_w or len(cur_items) >= max_n):
            chunks.append({
                "archive": doc["archive"],
                "doc_id": doc["doc_id"],
                "title": doc["title"],
                "year": doc["year"],
                "items": cur_items,
                "words": cur_words,
            })
            cur_items = []
            cur_words = 0
            if len(chunks) >= max_chunks:
                break
        cur_items.append(m)
        cur_words += wc
    if cur_items and len(chunks) < max_chunks:
        chunks.append({
            "archive": doc["archive"],
            "doc_id": doc["doc_id"],
            "title": doc["title"],
            "year": doc["year"],
            "items": cur_items,
            "words": cur_words,
        })

arch_conn.close()
total_plan_words = sum(c["words"] for c in chunks)
total_plan_blocks = sum(len(c["items"]) for c in chunks)
log(
    f"Wave {wave} batch ready: docs={len(docs_selected)}, chunks={len(chunks)}, "
    f"unique_blocks={total_plan_blocks:,}, unique_words={total_plan_words:,}, "
    f"titles_needed={len(titles_missing)}, model={model_tier}, concurrency={concurrency}"
)

if not chunks and not titles_missing:
    log(f"Wave {wave} is already 100% translated!")
    result_summary = {"wave": wave, "docs": 0, "chunks_ok": 0, "chunks_failed": 0, "blocks_saved": 0, "titles_saved": 0}
else:
    phase(f"Translate {len(titles_missing)} Titles & {len(chunks)} Chunks ({model_tier})")
    sem = asyncio.Semaphore(concurrency)
    stats = {"chunks_ok": 0, "chunks_failed": 0, "blocks_saved": 0, "titles_saved": 0, "errors": []}

    async def translate_title_batch(batch):
        async with sem:
            payload = [{"key": f"{d['archive']}:{d['doc_id']}", "title_en": d["title"]} for d in batch]
            prompt = f"""Translate these archival document titles into crisp, natural Vietnamese titles matching Poor Charlie's Almanack / Berkshire Letters style. Preserve exact years (do NOT duplicate years) and proper names. Call `finish` with `{{"items": [{{"key": "...", "title_vi": "..."}}, ...]}}`.

{GLOSSARY}

INPUT:
{json.dumps(payload, ensure_ascii=False)}"""
            res = await agent(prompt, schema=TITLE_SCHEMA, role=f"Titles ({len(batch)})", model=model_tier)
            now = int(time.time())
            title_rows = []
            for it in (res.get("items") or []):
                key = str(it.get("key") or "")
                tvi = str(it.get("title_vi") or "").strip()
                if ":" in key and tvi:
                    arch, did = key.split(":", 1)
                    title_rows.append((arch, did, tvi, model_tier, now))
            if title_rows:
                write_rows_with_retry(
                    cache_conn,
                    "INSERT OR REPLACE INTO title_cache (archive, doc_id, title_vi, model, updated_at) VALUES (?, ?, ?, ?, ?)",
                    title_rows,
                )
            stats["titles_saved"] += len(title_rows)

    async def translate_one_chunk(idx, ch):
        async with sem:
            author_label = "Charlie Munger" if ch["archive"] == "munger" else "Warren Buffett"
            by_i = {m["i"]: m for m in ch["items"]}
            req_payload = [{"i": m["i"], "t": m["t"], "en": m["en"]} for m in ch["items"]]
            role = f"W{wave} c{idx+1}/{len(chunks)} {ch['doc_id'][:22]}"
            res = await agent(
                build_prompt(ch["title"], author_label, req_payload),
                schema=CHUNK_SCHEMA,
                role=role,
                model=model_tier,
            )
            got = {}
            for row in (res.get("items") or []):
                ri = row.get("i")
                rvi = str(row.get("vi") or "").strip()
                if ri in by_i and rvi:
                    got[ri] = rvi

            missing_idx = [i for i in by_i if i not in got]
            if missing_idx:
                retry_payload = [{"i": i, "t": by_i[i]["t"], "en": by_i[i]["en"]} for i in missing_idx]
                retry_res = await agent(
                    build_prompt(ch["title"], author_label, retry_payload),
                    schema=CHUNK_SCHEMA,
                    role=f"Retry {role} ({len(missing_idx)})",
                    model=model_tier,
                )
                for row in (retry_res.get("items") or []):
                    ri = row.get("i")
                    rvi = str(row.get("vi") or "").strip()
                    if ri in by_i and rvi:
                        got[ri] = rvi

            now = int(time.time())
            block_rows = [(by_i[ri]["h"], rvi, model_tier, now) for ri, rvi in got.items()]
            if block_rows:
                write_rows_with_retry(
                    cache_conn,
                    "INSERT OR REPLACE INTO block_cache (text_hash, text_vi, model, updated_at) VALUES (?, ?, ?, ?)",
                    block_rows,
                )
            saved = len(block_rows)
            stats["blocks_saved"] += saved
            still_missing = len(by_i) - len(got)
            if still_missing == 0:
                stats["chunks_ok"] += 1
            else:
                stats["chunks_failed"] += 1
                stats["errors"].append(f"{ch['doc_id']} missing {still_missing}/{len(by_i)}")
            log(f"Chunk {idx+1}/{len(chunks)} {ch['doc_id']} ({ch['words']}w): saved {saved}/{len(by_i)} blocks")

    tasks = []
    for tb_i in range(0, len(titles_missing), 40):
        tasks.append(translate_title_batch(titles_missing[tb_i : tb_i + 40]))
    for ci, ch in enumerate(chunks):
        tasks.append(translate_one_chunk(ci, ch))

    outcomes = await asyncio.gather(*tasks, return_exceptions=True)
    for oi, out in enumerate(outcomes):
        if isinstance(out, BaseException):
            if isinstance(out, (BudgetExceeded, asyncio.CancelledError)):
                raise out
            stats["chunks_failed"] += 1
            err_msg = f"Task {oi}: {type(out).__name__}: {str(out)[:220]}"
            stats["errors"].append(err_msg)
            log("ERROR:", err_msg)

    cache_conn.close()
    result_summary = {
        "wave": wave,
        "docs_touched": len(docs_selected),
        "chunks_total": len(chunks),
        "chunks_ok": stats["chunks_ok"],
        "chunks_failed": stats["chunks_failed"],
        "blocks_saved": stats["blocks_saved"],
        "titles_saved": stats["titles_saved"],
        "errors_sample": stats["errors"][:10],
    }

log("SUMMARY:", json.dumps(result_summary, ensure_ascii=False))
result_summary
