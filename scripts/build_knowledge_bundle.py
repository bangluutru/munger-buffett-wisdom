#!/usr/bin/env python3
"""Assemble and strictly validate web/data/knowledge.json from translated batches."""

from __future__ import annotations

import json
import pathlib
import sys
from typing import Any

ROOT = pathlib.Path(
    "/Users/tranhaibang/.gemini/antigravity/scratch/advantageous-divergence-archive"
).resolve()
BATCH_DIR = ROOT / "scripts" / "batches"
TRANS_DIR = ROOT / "scripts" / "translated"
OUT_PATH = ROOT / "web" / "data" / "knowledge.json"

VALID_PILLARS = {
    "thinking-decisions",
    "psychology-biases",
    "value-investing",
    "business-moats",
    "leadership-character",
    "life-happiness",
    "macro-society",
}

PILLAR_ICON_IDS = {
    "thinking-decisions": "pillar-thinking",
    "psychology-biases": "pillar-psychology",
    "value-investing": "pillar-investing",
    "business-moats": "pillar-moats",
    "leadership-character": "pillar-leadership",
    "life-happiness": "pillar-life",
    "macro-society": "pillar-macro",
}

PLAYBOOK_ICON_IDS = {
    "avoid-big-mistakes": "pb-mistakes",
    "personal-finance-investing": "pb-finance",
    "evaluate-business-career": "pb-career",
    "spot-psychology-traps": "pb-traps",
    "lifelong-learning-reading": "pb-learning",
    "calm-wealth-and-life": "pb-inner",
}

SEMANTIC_COUNTERPARTS = [
    ("munger:moats", "buffett:economic-moats"),
    ("munger:scale", "buffett:scale-advantages"),
    ("munger:quality-businesses", "buffett:quality-over-cheapness"),
    ("munger:learning", "buffett:reading-and-continuous-learning"),
    ("munger:omission", "buffett:mistakes-of-omission"),
    ("munger:envy", "buffett:envy-and-comparison"),
    ("munger:second-order", "buffett:second-order-effects"),
    ("munger:deferred-gratification", "buffett:delayed-gratification"),
    ("munger:avoiding-stupidity", "buffett:avoiding-ruin"),
    ("munger:patience", "buffett:patience-and-inactivity"),
    ("munger:probability", "buffett:probabilities-and-expected-value"),
    ("munger:concentration", "buffett:concentration-and-diversification"),
    ("munger:competitive-destruction", "buffett:creative-destruction"),
    ("munger:trust", "buffett:trust-and-verification"),
    ("munger:integrity", "buffett:reputation"),
    ("munger:management", "buffett:management-and-integrity"),
    ("munger:too-hard", "buffett:waiting-for-the-right-pitch"),
    ("munger:scarcity-of-insight", "buffett:waiting-for-the-right-pitch"),
    ("munger:valuation", "buffett:intrinsic-value"),
    ("munger:investment-management", "buffett:the-arithmetic-of-fees"),
    ("munger:banking", "buffett:banks-and-credit"),
    ("munger:accounting", "buffett:accounting-and-economic-reality"),
    ("munger:life-advice", "buffett:work-and-relationships"),
]


