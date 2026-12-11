"""Web interface backend. Run it from anywhere:  python app.py
Then open http://127.0.0.1:5000 in your browser.

Files:  app.py (this file), robot.py (robot connection, mock for now),
        templates/index.html (the page), templates/report.html (printable report)
Data:   inspections/inspections.db, inspections/images, inspections/results
"""
import base64
import csv
import io
import json
import math
import os
import re
import shutil
import sqlite3
import threading
import time
import urllib.error
import urllib.request
import uuid
from contextlib import closing
from datetime import datetime
from pathlib import Path

BASE = Path(__file__).resolve().parent
os.chdir(BASE)   # predict_one loads the model from a relative path

import cv2
import numpy as np
from flask import Flask, Response, abort, jsonify, redirect, render_template, request, send_from_directory, url_for

import predict_one
import robot

DATA = BASE / "inspections"
IMAGES = DATA / "images"
RESULTS = DATA / "results"
TMP = DATA / "tmp"          # analysed but not yet saved
DB = DATA / "inspections.db"
for folder in (IMAGES, RESULTS, TMP):
    folder.mkdir(parents=True, exist_ok=True)

app = Flask(__name__)
app.config["MAX_CONTENT_LENGTH"] = 30 * 1024 * 1024   # 30 MB per upload

LOCK = threading.Lock()                  # one analysis at a time on the model
MODEL = {"state": "loading", "error": ""}
TOKEN_RE = re.compile(r"^[0-9a-f]{12}$")
REVIEW_STATES = ("pending", "accepted", "rejected")
PUBLIC_FOLDERS = ("images", "results", "tmp")   # the only folders the browser may read

# ---------- image quality filter ----------
# Starting values only. Set them from YOUR good and bad photos (see the command below).
QUALITY_CHECK = False
MIN_SHARPNESS = 40.0     # below this the image is too blurry
MIN_BRIGHTNESS = 50.0    # below this the image is too dark (0-255)
QUALITY_WIDTH = 640      # every image is shrunk to this width first, so the numbers
                         # do not depend on the camera resolution


def image_quality(img):
    """Return (sharpness, brightness). Low sharpness = blurry. Low brightness = dark."""
    h, w = img.shape[:2]
    if w != QUALITY_WIDTH:
        img = cv2.resize(img, (QUALITY_WIDTH, max(1, round(h * QUALITY_WIDTH / w))),
                         interpolation=cv2.INTER_AREA)
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    return float(cv2.Laplacian(gray, cv2.CV_64F).var()), float(gray.mean())


ENHANCE_DARK = True      # brighten dark images before the model sees them
DARK_BELOW = 90.0        # images darker than this get enhanced (0-255)
TARGET_BRIGHTNESS = 110  # how bright the enhanced image should be


def enhance_dark(img):
    """Lift shadows (CLAHE on the lightness channel), then brighten to the target level."""
    lab = cv2.cvtColor(img, cv2.COLOR_BGR2LAB)
    l, a, b = cv2.split(lab)
    l = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8)).apply(l)
    out = cv2.cvtColor(cv2.merge((l, a, b)), cv2.COLOR_LAB2BGR)
    mean = float(cv2.cvtColor(out, cv2.COLOR_BGR2GRAY).mean())
    if 1 < mean < TARGET_BRIGHTNESS:
        gamma = max(0.4, math.log(TARGET_BRIGHTNESS / 255) / math.log(mean / 255))
        table = ((np.arange(256) / 255.0) ** gamma * 255).astype("uint8")
        out = cv2.LUT(out, table)
    return out


# ---------- findings (rule-based report text) ----------
# The report text is built from measurements of the mask. No external service is used.
# The severity bands are INDICATIVE defaults. Agree the real ones with your supervisor.
SEVERITY_BANDS = ((5.0, "low"), (20.0, "medium"))   # percent of the image; above the last = "high"
NO_CORROSION_BELOW = 0.5     # below this percent: "no significant corrosion"
MIN_PATCH_PERCENT = 0.1      # patches smaller than this percent of the image are not counted
LOCATION_MIN_SHARE = 0.25    # a grid cell is named if it holds at least this share of the corrosion
GRID_NAMES = (("upper left", "upper centre", "upper right"),
              ("middle left", "centre", "middle right"),
              ("lower left", "lower centre", "lower right"))


