#!/usr/bin/env python3
"""Persistent, deduplicated Vietnamese document translation store & D1 exporter.

Stores translations keyed by sha256(block_text.strip())[:16] in
scripts/doc_translations/cache.sqlite (WAL mode) so identical blocks across
Munger & Buffett archives (40,676 duplicate blocks = 23.4%) are translated ONCE
and reused everywhere automatically.

CLI usage:
  python3 scripts/doc_translation_store.py --init
  python3 scripts/doc_translation_store.py --status
  python3 scripts/doc_translation_store.py --sync-local
  python3 scripts/doc_translation_store.py --export-d1-sql scripts/doc_translations/d1_out [--only-wave 1A]
  python3 scripts/doc_translation_store.py --apply-d1-sql scripts/doc_translations/d1_out
"""

from __future__ import annotations

import argparse
import hashlib
import json
import pathlib
import sqlite3
import subprocess
import time
from typing import Any

ROOT = pathlib.Path(
    "/Users/tranhaibang/.gemini/antigravity/scratch/advantageous-divergence-archive"
).resolve()
ARCHIVE_DB = ROOT / "exports" / "archive.sqlite"
SITE_DIR = ROOT / "site"
KNOWLEDGE_JSON = ROOT / "web" / "data" / "knowledge.json"
CACHE_DIR = ROOT / "scripts" / "doc_translations"
CACHE_DB = CACHE_DIR / "cache.sqlite"
WEB_DIR = ROOT / "web"

WAVE_1A_SECTIONS = {
    "03-shareholder-letters",
    "02-partnership",
    "03-wesco-letters",
    "02-blue-chip-stamps",
    "01-wheeler-munger-partnership",
}
WAVE_1B_SECTIONS = {
    "07-speeches",
    "07-speeches-and-talks",
    "08-essays",
    "08-writings",
    "05-special-communications",
    "12-correspondence",
    "01-early-writings",
    "06-corporate",
}
WAVE_2_SECTIONS = {
    "04-annual-meetings",
    "05-berkshire-meetings",
    "04-wesco-meetings",
    "06-daily-journal",
}
WAVE_3_SECTIONS = {
    "09-interviews",
    "10-outstanding-investor-digest",
    "11-testimony",
    "11-testimony-and-filings",
}

MAX_CHUNK_UTF8_BYTES = 26_000
MAX_STMT_UTF8_BYTES = 42_000
MAX_FILE_UTF8_BYTES = 3_800_000


def text_hash(txt: str) -> str:
    return hashlib.sha256(txt.strip().encode("utf-8")).hexdigest()[:16]


def wave_of_section(section: str) -> str:
    if section in WAVE_1A_SECTIONS:
        return "1A"
    if section in WAVE_1B_SECTIONS:
        return "1B"
    if section in WAVE_2_SECTIONS:
        return "2"
    return "3"


def doc_priority(archive: str, section: str, year: int | None) -> tuple[int, int, int, int]:
    """Order Buffett Berkshire letters first (newest->oldest), then partnership/Wesco/BlueChip."""
    wave_ord = {"1A": 0, "1B": 1, "2": 2, "3": 3}[wave_of_section(section)]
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
    return (wave_ord, sub_ord, -(int(year or 0)), 0 if archive == "buffett" else 1)


def open_cache() -> sqlite3.Connection:
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(CACHE_DB), timeout=60.0)
    conn.execute("PRAGMA journal_mode=WAL;")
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
    conn.execute(
        """CREATE TABLE IF NOT EXISTS d1_synced (
            archive TEXT NOT NULL,
            doc_id TEXT NOT NULL,
            translated_blocks INTEGER NOT NULL,
            total_blocks INTEGER NOT NULL,
            title_vi TEXT,
            synced_at INTEGER NOT NULL,
            PRIMARY KEY (archive, doc_id)
        )"""
    )
    conn.commit()
    return conn


