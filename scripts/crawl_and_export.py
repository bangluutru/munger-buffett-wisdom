#!/usr/bin/env python3
"""Crawl, mirror, and export Munger & Buffett archives from advantageousdivergence.com.

Uses Python 3 standard library only.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import csv
import datetime as dt
import gzip
import hashlib
import json
import os
import pathlib
import random
import re
import sqlite3
import sys
import threading
import time
import urllib.error
import urllib.request
import zlib
from typing import Any

BASE_URL = "https://advantageousdivergence.com"
DEFAULT_OUT_DIR = pathlib.Path(
    "/Users/tranhaibang/.gemini/antigravity/scratch/advantageous-divergence-archive"
)
USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
ID_RE = re.compile(r"^[A-Za-z0-9._-]+$")

ARCHIVES = [
    {
        "name": "munger",
        "principal": "Charlie Munger",
        "html_marker": "Munger Archive",
    },
    {
        "name": "buffett",
        "principal": "Warren Buffett",
        "html_marker": "Buffett Archive",
    },
]

STATIC_ASSETS_TEMPLATE = [
    ("index.html", "html"),
    ("app.js", "js"),
    ("styles.css", "css"),
    ("fonts/geist-latin-wght-normal.woff2", "woff2"),
    ("fonts/source-serif-4-latin-opsz-normal.woff2", "woff2"),
    ("fonts/source-serif-4-latin-opsz-italic.woff2", "woff2"),
    ("img/{name}-engraving.webp", "webp"),
    ("img/{name}-engraving-face.webp", "webp"),
]


def ensure_within(root: pathlib.Path, target: pathlib.Path) -> pathlib.Path:
    root_resolved = root.resolve()
    target_resolved = target.resolve()
    if not target_resolved.is_relative_to(root_resolved):
        raise ValueError(f"Path escapes root directory: {target} (root={root})")
    return target_resolved


def validate_safe_id(value: str, label: str) -> str:
    if not isinstance(value, str) or not ID_RE.fullmatch(value):
        raise ValueError(f"Unsafe {label}: {value!r}")
    if value in (".", ".."):
        raise ValueError(f"Unsafe {label}: {value!r}")
    return value


def validate_rel_doc_path(rel_path: str) -> str:
    if not isinstance(rel_path, str) or not rel_path or rel_path.startswith("/"):
        raise ValueError(f"Invalid doc path: {rel_path!r}")
    parts = pathlib.PurePosixPath(rel_path).parts
    if ".." in parts or "\\" in rel_path:
        raise ValueError(f"Unsafe doc path: {rel_path!r}")
    return rel_path


def looks_like_html(data: bytes) -> bool:
    head = data.lstrip()[:64].lower()
    return head.startswith(b"<!doctype html") or head.startswith(b"<html")


def validate_bytes(data: bytes, kind: str, expect: str | None = None) -> tuple[bool, str]:
    if not data:
        return False, "empty response"
    if kind == "json":
        try:
            text = data.decode("utf-8")
            json.loads(text)
            return True, ""
        except Exception as exc:
            return False, f"invalid json: {exc}"
    if kind == "woff2":
        if looks_like_html(data):
            return False, "received HTML instead of woff2"
        if not data.startswith(b"wOF2"):
            return False, f"bad woff2 magic: {data[:4]!r}"
        return True, ""
    if kind == "webp":
        if looks_like_html(data):
            return False, "received HTML instead of webp"
        if len(data) < 12 or not data.startswith(b"RIFF") or data[8:12] != b"WEBP":
            return False, f"bad webp magic: {data[:12]!r}"
        return True, ""
    if kind in ("js", "css"):
        if looks_like_html(data):
            return False, f"received HTML instead of {kind}"
        return True, ""
    if kind == "html":
        try:
            text = data.decode("utf-8", errors="replace")
        except Exception as exc:
            return False, f"html decode error: {exc}"
        if expect and expect not in text:
            return False, f"html missing expected marker {expect!r}"
        return True, ""
    return False, f"unknown validator kind: {kind}"


def decompress_body(raw: bytes, content_encoding: str) -> bytes:
    enc = (content_encoding or "").lower().strip()
    if enc == "gzip":
        return gzip.decompress(raw)
    if enc == "deflate":
        try:
            return zlib.decompress(raw)
        except zlib.error:
            return zlib.decompress(raw, -zlib.MAX_WBITS)
    return raw


def atomic_write_bytes(target: pathlib.Path, data: bytes) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_name(f"{target.name}.tmp.{os.getpid()}.{threading.get_ident()}")
    try:
        with open(tmp, "wb") as fh:
            fh.write(data)
        os.replace(tmp, target)
    except Exception:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass
        raise


def atomic_write_text(target: pathlib.Path, text: str) -> None:
    atomic_write_bytes(target, text.encode("utf-8"))


def fetch_and_save(
    url: str,
    target: pathlib.Path,
    kind: str,
    expect: str | None = None,
    timeout: int = 30,
    max_attempts: int = 4,
    base_dir: pathlib.Path | None = None,
) -> dict[str, Any]:
    if base_dir is not None:
        ensure_within(base_dir, target)

    if target.exists() and target.is_file():
        existing = target.read_bytes()
        ok, _ = validate_bytes(existing, kind, expect)
        if ok:
            return {
                "url": url,
                "path": str(target),
                "kind": kind,
                "status": "skipped",
                "bytes": len(existing),
                "error": None,
            }

    last_err = "unknown error"
    backoffs = [1.0, 2.0, 4.0]
    for attempt in range(1, max_attempts + 1):
        try:
            req = urllib.request.Request(
                url,
                headers={
                    "User-Agent": USER_AGENT,
                    "Accept-Encoding": "gzip, deflate",
                },
            )
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw = resp.read()
                data = decompress_body(raw, resp.headers.get("Content-Encoding", ""))
            ok, reason = validate_bytes(data, kind, expect)
            if not ok:
                last_err = f"validation failed ({reason})"
            else:
                atomic_write_bytes(target, data)
                return {
                    "url": url,
                    "path": str(target),
                    "kind": kind,
                    "status": "downloaded",
                    "bytes": len(data),
                    "error": None,
                }
        except urllib.error.HTTPError as exc:
            last_err = f"HTTP {exc.code}: {exc.reason}"
        except Exception as exc:
            last_err = f"{type(exc).__name__}: {exc}"

        if attempt < max_attempts:
            delay = backoffs[min(attempt - 1, len(backoffs) - 1)] + random.uniform(0.0, 0.4)
            time.sleep(delay)

    return {
        "url": url,
        "path": str(target),
        "kind": kind,
        "status": "failed",
        "bytes": 0,
        "error": last_err,
    }


def crawl_all(out_dir: pathlib.Path, workers: int) -> dict[str, Any]:
    site_dir = out_dir / "site"
    site_dir.mkdir(parents=True, exist_ok=True)
    t0 = time.time()

    print(f"[crawl] Output directory: {site_dir}")
    print(f"[crawl] Workers: {workers}")

    tasks: list[tuple[str, pathlib.Path, str, str | None, str, str]] = []
    # Tuple: (url, target, kind, expect, group, category)

    # 1. Root index.html
    tasks.append(
        (
            f"{BASE_URL}/",
            site_dir / "index.html",
            "html",
            "Advantageous Divergence",
            "root",
            "static",
        )
    )

    catalog_summaries: dict[str, dict[str, Any]] = {}
    failures: list[dict[str, Any]] = []

    # 2. Fetch catalog.json first for each archive
    for cfg in ARCHIVES:
        name = cfg["name"]
        cat_url = f"{BASE_URL}/{name}/data/catalog.json"
        cat_path = site_dir / name / "data" / "catalog.json"
        res = fetch_and_save(cat_url, cat_path, "json", base_dir=site_dir)
        if res["status"] == "failed":
            raise RuntimeError(f"Failed to fetch catalog for {name}: {res['error']}")
        catalog = json.loads(cat_path.read_text(encoding="utf-8"))
        catalog_summaries[name] = {
            "docs": len(catalog["docs"]),
            "ideas": len(catalog["ideas"]),
            "people": len(catalog["people"]),
            "speakers": len(catalog["speakers"]),
            "sections": len(catalog["sections"]),
            "shards": catalog["shards"],
            "stats": catalog["stats"],
        }
        print(
            f"[crawl] Loaded {name} catalog ({res['status']}): "
            f"{len(catalog['docs'])} docs, {len(catalog['ideas'])} ideas, "
            f"{len(catalog['people'])} people, shards={catalog['shards']}"
        )

        # Static assets
        for rel_tpl, kind in STATIC_ASSETS_TEMPLATE:
            rel = rel_tpl.format(name=name)
            expect = cfg["html_marker"] if kind == "html" else None
            tasks.append(
                (
                    f"{BASE_URL}/{name}/{rel}",
                    site_dir / name / rel,
                    kind,
                    expect,
                    name,
                    "static",
                )
            )

        # about.json
        tasks.append(
            (
                f"{BASE_URL}/{name}/data/about.json",
                site_dir / name / "data" / "about.json",
                "json",
                None,
                name,
                "about",
            )
        )

        # docs
        for d in catalog["docs"]:
            doc_id = validate_safe_id(d["id"], f"{name} doc id")
            tasks.append(
                (
                    f"{BASE_URL}/{name}/data/doc/{doc_id}.json",
                    site_dir / name / "data" / "doc" / f"{doc_id}.json",
                    "json",
                    None,
                    name,
                    "doc",
                )
            )

        # ideas
        for idea in catalog["ideas"]:
            slug = validate_safe_id(idea["slug"], f"{name} idea slug")
            tasks.append(
                (
                    f"{BASE_URL}/{name}/data/idea/{slug}.json",
                    site_dir / name / "data" / "idea" / f"{slug}.json",
                    "json",
                    None,
                    name,
                    "idea",
                )
            )

        # people
        for person in catalog["people"]:
            slug = validate_safe_id(person["slug"], f"{name} person slug")
            tasks.append(
                (
                    f"{BASE_URL}/{name}/data/person/{slug}.json",
                    site_dir / name / "data" / "person" / f"{slug}.json",
                    "json",
                    None,
                    name,
                    "person",
                )
            )

        # shards m & o
        for shard_kind in ("m", "o"):
            count = int(catalog["shards"][shard_kind])
            for k in range(count):
                tasks.append(
                    (
                        f"{BASE_URL}/{name}/data/s/{shard_kind}{k}.json",
                        site_dir / name / "data" / "s" / f"{shard_kind}{k}.json",
                        "json",
                        None,
                        name,
                        f"shard_{shard_kind}",
                    )
                )

    total = len(tasks)
    print(f"[crawl] Downloading/verifying {total} files (plus 2 catalogs already loaded)...")

    counts_by_group_cat: dict[str, dict[str, int]] = {}
    status_counts = {"downloaded": 0, "skipped": 0, "failed": 0}
    total_bytes = 0
    done = 0

    def run_task(t: tuple[str, pathlib.Path, str, str | None, str, str]) -> dict[str, Any]:
        url, target, kind, expect, group, category = t
        res = fetch_and_save(url, target, kind, expect=expect, base_dir=site_dir)
        res["group"] = group
        res["category"] = category
        return res

    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as ex:
        for res in ex.map(run_task, tasks):
            done += 1
            st = res["status"]
            status_counts[st] = status_counts.get(st, 0) + 1
            total_bytes += res["bytes"]
            g = res["group"]
            c = res["category"]
            counts_by_group_cat.setdefault(g, {})
            counts_by_group_cat[g][c] = counts_by_group_cat[g].get(c, 0) + (
                1 if st != "failed" else 0
            )
            if st == "failed":
                failures.append(res)
                print(f"[crawl] FAILED: {res['url']} -> {res['error']}", flush=True)
            if done % 100 == 0 or done == total:
                elapsed = time.time() - t0
                print(
                    f"[crawl] Progress {done}/{total} "
                    f"(dl={status_counts['downloaded']}, skip={status_counts['skipped']}, "
                    f"fail={status_counts['failed']}, {elapsed:.1f}s)",
                    flush=True,
                )

    # Record catalogs in counts
    for cfg in ARCHIVES:
        name = cfg["name"]
        counts_by_group_cat.setdefault(name, {})
        counts_by_group_cat[name]["catalog"] = 1

    return {
        "elapsed_seconds": round(time.time() - t0, 2),
        "queued_files_excluding_catalogs": total,
        "status_counts": status_counts,
        "downloaded_plus_skipped_bytes": total_bytes,
        "counts_by_group_category": counts_by_group_cat,
        "catalog_summaries": catalog_summaries,
        "failed_count": len(failures),
        "failures": failures,
    }


def yaml_scalar(val: Any) -> str:
    return json.dumps(val, ensure_ascii=False)


def build_frontmatter(archive: str, doc: dict[str, Any], section_name: str) -> str:
    ordered_keys = [
        ("archive", archive),
        ("id", doc.get("id")),
        ("title", doc.get("title")),
        ("date", doc.get("date")),
        ("year", doc.get("year")),
        ("section", doc.get("section")),
        ("section_name", section_name),
        ("sub", doc.get("sub")),
        ("category", doc.get("category")),
        ("author", doc.get("author")),
        ("venue", doc.get("venue")),
        ("text_type", doc.get("text_type")),
        ("completeness", doc.get("completeness")),
        ("voice", doc.get("voice")),
        ("attribution", doc.get("attribution")),
        ("report_year", doc.get("report_year")),
        ("event_date", doc.get("event_date")),
        ("publication_date", doc.get("publication_date")),
        ("print_date", doc.get("print_date")),
        ("ocr", doc.get("ocr")),
        ("participants", doc.get("participants", [])),
        ("words", doc.get("words")),
        ("mwords", doc.get("mwords")),
        ("passages", doc.get("np")),
        ("source", doc.get("source")),
        ("source_url", doc.get("source_url")),
        ("also_at", doc.get("also_at", [])),
        ("notes", doc.get("notes")),
    ]
    lines = ["---"]
    for key, val in ordered_keys:
        if val is None:
            continue
        if key in (
            "sub",
            "author",
            "voice",
            "attribution",
            "report_year",
            "event_date",
            "publication_date",
            "print_date",
            "ocr",
        ) and val == "":
            continue
        lines.append(f"{key}: {yaml_scalar(val)}")
    lines.append("---")
    return "\n".join(lines)


def prefix_blockquote(text: str) -> str:
    return "\n".join(f"> {line}" if line else ">" for line in text.splitlines()) or ">"


def reconstruct_markdown(
    blocks: list[Any], speakers: list[str], block_type_counts: dict[str, int]
) -> str:
    parts: list[str] = []
    prev_sp = -2
    for b in blocks:
        if not isinstance(b, list) or len(b) != 4:
            raise ValueError(f"Unexpected block tuple shape: {b!r}")
        t, s, x, _m = b
        t_str = str(t)
        block_type_counts[t_str] = block_type_counts.get(t_str, 0) + 1
        x_str = "" if x is None else str(x)

        if t_str.startswith("h") and len(t_str) >= 2 and t_str[1:].isdigit():
            level = max(2, min(6, int(t_str[1:])))
            parts.append(f"{'#' * level} {x_str}")
            prev_sp = -2
        elif t_str == "t":
            parts.append(x_str)
        elif t_str == "n":
            note_lines = x_str.splitlines() or [""]
            formatted = [f"> *[Note]* {note_lines[0]}"] + [
                f"> {line}" if line else ">" for line in note_lines[1:]
            ]
            parts.append("\n".join(formatted))
        else:
            prefix = ""
            if isinstance(s, int) and s >= 0 and s != prev_sp:
                sp_name = speakers[s] if s < len(speakers) else f"Speaker {s}"
                prefix = f"**{sp_name}:**\n\n"
            prev_sp = s if isinstance(s, int) else -1
            if t_str == "q":
                body = prefix_blockquote(x_str)
            elif t_str == "l":
                body = x_str
            else:
                body = x_str
            parts.append(f"{prefix}{body}")
    return "\n\n".join(parts)


def dir_size_bytes(path: pathlib.Path) -> int:
    if not path.exists():
        return 0
    total = 0
    for root, _dirs, files in os.walk(path):
        for fname in files:
            try:
                total += (pathlib.Path(root) / fname).stat().st_size
            except OSError:
                pass
    return total


def export_all(out_dir: pathlib.Path) -> dict[str, Any]:
    site_dir = out_dir / "site"
    md_root = out_dir / "markdown"
    exports_dir = out_dir / "exports"
    md_root.mkdir(parents=True, exist_ok=True)
    exports_dir.mkdir(parents=True, exist_ok=True)

    t0 = time.time()
    sqlite_tmp = exports_dir / "archive.sqlite.tmp"
    sqlite_final = exports_dir / "archive.sqlite"
    if sqlite_tmp.exists():
        sqlite_tmp.unlink()

    conn = sqlite3.connect(sqlite_tmp)
    conn.execute("PRAGMA journal_mode=OFF")
    conn.execute("PRAGMA synchronous=OFF")
    conn.execute("PRAGMA temp_store=MEMORY")
    cur = conn.cursor()

    cur.executescript(
        """
        CREATE TABLE documents (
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
            body_markdown TEXT,
            metadata_json TEXT,
            PRIMARY KEY (archive, id)
        );

        CREATE TABLE ideas (
            archive TEXT NOT NULL,
            idea_index INTEGER NOT NULL,
            slug TEXT NOT NULL,
            name TEXT,
            description TEXT,
            is_model INTEGER,
            passage_count INTEGER,
            PRIMARY KEY (archive, slug)
        );

        CREATE TABLE people (
            archive TEXT NOT NULL,
            person_index INTEGER NOT NULL,
            slug TEXT NOT NULL,
            name TEXT,
            description TEXT,
            passage_count INTEGER,
            mentions INTEGER,
            PRIMARY KEY (archive, slug)
        );

        CREATE TABLE passages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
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

        CREATE VIRTUAL TABLE documents_fts USING fts5(
            archive, id, title, date, venue, body_markdown
        );

        CREATE VIRTUAL TABLE passages_fts USING fts5(
            archive, doc_id, speaker, scene, text
        );
        """
    )

    export_stats: dict[str, Any] = {}
    all_ok = True

    for cfg in ARCHIVES:
        name = cfg["name"]
        principal = cfg["principal"]
        cat_path = site_dir / name / "data" / "catalog.json"
        catalog = json.loads(cat_path.read_text(encoding="utf-8"))

        docs: list[dict[str, Any]] = catalog["docs"]
        ideas: list[dict[str, Any]] = catalog["ideas"]
        people: list[dict[str, Any]] = catalog["people"]
        speakers: list[str] = catalog["speakers"]
        sections: list[dict[str, Any]] = catalog["sections"]
        shards: dict[str, int] = catalog["shards"]
        stats: dict[str, Any] = catalog["stats"]

        sect_by_dir = {s["dir"]: s["name"] for s in sections}

        # Save clean ideas & people JSON
        atomic_write_text(
            exports_dir / f"{name}_ideas.json",
            json.dumps(ideas, ensure_ascii=False, indent=2) + "\n",
        )
        atomic_write_text(
            exports_dir / f"{name}_people.json",
            json.dumps(people, ensure_ascii=False, indent=2) + "\n",
        )

        # Insert ideas & people into SQLite
        cur.executemany(
            """
            INSERT INTO ideas (archive, idea_index, slug, name, description, is_model, passage_count)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            [
                (
                    name,
                    idx,
                    it["slug"],
                    it.get("name", ""),
                    it.get("desc", ""),
                    1 if it.get("model") else 0,
                    it.get("n", 0),
                )
                for idx, it in enumerate(ideas)
            ],
        )
        cur.executemany(
            """
            INSERT INTO people (archive, person_index, slug, name, description, passage_count, mentions)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            [
                (
                    name,
                    idx,
                    p["slug"],
                    p.get("name", ""),
                    p.get("desc", ""),
                    p.get("n", 0),
                    p.get("mentions", 0),
                )
                for idx, p in enumerate(people)
            ],
        )

        # Export documents: Markdown + docs.jsonl + catalog.csv + SQLite
        archive_md_dir = md_root / name
        archive_md_dir.mkdir(parents=True, exist_ok=True)
        docs_jsonl_tmp = exports_dir / f"{name}_docs.jsonl.tmp"
        docs_jsonl_final = exports_dir / f"{name}_docs.jsonl"
        csv_tmp = exports_dir / f"{name}_catalog.csv.tmp"
        csv_final = exports_dir / f"{name}_catalog.csv"

        csv_fields = [
            "archive",
            "doc_index",
            "id",
            "path",
            "title",
            "date",
            "year",
            "section",
            "section_name",
            "sub",
            "category",
            "author",
            "venue",
            "text_type",
            "completeness",
            "voice",
            "attribution",
            "report_year",
            "event_date",
            "publication_date",
            "print_date",
            "ocr",
            "participants",
            "words",
            "mwords",
            "np",
            "source",
            "source_url",
            "also_at",
            "notes",
        ]

        block_type_counts: dict[str, int] = {}
        md_count = 0
        doc_rows: list[tuple[Any, ...]] = []
        doc_fts_rows: list[tuple[Any, ...]] = []

        with open(docs_jsonl_tmp, "w", encoding="utf-8") as jfh, open(
            csv_tmp, "w", encoding="utf-8", newline=""
        ) as cfh:
            writer = csv.DictWriter(cfh, fieldnames=csv_fields, extrasaction="ignore")
            writer.writeheader()

            for idx, doc in enumerate(docs):
                doc_id = validate_safe_id(doc["id"], f"{name} doc id")
                rel_path = validate_rel_doc_path(doc["path"])
                doc_json_path = site_dir / name / "data" / "doc" / f"{doc_id}.json"
                doc_data = json.loads(doc_json_path.read_text(encoding="utf-8"))
                blocks = doc_data["blocks"]
                section_name = sect_by_dir.get(doc.get("section", ""), doc.get("section", ""))

                body_md = reconstruct_markdown(blocks, speakers, block_type_counts)
                frontmatter = build_frontmatter(name, doc, section_name)
                title = doc.get("title", "")
                full_md = f"{frontmatter}\n\n# {title}\n\n{body_md}\n"

                md_target = ensure_within(archive_md_dir, archive_md_dir / rel_path)
                atomic_write_text(md_target, full_md)
                md_count += 1

                rec = {
                    "archive": name,
                    "doc_index": idx,
                    **doc,
                    "section_name": section_name,
                    "body_markdown": body_md,
                    "blocks": blocks,
                }
                jfh.write(json.dumps(rec, ensure_ascii=False) + "\n")

                csv_row = {
                    "archive": name,
                    "doc_index": idx,
                    **doc,
                    "section_name": section_name,
                    "participants": "; ".join(doc.get("participants") or []),
                    "also_at": "; ".join(doc.get("also_at") or []),
                }
                writer.writerow(csv_row)

                doc_rows.append(
                    (
                        name,
                        idx,
                        doc_id,
                        rel_path,
                        title,
                        doc.get("date", ""),
                        doc.get("year"),
                        doc.get("section", ""),
                        section_name,
                        doc.get("category", ""),
                        doc.get("venue", ""),
                        doc.get("text_type", ""),
                        doc.get("completeness", ""),
                        doc.get("words"),
                        doc.get("mwords"),
                        doc.get("np"),
                        doc.get("source", ""),
                        doc.get("source_url", ""),
                        doc.get("notes", ""),
                        body_md,
                        json.dumps(doc, ensure_ascii=False),
                    )
                )
                doc_fts_rows.append(
                    (name, doc_id, title, doc.get("date", ""), doc.get("venue", ""), body_md)
                )

        os.replace(docs_jsonl_tmp, docs_jsonl_final)
        os.replace(csv_tmp, csv_final)

        cur.executemany(
            """
            INSERT INTO documents (
                archive, doc_index, id, path, title, date, year, section, section_name,
                category, venue, text_type, completeness, words, mwords, np,
                source, source_url, notes, body_markdown, metadata_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            doc_rows,
        )
        cur.executemany(
            """
            INSERT INTO documents_fts (archive, id, title, date, venue, body_markdown)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            doc_fts_rows,
        )

        # Export passages from m* and o* shards
        passages_tmp = exports_dir / f"{name}_passages.jsonl.tmp"
        passages_final = exports_dir / f"{name}_passages.jsonl"

        m_count = 0
        o_count = 0
        m_tuple_lens: set[int] = set()
        o_tuple_lens: set[int] = set()
        passage_batch: list[tuple[Any, ...]] = []
        passage_fts_batch: list[tuple[Any, ...]] = []

        def flush_passages() -> None:
            if not passage_batch:
                return
            cur.executemany(
                """
                INSERT INTO passages (
                    archive, source_shard, is_principal, doc_index, doc_id, block_index,
                    speaker, text, scene, score, idea_slugs_json, people_slugs_json,
                    about_people_slugs_json
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                passage_batch,
            )
            cur.executemany(
                """
                INSERT INTO passages_fts (archive, doc_id, speaker, scene, text)
                VALUES (?, ?, ?, ?, ?)
                """,
                passage_fts_batch,
            )
            passage_batch.clear()
            passage_fts_batch.clear()

        with open(passages_tmp, "w", encoding="utf-8") as pfh:
            # m shards (principal passages)
            for k in range(int(shards["m"])):
                shard_name = f"m{k}"
                rows = json.loads(
                    (site_dir / name / "data" / "s" / f"{shard_name}.json").read_text(
                        encoding="utf-8"
                    )
                )
                for r in rows:
                    m_tuple_lens.add(len(r))
                    if len(r) < 7 or len(r) > 9:
                        raise ValueError(
                            f"Unexpected {name}/{shard_name} tuple len={len(r)}: {r!r}"
                        )
                    di, b, text, idea_idxs, people_idxs, about_idxs, score = (
                        r[0],
                        r[1],
                        r[2],
                        r[3] or [],
                        r[4] or [],
                        r[5] or [],
                        r[6],
                    )
                    scene = r[8] if len(r) > 8 and isinstance(r[8], str) else ""
                    doc = docs[di]
                    section_name = sect_by_dir.get(doc.get("section", ""), doc.get("section", ""))
                    idea_slugs = [ideas[i]["slug"] for i in idea_idxs]
                    idea_names = [ideas[i]["name"] for i in idea_idxs]
                    people_slugs = [people[i]["slug"] for i in people_idxs]
                    people_names = [people[i]["name"] for i in people_idxs]
                    about_slugs = [people[i]["slug"] for i in about_idxs]
                    about_names = [people[i]["name"] for i in about_idxs]

                    rec = {
                        "archive": name,
                        "doc_index": di,
                        "doc_id": doc["id"],
                        "doc_title": doc.get("title", ""),
                        "date": doc.get("date", ""),
                        "year": doc.get("year"),
                        "section": doc.get("section", ""),
                        "section_name": section_name,
                        "text_type": doc.get("text_type", ""),
                        "source_url": doc.get("source_url", ""),
                        "block_index": b,
                        "speaker": principal,
                        "is_principal": True,
                        "source_shard": shard_name,
                        "score": score,
                        "scene": scene,
                        "text": text,
                        "idea_slugs": idea_slugs,
                        "idea_names": idea_names,
                        "people_slugs": people_slugs,
                        "people_names": people_names,
                        "about_people_slugs": about_slugs,
                        "about_people_names": about_names,
                    }
                    pfh.write(json.dumps(rec, ensure_ascii=False) + "\n")
                    passage_batch.append(
                        (
                            name,
                            shard_name,
                            1,
                            di,
                            doc["id"],
                            b,
                            principal,
                            text,
                            scene,
                            score,
                            json.dumps(idea_slugs, ensure_ascii=False),
                            json.dumps(people_slugs, ensure_ascii=False),
                            json.dumps(about_slugs, ensure_ascii=False),
                        )
                    )
                    passage_fts_batch.append((name, doc["id"], principal, scene, text))
                    m_count += 1
                    if len(passage_batch) >= 2000:
                        flush_passages()

            # o shards (other speakers)
            for k in range(int(shards["o"])):
                shard_name = f"o{k}"
                rows = json.loads(
                    (site_dir / name / "data" / "s" / f"{shard_name}.json").read_text(
                        encoding="utf-8"
                    )
                )
                for r in rows:
                    o_tuple_lens.add(len(r))
                    if len(r) != 4:
                        raise ValueError(
                            f"Unexpected {name}/{shard_name} tuple len={len(r)}: {r!r}"
                        )
                    di, b, sp_ref, text = r[0], r[1], r[2], r[3]
                    if isinstance(sp_ref, int):
                        speaker = (
                            speakers[sp_ref] if 0 <= sp_ref < len(speakers) else ""
                        )
                    else:
                        speaker = str(sp_ref or "")
                    doc = docs[di]
                    section_name = sect_by_dir.get(doc.get("section", ""), doc.get("section", ""))

                    rec = {
                        "archive": name,
                        "doc_index": di,
                        "doc_id": doc["id"],
                        "doc_title": doc.get("title", ""),
                        "date": doc.get("date", ""),
                        "year": doc.get("year"),
                        "section": doc.get("section", ""),
                        "section_name": section_name,
                        "text_type": doc.get("text_type", ""),
                        "source_url": doc.get("source_url", ""),
                        "block_index": b,
                        "speaker": speaker,
                        "is_principal": False,
                        "source_shard": shard_name,
                        "score": None,
                        "scene": "",
                        "text": text,
                        "idea_slugs": [],
                        "idea_names": [],
                        "people_slugs": [],
                        "people_names": [],
                        "about_people_slugs": [],
                        "about_people_names": [],
                    }
                    pfh.write(json.dumps(rec, ensure_ascii=False) + "\n")
                    passage_batch.append(
                        (
                            name,
                            shard_name,
                            0,
                            di,
                            doc["id"],
                            b,
                            speaker,
                            text,
                            "",
                            None,
                            "[]",
                            "[]",
                            "[]",
                        )
                    )
                    passage_fts_batch.append((name, doc["id"], speaker, "", text))
                    o_count += 1
                    if len(passage_batch) >= 2000:
                        flush_passages()

            flush_passages()

        os.replace(passages_tmp, passages_final)

        expected_m = int(stats["passages"])
        ok_docs = md_count == len(docs)
        ok_m = m_count == expected_m
        if not (ok_docs and ok_m):
            all_ok = False

        export_stats[name] = {
            "docs_exported": md_count,
            "docs_expected": len(docs),
            "ideas_exported": len(ideas),
            "people_exported": len(people),
            "passages_m_exported": m_count,
            "passages_m_expected": expected_m,
            "passages_o_exported": o_count,
            "m_tuple_lengths": sorted(m_tuple_lens),
            "o_tuple_lengths": sorted(o_tuple_lens),
            "block_types": dict(sorted(block_type_counts.items())),
            "checks": {"docs_match": ok_docs, "passages_m_match": ok_m},
        }
        print(
            f"[export] {name}: {md_count}/{len(docs)} docs, "
            f"m_passages={m_count}/{expected_m}, o_passages={o_count}, "
            f"block_types={dict(sorted(block_type_counts.items()))}",
            flush=True,
        )

    # Create btree indexes
    cur.executescript(
        """
        CREATE INDEX idx_docs_archive_year ON documents(archive, year);
        CREATE INDEX idx_docs_archive_section ON documents(archive, section);
        CREATE INDEX idx_passages_archive_doc ON passages(archive, doc_id);
        CREATE INDEX idx_passages_archive_principal ON passages(archive, is_principal);
        """
    )
    conn.commit()
    conn.close()
    os.replace(sqlite_tmp, sqlite_final)

    elapsed = round(time.time() - t0, 2)
    print(f"[export] Done in {elapsed:.1f}s -> {sqlite_final}", flush=True)

    return {
        "elapsed_seconds": elapsed,
        "archives": export_stats,
        "all_ok": all_ok,
    }


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Crawl and export Munger & Buffett archives from advantageousdivergence.com"
    )
    parser.add_argument(
        "--out-dir",
        type=pathlib.Path,
        default=DEFAULT_OUT_DIR,
        help=f"Output archive directory (default: {DEFAULT_OUT_DIR})",
    )
    parser.add_argument("--workers", type=int, default=10, help="Concurrent download workers")
    parser.add_argument("--crawl-only", action="store_true", help="Only run crawl phase")
    parser.add_argument("--export-only", action="store_true", help="Only run export phase")
    args = parser.parse_args()

    out_dir: pathlib.Path = args.out_dir.resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    run_crawl = not args.export_only
    run_export = not args.crawl_only

    manifest_path = out_dir / "crawl_manifest.json"
    manifest: dict[str, Any] = {}
    if manifest_path.exists():
        try:
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        except Exception:
            manifest = {}

    manifest["updated_at_utc"] = dt.datetime.now(dt.timezone.utc).isoformat()
    manifest["source_urls"] = [
        f"{BASE_URL}/",
        f"{BASE_URL}/munger/",
        f"{BASE_URL}/buffett/",
    ]
    manifest["output_dir"] = str(out_dir)

    crawl_ok = True
    if run_crawl:
        crawl_report = crawl_all(out_dir, workers=args.workers)
        manifest["crawl"] = crawl_report
        if crawl_report["failed_count"] > 0:
            crawl_ok = False
            atomic_write_text(manifest_path, json.dumps(manifest, ensure_ascii=False, indent=2) + "\n")
            print(
                f"[error] Crawl finished with {crawl_report['failed_count']} failures. "
                f"See {manifest_path}",
                file=sys.stderr,
            )
            return 1

    export_ok = True
    if run_export:
        export_report = export_all(out_dir)
        manifest["export"] = export_report
        export_ok = bool(export_report["all_ok"])

    manifest["bytes_by_directory"] = {
        "site": dir_size_bytes(out_dir / "site"),
        "markdown": dir_size_bytes(out_dir / "markdown"),
        "exports": dir_size_bytes(out_dir / "exports"),
        "total": dir_size_bytes(out_dir),
    }
    manifest["all_ok"] = bool(
        crawl_ok
        and export_ok
        and manifest.get("crawl", {}).get("failed_count", 0) == 0
        and manifest.get("export", {}).get("all_ok", True)
    )

    atomic_write_text(manifest_path, json.dumps(manifest, ensure_ascii=False, indent=2) + "\n")
    print(f"[manifest] Wrote {manifest_path} (all_ok={manifest['all_ok']})")
    return 0 if manifest["all_ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