def describe_mask(mask):
    """Measure the corrosion mask and return {percent, patches, largest_percent, locations, severity, text}."""
    bad = (mask > 0).astype(np.uint8)
    h, w = bad.shape
    total = float(bad.sum())
    pct = 100 * total / (h * w)

    _, _, stats, _ = cv2.connectedComponentsWithStats(bad, connectivity=8)
    min_pixels = h * w * MIN_PATCH_PERCENT / 100
    areas = [int(a) for a in stats[1:, cv2.CC_STAT_AREA] if a >= min_pixels]
    largest = 100 * max(areas) / (h * w) if areas else 0.0

    shares = []
    if total > 0:
        for r in range(3):
            for c in range(3):
                cell = bad[r * h // 3:(r + 1) * h // 3, c * w // 3:(c + 1) * w // 3]
                shares.append((cell.sum() / total, GRID_NAMES[r][c]))
    shares.sort(reverse=True)
    places = [name for share, name in shares[:2] if share >= LOCATION_MIN_SHARE]

    if pct < NO_CORROSION_BELOW:
        severity = "none"
    else:
        severity = "high"
        for limit, name in SEVERITY_BANDS:
            if pct < limit:
                severity = name
                break

    if severity == "none":
        text = f"No significant corrosion was detected in this image ({pct:.1f}% of the visible surface)."
    else:
        if areas:
            spread = f"in {len(areas)} separate patch{'es' if len(areas) != 1 else ''}"
            detail = f" The largest patch covers {largest:.1f}%."
        else:
            spread, detail = "as scattered small spots", ""
        where = f" It is concentrated mainly in the {' and '.join(places)}." if places else " It is spread across the image."
        text = (f"Corrosion covers {pct:.1f}% of the visible surface {spread}.{detail}{where} "
                f"Indicative severity: {severity}. Manual review is recommended.")
    return {"percent": round(pct, 1), "patches": len(areas), "largest_percent": round(largest, 1),
            "locations": places, "severity": severity, "text": text}


# ---------- database (sqlite3 is built into Python) ----------

def run(sql, args=()):
    """Run a write statement and return the new row id."""
    with closing(sqlite3.connect(DB)) as con:
        with con:
            return con.execute(sql, args).lastrowid


def fetch(sql, args=()):
    with closing(sqlite3.connect(DB)) as con:
        con.row_factory = sqlite3.Row
        return [dict(r) for r in con.execute(sql, args).fetchall()]


def init_db():
    run("""CREATE TABLE IF NOT EXISTS inspections (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        code TEXT, date TEXT, time TEXT, zone TEXT, notes TEXT,
        image_file TEXT, overlay_file TEXT, mask_file TEXT,
        corrosion_ratio REAL, model TEXT,
        review_status TEXT DEFAULT 'pending',
        review_comment TEXT DEFAULT '', reviewed_at TEXT)""")

    # older databases get the new columns once
    have = {r["name"] for r in fetch("PRAGMA table_info(inspections)")}
    for column in ("findings", "severity", "ai_summary", "ai_opinion", "distance_cm", "robot_mode", "run_id", "resolved_at", "resolved_note"):
        if column not in have:
            run(f"ALTER TABLE inspections ADD COLUMN {column} TEXT DEFAULT ''")


def present(row):
    """Add the fields the page needs."""
    row["image_url"] = "/files/" + row["image_file"]
    row["overlay_url"] = "/files/" + row["overlay_file"]
    row["corrosion_percent"] = round(100 * row["corrosion_ratio"], 1)
    if not row.get("findings") and row.get("mask_file"):   # inspections saved before this feature
        mask = cv2.imread(str(DATA / row["mask_file"]), cv2.IMREAD_GRAYSCALE)
        if mask is not None:
            found = describe_mask(mask)
            row["findings"], row["severity"] = found["text"], found["severity"]
    return row


def model_name():
    return Path(predict_one.CKPT).parent.name


def clean_tmp():
    """Delete analyses that were never saved and are older than a day."""
    cutoff = time.time() - 24 * 3600
    for f in TMP.iterdir():
        if f.is_file() and f.stat().st_mtime < cutoff:
            f.unlink()


def load_model_in_background():
    try:
        with LOCK:
            predict_one.load_model()
        MODEL["state"] = "ready"
    except Exception as e:
        MODEL["state"] = "error"
        MODEL["error"] = str(e)


# ---------- optional AI summary (Google Gemini API) ----------
# The key is read from the GEMINI_API_KEY environment variable or gemini_key.txt.
# NEVER write the key in this file, and add gemini_key.txt to .gitignore if using Git.
# FREE-TIER WARNING: Google may use content sent through the free (unpaid) API to improve its products,
# and people may read it. So by default only numbers are sent, never the photo.
AI_MODEL = "gemini-3.5-flash-lite"     # check the current model name in Google AI Studio
AI_SEND_IMAGE = False                  # True = also send the overlay photo (read the warning first)
AI_URL = "https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"


def get_key():
    """Key from the GEMINI_API_KEY variable, or else from the file gemini_key.txt next to app.py."""
    key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not key and Path("gemini_key.txt").exists():
        key = Path("gemini_key.txt").read_text(encoding="utf-8").strip()
    return key


def ai_summary(found, image_path=None):
    """Ask the Gemini API for a short paragraph. Raises RuntimeError with a plain message on any problem."""
    key = get_key()
    if not key:
        raise RuntimeError("No API key. Set the GEMINI_API_KEY environment variable and restart the app.")
    prompt = (
        "Write ONE short paragraph (at most 110 words) for a corrosion inspection report, with three parts, "
        "each starting with its label: 'Summary:', 'Observation:' and 'Suggested next check:'. "
        "Use ONLY the measurements below. Do not state causes, depth, remaining life or safety conclusions, "
        "and do not add any fact that is not listed. If the severity is 'none', say only that no significant "
        "corrosion was detected: do not mention locations or patches. "
        "The suggested next check must be generic, such as inspecting the marked area manually, never a repair "
        "or safety instruction. End by saying the result needs human review.\n\n"
        f"Corroded share of the visible surface: {found['percent']}%\n"
        f"Separate patches: {found['patches']}\n"
        f"Largest patch: {found['largest_percent']}% of the image\n"
        f"Main location: {', '.join(found['locations']) or 'spread across the image'}\n"
        f"Indicative severity: {found['severity']}\n")
    parts = [{"text": prompt}]
    if AI_SEND_IMAGE and image_path:
        encoded = base64.b64encode(Path(image_path).read_bytes()).decode()
        parts.insert(0, {"inline_data": {"mime_type": "image/jpeg", "data": encoded}})
    body = json.dumps({"contents": [{"parts": parts}],
                       "generationConfig": {"temperature": 0.2, "maxOutputTokens": 500}}).encode()
    request_ = urllib.request.Request(AI_URL.format(model=AI_MODEL), data=body, method="POST",
                                      headers={"Content-Type": "application/json", "x-goog-api-key": key})
    try:
        with urllib.request.urlopen(request_, timeout=30) as response:
            data = json.load(response)
    except urllib.error.HTTPError as e:
        hint = " The free limit may be used up, try again later." if e.code == 429 else ""
        raise RuntimeError(f"The AI service answered with error {e.code}.{hint}")
    except Exception:
        raise RuntimeError("Could not reach the AI service. Check the internet connection.")
    try:
        text = "".join(p.get("text", "") for p in data["candidates"][0]["content"]["parts"]).strip()
    except (KeyError, IndexError, TypeError):
        text = ""
    if not text:
        raise RuntimeError("The AI service returned no text.")
    return text


def ai_opinion(image_path):
    """Ask Gemini to look at the photo itself. Shown as a separate opinion, never merged into the measurements."""
    key = get_key()
    if not key:
        raise RuntimeError("No API key is set in this terminal (GEMINI_API_KEY).")
    mime = "image/png" if Path(image_path).suffix.lower() == ".png" else "image/jpeg"
    prompt = (
        "This is a photo from an industrial tank inspection. In at most 60 words, say whether you see visible "
        "signs of rust or corrosion, roughly where in the image, and how sure you are. Describe only what is "
        "visible. Give no percentages, causes, depth, remaining life or safety conclusions. "
        "Use cautious wording such as 'appears' or 'possible'; never use words like severe, extremely or certain. "
        "If the picture is too dark or blurry to tell, say so."
    )
    encoded = base64.b64encode(Path(image_path).read_bytes()).decode()
    parts = [{"inline_data": {"mime_type": mime, "data": encoded}}, {"text": prompt}]
    body = json.dumps({"contents": [{"parts": parts}],
                       "generationConfig": {"temperature": 0.2, "maxOutputTokens": 300}}).encode()
    request_ = urllib.request.Request(AI_URL.format(model=AI_MODEL), data=body, method="POST",
                                      headers={"Content-Type": "application/json", "x-goog-api-key": key})
    try:
        with urllib.request.urlopen(request_, timeout=60) as response:
            data = json.loads(response.read().decode())
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"The AI service answered with error {e.code}.")
    except (urllib.error.URLError, TimeoutError):
        raise RuntimeError("Could not reach the AI service. Check the internet connection.")
    except (KeyError, IndexError):
        raise RuntimeError("The AI service sent an empty answer.")