def ensure_archive_vi_schema(conn: sqlite3.Connection) -> None:
    conn.execute(
        """CREATE TABLE IF NOT EXISTS doc_meta_vi (
            archive TEXT NOT NULL,
            doc_id TEXT NOT NULL,
            title_vi TEXT,
            translated_blocks INTEGER NOT NULL DEFAULT 0,
            total_blocks INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (archive, doc_id)
        )"""
    )
    conn.execute(
        """CREATE TABLE IF NOT EXISTS doc_chunks_vi (
            archive TEXT NOT NULL,
            doc_id TEXT NOT NULL,
            chunk_idx INTEGER NOT NULL,
            chunk TEXT NOT NULL,
            PRIMARY KEY (archive, doc_id, chunk_idx)
        )"""
    )
    conn.commit()


def load_doc_blocks(archive: str, doc_id: str) -> list[list[Any]]:
    p = SITE_DIR / archive / "data" / "doc" / f"{doc_id}.json"
    data = json.loads(p.read_text(encoding="utf-8"))
    blocks = data.get("blocks", []) if isinstance(data, dict) else []
    return blocks if isinstance(blocks, list) else []


def load_all_docs(archive_conn: sqlite3.Connection) -> list[dict[str, Any]]:
    rows = archive_conn.execute(
        "SELECT archive, id, title, date, year, section, section_name, words FROM documents"
    ).fetchall()
    docs = [
        {
            "archive": r[0],
            "doc_id": r[1],
            "title": r[2] or r[1],
            "date": r[3] or "",
            "year": r[4],
            "section": r[5] or "",
            "section_name": r[6] or "",
            "words": int(r[7] or 0),
            "wave": wave_of_section(r[5] or ""),
        }
        for r in rows
    ]
    docs.sort(key=lambda d: doc_priority(d["archive"], d["section"], d["year"]) + (d["doc_id"],))
    return docs


def cmd_init() -> None:
    cache = open_cache()
    arch = sqlite3.connect(str(ARCHIVE_DB))
    ensure_archive_vi_schema(arch)

    now = int(time.time())
    k = json.loads(KNOWLEDGE_JSON.read_text(encoding="utf-8"))
    seeded_blocks = 0
    seeded_titles = 0
    seen_title = set()

    for q in k.get("quotes", []):
        en = str(q.get("text_en") or "").strip()
        vi = str(q.get("text_vi") or "").strip()
        if en and vi:
            # Seed exact block match if block exists verbatim
            h = text_hash(en)
            cur = cache.execute(
                "INSERT OR IGNORE INTO block_cache (text_hash, text_vi, model, updated_at) VALUES (?, ?, ?, ?)",
                (h, vi, "pro-quote-seed", now),
            )
            if cur.rowcount:
                seeded_blocks += 1
        t_vi = str(q.get("doc_title_vi") or "").strip()
        key = (q.get("archive"), q.get("doc_id"))
        if t_vi and key[0] and key[1] and key not in seen_title:
            seen_title.add(key)
            cur = cache.execute(
                "INSERT OR IGNORE INTO title_cache (archive, doc_id, title_vi, model, updated_at) VALUES (?, ?, ?, ?, ?)",
                (key[0], key[1], t_vi, "pro-quote-seed", now),
            )
            if cur.rowcount:
                seeded_titles += 1

    # Also match curated quotes directly against full doc blocks by doc_id + block_index when text matches verbatim
    for q in k.get("quotes", []):
        en = str(q.get("text_en") or "").strip()
        vi = str(q.get("text_vi") or "").strip()
        bi = q.get("block_index")
        if not (en and vi and isinstance(bi, int)):
            continue
        p = SITE_DIR / q["archive"] / "data" / "doc" / f"{q['doc_id']}.json"
        if not p.exists():
            continue
        blocks = json.loads(p.read_text(encoding="utf-8")).get("blocks", [])
        if 0 <= bi < len(blocks) and isinstance(blocks[bi], list) and len(blocks[bi]) >= 4:
            btxt = str(blocks[bi][2] or "").strip()
            if btxt == en:
                h = text_hash(btxt)
                cur = cache.execute(
                    "INSERT OR IGNORE INTO block_cache (text_hash, text_vi, model, updated_at) VALUES (?, ?, ?, ?)",
                    (h, vi, "pro-quote-exact-block", now),
                )
                if cur.rowcount:
                    seeded_blocks += 1

    cache.commit()
    print(f"Initialized {CACHE_DB} | seeded_blocks={seeded_blocks} | seeded_titles={seeded_titles}")
    arch.close()
    cache.close()


