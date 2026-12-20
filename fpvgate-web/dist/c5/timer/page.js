import { C5Link, BANDS, BAND_LABEL, MIN_MHZ, MAX_MHZ, channelName, whyNoTransport } from "../c5mk-link.js";
import { PassDetector, Session, SENSITIVITY, formatLap } from "../laps.js";
import { bandChannels, fill8, sweep, strongest } from "../vtxscan.js";
import { RssiGraph } from "../rssi-graph.js";

const $ = id => document.getElementById(id);
const COLORS = ["#3987e5", "#d95926", "#199e70", "#c98500"];
const MAX_PILOTS = 4;
const STORE_KEY = "c5mk.timer";
const DEFAULT_CHANNELS = [5658, 5732, 5843, 5917];   // R1 R3 R6 R8: the usual well-spaced set

// ---- settings, remembered on this device ---------------------------------------
const cfg = Object.assign({
  pilots: [{ name: "Pilot 1", mhz: 5658 }],
  mode: "practice", laps: 3, sens: "medium", voice: true, minLapS: 3, customThresholds: false,
}, (() => { try { return JSON.parse(localStorage.getItem(STORE_KEY)) || {}; } catch (e) { return {}; } })());
const save = () => { try { localStorage.setItem(STORE_KEY, JSON.stringify(cfg)); } catch (e) {} };

// ---- state ------------------------------------------------------------------------
const link = new C5Link();
let detectors = [];                 // one per pilot
let byMhz = new Map();              // mhz -> pilot index
let session = null;
let running = false;
let chipNow = { t: null, perf: 0 }; // the C5's clock, for "now"
let scanning = false;               // a Find my quad sweep owns the C5
let wakeLock = null;
const seen = [];                    // per pilot: last pass seen during setup
const lanes = [];                   // per pilot: running-screen elements
let graphs = [];

function thresholds(p) {
  const preset = SENSITIVITY[cfg.sens] || SENSITIVITY.medium;
  if (!cfg.customThresholds) return preset;
  const enterDb = Number.isFinite(p.enterDb) ? Math.max(0.5, Math.min(80, p.enterDb)) : preset.enterDb;
  const exitDb = Number.isFinite(p.exitDb) ? Math.max(0, Math.min(enterDb - 0.5, p.exitDb)) : Math.min(preset.exitDb, enterDb - 0.5);
  return { enterDb, exitDb };
}

function applyThresholds() {
  detectors.forEach((d, i) => d.configure({ ...thresholds(cfg.pilots[i]), minLapS: cfg.minLapS }));
}

function updateThreshold(i, key, value) {
  const p = cfg.pilots[i], values = thresholds(p);
  // Keep the other line fixed when dragging against it.
  const limit = key === "enterDb" ? [values.exitDb + 0.5, 80] : [0, values.enterDb - 0.5];
  Object.assign(p, values, { [key]: Math.max(limit[0], Math.min(limit[1], value)) });
  applyThresholds();
  save();
  syncThresholdInputs(i);
}

function syncThresholdInputs(i) {
  const fields = $("signalPlots").children[i]?.querySelector(".signal-controls");
  if (!fields) return;
  const values = thresholds(cfg.pilots[i]);
  for (const input of fields.querySelectorAll("input")) {
    if (document.activeElement !== input) input.value = values[input.dataset.key];
    if (input.dataset.key === "enterDb") input.min = values.exitDb + 0.5;
    else input.max = values.enterDb - 0.5;
  }
}

