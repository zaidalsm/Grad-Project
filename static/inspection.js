// Inspection console. Talks only to the Flask API in app.py; no external libraries.
const $ = id => document.getElementById(id);
const reviewStates = ["pending", "accepted", "rejected"];
let stream = null;
let token = null;
let items = [];
let current = null;
let statusFilter = "";
let lastFindings = null;

// Severity limits in percent. Keep these in step with NO_CORROSION_BELOW and SEVERITY_BANDS in app.py.
// They only place the marker on the scale; the severity word itself always comes from the server.
const BAND_LIMITS = [0.5, 5, 20, 100];
const SEVERITIES = ["none", "low", "medium", "high"];
const SEV_LABEL = {none: "No significant corrosion", low: "Low", medium: "Medium", high: "High"};

function severityOf(percent) {
  for (let i = 0; i < 3; i++) if (percent < BAND_LIMITS[i]) return SEVERITIES[i];
  return "high";
}

function scalePosition(percent) {
  // each band gets a quarter of the scale, the value is placed inside its band
  let start = 0;
  for (let i = 0; i < 4; i++) {
    const end = BAND_LIMITS[i];
    if (percent < end || i === 3) {
      const inside = Math.max(0, Math.min(1, (percent - start) / (end - start)));
      return (i + inside) * 25;
    }
    start = end;
  }
  return 100;
}

function setMsg(el, message, state = "") {
  el.textContent = message;
  el.className = ["msg", el.id === "listMsg" ? "list-message" : "", state].filter(Boolean).join(" ");
}

async function api(url, options) {
  const response = await fetch(url, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || (response.status === 413 ? "The photo is larger than the 30 MB upload limit." : "Server error " + response.status));
  }
  return data;
}

const postJson = (url, body) => api(url, {
  method: "POST",
  headers: {"Content-Type": "application/json"},
  body: JSON.stringify(body),
});

function setStatus(id, label, state = "", detail = "") {
  const pill = $(id);
  const text = pill.querySelector("span");
  if (text.textContent !== label) text.textContent = label;
  pill.className = "pill " + state;
  pill.title = detail;
}

// ---------- robot status, distance and log ----------

async function refreshLog() {
  try {
    const rows = await api("/api/robot-log");
    const list = $("logList");
    const fragment = document.createDocumentFragment();
    if (!rows.length) {
      const empty = document.createElement("li");
      empty.textContent = "No activity yet.";
      fragment.appendChild(empty);
    }
    for (const r of rows) {
      const li = document.createElement("li");
      li.className = r.kind;
      li.textContent = r.time + "  " + r.cmd.padEnd(7) + (r.kind !== "command" ? " " + r.kind : "")
        + (r.distance_cm ? "  " + r.distance_cm + " cm" : "");
      li.title = r.detail || "";
      fragment.appendChild(li);
    }
    list.replaceChildren(fragment);
  } catch {
    // the status pill already shows server problems
  }
}

const RULER_MAX_CM = 150;

function placeLimits(robot) {
  // the stop and warning zones come from robot.py (STOP_DISTANCE_CM, WARN_DISTANCE_CM)
  const stop = Number(robot.stop_cm) || 15;
  const warn = Number(robot.warn_cm) || 30;
  const pct = cm => Math.min(100, cm / RULER_MAX_CM * 100) + "%";
  $("zoneStop").style.width = pct(stop);
  $("zoneWarn").style.left = pct(stop);
  $("zoneWarn").style.width = Math.max(0, Math.min(100, (warn - stop) / RULER_MAX_CM * 100)) + "%";
  $("tickStop").style.left = pct(stop);
  $("tickStop").textContent = stop;
  $("tickWarn").style.left = pct(warn);
  $("tickWarn").textContent = warn;
}

function showDistance(robot) {
  placeLimits(robot);
  const d = robot.distance_cm;
  $("distBox").className = "distance " + (robot.distance_state || "unknown");
  if (d === null || d === undefined) {
    $("distValue").textContent = "--";
    $("distFill").style.width = "0%";
    $("distNote").textContent = "No distance reading from the robot.";
    return;
  }
  $("distValue").textContent = d.toFixed(1) + " cm";
  $("distFill").style.width = Math.max(1, Math.min(100, d / RULER_MAX_CM * 100)) + "%";
  const notes = {ok: "Clear ahead.", warning: "Obstacle close. Slow down.", stop: "Too close. Forward is blocked."};
  $("distNote").textContent = (notes[robot.distance_state] || "") + (robot.simulated ? " Simulated value, there is no real sensor." : "");
}

