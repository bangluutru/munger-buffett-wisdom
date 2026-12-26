"""Dynamic Antigravity workflow to translate Munger & Buffett wisdom archive using model='pro'."""

import json
import pathlib

ROOT = pathlib.Path(
    "/Users/tranhaibang/.gemini/antigravity/scratch/advantageous-divergence-archive"
).resolve()
BATCH_DIR = ROOT / "scripts" / "batches"
OUT_DIR = ROOT / "scripts" / "translated"
OUT_DIR.mkdir(parents=True, exist_ok=True)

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

PILLAR_ENUM = [
    "thinking-decisions",
    "psychology-biases",
    "value-investing",
    "business-moats",
    "leadership-character",
    "life-happiness",
    "macro-society",
]

PILLAR_GUIDE = """PILLAR ASSIGNMENT GUIDE (choose exactly one pillar ID per idea):
- thinking-decisions: mental models, inversion, checklists, probabilistic thinking, bell curve, too-hard pile, second-order effects, feedback loops, critical mass, autocatalysis, game theory, specialization, learning, reading, changing your mind, avoiding stupidity
- psychology-biases: social proof, denial, envy, pavlovian association, man with a hammer, reciprocity, loss aversion/deprival superreaction, authority bias, contrast effect, consistency, confirmation bias, self-serving bias, reinforcement, psychology of misjudgment, fear and greed, temperament, rationality, anchoring, institutional imperative
- value-investing: intrinsic value, margin of safety, mr market, compounding, concentration, diversification, valuation, leverage, buying back shares, arbitrage, workouts, look-through earnings, owner earnings, book value, accounting, fees, tax deferral, waiting for the right pitch, price vs value, productive assets, market efficiency, voting vs weighing, retained earnings, risk of permanent loss, avoiding ruin, liquidity, forecasting/uncertainty, opportunity cost, errors of omission, purchase price anchoring, hidden fragility, capital allocation, investment management
- business-moats: moats, economic moats, scale, pricing power, quality businesses, power of brands, insurance float, underwriting discipline, catastrophe insurance, acquisitions, energy & railroads, banks & credit, derivatives, surfing/riding a wave, competitive/creative destruction, limits of size, business ownership, return on incremental capital, tragedy of the commons, pari-mutuel
- leadership-character: integrity, reputation, deserved trust, trust & verification, management, judging managers, boards & governance, shareholders as partners, alignment of interests, incentives, habits & character
- life-happiness: life advice, patience, deferred/delayed gratification, inner scorecard, ovarian lottery, investing in yourself, work & relationships, philanthropy & inheritance, education & academia
- macro-society: government & regulation, inflation, interest rates & gravity, american prosperity, taxes & fairness, speculative bubbles
"""

IDEA_SCHEMA = {
    "type": "object",
    "properties": {
        "items": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "key": {"type": "string"},
                    "pillar": {"type": "string", "enum": PILLAR_ENUM},
                    "name_vi": {"type": "string"},
                    "desc_vi": {"type": "string"},
                    "simple_explainer_vi": {"type": "string"},
                    "simple_explainer_en": {"type": "string"},
                    "life_application_vi": {
                        "type": "array",
                        "items": {"type": "string"},
                    },
                    "life_application_en": {
                        "type": "array",
                        "items": {"type": "string"},
                    },
                    "common_trap_vi": {"type": "string"},
                    "common_trap_en": {"type": "string"},
                    "vi_keywords": {"type": "array", "items": {"type": "string"}},
                },
                "required": [
                    "key",
                    "pillar",
                    "name_vi",
                    "desc_vi",
                    "simple_explainer_vi",
                    "simple_explainer_en",
                    "life_application_vi",
                    "life_application_en",
                    "common_trap_vi",
                    "common_trap_en",
                    "vi_keywords",
                ],
            },
        }
    },
    "required": ["items"],
}

PEOPLE_SCHEMA = {
    "type": "object",
    "properties": {
        "items": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "key": {"type": "string"},
                    "role_vi": {"type": "string"},
                    "desc_vi": {"type": "string"},
                    "category": {
                        "type": "string",
                        "enum": [
                            "partner",
                            "investor",
                            "business-leader",
                            "thinker-scientist",
                            "historical-figure",
                            "media-interviewer",
                            "other",
                        ],
                    },
                },
                "required": ["key", "role_vi", "desc_vi", "category"],
            },
        }
    },
    "required": ["items"],
}

