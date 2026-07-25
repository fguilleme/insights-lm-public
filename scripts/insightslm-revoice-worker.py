#!/usr/bin/env python3
"""Local async Revoice worker for InsightsLM.

Supabase Edge Functions have a short wall-clock limit. Revoice TTS can take
>100s, so the Edge Function should only authenticate/build payload and enqueue
work here. This worker performs TTS, uploads the WAV to Supabase Storage, signs
it, and updates notebooks so the DB trigger appends history.
"""

from __future__ import annotations

import os
import threading
import time
import uuid
from datetime import datetime, timezone, timedelta
from typing import Any

import requests
from fastapi import FastAPI, Header, HTTPException
from pydantic import BaseModel


app = FastAPI(title="InsightsLM Revoice Worker")
_lock = threading.Lock()
_active: dict[str, Any] = {}


class RevoiceJob(BaseModel):
    notebook_id: str
    pending: dict[str, Any]
    payload: dict[str, Any]


def env(name: str, default: str = "") -> str:
    return (os.environ.get(name) or default).strip()


def service_key() -> str:
    key = env("SERVICE_ROLE_KEY") or env("SUPABASE_SERVICE_ROLE_KEY") or env("SUPABASE_SECRET_KEY")
    if not key:
        raise RuntimeError("Missing SERVICE_ROLE_KEY/SUPABASE_SERVICE_ROLE_KEY/SUPABASE_SECRET_KEY")
    return key


def supabase_url() -> str:
    return (env("SUPABASE_URL") or env("API_EXTERNAL_URL") or "http://127.0.0.1:8000").rstrip("/")


def public_supabase_url() -> str:
    return (env("SUPABASE_PUBLIC_URL") or env("PUBLIC_SUPABASE_URL") or "http://192.168.1.36:8000").rstrip("/")


def auth_headers(content_type: str = "application/json") -> dict[str, str]:
    key = service_key()
    headers = {"Authorization": f"Bearer {key}", "apikey": key}
    if content_type:
        headers["Content-Type"] = content_type
    return headers


def unload_ollama_models(reason: str) -> None:
    """Free RAM/VRAM before Fish Speech jobs.

    Fish S2-Pro on this iGPU uses shared system memory and can OOM if a large
    Ollama model (Gemma/Qwen 16k context) remains resident. Unload models via
    Ollama's own API; failure is non-fatal because TTS may still work.
    """
    try:
        ps = requests.get("http://127.0.0.1:11434/api/ps", timeout=5).json().get("models", [])
    except Exception as exc:
        print(f"ollama unload skipped ({reason}): ps failed {exc}", flush=True)
        return
    for model in ps:
        name = model.get("model") or model.get("name")
        if not name:
            continue
        try:
            r = requests.post(
                "http://127.0.0.1:11434/api/generate",
                json={"model": name, "prompt": "", "keep_alive": 0},
                timeout=30,
            )
            print(f"ollama unload {reason}: {name} HTTP {r.status_code}", flush=True)
        except Exception as exc:
            print(f"ollama unload {reason}: {name} failed {exc}", flush=True)


def is_fish_payload(payload: dict[str, Any]) -> bool:
    marker = " ".join(str(payload.get(k) or "") for k in ["tts_engine", "model", "voice"])
    return "fish" in marker.lower()


def public_signed_url(signed_url: str) -> str:
    target = public_supabase_url()
    base = supabase_url()
    if signed_url.startswith("/object/"):
        signed_url = f"{target}/storage/v1{signed_url}"
    elif signed_url.startswith("/"):
        signed_url = f"{target}{signed_url}"
    return (
        signed_url
        .replace("http://kong:8000", target)
        .replace("http://localhost:8000", target)
        .replace("http://127.0.0.1:8000", target)
        .replace(base, target)
    )


def mark_failed(notebook_id: str, message: str) -> None:
    url = f"{supabase_url()}/rest/v1/notebooks?id=eq.{notebook_id}"
    body = {"audio_overview_generation_status": "failed", "audio_overview_pending": None}
    try:
        r = requests.patch(url, headers={**auth_headers(), "Prefer": "return=minimal"}, json=body, timeout=60)
        if not r.ok:
            print(f"failed to mark notebook failed: HTTP {r.status_code} {r.text[:300]}", flush=True)
    finally:
        print(f"revoice failed notebook={notebook_id}: {message}", flush=True)