function buildGraphs() {
  $("signalPlots").replaceChildren();
  graphs = cfg.pilots.map((p, i) => {
    const el = document.createElement("div");
    el.innerHTML = `<div class="signal-head"><span style="color:${COLORS[i]}">${escapeHtml(p.name)} · ${channelName(p.mhz)}</span><output>Waiting…</output></div>
      <div class="signal-chart"><canvas class="signal-plot" role="img" aria-label="RSSI history for ${escapeHtml(p.name)}"></canvas>
      <button type="button" class="signal-handle" data-key="enterDb" aria-label="Drag entry threshold for ${escapeHtml(p.name)}">Entry</button>
      <button type="button" class="signal-handle" data-key="exitDb" aria-label="Drag exit threshold for ${escapeHtml(p.name)}">Exit</button></div>
      <fieldset class="thresholds signal-controls"><legend>Thresholds (dB above floor)</legend>
      <label>Entry (dB)<input type="number" inputmode="decimal" required step="0.5" max="80" data-key="enterDb"></label>
      <label>Exit (dB)<input type="number" inputmode="decimal" required step="0.5" min="0" data-key="exitDb"></label></fieldset>`;
    $("signalPlots").appendChild(el);
    for (const input of el.querySelectorAll("input")) input.onchange = () => {
      if (!input.checkValidity() || !Number.isFinite(input.valueAsNumber)) {
        input.reportValidity();
        input.value = thresholds(p)[input.dataset.key];
        return;
      }
      updateThreshold(i, input.dataset.key, input.valueAsNumber);
    };
    syncThresholdInputs(i);
    return new RssiGraph(el.querySelector("canvas"), el.querySelector("output"), COLORS[i], {
      handles: el.querySelectorAll(".signal-handle"),
      enabled: () => cfg.customThresholds && !$("scrSetup").hidden && !scanning,
      change: (key, value) => updateThreshold(i, key, value),
    });
  });
}

function show(id) {
  for (const s of ["scrConnect", "scrSetup", "scrRun", "scrResults"]) $(s).hidden = s !== id;
  $("signalCard").hidden = id !== "scrSetup" && id !== "scrRun";
  if (!$("signalCard").hidden) $(id).insertBefore($("signalCard"), id === "scrSetup" ? $("setupSettings") : $("btnStop"));
  document.body.classList.toggle("tuning", cfg.customThresholds && id === "scrSetup");
  window.scrollTo(0, 0);
}

function notice(text, err) {
  $("notice").textContent = text || "";
  $("notice").className = "notice" + (err ? " err" : "");
}

function nowChip() {
  return chipNow.t === null ? null : chipNow.t + (performance.now() - chipNow.perf) / 1000;
}

// ---- the C5 -------------------------------------------------------------------------
function applyChannels() {
  byMhz = new Map(cfg.pilots.map((p, i) => [p.mhz, i]));
  detectors = cfg.pilots.map(p => new PassDetector({ ...thresholds(p), minLapS: cfg.minLapS }));
  seen.length = 0;
  chipNow = { t: null, perf: 0 };
  buildGraphs();
  if (link.connected) {
    link.setChannels(fill8(cfg.pilots.map(p => p.mhz)));
    link.send("scan on");
  }
}

link.addEventListener("state", e => {
  const { connected, text } = e.detail;
  $("dot").className = "dot" + (connected ? " ok" : /Connecting/.test(text) ? " busy" : "");
  $("connText").textContent = connected ? "Подключено" : /Connecting/.test(text) ? "Подключаем…" : "Нет подключения";
  if (connected) {
    notice("");
    applyChannels();
    if (!$("scrConnect").hidden) { show("scrSetup"); renderSetup(); }
  } else if (!/Connecting/.test(text)) {
    if (running) notice("The receiver was unplugged. Laps resume when it's back.", true);
    else if (!$("scrConnect").hidden) notice(/Not connected/.test(text) ? "" : text, true);
    else notice(text, true);
  }
});

link.addEventListener("record", e => {
  if (scanning) return;
  for (const x of e.detail.entries) {
    const i = byMhz.get(x.mhz);
    if (i === undefined) continue;
    if (chipNow.t === null || x.t > chipNow.t) { chipNow.t = x.t; chipNow.perf = performance.now(); }
    const pass = detectors[i].push(x.t, x.filt);
    if (Number.isFinite(x.filt)) graphs[i]?.push(x.t, detectors[i].above(), pass && !pass.rejected ? pass.t : null);
    if (pass && !pass.rejected) onPass(i, pass);
  }
});

// ---- setup screen ---------------------------------------------------------------------
function channelOptions(selected, taken) {
  let html = "";
  for (const b of ["R", "F", "A", "B", "E", "L"]) {
    html += `<optgroup label="${BAND_LABEL[b]}">`;
    BANDS[b].forEach((f, k) => {
      if (f < MIN_MHZ || f > MAX_MHZ) return;
      const name = b + (k + 1);
      const dis = taken.has(f) && f !== selected ? " disabled" : "";
      html += `<option value="${f}"${f === selected && channelName(f) === name ? " selected" : ""}${dis}>${name} · ${f} MHz</option>`;
    });
    html += "</optgroup>";
  }
  return html;
}

