import json
import re
import unicodedata
from pathlib import Path
from typing import Any

POSITIONAL_TYPES = {
    "int", "float", "bool", "choice", "color", "rgb", "rgba",
    "point", "text", "button", "value", "folder", "file", "file_in", "file_out"
}

NON_RANDOMIZABLE_TYPES = {"text", "button", "value", "folder", "file", "file_in", "file_out"}

DEFAULT_KEYPOINT_COLORS = [
    [255, 255, 255],
    [255, 0, 0],
    [0, 255, 0],
    [64, 64, 255],
    [0, 255, 255],
    [255, 0, 255],
    [255, 255, 0],
]

def clamp_channel(val: int) -> int:
    return max(0, min(255, val))

def pango_to_html(text: str) -> str:
    if not text:
        return ""
    text = re.sub(
        r'<span\s+(?:color|foreground)="([^"]+)"([^>]*)>',
        r'<span style="color:\1"\2>',
        text
    )
    return text.lstrip("\n")

_EXTRA_LATIN_TRANS = str.maketrans({
    "æ": "ae", "Æ": "AE",
    "œ": "oe", "Œ": "OE",
    "ø": "o",  "Ø": "O",
    "ł": "l",  "Ł": "L",
    "đ": "d",  "Đ": "D",
    "ð": "d",  "Ð": "D",
    "þ": "th", "Þ": "TH",
    "ß": "ss",
})

def slugify(value: str) -> str:
    normalized = unicodedata.normalize("NFKD", value.translate(_EXTRA_LATIN_TRANS))
    ascii_text = "".join(ch for ch in normalized if not unicodedata.combining(ch))
    return re.sub(r"[^a-zA-Z0-9_-]+", "_", ascii_text).strip("_").lower()

def resolve_thumbnail(thumb_dir: Path, idx: int, command: str, name: str, explicit: str | None = None) -> str | None:
    if not thumb_dir.exists():
        return None
    candidates = []
    if explicit:
        candidates.append(Path(explicit).name)
    candidates.extend([
        f"thumb_{idx:06d}.png",
        f"{slugify(name)}.png",
        f"{command}.png",
    ])
    for c in candidates:
        if (thumb_dir / c).is_file():
            return f"/thumbnails/{c}"
    return None

