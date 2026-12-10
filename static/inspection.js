const $ = id => document.getElementById(id);
const reviewStates = ["pending", "accepted", "rejected"];
let stream = null;
let token = null;
let items = [];
let current = null;

function setMsg(el, message, state = "") {
  el.textContent = message;
  el.className = ["msg", el.id === "listMsg" ? "list-message" : "", state].filter(Boolean).join(" ");
}

async function api(url, options) {
  const response = await fetch(url, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || (response.status === 413 ? "The photo exceeds the 30 MB upload limit." : "Server error " + response.status));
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
  if (pill.textContent !== label) pill.textContent = label;
  pill.className = "pill " + state;
  pill.title = detail;
}

async function refreshLog() {
  try {
    const rows = await api("/api/robot-log");
    const list = $("logList");
    list.textContent = "";
    if (!rows.length) {
      const empty = document.createElement("li");
      empty.textContent = "No activity yet.";
      list.appendChild(empty);
      return;
    }
    for (const r of rows) {
      const li = document.createElement("li");
      li.textContent = r.time + "  " + r.cmd + (r.kind !== "command" ? " (" + r.kind + ")" : "")
        + (r.distance_cm ? "  " + r.distance_cm + " cm" : "");
      list.appendChild(li);
    }
  } catch (error) {
    // the status pill already shows server problems
  }
}

function showDistance(robot) {
  const d = robot.distance_cm;
  $("distBox").className = "distance " + (robot.distance_state || "unknown");
  if (d === null || d === undefined) {
    $("distValue").textContent = "--";
    $("distFill").style.width = "0%";
    $("distNote").textContent = "No distance reading from the robot.";
    return;
  }
  $("distValue").textContent = d.toFixed(1) + " cm";
  $("distFill").style.width = Math.max(0, Math.min(100, d)) + "%";
  const notes = {ok: "Clear ahead.", warning: "Obstacle close: slow down.", stop: "Too close: forward is blocked."};
  $("distNote").textContent = (notes[robot.distance_state] || "") + (robot.simulated ? " (simulated value, no real sensor)" : "");
}

async function refreshStatus() {
  try {
    const {robot, model} = await api("/api/status");
    setStatus("robotPill", "Robot: " + (robot.connected ? "connected" : robot.mode === "mock" ? "simulation" : "disconnected"), robot.connected ? "ok" : "");
    setStatus("modelPill", "Model: " + model.state, model.state === "ready" ? "ok" : model.state === "error" ? "bad" : "", model.error || "");
    $("mockBanner").hidden = robot.mode !== "mock";
    $("lastCmd").textContent = robot.last_command
      ? "Last command: " + robot.last_command + " · " + robot.last_time
      : "No commands sent yet.";
    showDistance(robot);
    refreshLog();
    refreshRun();
  } catch (error) {
    setStatus("robotPill", "Server unreachable", "bad");
    setStatus("modelPill", "Model: unavailable");
  }
}

// ---- Hold-to-move, keyboard control and automatic stop ----
let holdCmd = null;       // the movement command currently held down
let holdTimer = null;     // repeats the command while it is held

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
  if (sendStop && wasHolding) sendCommand("stop");
}

async function beginHold(cmd) {
  endHold(false);
  if (cmd === "stop") {
    await sendCommand("stop");
    return;
  }
  holdCmd = cmd;
  const ok = await sendCommand(cmd);
  if (holdCmd !== cmd) return;                 // released while waiting
  if (!ok) { holdCmd = null; return; }         // refused or failed: nothing to hold
  holdTimer = setInterval(async () => {        // the robot stops by itself if the repeats stop
    if (holdCmd !== cmd) return;
    const again = await sendCommand(cmd);
    if (!again && holdCmd === cmd) endHold(true);
  }, 500);
}

document.querySelectorAll("[data-cmd]").forEach(button => {
  button.addEventListener("pointerdown", () => beginHold(button.dataset.cmd));
  for (const name of ["pointerup", "pointerleave", "pointercancel"]) {
    button.addEventListener(name, () => endHold(true));
  }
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

function displayCamera(active) {
  $("viewfinder").hidden = active;
  $("video").hidden = !active;
  $("camLabel").textContent = active ? "Stop camera" : "Start camera";
  $("feedTag").textContent = active ? "●  LIVE CAMERA" : "●  CAMERA OFF";
  $("snapBtn").disabled = !active || $("file").disabled;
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
    stream = await navigator.mediaDevices.getUserMedia({video: true});
    $("video").srcObject = stream;
    displayCamera(true);
    setMsg($("camMsg"), "");
  } catch {
    setMsg($("camMsg"), "Camera unavailable. Check camera permissions or upload a photo.", "err");
  } finally {
    $("camBtn").disabled = false;
  }
});