async function refreshStatus() {
  try {
    const {robot, model} = await api("/api/status");
    const robotLabel = robot.connected ? "connected" : robot.mode === "mock" ? "simulation" : "disconnected";
    setStatus("robotPill", "Robot: " + robotLabel, robot.connected ? "ok" : robot.mode === "mock" ? "sim" : "bad");
    setStatus("modelPill", "Model: " + model.state,
      model.state === "ready" ? "ok" : model.state === "error" ? "bad" : "wait", model.error || "");
    $("mockBanner").hidden = robot.mode !== "mock";
    $("lastCmd").textContent = robot.last_command
      ? "Last command: " + robot.last_command + " at " + robot.last_time
      : "No commands sent yet.";
    showDistance(robot);
    refreshLog();
    refreshRun();
  } catch {
    setStatus("robotPill", "Server unreachable", "bad");
    setStatus("modelPill", "Model: unavailable", "bad");
  }
}

// ---------- hold-to-move, keyboard control and automatic stop ----------
let holdCmd = null;       // the movement command currently held down
let holdTimer = null;     // repeats the command while it is held

function markHeld(cmd) {
  document.querySelectorAll("[data-cmd]").forEach(b => b.classList.toggle("held", b.dataset.cmd === cmd));
}

async function sendCommand(cmd) {
  try {
    const result = await postJson("/api/command", {cmd: cmd});
    setMsg($("cmdMsg"), "Sent: " + result.cmd + " (" + result.mode + ")", "ok");
    return true;
  } catch (error) {
    setMsg($("cmdMsg"), error.message, "err");
    return false;
  } finally {
    refreshStatus();
  }
}

function endHold(sendStop) {
  clearInterval(holdTimer);
  holdTimer = null;
  const wasHolding = holdCmd !== null;
  holdCmd = null;
  markHeld(null);
  if (sendStop && wasHolding) sendCommand("stop");
}

async function beginHold(cmd) {
  endHold(false);
  if (cmd === "stop") {
    markHeld("stop");
    setTimeout(() => { if (holdCmd === null) markHeld(null); }, 180);
    await sendCommand("stop");
    return;
  }
  holdCmd = cmd;
  markHeld(cmd);
  const ok = await sendCommand(cmd);
  if (holdCmd !== cmd) return;                         // released while waiting
  if (!ok) { holdCmd = null; markHeld(null); return; } // refused or failed: nothing to hold
  holdTimer = setInterval(async () => {                // the robot stops by itself if the repeats stop
    if (holdCmd !== cmd) return;
    const again = await sendCommand(cmd);
    if (!again && holdCmd === cmd) endHold(true);
  }, 500);
}

document.querySelectorAll("[data-cmd]").forEach(button => {
  button.addEventListener("pointerdown", event => {
    if (event.button !== 0) return;
    button.setPointerCapture?.(event.pointerId);
    beginHold(button.dataset.cmd);
  });
  for (const name of ["pointerup", "pointercancel", "lostpointercapture"]) {
    button.addEventListener(name, () => endHold(true));
  }
  button.addEventListener("keydown", event => {   // Enter on a focused button acts like a tap
    if (event.key === "Enter") { event.preventDefault(); event.stopPropagation(); beginHold(button.dataset.cmd); setTimeout(() => endHold(true), 400); }
  });
  button.addEventListener("contextmenu", event => event.preventDefault());
});

const KEY_COMMANDS = {w: "forward", arrowup: "forward", s: "back", arrowdown: "back",
                      a: "left", arrowleft: "left", d: "right", arrowright: "right"};

document.addEventListener("keydown", event => {
  if (event.repeat || event.ctrlKey || event.metaKey || event.altKey) return;
  if (event.target.closest("input, textarea, select") || $("dlg").open) return;
  const key = event.key.toLowerCase();
  if (key === " ") { event.preventDefault(); endHold(false); beginHold("stop"); return; }
  const cmd = KEY_COMMANDS[key];
  if (!cmd) return;
  event.preventDefault();
  beginHold(cmd);
});

