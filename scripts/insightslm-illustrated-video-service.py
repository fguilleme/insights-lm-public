#!/usr/bin/env python3
"""
InsightsLM Illustrated Video Service v2

Pipeline:
  1. Download audio
  2. Transcribe with faster-whisper (CPU, tiny/base model)
  3. Split transcript into segments aligned with the requested interval
  4. For each segment, ask the local PolyStrata LLM to generate an image prompt
  5. Generate images via FAL.ai (FLUX 2) for real illustrations,
     or fall back to Pillow typographic panels
  6. Assemble MP4 with ffmpeg (image slideshow + audio)

Environment:
  FAL_KEY          – API key for FAL.ai image generation (required for AI images)
  POLYSTRATA_BASE_URL – OpenAI-compatible PolyStrata endpoint
                        (default: http://127.0.0.1:8081/v1)
  POLYSTRATA_MODEL    – Model name for prompt generation
                        (default: qwen4-35b-a3b-abliterated-ud-q4_k_xl)
  POLYSTRATA_API_KEY  – Optional local API key
  WHISPER_MODEL    – Whisper model size (default: base)
  WHISPER_VENV     – Path to Python venv with faster-whisper (default: ComfyUI .venv)
"""
from __future__ import annotations

import base64
import hashlib
import io
import json
import logging
import math
import os
import random
import re
import subprocess
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import threading
from pathlib import Path
from typing import Any

from PIL import Image, ImageDraw, ImageFont, ImageFilter

HOST = "0.0.0.0"
PORT = 15005
REQUEST_TIMEOUT = 300
MAX_SOURCE_CHARS = 18000
FAL_MODELS = {
    "flux-dev": {
        "label": "FAL.ai FLUX Dev",
        "url": "https://fal.run/fal-ai/flux/dev",
        "kind": "flux",
        "default_steps": 28,
        "estimated_price": "~$0.025/image",
    },
    "gpt-image": {
        "label": "GPT Image via FAL.ai",
        "url": "https://fal.run/fal-ai/gpt-image-1",
        "kind": "gpt_image_fal",
        "estimated_price": "~$0.04/image",
    },
    "grok-imagine": {
        "label": "Grok Imagine via FAL.ai",
        "url": "https://fal.run/xai/grok-imagine-image",
        "kind": "grok_imagine_fal",
        "estimated_price": "~$0.03/image",
    },
    "nano-banana": {
        "label": "FAL.ai Nano Banana",
        "url": "https://fal.run/fal-ai/nano-banana",
        "kind": "nano_banana",
        "estimated_price": "~$0.04/image",
    },
}
DEFAULT_FAL_MODEL = "gpt-image"
FAL_IMAGE_TO_VIDEO_MODEL = os.environ.get(
    "FAL_IMAGE_TO_VIDEO_MODEL",
    "fal-ai/kling-video/v2.1/standard/image-to-video",
).strip().strip("/")
FAL_IMAGE_TO_VIDEO_DURATION = 5
COMFY_URL = os.environ.get("COMFY_URL", "http://127.0.0.1:8188").rstrip("/")
COMFY_FLUX2_BLUEPRINT = os.environ.get(
    "COMFY_FLUX2_BLUEPRINT",
    "/home/francois/comfy/ComfyUI/blueprints/Text to Image (Flux.2 Klein 4B).json",
)
COMFY_OUTPUT_DIR = Path(os.environ.get("COMFY_OUTPUT_DIR", "/home/francois/comfy/ComfyUI/output"))

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")

POLYSTRATA_DEFAULT_BASE_URL = "http://127.0.0.1:8081/v1"
POLYSTRATA_DEFAULT_MODEL = "qwen4-35b-a3b-abliterated-ud-q4_k_xl"


def _polystrata_chat_completion(
    system_message: str,
    user_message: str,
    *,
    max_tokens: int,
    temperature: float,
    timeout: int,
) -> str:
    """Call the already-loaded local PolyStrata model through its OpenAI API."""
    base_url = (os.environ.get("POLYSTRATA_BASE_URL") or POLYSTRATA_DEFAULT_BASE_URL).rstrip("/")
    model = (os.environ.get("POLYSTRATA_MODEL") or POLYSTRATA_DEFAULT_MODEL).strip()
    payload = json.dumps({
        "model": model,
        "messages": [
            {"role": "system", "content": system_message},
            {"role": "user", "content": user_message},
        ],
        "temperature": temperature,
        "max_tokens": max_tokens,
        "stream": False,
        "chat_template_kwargs": {"enable_thinking": False},
    }).encode()
    headers = {"Content-Type": "application/json"}
    api_key = (os.environ.get("POLYSTRATA_API_KEY") or "").strip()
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    request = urllib.request.Request(
        f"{base_url}/chat/completions",
        data=payload,
        headers=headers,
    )
    with urllib.request.urlopen(request, timeout=timeout) as response:
        data = json.loads(response.read().decode())
    try:
        content = data["choices"][0]["message"]["content"]
    except (KeyError, IndexError, TypeError) as exc:
        raise RuntimeError(f"PolyStrata response missing chat content: {data!r}") from exc
    if isinstance(content, list):
        content = "".join(
            str(part.get("text", "")) if isinstance(part, dict) else str(part)
            for part in content
        )
    content = str(content or "").strip()
    if not content:
        raise RuntimeError("PolyStrata returned empty chat content")
    return content

CANCELLED_VIDEO_IDS: set[str] = set()
CANCELLED_LOCK = threading.Lock()


def request_video_cancel(notebook_id: str) -> None:
    if notebook_id and notebook_id != "unknown":
        with CANCELLED_LOCK:
            CANCELLED_VIDEO_IDS.add(notebook_id)


def clear_video_cancel(notebook_id: str) -> None:
    if notebook_id and notebook_id != "unknown":
        with CANCELLED_LOCK:
            CANCELLED_VIDEO_IDS.discard(notebook_id)


def is_video_cancelled(notebook_id: str) -> bool:
    if not notebook_id or notebook_id == "unknown":
        return False
    with CANCELLED_LOCK:
        return notebook_id in CANCELLED_VIDEO_IDS


def raise_if_video_cancelled(notebook_id: str) -> None:
    if is_video_cancelled(notebook_id):
        raise InterruptedError("video generation cancelled")

# ---------------------------------------------------------------------------
# Style presets – used for Pillow fallback & LLM style hints
# ---------------------------------------------------------------------------
def _strip_before_marker(text: str, markers: tuple[str, ...]) -> str:
    lower = text.lower()
    positions = [lower.rfind(marker.lower()) for marker in markers]
    positions = [pos for pos in positions if pos >= 0]
    if not positions:
        return text
    pos = max(positions)
    marker = next(m for m in markers if lower.startswith(m.lower(), pos))
    return text[pos + len(marker):]


def strip_known_style_hints(description: str) -> str:
    """Extract scene content from a stored/generated prompt before applying a new style.

    Stored slide descriptions may already be full image prompts. Reusing them
    verbatim causes style accumulation such as comics + illustration + repeated
    portrait hints. Keep only the scene clause and remove known style/boilerplate.
    """
    result = re.sub(r"\s+", " ", description or "").strip(" ,")
    result = _strip_before_marker(result, ("visual scene in English:", "scene:"))
    # Cut trailing generic prompt boilerplate after the actual scene.
    result = re.split(
        r"(?:[;,]\s*)?(?:single clear frame|single clear scene|preserve the scene facts|strong composition|expressive lighting|show concrete people|keep each slide|no readable text|no typography|no letters|no readable words|no captions|no subtitles|no labels|no signs|no watermark|no user interface|no poster text|no diagrams|no text blocks)\b",
        result,
        maxsplit=1,
        flags=re.IGNORECASE,
    )[0]
    result = re.sub(r"\b(?:portrait\s+9:16\s+vertical\s+composition|landscape\s+16:9\s+widescreen\s+composition)\b,?\s*", "", result, flags=re.IGNORECASE)
    result = re.sub(r"\btopic\s*:\s*[^,]{0,140},\s*", "", result, flags=re.IGNORECASE)
    result = re.sub(r"\bhigh quality cinematic documentary illustration\b,?\s*", "", result, flags=re.IGNORECASE)

    fragments: list[str] = []
    for preset in STYLE_PRESETS.values():
        fragments.extend([str(preset.get("prompt_hint", "")), str(preset.get("label", ""))])
    for profile in STYLE_PROFILES.values():
        fragments.extend(str(value) for value in profile.values() if isinstance(value, str))
    for boost in STYLE_PROMPT_BOOSTS.values():
        fragments.append(str(boost))
        fragments.extend(part.strip() for part in str(boost).split(",") if len(part.strip()) >= 12)
    fragments.extend([
        "crisp linework", "hand-drawn shapes", "muted earth tones", "paper grain", "varied composition",
        "bold ink lines", "dramatic shading", "vivid colors", "heavy inks", "halftone dots",
        "dramatic foreshortening", "punchy saturated colors", "action framing",
    ])
    for fragment in sorted({f.strip() for f in fragments if f and len(f.strip()) >= 4}, key=len, reverse=True):
        result = re.sub(re.escape(fragment), "", result, flags=re.IGNORECASE)

    result = re.sub(
        r"\b(realistic|photorealistic|manga|comics?|watercolor|minimalist?|noir|franco[- ]belgian|bd franco[- ]belge|american superhero comic|editorial illustration)\s+style\b,?\s*",
        "",
        result,
        flags=re.IGNORECASE,
    )
    result = re.sub(r"^(visual style|style|image style)\s*:\s*", "", result, flags=re.IGNORECASE)
    result = re.sub(r"(?:^|,\s*)(?:and\s+)?(?:no\s+)?(?:typography|letters|readable words|captions|subtitles|labels|signs|watermark|user interface|poster text|diagrams|text blocks)\b[^,]*(?=,|$)", "", result, flags=re.IGNORECASE)
    result = re.sub(r"\s*,\s*,+", ",", result)
    result = re.sub(r"^\s*,\s*|\s*,\s*$", "", result)
    return result.strip(" ,")


def styled_slide_description(description: str, style: str, aspect: str, custom_style_prompt: str = "") -> str:
    """Return only the human-visible scene description, never model style/instructions."""
    cleaned = strip_known_style_hints(description)
    cleaned = re.sub(r"\s+", " ", cleaned or "").strip(" ,")
    return cleaned or "Image documentaire sobre liée à ce passage audio"


STYLE_PRESETS = {
    "realistic": {
        "label": "photorealistic cinematic",
        "prompt_hint": "photorealism, documentary photography, natural light, realistic skin texture, authentic materials",
        "bg": (23, 27, 34), "fg": (245, 241, 230), "accent": (210, 172, 94), "accent2": (74, 112, 150),
        "texture": "photo", "font_scale": 1.0,
    },
    "manga": {
        "label": "manga illustration",
        "prompt_hint": "Japanese manga style, bold black linework, screentone shading, expressive faces, dynamic composition",
        "bg": (245, 244, 238), "fg": (24, 24, 28), "accent": (230, 54, 78), "accent2": (45, 45, 50),
        "texture": "speedlines", "font_scale": 1.05,
    },
    "illustration": {
        "label": "editorial illustration",
        "prompt_hint": "digital illustration, clean contour lines, muted earth tones, book-cover clarity, thoughtful composition",
        "bg": (238, 230, 214), "fg": (42, 48, 56), "accent": (92, 126, 103), "accent2": (196, 112, 74),
        "texture": "paper", "font_scale": 1.0,
    },
    "bd_franco_belge": {
        "label": "Franco-Belgian bande dessinée",
        "prompt_hint": "ligne claire, European adventure-comic feel, bright flat colors, clean contour lines, elegant composition",
        "bg": (251, 239, 202), "fg": (30, 30, 30), "accent": (35, 113, 183), "accent2": (223, 71, 62),
        "texture": "halftone", "font_scale": 1.0,
    },
    "comics": {
        "label": "comic book illustration",
        "prompt_hint": "graphic illustration, comic art, graphic novel art, bold ink outlines, dramatic shading",
        "bg": (252, 222, 74), "fg": (20, 22, 30), "accent": (210, 31, 44), "accent2": (36, 91, 185),
        "texture": "halftone", "font_scale": 1.1,
    },
    "noir": {
        "label": "film noir",
        "prompt_hint": "Neo-Noir, monochrome, high contrast, dramatic shadows, cinematic mystery",
        "bg": (12, 13, 15), "fg": (235, 235, 225), "accent": (180, 180, 170), "accent2": (90, 90, 90),
        "texture": "noir", "font_scale": 1.0,
    },
    "watercolor": {
        "label": "watercolor painting",
        "prompt_hint": "soft washes, transparent effects, delicate gradients, luminous edges, paper texture",
        "bg": (237, 243, 238), "fg": (45, 65, 75), "accent": (92, 146, 163), "accent2": (205, 143, 115),
        "texture": "watercolor", "font_scale": 1.0,
    },
    "minimal": {
        "label": "minimalist design",
        "prompt_hint": "simple, clean, uncluttered, modern, elegant, geometric shapes",
        "bg": (246, 246, 242), "fg": (22, 26, 32), "accent": (20, 20, 20), "accent2": (130, 130, 130),
        "texture": "minimal", "font_scale": 1.0,
    },
}

STYLE_PROMPT_BOOSTS = {
    "realistic": "real-world textures, shallow depth of field, soft film grain, honest camera perspective, lifelike details",
    "manga": "Japanese manga panel layout, energetic speed lines, selective red accents, crisp black ink, punchy page rhythm",
    "illustration": "book-cover feel, paper grain, balanced composition, restrained palette, elegant editorial polish",
    "bd_franco_belge": "European adventure-comic framing, crisp ink edges, spacious panels, classic album storytelling",
    "comics": "halftone dots, dynamic foreshortening, saturated action colors, cinematic panel energy, heavy inks",
    "noir": "chiaroscuro lighting, smoky rainy atmosphere, hard-boiled mood, deep blacks, stark silhouette contrast",
    "watercolor": "pigment blooms, visible paper texture, wet-on-wet softness, airy washes, hand-painted transparency",
    "minimal": "generous negative space, flat vector feel, quiet visual tension, precise geometry, uncluttered layout",
}


def _style_boost(style: str, custom_style_prompt: str = "") -> str:
    if _is_custom_style(style):
        return _enrich_custom_style_profile(style, custom_style_prompt)
    return STYLE_PROMPT_BOOSTS.get(style, STYLE_PROMPT_BOOSTS["illustration"])


CUSTOM_STYLE_PREFIX = "custom:"
CUSTOM_STYLE_CACHE: dict[str, str] = {}


def _is_custom_style(style: str) -> bool:
    normalized = str(style or "").strip().lower()
    return normalized == "custom" or normalized.startswith(CUSTOM_STYLE_PREFIX)


