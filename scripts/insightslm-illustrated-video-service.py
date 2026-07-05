#!/usr/bin/env python3
"""
InsightsLM Illustrated Video Service v2

Pipeline:
  1. Download audio
  2. Transcribe with faster-whisper (CPU, tiny/base model)
  3. Split transcript into segments aligned with the requested interval
  4. For each segment, ask Ollama LLM to generate an image prompt
  5. Generate images via FAL.ai (FLUX 2) for real illustrations,
     or fall back to Pillow typographic panels
  6. Assemble MP4 with ffmpeg (image slideshow + audio)

Environment:
  FAL_KEY          – API key for FAL.ai image generation (required for AI images)
  OLLAMA_URL       – Ollama API endpoint (default: http://127.0.0.1:11434)
  OLLAMA_MODEL     – Model name for prompt generation (default: qwythos:9b-q4)
  WHISPER_MODEL    – Whisper model size (default: base)
  WHISPER_VENV     – Path to Python venv with faster-whisper (default: ComfyUI .venv)
"""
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
import threading
from pathlib import Path
from typing import Any

from PIL import Image, ImageDraw, ImageFont, ImageFilter

HOST = "0.0.0.0"
PORT = 15005
REQUEST_TIMEOUT = 300
MAX_SOURCE_CHARS = 18000
FAL_API_URL = "https://fal.run/fal-ai/flux/schnell"

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")

# ---------------------------------------------------------------------------
# Style presets – used for Pillow fallback & LLM style hints
# ---------------------------------------------------------------------------
STYLE_PRESETS = {
    "realistic": {
        "label": "photorealistic cinematic",
        "prompt_hint": "photorealistic, cinematic lighting, 8k, detailed",
        "bg": (23, 27, 34), "fg": (245, 241, 230), "accent": (210, 172, 94), "accent2": (74, 112, 150),
        "texture": "photo", "font_scale": 1.0,
    },
    "manga": {
        "label": "manga illustration",
        "prompt_hint": "manga style, black and white with red accents, dynamic composition",
        "bg": (245, 244, 238), "fg": (24, 24, 28), "accent": (230, 54, 78), "accent2": (45, 45, 50),
        "texture": "speedlines", "font_scale": 1.05,
    },
    "illustration": {
        "label": "editorial illustration",
        "prompt_hint": "editorial illustration, clean lines, muted earth tones, thoughtful composition",
        "bg": (238, 230, 214), "fg": (42, 48, 56), "accent": (92, 126, 103), "accent2": (196, 112, 74),
        "texture": "paper", "font_scale": 1.0,
    },
    "bd_franco_belge": {
        "label": "Franco-Belgian comic",
        "prompt_hint": "Franco-Belgian comic style, ligne claire, vivid colors, Tintin-inspired",
        "bg": (251, 239, 202), "fg": (30, 30, 30), "accent": (35, 113, 183), "accent2": (223, 71, 62),
        "texture": "halftone", "font_scale": 1.0,
    },
    "comics": {
        "label": "American comics",
        "prompt_hint": "American superhero comic style, bold ink lines, dramatic shading, vivid colors",
        "bg": (252, 222, 74), "fg": (20, 22, 30), "accent": (210, 31, 44), "accent2": (36, 91, 185),
        "texture": "halftone", "font_scale": 1.1,
    },
    "noir": {
        "label": "noir graphic novel",
        "prompt_hint": "noir graphic novel style, high contrast black and white, dramatic shadows, moody",
        "bg": (12, 13, 15), "fg": (235, 235, 225), "accent": (180, 180, 170), "accent2": (90, 90, 90),
        "texture": "noir", "font_scale": 1.0,
    },
    "watercolor": {
        "label": "watercolor",
        "prompt_hint": "watercolor painting, soft washes, gentle gradients, artistic, delicate",
        "bg": (237, 243, 238), "fg": (45, 65, 75), "accent": (92, 146, 163), "accent2": (205, 143, 115),
        "texture": "watercolor", "font_scale": 1.0,
    },
    "minimal": {
        "label": "minimalist",
        "prompt_hint": "minimalist flat illustration, clean geometric shapes, limited color palette, modern",
        "bg": (246, 246, 242), "fg": (22, 26, 32), "accent": (20, 20, 20), "accent2": (130, 130, 130),
        "texture": "minimal", "font_scale": 1.0,
    },
}