document.addEventListener("keyup", event => {
  if (KEY_COMMANDS[event.key.toLowerCase()] === holdCmd) endHold(true);
});

// Page hidden, window unfocused or page closed: stop at once.
window.addEventListener("blur", () => endHold(true));
document.addEventListener("visibilitychange", () => { if (document.hidden) endHold(true); });
window.addEventListener("pagehide", () => {
  if (holdCmd !== null) {
    navigator.sendBeacon("/api/command", new Blob([JSON.stringify({cmd: "stop"})], {type: "application/json"}));
  }
});

// ---------- the scope: camera, drop, scan, result ----------

const scope = $("scope");
const FEED_TEXT = {off: "Camera off", live: "Live camera", scan: "Analysing", result: "Result"};

function setScope(state) {
  scope.dataset.state = state;
  $("feedTag").querySelector("span").textContent = FEED_TEXT[state] || "";
  $("viewfinder").hidden = state !== "off";
  $("video").hidden = state !== "live";
  $("stillImg").hidden = state !== "scan";
  $("compare").hidden = state !== "result";
  $("clearBtn").hidden = state !== "result";
  $("gridToggleWrap").hidden = state !== "result";
}

function busy() { return $("file").disabled; }

function displayCamera(active) {
  $("camLabel").textContent = active ? "Stop camera" : "Start camera";
  $("snapBtn").disabled = !active || busy();
  if (scope.dataset.state !== "result" && scope.dataset.state !== "scan") setScope(active ? "live" : "off");
}

$("camBtn").addEventListener("click", async () => {
  if (stream) {
    stream.getTracks().forEach(track => track.stop());
    stream = null;
    $("video").srcObject = null;
    displayCamera(false);
    return;
  }
  $("camBtn").disabled = true;
  try {
    stream = await navigator.mediaDevices.getUserMedia({video: {width: {ideal: 1920}, height: {ideal: 1080}}});
    $("video").srcObject = stream;
    if (scope.dataset.state === "result") setScope("off");
    displayCamera(true);
    setMsg($("camMsg"), "");
  } catch {
    setMsg($("camMsg"), "Camera unavailable. Allow camera access in the browser, or upload a photo instead.", "err");
  } finally {
    $("camBtn").disabled = false;
  }
});

$("snapBtn").addEventListener("click", () => {
  const video = $("video");
  const canvas = $("canvas");
  if (!video.videoWidth) {
    setMsg($("camMsg"), "The camera is still starting. Try again in a moment.", "err");
    return;
  }
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  canvas.getContext("2d").drawImage(video, 0, 0);
  canvas.toBlob(blob => analyse(blob, "capture.jpg"), "image/jpeg", 0.95);
});

$("file").addEventListener("change", event => {
  const [file] = event.currentTarget.files;
  if (file) analyse(file, file.name);
  event.currentTarget.value = "";
});

// drag and drop onto the scope
let dragDepth = 0;
scope.addEventListener("dragenter", event => { if (event.dataTransfer?.types.includes("Files")) { dragDepth++; scope.classList.add("dragging"); } });
scope.addEventListener("dragleave", () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) scope.classList.remove("dragging"); });
scope.addEventListener("dragover", event => event.preventDefault());
scope.addEventListener("drop", event => {
  event.preventDefault();
  dragDepth = 0;
  scope.classList.remove("dragging");
  const file = [...(event.dataTransfer?.files || [])].find(f => f.type.startsWith("image/"));
  if (file) analyse(file, file.name);
  else setMsg($("camMsg"), "Drop an image file (JPG or PNG).", "err");
});

// paste an image from the clipboard
document.addEventListener("paste", event => {
  if (event.target.closest("input, textarea") || $("dlg").open) return;
  const item = [...(event.clipboardData?.items || [])].find(i => i.type.startsWith("image/"));
  if (item) analyse(item.getAsFile(), "pasted.png");
});

$("clearBtn").addEventListener("click", () => {
  setScope(stream ? "live" : "off");
  $("resultBox").hidden = true;
  token = null;
  setMsg($("camMsg"), "");
});

let stillUrl = null;