# ---------- report summary and CSV export ----------

def bands_text():
    """The severity bands, written out so the report shows exactly which limits were used."""
    parts = [f"under {NO_CORROSION_BELOW:g}%: none"]
    start = NO_CORROSION_BELOW
    for limit, name in SEVERITY_BANDS:
        parts.append(f"{start:g}% to under {limit:g}%: {name}")
        start = limit
    parts.append(f"{start:g}% and above: high")
    return "; ".join(parts)


def is_problem(r):
    """Corrosion was detected and the inspection was not rejected."""
    return r.get("severity") in ("low", "medium", "high") and r.get("review_status") != "rejected"


def summarise(rows):
    """Counts by severity, and one line per zone (rows must be in saved order)."""
    severity = {"none": 0, "low": 0, "medium": 0, "high": 0}
    by_zone = {}
    problems = {}
    for r in rows:
        if r.get("severity") in severity:
            severity[r["severity"]] += 1
        by_zone.setdefault(r["zone"], []).append(r["corrosion_percent"])
        if is_problem(r):
            counts = problems.setdefault(r["zone"], {"open": 0, "resolved": 0})
            counts["resolved" if r.get("resolved_at") else "open"] += 1
    zones = [{"zone": z, "count": len(v), "average": round(sum(v) / len(v), 1),
              "first": v[0], "latest": v[-1], "change": round(v[-1] - v[0], 1),
              "open": problems.get(z, {}).get("open", 0), "resolved": problems.get(z, {}).get("resolved", 0)}
             for z, v in sorted(by_zone.items())]
    return {"severity": severity, "zones": zones,
            "open": sum(c["open"] for c in problems.values()),
            "resolved": sum(c["resolved"] for c in problems.values())}