QUOTE_SCHEMA = {
    "type": "object",
    "properties": {
        "items": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "id": {"type": "string"},
                    "title_vi": {"type": "string"},
                    "text_vi": {"type": "string"},
                    "takeaway_vi": {"type": "string"},
                    "takeaway_en": {"type": "string"},
                },
                "required": ["id", "title_vi", "text_vi", "takeaway_vi", "takeaway_en"],
            },
        }
    },
    "required": ["items"],
}

META_SCHEMA = {
    "type": "object",
    "properties": {
        "pillars": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "id": {"type": "string", "enum": PILLAR_ENUM},
                    "name_vi": {"type": "string"},
                    "name_en": {"type": "string"},
                    "tagline_vi": {"type": "string"},
                    "tagline_en": {"type": "string"},
                    "description_vi": {"type": "string"},
                    "description_en": {"type": "string"},
                    "icon": {"type": "string"},
                },
                "required": [
                    "id",
                    "name_vi",
                    "name_en",
                    "tagline_vi",
                    "tagline_en",
                    "description_vi",
                    "description_en",
                    "icon",
                ],
            },
        },
        "sections": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "key": {"type": "string"},
                    "name_vi": {"type": "string"},
                },
                "required": ["key", "name_vi"],
            },
        },
        "glossary": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "slug": {"type": "string"},
                    "term_en": {"type": "string"},
                    "term_vi": {"type": "string"},
                    "who": {"type": "string", "enum": ["munger", "buffett", "both"]},
                    "pillar": {"type": "string", "enum": PILLAR_ENUM},
                    "short_def_vi": {"type": "string"},
                    "short_def_en": {"type": "string"},
                    "example_vi": {"type": "string"},
                    "example_en": {"type": "string"},
                    "related_idea_keys": {"type": "array", "items": {"type": "string"}},
                },
                "required": [
                    "slug",
                    "term_en",
                    "term_vi",
                    "who",
                    "pillar",
                    "short_def_vi",
                    "short_def_en",
                    "example_vi",
                    "example_en",
                    "related_idea_keys",
                ],
            },
        },
        "playbooks": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "id": {"type": "string"},
                    "title_vi": {"type": "string"},
                    "title_en": {"type": "string"},
                    "subtitle_vi": {"type": "string"},
                    "subtitle_en": {"type": "string"},
                    "read_minutes": {"type": "integer"},
                    "audience_vi": {"type": "string"},
                    "audience_en": {"type": "string"},
                    "steps": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "title_vi": {"type": "string"},
                                "title_en": {"type": "string"},
                                "action_vi": {"type": "string"},
                                "action_en": {"type": "string"},
                                "idea_keys": {"type": "array", "items": {"type": "string"}},
                            },
                            "required": [
                                "title_vi",
                                "title_en",
                                "action_vi",
                                "action_en",
                                "idea_keys",
                            ],
                        },
                    },
                    "checklist_vi": {"type": "array", "items": {"type": "string"}},
                    "checklist_en": {"type": "array", "items": {"type": "string"}},
                },
                "required": [
                    "id",
                    "title_vi",
                    "title_en",
                    "subtitle_vi",
                    "subtitle_en",
                    "read_minutes",
                    "audience_vi",
                    "audience_en",
                    "steps",
                    "checklist_vi",
                    "checklist_en",
                ],
            },
        },
        "vi_en_concepts": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "id": {"type": "string"},
                    "label_vi": {"type": "string"},
                    "vi_terms": {"type": "array", "items": {"type": "string"}},
                    "en_fts_terms": {"type": "array", "items": {"type": "string"}},
                    "idea_keys": {"type": "array", "items": {"type": "string"}},
                    "pillar_ids": {"type": "array", "items": {"type": "string"}},
                },
                "required": [
                    "id",
                    "label_vi",
                    "vi_terms",
                    "en_fts_terms",
                    "idea_keys",
                    "pillar_ids",
                ],
            },
        },
    },
    "required": ["pillars", "sections", "glossary", "playbooks", "vi_en_concepts"],
}