def _custom_style_text(style: str) -> str:
    raw = str(style or "").strip()
    if raw.lower().startswith(CUSTOM_STYLE_PREFIX):
        raw = raw[len(CUSTOM_STYLE_PREFIX):]
    elif raw.lower() == "custom":
        raw = ""
    raw = re.sub(r"\s+", " ", raw).strip(" ,;:.\n\t")
    return raw[:300]


def _normalize_custom_style_prompt(value: Any) -> str:
    raw = str(value or "").strip()
    if raw.lower().startswith(CUSTOM_STYLE_PREFIX):
        raw = raw[len(CUSTOM_STYLE_PREFIX):]
    raw = re.sub(r"\s+", " ", raw).strip(" ,;:.\n\t")
    return raw[:300]


def _fallback_custom_style_profile(user_style: str) -> str:
    text = _normalize_custom_style_prompt(user_style) or "custom editorial illustration"
    lower = text.lower()
    if "calligraph" in lower or "chino" in lower or "china" in lower or "chinese" in lower:
        return (
            "STYLE PROFILE — custom Chinese calligraphic ink illustration. "
            "medium: Chinese brush calligraphy and ink-wash painting on xuan rice paper, hand-brushed expressive strokes. "
            "palette: deep black ink, warm ivory paper, diluted gray ink washes, one restrained cinnabar red seal accent. "
            "line/camera: sweeping brushstroke lines, dry-brush texture, varied ink pressure, calm documentary framing. "
            "composition: asymmetrical balance, generous empty space, scroll-painting rhythm, subject shaped by ink gesture. "
            "lighting: soft paper luminance, subtle ink bleed, tactile fiber texture. "
            "positive anchors: Chinese ink painting, calligraphic brushwork, xuan paper, sumi-e restraint, red seal accent, poetic negative space. "
            "avoid: no readable Chinese characters, no typography, no neon, no photorealistic rendering, no manga, no western comic inks. "
            "cross-style negatives: do not drift into watercolor postcard, comics, photorealism, or flat vector design"
        )
    return (
        f"STYLE PROFILE — custom style requested by user: {text}. "
        f"medium: translate '{text}' into a coherent visual art medium, not a literal caption. "
        "palette: choose a tight palette that strongly supports the requested style. "
        "line/camera: use distinctive mark-making, camera distance, and framing consistent with the requested style. "
        "composition: maintain a clear subject hierarchy and repeatable style identity across slides. "
        "lighting: choose lighting and texture that reinforce the style. "
        f"positive anchors: {text}, cohesive art direction, consistent visual language, strong material texture. "
        "avoid: no readable text, no typography, no labels, no generic default illustration, no mixed unrelated styles. "
        "cross-style negatives: do not drift into photorealism, comics, manga, watercolor, noir, or flat vector unless explicitly requested"
    )


def _resolve_custom_style_prompt(style: str, custom_style_prompt: str = "") -> str:
    prompt = _normalize_custom_style_prompt(custom_style_prompt)
    if prompt:
        return prompt
    raw = str(style or "").strip()
    if raw.lower().startswith(CUSTOM_STYLE_PREFIX):
        return _normalize_custom_style_prompt(raw[len(CUSTOM_STYLE_PREFIX):])
    return ""


def _enrich_custom_style_profile(style: str, custom_style_prompt: str = "") -> str:
    user_style = _resolve_custom_style_prompt(style, custom_style_prompt)
    if not user_style:
        return _style_profile_block("illustration")
    cache_key = user_style.lower()
    if cache_key in CUSTOM_STYLE_CACHE:
        return CUSTOM_STYLE_CACHE[cache_key]

    fallback = _fallback_custom_style_profile(user_style)
    if os.environ.get("VIDEO_CUSTOM_STYLE_LLM", "1").lower() in {"0", "false", "no"}:
        CUSTOM_STYLE_CACHE[cache_key] = fallback
        return fallback

    system_msg = (
        "You are a strict art director. Convert a short user style phrase into ONE English style profile for image generation. "
        "Do not describe a scene. Do not include story content. Do not include readable text to render. "
        "Return one compact paragraph with exactly these fields in order: medium, palette, line/camera, composition, lighting, positive anchors, avoid, cross-style negatives. "
        "If the user asks for calligraphy, ink, Chinese, Japanese, Arabic, or manuscript styles, explicitly say no readable characters/letters/typography unless typography is the actual subject."
    )
    prompt = f"User style phrase: {user_style}\nStyle profile paragraph:"
    try:
        enriched = _polystrata_chat_completion(
            system_msg,
            prompt,
            max_tokens=260,
            temperature=0.25,
            timeout=int(os.environ.get("VIDEO_CUSTOM_STYLE_TIMEOUT", "45")),
        )
        enriched = re.sub(r"\s+", " ", enriched).strip().strip('"')[:1400]
        required = ["medium", "palette", "composition", "avoid"]
        if len(enriched) < 120 or any(token not in enriched.lower() for token in required):
            raise ValueError("custom style profile missing required fields")
        profile = f"STYLE PROFILE — custom style '{user_style}'. {enriched}"
        logging.info("Custom style enriched via LLM: %s -> %s", user_style, profile[:500])
    except Exception as e:
        logging.warning("custom style LLM enrichment failed for %r: %s", user_style, e)
        profile = fallback
    CUSTOM_STYLE_CACHE[cache_key] = profile
    return profile


def _base_style_key(style: str) -> str:
    return "illustration" if _is_custom_style(style) else str(style or "illustration")


def _storage_style(style: str) -> str:
    return "custom" if _is_custom_style(style) else str(style or "illustration")


def _storage_custom_style(style: str, custom_style_prompt: str = "") -> str | None:
    if _is_custom_style(style):
        prompt = _resolve_custom_style_prompt(style, custom_style_prompt)
        return prompt or None
    return None


STYLE_PROFILES = {
    "realistic": {
        "label": "photorealistic cinematic",
        "medium": "photographic realism, documentary still",
        "palette": "true-to-life colors, natural skin tones, subdued earth shadows",
        "line_camera": "35mm documentary framing, eye-level perspective, crisp lens realism",
        "composition": "grounded real-world staging with believable depth and clear spatial layers",
        "lighting": "soft natural light, honest shadows, subtle film grain",
        "positive": "photorealism, documentary photography, tactile materials, authentic textures, lifelike details",
        "avoid": "no ink outlines, no watercolor blooms, no comic halftone, no flat vector shapes, no painterly abstraction",
        "cross_style_negative": "do not drift into comics, watercolor, noir, or minimal design",
    },
    "manga": {
        "label": "manga illustration",
        "medium": "manga ink drawing with screentone accents",
        "palette": "high-contrast black, white, and one selective accent color",
        "line_camera": "bold contour lines, expressive faces, speed lines, dramatic crop",
        "composition": "panel rhythm, energetic diagonals, clear action beats",
        "lighting": "graphic contrast, sharp shadow blocks, punchy highlights",
        "positive": "Japanese manga style, screentone shading, expressive faces, action pacing, crisp black ink",
        "avoid": "no watercolor washes, no photorealism, no flat vector posters, no noir gloom, no soft pastel rendering",
        "cross_style_negative": "do not blend with European comics, watercolor painting, film noir, or minimalist graphics",
    },
    "illustration": {
        "label": "editorial illustration",
        "medium": "editorial illustration on paper",
        "palette": "muted earth tones with one restrained accent color",
        "line_camera": "clean contour lines, thoughtful camera distance, calm observant framing",
        "composition": "book-cover balance, clear subject hierarchy, open breathing room",
        "lighting": "soft ambient light, subtle shading, paper grain",
        "positive": "editorial illustration, clean contour lines, paper texture, composed storytelling, restrained sophistication",
        "avoid": "no hard comic inks, no watercolor blooms, no monochrome noir, no flat vector minimalism, no photorealism",
        "cross_style_negative": "do not borrow from comics, watercolor, noir, or minimal design",
    },
    "bd_franco_belge": {
        "label": "Franco-Belgian bande dessinée",
        "medium": "ligne claire comic art",
        "palette": "bright flat colors, clean fills, classic album palette",
        "line_camera": "precise contour lines, readable silhouettes, balanced camera distance",
        "composition": "adventure-album storytelling, elegant staging, spacious panels",
        "lighting": "clean daylight, even tonal separation, minimal noise",
        "positive": "ligne claire, European adventure comic, crisp ink edges, clean storytelling",
        "avoid": "no watercolor softness, no gritty noir shadows, no manga speed-line intensity, no photorealism",
        "cross_style_negative": "do not drift into American superhero inks, watercolor washes, film noir, or minimal vector design",
    },
    "comics": {
        "label": "comic book illustration",
        "medium": "inked comic book art on paper",
        "palette": "saturated primary colors, bold contrast, punchy color blocking",
        "line_camera": "thick black outlines, dynamic foreshortening, low-angle action framing",
        "composition": "panel-like staging, dramatic silhouette read, explosive page rhythm",
        "lighting": "hard rim light, sharp shadow shapes, graphic highlight contrast",
        "positive": "comic book illustration, graphic novel art, bold black outlines, halftone dots, heavy inks",
        "avoid": "no watercolor washes, no monochrome noir, no flat vector minimalism, no photorealistic softness, no pastel editorial wash",
        "cross_style_negative": "do not borrow watercolor transparency, noir monochrome, or minimal flatness",
    },
    "noir": {
        "label": "film noir",
        "medium": "black-and-white cinematic still",
        "palette": "monochrome silver, charcoal, soot black, almost no color",
        "line_camera": "oblique camera angles, deep perspective, silhouette-heavy framing",
        "composition": "tension-filled negative space, claustrophobic compositions, Venetian-blind geometry",
        "lighting": "chiaroscuro lighting, single-source practicals, deep pools of shadow",
        "positive": "film noir, monochrome, smoky atmosphere, rain-slick surfaces, hard-boiled mystery",
        "avoid": "no saturated color, no watercolor transparency, no comic halftone, no flat vector design, no cheerful illustration",
        "cross_style_negative": "do not drift into watercolor softness, comic-book color pops, or minimal graphic flatness",
    },
    "watercolor": {
        "label": "watercolor painting",
        "medium": "transparent watercolor washes on cold-press paper",
        "palette": "pale blue, sage, blush, ochre, muted lavender",
        "line_camera": "loose contours, soft edges, pigment blooms, observed from a calm mid-distance",
        "composition": "airy asymmetrical composition, generous white paper margins, breathing room",
        "lighting": "diffuse daylight, luminous translucency, soft cast shadows",
        "positive": "wet-on-wet softness, paper granulation, luminous washes, hand-painted transparency, transparent watercolor",
        "avoid": "no hard ink outlines, no comic halftone, no monochrome noir, no flat vector shapes, no photorealistic gloss",
        "cross_style_negative": "do not borrow comic inks, noir blacks, or minimal vector blocks",
    },
    "minimal": {
        "label": "minimalist design",
        "medium": "flat vector illustration",
        "palette": "restricted off-white, charcoal, and one muted accent color",
        "line_camera": "crisp geometry, simplified shapes, orthographic simplicity",
        "composition": "large negative space, sparse objects, strict visual hierarchy",
        "lighting": "even soft studio light, no visible texture, flat shading",
        "positive": "minimalist design, flat vector feel, few shapes, elegant restraint, uncluttered layout, graphic clarity",
        "avoid": "no brush texture, no halftone, no comic inks, no watercolor blooms, no photorealistic depth",
        "cross_style_negative": "do not drift into comic inks, watercolor washes, or noir monochrome",
    },
}


def _style_profile(style: str) -> dict[str, str]:
    return STYLE_PROFILES.get(_base_style_key(style), STYLE_PROFILES["illustration"])


def _style_profile_block(style: str, custom_style_prompt: str = "") -> str:
    if _is_custom_style(style):
        return _enrich_custom_style_profile(style, custom_style_prompt)
    profile = _style_profile(style)
    return (
        f"STYLE PROFILE — {profile['label']}. "
        f"medium: {profile['medium']}. "
        f"palette: {profile['palette']}. "
        f"line/camera: {profile['line_camera']}. "
        f"composition: {profile['composition']}. "
        f"lighting: {profile['lighting']}. "
        f"positive anchors: {profile['positive']}. "
        f"avoid: {profile['avoid']}. "
        f"cross-style negatives: {profile['cross_style_negative']}"
    )


def _style_profile_prompt(scene_prompt: str, style: str, aspect: str, title: str = "", custom_style_prompt: str = "") -> str:
    scene = strip_known_style_hints(scene_prompt)
    scene = re.sub(r"\s+", " ", str(scene or "")).strip(" ,")
    if len(scene) < 24:
        scene = "a visually grounded scene with concrete people, places, objects, and atmosphere"
    scene = scene[:700]
    title_hint = re.sub(r"\s+", " ", str(title or "")).strip()[:100]
    title_clause = f"topic: {title_hint}, " if title_hint else ""
    return (
        f"{_style_profile_block(style, custom_style_prompt)}; {_format_hint(aspect)}, {title_clause}scene: {scene}; "
        "single clear frame, preserve the scene facts, no readable text, no captions, no subtitles, "
        "no labels, no signs, no watermark, no logos, no diagrams"
    ).strip(" ,")


def _format_hint(aspect: str) -> str:
    return "portrait 9:16 vertical composition" if aspect == "portrait" else "landscape 16:9 widescreen composition"


def build_style_prompt(scene_prompt: str, style: str, aspect: str, title: str = "", custom_style_prompt: str = "") -> str:
    """Build the final image prompt with a strong style lock and scene-specific content."""
    return _style_profile_prompt(scene_prompt, style, aspect, title, custom_style_prompt)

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


def resolve_public_media_url(url: str) -> str:
    """Make frontend-relative signed media URLs fetchable from the host-side video service."""
    url = str(url or "").strip()
    if not url:
        return ""
    if url.startswith("http://") or url.startswith("https://"):
        return url
    if url.startswith("/"):
        base = (
            os.environ.get("INSIGHTSLM_PUBLIC_BASE_URL")
            or os.environ.get("PUBLIC_APP_URL")
            or "http://192.168.1.36:3010"
        ).rstrip("/")
        return f"{base}{url}"
    return url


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


def normalize_audio_for_video(input_path: Path) -> Path:
    """Convert imported/generated audio to a conservative WAV container for Whisper and ffmpeg.

    Supabase uploads may be m4a/mp4/aac or a file without extension. faster-whisper
    and ffmpeg are most reliable here when fed a standard 16 kHz mono WAV.
    """
    output_path = input_path.with_name("audio_normalized.wav")
    run([
        "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
        "-i", str(input_path),
        "-vn", "-ac", "1", "-ar", "16000",
        "-c:a", "pcm_s16le",
        str(output_path),
    ], timeout=300)
    logging.info("Audio normalized for video: %s -> %s (%d bytes)", input_path.name, output_path.name, output_path.stat().st_size)
    return output_path