function renderSetup() {
  const list = $("pilotList");
  list.innerHTML = "";
  const taken = new Set(cfg.pilots.map(p => p.mhz));
  cfg.pilots.forEach((p, i) => {
    const row = document.createElement("div");
    row.className = "pilot";
    row.innerHTML = `<span class="sw" style="background:${COLORS[i]}"></span>
      <input type="text" value="${p.name.replace(/"/g, "&quot;")}" maxlength="16" aria-label="Pilot name">
      <div class="row2"><select aria-label="Channel">${channelOptions(p.mhz, taken)}</select>
        <button class="find">Find my quad</button></div>
      <div class="row3"><div class="meter"><i style="background:${COLORS[i]}"></i><b></b></div>
        <span class="seen">no pass yet</span>
        ${cfg.pilots.length > 1 ? '<button class="remove ghost" aria-label="Remove pilot">×</button>' : ""}</div>`;
    row.querySelector("input").onchange = e => { p.name = e.target.value || `Pilot ${i + 1}`; save(); buildGraphs(); renderThresholds(); };
    row.querySelector("select").onchange = e => { p.mhz = +e.target.value; save(); applyChannels(); renderSetup(); };
    row.querySelector(".find").onclick = () => findQuad(i, row.querySelector(".find"));
    const rm = row.querySelector(".remove");
    if (rm) rm.onclick = () => { cfg.pilots.splice(i, 1); save(); applyChannels(); renderSetup(); };
    list.appendChild(row);
  });
  $("btnAddPilot").hidden = cfg.pilots.length >= MAX_PILOTS;
  for (const b of $("segMode").children) b.classList.toggle("on", b.dataset.v === cfg.mode);
  for (const b of $("segSens").children) b.classList.toggle("on", b.dataset.v === cfg.sens);
  $("modeHint").textContent = cfg.mode === "race"
    ? "3-2-1-GO, then your first pass through the gate starts the clock. First to the lap count wins."
    : "Your first pass through the gate starts lap 1. Fly as long as you like.";
  $("lapsBox").hidden = cfg.mode !== "race";
  $("lapsOut").textContent = cfg.laps;
  $("sensHint").textContent = SENSITIVITY[cfg.sens].hint;
  $("chkVoice").checked = cfg.voice;
  $("chkThresholds").checked = cfg.customThresholds;
  renderThresholds();
}

function renderThresholds() {
  document.body.classList.toggle("tuning", cfg.customThresholds && !$("scrSetup").hidden);
  cfg.pilots.forEach((p, i) => syncThresholdInputs(i));
}

async function findQuad(i, btn) {
  if (scanning || !link.connected) return;
  scanning = true;
  const label = btn.textContent;
  btn.disabled = true;
  notice("Looking for your quad… keep it powered up near the receiver.");
  try {
    const levels = await sweep(link, bandChannels(), {
      onProgress: (d, n) => { btn.textContent = `Looking… ${Math.round(100 * d / n)}%`; },
    });
    const best = strongest(levels);
    const otherPilot = cfg.pilots.findIndex((p, k) => k !== i && p.mhz === best.mhz);
    if (best.mhz === null || best.aboveDb < 10) {
      notice("No quad found. Is it powered up, with its video transmitter on? Bring it closer and try again.", true);
    } else if (otherPilot >= 0) {
      notice(`The strongest signal is on ${channelName(best.mhz)}, but ${cfg.pilots[otherPilot].name} is already on it. Change one of the two quads' channel.`, true);
    } else {
      cfg.pilots[i].mhz = best.mhz;
      save();
      notice(`Found it: ${channelName(best.mhz)} (${best.mhz} MHz).`);
    }
  } finally {
    btn.textContent = label;
    btn.disabled = false;
    scanning = false;
    applyChannels();
    renderSetup();
  }
}