def load_cached(out_path: pathlib.Path, expected_keys: list[str] | None = None, id_field: str = "key"):
    if not out_path.exists():
        return None
    try:
        data = json.loads(out_path.read_text(encoding="utf-8"))
        if expected_keys is not None:
            items = data.get("items", [])
            got = {it.get(id_field) for it in items}
            if not set(expected_keys).issubset(got):
                return None
        return data
    except Exception:
        return None


def save_json(out_path: pathlib.Path, data):
    tmp = out_path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    tmp.replace(out_path)


manifest = json.loads((BATCH_DIR / "manifest.json").read_text(encoding="utf-8"))
log(f"Loaded batch manifest: {manifest['counts']}")

# --- PHASE 1: Translate 153 Ideas & Mental Models ---
phase("Translate 153 Ideas & Mental Models")


async def run_idea_batch(batch_name: str):
    in_data = json.loads((BATCH_DIR / f"{batch_name}.json").read_text(encoding="utf-8"))
    expected_keys = [x["key"] for x in in_data]
    out_path = OUT_DIR / f"{batch_name}.json"
    cached = load_cached(out_path, expected_keys, "key")
    if cached is not None:
        log(f"[skip] {batch_name} ({len(cached['items'])} cached)")
        return batch_name

    prompt = f"""Translate and enrich these Charlie Munger / Warren Buffett ideas & mental models into clear, practical, idiomatic Vietnamese and concise English.
Do NOT call any tools. Do NOT inspect any files. Produce the exact JSON immediately via `finish`.

{GLOSSARY}

{PILLAR_GUIDE}

REQUIREMENTS:
1. Return EVERY single item from INPUT (exact same `key`, count = {len(in_data)}, zero omissions).
2. `name_vi`: concise, crisp Vietnamese title (matches glossary above).
3. `desc_vi`: natural Vietnamese translation of `desc`.
4. `simple_explainer_vi` (2-3 clear sentences in everyday Vietnamese explaining it simply so a beginner understands immediately) and `simple_explainer_en` (matching 2-3 clear English sentences).
5. `life_application_vi`: array of 3 concrete, actionable ways an ordinary person can apply this in work, money, or daily decisions. `life_application_en`: matching 3 concise English actions.
6. `common_trap_vi` & `common_trap_en`: 1-2 sentences describing the #1 common mistake people make.
7. `vi_keywords`: 5-8 Vietnamese search keywords/phrases (including natural everyday synonyms users might type in a question).

INPUT ({len(in_data)} items):
{json.dumps(in_data, ensure_ascii=False)}
"""
    res = await agent(prompt, schema=IDEA_SCHEMA, role=f"Translate {batch_name}", model="pro")
    got = {it["key"] for it in res.get("items", [])}
    missing = [k for k in expected_keys if k not in got]
    if missing:
        raise RuntimeError(f"{batch_name} missing keys: {missing}")
    save_json(out_path, res)
    log(f"[done] {batch_name}: {len(res['items'])} ideas saved")
    return batch_name


await parallel(manifest["idea_batches"], run_idea_batch)

# --- PHASE 2: Translate 178 People Profiles ---
phase("Translate 178 People Profiles")


async def run_people_batch(batch_name: str):
    in_data = json.loads((BATCH_DIR / f"{batch_name}.json").read_text(encoding="utf-8"))
    expected_keys = [x["key"] for x in in_data]
    out_path = OUT_DIR / f"{batch_name}.json"
    cached = load_cached(out_path, expected_keys, "key")
    if cached is not None:
        log(f"[skip] {batch_name} ({len(cached['items'])} cached)")
        return batch_name

    prompt = f"""Translate these Charlie Munger / Warren Buffett archive person profiles into crisp, natural, accurate Vietnamese.
Do NOT call any tools. Do NOT inspect any files. Produce the exact JSON immediately via `finish`.

{GLOSSARY}

REQUIREMENTS:
1. Return EVERY single item from INPUT (exact same `key`, count = {len(in_data)}, zero omissions).
2. `role_vi`: very short 3-8 word Vietnamese role badge (e.g. "Phó Chủ tịch Berkshire Hathaway", "Nhà kinh tế học", "Phóng viên CNBC").
3. `desc_vi`: faithful, natural Vietnamese translation of `desc` (preserve proper nouns and book/company names accurately).
4. `category`: one of partner, investor, business-leader, thinker-scientist, historical-figure, media-interviewer, other.

INPUT ({len(in_data)} items):
{json.dumps(in_data, ensure_ascii=False)}
"""
    res = await agent(prompt, schema=PEOPLE_SCHEMA, role=f"Translate {batch_name}", model="pro")
    got = {it["key"] for it in res.get("items", [])}
    missing = [k for k in expected_keys if k not in got]
    if missing:
        raise RuntimeError(f"{batch_name} missing keys: {missing}")
    save_json(out_path, res)
    log(f"[done] {batch_name}: {len(res['items'])} people saved")
    return batch_name