def download_storage_object(bucket: str, object_path: str, dest: Path) -> None:
    """Download a private Supabase Storage object using the service role key."""
    supabase_url = os.environ.get("SUPABASE_URL", "")
    service_key = os.environ.get("SERVICE_ROLE_KEY", "")
    if not supabase_url or not service_key:
        raise RuntimeError("SUPABASE_URL/SERVICE_ROLE_KEY not set")
    url = f"{supabase_url}/storage/v1/object/{bucket}/{object_path.lstrip('/')}"
    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {service_key}", "apikey": service_key})
    with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT) as resp:
        dest.write_bytes(resp.read())


def remove_storage_objects(bucket: str, object_paths: list[str]) -> None:
    """Best-effort delete of Supabase Storage objects."""
    supabase_url = os.environ.get("SUPABASE_URL", "")
    service_key = os.environ.get("SERVICE_ROLE_KEY", "")
    paths = [p.lstrip("/") for p in object_paths if p]
    if not supabase_url or not service_key or not paths:
        return
    deleted = 0
    for path in paths:
        delete_url = f"{supabase_url}/storage/v1/object/{bucket}/{urllib.parse.quote(path, safe='/')}"
        req = urllib.request.Request(
            delete_url,
            headers={"Authorization": f"Bearer {service_key}", "apikey": service_key},
            method="DELETE",
        )
        try:
            with urllib.request.urlopen(req, timeout=15) as resp:
                if resp.status in (200, 204):
                    deleted += 1
        except urllib.error.HTTPError as e:
            # Missing objects are fine for reset; log other failures at debug level only.
            if e.code not in (400, 404):
                logging.warning("Storage delete failed for %s/%s: HTTP %s", bucket, path, e.code)
        except Exception as e:
            logging.warning("Storage delete failed for %s/%s: %s", bucket, path, e)
    logging.info("Storage delete %s requested=%d deleted=%d", bucket, len(paths), deleted)


def _video_filter(aspect: str) -> str:
    return (
        "scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2"
        if aspect == "landscape" else
        "scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2"
    )


def _env_int(name: str, default: int, min_value: int, max_value: int) -> int:
    try:
        value = int(str(os.environ.get(name, default)).strip())
    except Exception:
        value = default
    return max(min_value, min(max_value, value))


def _x264_args() -> list[str]:
    """Small, browser-compatible H.264 defaults; override via env if needed."""
    crf = _env_int("VIDEO_FFMPEG_CRF", 34, 18, 40)
    fps = _env_int("VIDEO_FFMPEG_FPS", 15, 8, 30)
    preset = str(os.environ.get("VIDEO_FFMPEG_PRESET", "slow")).strip() or "slow"
    profile = str(os.environ.get("VIDEO_FFMPEG_PROFILE", "main")).strip() or "main"
    return [
        "-c:v", "libx264",
        "-preset", preset,
        "-crf", str(crf),
        "-profile:v", profile,
        "-pix_fmt", "yuv420p",
        "-r", str(fps),
    ]


def _aac_args() -> list[str]:
    bitrate = str(os.environ.get("VIDEO_FFMPEG_AUDIO_BITRATE", "48k")).strip() or "48k"
    sample_rate = str(_env_int("VIDEO_FFMPEG_AUDIO_RATE", 24000, 16000, 48000))
    return ["-c:a", "aac", "-b:a", bitrate, "-ac", "1", "-ar", sample_rate]


def assemble_video_from_images(audio: Path, images: list[Path], aspect: str, interval: int, out: Path) -> bytes:
    """Assemble an MP4 slideshow whose container/video duration matches the audio."""
    if not images:
        raise ValueError("No images available for video assembly")
    audio_len = audio_duration(audio)
    # The requested interval controls how many slides were generated. Once the
    # images exist, distribute them across the real audio duration; otherwise a
    # 2:52 audio with seven 30s slides becomes a 3:20 MP4 with silence/odd replay
    # behavior in browsers. Duplicate the last file so concat honors its duration.
    slide_duration = max(0.1, audio_len / max(1, len(images)))
    concat = out.with_name("slides.txt")
    with concat.open("w", encoding="utf-8") as f:
        for img in images:
            f.write(f"file '{img}'\n")
            f.write(f"duration {slide_duration:.6f}\n")
        f.write(f"file '{images[-1]}'\n")
    vf = _video_filter(aspect)
    run([
        "ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", str(concat),
        "-i", str(audio),
        "-vf", vf, "-t", f"{audio_len:.3f}",
        *_x264_args(),
        *_aac_args(), "-movflags", "+faststart",
        str(out)
    ], timeout=900)
    logging.info("Video assembled: %d bytes duration=%.3fs slides=%d slide_duration=%.3fs", out.stat().st_size, audio_len, len(images), slide_duration)
    return out.read_bytes()


def assemble_video_from_slide_media(audio: Path, media: list[dict[str, Path | None]], aspect: str, interval: int, out: Path) -> bytes:
    """Assemble MP4 from per-slide still images or optional short motion clips.

    Motion clips are extended at mix time with a ping-pong pattern:
    normal clip, reversed clip, normal clip, reversed clip... This avoids the
    visible hard cut produced by a simple loop when the final frame jumps back
    to the first frame. Slides without a clip remain static images, so
    image-to-video is optional.
    """
    if not media:
        raise ValueError("No slide media available for video assembly")
    if not any(item.get("clip") for item in media):
        images = [item["image"] for item in media if item.get("image")]
        return assemble_video_from_images(audio, images, aspect, interval, out)  # type: ignore[arg-type]

    audio_len = audio_duration(audio)
    slide_duration = max(0.1, audio_len / max(1, len(media)))
    vf = _video_filter(aspect)
    segment_paths: list[Path] = []
    for i, item in enumerate(media):
        image_path = item.get("image")
        clip_path = item.get("clip")
        seg = out.with_name(f"segment_{i:04d}.mp4")
        if clip_path:
            forward = out.with_name(f"segment_{i:04d}_forward.mp4")
            reverse = out.with_name(f"segment_{i:04d}_reverse.mp4")
            pingpong_list = out.with_name(f"segment_{i:04d}_pingpong.txt")
            pingpong_long = out.with_name(f"segment_{i:04d}_pingpong_long.mp4")

            # Normalize the source clip first so forward/reverse segments have
            # identical codec, pixel format, resolution and frame rate for safe
            # concat-demuxer use.
            run([
                "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                "-i", str(clip_path),
                "-vf", vf, "-an", *_x264_args(),
                str(forward),
            ], timeout=900)
            run([
                "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                "-i", str(forward),
                "-vf", "reverse", "-an", *_x264_args(),
                str(reverse),
            ], timeout=900)

            clip_duration = max(0.1, audio_duration(forward))
            repeats = max(1, int(math.ceil(slide_duration / clip_duration)) + 1)
            with pingpong_list.open("w", encoding="utf-8") as f:
                for j in range(repeats):
                    f.write(f"file '{forward if j % 2 == 0 else reverse}'\n")
            run([
                "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                "-f", "concat", "-safe", "0", "-i", str(pingpong_list),
                "-c", "copy", str(pingpong_long),
            ], timeout=900)
            run([
                "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                "-i", str(pingpong_long),
                "-t", f"{slide_duration:.6f}",
                "-an", *_x264_args(),
                str(seg),
            ], timeout=900)
        elif image_path:
            run([
                "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                "-loop", "1", "-i", str(image_path),
                "-t", f"{slide_duration:.6f}",
                "-vf", vf, "-an", *_x264_args(),
                str(seg),
            ], timeout=300)
        else:
            raise ValueError(f"Slide {i} has neither image nor clip")
        segment_paths.append(seg)

    concat = out.with_name("segments.txt")
    with concat.open("w", encoding="utf-8") as f:
        for seg in segment_paths:
            f.write(f"file '{seg}'\n")
    stitched = out.with_name("video_no_audio.mp4")
    run([
        "ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", str(concat),
        "-c", "copy", str(stitched),
    ], timeout=900)
    run([
        "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
        "-i", str(stitched), "-i", str(audio),
        "-t", f"{audio_len:.3f}",
        "-c:v", "copy", *_aac_args(), "-movflags", "+faststart",
        str(out),
    ], timeout=900)
    logging.info(
        "Video assembled from media: %d bytes duration=%.3fs slides=%d animated=%d slide_duration=%.3fs",
        out.stat().st_size, audio_len, len(media), sum(1 for item in media if item.get("clip")), slide_duration,
    )
    return out.read_bytes()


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
# LLM prompt generation via local PolyStrata
# ---------------------------------------------------------------------------

def _sanitize_image_prompt(prompt: str, style: str, aspect: str, title: str, custom_style_prompt: str = "") -> str:
    """Keep image prompts visual, English-oriented, and hostile to rendered text."""
    return build_style_prompt(prompt, style, aspect, title, custom_style_prompt)


def _generate_english_visual_descriptions(
    segments: list[dict],
    title: str,
    source_text: str = "",
    progress_cb=None,
    cancel_cb=None,
) -> list[str] | None:
    """Use the local LLM to convert each narration segment into a grounded English visual description."""
    if os.environ.get("VIDEO_LLM_VISUAL_DESCRIPTIONS", "1").lower() in {"0", "false", "no"}:
        return None
    context = re.sub(r"\s+", " ", source_text or "").strip()[:3500]
    total = len(segments)
    descriptions: list[str] = []

    for i, seg in enumerate(segments, 1):
        if cancel_cb:
            cancel_cb()
        if progress_cb:
            progress_cb(i, total)
        segment_text = re.sub(r"\s+", " ", str(seg.get("text") or "")).strip()[:1000]
        system_msg = (
            "You are an art director for a serious illustrated documentary. "
            "Write exactly ONE English image prompt description for the provided narration segment. "
            "The description must be visually grounded in the segment and source context. "
            "When the segment or source refers to history, a named period, a past event, a political regime, a war, a dynasty, an empire, a social movement, or a historical figure, the description MUST state the precise historical context in visual terms: approximate year or century, country/region/city, period name, relevant institution or social class, and period-accurate clothing, architecture, tools, documents, vehicles, weapons, domestic objects, maps, landscapes, or materials visible in the image. "
            "Use concrete source-derived details whenever available: named places, dates, uniforms, badges, flags, papers, rooms, machines, ships, books, paintings, furniture, street types, and everyday objects. "
            "If the source does not provide enough certainty, use cautious wording such as 'late nineteenth-century European archive' rather than inventing a false exact city or date. "
            "Do NOT summarize the argument as text. Do NOT quote or translate the narration. "
            "If the topic is abstract, create a sober editorial/documentary visual metaphor using real people, rooms, objects, maps, laboratories, government offices, classrooms, archives, factories, or landscapes. "
            "Do not invent named cities, institutions, people, dates, technologies, or locations that are not in the title, segment, or source context. "
            "Absolutely avoid anachronisms: no modern buildings, electric screens, plastic objects, contemporary clothing, or futuristic technology in historical scenes unless the source explicitly requires them. "
            "Prefer grounded indoor documentary scenes over generic aerial cityscapes. "
            "Avoid random sci-fi, holograms, fantasy, cyberpunk, futuristic labs, futuristic cityscapes, magic, logos, charts, and screens full of writing unless explicitly present in the source. "
            "Never include written words, typography, labels, subtitles, signs, posters, UI, diagrams, or text blocks. "
            "Return only the English visual description, 45-75 words, dense with specific visible details."
        )
        prompt = (
            f"Video title: {title}\n"
            f"Source context: {context}\n\n"
            f"Narration segment {i}/{total}: {segment_text}\n\n"
            "English visual description:"
        )
        try:
            desc = _polystrata_chat_completion(
                system_msg,
                prompt,
                max_tokens=220,
                temperature=0.2,
                timeout=int(os.environ.get("VIDEO_VISUAL_DESC_TIMEOUT", "75")),
            )
            desc = re.sub(r"\s+", " ", desc).strip().strip('"')
            # Drop common non-answer prefixes if the model adds them.
            desc = re.sub(r"^(English visual description|Description|Prompt)\s*[:\-]\s*", "", desc, flags=re.I).strip()
            bad_scene = re.search(r"\b(futuristic|hologram|holographic|cyberpunk|fantasy|magic|aerial shot|cityscape|Shanghai|Silicon Valley|San Francisco|New York|Tokyo)\b", desc, re.I)
            if bad_scene:
                raise ValueError(f"visual description invented/unsafe visual element: {bad_scene.group(1)}")
            # Guard against model echoing the French segment verbatim.
            overlap = 0
            seg_words = {w.lower() for w in re.findall(r"[A-Za-zÀ-ÿ]{5,}", segment_text)}
            desc_words = {w.lower() for w in re.findall(r"[A-Za-zÀ-ÿ]{5,}", desc)}
            if seg_words:
                overlap = len(seg_words & desc_words) / max(1, len(seg_words))
            if len(desc) < 30 or overlap > 0.55:
                raise ValueError("visual description looked like narration echo")
            descriptions.append(desc[:500])
        except Exception as e:
            logging.warning("visual description %d/%d failed: %s", i, total, e)
            descriptions.append(
                f"A sober editorial documentary scene about {title}, using the most likely historical or institutional context from the source, with period-appropriate clothing, architecture, tools, documents, maps, furniture, and concrete objects visible, natural light, thoughtful faces, no anachronistic technology."
            )
    return descriptions


def generate_fast_image_prompts(segments: list[dict], style: str, aspect: str, title: str, source_text: str = "", custom_style_prompt: str = "", progress_cb=None, cancel_cb=None) -> list[str]:
    """Generate English visual prompts; never feed raw narration text to the image model."""
    preset = STYLE_PRESETS.get(_base_style_key(style), STYLE_PRESETS["illustration"])
    title_hint = re.sub(r"\s+", " ", title[:100] or "documentary scene").strip()
    descriptions = _generate_english_visual_descriptions(segments, title_hint, source_text, progress_cb=progress_cb, cancel_cb=cancel_cb)
    if not descriptions:
        # Safe fallback: English visual placeholders from the global topic, not raw source text.
        descriptions = [
            f"a symbolic documentary scene about {title_hint}, with researchers, decision makers, archival objects, dramatic light, and a clear visual metaphor for change and consequences"
            for _ in segments
        ]
    return [_sanitize_image_prompt(desc, style, aspect, title_hint, custom_style_prompt) for desc in descriptions]