# ---------------------------------------------------------------------------
# Utilities
# ---------------------------------------------------------------------------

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
    req = urllib.request.Request(url, headers={"User-Agent": "InsightsLM-video-service/2.0"})
    with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT) as r:
        if r.status >= 400:
            raise RuntimeError(f"download failed: HTTP {r.status}")
        dest.write_bytes(r.read())


def run(cmd: list[str], timeout: int = 900) -> subprocess.CompletedProcess[str]:
    logging.info("run: %s", " ".join(cmd[:8]) + (" ..." if len(cmd) > 8 else ""))
    proc = subprocess.run(cmd, text=True, capture_output=True, timeout=timeout)
    if proc.returncode != 0:
        raise RuntimeError(f"command failed {proc.returncode}: {' '.join(cmd)}\nSTDOUT:{proc.stdout[-1000:]}\nSTDERR:{proc.stderr[-2000:]}")
    return proc


def audio_duration(path: Path) -> float:
    proc = run([
        "ffprobe", "-v", "error", "-show_entries", "format=duration",
        "-of", "default=noprint_wrappers=1:nokey=1", str(path)
    ], timeout=60)
    return max(1.0, float(proc.stdout.strip()))


# ---------------------------------------------------------------------------
# Whisper transcription
# ---------------------------------------------------------------------------

def transcribe_audio(audio_path: Path) -> list[dict]:
    """Transcribe audio with faster-whisper, return segments with timestamps."""
    import importlib
    whisper_venv = os.environ.get("WHISPER_VENV", "/home/francois/comfy/ComfyUI/.venv/bin/python")
    model_size = os.environ.get("WHISPER_MODEL", "base")

    # Run Whisper in a subprocess using the ComfyUI venv
    script = f'''
import json, sys
from faster_whisper import WhisperModel
model = WhisperModel("{model_size}", device="cpu", compute_type="int8")
segments, info = model.transcribe(sys.argv[1], language=None, word_timestamps=False)
result = []
for seg in segments:
    result.append({{"start": seg.start, "end": seg.end, "text": seg.text.strip()}})
json.dump(result, sys.stdout, ensure_ascii=False)
'''
    tmp_script = audio_path.parent / "_whisper_transcribe.py"
    tmp_script.write_text(script)

    proc = subprocess.run(
        [whisper_venv, str(tmp_script), str(audio_path)],
        capture_output=True, text=True, timeout=600
    )
    if proc.returncode != 0:
        logging.error("Whisper failed: %s", proc.stderr[-500:])
        # Fallback: return empty segments
        return []

    segments = json.loads(proc.stdout)
    logging.info("Whisper: %d segments, language auto-detected", len(segments))
    return segments


def align_segments_to_intervals(segments: list[dict], interval: int, total_duration: float) -> list[dict]:
    """Group Whisper segments into intervals of ~`interval` seconds."""
    n_images = max(1, min(90, math.ceil(total_duration / interval)))
    actual_interval = total_duration / n_images

    aligned = []
    for i in range(n_images):
        start = i * actual_interval
        end = min((i + 1) * actual_interval, total_duration)
        # Collect text from segments that overlap this interval
        texts = []
        for seg in segments:
            if seg["start"] >= start - 0.5 and seg["end"] <= end + 0.5:
                texts.append(seg["text"])
            elif seg["start"] < end and seg["end"] > start:
                # Partial overlap
                texts.append(seg["text"])
        combined = " ".join(texts).strip()
        if not combined:
            combined = "..."
        aligned.append({
            "index": i,
            "start": start,
            "end": end,
            "text": combined,
        })
    return aligned


# ---------------------------------------------------------------------------
# LLM prompt generation via Ollama
# ---------------------------------------------------------------------------