await parallel(manifest["people_batches"], run_people_batch)

# --- PHASE 3: Author Glossary, 6 Life Playbooks, 7 Pillars, 23 Sections, VI->EN Concept Map ---
phase("Author Glossary, Playbooks & Concept Map")
meta_out = OUT_DIR / "meta_content.json"
if load_cached(meta_out) is not None:
    log("[skip] meta_content.json already exists")
else:
    meta_input = json.loads((BATCH_DIR / "meta_input.json").read_text(encoding="utf-8"))
    meta_prompt = f"""You are a senior Vietnamese financial educator and editor crafting the editorial backbone of a bilingual English-Vietnamese Charlie Munger & Warren Buffett learning website.
Do NOT call any tools. Do NOT inspect any files. Produce the exact JSON immediately via `finish`.

{GLOSSARY}

{PILLAR_GUIDE}

TASKS:
1. `pillars`: Return EXACTLY all 7 pillars with ids:
   ["thinking-decisions", "psychology-biases", "value-investing", "business-moats", "leadership-character", "life-happiness", "macro-society"].
   For each: crisp `name_vi`, `name_en`, inspiring short `tagline_vi`/`tagline_en`, clear 2-sentence `description_vi`/`description_en`, and a simple single-character emoji or short symbol `icon`.
2. `sections`: Translate ALL {len(meta_input['sections'])} library collection sections into natural Vietnamese (`key` must match exactly).
3. `glossary`: Author 48 core Munger & Buffett glossary terms (covering all terms in the shared glossary above plus other essentials like Circle of Competence, Mr. Market, Float, Owner Earnings, Return on Incremental Capital, Margin of Safety, Latticework, Inversion, Lollapalooza, Checklist, Confirmation Bias, Anchoring, Leverage, Buybacks, Goodwill, Intrinsic Value, Compounding, Opportunity Cost, Institutional Imperative, Too-Hard Pile, Second-Order Effects, Scuttlebutt/Channel Checks, Fat Pitch, etc.). Each term gets bilingual definition, short everyday example, `who` (munger/buffett/both), `pillar`, and valid `related_idea_keys` from the provided list.
4. `playbooks`: Author 6 practical, deeply useful Life Playbooks in Vietnamese & English:
   - `avoid-big-mistakes`: Quyết định lớn không hối tiếc (Tư duy Đảo ngược & Checklist)
   - `personal-finance-investing`: Bắt đầu đầu tư tỉnh táo & bền vững (cho người không chuyên)
   - `evaluate-business-career`: Chọn công việc, sự nghiệp & đối tác đúng
   - `spot-psychology-traps`: Nhận diện & thoát khỏi bẫy tâm lý hàng ngày
   - `lifelong-learning-reading`: Xây dựng cỗ máy học tập suốt đời như Munger & Buffett
   - `calm-wealth-and-life`: Sống bình tĩnh, tự do & theo Bảng điểm Nội tâm
   Each playbook has 4-5 concrete steps (referencing real `idea_keys` from the list below), `read_minutes` (4-8), audience, and a 5-6 item actionable `checklist_vi`/`checklist_en`.
5. `vi_en_concepts`: Author 64 everyday Vietnamese question phrases/topics mapped to `vi_terms`, `en_fts_terms` (real English words appearing in Munger/Buffett archives for FTS5 search!), `idea_keys` (real keys from the list below), and `pillar_ids`. Cover everyday questions like: mua nhà/nợ vay, chọn nghề/chuyển việc, chọn vợ/chồng/đối tác, sợ thua lỗ/FOMO, bị lừa/bẫy tâm lý, dạy con, đọc sách, quản lý thời gian, tiết kiệm/lãi kép, đầu tư khi thị trường sập, phân tích cổ phiếu, đàm phán/động cơ, uy tín/đạo đức, lạm phát/tiền mất giá, hạnh phúc/so sánh đố kỵ, thay đổi quan điểm, v.v.

VALID SECTIONS:
{json.dumps(meta_input['sections'], ensure_ascii=False)}

VALID IDEA KEYS ({len(meta_input['ideas_index'])} items):
{json.dumps([{'key': x['key'], 'name': x['name']} for x in meta_input['ideas_index']], ensure_ascii=False)}
"""
    meta_res = await agent(meta_prompt, schema=META_SCHEMA, role="Author Glossary & Playbooks", model="pro")
    save_json(meta_out, meta_res)
    log(
        f"[done] meta_content: pillars={len(meta_res['pillars'])}, "
        f"sections={len(meta_res['sections'])}, glossary={len(meta_res['glossary'])}, "
        f"playbooks={len(meta_res['playbooks'])}, concepts={len(meta_res['vi_en_concepts'])}"
    )

