import asyncio
import math
import os
import re
import shutil
import subprocess
from pathlib import Path
from typing import Any
from PIL import Image

BASE_DIR = Path(__file__).resolve().parent.parent
WORK_DIR = BASE_DIR / "workspace"
FORBIDDEN_MATH_CALL_RE = re.compile(r"\b(?:run|for|while|repeat|do)\s*\(")
FORBIDDEN_RUN_CALL_RE = FORBIDDEN_MATH_CALL_RE

GMIC_OMP_THREADS = max(1, int(os.environ.get("GMIC_OMP_THREADS", "2")))
GMIC_MAX_CONCURRENT_JOBS = max(
    1,
    int(os.environ.get("GMIC_MAX_CONCURRENT_JOBS", str(max(2, min(4, os.cpu_count() or 2))))),
)
GMIC_MAX_WAITING_JOBS = max(0, int(os.environ.get("GMIC_MAX_WAITING_JOBS", "6")))
GMIC_MAX_MEMORY_BYTES = max(
    256 * 1024 * 1024,
    int(os.environ.get("GMIC_MAX_MEMORY_BYTES", str(2 * 1024 * 1024 * 1024))),
)
GMIC_MAX_FSIZE_BYTES = max(
    10 * 1024 * 1024,
    int(os.environ.get("GMIC_MAX_FSIZE_BYTES", str(100 * 1024 * 1024))),
)

_JOB_SEMAPHORE: asyncio.Semaphore | None = None
_JOB_SEMAPHORE_LOOP: asyncio.AbstractEventLoop | None = None
_WAITING_JOBS = 0

def _get_job_semaphore() -> asyncio.Semaphore:
    global _JOB_SEMAPHORE, _JOB_SEMAPHORE_LOOP
    loop = asyncio.get_running_loop()
    if _JOB_SEMAPHORE is None or _JOB_SEMAPHORE_LOOP is not loop:
        _JOB_SEMAPHORE = asyncio.Semaphore(GMIC_MAX_CONCURRENT_JOBS)
        _JOB_SEMAPHORE_LOOP = loop
    return _JOB_SEMAPHORE

class InvalidFilterParamError(ValueError):
    pass

class GmicExecutionError(RuntimeError):
    pass

class ServerBusyError(RuntimeError):
    pass

def validate_param_values(
    param_schemas: list[dict[str, Any]],
    param_values: dict[int, Any],
) -> None:
    for p in param_schemas:
        ptype = p["type"]
        if ptype in ("text", "value"):
            val = param_values.get(p["index"], p["default"])
            if ptype == "value" and val == p.get("default"):
                continue
            if val is not None and FORBIDDEN_RUN_CALL_RE.search(str(val)):
                pname = p.get("name") or f"#{p['index']}"
                raise InvalidFilterParamError(
                    f"Invalid value for parameter '{pname}'."
                )

def sanitize_gmic_text(text: str) -> str:
    if not text:
        return ""
    return (
        text.replace(str(WORK_DIR), "<workspace>")
        .replace(str(BASE_DIR), "<app>")
    )
GMIC_BIN = BASE_DIR / "data" / "gmic"
BWRAP_BIN = shutil.which("bwrap")
PRLIMIT_BIN = shutil.which("prlimit")

def _detect_bwrap() -> bool:
    require_bwrap = os.environ.get("GMIC_REQUIRE_BWRAP", "0") == "1"
    mode = os.environ.get("GMIC_USE_BWRAP", "auto")
    if mode == "0" and not require_bwrap:
        return False
    if not BWRAP_BIN:
        if require_bwrap:
            raise RuntimeError("bubblewrap (bwrap) is required (GMIC_REQUIRE_BWRAP=1) but not installed.")
        return False
    try:
        res = subprocess.run(
            [BWRAP_BIN, "--ro-bind", "/", "/", "--unshare-net", "true"],
            capture_output=True,
            timeout=3,
        )
        if res.returncode == 0:
            print("[INFO] bubblewrap (bwrap) sandbox enabled.")
            return True
        if require_bwrap:
            raise RuntimeError("bubblewrap (bwrap) is required (GMIC_REQUIRE_BWRAP=1) but blocked.")
        print("[WARN] bubblewrap blocked (Ubuntu 24.04 AppArmor?) -> running directly without sandbox for local dev.")
        return False
    except RuntimeError:
        raise
    except Exception:
        if require_bwrap:
            raise RuntimeError("bubblewrap (bwrap) check failed (GMIC_REQUIRE_BWRAP=1).")
        return False