def generate_image_prompts(segments: list[dict], style: str, title: str, source_text: str = "") -> list[str]:
    """Ask Ollama LLM to generate an image prompt for each segment."""
    ollama_url = os.environ.get("OLLAMA_URL", "http://127.0.0.1:11434")
    ollama_model = os.environ.get("OLLAMA_MODEL", "qwythos:9b-q4")
    preset = STYLE_PRESETS.get(style, STYLE_PRESETS["illustration"])

    prompts = []
    # Process in batches of 5 segments to save API calls
    batch_size = 5
    for batch_start in range(0, len(segments), batch_size):
        batch = segments[batch_start:batch_start + batch_size]
        numbered_texts = []
        for i, seg in enumerate(batch):
            numbered_texts.append(f"[{batch_start + i + 1}] {seg['text']}")

        # Provide source context so the LLM can include historically accurate details
        context_block = ""
        if source_text:
            # Use more context — 6000 chars — so the LLM has enough historical detail
            ctx = source_text[:6000].strip()
            if ctx:
                context_block = f"\n\nSOURCE MATERIAL (use this to extract the exact time period, locations, key figures, and historical details):\n{ctx}"

        system_msg = (
            "You are an art director creating image prompts for an illustrated video about: "
            f"{title}. "
            "For each numbered text segment, generate ONE detailed image prompt in English. "
            f"The overall style is: {preset['label']}. {preset['prompt_hint']}. "
            "\n\n"
            "MANDATORY RULES:\n"
            "1. FIRST identify the exact time period (century/decade) and location for each segment.\n"
            "2. Include period-accurate details: clothing, architecture, technology, weapons, ships, "
            "uniforms, landscapes, geography, cultural elements. The viewer must instantly recognize the era.\n"
            "3. ABSOLUTELY NO anachronisms. If the text is about the 19th century Opium Wars, "
            "there must be NO modern buildings, NO electric lights, NO plastic, NO contemporary clothing. "
            "Everything must be from the correct century.\n"
            "4. Each prompt must explicitly state the time period and setting, e.g. "
            "'China, 1840, during the First Opium War' or 'London, 1856, Victorian era'.\n"
            "5. Describe specific visual elements: 'Qing dynasty mandarin robes', 'British redcoat uniforms "
            "with pith helmets', 'wooden sailing ships with cannons', 'opium pipes and lacquered boxes'.\n"
            "6. Each prompt should visually represent the MEANING and CONTENT of the text, "
            "not just describe the words literally. Be creative and evocative.\n"
            "7. Output ONLY the prompts, one per line, prefixed with the same [number]. "
            "Each prompt should be 50-100 words."
            f"{context_block}"
        )
        user_msg = "\n".join(numbered_texts)

        payload = json.dumps({
            "model": ollama_model,
            "system": system_msg,
            "prompt": user_msg,
            "stream": False,
            "options": {"num_predict": 800, "temperature": 0.7},
        }).encode()

        req = urllib.request.Request(
            f"{ollama_url}/api/generate",
            data=payload,
            headers={"Content-Type": "application/json"},
        )
        try:
            with urllib.request.urlopen(req, timeout=120) as resp:
                data = json.loads(resp.read().decode())
                response_text = data.get("response", "")
        except Exception as e:
            logging.warning("Ollama call failed for batch %d: %s", batch_start, e)
            # Fallback: use text itself as prompt
            for seg in batch:
                prompts.append(f"{preset['prompt_hint']}, {seg['text'][:100]}")
            continue

        # Parse numbered prompts from response
        logging.info("LLM image prompts response (%d chars): %s", len(response_text), response_text[:2000])
        for line in response_text.strip().split("\n"):
            line = line.strip()
            if not line:
                continue
            # Extract prompt text after [number]
            m = re.match(r"\[(\d+)\]\s*(.*)", line)
            if m:
                idx = int(m.group(1)) - 1
                prompt_text = m.group(2).strip()
                if idx >= len(prompts) and idx < batch_start + len(batch):
                    # Pad if needed
                    while len(prompts) < idx:
                        prompts.append(f"{preset['prompt_hint']}, illustration of: {segments[len(prompts)]['text'][:80]}")
                    prompts.append(prompt_text)

        # Fill any missing prompts in this batch
        while len(prompts) < batch_start + len(batch):
            seg_idx = len(prompts)
            prompts.append(f"{preset['prompt_hint']}, illustration of: {segments[seg_idx]['text'][:80]}")

    return prompts[:len(segments)]