def main() -> int:
    manifest = json.loads((BATCH_DIR / "manifest.json").read_text(encoding="utf-8"))
    meta_input = json.loads((BATCH_DIR / "meta_input.json").read_text(encoding="utf-8"))

    # 1. Load source items
    src_ideas: dict[str, dict[str, Any]] = {}
    for b in manifest["idea_batches"]:
        for it in json.loads((BATCH_DIR / f"{b}.json").read_text(encoding="utf-8")):
            src_ideas[it["key"]] = it

    src_people: dict[str, dict[str, Any]] = {}
    for b in manifest["people_batches"]:
        for it in json.loads((BATCH_DIR / f"{b}.json").read_text(encoding="utf-8")):
            src_people[it["key"]] = it

    src_quotes: dict[str, dict[str, Any]] = {}
    for b in manifest["quote_batches"]:
        for it in json.loads((BATCH_DIR / f"{b}.json").read_text(encoding="utf-8")):
            src_quotes[it["id"]] = it

    # 2. Load translated items
    tr_ideas: dict[str, dict[str, Any]] = {}
    for b in manifest["idea_batches"]:
        p = TRANS_DIR / f"{b}.json"
        if not p.exists():
            raise FileNotFoundError(f"Missing translated batch: {p}")
        data = json.loads(p.read_text(encoding="utf-8"))
        for it in data["items"]:
            tr_ideas[it["key"]] = it

    tr_people: dict[str, dict[str, Any]] = {}
    for b in manifest["people_batches"]:
        p = TRANS_DIR / f"{b}.json"
        if not p.exists():
            raise FileNotFoundError(f"Missing translated batch: {p}")
        data = json.loads(p.read_text(encoding="utf-8"))
        for it in data["items"]:
            tr_people[it["key"]] = it

    tr_quotes: dict[str, dict[str, Any]] = {}
    for b in manifest["quote_batches"]:
        p = TRANS_DIR / f"{b}.json"
        if not p.exists():
            raise FileNotFoundError(f"Missing translated batch: {p}")
        data = json.loads(p.read_text(encoding="utf-8"))
        for it in data["items"]:
            tr_quotes[it["id"]] = it

    meta_path = TRANS_DIR / "meta_content.json"
    if not meta_path.exists():
        raise FileNotFoundError(f"Missing translated meta_content: {meta_path}")
    meta = json.loads(meta_path.read_text(encoding="utf-8"))

    errors: list[str] = []

    # 3. Validate and merge ideas
    counterpart_map: dict[str, list[str]] = {}
    for slug in meta_input.get("exact_overlapping_slugs", []):
        mk, bk = f"munger:{slug}", f"buffett:{slug}"
        if mk in src_ideas and bk in src_ideas:
            counterpart_map.setdefault(mk, []).append(bk)
            counterpart_map.setdefault(bk, []).append(mk)
    for mk, bk in SEMANTIC_COUNTERPARTS:
        if mk in src_ideas and bk in src_ideas:
            if bk not in counterpart_map.get(mk, []):
                counterpart_map.setdefault(mk, []).append(bk)
            if mk not in counterpart_map.get(bk, []):
                counterpart_map.setdefault(bk, []).append(mk)

    ideas_out: list[dict[str, Any]] = []
    for key, src in src_ideas.items():
        tr = tr_ideas.get(key)
        if not tr:
            errors.append(f"Missing idea translation: {key}")
            continue
        pillar = tr.get("pillar", "")
        if pillar not in VALID_PILLARS:
            errors.append(f"Invalid pillar for {key}: {pillar!r}")
        for req in ("name_vi", "desc_vi", "simple_explainer_vi", "simple_explainer_en", "common_trap_vi"):
            if not str(tr.get(req, "")).strip():
                errors.append(f"Empty {req} for idea {key}")
        apps_vi = [s.strip() for s in tr.get("life_application_vi", []) if str(s).strip()]
        apps_en = [s.strip() for s in tr.get("life_application_en", []) if str(s).strip()]
        if len(apps_vi) < 2:
            errors.append(f"Idea {key} has <2 life_application_vi items")
        ideas_out.append(
            {
                "key": key,
                "archive": src["archive"],
                "slug": src["slug"],
                "name_en": src["name"],
                "name_vi": tr["name_vi"].strip(),
                "desc_en": src["desc"],
                "desc_vi": tr["desc_vi"].strip(),
                "is_model": bool(src["model"]),
                "passage_count": int(src["n"]),
                "pillar": pillar,
                "simple_explainer_vi": tr["simple_explainer_vi"].strip(),
                "simple_explainer_en": tr["simple_explainer_en"].strip(),
                "life_application_vi": apps_vi,
                "life_application_en": apps_en,
                "common_trap_vi": tr["common_trap_vi"].strip(),
                "common_trap_en": str(tr.get("common_trap_en", "")).strip(),
                "vi_keywords": [str(k).strip() for k in tr.get("vi_keywords", []) if str(k).strip()],
                "related_counterparts": counterpart_map.get(key, []),
            }
        )

    # 4. Validate and merge people
    people_out: list[dict[str, Any]] = []
    for key, src in src_people.items():
        tr = tr_people.get(key)
        if not tr:
            errors.append(f"Missing person translation: {key}")
            continue
        if not str(tr.get("role_vi", "")).strip() or not str(tr.get("desc_vi", "")).strip():
            errors.append(f"Empty role_vi or desc_vi for person {key}")
        people_out.append(
            {
                "key": key,
                "archive": src["archive"],
                "slug": src["slug"],
                "name": src["name"],
                "role_vi": str(tr.get("role_vi", "")).strip(),
                "desc_en": src["desc"],
                "desc_vi": str(tr.get("desc_vi", "")).strip(),
                "category": str(tr.get("category", "other")).strip(),
                "passage_count": int(src["n"]),
                "mentions": int(src["mentions"]),
            }
        )

    # 5. Validate and merge quotes
    quotes_out: list[dict[str, Any]] = []
    for qid, src in src_quotes.items():
        tr = tr_quotes.get(qid)
        if not tr:
            errors.append(f"Missing quote translation: {qid}")
            continue
        for req in ("title_vi", "text_vi", "takeaway_vi"):
            if not str(tr.get(req, "")).strip():
                errors.append(f"Empty {req} for quote {qid}")
        idea_keys = [f"{src['archive']}:{s}" for s in src.get("idea_slugs", [])]
        # Assign primary pillar from first valid idea
        idea_lookup = {it["key"]: it for it in ideas_out}
        pillars_for_quote = []
        for ik in idea_keys:
            if ik in idea_lookup and idea_lookup[ik]["pillar"] not in pillars_for_quote:
                pillars_for_quote.append(idea_lookup[ik]["pillar"])
        quotes_out.append(
            {
                "id": qid,
                "archive": src["archive"],
                "doc_id": src["doc_id"],
                "block_index": src["block_index"],
                "doc_title_en": src["doc_title"],
                "doc_title_vi": str(tr.get("title_vi", src["doc_title"])).strip(),
                "date": src["date"],
                "year": src["year"],
                "section": src["section"],
                "text_type": src["text_type"],
                "source_url": src["source_url"],
                "speaker": src["speaker"],
                "score": src["score"],
                "scene": src["scene"],
                "text_en": src["text"],
                "text_vi": str(tr.get("text_vi", "")).strip(),
                "takeaway_vi": str(tr.get("takeaway_vi", "")).strip(),
                "takeaway_en": str(tr.get("takeaway_en", "")).strip(),
                "idea_slugs": src.get("idea_slugs", []),
                "idea_keys": idea_keys,
                "people_slugs": src.get("people_slugs", []),
                "pillars": pillars_for_quote,
            }
        )

    # Sort quotes by score descending
    quotes_out.sort(key=lambda q: (q.get("score") or 0), reverse=True)

    # 6. Validate meta content
    valid_idea_keys = {it["key"] for it in ideas_out}
    pillars = [
        {**p, "icon": PILLAR_ICON_IDS.get(p["id"], "pillar-thinking")}
        for p in meta.get("pillars", [])
    ]
    if len(pillars) != 7 or {p["id"] for p in pillars} != VALID_PILLARS:
        errors.append(f"Expected exactly 7 pillars, got {[p.get('id') for p in pillars]}")

    sections_map: dict[str, dict[str, str]] = {}
    tr_sections = {s["key"]: s["name_vi"] for s in meta.get("sections", [])}
    for s in meta_input["sections"]:
        name_vi = tr_sections.get(s["key"], "").strip()
        if not name_vi:
            errors.append(f"Missing section translation: {s['key']}")
        sections_map[s["key"]] = {
            "archive": s["archive"],
            "dir": s["dir"],
            "name_en": s["name"],
            "name_vi": name_vi or s["name"],
        }

    glossary = []
    for g in meta.get("glossary", []):
        rk = [k for k in g.get("related_idea_keys", []) if k in valid_idea_keys]
        glossary.append({**g, "related_idea_keys": rk})
    if len(glossary) < 40:
        errors.append(f"Glossary too small: {len(glossary)}")

    playbooks = []
    for pb in meta.get("playbooks", []):
        steps = []
        for st in pb.get("steps", []):
            ik = [k for k in st.get("idea_keys", []) if k in valid_idea_keys]
            steps.append({**st, "idea_keys": ik})
        playbooks.append({
            **pb,
            "icon": PLAYBOOK_ICON_IDS.get(pb["id"], "pb-mistakes"),
            "steps": steps,
        })
    if len(playbooks) < 6:
        errors.append(f"Expected 6 playbooks, got {len(playbooks)}")

    concepts = []
    for c in meta.get("vi_en_concepts", []):
        ik = [k for k in c.get("idea_keys", []) if k in valid_idea_keys]
        pids = [p for p in c.get("pillar_ids", []) if p in VALID_PILLARS]
        concepts.append({**c, "idea_keys": ik, "pillar_ids": pids})
    if len(concepts) < 45:
        errors.append(f"Expected >=45 vi_en_concepts, got {len(concepts)}")

    if errors:
        print(f"VALIDATION FAILED ({len(errors)} errors):", file=sys.stderr)
        for e in errors[:30]:
            print("  -", e, file=sys.stderr)
        return 1

    # Add pillar counts
    pillar_idea_counts: dict[str, int] = {p["id"]: 0 for p in pillars}
    pillar_quote_counts: dict[str, int] = {p["id"]: 0 for p in pillars}
    for it in ideas_out:
        pillar_idea_counts[it["pillar"]] += 1
    for q in quotes_out:
        for pid in q["pillars"]:
            if pid in pillar_quote_counts:
                pillar_quote_counts[pid] += 1
    for p in pillars:
        p["idea_count"] = pillar_idea_counts[p["id"]]
        p["quote_count"] = pillar_quote_counts[p["id"]]

    # Load archive stats from crawl_manifest.json
    crawl_manifest = json.loads((ROOT / "crawl_manifest.json").read_text(encoding="utf-8"))
    m_stats = crawl_manifest["crawl"]["catalog_summaries"]["munger"]["stats"]
    b_stats = crawl_manifest["crawl"]["catalog_summaries"]["buffett"]["stats"]

    bundle = {
        "stats": {
            "total_docs": m_stats["docs"] + b_stats["docs"],
            "total_words": m_stats["words"] + b_stats["words"],
            "total_passages_indexed": 126361,
            "munger_docs": m_stats["docs"],
            "buffett_docs": b_stats["docs"],
            "munger_years": m_stats["years"],
            "buffett_years": b_stats["years"],
            "translated_ideas": len(ideas_out),
            "translated_models": sum(1 for x in ideas_out if x["is_model"]),
            "translated_people": len(people_out),
            "translated_quotes": len(quotes_out),
            "glossary_count": len(glossary),
            "playbook_count": len(playbooks),
            "concept_count": len(concepts),
        },
        "pillars": pillars,
        "sections": sections_map,
        "ideas": ideas_out,
        "people": people_out,
        "quotes": quotes_out,
        "glossary": glossary,
        "playbooks": playbooks,
        "vi_en_concepts": concepts,
    }

    OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    tmp = OUT_PATH.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(bundle, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    tmp.replace(OUT_PATH)

    size_mb = OUT_PATH.stat().st_size / (1024 * 1024)
    print(f"OK! Wrote {OUT_PATH} ({size_mb:.2f} MB)")
    print("Stats:", json.dumps(bundle["stats"], ensure_ascii=False, indent=2))
    print("Pillar counts:", pillar_idea_counts)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