def csv_safe(value):
    """Stop spreadsheet programs from running text that starts with = + - @ as a formula."""
    text = "" if value is None else str(value)
    return "'" + text if text[:1] in ("=", "+", "-", "@", "\t", "\r") else text


@app.route("/export.csv")
def export_csv():
    zone = request.args.get("zone", "").strip()
    sql = "SELECT * FROM inspections" + (" WHERE zone=?" if zone else "") + " ORDER BY id"
    rows = [present(r) for r in fetch(sql, (zone,) if zone else ())]
    columns = ["code", "date", "time", "zone", "corrosion_percent", "severity", "review_status",
               "review_comment", "notes", "findings", "model", "distance_cm", "robot_mode", "run_id", "resolved_at", "resolved_note"]
    out = io.StringIO()
    writer = csv.writer(out)
    writer.writerow(columns)
    for r in rows:
        writer.writerow([csv_safe(r.get(c)) for c in columns])
    return Response("\ufeff" + out.getvalue(), mimetype="text/csv",
                    headers={"Content-Disposition": "attachment; filename=inspections.csv"})


# ---------- pages and files ----------

@app.route("/")
def index():
    return render_template("index.html")


@app.route("/overview")
def overview():
    rows = [present(r) for r in fetch("SELECT * FROM inspections ORDER BY id")]
    counts = {s: sum(1 for r in rows if r["review_status"] == s) for s in REVIEW_STATES}
    summary = summarise(rows)
    top = max([z["average"] for z in summary["zones"]] or [1]) or 1   # longest bar = highest average
    return render_template("overview.html", counts=counts, summary=summary, total=len(rows),
                           bands=bands_text(), model=model_name(), top=top)


