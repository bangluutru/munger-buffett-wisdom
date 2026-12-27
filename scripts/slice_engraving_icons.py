#!/usr/bin/env python3
"""Slice pure-ink engraving sprite sheets into crisp RGBA WebP alpha masks.

Uses luminance-based alpha matting (pure black RGB + anti-aliased alpha),
projection-valley grid splitting (never naive equal division), connected-
component speck cleanup, tight proportional centering, and generates a
Light/Dark + 20px actual-size visual QC contact sheet.
"""

from __future__ import annotations

import argparse
from pathlib import Path
from typing import Sequence

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont

SHEET_EMBLEMS = [
    ["pillar-thinking", "pillar-psychology", "pillar-investing", "pillar-moats"],
    ["pillar-leadership", "pillar-life", "pillar-macro", "emblem-salon"],
    ["pb-mistakes", "pb-finance", "pb-career", "pb-traps"],
    ["pb-learning", "pb-inner", "emblem-trap", "emblem-spark"],
]

SHEET_UI = [
    ["nav-home", "nav-ask", "nav-pillars", "nav-playbooks"],
    ["nav-glossary", "nav-library", "ui-search", "ui-sun"],
    ["ui-moon", "ui-refresh", "ui-expand", "ui-close"],
]


def extract_ink_alpha(rgb: np.ndarray, ink_floor: float = 0.08, ink_ceil: float = 0.78, gamma: float = 0.85) -> np.ndarray:
    """Convert pure-ink-on-white RGB array into anti-aliased uint8 ink alpha."""
    arr = rgb.astype(np.float32) / 255.0
    lum = 0.299 * arr[:, :, 0] + 0.587 * arr[:, :, 1] + 0.114 * arr[:, :, 2]

    h, w = lum.shape
    border = np.concatenate([
        lum[: max(4, h // 40), :].ravel(),
        lum[-max(4, h // 40) :, :].ravel(),
        lum[:, : max(4, w // 40)].ravel(),
        lum[:, -max(4, w // 40) :].ravel(),
    ])
    bg = float(np.clip(np.percentile(border, 95), 0.88, 1.0))

    raw_ink = np.clip((bg - lum) / max(bg - 0.12, 0.2), 0.0, 1.0)
    raw_ink = np.where(raw_ink < ink_floor, 0.0, raw_ink)
    norm = np.clip((raw_ink - ink_floor) / max(ink_ceil - ink_floor, 0.15), 0.0, 1.0)
    # Slight gamma lift keeps fine engraving hatching crisp when downscaled
    alpha_f = np.power(norm, gamma)
    return np.clip(np.round(alpha_f * 255.0), 0, 255).astype(np.uint8)


def find_valley_cuts(proj: np.ndarray, parts: int, search_ratio: float = 0.10) -> list[int]:
    """Find cut indices along a 1D ink projection by locating widest zero/min valleys."""
    total = len(proj)
    cuts = [0]
    for i in range(1, parts):
        nominal = int(round(i * total / parts))
        radius = max(12, int(round(total * search_ratio)))
        lo = max(cuts[-1] + 16, nominal - radius)
        hi = min(total - 16, nominal + radius)
        window = proj[lo:hi]
        min_val = int(window.min())

        # Prefer the center of the widest contiguous run at min_val (or near-zero ink)
        tol = min_val if min_val > 0 else 0
        best_len = 0
        best_center = nominal
        run_start = None
        for idx, val in enumerate(window):
            if val <= tol:
                if run_start is None:
                    run_start = idx
            elif run_start is not None:
                run_len = idx - run_start
                if run_len > best_len:
                    best_len = run_len
                    best_center = lo + run_start + run_len // 2
                run_start = None
        if run_start is not None:
            run_len = len(window) - run_start
            if run_len > best_len:
                best_len = run_len
                best_center = lo + run_start + run_len // 2

        cuts.append(best_center)
    cuts.append(total)
    return cuts


def clean_cell_alpha(cell: np.ndarray, min_area: int = 12) -> np.ndarray:
    """Drop tiny detached dust specks and stray border fragments."""
    mask = (cell > 20).astype(np.uint8)
    num, labels, stats, _ = cv2.connectedComponentsWithStats(mask, connectivity=8)
    if num <= 1:
        return cell

    h, w = cell.shape
    keep = np.zeros_like(cell, dtype=bool)
    areas = stats[1:, cv2.CC_STAT_AREA]
    max_area = int(areas.max()) if len(areas) else 0

    for lbl in range(1, num):
        x = int(stats[lbl, cv2.CC_STAT_LEFT])
        y = int(stats[lbl, cv2.CC_STAT_TOP])
        cw = int(stats[lbl, cv2.CC_STAT_WIDTH])
        ch = int(stats[lbl, cv2.CC_STAT_HEIGHT])
        area = int(stats[lbl, cv2.CC_STAT_AREA])
        touches_edge = (x <= 1) or (y <= 1) or (x + cw >= w - 1) or (y + ch >= h - 1)

        if area < min_area:
            continue
        if touches_edge and area < max(80, int(max_area * 0.08)):
            continue
        keep[labels == lbl] = True

    cleaned = cell.copy()
    cleaned[~keep] = 0
    return cleaned


def fit_to_square(alpha_cell: np.ndarray, out_size: int, pad_ratio: float = 0.10) -> Image.Image:
    """Tightly crop ink bbox and proportionally center onto a square RGBA mask."""
    ys, xs = np.where(alpha_cell > 18)
    if len(xs) == 0 or len(ys) == 0:
        return Image.new("RGBA", (out_size, out_size), (0, 0, 0, 0))

    x0, x1 = int(xs.min()), int(xs.max()) + 1
    y0, y1 = int(ys.min()), int(ys.max()) + 1
    crop = alpha_cell[y0:y1, x0:x1]

    ch, cw = crop.shape
    target = max(8, int(round(out_size * (1.0 - 2.0 * pad_ratio))))
    scale = min(target / cw, target / ch)
    nw = max(1, int(round(cw * scale)))
    nh = max(1, int(round(ch * scale)))

    crop_img = Image.fromarray(crop, mode="L").resize((nw, nh), resample=Image.Resampling.LANCZOS)
    alpha_canvas = Image.new("L", (out_size, out_size), 0)
    ox = (out_size - nw) // 2
    oy = (out_size - nh) // 2
    alpha_canvas.paste(crop_img, (ox, oy))

    # Pure black RGB ensures zero fringe halo when rendered via CSS mask-image
    zero = Image.new("L", (out_size, out_size), 0)
    return Image.merge("RGBA", (zero, zero, zero, alpha_canvas))


def slice_sheet(
    image_path: Path,
    grid_names: Sequence[Sequence[str]],
    out_dir: Path,
    out_size: int,
    pad_ratio: float,
    ink_floor: float,
    ink_ceil: float,
    gamma: float,
    min_area: int,
) -> list[tuple[str, Image.Image, dict]]:
    rgb = np.array(Image.open(image_path).convert("RGB"))
    alpha = extract_ink_alpha(rgb, ink_floor=ink_floor, ink_ceil=ink_ceil, gamma=gamma)

    rows = len(grid_names)
    cols = len(grid_names[0])
    row_proj = (alpha > 24).sum(axis=1)
    col_proj = (alpha > 24).sum(axis=0)
    y_cuts = find_valley_cuts(row_proj, rows)
    x_cuts = find_valley_cuts(col_proj, cols)

    results = []
    for r in range(rows):
        for c in range(cols):
            name = grid_names[r][c]
            y0, y1 = y_cuts[r], y_cuts[r + 1]
            x0, x1 = x_cuts[c], x_cuts[c + 1]
            cell = clean_cell_alpha(alpha[y0:y1, x0:x1], min_area=min_area)
            rgba = fit_to_square(cell, out_size=out_size, pad_ratio=pad_ratio)
            out_path = out_dir / f"{name}.webp"
            rgba.save(out_path, format="WEBP", quality=95, method=6)

            arr_a = np.array(rgba.getchannel("A"))
            coverage = float((arr_a > 20).mean())
            edge_hit = bool(
                (arr_a[0, :] > 60).any()
                or (arr_a[-1, :] > 60).any()
                or (arr_a[:, 0] > 60).any()
                or (arr_a[:, -1] > 60).any()
            )
            stats = {
                "size": out_path.stat().st_size,
                "coverage": round(coverage * 100, 1),
                "edge_hit": edge_hit,
                "cell_box": (x0, y0, x1, y1),
            }
            results.append((name, rgba, stats))
            print(f"  {name}.webp  bytes={stats['size']:5d}  ink={stats['coverage']:4.1f}%  edge_hit={edge_hit}  cell=({x0}:{x1}, {y0}:{y1})")
    return results


def tint_icon(rgba: Image.Image, hex_color: str, display_size: int) -> Image.Image:
    r = int(hex_color[1:3], 16)
    g = int(hex_color[3:5], 16)
    b = int(hex_color[5:7], 16)
    a = rgba.getchannel("A")
    layer = Image.new("RGBA", rgba.size, (r, g, b, 255))
    layer.putalpha(a)
    if display_size != rgba.size[0]:
        layer = layer.resize((display_size, display_size), resample=Image.Resampling.LANCZOS)
    return layer


def build_qc_sheet(
    emblems: list[tuple[str, Image.Image, dict]],
    ui_icons: list[tuple[str, Image.Image, dict]],
    preview_path: Path,
) -> None:
    cols = 8
    tile_w, tile_h = 136, 128
    margin = 24
    strip_h = 120
    all_items = emblems + ui_icons
    rows = (len(all_items) + cols - 1) // cols

    panel_h = rows * tile_h + 44
    total_w = cols * tile_w + margin * 2
    total_h = panel_h * 2 + strip_h + margin * 4

    canvas = Image.new("RGBA", (total_w, total_h), (235, 232, 227, 255))
    draw = ImageDraw.Draw(canvas)
    try:
        font = ImageFont.truetype("/System/Library/Fonts/Supplemental/Arial.ttf", 12)
        font_b = ImageFont.truetype("/System/Library/Fonts/Supplemental/Arial Bold.ttf", 15)
    except Exception:
        font = ImageFont.load_default()
        font_b = font

    # Panel 1: Light mode (#510B1C burgundy ink on #FCF9F4 cream paper)
    draw.rectangle([margin, margin, total_w - margin, margin + panel_h], fill=(252, 249, 244, 255), outline=(218, 193, 194, 255))
    draw.text((margin + 14, margin + 12), "LIGHT MODE QC — Burgundy #510B1C on Cream #FCF9F4 (64px)", fill=(81, 11, 28, 255), font=font_b)
    for i, (name, rgba, stats) in enumerate(all_items):
        r, c = divmod(i, cols)
        tx = margin + c * tile_w
        ty = margin + 40 + r * tile_h
        draw.rectangle([tx + 6, ty + 4, tx + tile_w - 6, ty + tile_h - 4], outline=(235, 232, 227, 255))
        icon_t = tint_icon(rgba, "#510B1C", 68)
        canvas.alpha_composite(icon_t, (tx + (tile_w - 68) // 2, ty + 14))
        label_col = (186, 26, 26, 255) if stats["edge_hit"] else (84, 66, 68, 255)
        draw.text((tx + 12, ty + 90), name, fill=label_col, font=font)
        draw.text((tx + 12, ty + 105), f"{stats['coverage']}% | {stats['size']//1024}KB", fill=(135, 114, 116, 255), font=font)

    # Panel 2: Dark mode (#E8C084 gold / #E5E2DD ivory on #1C1C19 evening study)
    y2 = margin * 2 + panel_h
    draw.rectangle([margin, y2, total_w - margin, y2 + panel_h], fill=(28, 28, 25, 255), outline=(84, 66, 68, 255))
    draw.text((margin + 14, y2 + 12), "DARK MODE QC — Gold #E8C084 (Emblems) & Ivory #E5E2DD (UI) on #1C1C19", fill=(232, 192, 132, 255), font=font_b)
    for i, (name, rgba, stats) in enumerate(all_items):
        r, c = divmod(i, cols)
        tx = margin + c * tile_w
        ty = y2 + 40 + r * tile_h
        draw.rectangle([tx + 6, ty + 4, tx + tile_w - 6, ty + tile_h - 4], outline=(53, 53, 50, 255))
        ink_hex = "#E8C084" if i < len(emblems) else "#E5E2DD"
        icon_t = tint_icon(rgba, ink_hex, 68)
        canvas.alpha_composite(icon_t, (tx + (tile_w - 68) // 2, ty + 14))
        draw.text((tx + 12, ty + 90), name, fill=(218, 193, 194, 255), font=font)
        draw.text((tx + 12, ty + 105), f"{stats['coverage']}%", fill=(162, 139, 141, 255), font=font)

    # Panel 3: 20px actual-size legibility strip for UI icons
    y3 = margin * 3 + panel_h * 2
    draw.rectangle([margin, y3, total_w - margin, y3 + strip_h], fill=(252, 249, 244, 255), outline=(218, 193, 194, 255))
    draw.text((margin + 14, y3 + 12), "ACTUAL SIZE STRIP (20px & 24px) — Sheet 2 Navigation & UI Icons", fill=(41, 74, 99, 255), font=font_b)
    step = (total_w - margin * 2 - 40) // len(ui_icons)
    for idx, (name, rgba, _) in enumerate(ui_icons):
        cx = margin + 20 + idx * step
        canvas.alpha_composite(tint_icon(rgba, "#1C1C19", 20), (cx + 10, y3 + 46))
        canvas.alpha_composite(tint_icon(rgba, "#510B1C", 24), (cx + 40, y3 + 44))
        draw.text((cx + 2, y3 + 82), name.replace("nav-", "").replace("ui-", ""), fill=(84, 66, 68, 255), font=font)

    preview_path.parent.mkdir(parents=True, exist_ok=True)
    canvas.convert("RGB").save(preview_path, format="PNG")
    print(f"Saved QC contact sheet: {preview_path}")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--emblems", required=True, type=Path)
    parser.add_argument("--ui", required=True, type=Path)
    parser.add_argument(
        "--out-dir",
        type=Path,
        default=Path("/Users/tranhaibang/.gemini/antigravity/scratch/advantageous-divergence-archive/web/public/assets/icons"),
    )
    parser.add_argument(
        "--qc-out",
        type=Path,
        default=Path("/Users/tranhaibang/.gemini/antigravity/brain/ac38ccd1-8e9a-4b10-ba9c-bb0dabc00da1/scratch/icon_qc_preview.png"),
    )
    parser.add_argument("--ink-floor", type=float, default=0.08)
    parser.add_argument("--ink-ceil", type=float, default=0.78)
    parser.add_argument("--gamma", type=float, default=0.85)
    parser.add_argument("--pad", type=float, default=0.10)
    args = parser.parse_args()

    args.out_dir.mkdir(parents=True, exist_ok=True)
    print(f"Slicing emblems (4x4 -> 160x160) from {args.emblems}")
    emblems = slice_sheet(
        args.emblems, SHEET_EMBLEMS, args.out_dir,
        out_size=160, pad_ratio=args.pad, ink_floor=args.ink_floor,
        ink_ceil=args.ink_ceil, gamma=args.gamma, min_area=12,
    )
    print(f"Slicing UI icons (3x4 -> 128x128) from {args.ui}")
    ui_icons = slice_sheet(
        args.ui, SHEET_UI, args.out_dir,
        out_size=128, pad_ratio=args.pad, ink_floor=args.ink_floor,
        ink_ceil=args.ink_ceil, gamma=max(0.72, args.gamma - 0.08), min_area=14,
    )

    total_bytes = sum(s["size"] for _, _, s in emblems + ui_icons)
    print(f"Total icons generated: {len(emblems) + len(ui_icons)} ({total_bytes / 1024:.1f} KB)")
    build_qc_sheet(emblems, ui_icons, args.qc_out)


if __name__ == "__main__":
    main()