# ---------------------------------------------------------------------------
# Image generation via FAL.ai
# ---------------------------------------------------------------------------

def generate_image_fal(prompt: str, aspect: str, style: str, index: int) -> bytes | None:
    """Generate an image via FAL.ai synchronous REST API and return image bytes."""
    fal_key = os.environ.get("FAL_KEY", "")
    if not fal_key:
        return None

    preset = STYLE_PRESETS.get(style, STYLE_PRESETS["illustration"])
    full_prompt = f"{prompt}, {preset['prompt_hint']}"
    logging.info("FAL prompt [%d]: %s", index, full_prompt[:300])

    if aspect == "landscape":
        img_size = {"width": 1024, "height": 576}
    else:
        img_size = {"width": 576, "height": 1024}

    payload = json.dumps({
        "prompt": full_prompt,
        "image_size": img_size,
        "num_inference_steps": 4,
    }).encode()

    headers = {
        "Content-Type": "application/json",
        "Authorization": f"Key {fal_key}",
    }

    try:
        req = urllib.request.Request(FAL_API_URL, data=payload, headers=headers)
        with urllib.request.urlopen(req, timeout=120) as resp:
            data = json.loads(resp.read().decode())

        # FAL schnell returns: {"images": [{"url": "...", "width": ..., "height": ...}]}
        images = data.get("images", [])
        if not images:
            # Try alternate key (some models return "image" directly)
            image_url = data.get("image", "")
        else:
            image_url = images[0].get("url", "")

        if not image_url:
            logging.error("FAL: no image URL in response: %s", list(data.keys()))
            return None

        img_req = urllib.request.Request(image_url)
        with urllib.request.urlopen(img_req, timeout=60) as img_resp:
            return img_resp.read()

    except Exception as e:
        logging.warning("FAL.ai image %d failed: %s", index, e)
        return None


# ---------------------------------------------------------------------------
# Pillow fallback panels (v1-style)
# ---------------------------------------------------------------------------

STOPWORDS = set("""
avec dans pour vous nous mais donc alors cette cette ces des les une que qui quoi dont plus très leur leurs comme aussi être sont cela cette avant après entre sans quand elle elles eux aux sur par pas tout tous toutes même fait faire peut peux avoir aujourd hui voilà sujet exemple langue langues document source explique comprendre manière façon voix ton tons linguistique locuteur locuteurs narrateur
""".split())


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


def draw_panel(path: Path, text: str, style: str, aspect: str, idx: int, total: int) -> None:
    """Pillow fallback: draw a typographic panel with the transcript text."""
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
    box_h = int(h * (0.52 if aspect == "landscape" else 0.46))
    draw.rounded_rectangle((margin, top, w - margin, top + box_h), radius=36, fill=(*accent, 58), outline=(*fg, 190), width=5)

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

    badge = preset["label"].upper()
    badge_font = font(int(h * 0.026), bold=True)
    draw.rounded_rectangle((margin + 26, top + 26, margin + 26 + draw.textbbox((0,0), badge, font=badge_font)[2] + 44, top + 78), radius=22, fill=(*fg, 210))
    draw.text((margin + 48, top + 35), badge, fill=(*preset["bg"], 255), font=badge_font)

    cap_font = font(int(h * 0.035 * preset.get("font_scale", 1.0)), bold=False)
    small_font = font(int(h * 0.024), bold=False)

    text_top = top + box_h + int(h * 0.055)
    display_text = text if len(text) <= 200 else text[:197] + "..."
    caption_lines = wrap(draw, display_text, cap_font, w - margin * 2)
    y = text_top
    max_lines = 8 if aspect == "portrait" else 5
    for line in caption_lines[:max_lines]:
        draw.text((margin, y), line, fill=(*fg, 235), font=cap_font)
        y += int(h * 0.047)

    draw.text((w - margin - 60, h - int(h * 0.08)), f"{idx + 1}/{total}", fill=(*fg, 190), font=small_font)

    if preset["texture"] in {"watercolor", "photo"}:
        img = img.filter(ImageFilter.UnsharpMask(radius=1.5, percent=105, threshold=3))
    img.save(path, quality=94)