def run_job(job_id: str, job: RevoiceJob) -> None:
    started = time.time()
    notebook_id = job.notebook_id
    try:
        tts_url = env("TTS_PROXY_URL", "http://127.0.0.1:15004/v1/audio/speech")
        fish_job = is_fish_payload(job.payload)
        if fish_job:
            unload_ollama_models("before fish revoice")
        print(
            f"revoice job {job_id} start notebook={notebook_id} voice={job.payload.get('voice')} "
            f"engine={job.payload.get('tts_engine')} chars={len(str(job.payload.get('input') or ''))}",
            flush=True,
        )
        tts_timeout = int(env("FISH_REVOICE_TTS_TIMEOUT", "10800")) if fish_job else int(env("REVOICE_TTS_TIMEOUT", "1800"))
        tts = requests.post(tts_url, json=job.payload, timeout=tts_timeout)
        if not tts.ok:
            raise RuntimeError(f"TTS failed HTTP {tts.status_code}: {tts.text[:1000]}")
        if not tts.content.startswith(b"RIFF"):
            raise RuntimeError(f"TTS returned non-WAV bytes ctype={tts.headers.get('content-type')} len={len(tts.content)}")

        audio_path = f"{notebook_id}/revoice-{int(time.time() * 1000)}-{uuid.uuid4()}.wav"
        upload_url = f"{supabase_url()}/storage/v1/object/audio/{audio_path}"
        up = requests.post(
            upload_url,
            headers={**auth_headers("audio/wav"), "x-upsert": "false"},
            data=tts.content,
            timeout=300,
        )
        if not up.ok:
            raise RuntimeError(f"Upload failed HTTP {up.status_code}: {up.text[:500]}")

        sign_url = f"{supabase_url()}/storage/v1/object/sign/audio/{audio_path}"
        sign = requests.post(sign_url, headers=auth_headers(), json={"expiresIn": 86400}, timeout=60)
        if not sign.ok:
            raise RuntimeError(f"Signed URL failed HTTP {sign.status_code}: {sign.text[:500]}")
        signed = sign.json().get("signedURL") or sign.json().get("signedUrl") or ""
        if not signed:
            raise RuntimeError(f"Signed URL missing in response: {sign.text[:300]}")
        audio_url = public_signed_url(str(signed))
        expires_at = (datetime.now(timezone.utc) + timedelta(seconds=86400)).isoformat()

        pending = dict(job.pending)
        pending["audio_path"] = audio_path
        patch_body = {
            "audio_overview_pending": pending,
            "audio_overview_url": audio_url,
            "audio_url_expires_at": expires_at,
            "audio_overview_generation_status": "completed",
        }
        update_url = f"{supabase_url()}/rest/v1/notebooks?id=eq.{notebook_id}"
        upd = requests.patch(update_url, headers={**auth_headers(), "Prefer": "return=minimal"}, json=patch_body, timeout=60)
        if not upd.ok:
            raise RuntimeError(f"Notebook update failed HTTP {upd.status_code}: {upd.text[:500]}")

        print(
            f"revoice job {job_id} completed notebook={notebook_id} bytes={len(tts.content)} "
            f"elapsed={time.time() - started:.1f}s path={audio_path}",
            flush=True,
        )
    except Exception as exc:
        mark_failed(notebook_id, str(exc))
    finally:
        with _lock:
            _active.pop(job_id, None)


@app.get("/health")
def health() -> dict[str, Any]:
    with _lock:
        active = dict(_active)
    return {"ok": True, "active": active, "tts_url": env("TTS_PROXY_URL", "http://127.0.0.1:15004/v1/audio/speech")}


@app.post("/revoice")
def enqueue(job: RevoiceJob, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    expected = env("REVOICE_WORKER_AUTH") or env("NOTEBOOK_GENERATION_AUTH")
    if expected and authorization != expected:
        raise HTTPException(status_code=401, detail="invalid worker authorization")

    with _lock:
        if _active:
            raise HTTPException(status_code=409, detail=f"revoice worker busy: {list(_active)}")
        job_id = str(uuid.uuid4())
        _active[job_id] = {"notebook_id": job.notebook_id, "started_at": datetime.now(timezone.utc).isoformat()}

    thread = threading.Thread(target=run_job, args=(job_id, job), daemon=True)
    thread.start()
    return {"accepted": True, "job_id": job_id, "status": "generating"}


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host=env("HOST", "0.0.0.0"), port=int(env("PORT", "15012")))