@app.route("/files/<path:name>")
def files(name):
    if name.split("/")[0] not in PUBLIC_FOLDERS:
        abort(404)
    return send_from_directory(DATA, name)


@app.route("/report")
def report():
    where, args = [], []
    row_id = request.args.get("id", type=int)
    zone = request.args.get("zone", "").strip()
    if row_id:
        where.append("id=?")
        args.append(row_id)
    if zone:
        where.append("zone=?")
        args.append(zone)
    run_id = request.args.get("run", type=int)
    if run_id:
        where.append("run_id=?")
        args.append(str(run_id))
    sql = "SELECT * FROM inspections" + (" WHERE " + " AND ".join(where) if where else "")
    rows = [present(r) for r in fetch(sql + " ORDER BY id", args)]
    counts = {s: sum(1 for r in rows if r["review_status"] == s) for s in REVIEW_STATES}
    return render_template("report.html", rows=rows, counts=counts, model=model_name(),
                           generated=datetime.now().strftime("%Y-%m-%d %H:%M"),
                           summary=summarise(rows), bands=bands_text(), zone=zone)


# ---------- robot ----------
def init_log():
    run("""CREATE TABLE IF NOT EXISTS robot_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        date TEXT, time TEXT, kind TEXT, cmd TEXT, distance_cm TEXT, mode TEXT, detail TEXT)""")


def log_event(kind, cmd, distance, detail=""):
    now = datetime.now()
    run("INSERT INTO robot_log (date, time, kind, cmd, distance_cm, mode, detail) VALUES (?,?,?,?,?,?,?)",
        (now.strftime("%Y-%m-%d"), now.strftime("%H:%M:%S"), kind, cmd,
         "" if distance is None else str(distance), robot.MODE, detail))


robot.on_event = log_event


@app.route("/api/robot-log")
def api_robot_log():
    return jsonify(fetch("SELECT * FROM robot_log ORDER BY id DESC LIMIT 10"))


@app.route("/robot-log.csv")
def robot_log_csv():
    columns = ["date", "time", "kind", "cmd", "distance_cm", "mode", "detail"]
    out = io.StringIO()
    writer = csv.writer(out)
    writer.writerow(columns)
    for r in fetch("SELECT * FROM robot_log ORDER BY id"):
        writer.writerow([csv_safe(r.get(c)) for c in columns])
    return Response("\ufeff" + out.getvalue(), mimetype="text/csv",
                    headers={"Content-Disposition": "attachment; filename=robot_log.csv"})


@app.route("/api/status")
def api_status():
    return jsonify({"robot": robot.status(), "model": MODEL})


@app.route("/api/command", methods=["POST"])
def api_command():
    cmd = (request.get_json(silent=True) or {}).get("cmd", "")
    try:
        return jsonify(robot.send_command(cmd))
    except ValueError as e:
        return jsonify({"ok": False, "error": str(e)}), 400
    except Exception as e:
        return jsonify({"ok": False, "error": f"Robot error: {e}"}), 500


# ---------- analysis ----------