def _detect_prlimit() -> bool:
    if os.environ.get("GMIC_USE_PRLIMIT", "auto") == "0" or not PRLIMIT_BIN:
        return False
    try:
        res = subprocess.run(
            [
                PRLIMIT_BIN,
                f"--as={GMIC_MAX_MEMORY_BYTES}",
                f"--fsize={GMIC_MAX_FSIZE_BYTES}",
                "true",
            ],
            capture_output=True,
            timeout=3,
        )
        if res.returncode == 0:
            print(
                f"[INFO] prlimit enabled (as={GMIC_MAX_MEMORY_BYTES // (1024 * 1024)}MB, "
                f"fsize={GMIC_MAX_FSIZE_BYTES // (1024 * 1024)}MB)."
            )
            return True
    except Exception:
        pass
    print("[WARN] prlimit unavailable -> running without rlimit wrapper.")
    return False

ENABLE_BWRAP = _detect_bwrap()
ENABLE_PRLIMIT = _detect_prlimit()

def _format_number(val: Any) -> str:
    f = float(val)
    if math.isfinite(f) and f.is_integer():
        return str(int(f))
    return str(f)

def format_gmic_arg(param: dict[str, Any], val: Any, triggered_button: int | None) -> str:
    ptype = param["type"]
    if ptype == "int":
        try:
            return str(int(round(float(val))))
        except (TypeError, ValueError):
            return str(int(round(float(param.get("default", 0)))))
    if ptype == "float":
        try:
            return _format_number(val)
        except (TypeError, ValueError):
            return _format_number(param.get("default", 0))
    if ptype == "bool":
        return "1" if val else "0"
    if ptype == "choice":
        try:
            return str(int(round(float(val))))
        except (TypeError, ValueError):
            return str(int(param.get("default", 0)))
    if ptype == "rgb":
        try:
            r, g, b = [max(0, min(255, int(round(float(x))))) for x in val[:3]]
            return f"{r},{g},{b}"
        except (TypeError, ValueError, IndexError):
            d = param.get("default", [0, 0, 0])
            return f"{int(d[0])},{int(d[1])},{int(d[2])}"
    if ptype == "rgba":
        try:
            r, g, b, a = [max(0, min(255, int(round(float(x))))) for x in val[:4]]
            return f"{r},{g},{b},{a}"
        except (TypeError, ValueError, IndexError):
            d = param.get("default", [0, 0, 0, 255])
            return f"{int(d[0])},{int(d[1])},{int(d[2])},{int(d[3])}"
    if ptype == "point":
        try:
            if isinstance(val, dict):
                if param.get("removable", False) and not val.get("enabled", True):
                    return "nan,nan"
                return f"{_format_number(val['x'])},{_format_number(val['y'])}"
            return f"{_format_number(val[0])},{_format_number(val[1])}"
        except (TypeError, ValueError, KeyError, IndexError):
            d = param.get("default", {})
            if isinstance(d, dict):
                return f"{_format_number(d.get('x', 50))},{_format_number(d.get('y', 50))}"
            return "50,50"
    if ptype in ("text", "value"):
        raw_s = str(val)
        if (ptype == "text" or val != param.get("default")) and FORBIDDEN_RUN_CALL_RE.search(raw_s):
            raise InvalidFilterParamError("Invalid parameter value.")
        s = raw_s.replace("\r\n", "\n").replace("\r", "\n").replace("\n", " ")
        escaped = re.sub(
            r'(\\*)(")',
            lambda m: m.group(1) + ('\\"' if len(m.group(1)) % 2 == 0 else '"'),
            s,
        )
        trailing_bs = len(escaped) - len(escaped.rstrip("\\"))
        if trailing_bs % 2 == 1:
            escaped += "\\"
        return f'"{escaped}"'
    if ptype == "button":
        return "1" if triggered_button == param["index"] else "0"
    if ptype in ("folder", "file", "file_in", "file_out"):
        return '""'
    return str(val)