# ---------------------------------------------------------------------------
# Main video builder
# ---------------------------------------------------------------------------

def build_video(payload: dict[str, Any]) -> bytes:
    notebook_id = str(payload.get("notebook_id") or "unknown")
    audio_url = str(payload.get("audio_url") or "")
    # If no audio_url or it's expired/invalid, download directly from Supabase
    supabase_url = os.environ.get("SUPABASE_URL", "")
    service_key = os.environ.get("SERVICE_ROLE_KEY", "")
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
        # Download audio: prefer direct Supabase Storage access (avoids expired signed URLs).
        # Current local TTS workflow writes audio/<notebook>/speech; older Gemini workflow used audio/<notebook>/tts.
        audio_downloaded = False
        if supabase_url and service_key and notebook_id and notebook_id != "unknown":
            for audio_name in ("speech", "tts"):
                audio_storage_url = f"{supabase_url}/storage/v1/object/audio/{notebook_id}/{audio_name}"
                logging.info("Downloading audio from Supabase Storage: %s", audio_storage_url)
                req = urllib.request.Request(
                    audio_storage_url,
                    headers={"Authorization": f"Bearer {service_key}", "apikey": service_key},
                )
                try:
                    with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT) as r:
                        audio.write_bytes(r.read())
                        audio_downloaded = True
                        logging.info("Audio downloaded from Supabase Storage (%s): %d bytes", audio_name, audio.stat().st_size)
                        break
                except Exception as e:
                    logging.warning("Supabase audio download failed for %s: %s", audio_name, e)
        if not audio_downloaded and audio_url.startswith("http"):
            logging.info("Downloading audio from signed audio_url fallback")
            download(audio_url, audio)
            audio_downloaded = True
        if not audio_downloaded:
            raise ValueError("Could not download audio: no valid source")
        dur = audio_duration(audio)
        n = max(1, min(90, math.ceil(dur / interval)))
        logging.info("video request: duration=%.1fs interval=%ds slides=%d style=%s aspect=%s",
                     dur, interval, n, style, aspect)

        # Step 1: Transcribe audio
        update_progress(notebook_id, "Transcription audio en cours...")
        logging.info("Step 1: Transcribing audio with Whisper...")
        whisper_segments = transcribe_audio(audio)
        update_progress(notebook_id, f"Transcription terminée ({len(whisper_segments)} segments)")

        # Step 2: Align to intervals
        if whisper_segments:
            logging.info("Step 2: Aligning %d Whisper segments to %d intervals", len(whisper_segments), n)
            aligned = align_segments_to_intervals(whisper_segments, interval, dur)
        else:
            # Fallback: split source_text evenly
            logging.warning("No Whisper segments, falling back to source_text splitting")
            aligned = []
            chunk_size = max(100, len(source_text) // n)
            for i in range(n):
                start = i * chunk_size
                chunk = source_text[start:start + chunk_size].strip()
                if not chunk:
                    chunk = "..."
                aligned.append({"index": i, "start": i * interval, "end": (i + 1) * interval, "text": chunk})

        # Step 3: Generate image prompts via LLM
        update_progress(notebook_id, "Génération des descriptions d'images...")
        logging.info("Step 3: Generating image prompts via Ollama LLM...")
        prompts = generate_image_prompts(aligned, style, title, source_text)

        # Step 4: Generate images (FAL.ai or Pillow fallback)
        logging.info("Step 4: Generating %d images...", n)
        fal_key = os.environ.get("FAL_KEY", "")
        images: list[Path] = []
        for i, prompt in enumerate(prompts):
            img_path = work / f"slide_{i:04d}.jpg"
            if fal_key:
                img_bytes = generate_image_fal(prompt, aspect, style, i)
                if img_bytes:
                    # Convert PNG to JPEG for ffmpeg
                    pil_img = Image.open(io.BytesIO(img_bytes))
                    # Resize to target resolution
                    target_w, target_h = (1920, 1080) if aspect == "landscape" else (1080, 1920)
                    pil_img = pil_img.resize((target_w, target_h), Image.LANCZOS)
                    pil_img.save(img_path, "JPEG", quality=92)
                    images.append(img_path)
                    logging.info("  slide %d/%d: FAL.ai image OK", i + 1, n)
                    update_progress(notebook_id, f"Image {i + 1}/{n}")
                    continue

            # Pillow fallback
            draw_panel(img_path, aligned[i]["text"], style, aspect, i, n)
            images.append(img_path)
            logging.info("  slide %d/%d: Pillow panel (no FAL key or generation failed)", i + 1, n)

        # Step 5: Assemble video with ffmpeg
        update_progress(notebook_id, "Assemblage de la vidéo...")
        logging.info("Step 5: Assembling MP4 with ffmpeg...")
        concat = work / "slides.txt"
        with concat.open("w", encoding="utf-8") as f:
            for img in images:
                f.write(f"file '{img}'\n")
                f.write(f"duration {interval}\n")
            f.write(f"file '{images[-1]}'\n")
        out = work / "video.mp4"
        vf = ("scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2"
              if aspect == "landscape" else
              "scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2")
        run([
            "ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", str(concat),
            "-i", str(audio),
            "-vf", vf, "-shortest",
            "-c:v", "libx264", "-pix_fmt", "yuv420p", "-r", "30",
            "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart",
            str(out)
        ], timeout=900)

        logging.info("Video assembled: %d bytes", out.stat().st_size)
        return out.read_bytes()


# ---------------------------------------------------------------------------
# HTTP handler
# ---------------------------------------------------------------------------


# ---------------------------------------------------------------------------
# Supabase upload helpers
# ---------------------------------------------------------------------------

def upload_video_to_supabase(notebook_id: str, video_bytes: bytes, style: str, aspect: str, interval_seconds: int) -> None:
    """Upload generated video to Supabase Storage and update notebook record."""
    supabase_url = os.environ.get("SUPABASE_URL", "")
    service_key = os.environ.get("SERVICE_ROLE_KEY", "")
    if not supabase_url or not service_key:
        logging.warning("SUPABASE_URL/SERVICE_ROLE_KEY not set, skipping upload")
        return

    video_path = f"{notebook_id}/illustrated-video.mp4"
    upload_url = f"{supabase_url}/storage/v1/object/videos/{video_path}"

    logging.info("Uploading video to Supabase: %s (%d bytes)", upload_url, len(video_bytes))
    req = urllib.request.Request(
        upload_url,
        data=video_bytes,
        headers={
            "Authorization": f"Bearer {service_key}",
            "apikey": service_key,
            "Content-Type": "video/mp4",
            "x-upsert": "true",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            if r.status not in (200, 201):
                logging.error("Supabase upload failed: %d %s", r.status, r.read()[:500])
                return
            logging.info("Supabase upload OK: %d", r.status)
    except Exception as e:
        logging.error("Supabase upload error: %s", e)
        return

    # Create signed URL
    sign_url = f"{supabase_url}/storage/v1/object/sign/videos"
    sign_payload = json.dumps({"expiresIn": 86400, "paths": [video_path]}).encode()
    req2 = urllib.request.Request(
        sign_url,
        data=sign_payload,
        headers={
            "Authorization": f"Bearer {service_key}",
            "apikey": service_key,
            "Content-Type": "application/json",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req2, timeout=30) as r2:
            sign_data = json.loads(r2.read())
            signed_url = sign_data[0].get("signedURL", "") if isinstance(sign_data, list) else ""
            if not signed_url:
                logging.error("No signedURL in response: %s", sign_data)
                return
            public_url = f"{supabase_url}/storage/v1{signed_url}"
    except Exception as e:
        logging.error("Supabase sign URL error: %s", e)
        return

    # Update notebook
    expires_at = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(time.time() + 86400))
    patch_url = f"{supabase_url}/rest/v1/notebooks?id=eq.{notebook_id}"
    patch_payload = json.dumps({
        "video_overview_url": public_url,
        "video_url_expires_at": expires_at,
        "video_overview_generation_status": "completed",
        "video_overview_style": style,
        "video_overview_aspect": aspect,
        "video_overview_interval_seconds": interval_seconds,
    }).encode()
    req3 = urllib.request.Request(
        patch_url,
        data=patch_payload,
        headers={
            "Authorization": f"Bearer {service_key}",
            "apikey": service_key,
            "Content-Type": "application/json",
            "Prefer": "return=minimal",
        },
        method="PATCH",
    )
    try:
        with urllib.request.urlopen(req3, timeout=30) as r3:
            logging.info("Notebook %s updated: video_overview_generation_status=completed", notebook_id)
            update_progress(notebook_id, "")
    except Exception as e:
        logging.error("Supabase notebook update error: %s", e)




# ---------------------------------------------------------------------------
# Progress reporting – push progress to notebooks.video_overview_progress
# ---------------------------------------------------------------------------

def update_progress(notebook_id: str, message: str) -> None:
    """Update the video_overview_progress column so the frontend can show live progress."""
    supabase_url = os.environ.get("SUPABASE_URL", "")
    service_key = os.environ.get("SERVICE_ROLE_KEY", "")
    if not supabase_url or not service_key:
        return
    patch_url = f"{supabase_url}/rest/v1/notebooks?id=eq.{notebook_id}"
    payload = json.dumps({"video_overview_progress": message}).encode()
    req = urllib.request.Request(
        patch_url,
        data=payload,
        headers={
            "Authorization": f"Bearer {service_key}",
            "apikey": service_key,
            "Content-Type": "application/json",
            "Prefer": "return=minimal",
        },
        method="PATCH",
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            logging.debug("Progress update for %s: %s", notebook_id, message)
    except Exception as e:
        logging.debug("Progress update failed (non-critical): %s", e)


def mark_video_failed(notebook_id: str) -> None:
    """Mark notebook video generation as failed."""
    supabase_url = os.environ.get("SUPABASE_URL", "")
    service_key = os.environ.get("SERVICE_ROLE_KEY", "")
    if not supabase_url or not service_key:
        return
    patch_url = f"{supabase_url}/rest/v1/notebooks?id=eq.{notebook_id}"
    payload = json.dumps({"video_overview_generation_status": "failed"}).encode()
    req = urllib.request.Request(
        patch_url,
        data=payload,
        headers={
            "Authorization": f"Bearer {service_key}",
            "apikey": service_key,
            "Content-Type": "application/json",
            "Prefer": "return=minimal",
        },
        method="PATCH",
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            logging.info("Notebook %s marked as failed", notebook_id)
    except Exception as e:
        logging.error("Failed to mark notebook as failed: %s", e)


class Handler(BaseHTTPRequestHandler):
    server_version = "insightslm-illustrated-video/2.0"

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
        if self.path == "/v1/video/illustrated":
            self._handle_video()
        elif self.path == "/v1/video/generate-sync":
            # Synchronous endpoint for direct testing (returns MP4 inline)
            self._handle_video_sync()
        else:
            post_error(self, 404, "not found")

    def _handle_video(self) -> None:
        """Fire-and-forget: respond 202 and generate+upload in background."""
        try:
            length = int(self.headers.get("content-length", "0"))
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
        except Exception as e:
            post_error(self, 400, f"invalid json: {e}")
            return

        notebook_id = payload.get("notebook_id", "unknown")
        style = payload.get("style", "realistic")
        aspect = payload.get("aspect", "landscape")
        interval = payload.get("interval_seconds", 8)

        def _bg():
            try:
                logging.info("Background video generation started for %s", notebook_id)
                blob = build_video(payload)
                logging.info("Video generated for %s: %d bytes", notebook_id, len(blob))
                update_progress(notebook_id, "Téléversement de la vidéo...")
                upload_video_to_supabase(notebook_id, blob, style, aspect, interval)
            except Exception:
                logging.exception("Background video generation failed for %s", notebook_id)
                update_progress(notebook_id, "")
                mark_video_failed(notebook_id)

        t = threading.Thread(target=_bg, daemon=True)
        t.start()

        send_bytes(self, 202,
                   json.dumps({"status": "generating", "notebook_id": notebook_id}).encode(),
                   "application/json")

    def _handle_video_sync(self) -> None:
        """Synchronous endpoint: returns MP4 inline (for direct testing)."""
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