def cmd_status() -> None:
    cache = open_cache()
    arch = sqlite3.connect(f"file:{ARCHIVE_DB}?mode=ro", uri=True)
    cached_hashes = {r[0] for r in cache.execute("SELECT text_hash FROM block_cache").fetchall()}
    cached_titles = {(r[0], r[1]) for r in cache.execute("SELECT archive, doc_id FROM title_cache").fetchall()}

    docs = load_all_docs(arch)
    by_wave: dict[str, dict[str, int]] = {}
    all_unique: set[str] = set()
    all_unique_done: set[str] = set()

    for d in docs:
        blocks = load_doc_blocks(d["archive"], d["doc_id"])
        non_empty = 0
        done = 0
        for b in blocks:
            if not isinstance(b, list) or len(b) < 4:
                continue
            txt = str(b[2] or "").strip()
            if not txt:
                continue
            non_empty += 1
            h = text_hash(txt)
            all_unique.add(h)
            if h in cached_hashes:
                done += 1
                all_unique_done.add(h)

        st = by_wave.setdefault(d["wave"], {
            "docs": 0, "full": 0, "partial": 0, "none": 0,
            "blocks": 0, "blocks_done": 0, "titles": 0,
        })
        st["docs"] += 1
        st["blocks"] += non_empty
        st["blocks_done"] += done
        if (d["archive"], d["doc_id"]) in cached_titles:
            st["titles"] += 1
        if non_empty == 0 or done >= non_empty:
            st["full"] += 1
        elif done > 0:
            st["partial"] += 1
        else:
            st["none"] += 1

    print(f"Unique blocks cached: {len(all_unique_done):,} / {len(all_unique):,} ({100*len(all_unique_done)/max(1,len(all_unique)):.2f}%)")
    print(f"Cached titles: {len(cached_titles):,} / {len(docs):,}")
    for w in ["1A", "1B", "2", "3"]:
        st = by_wave.get(w, {})
        if not st:
            continue
        pct = 100 * st["blocks_done"] / max(1, st["blocks"])
        print(
            f"  Wave {w}: full={st['full']:3d}/{st['docs']:3d} | partial={st['partial']:3d} | none={st['none']:3d} "
            f"| blocks={st['blocks_done']:,}/{st['blocks']:,} ({pct:.1f}%) | titles={st['titles']}/{st['docs']}"
        )
    arch.close()
    cache.close()


def chunk_json_utf8(json_str: str, max_bytes: int = MAX_CHUNK_UTF8_BYTES) -> list[str]:
    """Split JSON string into UTF-8-safe chunks each <= max_bytes (never splitting a multi-byte char)."""
    chunks: list[str] = []
    cur: list[str] = []
    cur_bytes = 0
    for ch in json_str:
        cb = len(ch.encode("utf-8"))
        # Account for SQL escaping of single quotes (worst case doubles quote byte)
        eff = cb + (1 if ch == "'" else 0)
        if cur and cur_bytes + eff > max_bytes:
            chunks.append("".join(cur))
            cur = [ch]
            cur_bytes = eff
        else:
            cur.append(ch)
            cur_bytes += eff
    if cur:
        chunks.append("".join(cur))
    return chunks or [""]