def generate_image_prompts(segments: list[dict], style: str, aspect: str, title: str, source_text: str = "", custom_style_prompt: str = "", progress_cb=None, cancel_cb=None) -> list[str]:
    """Ask PolyStrata to generate an image prompt for each segment unless VIDEO_FAST_PROMPTS is enabled."""
    if os.environ.get("VIDEO_FAST_PROMPTS", "1").lower() not in {"0", "false", "no"}:
        return generate_fast_image_prompts(segments, style, aspect, title, source_text, custom_style_prompt=custom_style_prompt, progress_cb=progress_cb, cancel_cb=cancel_cb)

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
            f"The overall style is locked to: {_style_profile_block(style, custom_style_prompt)}. "
            "Stay strictly inside this profile and do not blend in other visual styles. "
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

        try:
            response_text = _polystrata_chat_completion(
                system_msg,
                user_msg,
                max_tokens=800,
                temperature=0.7,
                timeout=120,
            )
        except Exception as e:
            logging.warning("PolyStrata call failed for batch %d: %s", batch_start, e)
            # Fallback: safe English visual prompt, never raw narration text.
            for seg in batch:
                prompts.append(_sanitize_image_prompt(
                    f"a documentary scene symbolizing this segment in the precise historical or institutional context of {title}, with period-accurate people, clothing, architecture, tools, documents, maps, furniture, and atmosphere, avoiding anachronisms",
                    style,
                    aspect,
                    title,
                    custom_style_prompt,
                ))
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
                        prompts.append(_sanitize_image_prompt(
                            f"a documentary scene symbolizing the meaning of this segment, with concrete people, setting, objects, and atmosphere connected to {title}",
                            style,
                            aspect,
                            title,
                            custom_style_prompt,
                        ))
                    prompts.append(_sanitize_image_prompt(prompt_text, style, aspect, title, custom_style_prompt))

        # Fill any missing prompts in this batch
        while len(prompts) < batch_start + len(batch):
            seg_idx = len(prompts)
            prompts.append(_sanitize_image_prompt(
                f"a documentary scene symbolizing the meaning of this segment, with concrete people, setting, objects, and atmosphere connected to {title}",
                style,
                aspect,
                title,
                custom_style_prompt,
            ))

    return prompts[:len(segments)]


# ---------------------------------------------------------------------------
# Image generation via local ComfyUI Flux.2 Klein
# ---------------------------------------------------------------------------

def _comfy_request(path: str, payload: dict | None = None, timeout: int = 30) -> Any:
    url = f"{COMFY_URL}{path}"
    if payload is None:
        with urllib.request.urlopen(url, timeout=timeout) as resp:
            return json.loads(resp.read().decode())
    data = json.dumps(payload).encode()
    req = urllib.request.Request(url, data=data, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode())


def _flux2_klein_api_workflow(prompt: str, width: int, height: int, seed: int, style: str, steps: int = 20) -> dict:
    """Convert the local Flux.2 Klein blueprint component into API-format workflow JSON."""
    blueprint = Path(COMFY_FLUX2_BLUEPRINT)
    data = json.loads(blueprint.read_text())
    subgraphs = data.get("definitions", {}).get("subgraphs", [])
    if not subgraphs:
        raise RuntimeError(f"Flux.2 Klein blueprint has no subgraph: {blueprint}")
    sg = subgraphs[0]
    preset = STYLE_PRESETS.get(style, STYLE_PRESETS["illustration"])
    full_prompt = prompt
    external_values = {
        0: full_prompt,
        1: width,
        2: height,
        3: "flux-2-klein-base-4b-fp8.safetensors",
        4: "qwen_3_4b.safetensors",
        5: "full_encoder_small_decoder.safetensors",
        6: "Flux_2-Turbo-LoRA_comfyui.safetensors",
        7: False,  # quality mode: no Turbo LoRA
        8: seed,
    }
    links_by_id = {link["id"]: link for link in sg.get("links", [])}
    api: dict[str, dict] = {}
    for node in sg.get("nodes", []):
        node_id = str(node["id"])
        inputs: dict[str, Any] = {}
        widget_values = list(node.get("widgets_values") or [])
        widget_index = 0
        for inp in node.get("inputs", []) or []:
            name = inp.get("name")
            has_widget = inp.get("widget") is not None
            widget_value = None
            if has_widget:
                if widget_index < len(widget_values):
                    widget_value = widget_values[widget_index]
                # Important: connected widgets still consume a widgets_values slot in ComfyUI editor JSON.
                widget_index += 1
            link_id = inp.get("link")
            if link_id is not None:
                link = links_by_id[link_id]
                if link["origin_id"] == -10:
                    inputs[name] = external_values[link["origin_slot"]]
                else:
                    inputs[name] = [str(link["origin_id"]), link["origin_slot"]]
            elif has_widget:
                inputs[name] = widget_value
        api[node_id] = {"class_type": node["type"], "inputs": inputs}
    if "118" in api:
        api["118"]["inputs"]["value"] = int(steps)
    return api


def generate_image_comfy(prompt: str, aspect: str, style: str, index: int, steps: int = 20) -> bytes | None:
    """Generate one image through the local ComfyUI Flux.2 Klein workflow."""
    if os.environ.get("COMFY_DISABLE", "").lower() in {"1", "true", "yes"}:
        return None
    width, height = ((576, 1024) if aspect != "landscape" else (1024, 576))
    seed = random.randint(0, 2**63 - 1)
    prefix = f"insightslm_flux2_{int(time.time())}_{index:04d}"
    try:
        # Fast health check so we can fall back without waiting for urlopen retries.
        _comfy_request("/system_stats", timeout=5)
        workflow = _flux2_klein_api_workflow(prompt, width, height, seed, style, steps=steps)
        workflow["999"] = {
            "class_type": "SaveImage",
            "inputs": {"images": ["110", 0], "filename_prefix": prefix},
        }
        logging.info("ComfyUI Flux.2 Klein prompt [%d]: %s", index, workflow["115"]["inputs"].get("text", "")[:300])
        submitted = _comfy_request("/prompt", {"prompt": workflow}, timeout=30)
        prompt_id = submitted["prompt_id"]
        deadline = time.time() + int(os.environ.get("COMFY_IMAGE_TIMEOUT", "420"))
        last_status = "queued"
        while time.time() < deadline:
            time.sleep(2)
            history = _comfy_request(f"/history/{prompt_id}", timeout=15)
            if prompt_id not in history:
                continue
            item = history[prompt_id]
            status = item.get("status", {})
            last_status = status.get("status_str", str(status))
            if not status.get("completed"):
                continue
            outputs = item.get("outputs", {})
            images = outputs.get("999", {}).get("images", [])
            if not images:
                raise RuntimeError(f"ComfyUI completed but returned no image outputs: {outputs}")
            image = images[0]
            query = urllib.parse.urlencode({
                "filename": image["filename"],
                "subfolder": image.get("subfolder", ""),
                "type": image.get("type", "output"),
            })
            with urllib.request.urlopen(f"{COMFY_URL}/view?{query}", timeout=60) as resp:
                return resp.read()
        raise TimeoutError(f"ComfyUI image {index} timed out; last status={last_status}")
    except Exception as e:
        logging.warning("ComfyUI Flux.2 image %d failed: %s", index, e)
        return None


def generate_image_lens(prompt: str, aspect: str, style: str, index: int, steps: int = 20) -> bytes | None:
    """Generate one image through local LensTextToImage if installed.

    Lens is unstable on this machine: use only when explicitly selected, never in auto/default.
    LENS_DISABLE=1 disables it globally.
    """
    if os.environ.get("LENS_DISABLE", "").lower() in {"1", "true", "yes"}:
        logging.warning("Lens requested but LENS_DISABLE=1; skipping")
        return None
    try:
        q = _comfy_request("/queue", timeout=5)
        if q.get("queue_running") or q.get("queue_pending"):
            logging.warning("Lens requested while ComfyUI queue is busy; skipping to avoid freeze")
            return None
    except Exception:
        pass
    seed = random.randint(0, 2**31 - 1)
    preset = STYLE_PRESETS.get(style, STYLE_PRESETS["illustration"])
    aspect_ratio = "16:9" if aspect == "landscape" else "9:16"
    full_prompt = (
        f"{prompt}, high quality image, coherent scene"
        " no typography, no letters, no words, no captions, no subtitles, no labels, no signs, no watermark"
    )
    prefix = f"insightslm_lens_{int(time.time())}_{index:04d}"
    workflow = {
        "1": {
            "class_type": "LensTextToImage",
            "inputs": {
                "prompt": full_prompt,
                "base_resolution": 1024,
                "aspect_ratio": aspect_ratio,
                "steps": int(steps),
                "cfg": 4.5,
                "seed": seed,
                "num_images": 1,
                "offload": True,
                "disable_mxfp4": False,
            },
        },
        "999": {
            "class_type": "SaveImage",
            "inputs": {"images": ["1", 0], "filename_prefix": prefix},
        },
    }
    try:
        _comfy_request("/system_stats", timeout=5)
        logging.info("ComfyUI Lens prompt [%d steps=%d]: %s", index, steps, full_prompt[:300])
        submitted = _comfy_request("/prompt", {"prompt": workflow}, timeout=30)
        prompt_id = submitted["prompt_id"]
        deadline = time.time() + int(os.environ.get("COMFY_IMAGE_TIMEOUT", "600"))
        while time.time() < deadline:
            time.sleep(2)
            history = _comfy_request(f"/history/{prompt_id}", timeout=15)
            if prompt_id not in history:
                continue
            item = history[prompt_id]
            status = item.get("status", {})
            if not status.get("completed"):
                continue
            images = item.get("outputs", {}).get("999", {}).get("images", [])
            if not images:
                raise RuntimeError(f"Lens completed but returned no image outputs: {item.get('outputs', {})}")
            image = images[0]
            query = urllib.parse.urlencode({
                "filename": image["filename"],
                "subfolder": image.get("subfolder", ""),
                "type": image.get("type", "output"),
            })
            with urllib.request.urlopen(f"{COMFY_URL}/view?{query}", timeout=60) as resp:
                return resp.read()
        raise TimeoutError(f"Lens image {index} timed out")
    except Exception as e:
        logging.warning("ComfyUI Lens image %d failed: %s", index, e)
        return None


# ---------------------------------------------------------------------------
# Image generation via FAL.ai
# ---------------------------------------------------------------------------

def normalize_fal_model(value: Any) -> str:
    model = str(value or DEFAULT_FAL_MODEL).strip().lower().replace("_", "-")
    aliases = {
        # Legacy/old UI values: never use Schnell anymore; it tends to render unwanted text.
        "schnell": "flux-dev",
        "flux": "flux-dev",
        "flux-schnell": "flux-dev",
        "flux-dev": "flux-dev",
        "dev": "flux-dev",
        "gpt": "gpt-image",
        "gpt-image": "gpt-image",
        "gpt-image-1": "gpt-image",
        "openai": "gpt-image",
        "grok": "grok-imagine",
        "grok-imagine": "grok-imagine",
        "xai": "grok-imagine",
        "nanobanana": "nano-banana",
        "nano-banana": "nano-banana",
        "banana": "nano-banana",
    }
    return aliases.get(model, DEFAULT_FAL_MODEL)


def generate_image_fal(prompt: str, aspect: str, style: str, index: int, model: str = DEFAULT_FAL_MODEL, steps: int | None = None) -> tuple[bytes | None, str]:
    """Generate an image via FAL.ai synchronous REST API and return image bytes."""
    fal_key = os.environ.get("FAL_KEY", "")
    if not fal_key:
        return None, "FAL.ai"

    model_key = normalize_fal_model(model)
    model_cfg = FAL_MODELS[model_key]
    model_label = str(model_cfg["label"])
    logging.info("Selected image model key=%s label=%s endpoint=%s price=%s", model_key, model_label, model_cfg.get("url"), model_cfg.get("estimated_price", "unknown"))

    preset = STYLE_PRESETS.get(style, STYLE_PRESETS["illustration"])
    full_prompt = prompt
    logging.info("%s prompt [%d]: %s", model_label, index, full_prompt[:300])

    if aspect == "landscape":
        img_size = "landscape_16_9"
    else:
        img_size = "portrait_16_9"

    kind = str(model_cfg.get("kind") or "")
    if kind == "nano_banana":
        payload_dict = {
            "prompt": full_prompt,
            "num_images": 1,
            "output_format": "jpeg",
        }
        headers = {
            "Content-Type": "application/json",
            "Authorization": f"Key {fal_key}",
        }
    elif kind in {"gpt_image_fal", "grok_imagine_fal"}:
        payload_dict = {
            "prompt": full_prompt,
            "image_size": img_size,
            "num_images": 1,
            "output_format": "jpeg",
        }
        headers = {
            "Content-Type": "application/json",
            "Authorization": f"Key {fal_key}",
        }
    else:
        payload_dict = {
            "prompt": full_prompt,
            "image_size": img_size,
            "num_inference_steps": int(steps or model_cfg.get("default_steps") or 28),
            "num_images": 1,
            "enable_safety_checker": True,
        }
        headers = {
            "Content-Type": "application/json",
            "Authorization": f"Key {fal_key}",
        }
    payload = json.dumps(payload_dict).encode()

    try:
        req = urllib.request.Request(str(model_cfg["url"]), data=payload, headers=headers)
        with urllib.request.urlopen(req, timeout=120) as resp:
            data = json.loads(resp.read().decode())

        images = data.get("images", [])
        if images:
            first = images[0]
            image_url = first.get("url", "") if isinstance(first, dict) else str(first)
            if isinstance(first, dict) and first.get("b64_json"):
                import base64
                return base64.b64decode(first["b64_json"]), model_label
        else:
            image_url = data.get("image", "") or data.get("url", "")
            if data.get("b64_json"):
                import base64
                return base64.b64decode(data["b64_json"]), model_label

        if not image_url:
            logging.error("Image model returned no image URL: %s", list(data.keys()))
            return None, model_label

        img_req = urllib.request.Request(image_url)
        with urllib.request.urlopen(img_req, timeout=60) as img_resp:
            return img_resp.read(), model_label

    except urllib.error.HTTPError as e:
        body = e.read().decode(errors="replace")[:1000]
        logging.warning("%s image %d failed: HTTP %s %s", model_label, index, e.code, body)
        return None, f"{model_label} HTTP {e.code}: {body}"
    except Exception as e:
        logging.warning("%s image %d failed: %s", model_label, index, e)
        return None, f"{model_label}: {e}"


def _extract_fal_video_url(data: Any) -> str:
    """Best-effort extraction for FAL image-to-video result shapes."""
    if not isinstance(data, dict):
        return ""
    video = data.get("video")
    if isinstance(video, dict) and video.get("url"):
        return str(video["url"])
    if isinstance(video, str) and video.startswith("http"):
        return video
    videos = data.get("videos")
    if isinstance(videos, list) and videos:
        first = videos[0]
        if isinstance(first, dict) and first.get("url"):
            return str(first["url"])
        if isinstance(first, str) and first.startswith("http"):
            return first
    for key in ("url", "video_url", "output_url"):
        value = data.get(key)
        if isinstance(value, str) and value.startswith("http"):
            return value
    return ""