async function analyse(blob, name) {
  if (busy()) return;
  if (!blob) {
    setMsg($("camMsg"), "The camera snapshot could not be created.", "err");
    return;
  }
  const data = new FormData();
  data.append("image", blob, name);
  if (stillUrl) URL.revokeObjectURL(stillUrl);
  stillUrl = URL.createObjectURL(blob);
  $("stillImg").src = stillUrl;
  const before = scope.dataset.state;
  setScope("scan");
  setMsg($("camMsg"), "Analysing photo…");
  $("file").disabled = true;
  $("snapBtn").disabled = true;
  try {
    const result = await api("/api/analyze", {method: "POST", body: data});
    token = result.token;
    await Promise.all([loadImage($("origImg"), result.image_url), loadImage($("overImg"), result.overlay_url)]);
    showReading(result);
    setScope("result");
    setCompare($("compare"), 55);
    placeGrid();
    setMsg($("camMsg"), "Done in " + result.seconds + " s. Drag across the photo to compare.", "ok");
    $("saveBtn").disabled = false;
    setMsg($("saveMsg"), "");
    $("resultBox").hidden = false;
    $("resultTitle").focus({preventScroll: true});
    if (window.innerHeight < 900) $("resultBox").scrollIntoView({block: "nearest", behavior: "smooth"});
  } catch (error) {
    setScope(before === "result" ? "result" : stream ? "live" : "off");
    setMsg($("camMsg"), error.message, "err");
  } finally {
    $("file").disabled = false;
    $("snapBtn").disabled = !stream;
  }
}

function loadImage(img, src) {
  return new Promise(resolve => {
    img.onload = img.onerror = () => resolve();
    img.src = src;
  });
}

const capitalise = text => text.charAt(0).toUpperCase() + text.slice(1);

function showReading(result) {
  const f = result.findings || {};
  lastFindings = f;
  const pct = result.corrosion_percent;
  const sev = f.severity || severityOf(pct);
  $("resultBox").dataset.sev = sev;
  $("pct").textContent = pct + "%";
  $("scopeHud").dataset.sev = sev;
  $("hudPct").textContent = pct + "%";
  $("hudSev").textContent = SEV_LABEL[sev] || sev;
  $("scopeHud").title = "Go to the full reading";
  $("sevBadge").textContent = SEV_LABEL[sev] || sev;
  $("sevMark").style.left = scalePosition(pct) + "%";
  $("analysisTime").textContent = "Processed in " + result.seconds + " s";
  $("factPatches").textContent = f.patches ?? "—";
  $("factLargest").textContent = f.largest_percent !== undefined ? f.largest_percent + "%" : "—";
  $("factWhere").textContent = f.locations && f.locations.length ? capitalise(f.locations.join(" and ")) : sev === "none" ? "—" : "Spread out";
  $("findingsText").textContent = f.text || "";
  const quality = result.quality;
  $("qualityNote").textContent = quality
    ? "Image quality: sharpness " + quality.sharpness + ", brightness " + quality.brightness
      + (result.enhanced ? ". The photo was brightened before the analysis." : ".")
    : "";
}

// 3x3 grid drawn exactly over the visible part of the photo
const GRID_NAMES = ["upper left", "upper centre", "upper right", "middle left", "centre", "middle right", "lower left", "lower centre", "lower right"];

function placeGrid() {
  const grid = $("grid9");
  const img = $("origImg");
  const box = $("compare").getBoundingClientRect();
  if (!img.naturalWidth || !box.width) return;
  const scale = Math.min(box.width / img.naturalWidth, box.height / img.naturalHeight);
  const w = img.naturalWidth * scale;
  const h = img.naturalHeight * scale;
  Object.assign(grid.style, {left: (box.width - w) / 2 + "px", top: (box.height - h) / 2 + "px", width: w + "px", height: h + "px"});
  const hot = new Set((lastFindings && lastFindings.locations) || []);
  grid.replaceChildren(...GRID_NAMES.map(name => {
    const cell = document.createElement("span");
    if (hot.has(name)) { cell.className = "hot"; cell.dataset.name = name; }
    return cell;
  }));
}
window.addEventListener("resize", () => { if (scope.dataset.state === "result") placeGrid(); });
$("gridToggle").addEventListener("change", event => $("grid9").classList.toggle("off", !event.currentTarget.checked));