def build_doc_vi_payload(
    archive: str,
    doc_id: str,
    block_map: dict[str, str],
    title_map: dict[tuple[str, str], str],
) -> tuple[str | None, int, int, list[str | None]] | None:
    blocks = load_doc_blocks(archive, doc_id)
    arr: list[str | None] = []
    total_non_empty = 0
    translated = 0
    for b in blocks:
        if not isinstance(b, list) or len(b) < 4:
            arr.append(None)
            continue
        txt = str(b[2] or "").strip()
        if not txt:
            arr.append(None)
            continue
        total_non_empty += 1
        vi = block_map.get(text_hash(txt))
        if vi:
            arr.append(vi)
            translated += 1
        else:
            arr.append(None)
    if translated == 0:
        return None
    title_vi = title_map.get((archive, doc_id))
    return (title_vi, translated, total_non_empty, arr)


def sql_str(val: str | None) -> str:
    if val is None:
        return "NULL"
    return "'" + str(val).replace("'", "''") + "'"


def cmd_sync_local() -> None:
    cache = open_cache()
    arch = sqlite3.connect(str(ARCHIVE_DB))
    ensure_archive_vi_schema(arch)

    block_map = dict(cache.execute("SELECT text_hash, text_vi FROM block_cache").fetchall())
    title_map = {(r[0], r[1]): r[2] for r in cache.execute("SELECT archive, doc_id, title_vi FROM title_cache").fetchall()}

    docs = load_all_docs(arch)
    synced = 0
    full_docs = 0
    total_chunks = 0

    for d in docs:
        res = build_doc_vi_payload(d["archive"], d["doc_id"], block_map, title_map)
        if not res:
            continue
        title_vi, translated, total_non_empty, arr = res
        arch.execute("DELETE FROM doc_chunks_vi WHERE archive = ? AND doc_id = ?", (d["archive"], d["doc_id"]))
        arch.execute(
            """INSERT OR REPLACE INTO doc_meta_vi (archive, doc_id, title_vi, translated_blocks, total_blocks)
               VALUES (?, ?, ?, ?, ?)""",
            (d["archive"], d["doc_id"], title_vi, translated, total_non_empty),
        )
        encoded = json.dumps(arr, ensure_ascii=False, separators=(",", ":"))
        chunks = chunk_json_utf8(encoded)
        for idx, ch in enumerate(chunks):
            arch.execute(
                "INSERT INTO doc_chunks_vi (archive, doc_id, chunk_idx, chunk) VALUES (?, ?, ?, ?)",
                (d["archive"], d["doc_id"], idx, ch),
            )
            total_chunks += 1
        synced += 1
        if translated >= total_non_empty:
            full_docs += 1

    arch.commit()
    print(f"Synced local archive.sqlite: docs_with_vi={synced} (full={full_docs}), doc_chunks_vi={total_chunks}")
    arch.close()
    cache.close()