@app.route("/api/analyze", methods=["POST"])
def api_analyze():
    upload = request.files.get("image")
    if upload is None:
        return jsonify({"error": "No image received."}), 400
    img = cv2.imdecode(np.frombuffer(upload.read(), np.uint8), cv2.IMREAD_COLOR)
    if img is None:
        return jsonify({"error": "That file is not a readable image (use JPG or PNG)."}), 400
    if MODEL["state"] == "error":
        return jsonify({"error": "The model failed to load: " + MODEL["error"]}), 500

    sharpness, brightness = image_quality(img)
    quality = {"sharpness": round(sharpness, 1), "brightness": round(brightness, 1)}
    if get_setting("quality_check"):
        reasons = []
        if sharpness < MIN_SHARPNESS:
            reasons.append("too blurry")
        if brightness < MIN_BRIGHTNESS:
            reasons.append("too dark")
        if reasons:
            return jsonify({"error": "Image is " + " and ".join(reasons)
                                     + ". Please retake the photo (hold still, add light).",
                                                        "rejected": True, "quality": quality}), 422

    token = uuid.uuid4().hex[:12]
    src = TMP / f"{token}.jpg"
    cv2.imwrite(str(src), img, [cv2.IMWRITE_JPEG_QUALITY, 95])   # the original is what gets saved
    enhanced = get_setting("enhance_dark") and brightness < DARK_BELOW
    use = src
    if enhanced:
        use = TMP / f"{token}_enh.jpg"
        cv2.imwrite(str(use), enhance_dark(img), [cv2.IMWRITE_JPEG_QUALITY, 95])
    t0 = time.perf_counter()
    try:
        with LOCK:
            result = predict_one.analyze_image(use)
    except Exception as e:
        src.unlink(missing_ok=True)
        use.unlink(missing_ok=True)
        return jsonify({"error": f"Analysis failed: {e}"}), 500
    if enhanced:
        use.unlink(missing_ok=True)
    seconds = time.perf_counter() - t0

    cv2.imwrite(str(TMP / f"{token}_overlay.jpg"), result["overlay"], [cv2.IMWRITE_JPEG_QUALITY, 90])
    cv2.imwrite(str(TMP / f"{token}_mask.png"), result["mask"])
    findings = describe_mask(result["mask"])
    return jsonify({
        "token": token,
        "corrosion_ratio": result["corrosion_ratio"],
        "corrosion_percent": round(100 * result["corrosion_ratio"], 1),
        "seconds": round(seconds, 2),
        "quality": quality,
        "enhanced": enhanced,
        "findings": findings,
        "image_url": f"/files/tmp/{token}.jpg",
        "overlay_url": f"/files/tmp/{token}_overlay.jpg",
    })


# ---------- inspections ----------

def init_runs():
    run("""CREATE TABLE IF NOT EXISTS runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT, started TEXT, ended TEXT DEFAULT '')""")


def active_run():
    rows = fetch("SELECT * FROM runs WHERE ended='' ORDER BY id DESC LIMIT 1")
    return rows[0] if rows else None


def run_name(run_id):
    rows = fetch("SELECT name FROM runs WHERE id=?", (run_id,))
    return rows[0]["name"] if rows else ""


app.jinja_env.globals["run_name"] = run_name


@app.route("/resolved")
def resolved_page():
    rows = [present(r) for r in fetch("SELECT * FROM inspections ORDER BY id DESC")]
    problems = [r for r in rows if is_problem(r)]
    open_cases = [r for r in problems if not r.get("resolved_at")]
    resolved = sorted((r for r in problems if r.get("resolved_at")),
                      key=lambda r: r["resolved_at"], reverse=True)
    return render_template("resolved.html", open_cases=open_cases, resolved=resolved)


@app.route("/runs")
def runs_page():
    items = fetch("SELECT * FROM runs ORDER BY id DESC")
    for r in items:
        rows = fetch("SELECT corrosion_ratio, review_status FROM inspections WHERE run_id=?", (str(r["id"]),))
        r["count"] = len(rows)
        r["average"] = round(100 * sum(x["corrosion_ratio"] for x in rows) / len(rows), 1) if rows else None
        r["highest"] = round(100 * max(x["corrosion_ratio"] for x in rows), 1) if rows else None
        for state in REVIEW_STATES:
            r[state] = sum(1 for x in rows if x["review_status"] == state)
    return render_template("runs.html", runs=items, model=model_name())


@app.route("/runs/end", methods=["POST"])
def runs_end():
    if active_run():
        run("UPDATE runs SET ended=? WHERE ended=''", (datetime.now().strftime("%Y-%m-%d %H:%M:%S"),))
    return redirect(url_for("runs_page"))


SETTINGS_DEFAULTS = {"quality_check": QUALITY_CHECK, "enhance_dark": ENHANCE_DARK}


def init_settings():
    run("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)")


def get_setting(key):
    rows = fetch("SELECT value FROM settings WHERE key=?", (key,))
    return rows[0]["value"] == "1" if rows else SETTINGS_DEFAULTS[key]


