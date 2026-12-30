import asyncio
import hashlib
import hmac
import io
import os
import re
import secrets
import shutil
import time
import unicodedata
import uuid
import zipfile
from collections import defaultdict
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from fastapi import FastAPI, File, HTTPException, Request, Response, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from PIL import Image
from pydantic import BaseModel

from gmic_runner import (
    GmicExecutionError,
    InvalidFilterParamError,
    ServerBusyError,
    compute_preview_geometry,
    crop_resize_full_preview_outputs,
    get_full_images_meta,
    prepare_preview_images,
    run_gmic_job,
    validate_param_values,
)
from json_parser import parse_gmic_studio_json

BASE_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = BASE_DIR / "data"
JSON_PATH = DATA_DIR / "gmic_studio.json"
THUMB_DIR = DATA_DIR / "thumbnails"
LOGO_PATH = DATA_DIR / "gmic_studio_small.png"
GMIC_STUDIO_LOGO_PATH = DATA_DIR / "logo_gmic_studio.png"
INSTITUTIONS_LOGO_PATH = DATA_DIR / "logo_institutions_small.png"
INSTITUTION_LOGOS = {
    "greyc": DATA_DIR / "logo_greyc.png",
    "cnrs": DATA_DIR / "logo_cnrs.png",
    "ensicaen": DATA_DIR / "logo_ensicaen.png",
    "unicaen": DATA_DIR / "logo_unicaen.png",
}
WORK_DIR = BASE_DIR / "workspace"
FRONTEND_DIST = BASE_DIR / "frontend" / "dist"
WORK_DIR.mkdir(parents=True, exist_ok=True)

ALLOWED_PREVIEW_DIMS = {320, 480, 640}
DEFAULT_IMAGE_RE = re.compile(r"^default_image_\d+\.png$")
MAX_UPLOAD_BYTES = int(os.environ.get("GMIC_MAX_UPLOAD_BYTES", 10 * 1024 * 1024))  # 10 MB
MAX_IMAGE_DIM = int(os.environ.get("GMIC_MAX_IMAGE_DIM", 2048))
MAX_FILES_PER_UPLOAD = int(os.environ.get("GMIC_MAX_FILES_PER_UPLOAD", 4))
MAX_LAYERS_PER_SESSION = int(os.environ.get("GMIC_MAX_LAYERS_PER_SESSION", 4))
UPLOAD_CHUNK_SIZE = 256 * 1024

Image.MAX_IMAGE_PIXELS = max(MAX_IMAGE_DIM * MAX_IMAGE_DIM * 4, 16_777_216)

WORKSPACE_TTL_SEC = int(os.environ.get("GMIC_WORKSPACE_TTL_SEC", 3600))
CLEANUP_INTERVAL_SEC = 300
MAX_TOTAL_SESSIONS = max(10, int(os.environ.get("GMIC_MAX_TOTAL_SESSIONS", 1000)))
RATE_LIMIT_ENABLED = os.environ.get("GMIC_RATE_LIMIT", "1") != "0"
RATE_LIMIT_SESSION = int(os.environ.get("GMIC_RL_SESSION_PER_MIN", 20))
RATE_LIMIT_UPLOAD = int(os.environ.get("GMIC_RL_UPLOAD_PER_MIN", 30))
RATE_LIMIT_PREVIEW = int(os.environ.get("GMIC_RL_PREVIEW_PER_MIN", 120))
RATE_LIMIT_APPLY = int(os.environ.get("GMIC_RL_APPLY_PER_MIN", 20))
_RATE_BUCKETS: dict[str, list[float]] = defaultdict(list)

LAST_PREVIEW_JOB_DIR: dict[str, Path] = {}
LAST_APPLY_JOB_DIR: dict[str, Path] = {}

def _check_rate_limit(bucket: str, ip: str, limit: int, window_sec: int = 60) -> None:
    if not RATE_LIMIT_ENABLED or limit <= 0:
        return
    now = time.monotonic()
    cutoff = now - window_sec
    if len(_RATE_BUCKETS) > 4000:
        stale = [k for k, ts in _RATE_BUCKETS.items() if not ts or ts[-1] <= cutoff]
        for k in stale:
            _RATE_BUCKETS.pop(k, None)
    key = f"{bucket}:{ip or 'unknown'}"
    timestamps = [t for t in _RATE_BUCKETS[key] if t > cutoff]
    if len(timestamps) >= limit:
        _RATE_BUCKETS[key] = timestamps
        raise HTTPException(status_code=429, detail="Too many requests, please slow down.")
    timestamps.append(now)
    _RATE_BUCKETS[key] = timestamps

