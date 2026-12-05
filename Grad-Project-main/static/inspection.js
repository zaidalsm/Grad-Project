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

async function refreshStatus() {
  try {
    const {robot, model} = await api("/api/status");
    setStatus("robotPill", "Robot: " + (robot.connected ? "connected" : robot.mode === "mock" ? "simulation" : "disconnected"), robot.connected ? "ok" : "");
    setStatus("modelPill", "Model: " + model.state, model.state === "ready" ? "ok" : model.state === "error" ? "bad" : "", model.error || "");
    $("mockBanner").hidden = robot.mode !== "mock";
    $("lastCmd").textContent = robot.last_command
      ? "Last command: " + robot.last_command + " · " + robot.last_time
      : "No commands sent yet.";
  } catch (error) {
    setStatus("robotPill", "Server unreachable", "bad");
    setStatus("modelPill", "Model: unavailable");
  }
}

document.querySelectorAll("[data-cmd]").forEach(button => {
  button.addEventListener("click", async () => {
    try {
      const result = await postJson("/api/command", {cmd: button.dataset.cmd});
      setMsg($("cmdMsg"), "Sent: " + result.cmd + " (" + result.mode + ")", "ok");
    } catch (error) {
      setMsg($("cmdMsg"), error.message, "err");
    }
    refreshStatus();
  });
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

function openReview(item) {
  current = item;
  $("dTitle").textContent = item.code;
  $("dDetails").textContent = "Zone " + item.zone + " · " + item.corrosion_percent + "% visible corrosion";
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
setInterval(refreshStatus, 3000);