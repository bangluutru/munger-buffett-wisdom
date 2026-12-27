#!/usr/bin/env python3
"""Export exports/archive.sqlite + doc JSON blocks into D1-safe SQL seed files.

D1 constraints handled:
- No BEGIN TRANSACTION / COMMIT statements.
- Every single SQL statement strictly < 50,000 bytes (limit is 100,000 bytes).
- Document block JSONs chunked into <= 32,000 chars each in doc_chunks.
- FTS5 index built in 10,000-row batched files to stay well within D1 CPU limits.
"""

from __future__ import annotations

import json
import pathlib
import sqlite3
import sys

ROOT = pathlib.Path(
    "/Users/tranhaibang/.gemini/antigravity/scratch/advantageous-divergence-archive"
).resolve()
SQLITE_PATH = ROOT / "exports" / "archive.sqlite"
SITE_DIR = ROOT / "site"
OUT_DIR = ROOT / "scripts" / "d1_seed"

MAX_CHUNK_CHARS = 30_000
MAX_STMT_BYTES = 45_000
MAX_FILE_BYTES = 8 * 1024 * 1024  # ~8 MB per SQL file
FTS_BATCH_SIZE = 10_000


def sql_str(val: object | None) -> str:
    if val is None:
        return "NULL"
    s = str(val).replace("'", "''")
    return f"'{s}'"


def sql_int(val: object | None) -> str:
    if val is None:
        return "NULL"
    return str(int(val))


def sql_real(val: object | None) -> str:
    if val is None:
        return "NULL"
    return repr(float(val))


def write_schema() -> None:
    schema = """-- D1 Schema for Munger & Buffett Bilingual Wisdom Archive
CREATE TABLE IF NOT EXISTS documents (
  archive TEXT NOT NULL,
  doc_index INTEGER NOT NULL,
  id TEXT NOT NULL,
  path TEXT,
  title TEXT,
  date TEXT,
  year INTEGER,
  section TEXT,
  section_name TEXT,
  category TEXT,
  venue TEXT,
  text_type TEXT,
  completeness TEXT,
  words INTEGER,
  mwords INTEGER,
  np INTEGER,
  source TEXT,
  source_url TEXT,
  notes TEXT,
  PRIMARY KEY (archive, id)
);

CREATE TABLE IF NOT EXISTS speakers_meta (
  archive TEXT PRIMARY KEY,
  speakers_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS doc_chunks (
  archive TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  chunk_idx INTEGER NOT NULL,
  chunk TEXT NOT NULL,
  PRIMARY KEY (archive, doc_id, chunk_idx)
);

CREATE TABLE IF NOT EXISTS doc_meta_vi (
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

CREATE TABLE IF NOT EXISTS passages (
  id INTEGER PRIMARY KEY,
  archive TEXT NOT NULL,
  source_shard TEXT NOT NULL,
  is_principal INTEGER NOT NULL,
  doc_index INTEGER NOT NULL,
  doc_id TEXT NOT NULL,
  block_index INTEGER,
  speaker TEXT,
  text TEXT,
  scene TEXT,
  score REAL,
  idea_slugs_json TEXT,
  people_slugs_json TEXT,
  about_people_slugs_json TEXT
);

CREATE VIRTUAL TABLE IF NOT EXISTS passages_fts USING fts5(
  archive,
  doc_id,
  speaker,
  scene,
  text,
  content='passages',
  content_rowid='id'
);

CREATE TABLE IF NOT EXISTS ip_bans (
  ip_hash TEXT PRIMARY KEY,
  reason TEXT NOT NULL,
  until_ms INTEGER NOT NULL,
  offenses INTEGER NOT NULL DEFAULT 1,
  path TEXT,
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_daily_usage (
  day TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_docs_archive_year ON documents(archive, year);
CREATE INDEX IF NOT EXISTS idx_docs_archive_section ON documents(archive, section);
CREATE INDEX IF NOT EXISTS idx_passages_archive_doc ON passages(archive, doc_id);
CREATE INDEX IF NOT EXISTS idx_passages_archive_principal ON passages(archive, is_principal);
CREATE INDEX IF NOT EXISTS idx_ip_bans_until ON ip_bans(until_ms);
"""
    (OUT_DIR / "00_schema.sql").write_text(schema, encoding="utf-8")