def _prune_old_workspace_entries() -> list[str]:
    now = time.time()
    removed_sessions: list[str] = []
    if not WORK_DIR.is_dir():
        return removed_sessions
    for sess_dir in WORK_DIR.iterdir():
        if not sess_dir.is_dir():
            continue
        jobs_dir = sess_dir / "jobs"
        if jobs_dir.is_dir():
            for jdir in jobs_dir.iterdir():
                try:
                    if jdir.is_dir() and (now - jdir.stat().st_mtime) > WORKSPACE_TTL_SEC:
                        shutil.rmtree(jdir, ignore_errors=True)
                except OSError:
                    pass
        try:
            latest_mtime = sess_dir.stat().st_mtime
            for sub in (sess_dir / "layers", jobs_dir):
                if sub.is_dir():
                    latest_mtime = max(latest_mtime, sub.stat().st_mtime)
                    for item in sub.iterdir():
                        latest_mtime = max(latest_mtime, item.stat().st_mtime)
            if (now - latest_mtime) > WORKSPACE_TTL_SEC:
                shutil.rmtree(sess_dir, ignore_errors=True)
                removed_sessions.append(sess_dir.name)
        except OSError:
            pass
    return removed_sessions

def _forget_sessions(session_ids: list[str]) -> None:
    for sid in session_ids:
        LAST_PREVIEW_JOB_DIR.pop(sid, None)
        LAST_APPLY_JOB_DIR.pop(sid, None)
        ACTIVE_PREVIEW_PROCS.pop(sid, None)
        ACTIVE_APPLY_PROCS.pop(sid, None)

async def _workspace_cleanup_loop() -> None:
    while True:
        await asyncio.sleep(CLEANUP_INTERVAL_SEC)
        try:
            removed = await asyncio.to_thread(_prune_old_workspace_entries)
            if removed:
                _forget_sessions(removed)
        except Exception:
            pass

@asynccontextmanager
async def lifespan(_app: FastAPI):
    task = asyncio.create_task(_workspace_cleanup_loop())
    try:
        yield
    finally:
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass

cors_origins_env = os.environ.get("GMIC_CORS_ORIGINS", "*").strip()
CORS_ORIGINS = (
    [o.strip() for o in cors_origins_env.split(",") if o.strip()]
    if cors_origins_env != "*"
    else ["*"]
)

app = FastAPI(title="G'MIC Studio API", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=CORS_ORIGINS,
    allow_methods=["*"],
    allow_headers=["*"],
)

if THUMB_DIR.exists():
    app.mount("/thumbnails", StaticFiles(directory=str(THUMB_DIR)), name="thumbnails")

if JSON_PATH.is_file():
    CATALOG = parse_gmic_studio_json(JSON_PATH, THUMB_DIR)
else:
    print(f"[WARN] {JSON_PATH} not found!")
    CATALOG = []

FILTERS_BY_ID = {
    f["id"]: f
    for cat in CATALOG
    for f in cat["filters"]
}

ACTIVE_PREVIEW_PROCS: dict[str, Any] = {}
ACTIVE_APPLY_PROCS: dict[str, Any] = {}

class ProcessRequest(BaseModel):
    session_id: str
    filter_id: str
    layer_ids: list[str]
    params: dict[int, Any]
    triggered_button: int | None = None
    crop_center: tuple[float, float] = (0.5, 0.5)
    preview_max_dim: int = 480
    preview_area_size: tuple[int, int] | None = None
    preview_zoom_mode: str = "default"
    preview_scale: float | None = None
    randomized: bool = False
    debug: bool = False
    apply_as_new_layer: bool = False
    apply_mode: str = "replace"
    source_name: str | None = None

class LayerDownloadEntry(BaseModel):
    id: str
    name: str = "layer.png"

class DownloadLayersZipRequest(BaseModel):
    session_id: str
    layers: list[LayerDownloadEntry]

def parse_uuid(value: str, label: str = "ID") -> str:
    try:
        return str(uuid.UUID(value))
    except (ValueError, AttributeError, TypeError):
        raise HTTPException(status_code=400, detail=f"Invalid {label}")

SESSION_COOKIE_NAME = "gmic_client_id"
BIND_SESSION_IP = os.environ.get("GMIC_BIND_SESSION_IP", "0") == "1"
NO_STORE_HEADERS = {
    "Cache-Control": "no-store, private",
    "X-Robots-Tag": "noindex, nofollow",
}

