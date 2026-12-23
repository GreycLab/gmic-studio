import asyncio
import io
import os
import re
import shutil
import time
import uuid
import zipfile
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from fastapi import FastAPI, File, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from PIL import Image
from pydantic import BaseModel

from gmic_runner import (
    compute_preview_geometry,
    crop_resize_full_preview_outputs,
    get_full_images_meta,
    prepare_preview_images,
    run_gmic_job,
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
MAX_FILES_PER_UPLOAD = int(os.environ.get("GMIC_MAX_FILES_PER_UPLOAD", 20))
MAX_LAYERS_PER_SESSION = int(os.environ.get("GMIC_MAX_LAYERS_PER_SESSION", 64))
UPLOAD_CHUNK_SIZE = 256 * 1024

Image.MAX_IMAGE_PIXELS = max(MAX_IMAGE_DIM * MAX_IMAGE_DIM * 4, 16_777_216)

WORKSPACE_TTL_SEC = int(os.environ.get("GMIC_WORKSPACE_TTL_SEC", 3600))
CLEANUP_INTERVAL_SEC = 300
LAST_PREVIEW_JOB_DIR: dict[str, Path] = {}

def _prune_old_workspace_entries() -> None:
    now = time.time()
    if not WORK_DIR.is_dir():
        return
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
        except OSError:
            pass

async def _workspace_cleanup_loop() -> None:
    while True:
        await asyncio.sleep(CLEANUP_INTERVAL_SEC)
        try:
            await asyncio.to_thread(_prune_old_workspace_entries)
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

def get_session_dir(session_id: str) -> Path:
    safe_id = parse_uuid(session_id, "session_id")
    d = WORK_DIR / safe_id
    d.mkdir(parents=True, exist_ok=True)
    return d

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
def use_default_image(session_id: str, filename: str):
    if not DEFAULT_IMAGE_RE.match(filename):
        raise HTTPException(status_code=404, detail="Sample image not found")
    src = DATA_DIR / filename
    if not src.is_file():
        raise HTTPException(status_code=404, detail="Sample image not found")

    sdir = get_session_dir(session_id)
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
def create_session():
    return {"session_id": str(uuid.uuid4())}

@app.post("/api/upload/{session_id}")
async def upload_layers(session_id: str, files: list[UploadFile] = File(...)):
    if not files:
        raise HTTPException(status_code=400, detail="No files provided.")
    if len(files) > MAX_FILES_PER_UPLOAD:
        raise HTTPException(
            status_code=400,
            detail=f"Too many files in one upload (max {MAX_FILES_PER_UPLOAD}).",
        )

    sdir = get_session_dir(session_id)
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
def get_layer_image(session_id: str, layer_id: str):
    sdir = get_session_dir(session_id)
    safe_lid = parse_uuid(layer_id, "layer_id")
    path = sdir / "layers" / f"{safe_lid}.png"
    if not path.is_file():
        raise HTTPException(status_code=404, detail="Layer not found")
    return FileResponse(path, media_type="image/png")

@app.delete("/api/layer/{session_id}/{layer_id}")
def delete_layer_image(session_id: str, layer_id: str):
    sdir = get_session_dir(session_id)
    safe_lid = parse_uuid(layer_id, "layer_id")
    path = sdir / "layers" / f"{safe_lid}.png"
    path.unlink(missing_ok=True)
    return {"deleted": safe_lid}

@app.post("/api/preview")
async def run_preview(req: ProcessRequest, request: Request):
    filt = FILTERS_BY_ID.get(req.filter_id)
    if not filt:
        raise HTTPException(status_code=404, detail="Unknown filter")
    if not filt["hasPreview"]:
        return {"outputs": [], "status_updates": None}

    max_dim = req.preview_max_dim if req.preview_max_dim in ALLOWED_PREVIEW_DIMS else 480
    sdir = get_session_dir(req.session_id)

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
async def run_full_render(req: ProcessRequest):
    filt = FILTERS_BY_ID.get(req.filter_id)
    if not filt:
        raise HTTPException(status_code=404, detail="Unknown filter")

    sdir = get_session_dir(req.session_id)
    layers_dir = sdir / "layers"
    layers_dir.mkdir(exist_ok=True)
    input_paths = [
        layers_dir / f"{parse_uuid(lid, 'layer_id')}.png"
        for lid in req.layer_ids
    ]
    input_paths = [p for p in input_paths if p.is_file()]
    if not input_paths:
        raise HTTPException(status_code=400, detail="No input image loaded")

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
            merge_layers=(mode == "download"),
        )
    except RuntimeError as e:
        raise HTTPException(
            status_code=500,
            detail=str(e) if req.debug else "Filter execution failed.",
        )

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

        total_outs = len(res["outputs"])
        for idx, out_path in enumerate(res["outputs"]):
            new_lid = str(uuid.uuid4())
            dst = layers_dir / f"{new_lid}.png"
            shutil.copy2(out_path, dst)
            with Image.open(dst) as img:
                w, h = img.size
            layer_name = (
                f"{filt['name']}.png"
                if total_outs == 1
                else f"{filt['name']} #{idx}.png"
            )
            new_layers.append({
                "id": new_lid,
                "name": layer_name,
                "width": w,
                "height": h,
                "url": f"/api/layer/{req.session_id}/{new_lid}",
            })

        if mode == "replace" and new_layers:
            for old_path in input_paths:
                old_path.unlink(missing_ok=True)

    outputs = [
        {
            "name": p.name,
            "url": f"/api/job/{req.session_id}/{job_id}/{p.name}",
        }
        for p in res["outputs"]
    ]
    payload: dict[str, Any] = {
        "job_id": job_id,
        "outputs": outputs,
        "layers": new_layers,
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
def get_job_output(session_id: str, job_id: str, filename: str):
    sdir = get_session_dir(session_id)
    safe_jid = parse_uuid(job_id, "job_id")
    safe_name = Path(filename).name
    path = sdir / "jobs" / safe_jid / "out" / safe_name
    if not path.is_file():
        raise HTTPException(status_code=404, detail="Output file not found")
    return FileResponse(path, media_type="image/png")

@app.post("/api/download-layers-zip")
def download_layers_zip(req: DownloadLayersZipRequest):
    if not req.layers:
        raise HTTPException(status_code=400, detail="No layers selected")
    sdir = get_session_dir(req.session_id)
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
        headers={"Content-Disposition": "attachment; filename=gmic_layers.zip"},
    )

@app.get("/api/download-zip/{session_id}/{job_id}")
def download_zip(session_id: str, job_id: str):
    sdir = get_session_dir(session_id)
    safe_jid = parse_uuid(job_id, "job_id")
    out_dir = sdir / "jobs" / safe_jid / "out"
    files = sorted(out_dir.glob("out*.png"))
    if not files:
        raise HTTPException(status_code=404, detail="No output files to archive")

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for f in files:
            zf.write(f, arcname=f.name)
    buf.seek(0)
    return StreamingResponse(
        buf,
        media_type="application/zip",
        headers={"Content-Disposition": f"attachment; filename=gmic_result_{safe_jid[:8]}.zip"},
    )

if FRONTEND_DIST.is_dir():
    app.mount("/", StaticFiles(directory=str(FRONTEND_DIST), html=True), name="frontend")