def cmd_export_d1_sql(
    out_dir: pathlib.Path,
    only_wave: str | None = None,
    only_full: bool = False,
    incremental: bool = False,
) -> list[pathlib.Path]:
    out_dir.mkdir(parents=True, exist_ok=True)
    for old in out_dir.glob("*.sql"):
        old.unlink()
    manifest_path = out_dir / "manifest_docs.json"
    if manifest_path.exists():
        manifest_path.unlink()

    cache = open_cache()
    arch = sqlite3.connect(f"file:{ARCHIVE_DB}?mode=ro", uri=True)
    block_map = dict(cache.execute("SELECT text_hash, text_vi FROM block_cache").fetchall())
    title_map = {(r[0], r[1]): r[2] for r in cache.execute("SELECT archive, doc_id, title_vi FROM title_cache").fetchall()}
    synced_map: dict[tuple[str, str], tuple[int, int, str | None]] = {}
    if incremental:
        for r in cache.execute("SELECT archive, doc_id, translated_blocks, total_blocks, title_vi FROM d1_synced").fetchall():
            synced_map[(r[0], r[1])] = (int(r[2]), int(r[3]), r[4])
    docs = load_all_docs(arch)

    schema_file = out_dir / "000_vi_schema.sql"
    schema_file.write_text(
        """CREATE TABLE IF NOT EXISTS doc_meta_vi (
  archive TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  title_vi TEXT,
  translated_blocks INTEGER NOT NULL DEFAULT 0,
  total_blocks INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (archive, doc_id)
);
CREATE TABLE IF NOT EXISTS doc_chunks_vi (
  archive TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  chunk_idx INTEGER NOT NULL,
  chunk TEXT NOT NULL,
  PRIMARY KEY (archive, doc_id, chunk_idx)
);
""",
        encoding="utf-8",
    )

    files: list[pathlib.Path] = [schema_file]
    buf: list[str] = []
    buf_bytes = 0
    file_idx = 1
    exported_docs = 0
    skipped_synced = 0
    exported_chunks = 0
    max_stmt = 0
    manifest_docs: list[dict[str, Any]] = []

    def flush() -> None:
        nonlocal buf, buf_bytes, file_idx
        if not buf:
            return
        fp = out_dir / f"{file_idx:03d}_vi_docs.sql"
        fp.write_text("\n".join(buf) + "\n", encoding="utf-8")
        files.append(fp)
        buf = []
        buf_bytes = 0
        file_idx += 1

    def add_stmt(stmt: str) -> None:
        nonlocal buf_bytes, max_stmt
        sb = len(stmt.encode("utf-8"))
        if sb > max_stmt:
            max_stmt = sb
        if sb > 85_000:
            raise ValueError(f"D1 SQL statement too large ({sb} bytes)")
        if buf and buf_bytes + sb > MAX_FILE_UTF8_BYTES:
            flush()
        buf.append(stmt)
        buf_bytes += sb + 1

    for d in docs:
        if only_wave and d["wave"] != only_wave:
            continue
        res = build_doc_vi_payload(d["archive"], d["doc_id"], block_map, title_map)
        if not res:
            continue
        title_vi, translated, total_non_empty, arr = res
        if only_full and translated < total_non_empty:
            continue
        if incremental and synced_map.get((d["archive"], d["doc_id"])) == (translated, total_non_empty, title_vi):
            skipped_synced += 1
            continue
        a_sql = sql_str(d["archive"])
        id_sql = sql_str(d["doc_id"])
        add_stmt(f"DELETE FROM doc_chunks_vi WHERE archive={a_sql} AND doc_id={id_sql};")
        add_stmt(
            f"INSERT OR REPLACE INTO doc_meta_vi (archive,doc_id,title_vi,translated_blocks,total_blocks) "
            f"VALUES ({a_sql},{id_sql},{sql_str(title_vi)},{translated},{total_non_empty});"
        )
        encoded = json.dumps(arr, ensure_ascii=False, separators=(",", ":"))
        for idx, ch in enumerate(chunk_json_utf8(encoded)):
            add_stmt(
                f"INSERT OR REPLACE INTO doc_chunks_vi (archive,doc_id,chunk_idx,chunk) "
                f"VALUES ({a_sql},{id_sql},{idx},{sql_str(ch)});"
            )
            exported_chunks += 1
        manifest_docs.append({
            "archive": d["archive"],
            "doc_id": d["doc_id"],
            "translated_blocks": translated,
            "total_blocks": total_non_empty,
            "title_vi": title_vi,
        })
        exported_docs += 1

    flush()
    manifest_path.write_text(json.dumps(manifest_docs, ensure_ascii=False), encoding="utf-8")
    print(
        f"Exported D1 SQL to {out_dir}: files={len(files)}, docs={exported_docs} "
        f"(skipped_already_synced={skipped_synced}), chunks={exported_chunks}, max_stmt={max_stmt:,} bytes"
    )
    arch.close()
    cache.close()
    return files


