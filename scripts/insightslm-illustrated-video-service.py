#!/usr/bin/env python3
from __future__ import annotations

import hashlib
import io
import json
import logging
import math
import os
import re
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from PIL import Image, ImageDraw, ImageFont, ImageFilter

HOST = "0.0.0.0"
PORT = 15005
REQUEST_TIMEOUT = 120
MAX_SOURCE_CHARS = 18000

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")

STYLE_PRESETS = {
    "realistic": {
        "label": "réaliste cinématographique",
        "bg": (23, 27, 34), "fg": (245, 241, 230), "accent": (210, 172, 94), "accent2": (74, 112, 150),
        "texture": "photo", "font_scale": 1.0,
    },
    "manga": {
        "label": "manga",
        "bg": (245, 244, 238), "fg": (24, 24, 28), "accent": (230, 54, 78), "accent2": (45, 45, 50),
        "texture": "speedlines", "font_scale": 1.05,
    },
    "illustration": {
        "label": "illustration éditoriale",
        "bg": (238, 230, 214), "fg": (42, 48, 56), "accent": (92, 126, 103), "accent2": (196, 112, 74),
        "texture": "paper", "font_scale": 1.0,
    },
    "bd_franco_belge": {
        "label": "BD franco-belge",
        "bg": (251, 239, 202), "fg": (30, 30, 30), "accent": (35, 113, 183), "accent2": (223, 71, 62),
        "texture": "halftone", "font_scale": 1.0,
    },
    "comics": {
        "label": "comics américain",
        "bg": (252, 222, 74), "fg": (20, 22, 30), "accent": (210, 31, 44), "accent2": (36, 91, 185),
        "texture": "halftone", "font_scale": 1.1,
    },
    "noir": {
        "label": "roman graphique noir",
        "bg": (12, 13, 15), "fg": (235, 235, 225), "accent": (180, 180, 170), "accent2": (90, 90, 90),
        "texture": "noir", "font_scale": 1.0,
    },
    "watercolor": {
        "label": "aquarelle",
        "bg": (237, 243, 238), "fg": (45, 65, 75), "accent": (92, 146, 163), "accent2": (205, 143, 115),
        "texture": "watercolor", "font_scale": 1.0,
    },
    "minimal": {
        "label": "minimaliste",
        "bg": (246, 246, 242), "fg": (22, 26, 32), "accent": (20, 20, 20), "accent2": (130, 130, 130),
        "texture": "minimal", "font_scale": 1.0,
    },
}

STOPWORDS = set("""
avec dans pour vous nous mais donc alors cette cette ces des les une que qui quoi dont plus très leur leurs comme aussi être sont cela cette avant après entre sans quand elle elles eux aux sur par pas tout tous toutes même fait faire peut peux avoir aujourd hui voilà sujet exemple langue langues document source explique comprendre manière façon voix ton tons linguistique locuteur locuteurs narrateur
""".split())


def clamp_int(value: Any, default: int, lo: int, hi: int) -> int:
    try:
        n = int(value)
    except Exception:
        return default
    return max(lo, min(hi, n))


def post_error(handler: BaseHTTPRequestHandler, status: int, message: str) -> None:
    body = json.dumps({"error": message}, ensure_ascii=False).encode("utf-8")
    handler.send_response(status)
    handler.send_header("Content-Type", "application/json")
    handler.send_header("Content-Length", str(len(body)))
    handler.send_header("Access-Control-Allow-Origin", "*")
    handler.end_headers()
    handler.wfile.write(body)


def send_bytes(handler: BaseHTTPRequestHandler, status: int, body: bytes, content_type: str) -> None:
    handler.send_response(status)
    handler.send_header("Content-Type", content_type)
    handler.send_header("Content-Length", str(len(body)))
    handler.send_header("Access-Control-Allow-Origin", "*")
    handler.end_headers()
    handler.wfile.write(body)


def download(url: str, dest: Path) -> None:
    req = urllib.request.Request(url, headers={"User-Agent": "InsightsLM-video-service/1.0"})
    with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT) as r:
        if r.status >= 400:
            raise RuntimeError(f"download failed: HTTP {r.status}")
        dest.write_bytes(r.read())


