"""Robot connection. Two modes:

  "mock"  - nothing moves; a SIMULATED distance sensor reacts to the commands, so the page can be built and demoed.
  "esp32" - talks to the ESP32 over Wi-Fi (HTTP). The address and paths below are PLACEHOLDERS:
            agree them with the hardware students, then edit only the settings block.

app.py and the web page use only two things from this file:
    send_command(cmd)   and   status()
"""
import json
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime

# ---------- settings (edit these) ----------
MODE = "mock"                          # "mock" or "esp32"
ESP32_URL = "http://192.168.4.1"       # PLACEHOLDER: ask the hardware students for the real address
STATUS_PATH = "/status"                # PLACEHOLDER: expected to answer JSON like {"distance_cm": 42}
MOVE_PATH = "/move"                    # PLACEHOLDER: called as /move?dir=forward&speed=150
DEFAULT_SPEED = 150                    # PLACEHOLDER: units not agreed yet, do not rely on it
TIMEOUT_S = 1.5                        # how long to wait for the ESP32 before giving up

WARN_DISTANCE_CM = 30                  # at or below this the page shows a warning
STOP_DISTANCE_CM = 15                  # at or below this "forward" is refused by the software
BLOCK_WHEN_UNKNOWN = False             # True = also refuse "forward" when no distance is available
# -------------------------------------------

VALID_COMMANDS = ("forward", "back", "left", "right", "stop")

_last = {"cmd": None, "time": None}
_sim = {"distance": 80.0}              # simulated distance, mock mode only

on_event = None                        # app.py sets this to write the run log: on_event(kind, cmd, distance, detail)
_notified = {"key": None, "t": 0.0}


def _notify(kind, cmd, distance, detail=""):
    """Tell app.py what happened. Repeats of a held movement command are skipped, so the log stays readable."""
    if on_event is None:
        return
    key = (kind, cmd)
    now = time.monotonic()
    repeat = key == _notified["key"] and now - _notified["t"] < 2.0 and kind == "command" and cmd != "stop"
    _notified["t"] = now
    if repeat:
        return
    _notified["key"] = key
    try:
        on_event(kind, cmd, distance, detail)
    except Exception as e:             # logging must never stop the robot
        print(f"[robot] log error: {e}")


def _now():
    return datetime.now().strftime("%H:%M:%S")


def _get_json(path, params=None):
    url = ESP32_URL.rstrip("/") + path
    if params:
        url += "?" + urllib.parse.urlencode(params)
    with urllib.request.urlopen(url, timeout=TIMEOUT_S) as response:
        return json.loads(response.read().decode("utf-8"))


def distance_state(distance):
    """'unknown', 'ok', 'warning' or 'stop' for a distance in cm."""
    if distance is None:
        return "unknown"
    if distance <= STOP_DISTANCE_CM:
        return "stop"
    if distance <= WARN_DISTANCE_CM:
        return "warning"
    return "ok"


def _read_distance():
    """Distance in cm, or None when it is not available."""
    if MODE == "mock":
        return round(_sim["distance"], 1)
    try:
        value = _get_json(STATUS_PATH).get("distance_cm")
        return float(value) if value is not None else None
    except (urllib.error.URLError, TimeoutError, ValueError, OSError):
        return None


def send_command(cmd):
    """Send one movement command. Raises ValueError for an unknown or refused command."""
    if cmd not in VALID_COMMANDS:
        raise ValueError(f"Unknown command: {cmd}")

    distance = None
    if cmd == "forward":
        distance = _read_distance()
        if distance is None and BLOCK_WHEN_UNKNOWN:
            _notify("refused", cmd, None, "no distance reading")
            raise ValueError("Forward refused: no distance reading available.")
        if distance is not None and distance <= STOP_DISTANCE_CM:
            message = f"Forward refused: obstacle at {distance} cm (limit {STOP_DISTANCE_CM} cm)."
            _notify("refused", cmd, distance, message)
            raise ValueError(message)
    elif MODE == "mock":
        distance = _read_distance()

    if MODE == "mock":
        if cmd == "forward":
            _sim["distance"] = max(5.0, _sim["distance"] - 10)
        elif cmd == "back":
            _sim["distance"] = min(150.0, _sim["distance"] + 10)
        print(f"[robot:mock] command: {cmd}")
    else:
        try:
            _get_json(MOVE_PATH, {"dir": cmd, "speed": DEFAULT_SPEED})
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            _notify("error", cmd, distance, str(e))
            raise RuntimeError(f"Could not reach the robot at {ESP32_URL}: {e}")

    _last["cmd"] = cmd
    _last["time"] = _now()
    _notify("command", cmd, distance)
    return {"ok": True, "cmd": cmd, "mode": MODE}


def status():
    """State shown on the page: connection, last command and the distance reading."""
    distance = _read_distance()
    if MODE == "mock":
        connected = False              # a simulation is never a real connection
    else:
        connected = distance is not None
    return {"connected": connected, "mode": MODE, "simulated": MODE == "mock",
            "last_command": _last["cmd"], "last_time": _last["time"],
            "distance_cm": distance, "distance_state": distance_state(distance),
            "warn_cm": WARN_DISTANCE_CM, "stop_cm": STOP_DISTANCE_CM}