def generate_image_to_video_fal(
    image_path: Path,
    prompt: str,
    aspect: str,
    index: int,
    duration: int = FAL_IMAGE_TO_VIDEO_DURATION,
) -> tuple[bytes | None, str]:
    """Animate a generated slide with FAL image-to-video.

    The source image is sent as a data URI so it works even when local Supabase
    signed URLs are only reachable through the nginx proxy/LAN and not by FAL.
    """
    fal_key = os.environ.get("FAL_KEY", "")
    if not fal_key:
        return None, "FAL image-to-video"
    if not FAL_IMAGE_TO_VIDEO_MODEL:
        return None, "FAL image-to-video"

    duration = 10 if int(duration) >= 10 else 5
    aspect_ratio = "9:16" if aspect == "portrait" else "16:9"
    motion_prompt = re.sub(r"\s+", " ", str(prompt or "")).strip()[:900]
    if not motion_prompt:
        motion_prompt = "subtle cinematic documentary camera movement, natural parallax, stable composition"
    motion_prompt = (
        f"{motion_prompt}. Subtle cinematic motion, slow push-in, gentle parallax, "
        "natural documentary movement, keep subjects and composition coherent, no text, no captions."
    )
    image_b64 = base64.b64encode(image_path.read_bytes()).decode("ascii")
    image_data_uri = f"data:image/jpeg;base64,{image_b64}"
    endpoint = FAL_IMAGE_TO_VIDEO_MODEL
    label = f"FAL {endpoint.split('/')[-2] if '/' in endpoint else endpoint} image-to-video"
    payload = json.dumps({
        "prompt": motion_prompt,
        "image_url": image_data_uri,
        "duration": str(duration),
        "aspect_ratio": aspect_ratio,
        "negative_prompt": "blur, distort, low quality, captions, subtitles, typography, labels, watermark",
        "cfg_scale": 0.5,
    }).encode()
    headers = {"Content-Type": "application/json", "Authorization": f"Key {fal_key}"}

    try:
        logging.info("%s prompt [%d]: %s", label, index, motion_prompt[:300])
        submit_url = f"https://queue.fal.run/{endpoint}"
        req = urllib.request.Request(submit_url, data=payload, headers=headers)
        with urllib.request.urlopen(req, timeout=120) as resp:
            submitted = json.loads(resp.read().decode())

        request_id = submitted.get("request_id") or submitted.get("requestId")
        # Some FAL endpoints have nested route names for submit, but queue
        # status/result URLs are rooted at the base app id. Using the full
        # nested endpoint there returns HTTP 405 for Kling image-to-video.
        queue_app_id = "/".join(endpoint.split("/")[:2]) if "/" in endpoint else endpoint
        # Some fal.run endpoints may return the finished payload directly.
        video_url = _extract_fal_video_url(submitted)
        if not video_url and request_id:
            status_url = f"https://queue.fal.run/{queue_app_id}/requests/{request_id}/status"
            result_url = f"https://queue.fal.run/{queue_app_id}/requests/{request_id}"
            deadline = time.time() + int(os.environ.get("FAL_IMAGE_TO_VIDEO_TIMEOUT", "900"))
            last_status = "queued"
            while time.time() < deadline:
                time.sleep(5)
                status_req = urllib.request.Request(status_url, headers=headers)
                with urllib.request.urlopen(status_req, timeout=60) as status_resp:
                    status_data = json.loads(status_resp.read().decode())
                last_status = str(status_data.get("status") or status_data.get("state") or status_data)
                if "COMPLETED" in last_status.upper() or "SUCCEEDED" in last_status.upper():
                    break
                if "FAILED" in last_status.upper() or "ERROR" in last_status.upper():
                    raise RuntimeError(f"FAL image-to-video failed: {status_data}")
            else:
                raise TimeoutError(f"FAL image-to-video timed out; last status={last_status}")
            result_req = urllib.request.Request(result_url, headers=headers)
            with urllib.request.urlopen(result_req, timeout=120) as result_resp:
                result_data = json.loads(result_resp.read().decode())
            video_url = _extract_fal_video_url(result_data)

        if not video_url:
            logging.warning("FAL image-to-video returned no video URL: %s", submitted)
            return None, label
        video_req = urllib.request.Request(video_url, headers={"User-Agent": "InsightsLM-video-service/2.0"})
        with urllib.request.urlopen(video_req, timeout=180) as video_resp:
            return video_resp.read(), label
    except urllib.error.HTTPError as e:
        body = e.read().decode(errors="replace")[:1000]
        logging.warning("%s slide %d failed: HTTP %s %s", label, index, e.code, body)
        return None, label
    except Exception as e:
        logging.warning("%s slide %d failed: %s", label, index, e)
        return None, label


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
    audio_path = str(payload.get("audio_path") or "").strip().lstrip("/")
    audio_source = str(payload.get("audio_source") or payload.get("audioSource") or "generated").strip().lower()
    # If no audio_url or it's expired/invalid, download directly from Supabase
    supabase_url = os.environ.get("SUPABASE_URL", "")
    service_key = os.environ.get("SERVICE_ROLE_KEY", "")
    style = str(payload.get("style") or "illustration").strip().lower()
    if style not in STYLE_PRESETS:
        style = "illustration"
    aspect = str(payload.get("aspect") or "landscape").strip().lower()
    if aspect not in {"landscape", "portrait"}:
        aspect = "landscape"
    interval = clamp_int(payload.get("interval_seconds"), 30, 10, 30)
    image_steps = clamp_int(payload.get("image_steps") or payload.get("imageSteps"), 32, 12, 48)
    image_provider = str(payload.get("image_provider") or payload.get("imageProvider") or "local").strip().lower()
    if image_provider not in {"auto", "lens", "local", "fal"}:
        image_provider = "local"
    image_model = normalize_fal_model(payload.get("image_model") or payload.get("imageModel"))
    slide_animation_mode = str(
        payload.get("slide_animation_mode") or payload.get("slideAnimationMode") or "still"
    ).strip().lower()
    if slide_animation_mode not in {"still", "loop_i2v"}:
        slide_animation_mode = "still"
    title = str(payload.get("title") or "Résumé illustré").strip()[:120]
    source_text = str(payload.get("source_text") or "")

    with tempfile.TemporaryDirectory(prefix="insightslm-video-") as td:
        work = Path(td)
        audio = work / "audio_input"
        # Download audio: for imported video audio, use the explicit Storage path first;
        # otherwise prefer direct Supabase Storage access (avoids expired signed URLs).
        audio_downloaded = False
        storage_candidates: list[tuple[str, str]] = []
        if audio_path:
            storage_candidates.append(("imported", audio_path))
        if audio_source != "upload":
            # Current local TTS workflow writes audio/<notebook>/speech; older Gemini workflow used audio/<notebook>/tts.
            storage_candidates.extend([
                ("speech", f"{notebook_id}/speech"),
                ("tts", f"{notebook_id}/tts"),
            ])
        if supabase_url and service_key and notebook_id and notebook_id != "unknown":
            for audio_name, object_path in storage_candidates:
                audio_storage_url = f"{supabase_url}/storage/v1/object/audio/{object_path}"
                logging.info("Downloading audio from Supabase Storage (%s): %s", audio_name, audio_storage_url)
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

        raise_if_video_cancelled(notebook_id)

        # Normalize m4a/mp4/aac/mp3/wav/etc. into WAV so imported audio works reliably.
        audio = normalize_audio_for_video(audio)
        dur = audio_duration(audio)
        n = max(1, min(90, math.ceil(dur / interval)))
        logging.info("video request: duration=%.1fs interval=%ds slides=%d style=%s aspect=%s",
                     dur, interval, n, style, aspect)

        raise_if_video_cancelled(notebook_id)

        # Step 1: Transcribe audio
        update_progress(notebook_id, "Transcription audio en cours...")
        logging.info("Step 1: Transcribing audio with Whisper...")
        whisper_segments = transcribe_audio(audio)
        update_progress(notebook_id, f"Transcription terminée ({len(whisper_segments)} segments)")

        raise_if_video_cancelled(notebook_id)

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

        raise_if_video_cancelled(notebook_id)

        # Step 3: Generate image prompts via LLM
        update_progress(notebook_id, f"Génération des descriptions d'images 0/{n}")
        logging.info("Step 3: Generating image prompts via PolyStrata LLM...")
        prompts = generate_image_prompts(
            aligned,
            style,
            aspect,
            title,
            source_text,
            progress_cb=lambda i, total: update_progress(notebook_id, f"Génération des descriptions d\'images {i}/{total}"),
            cancel_cb=lambda: raise_if_video_cancelled(notebook_id),
        )

        raise_if_video_cancelled(notebook_id)

        # Step 4: Generate images (local ComfyUI first, FAL.ai fallback, Pillow last)
        logging.info("Step 4: Generating %d images...", n)
        fal_key = os.environ.get("FAL_KEY", "")
        images: list[Path] = []
        slide_media: list[dict[str, Path | None]] = []
        slides: list[dict[str, Any]] = []
        for i, prompt in enumerate(prompts):
            raise_if_video_cancelled(notebook_id)
            img_path = work / f"slide_{i:04d}.jpg"
            provider = "Pillow"
            img_bytes = None
            fal_error = ""
            provider_attempts = (
                ["local", "fal"] if image_provider == "auto" else
                ["lens"] if image_provider == "lens" else
                ["local"] if image_provider == "local" else
                ["fal"]
            )
            for attempt in provider_attempts:
                if attempt == "lens":
                    img_bytes = generate_image_lens(prompt, aspect, style, i, steps=image_steps)
                    provider = "ComfyUI Lens" if img_bytes else provider
                elif attempt == "local":
                    img_bytes = generate_image_comfy(prompt, aspect, style, i, steps=image_steps)
                    provider = "ComfyUI Flux.2 Klein" if img_bytes else provider
                elif attempt == "fal" and fal_key:
                    img_bytes, fal_label = generate_image_fal(prompt, aspect, style, i, model=image_model, steps=image_steps)
                    if img_bytes:
                        provider = fal_label
                    else:
                        fal_error = fal_label
                elif attempt == "fal" and not fal_key:
                    fal_error = "FAL_KEY missing"
                if img_bytes:
                    break

            if img_bytes:
                # Convert PNG/WebP/etc. to JPEG for ffmpeg.
                pil_img = Image.open(io.BytesIO(img_bytes)).convert("RGB")
                target_w, target_h = (1920, 1080) if aspect == "landscape" else (1080, 1920)
                pil_img = pil_img.resize((target_w, target_h), Image.LANCZOS)
                pil_img.save(img_path, "JPEG", quality=92)
                images.append(img_path)
                logging.info("  slide %d/%d: %s image OK", i + 1, n, provider)
                update_progress(notebook_id, f"Image {i + 1}/{n} ({provider})")
                preview_url = upload_preview_to_supabase(notebook_id, img_path, i + 1, n, prompt, aligned[i].get("text", ""))
                image_storage_path = f"{notebook_id}/slide_{i:04d}.jpg" if preview_url else ""
                clip_path: Path | None = None
                motion_url = ""
                motion_storage_path = ""
                motion_status = "not_requested"
                motion_provider = ""
                if slide_animation_mode == "loop_i2v":
                    update_progress(notebook_id, f"Animation image→vidéo {i + 1}/{n}")
                    motion_status = "generating"
                    clip_bytes, motion_provider = generate_image_to_video_fal(img_path, prompt, aspect, i)
                    if clip_bytes:
                        clip_path = work / f"slide_{i:04d}_motion.mp4"
                        clip_path.write_bytes(clip_bytes)
                        motion_url, motion_storage_path = upload_motion_clip_to_supabase(notebook_id, clip_path, i)
                        motion_status = "ready" if motion_url else "upload_failed"
                    else:
                        motion_status = "failed"
                slide_media.append({"image": img_path, "clip": clip_path if motion_status == "ready" else None})
                slides.append({
                    "index": i,
                    "image_url": preview_url,
                    "image_storage_path": image_storage_path,
                    "description": styled_slide_description(prompt, style, aspect),
                    "image_prompt": prompt,
                    "text": aligned[i].get("text", ""),
                    "provider": provider,
                    "style": style,
                    "aspect": aspect,
                    "image_provider": image_provider,
                    "image_model": image_model,
                    "image_steps": image_steps,
                    "motion_status": motion_status,
                    "motion_provider": motion_provider,
                    "motion_video_url": motion_url,
                    "motion_video_path": motion_storage_path,
                    "status": "ready",
                })
                update_video_slides(notebook_id, slides)
                continue

            # Pillow fallback only for local/auto/lens modes. If the user explicitly selected
            # FAL.ai, a FAL failure must remain visible instead of silently producing a fake variant.
            if image_provider == "fal":
                detail = fal_error or "FAL image generation failed"
                raise RuntimeError(f"FAL image generation failed for slide {i + 1}/{n}: {detail}; no fallback image created")
            draw_panel(img_path, aligned[i]["text"], style, aspect, i, n)
            images.append(img_path)
            preview_url = upload_preview_to_supabase(notebook_id, img_path, i + 1, n, prompt, aligned[i].get("text", ""))
            image_storage_path = f"{notebook_id}/slide_{i:04d}.jpg" if preview_url else ""
            slide_media.append({"image": img_path, "clip": None})
            slides.append({
                "index": i,
                "image_url": preview_url,
                "image_storage_path": image_storage_path,
                "description": styled_slide_description(prompt, style, aspect),
                "image_prompt": prompt,
                "text": aligned[i].get("text", ""),
                "provider": "Pillow",
                "style": style,
                "aspect": aspect,
                "image_provider": image_provider,
                "image_model": image_model,
                "image_steps": image_steps,
                "motion_status": "not_available",
                "motion_provider": "",
                "motion_video_url": "",
                "motion_video_path": "",
                "status": "ready",
            })
            update_video_slides(notebook_id, slides)
            logging.info("  slide %d/%d: Pillow panel (ComfyUI/FAL failed or unavailable)", i + 1, n)

        # Step 5: Assemble video with ffmpeg
        update_progress(notebook_id, "Assemblage de la vidéo...")
        logging.info("Step 5: Assembling MP4 with ffmpeg...")
        return assemble_video_from_slide_media(audio, slide_media, aspect, interval, work / "video.mp4")


# ---------------------------------------------------------------------------
# HTTP handler
# ---------------------------------------------------------------------------