// compare slider (used in the scope and in the review window)
function setCompare(box, value) {
  box.style.setProperty("--pos", value + "%");
  box.querySelector(".compare-range").value = value;
}
document.querySelectorAll(".compare").forEach(box => {
  const range = box.querySelector(".compare-range");
  range.addEventListener("input", () => box.style.setProperty("--pos", range.value + "%"));
});

// ---------- save ----------

$("saveForm").addEventListener("submit", async event => {
  event.preventDefault();
  if (!token || busy()) return;
  $("saveBtn").disabled = true;
  $("file").disabled = true;
  $("snapBtn").disabled = true;
  try {
    const record = await postJson("/api/inspections", {token, zone: $("zone").value, notes: $("notes").value});
    setMsg($("saveMsg"), "Saved as " + record.code + ".", "ok");
    refreshRun();
    token = null;
    $("notes").value = "";
    loadList();
  } catch (error) {
    setMsg($("saveMsg"), error.message, "err");
  } finally {
    $("saveBtn").disabled = !token;
    $("file").disabled = false;
    $("snapBtn").disabled = !stream;
  }
});

// ---------- records ----------

function cell(row, tag, value, className = "") {
  const container = row.insertCell();
  const element = document.createElement(tag);
  if (className) element.className = className;
  element.textContent = value;
  container.append(element);
  return element;
}

function meterCell(row, item) {
  const sev = item.severity || severityOf(item.corrosion_percent);
  const container = row.insertCell();
  const meter = document.createElement("div");
  meter.className = "meter";
  meter.dataset.sev = sev;
  meter.title = "Indicative severity: " + sev;
  const value = document.createElement("b");
  value.textContent = item.corrosion_percent + "%";
  const track = document.createElement("span");
  const fill = document.createElement("i");
  fill.style.width = Math.max(2, scalePosition(item.corrosion_percent)) + "%";
  track.append(fill);
  meter.append(value, track);
  container.append(meter);
}

function renderList() {
  const zone = $("zoneFilter").value.trim().toLowerCase();
  const shown = items.filter(item =>
    (!zone || item.zone.toLowerCase() === zone || item.zone.toLowerCase().includes(zone))
    && (!statusFilter || item.review_status === statusFilter));
  const rows = document.createDocumentFragment();
  for (const item of shown) {
    const row = document.createElement("tr");
    const image = cell(row, "img", "");
    image.src = item.overlay_url;
    image.alt = "";
    image.loading = "lazy";
    cell(row, "span", item.code, "code");
    cell(row, "time", item.date + " " + item.time.slice(0, 5)).dateTime = item.date + "T" + item.time;
    cell(row, "span", item.zone);
    meterCell(row, item);
    const status = reviewStates.includes(item.review_status) ? item.review_status : "pending";
    cell(row, "span", status, "review-state st-" + status);
    const reviewButton = cell(row, "button", status === "pending" ? "Review" : "Open");
    reviewButton.className = status === "pending" ? "" : "quiet";
    reviewButton.type = "button";
    reviewButton.setAttribute("aria-label", "Review " + item.code);
    reviewButton.addEventListener("click", () => openReview(item));
    row.addEventListener("dblclick", () => openReview(item));
    rows.append(row);
  }
  $("rows").replaceChildren(rows);
  const filtered = zone || statusFilter;
  $("recordsCaption").textContent = filtered
    ? "Showing " + shown.length + " of " + items.length + " loaded inspections."
    : items.length === 200 ? "Showing the latest 200 inspections." : "Open one to review it, add a comment and accept or reject the result.";
  setMsg($("listMsg"), shown.length ? "" : filtered ? "No saved inspections match this filter." : "No saved inspections yet. Capture or upload a photo above to begin.");
}

async function loadList() {
  try {
    items = await api("/api/inspections");
    $("totalCount").textContent = items.length;
    for (const state of reviewStates) {
      $(state + "Count").textContent = items.filter(item => item.review_status === state).length;
    }
    renderList();
  } catch (error) {
    setMsg($("listMsg"), error.message, "err");
  }
}