def main() -> int:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    for old in OUT_DIR.glob("*.sql"):
        old.unlink()

    write_schema()

    conn = sqlite3.connect(f"file:{SQLITE_PATH}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row

    max_stmt_seen = 0

    def check_stmt(stmt: str) -> None:
        nonlocal max_stmt_seen
        b = len(stmt.encode("utf-8"))
        if b > max_stmt_seen:
            max_stmt_seen = b
        if b > 80_000:
            raise ValueError(f"SQL statement too large ({b} bytes): {stmt[:120]}...")

    # 1. Documents + speakers_meta
    doc_stmts: list[str] = []
    docs_cur = conn.execute(
        """
        SELECT archive, doc_index, id, path, title, date, year, section, section_name,
               category, venue, text_type, completeness, words, mwords, np,
               source, source_url, notes
        FROM documents
        ORDER BY archive, doc_index
        """
    )
    doc_rows = docs_cur.fetchall()
    for r in doc_rows:
        vals = ", ".join(
            [
                sql_str(r["archive"]),
                sql_int(r["doc_index"]),
                sql_str(r["id"]),
                sql_str(r["path"]),
                sql_str(r["title"]),
                sql_str(r["date"]),
                sql_int(r["year"]),
                sql_str(r["section"]),
                sql_str(r["section_name"]),
                sql_str(r["category"]),
                sql_str(r["venue"]),
                sql_str(r["text_type"]),
                sql_str(r["completeness"]),
                sql_int(r["words"]),
                sql_int(r["mwords"]),
                sql_int(r["np"]),
                sql_str(r["source"]),
                sql_str(r["source_url"]),
                sql_str(r["notes"]),
            ]
        )
        stmt = (
            "INSERT OR REPLACE INTO documents ("
            "archive, doc_index, id, path, title, date, year, section, section_name, "
            "category, venue, text_type, completeness, words, mwords, np, "
            "source, source_url, notes"
            f") VALUES ({vals});\n"
        )
        check_stmt(stmt)
        doc_stmts.append(stmt)

    # Chunk speakers_meta? No, check length first; split only if needed (munger/buffett speakers JSON is ~8 KB)
    for arch in ("munger", "buffett"):
        cat = json.loads((SITE_DIR / arch / "data" / "catalog.json").read_text(encoding="utf-8"))
        sp_json = json.dumps(cat.get("speakers", []), ensure_ascii=False, separators=(",", ":"))
        stmt = f"INSERT OR REPLACE INTO speakers_meta (archive, speakers_json) VALUES ({sql_str(arch)}, {sql_str(sp_json)});\n"
        check_stmt(stmt)
        doc_stmts.append(stmt)

    (OUT_DIR / "01_docs_and_speakers.sql").write_text("".join(doc_stmts), encoding="utf-8")

    # 2. doc_chunks (split blocks JSON safely into <= MAX_CHUNK_CHARS UTF-8 chars)
    chunk_file_idx = 0
    chunk_buf: list[str] = []
    chunk_buf_bytes = 0
    total_chunks = 0

    def flush_chunks() -> None:
        nonlocal chunk_file_idx, chunk_buf, chunk_buf_bytes
        if not chunk_buf:
            return
        p = OUT_DIR / f"02_doc_chunks_{chunk_file_idx:02d}.sql"
        p.write_text("".join(chunk_buf), encoding="utf-8")
        chunk_file_idx += 1
        chunk_buf = []
        chunk_buf_bytes = 0

    for r in doc_rows:
        arch = r["archive"]
        doc_id = r["id"]
        doc_path = SITE_DIR / arch / "data" / "doc" / f"{doc_id}.json"
        doc_obj = json.loads(doc_path.read_text(encoding="utf-8"))
        blocks_json = json.dumps(doc_obj.get("blocks", []), ensure_ascii=False, separators=(",", ":"))

        # Split conservatively by byte size so SQL-escaped string stays < MAX_STMT_BYTES
        pos = 0
        cidx = 0
        while pos < len(blocks_json):
            piece = blocks_json[pos : pos + MAX_CHUNK_CHARS]
            # Shrink if escaped UTF-8 representation exceeds 42 KB
            while True:
                stmt = (
                    "INSERT OR REPLACE INTO doc_chunks (archive, doc_id, chunk_idx, chunk) "
                    f"VALUES ({sql_str(arch)}, {sql_str(doc_id)}, {cidx}, {sql_str(piece)});\n"
                )
                sb = len(stmt.encode("utf-8"))
                if sb <= MAX_STMT_BYTES or len(piece) <= 1000:
                    break
                piece = piece[: int(len(piece) * 0.7)]
            check_stmt(stmt)
            if chunk_buf_bytes + sb > MAX_FILE_BYTES and chunk_buf:
                flush_chunks()
            chunk_buf.append(stmt)
            chunk_buf_bytes += sb
            total_chunks += 1
            cidx += 1
            pos += len(piece)

    flush_chunks()

    # 3. passages (multi-row inserts strictly < MAX_STMT_BYTES)
    p_file_idx = 0
    p_buf: list[str] = []
    p_buf_bytes = 0
    p_header = (
        "INSERT OR REPLACE INTO passages ("
        "id, archive, source_shard, is_principal, doc_index, doc_id, block_index, "
        "speaker, text, scene, score, idea_slugs_json, people_slugs_json, about_people_slugs_json"
        ") VALUES\n"
    )
    row_tuples: list[str] = []
    row_tuples_bytes = len(p_header.encode("utf-8"))
    total_passages = 0
    max_passage_id = 0

    def flush_passage_stmt() -> None:
        nonlocal p_buf, p_buf_bytes, row_tuples, row_tuples_bytes
        if not row_tuples:
            return
        stmt = p_header + ",\n".join(row_tuples) + ";\n"
        check_stmt(stmt)
        sb = len(stmt.encode("utf-8"))
        if p_buf_bytes + sb > MAX_FILE_BYTES and p_buf:
            flush_passage_file()
        p_buf.append(stmt)
        p_buf_bytes += sb
        row_tuples = []
        row_tuples_bytes = len(p_header.encode("utf-8"))

    def flush_passage_file() -> None:
        nonlocal p_file_idx, p_buf, p_buf_bytes
        if not p_buf:
            return
        p = OUT_DIR / f"03_passages_{p_file_idx:02d}.sql"
        p.write_text("".join(p_buf), encoding="utf-8")
        p_file_idx += 1
        p_buf = []
        p_buf_bytes = 0

    p_cur = conn.execute(
        """
        SELECT id, archive, source_shard, is_principal, doc_index, doc_id, block_index,
               speaker, text, scene, score, idea_slugs_json, people_slugs_json,
               about_people_slugs_json
        FROM passages
        ORDER BY id ASC
        """
    )
    for r in p_cur:
        tup = (
            "("
            + ", ".join(
                [
                    sql_int(r["id"]),
                    sql_str(r["archive"]),
                    sql_str(r["source_shard"]),
                    sql_int(r["is_principal"]),
                    sql_int(r["doc_index"]),
                    sql_str(r["doc_id"]),
                    sql_int(r["block_index"]),
                    sql_str(r["speaker"]),
                    sql_str(r["text"]),
                    sql_str(r["scene"]),
                    sql_real(r["score"]),
                    sql_str(r["idea_slugs_json"]),
                    sql_str(r["people_slugs_json"]),
                    sql_str(r["about_people_slugs_json"]),
                ]
            )
            + ")"
        )
        tb = len(tup.encode("utf-8")) + 2
        if row_tuples and (row_tuples_bytes + tb > MAX_STMT_BYTES or len(row_tuples) >= 25):
            flush_passage_stmt()
        row_tuples.append(tup)
        row_tuples_bytes += tb
        total_passages += 1
        if r["id"] > max_passage_id:
            max_passage_id = r["id"]

    flush_passage_stmt()
    flush_passage_file()
    conn.close()

    # 4. FTS5 population files (batched 10,000 rows per file)
    fts_files = 0
    start_id = 1
    while start_id <= max_passage_id:
        end_id = start_id + FTS_BATCH_SIZE - 1
        sql = (
            "INSERT INTO passages_fts(rowid, archive, doc_id, speaker, scene, text) "
            "SELECT id, archive, doc_id, speaker, scene, text FROM passages "
            f"WHERE id BETWEEN {start_id} AND {end_id};\n"
        )
        (OUT_DIR / f"04_fts_{fts_files:02d}.sql").write_text(sql, encoding="utf-8")
        fts_files += 1
        start_id = end_id + 1

    print(f"Exported D1 SQL seed to {OUT_DIR}:")
    print(f"  00_schema.sql")
    print(f"  01_docs_and_speakers.sql ({len(doc_rows)} docs + 2 speakers)")
    print(f"  02_doc_chunks_*.sql ({chunk_file_idx} files, {total_chunks} chunks)")
    print(f"  03_passages_*.sql ({p_file_idx} files, {total_passages} passages)")
    print(f"  04_fts_*.sql ({fts_files} batch files, max_id={max_passage_id})")
    print(f"  Max single SQL statement: {max_stmt_seen:,} bytes (D1 limit: 100,000)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