# ---------------------------------------------------------------------------
# Supabase upload helpers
# ---------------------------------------------------------------------------

def sign_storage_url(bucket: str, object_path: str, expires_in: int = 86400) -> str:
    supabase_url = os.environ.get("SUPABASE_URL", "")
    service_key = os.environ.get("SERVICE_ROLE_KEY", "")
    if not supabase_url or not service_key:
        return ""
    sign_url = f"{supabase_url}/storage/v1/object/sign/{bucket}"
    sign_payload = json.dumps({"expiresIn": expires_in, "paths": [object_path]}).encode()
    req = urllib.request.Request(
        sign_url,
        data=sign_payload,
        headers={
            "Authorization": f"Bearer {service_key}",
            "apikey": service_key,
            "Content-Type": "application/json",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        sign_data = json.loads(resp.read())
    signed_url = sign_data[0].get("signedURL", "") if isinstance(sign_data, list) else ""
    media_base = os.environ.get("INSIGHTSLM_PUBLIC_SUPABASE_PROXY", "/supabase").rstrip("/")
    return f"{media_base}/storage/v1{signed_url}" if signed_url else ""


def upload_preview_object_to_supabase(notebook_id: str, image_path: Path, object_path: str, slide_index: int, slide_count: int) -> tuple[str, str]:
    """Upload one preview object and update the visible preview URL. Returns (signed URL, storage path)."""
    supabase_url = os.environ.get("SUPABASE_URL", "")
    service_key = os.environ.get("SERVICE_ROLE_KEY", "")
    if not supabase_url or not service_key or notebook_id == "unknown":
        return "", ""
    object_path = object_path.strip().lstrip("/")
    image_bytes = image_path.read_bytes()
    upload_url = f"{supabase_url}/storage/v1/object/videos/{object_path}"
    req = urllib.request.Request(
        upload_url,
        data=image_bytes,
        headers={
            "Authorization": f"Bearer {service_key}",
            "apikey": service_key,
            "Content-Type": "image/jpeg",
            "x-upsert": "true",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            if resp.status not in (200, 201):
                logging.warning("Preview upload returned HTTP %s", resp.status)
                return "", ""
        preview_url = sign_storage_url("videos", object_path, 86400)
        if not preview_url:
            return "", ""
        patch_url = f"{supabase_url}/rest/v1/notebooks?id=eq.{notebook_id}"
        patch_payload = json.dumps({
            "video_overview_preview_url": preview_url,
            "video_overview_progress": f"Image {slide_index}/{slide_count} générée",
        }).encode()
        req2 = urllib.request.Request(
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
        with urllib.request.urlopen(req2, timeout=30):
            pass
        return preview_url, object_path
    except Exception as e:
        logging.warning("Preview upload/update failed: %s", e)
        return "", ""


def upload_preview_to_supabase(notebook_id: str, image_path: Path, slide_index: int, slide_count: int, prompt: str = "", text: str = "") -> str:
    """Upload current slide preview at the legacy stable path. Returns signed URL."""
    object_path = f"{notebook_id}/slide_{slide_index - 1:04d}.jpg"
    preview_url, _ = upload_preview_object_to_supabase(notebook_id, image_path, object_path, slide_index, slide_count)
    return preview_url


def upload_preview_variant_to_supabase(notebook_id: str, image_path: Path, slide_index: int, slide_count: int, variant_id: str) -> tuple[str, str]:
    """Upload an immutable image variant so later remix/animation can use exactly the selected variant."""
    object_path = f"{notebook_id}/slide_variants/slide_{slide_index - 1:04d}_{variant_id}.jpg"
    return upload_preview_object_to_supabase(notebook_id, image_path, object_path, slide_index, slide_count)


def upload_motion_clip_to_supabase(notebook_id: str, clip_path: Path, slide_index: int) -> tuple[str, str]:
    """Upload optional per-slide image-to-video clip and return (signed URL, storage path)."""
    supabase_url = os.environ.get("SUPABASE_URL", "")
    service_key = os.environ.get("SERVICE_ROLE_KEY", "")
    if not supabase_url or not service_key or notebook_id == "unknown":
        return "", ""
    object_path = f"{notebook_id}/slide_{slide_index:04d}_motion.mp4"
    upload_url = f"{supabase_url}/storage/v1/object/videos/{object_path}"
    req = urllib.request.Request(
        upload_url,
        data=clip_path.read_bytes(),
        headers={
            "Authorization": f"Bearer {service_key}",
            "apikey": service_key,
            "Content-Type": "video/mp4",
            "x-upsert": "true",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=120) as resp:
            if resp.status not in (200, 201):
                logging.warning("Motion clip upload returned HTTP %s", resp.status)
                return "", ""
        return sign_storage_url("videos", object_path, 86400), object_path
    except Exception as e:
        logging.warning("Motion clip upload failed: %s", e)
        return "", ""


def fetch_notebook_media_state(notebook_id: str) -> dict[str, Any]:
    """Best-effort fetch of notebook media columns used for history linking."""
    supabase_url = os.environ.get("SUPABASE_URL", "")
    service_key = os.environ.get("SERVICE_ROLE_KEY", "")
    if not supabase_url or not service_key or notebook_id == "unknown":
        return {}
    select_columns = urllib.parse.quote(
        "id,video_overview_history,video_overview_url,video_url_expires_at,video_overview_style,video_overview_aspect,video_overview_interval_seconds,video_overview_preview_url,video_overview_slides,audio_overview_history,audio_overview_url,audio_url_expires_at",
        safe=",",
    )
    fetch_url = f"{supabase_url}/rest/v1/notebooks?id=eq.{notebook_id}&select={select_columns}"
    req = urllib.request.Request(
        fetch_url,
        headers={
            "Authorization": f"Bearer {service_key}",
            "apikey": service_key,
            "Accept": "application/json",
        },
        method="GET",
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            payload = json.loads(resp.read())
        if isinstance(payload, list) and payload:
            return payload[0] if isinstance(payload[0], dict) else {}
    except Exception as e:
        logging.debug("Notebook media fetch failed (non-critical): %s", e)
    return {}


def append_video_history_entry(
    notebook_id: str,
    public_url: str,
    expires_at: str,
    style: str,
    aspect: str,
    interval_seconds: int,
    source_audio_history_id: str = "",
) -> dict[str, Any]:
    """Append a versioned video entry to notebooks.video_overview_history."""
    notebook = fetch_notebook_media_state(notebook_id)
    history = _coerce_history_list(notebook.get("video_overview_history"))
    now_iso = _now_iso()
    current_slides = _coerce_history_list(notebook.get("video_overview_slides"))
    slide_count = len(current_slides)
    video_history_id = uuid.uuid4().hex

    updated_history = [{**entry, "selected": False} for entry in history]
    video_entry = {
        "id": video_history_id,
        "created_at": now_iso,
        "selected": True,
        "status": "completed",
        "video_url": public_url,
        "video_url_expires_at": expires_at,
        "style": style,
        "aspect": aspect,
        "interval_seconds": interval_seconds,
        "slide_count": slide_count,
        "slides": current_slides,
        "source_audio_history_id": source_audio_history_id or None,
        "preview_url": notebook.get("video_overview_preview_url") or None,
    }
    updated_history.append(video_entry)

    supabase_url = os.environ.get("SUPABASE_URL", "")
    service_key = os.environ.get("SERVICE_ROLE_KEY", "")
    if supabase_url and service_key:
        patch_url = f"{supabase_url}/rest/v1/notebooks?id=eq.{notebook_id}"
        patch_payload = json.dumps({"video_overview_history": updated_history}).encode()
        req = urllib.request.Request(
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
            with urllib.request.urlopen(req, timeout=30):
                pass
        except Exception as e:
            logging.warning("Video history update failed (non-critical): %s", e)
    return video_entry


def attach_video_to_audio_history_entry(
    notebook_id: str,
    source_audio_history_id: str,
    video_entry: dict[str, Any],
) -> None:
    """Attach the latest video metadata to the matching selected audio history entry."""
    if not source_audio_history_id:
        return

    notebook = fetch_notebook_media_state(notebook_id)
    history = _coerce_history_list(notebook.get("audio_overview_history"))
    if not history:
        return

    updated_history: list[dict[str, Any]] = []
    matched = False
    for entry in history:
        if not isinstance(entry, dict):
            continue
        if str(entry.get("id") or "") == source_audio_history_id:
            matched = True
            updated_history.append({
                **entry,
                "attached_video": {
                    "id": video_entry.get("id"),
                    "video_url": video_entry.get("video_url"),
                    "video_url_expires_at": video_entry.get("video_url_expires_at"),
                    "style": video_entry.get("style"),
                    "aspect": video_entry.get("aspect"),
                    "interval_seconds": video_entry.get("interval_seconds"),
                    "slide_count": video_entry.get("slide_count"),
                    "preview_url": video_entry.get("preview_url"),
                    "captured_at": _now_iso(),
                },
            })
        else:
            updated_history.append(entry)

    if not matched:
        return

    supabase_url = os.environ.get("SUPABASE_URL", "")
    service_key = os.environ.get("SERVICE_ROLE_KEY", "")
    if not supabase_url or not service_key:
        return
    patch_url = f"{supabase_url}/rest/v1/notebooks?id=eq.{notebook_id}"
    patch_payload = json.dumps({"audio_overview_history": updated_history}).encode()
    req = urllib.request.Request(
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
        with urllib.request.urlopen(req, timeout=30):
            pass
    except Exception as e:
        logging.warning("Audio history attachment update failed (non-critical): %s", e)


def upload_video_to_supabase(notebook_id: str, video_bytes: bytes, style: str, aspect: str, interval_seconds: int, source_audio_history_id: str = "") -> str:
    """Upload generated video to Supabase Storage and update notebook record."""
    supabase_url = os.environ.get("SUPABASE_URL", "")
    service_key = os.environ.get("SERVICE_ROLE_KEY", "")
    if not supabase_url or not service_key:
        raise RuntimeError("SUPABASE_URL/SERVICE_ROLE_KEY not set, cannot upload video")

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
                raise RuntimeError(f"Supabase upload failed: {r.status} {r.read()[:500]!r}")
            logging.info("Supabase upload OK: %d", r.status)
    except Exception as e:
        raise RuntimeError(f"Supabase upload error: {e}") from e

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
                raise RuntimeError(f"No signedURL in response: {sign_data}")
            media_base = os.environ.get("INSIGHTSLM_PUBLIC_SUPABASE_PROXY", "/supabase").rstrip("/")
            public_url = f"{media_base}/storage/v1{signed_url}"
    except Exception as e:
        raise RuntimeError(f"Supabase sign URL error: {e}") from e

    if not public_url:
        raise RuntimeError("Signed video public URL is empty")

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
        raise RuntimeError(f"Supabase notebook update error: {e}") from e

    video_entry = append_video_history_entry(notebook_id, public_url, expires_at, style, aspect, interval_seconds, source_audio_history_id)
    attach_video_to_audio_history_entry(notebook_id, source_audio_history_id, video_entry)

    return public_url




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


def _now_iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime())


def _coerce_history_list(value: Any) -> list[dict[str, Any]]:
    return value if isinstance(value, list) else []


def _coerce_slide_variants(slide: dict[str, Any]) -> dict[str, Any]:
    """Normalize a slide to preserve the current selection and historic variants."""
    if not isinstance(slide, dict):
        return slide

    normalized = dict(slide)
    normalized["index"] = int(normalized.get("index", 0) or 0)
    slide_id = str(normalized.get("id") or f"slide-{normalized['index']:04d}")
    normalized["id"] = slide_id

    image_variants = _coerce_history_list(normalized.get("image_variants"))
    motion_variants = _coerce_history_list(normalized.get("motion_variants"))

    if not image_variants and normalized.get("image_url"):
        image_variants = [{
            "id": str(normalized.get("selected_image_variant_id") or f"{slide_id}-image-0001"),
            "created_at": normalized.get("created_at") or _now_iso(),
            "selected": True,
            "status": normalized.get("status") or "ready",
            "image_url": normalized.get("image_url") or "",
            "image_storage_path": normalized.get("image_storage_path") or "",
            "provider": normalized.get("provider") or "",
            "description": normalized.get("description") or "",
            "style": normalized.get("style") or "",
            "aspect": normalized.get("aspect") or "landscape",
            "image_provider": normalized.get("image_provider") or "",
            "image_model": normalized.get("image_model") or "",
            "image_steps": normalized.get("image_steps") or None,
        }]

    if not motion_variants and normalized.get("motion_video_url"):
        motion_variants = [{
            "id": str(normalized.get("selected_motion_variant_id") or f"{slide_id}-motion-0001"),
            "created_at": normalized.get("created_at") or _now_iso(),
            "selected": True,
            "status": normalized.get("motion_status") or "ready",
            "motion_video_url": normalized.get("motion_video_url") or "",
            "motion_video_path": normalized.get("motion_video_path") or "",
            "motion_provider": normalized.get("motion_provider") or "",
        }]

    selected_image_variant_id = str(normalized.get("selected_image_variant_id") or "")
    if not selected_image_variant_id and image_variants:
        selected_image_variant_id = str(next((variant.get("id") for variant in image_variants if variant.get("selected")), image_variants[0].get("id") or ""))

    selected_motion_variant_id = str(normalized.get("selected_motion_variant_id") or "")
    transient_image_status = str(normalized.get("status") or "") in {"pending_regeneration", "regenerating", "regeneration_failed"}
    transient_motion_status = str(normalized.get("motion_status") or "") in {"generating", "failed", "upload_failed"}
    if not selected_motion_variant_id and motion_variants and not transient_motion_status:
        selected_motion_variant_id = str(next((variant.get("id") for variant in motion_variants if variant.get("selected")), motion_variants[0].get("id") or ""))

    for variant in image_variants:
        variant["selected"] = str(variant.get("id") or "") == selected_image_variant_id
    for variant in motion_variants:
        variant["selected"] = str(variant.get("id") or "") == selected_motion_variant_id

    selected_image = next((variant for variant in image_variants if variant.get("selected")), image_variants[0] if image_variants else None)
    selected_motion = next((variant for variant in motion_variants if variant.get("selected")), None)
    if selected_motion is None and motion_variants and not transient_motion_status:
        selected_motion = motion_variants[0]

    normalized["image_variants"] = image_variants
    normalized["motion_variants"] = motion_variants
    normalized["selected_image_variant_id"] = selected_image_variant_id or None
    normalized["selected_motion_variant_id"] = selected_motion_variant_id or None

    if selected_image:
        normalized["image_url"] = selected_image.get("image_url", "")
        normalized["image_storage_path"] = selected_image.get("image_storage_path", normalized.get("image_storage_path", ""))
        normalized["provider"] = selected_image.get("provider", normalized.get("provider", ""))
        normalized["description"] = selected_image.get("description", normalized.get("description", ""))
        normalized["style"] = selected_image.get("style", normalized.get("style", ""))
        normalized["aspect"] = selected_image.get("aspect", normalized.get("aspect", "landscape"))
        normalized["image_provider"] = selected_image.get("image_provider", normalized.get("image_provider", ""))
        normalized["image_model"] = selected_image.get("image_model", normalized.get("image_model", ""))
        normalized["image_steps"] = selected_image.get("image_steps", normalized.get("image_steps", None))
        if transient_image_status:
            normalized["status"] = str(slide.get("status") or normalized.get("status") or "regenerating")
        else:
            normalized["status"] = selected_image.get("status", normalized.get("status", "ready"))

    if normalized.get("error_message"):
        normalized["error_message"] = str(normalized.get("error_message") or "")

    if selected_motion:
        normalized["motion_status"] = selected_motion.get("status", normalized.get("motion_status", "not_requested"))
        normalized["motion_provider"] = selected_motion.get("motion_provider", normalized.get("motion_provider", ""))
        normalized["motion_video_url"] = selected_motion.get("motion_video_url", normalized.get("motion_video_url", ""))
        normalized["motion_video_path"] = selected_motion.get("motion_video_path", normalized.get("motion_video_path", ""))
        if transient_motion_status:
            normalized["motion_status"] = str(slide.get("motion_status") or normalized.get("motion_status") or "generating")
    else:
        normalized.setdefault("motion_status", normalized.get("motion_status", "not_requested"))
        normalized.setdefault("motion_provider", normalized.get("motion_provider", ""))
        normalized.setdefault("motion_video_url", normalized.get("motion_video_url", ""))
        normalized.setdefault("motion_video_path", normalized.get("motion_video_path", ""))

    return normalized




def _selected_slide_image(slide: dict[str, Any]) -> tuple[str, str, str]:
    normalized = _coerce_slide_variants(slide)
    selected_id = str(normalized.get("selected_image_variant_id") or "")
    variants = normalized.get("image_variants") if isinstance(normalized.get("image_variants"), list) else []
    selected = next((v for v in variants if str(v.get("id") or "") == selected_id), None)
    if not selected and variants:
        selected = next((v for v in variants if v.get("selected")), variants[0])
    if selected:
        storage_path = str(selected.get("image_storage_path") or selected.get("storage_path") or normalized.get("image_storage_path") or "").strip().lstrip("/")
        image_url = str(selected.get("image_url") or normalized.get("image_url") or "").strip()
        return storage_path, image_url, str(selected.get("id") or selected_id or "")
    return str(normalized.get("image_storage_path") or "").strip().lstrip("/"), str(normalized.get("image_url") or "").strip(), selected_id


def _selected_slide_image_path(slide: dict[str, Any]) -> str:
    storage_path, _, _ = _selected_slide_image(slide)
    return storage_path


def download_selected_slide_image(notebook_id: str, slide: dict[str, Any], index: int, dest: Path) -> None:
    storage_path, image_url, variant_id = _selected_slide_image(slide)
    if storage_path:
        logging.info("Using selected image variant %s storage=%s", variant_id or "unknown", storage_path)
        download_storage_object("videos", storage_path, dest)
        return
    if image_url:
        resolved = resolve_public_media_url(image_url)
        logging.info("Using selected image variant %s signed URL fallback", variant_id or "unknown")
        download(resolved, dest)
        return
    # Legacy fallback: older rows only had a stable per-slide object, which may be the latest generated image.
    logging.warning("Selected image variant has no storage path or URL; falling back to stable slide_%04d.jpg", index)
    download_storage_object("videos", f"{notebook_id}/slide_{index:04d}.jpg", dest)

def update_video_slides(notebook_id: str, slides: list[dict[str, Any]]) -> None:
    """Persist generated slide previews/descriptions for the frontend carousel."""
    supabase_url = os.environ.get("SUPABASE_URL", "")
    service_key = os.environ.get("SERVICE_ROLE_KEY", "")
    if not supabase_url or not service_key or notebook_id == "unknown":
        return
    normalized_slides = [_coerce_slide_variants(slide) for slide in slides if isinstance(slide, dict)]
    patch_url = f"{supabase_url}/rest/v1/notebooks?id=eq.{notebook_id}"
    payload = json.dumps({"video_overview_slides": normalized_slides}).encode()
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
        with urllib.request.urlopen(req, timeout=15):
            pass
    except Exception as e:
        logging.debug("Slide metadata update failed (non-critical): %s", e)


def mark_video_generating(notebook_id: str, message: str = "Remix de la vidéo...") -> None:
    """Mark notebook video generation as in progress without clearing existing slides."""
    supabase_url = os.environ.get("SUPABASE_URL", "")
    service_key = os.environ.get("SERVICE_ROLE_KEY", "")
    if not supabase_url or not service_key:
        return
    patch_url = f"{supabase_url}/rest/v1/notebooks?id=eq.{notebook_id}"
    payload = json.dumps({"video_overview_generation_status": "generating", "video_overview_progress": message}).encode()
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
    with urllib.request.urlopen(req, timeout=15):
        logging.info("Notebook %s marked as generating", notebook_id)


def mark_video_failed(notebook_id: str) -> None:
    """Mark notebook video generation as failed."""
    supabase_url = os.environ.get("SUPABASE_URL", "")
    service_key = os.environ.get("SERVICE_ROLE_KEY", "")
    if not supabase_url or not service_key:
        return
    patch_url = f"{supabase_url}/rest/v1/notebooks?id=eq.{notebook_id}"
    payload = json.dumps({"video_overview_generation_status": "failed", "video_overview_progress": None}).encode()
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


def mark_audio_cancelled(notebook_id: str) -> None:
    """Mark notebook audio generation as user-cancelled/stopped."""
    supabase_url = os.environ.get("SUPABASE_URL", "")
    service_key = os.environ.get("SERVICE_ROLE_KEY", "")
    if not supabase_url or not service_key:
        return
    patch_url = f"{supabase_url}/rest/v1/notebooks?id=eq.{notebook_id}"
    payload = json.dumps({
        "audio_overview_generation_status": "failed",
        "audio_overview_pending": None,
    }).encode()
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
        with urllib.request.urlopen(req, timeout=15):
            logging.info("Notebook %s audio marked as cancelled", notebook_id)
    except Exception as e:
        logging.error("Failed to mark notebook audio as cancelled: %s", e)


def restart_audio_services_for_cancel() -> dict[str, Any]:
    """Best-effort kill of local audio/TTS jobs stuck after n8n/Fish crashes.

    This service runs as the same user as the systemd user units, so restarting
    units is safer than killing PIDs by pattern. It aborts current qwentts/Fish
    HTTP requests, releases ROCm/iGPU memory, then brings idle services back.
    """
    units = [
        "qwentts-chunked-proxy.service",
        "qwentts.service",
        "insightslm-fish-clone-bridge.service",
        "insightslm-f5-tts.service",
        "insightslm-fish-clone.service",
    ]
    results: dict[str, Any] = {}
    for unit in units:
        try:
            proc = subprocess.run(
                ["systemctl", "--user", "restart", unit],
                text=True,
                capture_output=True,
                timeout=30,
            )
            results[unit] = {
                "ok": proc.returncode == 0,
                "returncode": proc.returncode,
                "stderr": (proc.stderr or "")[-500:],
            }
        except Exception as e:
            results[unit] = {"ok": False, "error": str(e)}
    return results


def mark_video_cancelled(notebook_id: str) -> None:
    """Mark notebook video generation as user-cancelled (stored as failed/retryable in UI)."""
    supabase_url = os.environ.get("SUPABASE_URL", "")
    service_key = os.environ.get("SERVICE_ROLE_KEY", "")
    if not supabase_url or not service_key:
        return
    patch_url = f"{supabase_url}/rest/v1/notebooks?id=eq.{notebook_id}"
    payload = json.dumps({
        "video_overview_generation_status": "failed",
        "video_overview_progress": "Génération annulée",
    }).encode()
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
        with urllib.request.urlopen(req, timeout=15):
            logging.info("Notebook %s marked as cancelled", notebook_id)
    except Exception as e:
        logging.error("Failed to mark notebook as cancelled: %s", e)


def reset_video_generation(notebook_id: str, slides: list[dict] | None = None) -> None:
    """Force-reset a stuck video generation state after a crash/reboot/freeze."""
    supabase_url = os.environ.get("SUPABASE_URL", "")
    service_key = os.environ.get("SERVICE_ROLE_KEY", "")
    if not supabase_url or not service_key:
        return
    clean_slides = None
    if isinstance(slides, list):
        clean_slides = []
        for slide in slides:
            if isinstance(slide, dict):
                status = slide.get("status")
                if status in {"pending_regeneration", "regenerating"}:
                    slide = {**slide, "status": "regeneration_failed"}
                clean_slides.append(slide)
    payload_dict: dict[str, Any] = {
        "video_overview_generation_status": "failed",
        "video_overview_progress": None,
    }
    if clean_slides is not None:
        payload_dict["video_overview_slides"] = clean_slides
    patch_url = f"{supabase_url}/rest/v1/notebooks?id=eq.{notebook_id}"
    req = urllib.request.Request(
        patch_url,
        data=json.dumps(payload_dict).encode(),
        headers={
            "Authorization": f"Bearer {service_key}",
            "apikey": service_key,
            "Content-Type": "application/json",
            "Prefer": "return=minimal",
        },
        method="PATCH",
    )
    with urllib.request.urlopen(req, timeout=15):
        logging.info("Notebook %s video generation reset", notebook_id)


def reset_video_assets(notebook_id: str, slides: list[dict] | None = None) -> None:
    """Destructive reset: delete generated slide/video objects and clear notebook video fields."""
    supabase_url = os.environ.get("SUPABASE_URL", "")
    service_key = os.environ.get("SERVICE_ROLE_KEY", "")
    if not supabase_url or not service_key:
        return
    paths = [f"{notebook_id}/illustrated-video.mp4"]
    slide_indexes = set()
    if isinstance(slides, list):
        for slide in slides:
            if isinstance(slide, dict):
                try:
                    slide_indexes.add(int(slide.get("index", len(slide_indexes))))
                except Exception:
                    pass
    if not slide_indexes:
        slide_indexes.update(range(0, 80))
    paths.extend(f"{notebook_id}/slide_{idx:04d}.jpg" for idx in sorted(slide_indexes))
    paths.extend(f"{notebook_id}/slide_{idx:04d}_motion.mp4" for idx in sorted(slide_indexes))
    remove_storage_objects("videos", paths)

    patch_url = f"{supabase_url}/rest/v1/notebooks?id=eq.{notebook_id}"
    payload = json.dumps({
        "video_overview_generation_status": None,
        "video_overview_url": None,
        "video_url_expires_at": None,
        "video_overview_progress": None,
        "video_overview_preview_url": None,
        "video_overview_slides": [],
    }).encode()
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
    with urllib.request.urlopen(req, timeout=15):
        logging.info("Notebook %s video assets cleared", notebook_id)


def interrupt_comfyui() -> dict[str, str]:
    """Best-effort ComfyUI interrupt/queue clear. Never fail reset if ComfyUI is down."""
    result: dict[str, str] = {}
    for endpoint, body in (("/interrupt", {}), ("/queue", {"clear": True})):
        try:
            req = urllib.request.Request(
                f"{COMFY_URL}{endpoint}",
                data=json.dumps(body).encode(),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=5) as resp:
                resp.read()
            result[endpoint] = "ok"
        except Exception as e:
            result[endpoint] = str(e)[:200]
    return result


def remix_video_from_existing_assets(payload: dict[str, Any]) -> bytes:
    """Rebuild MP4 from existing generated audio and stored slide JPEGs, without regenerating prompts/images."""
    notebook_id = str(payload.get("notebook_id") or payload.get("notebookId") or "").strip()
    if not notebook_id or notebook_id == "unknown":
        raise ValueError("notebook_id is required")
    slides = payload.get("slides") if isinstance(payload.get("slides"), list) else []
    ready_slides = [s for s in slides if isinstance(s, dict) and str(s.get("status") or "ready") == "ready"]
    if not ready_slides:
        raise ValueError("No ready slides available to remix")
    ready_slides.sort(key=lambda s: int(s.get("index", 0)))
    aspect = str(payload.get("aspect") or "landscape")
    if aspect not in {"landscape", "portrait"}:
        aspect = "landscape"
    interval = clamp_int(payload.get("interval_seconds") or payload.get("intervalSeconds"), 30, 5, 120)

    with tempfile.TemporaryDirectory(prefix="insightslm-remix-") as td:
        work = Path(td)
        audio = work / "audio_input"
        audio_path = str(payload.get("audio_path") or payload.get("audioPath") or "").strip().lstrip("/")
        if audio_path:
            download_storage_object("audio", audio_path, audio)
        else:
            download_storage_object("audio", f"{notebook_id}/speech", audio)
        audio = normalize_audio_for_video(audio)

        media: list[dict[str, Path | None]] = []
        total = len(ready_slides)
        for pos, slide in enumerate(ready_slides, start=1):
            index = int(slide.get("index", pos - 1))
            img_path = work / f"slide_{index:04d}.jpg"
            update_progress(notebook_id, f"Téléchargement image {pos}/{total}")
            download_selected_slide_image(notebook_id, slide, index, img_path)
            # Normalize any odd storage object into expected JPEG dimensions.
            pil_img = Image.open(img_path).convert("RGB")
            target_w, target_h = ((1920, 1080) if aspect == "landscape" else (1080, 1920))
            pil_img = pil_img.resize((target_w, target_h), Image.LANCZOS)
            pil_img.save(img_path, "JPEG", quality=92)
            clip_path: Path | None = None
            motion_path = str(slide.get("motion_video_path") or "").strip().lstrip("/")
            if str(slide.get("motion_status") or "") == "ready" and motion_path:
                try:
                    clip_path = work / f"slide_{index:04d}_motion.mp4"
                    update_progress(notebook_id, f"Téléchargement animation {pos}/{total}")
                    download_storage_object("videos", motion_path, clip_path)
                except Exception as e:
                    logging.warning("Motion clip download failed for slide %s; using still image: %s", index, e)
                    clip_path = None
            media.append({"image": img_path, "clip": clip_path})

        update_progress(notebook_id, "Remix audio + images/animations...")
        return assemble_video_from_slide_media(audio, media, aspect, interval, work / "video.mp4")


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
        elif self.path == "/v1/video/regenerate-slide":
            self._handle_regenerate_slide()
        elif self.path == "/v1/video/animate-slide":
            self._handle_animate_slide()
        elif self.path == "/v1/video/remix":
            self._handle_video_remix()
        elif self.path == "/v1/video/reset":
            self._handle_video_reset()
        elif self.path == "/v1/video/cancel":
            self._handle_video_cancel()
        elif self.path == "/v1/audio/cancel":
            self._handle_audio_cancel()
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
        interval = payload.get("interval_seconds", 30)

        def _bg():
            clear_video_cancel(str(notebook_id))
            try:
                logging.info("Background video generation started for %s", notebook_id)
                blob = build_video(payload)
                raise_if_video_cancelled(str(notebook_id))
                logging.info("Video generated for %s: %d bytes", notebook_id, len(blob))
                update_progress(notebook_id, "Téléversement de la vidéo...")
                upload_video_to_supabase(notebook_id, blob, style, aspect, interval, str(payload.get("audio_history_id") or payload.get("source_audio_history_id") or ""))
                clear_video_cancel(str(notebook_id))
            except InterruptedError:
                logging.info("Background video generation cancelled for %s", notebook_id)
                mark_video_cancelled(str(notebook_id))
            except Exception:
                logging.exception("Background video generation failed for %s", notebook_id)
                update_progress(notebook_id, "")
                mark_video_failed(notebook_id)
                clear_video_cancel(str(notebook_id))

        t = threading.Thread(target=_bg, daemon=True)
        t.start()

        send_bytes(self, 202,
                   json.dumps({"status": "generating", "notebook_id": notebook_id}).encode(),
                   "application/json")

    def _handle_video_remix(self) -> None:
        """Fire-and-forget: rebuild MP4 from existing stored audio + slide images only."""
        try:
            length = int(self.headers.get("content-length", "0"))
            payload = json.loads(self.rfile.read(length).decode("utf-8")) if length else {}
            notebook_id = str(payload.get("notebook_id") or payload.get("notebookId") or "").strip()
            if not notebook_id or notebook_id == "unknown":
                post_error(self, 400, "notebook_id is required")
                return
            style = str(payload.get("style") or "illustration")
            aspect = str(payload.get("aspect") or "landscape")
            interval = clamp_int(payload.get("interval_seconds") or payload.get("intervalSeconds"), 30, 5, 120)
            mark_video_generating(notebook_id, "Remix audio + images...")

            def _bg_remix():
                clear_video_cancel(notebook_id)
                try:
                    logging.info("Background video remix started for %s", notebook_id)
                    blob = remix_video_from_existing_assets({**payload, "notebook_id": notebook_id, "aspect": aspect, "interval_seconds": interval})
                    raise_if_video_cancelled(notebook_id)
                    logging.info("Video remixed for %s: %d bytes", notebook_id, len(blob))
                    update_progress(notebook_id, "Téléversement de la vidéo remixée...")
                    upload_video_to_supabase(notebook_id, blob, style, aspect, interval, str(payload.get("audio_history_id") or payload.get("source_audio_history_id") or ""))
                    clear_video_cancel(notebook_id)
                except InterruptedError:
                    logging.info("Background video remix cancelled for %s", notebook_id)
                    mark_video_cancelled(notebook_id)
                except Exception:
                    logging.exception("Background video remix failed for %s", notebook_id)
                    update_progress(notebook_id, "")
                    mark_video_failed(notebook_id)
                finally:
                    clear_video_cancel(notebook_id)

            threading.Thread(target=_bg_remix, daemon=True).start()
            send_bytes(self, 202, json.dumps({"ok": True, "status": "generating", "notebook_id": notebook_id}).encode(), "application/json")
        except Exception as e:
            logging.exception("video remix failed")
            post_error(self, 500, str(e))

    def _handle_audio_cancel(self) -> None:
        """Cancel/reset in-flight audio generation from the Studio page."""
        try:
            length = int(self.headers.get("content-length", "0"))
            payload = json.loads(self.rfile.read(length).decode("utf-8")) if length else {}
            notebook_id = str(payload.get("notebook_id") or payload.get("notebookId") or "").strip()
            if not notebook_id or notebook_id == "unknown":
                post_error(self, 400, "notebook_id is required")
                return
            services = restart_audio_services_for_cancel()
            mark_audio_cancelled(notebook_id)
            send_bytes(
                self,
                200,
                json.dumps({"ok": True, "notebook_id": notebook_id, "status": "cancelled", "services": services}).encode(),
                "application/json",
            )
        except Exception as e:
            logging.exception("audio cancel failed")
            post_error(self, 500, str(e))

    def _handle_video_cancel(self) -> None:
        """Cancel an in-flight generation and prevent the background thread from finalizing."""
        try:
            length = int(self.headers.get("content-length", "0"))
            payload = json.loads(self.rfile.read(length).decode("utf-8")) if length else {}
            notebook_id = str(payload.get("notebook_id") or payload.get("notebookId") or "").strip()
            if not notebook_id or notebook_id == "unknown":
                post_error(self, 400, "notebook_id is required")
                return
            request_video_cancel(notebook_id)
            comfy = interrupt_comfyui()
            mark_video_cancelled(notebook_id)
            send_bytes(
                self,
                200,
                json.dumps({"ok": True, "notebook_id": notebook_id, "status": "cancelled", "comfy": comfy}).encode(),
                "application/json",
            )
        except Exception as e:
            logging.exception("video cancel failed")
            post_error(self, 500, str(e))

    def _handle_video_reset(self) -> None:
        """Reset a stuck video generation and interrupt ComfyUI best-effort."""
        try:
            length = int(self.headers.get("content-length", "0"))
            payload = json.loads(self.rfile.read(length).decode("utf-8")) if length else {}
            notebook_id = str(payload.get("notebook_id") or payload.get("notebookId") or "").strip()
            if not notebook_id or notebook_id == "unknown":
                post_error(self, 400, "notebook_id is required")
                return
            slides = payload.get("slides") if isinstance(payload.get("slides"), list) else None
            destructive = bool(payload.get("destructive") or payload.get("clear_assets") or payload.get("clearAssets"))
            comfy = interrupt_comfyui()
            if destructive:
                reset_video_assets(notebook_id, slides)
                status = "cleared"
            else:
                reset_video_generation(notebook_id, slides)
                status = "failed"
            send_bytes(
                self,
                200,
                json.dumps({"ok": True, "notebook_id": notebook_id, "status": status, "comfy": comfy}).encode(),
                "application/json",
            )
        except Exception as e:
            logging.exception("video reset failed")
            post_error(self, 500, str(e))

    def _handle_regenerate_slide(self) -> None:
        """Regenerate one slide immediately in a background thread and update the preview URL."""
        try:
            length = int(self.headers.get("content-length", "0"))
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
            notebook_id = str(payload.get("notebook_id") or "unknown")
            index = int(payload.get("index", 0))
            description = str(payload.get("description") or "").strip()
            style = str(payload.get("style") or "illustration")
            aspect = str(payload.get("aspect") or "landscape")
            image_steps = clamp_int(payload.get("image_steps") or payload.get("imageSteps"), 32, 12, 48)
            image_provider = str(payload.get("image_provider") or payload.get("imageProvider") or "local").strip().lower()
            if image_provider not in {"auto", "lens", "local", "fal"}:
                image_provider = "local"
            image_model = normalize_fal_model(payload.get("image_model") or payload.get("imageModel"))
            raw_slides = payload.get("slides")
            slides: list[dict[str, Any]] = [_coerce_slide_variants(slide) for slide in raw_slides] if isinstance(raw_slides, list) else []
            if not description:
                post_error(self, 400, "description is required")
                return
            visual_description = strip_known_style_hints(description)
            image_prompt = build_style_prompt(visual_description, style, aspect)
            stored_description = styled_slide_description(visual_description, style, aspect)
            while len(slides) <= index:
                slides.append(_coerce_slide_variants({"index": len(slides), "image_url": "", "description": "", "text": "", "provider": "", "image_variants": [], "motion_variants": []}))
            base_slide = _coerce_slide_variants(slides[index])
            slides[index] = {**base_slide, "index": index, "description": stored_description, "status": "regenerating", "error_message": "", "style": style, "aspect": aspect, "image_provider": image_provider, "image_model": image_model, "image_steps": image_steps}
            update_video_slides(notebook_id, slides)

            def _bg_regen():
                provider = "Pillow"
                fal_error = ""
                try:
                    with tempfile.TemporaryDirectory(prefix="insightslm-slide-") as td:
                        work = Path(td)
                        img_path = work / f"slide_{index:04d}.jpg"
                        img_bytes = None
                        provider_attempts = (["local", "fal"] if image_provider == "auto" else [image_provider])
                        for attempt in provider_attempts:
                            if attempt == "lens":
                                img_bytes = generate_image_lens(image_prompt, aspect, style, index, steps=image_steps)
                                provider = "ComfyUI Lens" if img_bytes else provider
                            elif attempt == "local":
                                img_bytes = generate_image_comfy(image_prompt, aspect, style, index, steps=image_steps)
                                provider = "ComfyUI Flux.2 Klein" if img_bytes else provider
                            elif attempt == "fal":
                                img_bytes, fal_label = generate_image_fal(image_prompt, aspect, style, index, model=image_model, steps=image_steps)
                                if img_bytes:
                                    provider = fal_label
                                else:
                                    fal_error = fal_label
                            if img_bytes:
                                break
                        if img_bytes:
                            pil_img = Image.open(io.BytesIO(img_bytes)).convert("RGB")
                            target_w, target_h = ((1920, 1080) if aspect == "landscape" else (1080, 1920))
                            pil_img = pil_img.resize((target_w, target_h), Image.LANCZOS)
                            pil_img.save(img_path, "JPEG", quality=92)
                        else:
                            if image_provider == "fal":
                                detail = fal_error or "FAL image generation failed"
                                raise RuntimeError(f"FAL image generation failed for slide {index + 1}: {detail}; no fallback image created")
                            draw_panel(img_path, visual_description, style, aspect, index, max(len(slides), index + 1))
                        new_variant_id = uuid.uuid4().hex
                        image_url, image_storage_path = upload_preview_variant_to_supabase(notebook_id, img_path, index + 1, max(len(slides), index + 1), new_variant_id)
                    new_image_variant = {
                        "id": new_variant_id,
                        "created_at": _now_iso(),
                        "selected": True,
                        "status": "ready",
                        "image_url": image_url,
                        "image_storage_path": image_storage_path,
                        "provider": provider,
                        "description": stored_description,
                        "image_prompt": image_prompt,
                        "style": style,
                        "aspect": aspect,
                        "image_provider": image_provider,
                        "image_model": image_model,
                        "image_steps": image_steps,
                    }
                    updated_images = [*base_slide.get("image_variants", []), new_image_variant]
                    slides[index] = {
                        **base_slide,
                        "index": index,
                        "description": stored_description,
                        "image_prompt": image_prompt,
                        "provider": provider,
                        "style": style,
                        "aspect": aspect,
                        "image_provider": image_provider,
                        "image_model": image_model,
                        "image_steps": image_steps,
                        "image_variants": updated_images,
                        "selected_image_variant_id": new_image_variant["id"],
                        "status": "ready",
                        "error_message": "",
                    }
                    update_video_slides(notebook_id, slides)
                except Exception as e:
                    logging.exception("immediate slide regeneration failed")
                    slides[index] = {**base_slide, "status": "regeneration_failed", "error_message": str(e)}
                    update_video_slides(notebook_id, slides)

            threading.Thread(target=_bg_regen, daemon=True).start()
            send_bytes(self, 202, json.dumps({"ok": True, "status": "regenerating", "index": index, "image_model": image_model}).encode(), "application/json")
        except Exception as e:
            logging.exception("slide regeneration failed")
            post_error(self, 500, str(e))

    def _handle_animate_slide(self) -> None:
        """Generate one optional image-to-video clip for a slide preview."""
        try:
            length = int(self.headers.get("content-length", "0"))
            payload = json.loads(self.rfile.read(length).decode("utf-8")) if length else {}
            notebook_id = str(payload.get("notebook_id") or "unknown")
            index = int(payload.get("index", 0))
            description = str(payload.get("description") or "").strip()
            aspect = str(payload.get("aspect") or "landscape")
            raw_slides = payload.get("slides")
            slides: list[dict[str, Any]] = [_coerce_slide_variants(slide) for slide in raw_slides] if isinstance(raw_slides, list) else []
            if not notebook_id or notebook_id == "unknown":
                post_error(self, 400, "notebook_id is required")
                return
            while len(slides) <= index:
                slides.append(_coerce_slide_variants({"index": len(slides), "image_url": "", "description": "", "text": "", "provider": "", "image_variants": [], "motion_variants": []}))
            base_slide = _coerce_slide_variants(slides[index])
            slides[index] = {**base_slide, "index": index, "motion_status": "generating"}
            update_video_slides(notebook_id, slides)

            def _bg_animate():
                try:
                    with tempfile.TemporaryDirectory(prefix="insightslm-motion-") as td:
                        work = Path(td)
                        img_path = work / f"slide_{index:04d}.jpg"
                        clip_path = work / f"slide_{index:04d}_motion.mp4"
                        download_selected_slide_image(notebook_id, base_slide, index, img_path)
                        clip_bytes, provider = generate_image_to_video_fal(img_path, description or str(base_slide.get("description") or ""), aspect, index)
                        if not clip_bytes:
                            slides[index] = {**base_slide, "motion_status": "failed", "motion_provider": provider}
                            update_video_slides(notebook_id, slides)
                            return
                        clip_path.write_bytes(clip_bytes)
                        motion_url, motion_storage_path = upload_motion_clip_to_supabase(notebook_id, clip_path, index)
                    new_motion_variant = {
                        "id": uuid.uuid4().hex,
                        "created_at": _now_iso(),
                        "selected": True,
                        "status": "ready" if motion_url else "upload_failed",
                        "motion_video_url": motion_url,
                        "motion_video_path": motion_storage_path,
                        "motion_provider": provider,
                    }
                    updated_motions = [*base_slide.get("motion_variants", []), new_motion_variant]
                    slides[index] = {
                        **base_slide,
                        "index": index,
                        "motion_status": new_motion_variant["status"],
                        "motion_provider": provider,
                        "motion_video_url": motion_url,
                        "motion_video_path": motion_storage_path,
                        "motion_variants": updated_motions,
                        "selected_motion_variant_id": new_motion_variant["id"],
                    }
                    update_video_slides(notebook_id, slides)
                except Exception:
                    logging.exception("slide animation failed")
                    slides[index] = {**base_slide, "motion_status": "failed"}
                    update_video_slides(notebook_id, slides)

            threading.Thread(target=_bg_animate, daemon=True).start()
            send_bytes(self, 202, json.dumps({"ok": True, "status": "generating", "index": index}).encode(), "application/json")
        except Exception as e:
            logging.exception("slide animation failed")
            post_error(self, 500, str(e))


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