$("zoneFilter").addEventListener("input", renderList);
document.querySelectorAll(".status-tabs .tab").forEach(tab => {
  tab.addEventListener("click", () => {
    statusFilter = tab.dataset.status;
    document.querySelectorAll(".status-tabs .tab").forEach(t => {
      t.classList.toggle("active", t === tab);
      t.setAttribute("aria-pressed", t === tab);
    });
    renderList();
  });
});
$("reportBtn").addEventListener("click", () => {
  const zone = $("zoneFilter").value.trim();
  const exact = items.find(item => item.zone.toLowerCase() === zone.toLowerCase());
  window.open("/report" + (zone ? "?zone=" + encodeURIComponent(exact ? exact.zone : zone) : ""), "_blank", "noopener");
});

// ---------- runs ----------

async function loadRuns() {
  if (document.activeElement === $("runPick")) return;
  try {
    const runs = await api("/api/runs");
    const pick = $("runPick");
    const keep = pick.value;
    const first = document.createElement("option");
    first.value = "";
    first.textContent = runs.length ? "Choose a past run" : "No runs yet";
    const options = [first];
    for (const r of runs) {
      const option = document.createElement("option");
      option.value = r.id;
      option.textContent = r.name + " (" + r.count + " saved" + (r.ended ? "" : ", active") + ") " + r.started.slice(0, 10);
      options.push(option);
    }
    pick.replaceChildren(...options);
    pick.value = keep;
  } catch {
    // server problems already show in the status pill
  }
}

$("runOpenBtn").addEventListener("click", () => {
  if (!$("runPick").value) {
    setMsg($("runMsg"), "Choose a run first.", "err");
    return;
  }
  window.open("/report?run=" + encodeURIComponent($("runPick").value), "_blank", "noopener");
});

async function refreshRun() {
  loadRuns();
  try {
    const data = await api("/api/run");
    const active = data.run;
    $("runBox").classList.toggle("active", !!active);
    $("runState").textContent = active ? active.name + ", " + data.count + " saved" : "None";
    if (document.activeElement !== $("runName")) $("runName").hidden = !!active;
    $("runStartBtn").hidden = !!active;
    $("runEndBtn").hidden = !active;
    $("runReport").hidden = !active;
    if (active) $("runReport").href = "/report?run=" + active.id;
  } catch (error) {
    $("runState").textContent = "Unknown";
    setMsg($("runMsg"), "Could not read the run state: " + error.message, "err");
  }
}

$("runStartBtn").addEventListener("click", async () => {
  try {
    await postJson("/api/run/start", {name: $("runName").value});
    $("runName").value = "";
    $("runName").blur();
    setMsg($("runMsg"), "Run started. New inspections are added to it.", "ok");
  } catch (error) {
    setMsg($("runMsg"), error.message, "err");
  }
  refreshRun();
});
$("runName").addEventListener("keydown", event => { if (event.key === "Enter") $("runStartBtn").click(); });

$("runEndBtn").addEventListener("click", async () => {
  try {
    await postJson("/api/run/end", {});
    setMsg($("runMsg"), "Run ended.", "ok");
  } catch (error) {
    setMsg($("runMsg"), error.message, "err");
  }
  refreshRun();
});

window.addEventListener("pageshow", () => refreshRun());

// ---------- review window ----------

function aiParagraph(el, label, text) {
  el.textContent = "";
  if (!text) return;
  const strong = document.createElement("b");
  strong.textContent = label + " ";
  el.append(strong, text);
}

function sendJson(url, data) {
  return api(url, {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(data)});
}

async function loadFilters() {
  try {
    const s = await api("/api/settings");
    $("optEnhance").checked = s.enhance_dark;
    $("optQuality").checked = s.quality_check;
  } catch (error) {
    // server problems already show in the status pill
  }
}

for (const [id, key] of [["optEnhance", "enhance_dark"], ["optQuality", "quality_check"]]) {
  $(id).addEventListener("change", async () => {
    try {
      await sendJson("/api/settings", {[key]: $(id).checked});
      setMsg($("filterMsg"), "Saved. It applies to the next photo.", "ok");
    } catch (error) {
      setMsg($("filterMsg"), error.message, "err");
      loadFilters();
    }
  });
}

loadFilters();

function showResolve(item) {
  const isProblem = ["low", "medium", "high"].includes(item.severity) && item.review_status !== "rejected";
  const resolved = !!item.resolved_at;
  $("dResolved").textContent = resolved
    ? "Resolved on " + item.resolved_at + (item.resolved_note ? ": " + item.resolved_note : "")
    : isProblem ? "Open problem." : "Not an open problem (no corrosion detected, or the inspection was rejected).";
  $("dResolveNote").hidden = resolved || !isProblem;
  $("dResolveBtn").hidden = resolved || !isProblem;
  $("dReopenBtn").hidden = !resolved;
}