$("btnAddPilot").onclick = () => {
  const used = new Set(cfg.pilots.map(p => p.mhz));
  const mhz = DEFAULT_CHANNELS.find(f => !used.has(f)) ?? bandChannels().find(f => !used.has(f));
  cfg.pilots.push({ name: `Pilot ${cfg.pilots.length + 1}`, mhz });
  save();
  applyChannels();
  renderSetup();
};
for (const b of $("segMode").children) b.onclick = () => { cfg.mode = b.dataset.v; save(); renderSetup(); };
for (const b of $("segSens").children) b.onclick = () => { cfg.sens = b.dataset.v; save(); applyThresholds(); renderSetup(); };
$("lapsMinus").onclick = () => { cfg.laps = Math.max(1, cfg.laps - 1); save(); renderSetup(); };
$("lapsPlus").onclick = () => { cfg.laps = Math.min(50, cfg.laps + 1); save(); renderSetup(); };
$("chkVoice").onchange = e => { cfg.voice = e.target.checked; save(); };
$("chkThresholds").onchange = e => { cfg.customThresholds = e.target.checked; save(); applyThresholds(); renderSetup(); };

// ---- sounds and voice -----------------------------------------------------------------------
let audio = null;
function beep(freq = 880, ms = 120, gain = 0.2) {
  try {
    audio = audio || new (window.AudioContext || window.webkitAudioContext)();
    const o = audio.createOscillator(), g = audio.createGain();
    o.frequency.value = freq;
    g.gain.value = gain;
    g.gain.setTargetAtTime(0, audio.currentTime + ms / 1000 * 0.7, 0.02);
    o.connect(g).connect(audio.destination);
    o.start();
    o.stop(audio.currentTime + ms / 1000);
  } catch (e) {}
}
function say(text) {
  if (!cfg.voice || !("speechSynthesis" in window)) return;
  if (speechSynthesis.pending) speechSynthesis.cancel();   // never fall behind the laps
  const u = new SpeechSynthesisUtterance(text);
  u.rate = 1.1;
  speechSynthesis.speak(u);
}
const spoken = s => s.toFixed(1);

// ---- running -------------------------------------------------------------------------------
function buildLanes() {
  const box = $("lanes");
  box.innerHTML = "";
  box.className = "lanes n" + cfg.pilots.length;
  lanes.length = 0;
  cfg.pilots.forEach((p, i) => {
    const el = document.createElement("div");
    el.className = "lane";
    el.innerHTML = `<div class="top"><span class="name">${escapeHtml(p.name)}</span><span class="ch">${channelName(p.mhz)}</span>
        <span class="lapno"></span></div>
      <div class="clock">0.00</div>
      <div class="stats"><span>Last <b class="last">–</b></span><span class="best">Best <b>–</b></span></div>
      <div class="recent"></div>
      <div class="meter"><i style="background:${COLORS[i]}"></i><b></b></div>`;
    box.appendChild(el);
    lanes.push({ el, lapno: el.querySelector(".lapno"), clock: el.querySelector(".clock"), last: el.querySelector(".last"),
                 best: el.querySelector(".best b"), recent: el.querySelector(".recent"), meter: el.querySelector(".meter i"),
                 mark: el.querySelector(".meter b") });
  });
}

function escapeHtml(s) { return s.replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]); }

async function start() {
  if (!link.connected) { notice("Connect the receiver first.", true); return; }
  beep(1, 1, 0);   // wake the audio on this tap, so later beeps play
  session = new Session({ mode: cfg.mode, laps: cfg.laps, pilots: cfg.pilots.length });
  detectors.forEach(d => d.newSession());
  buildLanes();
  $("runWhat").textContent = cfg.mode === "race" ? `Race · ${cfg.laps} lap${cfg.laps > 1 ? "s" : ""}` : "Practice";
  show("scrRun");
  running = true;
  try { wakeLock = await navigator.wakeLock?.request("screen"); } catch (e) {}
  if (cfg.mode === "race") await countdown();
  else say(cfg.pilots.length > 1 ? "Ready. Fly through the gate to start." : "Ready");
}

async function countdown() {
  const box = $("countdown");
  box.hidden = false;
  for (const n of ["3", "2", "1"]) {
    box.className = "";
    box.textContent = n;
    beep(660, 180);
    await new Promise(r => setTimeout(r, 1000));
    if (!running) { box.hidden = true; return; }
  }
  box.textContent = "GO";
  box.className = "go";
  beep(1320, 500, 0.25);
  session.go(nowChip() ?? 0);
  say("Go");
  setTimeout(() => { box.hidden = true; }, 700);
}