@app.route("/api/settings", methods=["GET", "POST"])
def api_settings():
    if request.method == "POST":
        body = request.get_json(silent=True) or {}
        for key in SETTINGS_DEFAULTS:
            if key in body:
                run("INSERT OR REPLACE INTO settings (key, value) VALUES (?,?)", (key, "1" if body[key] else "0"))
    return jsonify({key: get_setting(key) for key in SETTINGS_DEFAULTS})


@app.route("/api/inspections/<int:row_id>/resolve", methods=["POST"])
def api_resolve(row_id):
    rows = fetch("SELECT * FROM inspections WHERE id=?", (row_id,))
    if not rows:
        return jsonify({"error": "Inspection not found."}), 404
    body = request.get_json(silent=True) or {}
    if body.get("resolved"):
        if not is_problem(present(rows[0])):
            return jsonify({"error": "Only an inspection with detected corrosion that was not rejected can be marked resolved."}), 400
        note = str(body.get("note", "")).strip()[:500]
        run("UPDATE inspections SET resolved_at=?, resolved_note=? WHERE id=?",
            (datetime.now().strftime("%Y-%m-%d %H:%M"), note, row_id))
    else:
        run("UPDATE inspections SET resolved_at='', resolved_note='' WHERE id=?", (row_id,))
    return jsonify(present(fetch("SELECT * FROM inspections WHERE id=?", (row_id,))[0]))


@app.route("/api/runs")
def api_runs():
    return jsonify(fetch("""SELECT r.id, r.name, r.started, r.ended,
        (SELECT COUNT(*) FROM inspections i WHERE i.run_id = CAST(r.id AS TEXT)) AS count
        FROM runs r ORDER BY r.id DESC LIMIT 50"""))


@app.after_request
def no_cache_for_api(response):
    if request.path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-store"
    return response


@app.route("/api/run")
def api_run():
    current_run = active_run()
    count = 0
    if current_run:
        count = fetch("SELECT COUNT(*) AS n FROM inspections WHERE run_id=?", (str(current_run["id"]),))[0]["n"]
    return jsonify({"run": current_run, "count": count})


@app.route("/api/run/start", methods=["POST"])
def api_run_start():
    name = str((request.get_json(silent=True) or {}).get("name", "")).strip()[:60]
    if not name:
        return jsonify({"error": "Enter a name for the run."}), 400
    if active_run():
        return jsonify({"error": "A run is already active. End it first."}), 409
    run("INSERT INTO runs (name, started) VALUES (?,?)", (name, datetime.now().strftime("%Y-%m-%d %H:%M:%S")))
    return jsonify({"ok": True})


@app.route("/api/run/end", methods=["POST"])
def api_run_end():
    if not active_run():
        return jsonify({"error": "No run is active."}), 400
    run("UPDATE runs SET ended=? WHERE ended=''", (datetime.now().strftime("%Y-%m-%d %H:%M:%S"),))
    return jsonify({"ok": True})


@app.route("/api/inspections", methods=["GET"])
def api_list():
    return jsonify([present(r) for r in fetch("SELECT * FROM inspections ORDER BY id DESC LIMIT 200")])