def parse_gmic_studio_json(json_path: Path, thumb_dir: Path) -> list[dict[str, Any]]:
    data = json.loads(json_path.read_text(encoding="utf-8"))
    raw_categories = data.get("categories", [])

    starts_at_zero = (thumb_dir / "thumb_000000.png").is_file() or not (thumb_dir / "thumb_000001.png").is_file()
    global_filter_idx = -1 if starts_at_zero else 0

    original_thumb_fallback: str | None = None
    for orig_name in ("original.png", "default.png", "none.png"):
        if (thumb_dir / orig_name).is_file():
            original_thumb_fallback = f"/thumbnails/{orig_name}"
            break
    if original_thumb_fallback is None and thumb_dir.parent.is_dir():
        for p in sorted(thumb_dir.parent.glob("default_image_*.png")):
            if p.is_file():
                original_thumb_fallback = f"/api/default-images/{p.name}"
                break

    categories: list[dict[str, Any]] = []
    used_slugs: set[str] = set()

    for cat in raw_categories:
        cat_name = cat.get("name", "Uncategorized")
        filters: list[dict[str, Any]] = []

        for filt in cat.get("filters", []):
            global_filter_idx += 1
            name = filt.get("name", "")
            command = filt.get("command", "_none_")
            preview_cmd = filt.get("command_preview", filt.get("preview_command", ""))
            if preview_cmd == "":
                preview_cmd = command

            has_preview = preview_cmd not in ("_none_", "gui_no_preview")
            raw_zoom = filt.get("zoom_factor", filt.get("preview_factor"))
            raw_zoom_s = "" if raw_zoom is None else str(raw_zoom).strip()
            try:
                zoom_factor = max(0.0, float(raw_zoom_s)) if raw_zoom_s != "" else 1.0
            except ValueError:
                zoom_factor = 1.0
            raw_acc = filt.get("preview_accuracy")
            raw_acc_s = "" if raw_acc is None else str(raw_acc).strip()
            try:
                preview_accuracy = int(float(raw_acc_s)) if raw_acc_s != "" else 0
            except ValueError:
                preview_accuracy = 0

            base_slug = f"{slugify(cat_name)}/{slugify(name)}"
            slug = base_slug
            suffix = 2
            while slug in used_slugs:
                slug = f"{base_slug}_{suffix}"
                suffix += 1
            used_slugs.add(slug)

            widgets: list[dict[str, Any]] = []
            param_idx = 0
            point_color_idx = 0
            point_seed = 12345

            for p in filt.get("parameters", []):
                ptype = p.get("type", "")

                if ptype == "note":
                    widgets.append({
                        "kind": "ui",
                        "type": "note",
                        "html": pango_to_html(str(p.get("text", ""))),
                        "visibility": int(p.get("visibility", 2)),
                    })
                    continue
                if ptype == "separator":
                    widgets.append({
                        "kind": "ui",
                        "type": "separator",
                        "visibility": int(p.get("visibility", 2)),
                    })
                    continue
                if ptype == "link":
                    widgets.append({
                        "kind": "ui",
                        "type": "link",
                        "name": p.get("name", "Link"),
                        "href": p.get("url", p.get("href", "#")),
                        "visibility": int(p.get("visibility", 2)),
                    })
                    continue

                if ptype not in POSITIONAL_TYPES:
                    continue

                if "randomizable" in p:
                    is_randomizable = str(p["randomizable"]) == "1" or p["randomizable"] is True
                else:
                    is_randomizable = ptype not in NON_RANDOMIZABLE_TYPES

                param: dict[str, Any] = {
                    "kind": "param",
                    "index": param_idx,
                    "type": ptype,
                    "name": p.get("name", "_"),
                    "visibility": int(p.get("visibility", 2)),
                    "randomizable": is_randomizable,
                    "responsivity": int(p.get("responsivity", 1)),
                }
                raw_prop = str(p.get("propagation", "") or "").strip()
                if raw_prop in ("+", "-", "*"):
                    param["propagation"] = raw_prop

                # Unified support for "value" (current format) with fallback to "default"
                raw_val = p.get("value", p.get("default"))

                if ptype == "int":
                    param["default"] = int(float(raw_val if raw_val is not None else 0))
                    param["min"] = int(float(p.get("min", 0)))
                    param["max"] = int(float(p.get("max", 100)))
                elif ptype == "float":
                    param["default"] = float(raw_val if raw_val is not None else 0)
                    param["min"] = float(p.get("min", 0))
                    param["max"] = float(p.get("max", 1))
                elif ptype == "bool":
                    raw_b = str(raw_val if raw_val is not None else "0").strip().lower()
                    param["default"] = raw_b in ("1", "true")
                elif ptype == "choice":
                    param["default"] = int(raw_val if raw_val is not None else 0)
                    raw_choices = p.get("choices", {})
                    if isinstance(raw_choices, dict):
                        ordered = sorted(raw_choices.items(), key=lambda kv: int(kv[0]))
                        param["items"] = [str(v) for _, v in ordered]
                    elif isinstance(raw_choices, list):
                        param["items"] = [str(v) for v in raw_choices]
                    else:
                        param["items"] = []
                elif ptype in ("color", "rgb", "rgba"):
                    raw_col = str(raw_val if raw_val is not None else "").strip()
                    if raw_col:
                        parts = [clamp_channel(int(float(c.strip()))) for c in raw_col.split(",") if c.strip()]
                    else:
                        parts = [
                            clamp_channel(int(float(p.get("red", 0)))),
                            clamp_channel(int(float(p.get("green", 0)))),
                            clamp_channel(int(float(p.get("blue", 0)))),
                        ]
                        if ptype == "rgba" or "alpha" in p:
                            parts.append(clamp_channel(int(float(p.get("alpha", 255)))))
                    if len(parts) >= 4:
                        param["type"] = "rgba"
                        param["default"] = parts[:4]
                    else:
                        param["type"] = "rgb"
                        param["default"] = (parts + [0, 0, 0])[:3]
                elif ptype == "point":
                    raw_pt = str(raw_val if raw_val is not None else "").strip()
                    if raw_pt and "," in raw_pt:
                        pts = [s.strip() for s in raw_pt.split(",")]
                        raw_x, raw_y = pts[0], pts[1]
                    else:
                        raw_x = str(p.get("x", "50")).strip()
                        raw_y = str(p.get("y", "50")).strip()

                    x_nan = raw_x.lower() == "nan"
                    y_nan = raw_y.lower() == "nan"
                    px = 50.0 if x_nan else float(raw_x)
                    py = 50.0 if y_nan else float(raw_y)

                    removable_val = int(p.get("removable", 0))
                    is_removable = removable_val != 0
                    if removable_val == -1:
                        default_removed = True
                    elif removable_val == 1:
                        default_removed = (x_nan and y_nan)
                    else:
                        default_removed = False

                    keep_opacity = False
                    alpha_val = 255

                    if "color" in p and p["color"]:
                        col_parts = [s.strip() for s in str(p["color"]).split(",")]
                        r = clamp_channel(int(float(col_parts[0]))) if len(col_parts) > 0 else 255
                        g = clamp_channel(int(float(col_parts[1]))) if len(col_parts) > 1 else r
                        b = clamp_channel(int(float(col_parts[2]))) if len(col_parts) > 2 else r
                        if len(col_parts) > 3:
                            raw_a = int(float(col_parts[3]))
                            keep_opacity = col_parts[3].startswith("-") or raw_a < 0
                            alpha_val = min(255, abs(raw_a))
                    elif "red" in p:
                        r = clamp_channel(int(float(p["red"])))
                        if "green" in p:
                            g = clamp_channel(int(float(p["green"])))
                            b = clamp_channel(int(float(p["blue"]))) if "blue" in p else 0
                        else:
                            g = r
                            b = r
                    else:
                        if point_color_idx < len(DEFAULT_KEYPOINT_COLORS):
                            r, g, b = DEFAULT_KEYPOINT_COLORS[point_color_idx]
                        else:
                            channels = []
                            for _ in range(3):
                                channels.append((point_seed // 65536) % 256)
                                point_seed = (point_seed * 1103515245 + 12345) & 0xFFFFFFFF
                            r, g, b = channels
                        point_color_idx += 1

                    if "alpha" in p:
                        raw_a_str = str(p["alpha"]).strip()
                        raw_a = int(float(raw_a_str))
                        if raw_a_str.startswith("-") or raw_a < 0:
                            keep_opacity = True
                        alpha_val = min(255, abs(raw_a))

                    if str(p.get("keep_opacity", "0")) in ("1", "true", "True"):
                        keep_opacity = True

                    radius_val = 8.0
                    radius_attr = p.get("radius", p.get("size"))
                    if radius_attr is not None:
                        r_str = str(radius_attr).strip()
                        if r_str.endswith("%"):
                            radius_val = -float(r_str[:-1])
                        else:
                            radius_val = float(r_str)
                        radius_val = max(-1000.0, min(10000.0, radius_val))

                    param["default"] = {
                        "x": px,
                        "y": py,
                        "enabled": not default_removed,
                    }
                    param["removable"] = is_removable
                    param["color"] = [r, g, b]
                    param["alpha"] = alpha_val
                    param["radius"] = radius_val
                    param["keepOpacityWhenSelected"] = keep_opacity
                elif ptype == "text":
                    param["default"] = str(raw_val if raw_val is not None else "").strip("\n")
                    param["multiline"] = str(p.get("multiline", "0")) != "0"
                elif ptype == "button":
                    param["default"] = 0
                elif ptype == "value":
                    param["default"] = str(raw_val if raw_val is not None else "0")
                    param["visibility"] = 0
                elif ptype in ("folder", "file", "file_in", "file_out"):
                    param["default"] = ""
                    param["visibility"] = 0

                widgets.append(param)
                param_idx += 1

            filters.append({
                "id": f"{slugify(cat_name)}__{slugify(name)}__{global_filter_idx}",
                "slug": slug,
                "index": global_filter_idx,
                "name": name,
                "category": cat_name,
                "command": command,
                "previewCommand": preview_cmd,
                "hasPreview": has_preview,
                "zoomFactor": zoom_factor,
                "previewAccuracy": preview_accuracy,
                "thumbnail": (
                    resolve_thumbnail(
                        thumb_dir, global_filter_idx, command, name, filt.get("thumbnail")
                    )
                    or (original_thumb_fallback if not has_preview else None)
                ),
                "widgets": widgets,
                "paramCount": param_idx,
            })

        categories.append({"name": cat_name, "filters": filters})
    return categories