function onPass(i, pass) {
  if (!running) {
    // Setup: show that the gate sees this quad, and how strongly.
    seen[i] = { at: performance.now(), peak: pass.peakDb };
    beep(990, 80, 0.12);
    return;
  }
  const r = session.pass(i, pass.t);
  const p = cfg.pilots[i], lane = lanes[i];
  if (r.kind === "ignored") return;
  const who = cfg.pilots.length > 1 ? p.name + ", " : "";
  lane.el.classList.remove("flash");
  void lane.el.offsetWidth;
  lane.el.classList.add("flash");
  navigator.vibrate?.(60);
  if (r.kind === "start") { beep(990, 100); say(who + "go"); return; }
  if (r.kind === "holeshot") { beep(990, 100); return; }
  beep(r.best ? 1320 : 990, 140);
  lane.last.textContent = formatLap(r.lapS);
  lane.best.textContent = formatLap(session.pilots[i].best);
  const chips = session.pilots[i].laps.slice(-6).map(s => {
    const best = s === session.pilots[i].best;
    return `<span class="chip${best ? " best" : ""}">${formatLap(s)}</span>`;
  });
  lane.recent.innerHTML = chips.join("");
  if (r.finished) {
    const place = session.standings().indexOf(i) + 1;
    say(`${who}finished${cfg.pilots.length > 1 ? `, position ${place}` : ""}. ${spoken(r.totalS)} seconds`);
    if (session.finished()) setTimeout(stop, 1500);
  } else {
    say(`${who}lap ${r.lap}, ${spoken(r.lapS)}${r.best && r.lap > 1 ? ", best" : ""}`);
  }
}

function stop() {
  if (!running) return;
  running = false;
  $("countdown").hidden = true;
  try { wakeLock?.release(); } catch (e) {}
  wakeLock = null;
  renderResults();
  show("scrResults");
}

// The running clocks and signal bars, ~20 times a second.
setInterval(() => {
  if (!$("signalCard").hidden && !$("signalBody").hidden) {
    $("signalStatus").textContent = scanning ? "Finding your quad… graph paused." : !link.connected ? "Receiver disconnected. Waiting to reconnect…" : graphs.some(g => g.hasData) ? "" : "Waiting for receiver readings…";
    graphs.forEach((g, i) => g.draw(nowChip(), detectors[i]));
  }
  const now = nowChip();
  if (running && session) {
    if (cfg.mode === "race" && session.goT !== null && now !== null) {
      // Stops at the last finisher's time.
      const end = session.finished() ? Math.max(...session.pilots.map(p => p.finishT)) : now;
      $("runClock").textContent = formatLap(end - session.goT);
    }
    else $("runClock").textContent = "";
    cfg.pilots.forEach((p, i) => {
      const s = session.pilots[i], lane = lanes[i];
      if (!lane) return;
      const lapCount = s.laps.length;
      lane.lapno.innerHTML = s.finished ? '<span class="done">Finished</span>'
        : s.lastT === null ? (cfg.mode === "race" && session.goT === null ? "Get ready" : "Waiting for first pass")
        : cfg.mode === "race" ? `Lap ${Math.min(lapCount + 1, cfg.laps)}/${cfg.laps}` : `Lap ${lapCount + 1}`;
      lane.clock.textContent = s.finished ? formatLap(s.finishT - session.goT)
        : s.lastT === null || now === null ? "0.00" : formatLap(Math.max(0, now - s.lastT));
      setMeter(lane.meter, lane.mark, i);
    });
  } else if (!$("scrSetup").hidden) {
    const rows = $("pilotList").children;
    cfg.pilots.forEach((p, i) => {
      const row = rows[i];
      if (!row) return;
      setMeter(row.querySelector(".meter i"), row.querySelector(".meter b"), i);
      const el = row.querySelector(".seen"), s = seen[i];
      const fresh = s && performance.now() - s.at < 4000;
      el.textContent = fresh ? `pass seen ✓` : s ? `last pass ${s.peak.toFixed(0)} dB` : "no pass yet";
      el.classList.toggle("hit", !!fresh);
    });
  }
}, 50);