def run(cmd: list[str], timeout: int = 300) -> subprocess.CompletedProcess[str]:
    logging.info("run: %s", " ".join(cmd[:8]) + (" ..." if len(cmd) > 8 else ""))
    proc = subprocess.run(cmd, text=True, capture_output=True, timeout=timeout)
    if proc.returncode != 0:
        raise RuntimeError(f"command failed {proc.returncode}: {' '.join(cmd)}\nSTDOUT:{proc.stdout[-1000:]}\nSTDERR:{proc.stderr[-2000:]}")
    return proc


def audio_duration(path: Path) -> float:
    proc = run([
        "ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", str(path)
    ], timeout=60)
    return max(1.0, float(proc.stdout.strip()))


def clean_text(text: str) -> str:
    text = re.sub(r"\[[^\]]+\]\([^)]*\)", " ", text)
    text = re.sub(r"https?://\S+", " ", text)
    text = re.sub(r"[#*_`>|]+", " ", text)
    text = re.sub(r"\b(Jump to content|Main menu|Navigation|Donate|Create account|Log in|Toggle the table of contents|Edit links)\b", " ", text, flags=re.I)
    text = re.sub(r"\s+", " ", text)
    return text.strip()[:MAX_SOURCE_CHARS]


def keywords(text: str, limit: int = 24) -> list[str]:
    words = re.findall(r"[A-Za-zÀ-ÖØ-öø-ÿ]{4,}", text.lower())
    counts: dict[str, int] = {}
    for w in words:
        if w in STOPWORDS:
            continue
        counts[w] = counts.get(w, 0) + 1
    return [w for w, _ in sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))[:limit]]


def make_beats(source_text: str, n: int, title: str) -> list[dict[str, str]]:
    text = clean_text(source_text)
    sents = [s.strip() for s in re.split(r"(?<=[.!?…])\s+", text) if len(s.strip()) > 50]
    keys = keywords(text, max(12, n * 3))
    beats: list[dict[str, str]] = []
    if not sents:
        sents = [title or "Résumé illustré"]
    for i in range(n):
        sent = sents[min(len(sents) - 1, int(i * len(sents) / max(1, n)))]
        # Prefer French-ish short caption. If source is English, use topic keywords instead of copying too much.
        cap = sent
        if len(cap) > 145:
            cap = cap[:142].rsplit(" ", 1)[0] + "…"
        kw = ", ".join(keys[i * 2:i * 2 + 4]) or title
        beats.append({
            "title": title if i == 0 else f"Séquence {i + 1}",
            "caption": cap,
            "keywords": kw,
        })
    return beats


def font(size: int, bold: bool = False) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    candidates = [
        "/usr/share/fonts/TTF/DejaVuSans-Bold.ttf" if bold else "/usr/share/fonts/TTF/DejaVuSans.ttf",
        "/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf" if bold else "/usr/share/fonts/dejavu/DejaVuSans.ttf",
        "/usr/share/fonts/liberation/LiberationSans-Bold.ttf" if bold else "/usr/share/fonts/liberation/LiberationSans-Regular.ttf",
    ]
    for c in candidates:
        if Path(c).exists():
            return ImageFont.truetype(c, size=size)
    return ImageFont.load_default()


def wrap(draw: ImageDraw.ImageDraw, text: str, fnt: ImageFont.ImageFont, max_width: int) -> list[str]:
    words = text.split()
    lines: list[str] = []
    cur = ""
    for w in words:
        cand = f"{cur} {w}".strip()
        if draw.textbbox((0, 0), cand, font=fnt)[2] <= max_width or not cur:
            cur = cand
        else:
            lines.append(cur)
            cur = w
    if cur:
        lines.append(cur)
    return lines