$("snapBtn").addEventListener("click", () => {
  const video = $("video");
  const canvas = $("canvas");
  if (!video.videoWidth) {
    setMsg($("camMsg"), "Camera is still getting ready.", "err");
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

async function analyse(blob, name) {
  if ($("file").disabled) return;
  if (!blob) {
    setMsg($("camMsg"), "The camera snapshot could not be created.", "err");
    return;
  }
  const data = new FormData();
  data.append("image", blob, name);
  setMsg($("camMsg"), "Analysing photo…");
  $("file").disabled = true;
  $("snapBtn").disabled = true;
  try {
    const result = await api("/api/analyze", {method: "POST", body: data});
    token = result.token;
    $("origImg").src = result.image_url;
    $("overImg").src = result.overlay_url;
    $("pct").textContent = result.corrosion_percent + "%";
    $("analysisTime").textContent = "Processed in " + result.seconds + " s";
    const quality = result.quality;
    $("qualityNote").textContent = quality
      ? "Image quality: sharpness " + quality.sharpness + ", brightness " + quality.brightness
        + (result.enhanced ? " · brightened before analysis" : "")
      : "";
    $("findingsText").textContent = result.findings ? result.findings.text : "";
    $("resultBox").hidden = false;
    $("saveBtn").disabled = false;
    setMsg($("saveMsg"), "");
    setMsg($("camMsg"), "Analysis complete.", "ok");
    $("resultTitle").focus({preventScroll: true});
    $("resultBox").scrollIntoView({block: "start"});
  } catch (error) {
    setMsg($("camMsg"), error.message, "err");
  } finally {
    $("file").disabled = false;
    $("snapBtn").disabled = !stream;
  }
}

$("saveForm").addEventListener("submit", async event => {
  event.preventDefault();
  if (!token || $("file").disabled) return;
  $("saveBtn").disabled = true;
  $("file").disabled = true;
  $("snapBtn").disabled = true;
  try {
    const record = await postJson("/api/inspections", {token, zone: $("zone").value, notes: $("notes").value});
    setMsg($("saveMsg"), "Saved as " + record.code, "ok");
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

function cell(row, tag, value, className = "") {
  const container = row.insertCell();
  const element = document.createElement(tag);
  element.className = className;
  element.textContent = value;
  container.append(element);
  return element;
}

function renderList() {
  const zone = $("zoneFilter").value.trim();
  const shown = zone ? items.filter(item => item.zone === zone) : items;
  const rows = document.createDocumentFragment();
  for (const item of shown) {
    const row = document.createElement("tr");
    const image = cell(row, "img", "");
    image.src = item.overlay_url;
    image.alt = "";
    image.loading = "lazy";
    cell(row, "strong", item.code);
    cell(row, "time", item.date + " " + item.time).dateTime = item.date + "T" + item.time;
    cell(row, "span", item.zone);
    cell(row, "strong", item.corrosion_percent + "%");
    const status = reviewStates.includes(item.review_status) ? item.review_status : "pending";
    cell(row, "span", status, "review-state st-" + status);
    const reviewButton = cell(row, "button", "Review");
    reviewButton.setAttribute("aria-label", "Review " + item.code);
    reviewButton.addEventListener("click", () => openReview(item));
    rows.append(row);
  }
  $("rows").replaceChildren(rows);
  $("recordsCaption").textContent = zone
    ? "Showing " + shown.length + " of " + items.length + " loaded inspections"
    : items.length === 200 ? "Showing the latest 200 inspections" : "Review previous captures and open printable reports.";
  setMsg($("listMsg"), shown.length ? "" : zone ? "No saved inspections in this zone." : "No saved inspections yet. Capture or upload a photo to begin.");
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
$("reportBtn").addEventListener("click", () => {
  const zone = $("zoneFilter").value.trim();
  window.open("/report" + (zone ? "?zone=" + encodeURIComponent(zone) : ""), "_blank", "noopener");
});

async function loadRuns() {
  if (document.activeElement === $("runPick")) return;
  try {
    const runs = await api("/api/runs");
    const pick = $("runPick");
    const keep = pick.value;
    pick.textContent = "";
    const first = document.createElement("option");
    first.value = "";
    first.textContent = runs.length ? "Choose a past run" : "No runs yet";
    pick.appendChild(first);
    for (const r of runs) {
      const option = document.createElement("option");
      option.value = r.id;
      option.textContent = r.name + " (" + r.count + " saved" + (r.ended ? "" : ", active") + ") " + r.started.slice(0, 10);
      pick.appendChild(option);
    }
    pick.value = keep;
  } catch (error) {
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
    $("runState").textContent = active ? active.name + " (" + data.count + " saved)" : "None";
    $("runName").hidden = !!active;
    $("runStartBtn").hidden = !!active;
    $("runEndBtn").hidden = !active;
    $("runReport").hidden = !active;
    if (active) $("runReport").href = "/report?run=" + active.id;
  } catch (error) {
    $("runState").textContent = "unknown";
    $("runMsg").textContent = "Could not read the run state: " + error.message;
  }
}

$("runStartBtn").addEventListener("click", async () => {
  try {
    await postJson("/api/run/start", {name: $("runName").value});
    $("runName").value = "";
    setMsg($("runMsg"), "Run started. New inspections are added to it.", "ok");
  } catch (error) {
    setMsg($("runMsg"), error.message, "err");
  }
  refreshRun();
});

$("runEndBtn").addEventListener("click", async () => {
  try {
    await postJson("/api/run/end", {});
    setMsg($("runMsg"), "Run ended.", "ok");
  } catch (error) {
    setMsg($("runMsg"), error.message, "err");
  }
  refreshRun();
});

refreshRun();
window.addEventListener("pageshow", () => refreshRun());

function openReview(item) {
  current = item;
  $("dTitle").textContent = item.code;
  $("dDetails").textContent = "Zone " + item.zone + " · " + item.corrosion_percent + "% visible corrosion";
    if (item.distance_cm) {
    $("dDetails").textContent += " | Distance ahead when saved: " + item.distance_cm + " cm" + (item.robot_mode === "mock" ? " (simulated)" : "");
  }
  $("dImg").src = item.image_url;
  $("dOver").src = item.overlay_url;
  $("dComment").value = item.review_comment || "";
  $("dSummary").textContent = item.ai_summary ? "AI-generated summary (check before use): " + item.ai_summary : "";
  $("dOpinion").textContent = item.ai_opinion ? "AI second opinion on the photo (separate from the measurements, check before use): " + item.ai_opinion : "";
  setMsg($("dMsg"), "");
  $("dlg").showModal();
}

const reviewButtons = {dAccept: "accepted", dReject: "rejected", dPending: "pending"};

async function review(status) {
  const buttons = [...Object.keys(reviewButtons), "dClose"].map($);
  buttons.forEach(button => { button.disabled = true; });
  try {
    await postJson("/api/inspections/" + current.id + "/review", {status, comment: $("dComment").value});
    $("dlg").close();
    loadList();
  } catch (error) {
    setMsg($("dMsg"), error.message, "err");
  } finally {
    buttons.forEach(button => { button.disabled = false; });
  }
}

$("dOpinionBtn").addEventListener("click", async () => {
  $("dOpinionBtn").disabled = true;
  setMsg($("dMsg"), "Asking the AI service…");
  try {
    const result = await postJson("/api/inspections/" + current.id + "/ai-opinion", {});
    current.ai_opinion = result.ai_opinion;
    $("dOpinion").textContent = "AI second opinion on the photo (separate from the measurements, check before use): " + result.ai_opinion;
    setMsg($("dMsg"), "");
  } catch (error) {
    setMsg($("dMsg"), error.message, "err");
  } finally {
    $("dOpinionBtn").disabled = false;
  }
});

$("dSummaryBtn").addEventListener("click", async () => {
  $("dSummaryBtn").disabled = true;
  setMsg($("dMsg"), "Asking the AI service…");
  try {
    const result = await postJson("/api/inspections/" + current.id + "/ai-summary", {});
    current.ai_summary = result.ai_summary;
    $("dSummary").textContent = "AI-generated summary (check before use): " + result.ai_summary;
    setMsg($("dMsg"), "");
  } catch (error) {
    setMsg($("dMsg"), error.message, "err");
  } finally {
    $("dSummaryBtn").disabled = false;
  }
});

for (const [id, status] of Object.entries(reviewButtons)) {
  $(id).addEventListener("click", () => review(status));
}
$("dClose").addEventListener("click", () => $("dlg").close());
$("dlg").addEventListener("cancel", event => {
  if ($("dClose").disabled) event.preventDefault();
});

refreshStatus();
loadList();
setInterval(refreshStatus, 1500);