def cmd_apply_d1_sql(sql_dir: pathlib.Path) -> None:
    sql_files = sorted(sql_dir.glob("*.sql"))
    if not sql_files:
        print(f"No .sql files in {sql_dir}")
        return
    for fp in sql_files:
        print(f"Applying {fp.name} ({fp.stat().st_size / 1024:.1f} KB)...")
        proc = subprocess.run(
            [
                "npx", "-y", "wrangler@latest", "d1", "execute",
                "munger-buffett-db", "--remote", "--file", str(fp.resolve()),
            ],
            cwd=str(WEB_DIR),
            check=False,
            text=True,
            capture_output=True,
        )
        if proc.returncode != 0:
            print(proc.stdout)
            print(proc.stderr)
            raise RuntimeError(f"wrangler d1 execute failed on {fp.name} (rc={proc.returncode})")
    manifest_path = sql_dir / "manifest_docs.json"
    if manifest_path.exists():
        rows = json.loads(manifest_path.read_text(encoding="utf-8"))
        if rows:
            cache = open_cache()
            now = int(time.time())
            cache.executemany(
                """INSERT OR REPLACE INTO d1_synced (archive, doc_id, translated_blocks, total_blocks, title_vi, synced_at)
                   VALUES (?, ?, ?, ?, ?, ?)""",
                [
                    (r["archive"], r["doc_id"], int(r["translated_blocks"]), int(r["total_blocks"]), r.get("title_vi"), now)
                    for r in rows
                ],
            )
            cache.commit()
            cache.close()
            print(f"Recorded {len(rows)} synced docs into d1_synced.")
    print(f"Applied {len(sql_files)} SQL files to remote D1 munger-buffett-db.")


def cmd_seed_synced_from_remote() -> None:
    """Pull currently synced full doc keys from remote D1 into local d1_synced table."""
    proc = subprocess.run(
        [
            "npx", "-y", "wrangler@latest", "d1", "execute",
            "munger-buffett-db", "--remote", "--json",
            "--command", "SELECT archive, doc_id, translated_blocks, total_blocks, title_vi FROM doc_meta_vi WHERE translated_blocks >= total_blocks AND total_blocks > 0;",
        ],
        cwd=str(WEB_DIR),
        check=False,
        text=True,
        capture_output=True,
    )
    if proc.returncode != 0:
        print(proc.stderr)
        raise RuntimeError(f"Failed to query remote doc_meta_vi (rc={proc.returncode})")
    payload = json.loads(proc.stdout)
    results = payload[0].get("results", []) if isinstance(payload, list) and payload else []
    cache = open_cache()
    now = int(time.time())
    cache.executemany(
        """INSERT OR REPLACE INTO d1_synced (archive, doc_id, translated_blocks, total_blocks, title_vi, synced_at)
           VALUES (?, ?, ?, ?, ?, ?)""",
        [
            (r["archive"], r["doc_id"], int(r["translated_blocks"]), int(r["total_blocks"]), r.get("title_vi"), now)
            for r in results
        ],
    )
    cache.commit()
    cache.close()
    print(f"Seeded d1_synced with {len(results)} full docs already live on remote D1.")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--init", action="store_true")
    parser.add_argument("--status", action="store_true")
    parser.add_argument("--sync-local", action="store_true")
    parser.add_argument("--export-d1-sql", type=pathlib.Path)
    parser.add_argument("--only-wave", choices=["1A", "1B", "2", "3"])
    parser.add_argument("--only-full", action="store_true")
    parser.add_argument("--incremental", action="store_true")
    parser.add_argument("--seed-synced-from-remote", action="store_true")
    parser.add_argument("--apply-d1-sql", type=pathlib.Path)
    args = parser.parse_args()

    if args.init:
        cmd_init()
    if args.seed_synced_from_remote:
        cmd_seed_synced_from_remote()
    if args.sync_local:
        cmd_sync_local()
    if args.export_d1_sql:
        cmd_export_d1_sql(
            args.export_d1_sql,
            only_wave=args.only_wave,
            only_full=args.only_full,
            incremental=args.incremental,
        )
    if args.apply_d1_sql:
        cmd_apply_d1_sql(args.apply_d1_sql)
    if args.status:
        cmd_status()


if __name__ == "__main__":
    main()