def _load_or_create_secret() -> bytes:
    env_secret = os.environ.get("GMIC_SESSION_SECRET", "").strip()
    if env_secret:
        return env_secret.encode("utf-8")
    secret_file = WORK_DIR / ".secret"
    if secret_file.is_file():
        raw = secret_file.read_text(encoding="utf-8").strip()
        if raw:
            return bytes.fromhex(raw)
    key = secrets.token_bytes(32)
    try:
        fd = os.open(secret_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(key.hex())
        return key
    except FileExistsError:
        raw = secret_file.read_text(encoding="utf-8").strip()
        return bytes.fromhex(raw) if raw else key

SERVER_SECRET = _load_or_create_secret()

def _sign_client_id(client_id: str) -> str:
    sig = hmac.new(SERVER_SECRET, client_id.encode("utf-8"), hashlib.sha256).hexdigest()
    return f"{client_id}.{sig}"

def _verify_client_cookie(cookie_val: str | None) -> str | None:
    if not cookie_val or "." not in cookie_val:
        return None
    client_id, sig = cookie_val.rsplit(".", 1)
    if not client_id:
        return None
    expected = hmac.new(SERVER_SECRET, client_id.encode("utf-8"), hashlib.sha256).hexdigest()
    if hmac.compare_digest(sig, expected):
        return client_id
    return None

def _get_client_ip(request: Request) -> str:
    peer = request.client.host if request.client else ""
    if peer in ("127.0.0.1", "::1"):
        xff = request.headers.get("x-forwarded-for", "").split(",")[0].strip()
        if xff:
            return xff
        xri = request.headers.get("x-real-ip", "").strip()
        if xri:
            return xri
    return peer

def require_session_dir(session_id: str, request: Request) -> Path:
    if request.headers.get("sec-fetch-site", "").lower() == "cross-site":
        raise HTTPException(status_code=403, detail="Cross-site access forbidden")
    client_id = _verify_client_cookie(request.cookies.get(SESSION_COOKIE_NAME))
    if not client_id:
        raise HTTPException(status_code=403, detail="Session access denied")
    safe_id = parse_uuid(session_id, "session_id")
    d = WORK_DIR / safe_id
    owner_file = d / ".owner"
    if not d.is_dir() or not owner_file.is_file():
        raise HTTPException(status_code=403, detail="Session not found or expired")
    expected_owner = owner_file.read_text(encoding="utf-8").strip()
    if not hmac.compare_digest(client_id, expected_owner):
        raise HTTPException(status_code=403, detail="Session access denied")
    if BIND_SESSION_IP:
        ip_file = d / ".owner_ip"
        if not ip_file.is_file():
            raise HTTPException(status_code=403, detail="Session IP mismatch")
        expected_ip = ip_file.read_text(encoding="utf-8").strip()
        if not hmac.compare_digest(_get_client_ip(request), expected_ip):
            raise HTTPException(status_code=403, detail="Session IP mismatch")
    return d

def _sanitize_filename_part(text: str) -> str:
    norm = unicodedata.normalize("NFKD", text)
    ascii_txt = "".join(ch for ch in norm if not unicodedata.combining(ch))
    cleaned = re.sub(r"[^a-zA-Z0-9._-]+", "_", ascii_txt).strip("._-")
    return cleaned[:80]

def _build_output_stem(source_name: str | None, filter_name: str) -> str:
    filt_part = _sanitize_filename_part(filter_name) or "filtered"
    if source_name:
        src_part = _sanitize_filename_part(Path(source_name).stem)
        if src_part:
            if src_part == filt_part or src_part.endswith(f"_{filt_part}"):
                return src_part[:120]
            return f"{src_part}_{filt_part}"[:120]
    return filt_part

@app.get("/api/logo")
def get_logo():
    if not LOGO_PATH.is_file():
        raise HTTPException(status_code=404, detail="Logo not found")
    return FileResponse(LOGO_PATH, media_type="image/png")

@app.get("/api/logo-gmic-studio")
def get_gmic_studio_logo():
    if not GMIC_STUDIO_LOGO_PATH.is_file():
        raise HTTPException(status_code=404, detail="G'MIC Studio logo not found")
    return FileResponse(GMIC_STUDIO_LOGO_PATH, media_type="image/png")

@app.get("/api/logo-institutions")
def get_institutions_logo():
    if not INSTITUTIONS_LOGO_PATH.is_file():
        raise HTTPException(status_code=404, detail="Institutions logo not found")
    return FileResponse(INSTITUTIONS_LOGO_PATH, media_type="image/png")

@app.get("/api/institution-logo/{name}")
def get_institution_logo(name: str):
    path = INSTITUTION_LOGOS.get(name)
    if not path or not path.is_file():
        raise HTTPException(status_code=404, detail="Institution logo not found")
    return FileResponse(path, media_type="image/png")

@app.get("/api/filters")
def get_filters():
    return {"categories": CATALOG}

@app.get("/api/default-images")
def list_default_images():
    if not DATA_DIR.is_dir():
        return {"images": []}
    images = []
    for p in sorted(DATA_DIR.glob("default_image_*.png")):
        if not DEFAULT_IMAGE_RE.match(p.name) or not p.is_file():
            continue
        try:
            with Image.open(p) as img:
                w, h = img.size
        except Exception:
            continue
        images.append({
            "id": p.name,
            "name": p.stem.replace("default_image_", "Sample "),
            "width": w,
            "height": h,
            "url": f"/api/default-images/{p.name}",
        })
    return {"images": images}

@app.get("/api/default-images/{filename}")
def get_default_image(filename: str):
    if not DEFAULT_IMAGE_RE.match(filename):
        raise HTTPException(status_code=404, detail="Sample image not found")
    path = DATA_DIR / filename
    if not path.is_file():
        raise HTTPException(status_code=404, detail="Sample image not found")
    return FileResponse(path, media_type="image/png")

@app.post("/api/use-default-image/{session_id}/{filename}")
def use_default_image(session_id: str, filename: str, request: Request):
    if not DEFAULT_IMAGE_RE.match(filename):
        raise HTTPException(status_code=404, detail="Sample image not found")
    src = DATA_DIR / filename
    if not src.is_file():
        raise HTTPException(status_code=404, detail="Sample image not found")

    sdir = require_session_dir(session_id, request)
    layers_dir = sdir / "layers"
    layers_dir.mkdir(exist_ok=True)
    existing_count = sum(1 for _ in layers_dir.glob("*.png"))
    if existing_count >= MAX_LAYERS_PER_SESSION:
        raise HTTPException(
            status_code=400,
            detail=f"Session layer limit reached (max {MAX_LAYERS_PER_SESSION} layers).",
        )

    layer_id = str(uuid.uuid4())
    dst = layers_dir / f"{layer_id}.png"
    with Image.open(src) as img:
        w, h = img.size
    shutil.copy2(src, dst)
    (layers_dir / f"{layer_id}.name").write_text(filename, encoding="utf-8")

    return {
        "layers": [{
            "id": layer_id,
            "name": filename,
            "width": w,
            "height": h,
            "url": f"/api/layer/{session_id}/{layer_id}",
        }]
    }

@app.post("/api/session")
def create_session(request: Request, response: Response):
    if request.headers.get("sec-fetch-site", "").lower() == "cross-site":
        raise HTTPException(status_code=403, detail="Cross-site access forbidden")
    _check_rate_limit("session", _get_client_ip(request), RATE_LIMIT_SESSION)
    session_count = sum(1 for p in WORK_DIR.iterdir() if p.is_dir()) if WORK_DIR.is_dir() else 0
    if session_count >= MAX_TOTAL_SESSIONS:
        _forget_sessions(_prune_old_workspace_entries())
        session_count = sum(1 for p in WORK_DIR.iterdir() if p.is_dir()) if WORK_DIR.is_dir() else 0
        if session_count >= MAX_TOTAL_SESSIONS:
            raise HTTPException(status_code=503, detail="Server busy (too many active sessions).")

    session_id = str(uuid.uuid4())
    existing_client = _verify_client_cookie(request.cookies.get(SESSION_COOKIE_NAME))
    client_id = existing_client or secrets.token_urlsafe(32)

    sdir = WORK_DIR / session_id
    sdir.mkdir(parents=True, exist_ok=True)
    (sdir / ".owner").write_text(client_id, encoding="utf-8")
    if BIND_SESSION_IP:
        (sdir / ".owner_ip").write_text(_get_client_ip(request), encoding="utf-8")

    is_https = (
        request.url.scheme == "https"
        or request.headers.get("x-forwarded-proto", "").lower() == "https"
    )
    response.set_cookie(
        key=SESSION_COOKIE_NAME,
        value=_sign_client_id(client_id),
        httponly=True,
        samesite="strict",
        secure=is_https,
        path="/api",
    )
    return {"session_id": session_id}

@app.post("/api/upload/{session_id}")
async def upload_layers(session_id: str, request: Request, files: list[UploadFile] = File(...)):
    _check_rate_limit("upload", _get_client_ip(request), RATE_LIMIT_UPLOAD)
    if not files:
        raise HTTPException(status_code=400, detail="No files provided.")
    if len(files) > MAX_FILES_PER_UPLOAD:
        raise HTTPException(
            status_code=400,
            detail=f"Too many files in one upload (max {MAX_FILES_PER_UPLOAD}).",
        )

    sdir = require_session_dir(session_id, request)
    layers_dir = sdir / "layers"
    layers_dir.mkdir(exist_ok=True)

    existing_count = sum(1 for _ in layers_dir.glob("*.png"))
    if existing_count + len(files) > MAX_LAYERS_PER_SESSION:
        raise HTTPException(
            status_code=400,
            detail=f"Session layer limit reached (max {MAX_LAYERS_PER_SESSION} layers).",
        )

    max_mb = MAX_UPLOAD_BYTES // (1024 * 1024)
    uploaded = []
    created_paths: list[Path] = []

    try:
        for f in files:
            safe_name = Path(f.filename or "layer.png").name[:128] or "layer.png"
            buf = bytearray()
            while True:
                chunk = await f.read(UPLOAD_CHUNK_SIZE)
                if not chunk:
                    break
                buf.extend(chunk)
                if len(buf) > MAX_UPLOAD_BYTES:
                    raise HTTPException(
                        status_code=413,
                        detail=f"File '{safe_name}' exceeds the maximum allowed size ({max_mb} MB).",
                    )

            if len(buf) == 0:
                raise HTTPException(status_code=400, detail=f"File '{safe_name}' is empty.")

            layer_id = str(uuid.uuid4())
            out_path = layers_dir / f"{layer_id}.png"
            try:
                with Image.open(io.BytesIO(buf)) as img:
                    w, h = img.size
                    if w <= 0 or h <= 0 or w > MAX_IMAGE_DIM or h > MAX_IMAGE_DIM:
                        raise HTTPException(
                            status_code=400,
                            detail=f"Image '{safe_name}' ({w}×{h}) exceeds the maximum allowed resolution ({MAX_IMAGE_DIM}×{MAX_IMAGE_DIM} px).",
                        )
                    if img.mode not in ("L", "LA", "RGB", "RGBA"):
                        img = img.convert("RGBA" if "A" in img.getbands() else "RGB")
                    img.save(out_path, "PNG")
                    created_paths.append(out_path)
                    name_path = layers_dir / f"{layer_id}.name"
                    name_path.write_text(safe_name, encoding="utf-8")
                    created_paths.append(name_path)
            except HTTPException:
                raise
            except Image.DecompressionBombError:
                raise HTTPException(
                    status_code=400,
                    detail=f"Image '{safe_name}' exceeds the maximum allowed resolution ({MAX_IMAGE_DIM}×{MAX_IMAGE_DIM} px).",
                )
            except Exception:
                raise HTTPException(
                    status_code=400,
                    detail=f"Invalid or unsupported image file: '{safe_name}'.",
                )

            uploaded.append({
                "id": layer_id,
                "name": safe_name,
                "width": w,
                "height": h,
                "url": f"/api/layer/{session_id}/{layer_id}",
            })
    except Exception:
        for created in created_paths:
            created.unlink(missing_ok=True)
        raise

    return {"layers": uploaded}

@app.get("/api/layer/{session_id}/{layer_id}")
def get_layer_image(session_id: str, layer_id: str, request: Request):
    sdir = require_session_dir(session_id, request)
    safe_lid = parse_uuid(layer_id, "layer_id")
    path = sdir / "layers" / f"{safe_lid}.png"
    if not path.is_file():
        raise HTTPException(status_code=404, detail="Layer not found")
    name_file = sdir / "layers" / f"{safe_lid}.name"
    raw_name = name_file.read_text(encoding="utf-8").strip() if name_file.is_file() else ""
    dl_stem = _sanitize_filename_part(Path(raw_name).stem) if raw_name else "layer"
    if not dl_stem:
        dl_stem = "layer"
    return FileResponse(
        path,
        media_type="image/png",
        headers={**NO_STORE_HEADERS, "Content-Disposition": f'inline; filename="{dl_stem}.png"'},
    )

@app.delete("/api/layer/{session_id}/{layer_id}")
def delete_layer_image(session_id: str, layer_id: str, request: Request):
    sdir = require_session_dir(session_id, request)
    safe_lid = parse_uuid(layer_id, "layer_id")
    (sdir / "layers" / f"{safe_lid}.png").unlink(missing_ok=True)
    (sdir / "layers" / f"{safe_lid}.name").unlink(missing_ok=True)
    return {"deleted": safe_lid}

@app.post("/api/preview")
async def run_preview(req: ProcessRequest, request: Request):
    _check_rate_limit("preview", _get_client_ip(request), RATE_LIMIT_PREVIEW)
    filt = FILTERS_BY_ID.get(req.filter_id)
    if not filt:
        raise HTTPException(status_code=404, detail="Unknown filter")
    if not filt["hasPreview"]:
        return {"outputs": [], "status_updates": None}

    max_dim = req.preview_max_dim if req.preview_max_dim in ALLOWED_PREVIEW_DIMS else 480
    sdir = require_session_dir(req.session_id, request)

    old_proc = ACTIVE_PREVIEW_PROCS.get(req.session_id)
    if old_proc and old_proc.returncode is None:
        try:
            old_proc.kill()
        except ProcessLookupError:
            pass

    input_paths = [
        sdir / "layers" / f"{parse_uuid(lid, 'layer_id')}.png"
        for lid in req.layer_ids
    ]
    input_paths = [p for p in input_paths if p.is_file()]
    if not input_paths:
        return {"outputs": [], "status_updates": None}
    if len(input_paths) > MAX_LAYERS_PER_SESSION:
        raise HTTPException(
            status_code=400,
            detail=f"Too many input layers (max {MAX_LAYERS_PER_SESSION}).",
        )

    job_id = str(uuid.uuid4())
    job_dir = sdir / "jobs" / job_id
    preview_accuracy = int(filt.get("previewAccuracy", 0))

    if preview_accuracy == 0:
        zoom_mode = "default"
        preview_scale = None
    else:
        zoom_mode = req.preview_zoom_mode if req.preview_zoom_mode in ("default", "fit", "scale") else "default"
        preview_scale = req.preview_scale

    param_schemas = [w for w in filt["widgets"] if w["kind"] == "param"]
    try:
        validate_param_values(param_schemas, req.params)
    except InvalidFilterParamError as e:
        raise HTTPException(status_code=400, detail=str(e))

    current_proc = None

    def register_proc(proc):
        nonlocal current_proc
        current_proc = proc
        ACTIVE_PREVIEW_PROCS[req.session_id] = proc

    if preview_accuracy == 2:
        with Image.open(input_paths[0]) as img0:
            w0, h0 = img0.size
        geom = compute_preview_geometry(
            w0,
            h0,
            max_dim=max_dim,
            zoom_factor=filt["zoomFactor"],
            crop_center=req.crop_center,
            preview_zoom_mode=zoom_mode,
            preview_scale=preview_scale,
        )
        area_w = max(100, min(4096, int(req.preview_area_size[0]))) if req.preview_area_size else max_dim
        area_h = max(100, min(4096, int(req.preview_area_size[1]))) if req.preview_area_size else max_dim
        preview_meta = {
            "preview_enabled": 1,
            "preview_width": geom["pw"],
            "preview_height": geom["ph"],
            "area_width": area_w,
            "area_height": area_h,
            "x0": geom["px_x0"],
            "y0": geom["px_y0"],
            "x1": geom["px_x1"],
            "y1": geom["px_y1"],
            "zoom_factor": geom["gmic_zoom_factor"],
            "randomized": 1 if req.randomized else 0,
        }
        job_inputs = input_paths
        timeout_sec = 30
    else:
        job_inputs, preview_meta = prepare_preview_images(
            input_paths,
            job_dir / "in",
            zoom_factor=filt["zoomFactor"],
            crop_center=req.crop_center,
            max_dim=max_dim,
            area_size=req.preview_area_size,
            randomized=req.randomized,
            preview_zoom_mode=zoom_mode,
            preview_scale=preview_scale,
        )
        geom = None
        w0 = h0 = 0
        timeout_sec = 15

    try:
        res = await run_gmic_job(
            input_paths=job_inputs,
            output_dir=job_dir / "out",
            command=filt["previewCommand"],
            param_schemas=param_schemas,
            param_values=req.params,
            gmic_env=preview_meta,
            triggered_button=req.triggered_button,
            timeout_sec=timeout_sec,
            on_process_created=register_proc,
            is_disconnected=request.is_disconnected,
        )
        if preview_accuracy == 2 and geom is not None:
            crop_resize_full_preview_outputs(res["outputs"], w0, h0, geom)
        prev_job_dir = LAST_PREVIEW_JOB_DIR.get(req.session_id)
        LAST_PREVIEW_JOB_DIR[req.session_id] = job_dir
        if prev_job_dir and prev_job_dir != job_dir and prev_job_dir.is_dir():
            shutil.rmtree(prev_job_dir, ignore_errors=True)
    except ServerBusyError as e:
        shutil.rmtree(job_dir, ignore_errors=True)
        raise HTTPException(status_code=503, detail=str(e))
    except Image.DecompressionBombError:
        shutil.rmtree(job_dir, ignore_errors=True)
        raise HTTPException(
            status_code=422,
            detail="Output image exceeds maximum allowed dimensions.",
        )
    except GmicExecutionError as e:
        shutil.rmtree(job_dir, ignore_errors=True)
        raise HTTPException(
            status_code=422,
            detail=str(e) if req.debug else "Preview computation failed.",
        )
    except RuntimeError as e:
        shutil.rmtree(job_dir, ignore_errors=True)
        if await request.is_disconnected():
            raise HTTPException(status_code=499, detail="Cancelled")
        raise HTTPException(
            status_code=500,
            detail=str(e) if req.debug else "Preview computation failed.",
        )
    finally:
        if current_proc is not None and ACTIVE_PREVIEW_PROCS.get(req.session_id) is current_proc:
            ACTIVE_PREVIEW_PROCS.pop(req.session_id, None)

    out_stem = _build_output_stem(req.source_name, filt["name"])
    (job_dir / ".download_stem").write_text(out_stem, encoding="utf-8")

    outputs = [
        {
            "name": p.name,
            "url": f"/api/job/{req.session_id}/{job_id}/{p.name}",
        }
        for p in res["outputs"]
    ]
    payload: dict[str, Any] = {
        "outputs": outputs,
        "status_updates": res["status_updates"],
    }
    if req.debug:
        payload["log"] = {
            "command": res.get("command", ""),
            "stdout": res.get("stdout", ""),
            "stderr": res.get("stderr", ""),
        }
    return payload

@app.post("/api/apply")
async def run_full_render(req: ProcessRequest, request: Request):
    _check_rate_limit("apply", _get_client_ip(request), RATE_LIMIT_APPLY)
    filt = FILTERS_BY_ID.get(req.filter_id)
    if not filt:
        raise HTTPException(status_code=404, detail="Unknown filter")

    sdir = require_session_dir(req.session_id, request)
    layers_dir = sdir / "layers"
    layers_dir.mkdir(exist_ok=True)
    input_paths = [
        layers_dir / f"{parse_uuid(lid, 'layer_id')}.png"
        for lid in req.layer_ids
    ]
    input_paths = [p for p in input_paths if p.is_file()]
    if not input_paths:
        raise HTTPException(status_code=400, detail="No input image loaded")
    if len(input_paths) > MAX_LAYERS_PER_SESSION:
        raise HTTPException(
            status_code=400,
            detail=f"Too many input layers (max {MAX_LAYERS_PER_SESSION}).",
        )

    mode = (
        req.apply_mode
        if req.apply_mode in ("replace", "new_layer", "download")
        else ("new_layer" if req.apply_as_new_layer else "replace")
    )

    existing_count = sum(1 for _ in layers_dir.glob("*.png"))
    if mode == "new_layer" and existing_count >= MAX_LAYERS_PER_SESSION:
        raise HTTPException(
            status_code=400,
            detail=f"Session layer limit reached (max {MAX_LAYERS_PER_SESSION} layers).",
        )

    job_id = str(uuid.uuid4())
    job_dir = sdir / "jobs" / job_id
    param_schemas = [w for w in filt["widgets"] if w["kind"] == "param"]
    try:
        validate_param_values(param_schemas, req.params)
    except InvalidFilterParamError as e:
        raise HTTPException(status_code=400, detail=str(e))

    old_apply = ACTIVE_APPLY_PROCS.get(req.session_id)
    if old_apply and old_apply.returncode is None:
        try:
            old_apply.kill()
        except ProcessLookupError:
            pass

    current_apply_proc = None

    def register_apply_proc(proc):
        nonlocal current_apply_proc
        current_apply_proc = proc
        ACTIVE_APPLY_PROCS[req.session_id] = proc

    try:
        full_meta = get_full_images_meta(input_paths, zoom_factor=filt["zoomFactor"], area_size=req.preview_area_size, randomized=req.randomized)
        res = await run_gmic_job(
            input_paths=input_paths,
            output_dir=job_dir / "out",
            command=filt["command"],
            param_schemas=param_schemas,
            param_values=req.params,
            gmic_env=full_meta,
            triggered_button=req.triggered_button,
            timeout_sec=90,
            on_process_created=register_apply_proc,
            is_disconnected=request.is_disconnected,
            merge_layers=(mode == "download"),
        )
    except ServerBusyError as e:
        shutil.rmtree(job_dir, ignore_errors=True)
        raise HTTPException(status_code=503, detail=str(e))
    except GmicExecutionError as e:
        shutil.rmtree(job_dir, ignore_errors=True)
        raise HTTPException(
            status_code=422,
            detail=str(e) if req.debug else "Filter execution failed.",
        )
    except RuntimeError as e:
        shutil.rmtree(job_dir, ignore_errors=True)
        if await request.is_disconnected():
            raise HTTPException(status_code=499, detail="Cancelled")
        raise HTTPException(
            status_code=500,
            detail=str(e) if req.debug else "Filter execution failed.",
        )
    finally:
        if current_apply_proc is not None and ACTIVE_APPLY_PROCS.get(req.session_id) is current_apply_proc:
            ACTIVE_APPLY_PROCS.pop(req.session_id, None)

    out_stem = _build_output_stem(req.source_name, filt["name"])
    (job_dir / ".download_stem").write_text(out_stem, encoding="utf-8")

    new_layers = []
    if mode != "download":
        projected_count = (
            existing_count + len(res["outputs"])
            if mode == "new_layer"
            else existing_count - len(input_paths) + len(res["outputs"])
        )
        if projected_count > MAX_LAYERS_PER_SESSION:
            raise HTTPException(
                status_code=400,
                detail=f"Outputting {len(res['outputs'])} layer(s) would exceed the session limit ({MAX_LAYERS_PER_SESSION}).",
            )

        src_stem = Path(req.source_name).stem.strip() if req.source_name else ""
        if src_stem and src_stem != filt["name"] and not src_stem.endswith(f"_{filt['name']}"):
            layer_stem = f"{src_stem}_{filt['name']}"
        else:
            layer_stem = src_stem or filt["name"]

        total_outs = len(res["outputs"])
        try:
            for idx, out_path in enumerate(res["outputs"]):
                new_lid = str(uuid.uuid4())
                dst = layers_dir / f"{new_lid}.png"
                shutil.copy2(out_path, dst)
                with Image.open(dst) as img:
                    w, h = img.size
                layer_name = (
                    f"{layer_stem}.png"
                    if total_outs == 1
                    else f"{layer_stem} #{idx}.png"
                )
                (layers_dir / f"{new_lid}.name").write_text(layer_name, encoding="utf-8")
                new_layers.append({
                    "id": new_lid,
                    "name": layer_name,
                    "width": w,
                    "height": h,
                    "url": f"/api/layer/{req.session_id}/{new_lid}",
                })
        except Image.DecompressionBombError:
            for nl in new_layers:
                (layers_dir / f"{nl['id']}.png").unlink(missing_ok=True)
                (layers_dir / f"{nl['id']}.name").unlink(missing_ok=True)
            shutil.rmtree(job_dir, ignore_errors=True)
            raise HTTPException(
                status_code=422,
                detail="Output image exceeds maximum allowed dimensions.",
            )

        if mode == "replace" and new_layers:
            for old_path in input_paths:
                old_path.unlink(missing_ok=True)
                old_path.with_suffix(".name").unlink(missing_ok=True)

        shutil.rmtree(job_dir, ignore_errors=True)
    else:
        prev_apply_dir = LAST_APPLY_JOB_DIR.get(req.session_id)
        LAST_APPLY_JOB_DIR[req.session_id] = job_dir
        if prev_apply_dir and prev_apply_dir != job_dir and prev_apply_dir.is_dir():
            shutil.rmtree(prev_apply_dir, ignore_errors=True)

    outputs = [
        {
            "name": p.name,
            "url": f"/api/job/{req.session_id}/{job_id}/{p.name}",
        }
        for p in res["outputs"]
    ]
    download_name = f"{out_stem}.zip" if len(outputs) > 1 else f"{out_stem}.png"
    payload: dict[str, Any] = {
        "job_id": job_id,
        "outputs": outputs,
        "layers": new_layers,
        "download_name": download_name,
        "status_updates": res["status_updates"],
    }
    if req.debug:
        payload["log"] = {
            "command": res.get("command", ""),
            "stdout": res.get("stdout", ""),
            "stderr": res.get("stderr", ""),
        }
    return payload

@app.get("/api/job/{session_id}/{job_id}/{filename}")
def get_job_output(session_id: str, job_id: str, filename: str, request: Request):
    sdir = require_session_dir(session_id, request)
    safe_jid = parse_uuid(job_id, "job_id")
    safe_name = Path(filename).name
    job_dir = sdir / "jobs" / safe_jid
    out_dir = job_dir / "out"
    path = out_dir / safe_name
    if not path.is_file():
        raise HTTPException(status_code=404, detail="Output file not found")
    stem_file = job_dir / ".download_stem"
    out_stem = stem_file.read_text(encoding="utf-8").strip() if stem_file.is_file() else ""
    if out_stem:
        out_files = sorted(out_dir.glob("out*.png"))
        if len(out_files) <= 1:
            dl_name = f"{out_stem}.png"
        else:
            suffix = Path(safe_name).stem.replace("out", "").lstrip("_") or "0"
            dl_name = f"{out_stem}_{suffix}.png"
    else:
        dl_name = safe_name
    return FileResponse(
        path,
        media_type="image/png",
        headers={**NO_STORE_HEADERS, "Content-Disposition": f'inline; filename="{dl_name}"'},
    )

@app.post("/api/download-layers-zip")
def download_layers_zip(req: DownloadLayersZipRequest, request: Request):
    if not req.layers:
        raise HTTPException(status_code=400, detail="No layers selected")
    sdir = require_session_dir(req.session_id, request)
    layers_dir = sdir / "layers"

    resolved: list[tuple[Path, str]] = []
    used_names: set[str] = set()
    for idx, item in enumerate(req.layers):
        safe_lid = parse_uuid(item.id, "layer_id")
        path = layers_dir / f"{safe_lid}.png"
        if not path.is_file():
            raise HTTPException(status_code=404, detail=f"Layer {safe_lid} not found")

        raw_name = Path(item.name or f"layer_{idx}.png").name.strip() or f"layer_{idx}.png"
        if not raw_name.lower().endswith(".png"):
            raw_name = f"{raw_name}.png"
        stem = Path(raw_name).stem
        suffix = Path(raw_name).suffix
        candidate = raw_name
        n = 2
        while candidate.lower() in used_names:
            candidate = f"{stem}_{n}{suffix}"
            n += 1
        used_names.add(candidate.lower())
        resolved.append((path, candidate))

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for path, arcname in resolved:
            zf.write(path, arcname=arcname)
    buf.seek(0)
    return StreamingResponse(
        buf,
        media_type="application/zip",
        headers={**NO_STORE_HEADERS, "Content-Disposition": "attachment; filename=gmic_layers.zip"},
    )

@app.get("/api/download-zip/{session_id}/{job_id}")
def download_zip(session_id: str, job_id: str, request: Request):
    sdir = require_session_dir(session_id, request)
    safe_jid = parse_uuid(job_id, "job_id")
    job_dir = sdir / "jobs" / safe_jid
    out_dir = job_dir / "out"
    files = sorted(out_dir.glob("out*.png"))
    if not files:
        raise HTTPException(status_code=404, detail="No output files to archive")

    stem_file = job_dir / ".download_stem"
    out_stem = stem_file.read_text(encoding="utf-8").strip() if stem_file.is_file() else ""
    zip_stem = out_stem or f"gmic_result_{safe_jid[:8]}"

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for f in files:
            zf.write(f, arcname=f.name)
    buf.seek(0)
    return StreamingResponse(
        buf,
        media_type="application/zip",
        headers={
            **NO_STORE_HEADERS,
            "Content-Disposition": f'attachment; filename="{zip_stem}.zip"',
        },
    )

if FRONTEND_DIST.is_dir():
    app.mount("/", StaticFiles(directory=str(FRONTEND_DIST), html=True), name="frontend")
