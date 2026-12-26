#!/usr/bin/env python3
"""Prepare deterministic translation batches from the crawled Munger & Buffett archives."""

from __future__ import annotations

import json
import math
import pathlib
import sqlite3
from typing import Any

ROOT = pathlib.Path("/Users/tranhaibang/.gemini/antigravity/scratch/advantageous-divergence-archive").resolve()
BATCH_DIR = ROOT / "scripts" / "batches"
SQLITE_PATH = ROOT / "exports" / "archive.sqlite"

FLAGSHIP_SLUGS = {
    "inversion",
    "incentives",
    "circle-of-competence",
    "moats",
    "economic-moats",
    "intrinsic-value",
    "margin-of-safety",
    "lollapalooza",
    "mr-market",
    "compounding",
    "life-advice",
    "the-inner-scorecard",
    "patience",
    "learning",
    "reading-and-continuous-learning",
    "capital-allocation",
    "psychology-of-misjudgment",
    "avoiding-stupidity",
}


def chunk_list(items: list[Any], target_chunks: int) -> list[list[Any]]:
    if not items:
        return []
    n = len(items)
    size = math.ceil(n / target_chunks)
    return [items[i : i + size] for i in range(0, n, size)]


def main() -> int:
    BATCH_DIR.mkdir(parents=True, exist_ok=True)
    # Remove any old batch JSON files so re-runs stay clean
    for old in BATCH_DIR.glob("*.json"):
        old.unlink()

    all_ideas: list[dict[str, Any]] = []
    all_people: list[dict[str, Any]] = []
    sections_meta: list[dict[str, str]] = []
    m_slugs: set[str] = set()
    b_slugs: set[str] = set()

    for archive in ("munger", "buffett"):
        ideas = json.loads((ROOT / "exports" / f"{archive}_ideas.json").read_text(encoding="utf-8"))
        people = json.loads((ROOT / "exports" / f"{archive}_people.json").read_text(encoding="utf-8"))
        catalog = json.loads((ROOT / "site" / archive / "data" / "catalog.json").read_text(encoding="utf-8"))

        for s in catalog.get("sections", []):
            sections_meta.append(
                {
                    "key": f"{archive}:{s['dir']}",
                    "archive": archive,
                    "dir": s["dir"],
                    "name": s["name"],
                }
            )

        for it in ideas:
            slug = it["slug"]
            if archive == "munger":
                m_slugs.add(slug)
            else:
                b_slugs.add(slug)
            all_ideas.append(
                {
                    "key": f"{archive}:{slug}",
                    "archive": archive,
                    "slug": slug,
                    "name": it.get("name", ""),
                    "desc": it.get("desc", ""),
                    "model": bool(it.get("model", False)),
                    "n": int(it.get("n", 0)),
                }
            )

        for p in people:
            all_people.append(
                {
                    "key": f"{archive}:{p['slug']}",
                    "archive": archive,
                    "slug": p["slug"],
                    "name": p.get("name", ""),
                    "desc": p.get("desc", ""),
                    "n": int(p.get("n", 0)),
                    "mentions": int(p.get("mentions", 0)),
                }
            )

    # 1. Ideas batches (8 batches)
    idea_chunks = chunk_list(all_ideas, 8)
    for idx, ch in enumerate(idea_chunks):
        (BATCH_DIR / f"ideas_batch_{idx}.json").write_text(
            json.dumps(ch, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )

    # 2. People batches (6 batches)
    people_chunks = chunk_list(all_people, 6)
    for idx, ch in enumerate(people_chunks):
        (BATCH_DIR / f"people_batch_{idx}.json").write_text(
            json.dumps(ch, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )

    # 3. Curated top-scored quotes per idea/theme
    conn = sqlite3.connect(f"file:{SQLITE_PATH}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row

    # Pre-load all principal passages indexed by (archive, idea_slug)
    passages_by_topic: dict[tuple[str, str], list[dict[str, Any]]] = {}
    cur = conn.execute(
        """
        SELECT
            p.archive, p.doc_id, p.block_index, p.speaker, p.text, p.scene, p.score,
            p.idea_slugs_json, p.people_slugs_json,
            d.title AS doc_title, d.date, d.year, d.section, d.text_type, d.source_url
        FROM passages p
        JOIN documents d ON d.archive = p.archive AND d.id = p.doc_id
        WHERE p.is_principal = 1
        ORDER BY p.score DESC
        """
    )
    for row in cur:
        try:
            slugs = json.loads(row["idea_slugs_json"] or "[]")
        except json.JSONDecodeError:
            continue
        if not slugs:
            continue
        rec = dict(row)
        rec["idea_slugs"] = slugs
        rec["people_slugs"] = json.loads(row["people_slugs_json"] or "[]")
        rec.pop("idea_slugs_json", None)
        rec.pop("people_slugs_json", None)
        for s in slugs:
            key = (rec["archive"], s)
            passages_by_topic.setdefault(key, []).append(rec)
    conn.close()

    selected_quotes: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    topic_coverage: dict[str, int] = {}

    for idea in all_ideas:
        arch = idea["archive"]
        slug = idea["slug"]
        want = 3 if slug in FLAGSHIP_SLUGS else 2
        candidates = passages_by_topic.get((arch, slug), [])

        # Preferred concise range
        preferred = [r for r in candidates if 110 <= len(r["text"]) <= 720]
        fallback = [r for r in candidates if len(r["text"]) <= 1200 and r not in preferred]
        pool = preferred + fallback + [r for r in candidates if len(r["text"]) > 1200]

        picked_for_topic = 0
        # First count already-picked quotes that cover this topic
        for existing in selected_quotes:
            if existing["archive"] == arch and slug in existing["idea_slugs"]:
                picked_for_topic += 1

        # Ensure every topic gets at least 2 unique quotes (3 for flagship models)
        # counting existing quotes, and also add 1 fresh quote per topic if it only got reused ones
        added_fresh = 0
        for r in pool:
            if picked_for_topic >= want and added_fresh >= 1:
                break
            if picked_for_topic >= want + 1:
                break
            qid = f"{r['archive']}:{r['doc_id']}:{r['block_index']}"
            if qid in seen_ids:
                continue
            seen_ids.add(qid)
            selected_quotes.append(
                {
                    "id": qid,
                    "archive": r["archive"],
                    "doc_id": r["doc_id"],
                    "block_index": r["block_index"],
                    "doc_title": r["doc_title"] or "",
                    "date": r["date"] or "",
                    "year": r["year"],
                    "section": r["section"] or "",
                    "text_type": r["text_type"] or "",
                    "source_url": r["source_url"] or "",
                    "speaker": r["speaker"] or "",
                    "score": r["score"],
                    "scene": r["scene"] or "",
                    "text": r["text"],
                    "idea_slugs": r["idea_slugs"],
                    "people_slugs": r["people_slugs"],
                }
            )
            picked_for_topic += 1
            added_fresh += 1

        topic_coverage[idea["key"]] = picked_for_topic

    missing_coverage = [k for k, v in topic_coverage.items() if v == 0]
    single_coverage = [k for k, v in topic_coverage.items() if v == 1]

    # Top up with highest-scoring concise quotes so total reaches ~400 balanced between Munger & Buffett
    target_total = 400
    if len(selected_quotes) < target_total:
        m_all = [r for k, lst in passages_by_topic.items() if k[0] == "munger" for r in lst if 120 <= len(r["text"]) <= 680]
        b_all = [r for k, lst in passages_by_topic.items() if k[0] == "buffett" for r in lst if 120 <= len(r["text"]) <= 680]
        m_all.sort(key=lambda r: (r["score"] or 0), reverse=True)
        b_all.sort(key=lambda r: (r["score"] or 0), reverse=True)
        mi = bi = 0
        turn = "munger"
        while len(selected_quotes) < target_total and (mi < len(m_all) or bi < len(b_all)):
            if turn == "munger" and mi < len(m_all):
                r = m_all[mi]
                mi += 1
                turn = "buffett"
            elif bi < len(b_all):
                r = b_all[bi]
                bi += 1
                turn = "munger"
            else:
                r = m_all[mi]
                mi += 1
            qid = f"{r['archive']}:{r['doc_id']}:{r['block_index']}"
            if qid in seen_ids:
                continue
            seen_ids.add(qid)
            selected_quotes.append(
                {
                    "id": qid,
                    "archive": r["archive"],
                    "doc_id": r["doc_id"],
                    "block_index": r["block_index"],
                    "doc_title": r["doc_title"] or "",
                    "date": r["date"] or "",
                    "year": r["year"],
                    "section": r["section"] or "",
                    "text_type": r["text_type"] or "",
                    "source_url": r["source_url"] or "",
                    "speaker": r["speaker"] or "",
                    "score": r["score"],
                    "scene": r["scene"] or "",
                    "text": r["text"],
                    "idea_slugs": r["idea_slugs"],
                    "people_slugs": r["people_slugs"],
                }
            )

    # Split quotes into batches of ~25 quotes
    num_quote_batches = max(1, math.ceil(len(selected_quotes) / 25))
    quote_chunks = chunk_list(selected_quotes, num_quote_batches)
    for idx, ch in enumerate(quote_chunks):
        (BATCH_DIR / f"quotes_batch_{idx}.json").write_text(
            json.dumps(ch, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )

    # 4. meta_input.json
    meta_input = {
        "sections": sections_meta,
        "ideas_index": [
            {
                "key": it["key"],
                "archive": it["archive"],
                "slug": it["slug"],
                "name": it["name"],
                "model": it["model"],
                "n": it["n"],
            }
            for it in all_ideas
        ],
        "exact_overlapping_slugs": sorted(m_slugs & b_slugs),
        "counts": {
            "ideas": len(all_ideas),
            "people": len(all_people),
            "quotes": len(selected_quotes),
            "sections": len(sections_meta),
            "idea_batches": len(idea_chunks),
            "people_batches": len(people_chunks),
            "quote_batches": len(quote_chunks),
        },
    }
    (BATCH_DIR / "meta_input.json").write_text(
        json.dumps(meta_input, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )

    # Also write manifest for workflow
    manifest = {
        "idea_batches": [f"ideas_batch_{i}" for i in range(len(idea_chunks))],
        "people_batches": [f"people_batch_{i}" for i in range(len(people_chunks))],
        "quote_batches": [f"quotes_batch_{i}" for i in range(len(quote_chunks))],
        "counts": meta_input["counts"],
        "quote_ids_count": len(selected_quotes),
        "missing_coverage": missing_coverage,
        "single_coverage": single_coverage,
    }
    (BATCH_DIR / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )

    print(f"Prepared batches in {BATCH_DIR}:")
    print(f"  Ideas:  {len(all_ideas)} items -> {len(idea_chunks)} batches ({[len(c) for c in idea_chunks]})")
    print(f"  People: {len(all_people)} items -> {len(people_chunks)} batches ({[len(c) for c in people_chunks]})")
    print(f"  Quotes: {len(selected_quotes)} items -> {len(quote_chunks)} batches ({[len(c) for c in quote_chunks]})")
    print(f"  Sections: {len(sections_meta)}, exact overlapping slugs: {len(m_slugs & b_slugs)}")
    print(f"  Missing topic coverage: {len(missing_coverage)} {missing_coverage}")
    print(f"  Single topic coverage:  {len(single_coverage)} {single_coverage}")

    if missing_coverage:
        print("WARNING: Some topics have 0 quotes!", missing_coverage)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