async function setResolved(resolved) {
  try {
    const item = await sendJson("/api/inspections/" + current.id + "/resolve",
                                {resolved: resolved, note: $("dResolveNote").value});
    Object.assign(current, item);
    $("dResolveNote").value = "";
    showResolve(current);
    setMsg($("dMsg"), resolved ? "Marked as resolved." : "Reopened.", "ok");
    loadList();
  } catch (error) {
    setMsg($("dMsg"), error.message, "err");
  }
}

$("dResolveBtn").addEventListener("click", () => setResolved(true));
$("dReopenBtn").addEventListener("click", () => setResolved(false));
$("dResolveNote").addEventListener("keydown", event => {
  if (event.key === "Enter") event.preventDefault();
});

function openReview(item) {
  current = item;
  $("dTitle").textContent = item.code;
  let details = "Zone " + item.zone + ", " + item.date + " " + item.time.slice(0, 5) + ". " + item.corrosion_percent + "% visible corrosion";
  if (item.distance_cm) details += ". Distance ahead when saved: " + item.distance_cm + " cm" + (item.robot_mode === "mock" ? " (simulated)" : "");
  $("dDetails").textContent = details + ".";
  $("dImg").src = item.image_url;
  $("dOver").src = item.overlay_url;
  setCompare($("dCompare"), 55);
  $("dFindings").textContent = item.findings || "";
  $("dComment").value = item.review_comment || "";
  aiParagraph($("dSummary"), "Summary:", item.ai_summary);
  aiParagraph($("dOpinion"), "Second opinion:", item.ai_opinion);
  showResolve(item);
  $("dReport").href = "/report?id=" + item.id;
  setMsg($("dMsg"), "");
  $("dlg").showModal();
}

const reviewButtons = {dAccept: "accepted", dReject: "rejected", dPending: "pending"};
const reviewDone = {accepted: "Accepted", rejected: "Rejected", pending: "Moved back to pending"};

async function review(status) {
  const buttons = [...Object.keys(reviewButtons), "dClose"].map($);
  buttons.forEach(button => { button.disabled = true; });
  try {
    await postJson("/api/inspections/" + current.id + "/review", {status, comment: $("dComment").value});
    $("dlg").close();
    setMsg($("listMsg"), reviewDone[status] + ": " + current.code + ".", "ok");
    await loadList();
    if (!$("rows").children.length) return;
    setMsg($("listMsg"), reviewDone[status] + ": " + current.code + ".", "ok");
  } catch (error) {
    setMsg($("dMsg"), error.message, "err");
  } finally {
    buttons.forEach(button => { button.disabled = false; });
  }
}

async function askAi(button, path, field, target, label) {
  button.disabled = true;
  setMsg($("dMsg"), "Asking the AI service…");
  try {
    const result = await postJson("/api/inspections/" + current.id + "/" + path, {});
    current[field] = result[field];
    aiParagraph(target, label, result[field]);
    setMsg($("dMsg"), "");
  } catch (error) {
    setMsg($("dMsg"), error.message, "err");
  } finally {
    button.disabled = false;
  }
}

$("dSummaryBtn").addEventListener("click", () => askAi($("dSummaryBtn"), "ai-summary", "ai_summary", $("dSummary"), "Summary:"));
$("dOpinionBtn").addEventListener("click", () => askAi($("dOpinionBtn"), "ai-opinion", "ai_opinion", $("dOpinion"), "Second opinion:"));

for (const [id, status] of Object.entries(reviewButtons)) {
  $(id).addEventListener("click", () => review(status));
}
$("dClose").addEventListener("click", () => $("dlg").close());
$("dlg").addEventListener("cancel", event => {
  if ($("dClose").disabled) event.preventDefault();
});
$("dlg").addEventListener("click", event => { if (event.target === $("dlg") && !$("dClose").disabled) $("dlg").close(); });

// ---------- start ----------
setScope("off");
refreshStatus();
loadList();
setInterval(refreshStatus, 1500);