def parse_status_string(
    status_str: str,
    param_schemas: list[dict[str, Any]],
    current_values: dict[int, Any] | None = None,
) -> dict[str, Any] | None:
    s = status_str.strip()
    if not s or not s.startswith("{"):
        return None

    blocks: list[tuple[str, int | None]] = []
    i = 0
    n = len(s)
    while i < n:
        if s[i] != "{":
            break
        i += 1
        depth = 1
        start = i
        while i < n and depth > 0:
            if s[i] == "{":
                depth += 1
            elif s[i] == "}":
                depth -= 1
            if depth > 0:
                i += 1
        val_str = s[start:i]
        i += 1
        vis = None
        if i + 1 < n and s[i] == "_" and s[i + 1] in ("0", "1", "2"):
            vis = int(s[i + 1])
            i += 2
            if i < n and s[i] in ("+", "-", "*"):
                i += 1
        blocks.append((val_str, vis))

    if len(blocks) != len(param_schemas):
        return None

    updates: dict[int, Any] = {}
    visibilities: dict[int, int] = {}

    for idx, (val_str, vis) in enumerate(blocks):
        schema = param_schemas[idx]
        if vis is not None:
            visibilities[idx] = vis
        if val_str == "":
            continue

        ptype = schema["type"]
        try:
            if ptype in ("int", "choice"):
                fval = float(val_str)
                if math.isfinite(fval):
                    updates[idx] = int(round(fval))
            elif ptype == "float":
                fval = float(val_str)
                if math.isfinite(fval):
                    updates[idx] = fval
            elif ptype == "bool":
                updates[idx] = val_str.strip().lower() not in ("0", "false", "")
            elif ptype in ("rgb", "rgba"):
                expected = 4 if ptype == "rgba" else 3
                parts = [max(0, min(255, int(round(float(x))))) for x in val_str.split(",")[:expected]]
                if len(parts) == expected:
                    updates[idx] = parts
            elif ptype == "point":
                px, py = val_str.split(",")[:2]
                fx, fy = float(px), float(py)
                if math.isnan(fx) or math.isnan(fy):
                    if not schema.get("removable", False):
                        continue
                    d = schema.get("default", {})
                    cx = float(d.get("x", 50.0)) if isinstance(d, dict) else 50.0
                    cy = float(d.get("y", 50.0)) if isinstance(d, dict) else 50.0
                    cur = (current_values or {}).get(idx)
                    if isinstance(cur, dict) and "x" in cur and "y" in cur:
                        try:
                            tcx, tcy = float(cur["x"]), float(cur["y"])
                            if math.isfinite(tcx) and math.isfinite(tcy):
                                cx, cy = tcx, tcy
                        except (TypeError, ValueError):
                            pass
                    updates[idx] = {"x": cx, "y": cy, "enabled": False}
                elif math.isfinite(fx) and math.isfinite(fy):
                    updates[idx] = {"x": fx, "y": fy, "enabled": True}
            else:
                updates[idx] = val_str
        except (ValueError, IndexError):
            # Ignore unparseable status values (e.g. unsubstituted '$var') for typed params
            pass

    return {"values": updates, "visibilities": visibilities}