function setMeter(bar, mark, i) {
  const d = detectors[i];
  if (!d || !bar) return;
  const full = 30;   // dB over the floor at the right-hand end
  bar.style.width = `${Math.max(0, Math.min(1, d.above() / full)) * 100}%`;
  if (mark) mark.style.left = `${Math.min(1, d.enterDb / full) * 100}%`;
}

// ---- results -------------------------------------------------------------------------------
function renderResults() {
  const order = cfg.mode === "race" ? session.standings() : cfg.pilots.map((_, i) => i);
  let html = `<h2>${cfg.mode === "race" ? "Результаты гонки" : "Круги тренировки"}</h2><div class="results-grid">`;
  order.forEach((i, place) => {
    const p = cfg.pilots[i], s = session.pilots[i], laps = s.laps;
    const avg = laps.length ? laps.reduce((a, b) => a + b, 0) / laps.length : null;
    const head = cfg.mode === "race" ? `${place + 1}. ` : "";
    const total = s.finished ? ` · total ${formatLap(s.finishT - session.goT)}` : "";
    html += `<div class="pilot-result"><div class="result-title"><b style="color:${COLORS[i]}">${head}${escapeHtml(p.name)}</b>
      <span class="muted"> ${channelName(p.mhz)} · ${laps.length} lap${laps.length === 1 ? "" : "s"}${total}</span></div>`;
    if (!laps.length) { html += `<p class="muted">No laps.</p></div>`; return; }
    html += `<p class="muted">Best <b style="color:var(--ok)">${formatLap(s.best)}</b> · average ${formatLap(avg)}</p>
      <table><tr><th>Lap</th><th class="num">Time</th></tr>` +
      laps.map((t, k) => `<tr class="${t === s.best ? "best" : ""}"><td>${k + 1}</td><td class="num">${formatLap(t)}</td></tr>`).join("") +
      `</table></div>`;
  });
  $("resultsCard").innerHTML = html + "</div>";
}

function saveCsv() {
  const rows = ["pilot,channel,mhz,lap,lap_s"];
  cfg.pilots.forEach((p, i) => session.pilots[i].laps.forEach((t, k) =>
    rows.push(`"${p.name.replace(/"/g, '""')}",${channelName(p.mhz)},${p.mhz},${k + 1},${t.toFixed(3)}`)));
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([rows.join("\n") + "\n"], { type: "text/csv" }));
  a.download = `laps-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}.csv`;
  a.click();
}

// ---- wiring ---------------------------------------------------------------------------------
$("btnToggleGraph").onclick = () => {
  const open = $("signalBody").hidden;
  $("signalBody").hidden = !open;
  $("btnToggleGraph").setAttribute("aria-expanded", String(open));
  $("signalToggleLabel").textContent = open ? "Hide ▴" : "Show ▾";
  if (open) graphs.forEach((g, i) => g.draw(nowChip(), detectors[i]));
};
$("btnSignalHelp").onclick = () => {
  const open = $("signalHelp").hidden;
  $("signalHelp").hidden = !open;
  $("btnSignalHelp").setAttribute("aria-expanded", String(open));
};
$("btnConnect").onclick = () => link.connect();
$("btnStart").onclick = start;
$("btnStop").onclick = stop;
$("btnAgain").onclick = start;
$("btnSetup").onclick = () => { show("scrSetup"); renderSetup(); };
$("btnCsv").onclick = saveCsv;
link.addEventListener("text", e => {
  const m = /firmware (\S+)/.exec(e.detail);
  if (m && /^1\.(0|1|2\.[0-2])\b/.test(m[1])) {
    notice(`This receiver runs FPVZasechka C5 ${m[1].split("+")[0]}. It works, but 1.2.3 or later gives smoother timing: update it with the C5 flasher.`);
  }
});

if (!link.kind) {
  $("noUsb").textContent = whyNoTransport();
  $("noUsb").hidden = false;
  $("btnConnect").disabled = true;
} else {
  link.watch();
  link.autoConnect();
}
if (link.kind === "usb") {
  $("connText").textContent = "Нет подключения";
}