# --- PHASE 4: Translate Top Quotes (2 waves of parallel pro agents) ---
phase("Translate Top Quotes")


async def run_quote_batch(batch_name: str):
    in_data = json.loads((BATCH_DIR / f"{batch_name}.json").read_text(encoding="utf-8"))
    expected_ids = [x["id"] for x in in_data]
    out_path = OUT_DIR / f"{batch_name}.json"
    cached = load_cached(out_path, expected_ids, "id")
    if cached is not None:
        log(f"[skip] {batch_name} ({len(cached['items'])} cached)")
        return batch_name

    slim_input = [
        {
            "id": x["id"],
            "speaker": x["speaker"],
            "doc_title": x["doc_title"],
            "year": x["year"],
            "text": x["text"],
        }
        for x in in_data
    ]

    prompt = f"""Translate these original Charlie Munger and Warren Buffett quotes faithfully into natural, eloquent, easy-to-read Vietnamese, capturing their wit, clarity, and practical wisdom.
Do NOT call any tools. Do NOT inspect any files. Produce the exact JSON immediately via `finish`.

{GLOSSARY}

REQUIREMENTS:
1. Return EVERY single item from INPUT (exact same `id`, count = {len(slim_input)}, zero omissions).
2. `title_vi`: concise Vietnamese translation of `doc_title` (keep proper names like Berkshire Hathaway, Wesco, Daily Journal, USC, Harvard, SEC intact).
3. `text_vi`: faithful, idiomatic Vietnamese translation of `text` — do NOT summarize, do NOT omit sentences, keep the speaker's direct voice ("tôi", "chúng tôi", "bạn") natural in Vietnamese.
4. `takeaway_vi`: 1 crisp sentence in Vietnamese explaining how to apply this quote in real life.
5. `takeaway_en`: matching 1 crisp sentence in English.

INPUT ({len(slim_input)} quotes):
{json.dumps(slim_input, ensure_ascii=False)}
"""
    res = await agent(prompt, schema=QUOTE_SCHEMA, role=f"Translate {batch_name}", model="pro")
    got = {it["id"] for it in res.get("items", [])}
    missing = [k for k in expected_ids if k not in got]
    if missing:
        raise RuntimeError(f"{batch_name} missing ids: {missing}")
    save_json(out_path, res)
    log(f"[done] {batch_name}: {len(res['items'])} quotes saved")
    return batch_name


quote_batches = manifest["quote_batches"]
mid = max(1, (len(quote_batches) + 1) // 2)
wave1 = quote_batches[:mid]
wave2 = quote_batches[mid:]
log(f"Quote Wave 1 ({len(wave1)} batches): {wave1}")
await parallel(wave1, run_quote_batch)
if wave2:
    log(f"Quote Wave 2 ({len(wave2)} batches): {wave2}")
    await parallel(wave2, run_quote_batch)

log("ALL TRANSLATION PHASES COMPLETE!")