@app.route("/api/inspections", methods=["POST"])
def api_save():
    body = request.get_json(silent=True) or {}
    token = str(body.get("token", ""))
    zone = str(body.get("zone", "")).strip()[:40]
    notes = str(body.get("notes", "")).strip()[:2000]

    if not TOKEN_RE.match(token):
        return jsonify({"error": "Capture and analyse an image first."}), 400
    if not zone:
        return jsonify({"error": "Enter a zone name (for example A or B)."}), 400

    tmp = {"image": TMP / f"{token}.jpg", "overlay": TMP / f"{token}_overlay.jpg",
           "mask": TMP / f"{token}_mask.png"}
    if not all(p.exists() for p in tmp.values()):
        return jsonify({"error": "This analysis is no longer available. Capture it again."}), 400

    mask = cv2.imread(str(tmp["mask"]), cv2.IMREAD_GRAYSCALE)
    ratio = float((mask > 0).mean())    # recomputed here, never trusted from the browser
    findings = describe_mask(mask)
    try:
        robot_now = robot.status()
    except Exception:
        robot_now = {}                  # a robot problem must never block saving an inspection
    distance = robot_now.get("distance_cm")
    now = datetime.now()
    row_id = run("""INSERT INTO inspections
        (date, time, zone, notes, corrosion_ratio, model, findings, severity,
         distance_cm, robot_mode, image_file, overlay_file, mask_file)
        VALUES (?,?,?,?,?,?,?,?,?,?,'','','')""",
                 (now.strftime("%Y-%m-%d"), now.strftime("%H:%M:%S"), zone, notes, ratio, model_name(),
                  findings["text"], findings["severity"],
                  "" if distance is None else str(distance), robot_now.get("mode", "")))
    code = f"INSP-{row_id:04d}"
    names = {"image_file": f"images/{code}.jpg",
             "overlay_file": f"results/{code}_overlay.jpg",
             "mask_file": f"results/{code}_mask.png"}
    try:
        shutil.move(str(tmp["image"]), DATA / names["image_file"])
        shutil.move(str(tmp["overlay"]), DATA / names["overlay_file"])
        shutil.move(str(tmp["mask"]), DATA / names["mask_file"])
    except Exception as e:
        run("DELETE FROM inspections WHERE id=?", (row_id,))
        return jsonify({"error": f"Could not save the files: {e}"}), 500
    run("UPDATE inspections SET code=?, image_file=?, overlay_file=?, mask_file=? WHERE id=?",
        (code, names["image_file"], names["overlay_file"], names["mask_file"], row_id))
    current_run = active_run()
    if current_run:
        run("UPDATE inspections SET run_id=? WHERE id=?", (str(current_run["id"]), row_id))
    return jsonify(present(fetch("SELECT * FROM inspections WHERE id=?", (row_id,))[0]))


@app.route("/api/inspections/<int:row_id>/ai-summary", methods=["POST"])
def api_ai_summary(row_id):
    rows = fetch("SELECT * FROM inspections WHERE id=?", (row_id,))
    if not rows:
        return jsonify({"error": "Inspection not found."}), 404
    row = rows[0]
    mask = cv2.imread(str(DATA / row["mask_file"]), cv2.IMREAD_GRAYSCALE)
    if mask is None:
        return jsonify({"error": "The saved mask file is missing."}), 500
    try:
        text = ai_summary(describe_mask(mask), DATA / row["overlay_file"])
    except RuntimeError as e:
        return jsonify({"error": str(e)}), 502
    run("UPDATE inspections SET ai_summary=? WHERE id=?", (text, row_id))
    return jsonify({"ai_summary": text})


@app.route("/api/inspections/<int:row_id>/ai-opinion", methods=["POST"])
def api_ai_opinion(row_id):
    rows = fetch("SELECT * FROM inspections WHERE id=?", (row_id,))
    if not rows:
        return jsonify({"error": "Inspection not found."}), 404
    try:
        text = ai_opinion(DATA / rows[0]["image_file"])
    except RuntimeError as e:
        return jsonify({"error": str(e)}), 502
    run("UPDATE inspections SET ai_opinion=? WHERE id=?", (text, row_id))
    return jsonify({"ai_opinion": text})


@app.route("/api/inspections/<int:row_id>/review", methods=["POST"])
def api_review(row_id):
    body = request.get_json(silent=True) or {}
    status = body.get("status")
    if status not in REVIEW_STATES:
        return jsonify({"error": "Status must be pending, accepted or rejected."}), 400
    if not fetch("SELECT id FROM inspections WHERE id=?", (row_id,)):
        return jsonify({"error": "Inspection not found."}), 404
    comment = str(body.get("comment", "")).strip()[:1000]
    run("UPDATE inspections SET review_status=?, review_comment=?, reviewed_at=? WHERE id=?",
        (status, comment, datetime.now().strftime("%Y-%m-%d %H:%M"), row_id))
    return jsonify(present(fetch("SELECT * FROM inspections WHERE id=?", (row_id,))[0]))


init_db()
init_log()
init_runs()
init_settings()
clean_tmp()
threading.Thread(target=load_model_in_background, daemon=True).start()

if __name__ == "__main__":
    app.run(host="127.0.0.1", port=5000, debug=False)