def draw_texture(img: Image.Image, preset: dict[str, Any], seed: int) -> None:
    draw = ImageDraw.Draw(img, "RGBA")
    w, h = img.size
    bg = preset["bg"]
    accent = preset["accent"]
    accent2 = preset["accent2"]
    texture = preset["texture"]
    if texture in {"paper", "watercolor", "photo"}:
        for i in range(180):
            x = (seed * 37 + i * 97) % w
            y = (seed * 53 + i * 61) % h
            r = 18 + (i * 7) % 80
            col = accent if i % 2 else accent2
            alpha = 10 if texture != "watercolor" else 18
            draw.ellipse((x-r, y-r, x+r, y+r), fill=(*col, alpha))
    if texture == "speedlines":
        cx, cy = w * 0.72, h * 0.34
        for i in range(80):
            ang = (i / 80) * math.tau
            x1 = cx + math.cos(ang) * 70
            y1 = cy + math.sin(ang) * 70
            x2 = cx + math.cos(ang) * max(w, h)
            y2 = cy + math.sin(ang) * max(w, h)
            draw.line((x1, y1, x2, y2), fill=(*accent2, 35), width=2)
    if texture == "halftone":
        step = max(18, min(w, h) // 38)
        for y in range(0, h, step):
            for x in range(0, w, step):
                r = ((x + y + seed) % (step * 3)) / (step * 3) * step * 0.35
                draw.ellipse((x-r, y-r, x+r, y+r), fill=(*accent2, 45))
    if texture == "noir":
        for i in range(45):
            x = (seed * 73 + i * 137) % w
            draw.polygon([(x, 0), (x + w * .16, 0), (x - w * .25, h), (x - w * .42, h)], fill=(255, 255, 230, 18))


def draw_panel(path: Path, beat: dict[str, str], style: str, aspect: str, idx: int, total: int) -> None:
    preset = STYLE_PRESETS.get(style, STYLE_PRESETS["illustration"])
    if aspect == "portrait":
        w, h = 1080, 1920
    else:
        w, h = 1920, 1080
    img = Image.new("RGB", (w, h), preset["bg"])
    draw_texture(img, preset, idx + 17)
    draw = ImageDraw.Draw(img, "RGBA")
    fg = preset["fg"]
    accent = preset["accent"]
    accent2 = preset["accent2"]

    margin = int(w * 0.07)
    top = int(h * 0.08)
    # Main illustration block
    box_h = int(h * (0.52 if aspect == "landscape" else 0.46))
    draw.rounded_rectangle((margin, top, w - margin, top + box_h), radius=36, fill=(*accent, 58), outline=(*fg, 190), width=5)

    # Abstract consistent motif: topic map + panels/bubbles.
    cx, cy = w // 2, top + box_h // 2
    radius = min(w, h) * 0.13
    for j in range(7):
        ang = (j / 7) * math.tau + idx * 0.18
        x = cx + math.cos(ang) * radius * (1.4 + (j % 3) * 0.25)
        y = cy + math.sin(ang) * radius * (0.9 + (j % 2) * 0.25)
        rr = min(w, h) * (0.035 + (j % 3) * 0.012)
        draw.line((cx, cy, x, y), fill=(*fg, 90), width=4)
        draw.ellipse((x-rr, y-rr, x+rr, y+rr), fill=(*accent2, 175), outline=(*fg, 220), width=4)
    draw.ellipse((cx-radius*.55, cy-radius*.55, cx+radius*.55, cy+radius*.55), fill=(*preset["bg"], 235), outline=(*fg, 230), width=5)

    # Style badge.
    badge = preset["label"].upper()
    badge_font = font(int(h * 0.026), bold=True)
    draw.rounded_rectangle((margin + 26, top + 26, margin + 26 + draw.textbbox((0,0), badge, font=badge_font)[2] + 44, top + 78), radius=22, fill=(*fg, 210))
    draw.text((margin + 48, top + 35), badge, fill=(*preset["bg"], 255), font=badge_font)

    title_font = font(int(h * 0.055 * preset.get("font_scale", 1.0)), bold=True)
    cap_font = font(int(h * 0.035 * preset.get("font_scale", 1.0)), bold=False)
    small_font = font(int(h * 0.024), bold=False)

    text_top = top + box_h + int(h * 0.055)
    title = beat.get("title") or "Résumé illustré"
    if idx > 0 and title.startswith("Séquence"):
        title = beat.get("keywords", title).split(",")[0].capitalize()
    title_lines = wrap(draw, title, title_font, w - margin * 2)
    y = text_top
    for line in title_lines[:2]:
        draw.text((margin, y), line, fill=(*fg, 255), font=title_font)
        y += int(h * 0.068)

    caption_lines = wrap(draw, beat.get("caption", ""), cap_font, w - margin * 2)
    y += int(h * 0.018)
    for line in caption_lines[:5 if aspect == "portrait" else 3]:
        draw.text((margin, y), line, fill=(*fg, 235), font=cap_font)
        y += int(h * 0.047)

    kws = beat.get("keywords", "")
    if kws:
        draw.text((margin, h - int(h * 0.08)), kws, fill=(*accent2, 245), font=small_font)
    draw.text((w - margin - 180, h - int(h * 0.08)), f"{idx + 1}/{total}", fill=(*fg, 190), font=small_font)

    # mild sharpen/blur for non-minimal texture
    if preset["texture"] in {"watercolor", "photo"}:
        img = img.filter(ImageFilter.UnsharpMask(radius=1.5, percent=105, threshold=3))
    img.save(path, quality=94)


def build_video(payload: dict[str, Any]) -> bytes:
    audio_url = str(payload.get("audio_url") or "")
    if not audio_url.startswith("http"):
        raise ValueError("audio_url is required")
    style = str(payload.get("style") or "illustration").strip().lower()
    if style not in STYLE_PRESETS:
        style = "illustration"
    aspect = str(payload.get("aspect") or "landscape").strip().lower()
    if aspect not in {"landscape", "portrait"}:
        aspect = "landscape"
    interval = clamp_int(payload.get("interval_seconds"), 8, 5, 10)
    title = str(payload.get("title") or "Résumé illustré").strip()[:120]
    source_text = str(payload.get("source_text") or "")

    with tempfile.TemporaryDirectory(prefix="insightslm-video-") as td:
        work = Path(td)
        audio = work / "audio_input"
        download(audio_url, audio)
        dur = audio_duration(audio)
        n = max(1, min(90, math.ceil(dur / interval)))
        logging.info("video request duration=%.1fs interval=%ds slides=%d style=%s aspect=%s", dur, interval, n, style, aspect)
        beats = make_beats(source_text, n, title)
        images: list[Path] = []
        for i, beat in enumerate(beats):
            img_path = work / f"slide_{i:04d}.jpg"
            draw_panel(img_path, beat, style, aspect, i, n)
            images.append(img_path)
        concat = work / "slides.txt"
        with concat.open("w", encoding="utf-8") as f:
            for img in images:
                f.write(f"file '{img}'\n")
                f.write(f"duration {interval}\n")
            f.write(f"file '{images[-1]}'\n")
        out = work / "video.mp4"
        vf = "scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2" if aspect == "portrait" else "scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2"
        run([
            "ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", str(concat), "-i", str(audio),
            "-vf", vf, "-shortest", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-r", "30",
            "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart", str(out)
        ], timeout=900)
        return out.read_bytes()


class Handler(BaseHTTPRequestHandler):
    server_version = "insightslm-illustrated-video/1.0"

    def log_message(self, fmt: str, *args: Any) -> None:
        logging.info("%s - %s", self.address_string(), fmt % args)

    def do_GET(self) -> None:
        if self.path == "/health":
            send_bytes(self, 200, b'{"ok":true}', "application/json")
        else:
            post_error(self, 404, "not found")

    def do_OPTIONS(self) -> None:
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "content-type, authorization")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.end_headers()

    def do_POST(self) -> None:
        if self.path != "/v1/video/illustrated":
            post_error(self, 404, "not found")
            return
        try:
            length = int(self.headers.get("content-length", "0"))
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
            started = time.time()
            blob = build_video(payload)
            logging.info("video generated bytes=%d elapsed=%.1fs", len(blob), time.time() - started)
            send_bytes(self, 200, blob, "video/mp4")
        except Exception as e:
            logging.exception("video generation failed")
            post_error(self, 500, str(e))


def main() -> int:
    httpd = ThreadingHTTPServer((HOST, PORT), Handler)
    logging.info("listening on %s:%d", HOST, PORT)
    httpd.serve_forever()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