def compute_preview_geometry(
    w: int,
    h: int,
    max_dim: int,
    zoom_factor: float = 1.0,
    crop_center: tuple[float, float] = (0.5, 0.5),
    preview_zoom_mode: str = "default",
    preview_scale: float | None = None,
) -> dict[str, Any]:
    w = max(1, int(w))
    h = max(1, int(h))
    fit_scale = min(1.0, max_dim / max(w, h))

    if preview_zoom_mode == "fit":
        scale = fit_scale
        gmic_zf = 1.0
    elif preview_zoom_mode == "scale" and preview_scale is not None:
        scale = max(0.05, min(16.0, float(preview_scale)))
        gmic_zf = 0.0 if scale >= 1.0 else (fit_scale / scale)
    else:
        zf = max(0.0, float(zoom_factor))
        gmic_zf = zf
        scale = 1.0 if zf == 0.0 else (fit_scale / zf)

    if scale > 1.0:
        base_w = min(w, max_dim)
        base_h = min(h, max_dim)
        cw = max(1, min(w, int(round(base_w / scale))))
        ch = max(1, min(h, int(round(base_h / scale))))
        pw, ph = cw, ch
    else:
        scaled_w = max(1, int(round(w * scale)))
        scaled_h = max(1, int(round(h * scale)))
        if scaled_w <= max_dim and scaled_h <= max_dim:
            cw, ch = w, h
            pw, ph = scaled_w, scaled_h
        else:
            pw = min(max_dim, scaled_w)
            ph = min(max_dim, scaled_h)
            cw = w if scaled_w <= max_dim else max(1, min(w, int(round(pw / scale))))
            ch = h if scaled_h <= max_dim else max(1, min(h, int(round(ph / scale))))

    if cw < w or ch < h:
        cx = int(crop_center[0] * w)
        cy = int(crop_center[1] * h)
        left = max(0, min(w - cw, cx - cw // 2))
        top = max(0, min(h - ch, cy - ch // 2))
        x0 = left / w
        y0 = top / h
        x1 = (left + cw) / w
        y1 = (top + ch) / h
    else:
        left, top = 0, 0
        x0, y0, x1, y1 = 0.0, 0.0, 1.0, 1.0

    return {
        "orig_w": w,
        "orig_h": h,
        "scale": scale,
        "gmic_zoom_factor": gmic_zf,
        "cw": cw,
        "ch": ch,
        "pw": pw,
        "ph": ph,
        "left": left,
        "top": top,
        "x0": x0,
        "y0": y0,
        "x1": x1,
        "y1": y1,
        "px_x0": left,
        "px_y0": top,
        "px_x1": left + cw - 1,
        "px_y1": top + ch - 1,
        "is_cropped": cw < w or ch < h,
    }

def prepare_preview_images(
    input_paths: list[Path],
    work_in_dir: Path,
    zoom_factor: float,
    crop_center: tuple[float, float] = (0.5, 0.5),
    max_dim: int = 480,
    area_size: tuple[int, int] | None = None,
    randomized: bool = False,
    preview_zoom_mode: str = "default",
    preview_scale: float | None = None,
) -> tuple[list[Path], dict[str, Any]]:
    work_in_dir.mkdir(parents=True, exist_ok=True)
    prepared: list[Path] = []
    area_w = max(100, min(4096, int(area_size[0]))) if area_size else max_dim
    area_h = max(100, min(4096, int(area_size[1]))) if area_size else max_dim

    w0, h0 = max_dim, max_dim
    if input_paths:
        with Image.open(input_paths[0]) as img0:
            w0, h0 = img0.size

    geom = compute_preview_geometry(
        w0,
        h0,
        max_dim=max_dim,
        zoom_factor=zoom_factor,
        crop_center=crop_center,
        preview_zoom_mode=preview_zoom_mode,
        preview_scale=preview_scale,
    )

    meta: dict[str, Any] = {
        "preview_enabled": 1,
        "preview_width": geom["pw"],
        "preview_height": geom["ph"],
        "area_width": area_w,
        "area_height": area_h,
        "x0": 0,
        "y0": 0,
        "x1": geom["pw"] - 1,
        "y1": geom["ph"] - 1,
        "zoom_factor": geom["gmic_zoom_factor"],
        "randomized": 1 if randomized else 0,
    }

    for idx, src in enumerate(input_paths):
        dst = work_in_dir / f"in_{idx:03d}.png"
        with Image.open(src) as img:
            iw, ih = img.size
            if idx == 0 or (iw == w0 and ih == h0):
                work = (
                    img.crop((geom["left"], geom["top"], geom["left"] + geom["cw"], geom["top"] + geom["ch"]))
                    if geom["is_cropped"]
                    else img
                )
                if work.size != (geom["pw"], geom["ph"]):
                    work = work.resize((geom["pw"], geom["ph"]), Image.Resampling.LANCZOS)
                work.save(dst, "PNG")
            else:
                if geom["is_cropped"]:
                    ileft = max(0, min(iw - 1, int(round(geom["x0"] * iw))))
                    itop = max(0, min(ih - 1, int(round(geom["y0"] * ih))))
                    icw = max(1, min(iw - ileft, int(round((geom["x1"] - geom["x0"]) * iw))))
                    ich = max(1, min(ih - itop, int(round((geom["y1"] - geom["y0"]) * ih))))
                    work = img.crop((ileft, itop, ileft + icw, itop + ich))
                else:
                    work = img
                if geom["scale"] < 1.0:
                    ipw = max(1, int(round(work.size[0] * geom["scale"])))
                    iph = max(1, int(round(work.size[1] * geom["scale"])))
                    if (ipw, iph) != work.size:
                        work = work.resize((ipw, iph), Image.Resampling.LANCZOS)
                work.save(dst, "PNG")
        prepared.append(dst)
    return prepared, meta

def crop_resize_full_preview_outputs(
    output_paths: list[Path],
    orig_w: int,
    orig_h: int,
    geom: dict[str, Any],
) -> None:
    pw, ph = int(geom["pw"]), int(geom["ph"])
    if orig_w == pw and orig_h == ph and not geom["is_cropped"]:
        return
    for out_path in output_paths:
        with Image.open(out_path) as img:
            ow, oh = img.size
            if (ow, oh) == (orig_w, orig_h) and (ow, oh) != (pw, ph):
                work = (
                    img.crop((geom["left"], geom["top"], geom["left"] + geom["cw"], geom["top"] + geom["ch"]))
                    if geom["is_cropped"]
                    else img
                )
                if work.size != (pw, ph):
                    work = work.resize((pw, ph), Image.Resampling.LANCZOS)
                work.save(out_path, "PNG")

def get_full_images_meta(
    input_paths: list[Path],
    zoom_factor: float = 1.0,
    area_size: tuple[int, int] | None = None,
    randomized: bool = False,
) -> dict[str, Any]:
    w, h = 640, 480
    if input_paths:
        try:
            with Image.open(input_paths[0]) as img:
                w, h = img.size
        except Exception:
            pass
    area_w = max(100, min(4096, int(area_size[0]))) if area_size else w
    area_h = max(100, min(4096, int(area_size[1]))) if area_size else h
    return {
        "preview_enabled": 0,
        "preview_width": w,
        "preview_height": h,
        "area_width": area_w,
        "area_height": area_h,
        "x0": 0,
        "y0": 0,
        "x1": w - 1,
        "y1": h - 1,
        "zoom_factor": zoom_factor,
        "randomized": 1 if randomized else 0,
    }

async def run_gmic_job(
    input_paths: list[Path],
    output_dir: Path,
    command: str,
    param_schemas: list[dict[str, Any]],
    param_values: dict[int, Any],
    gmic_env: dict[str, Any] | None = None,
    triggered_button: int | None = None,
    timeout_sec: int = 30,
    on_process_created: Any = None,
    is_disconnected: Any = None,
    merge_layers: bool = False,
) -> dict[str, Any]:
    if not GMIC_BIN.is_file() or not os.access(GMIC_BIN, os.X_OK):
        raise RuntimeError(f"Required G'MIC binary not found or not executable at {GMIC_BIN}")

    validate_param_values(param_schemas, param_values)

    output_dir.mkdir(parents=True, exist_ok=True)
    job_root = output_dir.parent
    out_pattern = output_dir / "out.png"

    args_list = [
        format_gmic_arg(p, param_values.get(p["index"], p["default"]), triggered_button)
        for p in param_schemas
    ]

    cmd_call = f"{command} {','.join(args_list)}" if args_list else command
    env_meta = gmic_env or get_full_images_meta(input_paths)

    job_script = job_root / "job.gmic"
    job_script.write_text(
        "\n".join([
            "_web_run :",
            '_host=gmic_studio',
            '_tk=qt',
            "_output_mode=0",
            f"_preview_enabled={int(env_meta.get('preview_enabled', 1))}",
            f"_preview_width={int(env_meta['preview_width'])}",
            f"_preview_height={int(env_meta['preview_height'])}",
            f"_preview_area_width={int(env_meta['area_width'])}",
            f"_preview_area_height={int(env_meta['area_height'])}",
            f"_preview_x0={_format_number(env_meta['x0'])}",
            f"_preview_y0={_format_number(env_meta['y0'])}",
            f"_preview_x1={_format_number(env_meta['x1'])}",
            f"_preview_y1={_format_number(env_meta['y1'])}",
            f"_preview_zoom_factor={_format_number(env_meta.get('zoom_factor', 1))}",
            f"_randomized={int(env_meta.get('randomized', 0))}",
            'status ""',
            cmd_call,
            "",
            "_web_post :",
            "if $!>4 gui_merge_layers fi",
            "",
        ]),
        encoding="utf-8",
    )

    gmic_args = [
        str(GMIC_BIN),
        *[str(p) for p in input_paths],
        str(job_script),
        "_web_run",
        "+echo", "__GMIC_STATUS__",
        "+echo", "${}",
        *(["gui_merge_layers"] if merge_layers else ["_web_post"]),
        "round",
        "cut", "0,255",
        "output", str(out_pattern),
    ]

    if ENABLE_PRLIMIT and PRLIMIT_BIN:
        exec_args = [
            PRLIMIT_BIN,
            f"--as={GMIC_MAX_MEMORY_BYTES}",
            f"--fsize={GMIC_MAX_FSIZE_BYTES}",
            f"--cpu={timeout_sec + 5}",
            *gmic_args,
        ]
    else:
        exec_args = gmic_args

    if ENABLE_BWRAP:
        ro_binds: list[str] = []
        job_root_resolved = job_root.resolve()
        work_dir_resolved = WORK_DIR.resolve()
        for inp in input_paths:
            inp_resolved = inp.resolve()
            if inp_resolved.is_relative_to(work_dir_resolved) and not inp_resolved.is_relative_to(job_root_resolved):
                ro_binds.extend(["--ro-bind", str(inp), str(inp)])
        cmd_to_run = [
            BWRAP_BIN,
            "--ro-bind", "/", "/",
            "--dev", "/dev",
            "--proc", "/proc",
            "--tmpfs", "/tmp",
            "--tmpfs", str(WORK_DIR),
            *ro_binds,
            "--bind", str(job_root), str(job_root),
            "--chdir", str(output_dir),
            "--unshare-net",
            "--die-with-parent",
            *exec_args,
        ]
    else:
        cmd_to_run = exec_args

    global _WAITING_JOBS
    sem = _get_job_semaphore()
    if sem.locked() and _WAITING_JOBS >= GMIC_MAX_WAITING_JOBS:
        raise ServerBusyError("Server is busy, please try again shortly.")

    _WAITING_JOBS += 1
    acquired = False
    try:
        if is_disconnected is None:
            await sem.acquire()
            acquired = True
        else:
            acquire_task = asyncio.create_task(sem.acquire())
            try:
                while not acquire_task.done():
                    done, _ = await asyncio.wait({acquire_task}, timeout=0.15)
                    if not done and await is_disconnected():
                        acquire_task.cancel()
                        try:
                            await acquire_task
                        except asyncio.CancelledError:
                            pass
                        raise RuntimeError("Client disconnected")
                acquire_task.result()
                acquired = True
            except BaseException:
                if (
                    acquire_task.done()
                    and not acquire_task.cancelled()
                    and acquire_task.exception() is None
                ):
                    sem.release()
                raise
    finally:
        _WAITING_JOBS -= 1

    proc_env = os.environ.copy()
    proc_env["OMP_NUM_THREADS"] = str(GMIC_OMP_THREADS)

    try:
        proc = await asyncio.create_subprocess_exec(
            *cmd_to_run,
            cwd=str(output_dir),
            env=proc_env,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        if on_process_created:
            on_process_created(proc)

        comm_task = asyncio.create_task(proc.communicate())
        try:
            if is_disconnected is None:
                stdout_bytes, stderr_bytes = await asyncio.wait_for(comm_task, timeout=timeout_sec)
            else:
                deadline = asyncio.get_running_loop().time() + timeout_sec
                while not comm_task.done():
                    remaining = deadline - asyncio.get_running_loop().time()
                    if remaining <= 0:
                        raise asyncio.TimeoutError()
                    done, _ = await asyncio.wait({comm_task}, timeout=min(0.15, remaining))
                    if not done and await is_disconnected():
                        proc.kill()
                        await proc.wait()
                        comm_task.cancel()
                        try:
                            await comm_task
                        except asyncio.CancelledError:
                            pass
                        raise RuntimeError("Client disconnected")
                stdout_bytes, stderr_bytes = comm_task.result()
        except asyncio.TimeoutError:
            proc.kill()
            await proc.wait()
            try:
                await comm_task
            except asyncio.CancelledError:
                pass
            raise RuntimeError(f"Execution timed out ({timeout_sec}s).")
    finally:
        if acquired:
            sem.release()

    if proc.returncode != 0:
        err = sanitize_gmic_text(stderr_bytes.decode("utf-8", errors="replace")).strip()
        msg = err or f"G'MIC exit code {proc.returncode}"
        if proc.returncode > 0 and not (ENABLE_BWRAP and err.startswith("bwrap:")):
            raise GmicExecutionError(msg)
        raise RuntimeError(msg)

    stdout_txt = stdout_bytes.decode("utf-8", errors="replace")
    status_updates = None
    if "__GMIC_STATUS__" in stdout_txt:
        before_marker, after_marker = stdout_txt.split("__GMIC_STATUS__", 1)
        status_updates = parse_status_string(after_marker.strip(), param_schemas, param_values)
    else:
        before_marker = stdout_txt

    outputs = sorted(output_dir.glob("out*.png"))
    return {
        "outputs": outputs,
        "status_updates": status_updates,
        "command": cmd_call,
        "stdout": sanitize_gmic_text(before_marker).strip(),
        "stderr": sanitize_gmic_text(stderr_bytes.decode("utf-8", errors="replace")).strip(),
    }
