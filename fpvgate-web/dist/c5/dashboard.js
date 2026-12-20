"use strict";
// RF above the LO appears at negative baseband frequency in the C5's dumps
// (kSpectrumSign in src/meter.h). The spectrum view uses it to label RF offsets.
const SPECTRUM_SIGN = -1;
const FS_MHZ = 80;
// Channel slot N always wears colour N: the 8-hue categorical palette, steps
// chosen and checked for a dark surface.
const COLORS = ["#3987e5", "#d95926", "#199e70", "#c98500", "#d55181", "#008300", "#9085e9", "#e66767"];
// Public 5.8 GHz FPV channel tables, MHz.
const BANDS = {
  R: [5658, 5695, 5732, 5769, 5806, 5843, 5880, 5917],
  A: [5865, 5845, 5825, 5805, 5785, 5765, 5745, 5725],
  B: [5733, 5752, 5771, 5790, 5809, 5828, 5847, 5866],
  E: [5705, 5685, 5665, 5645, 5885, 5905, 5925, 5945],
  F: [5740, 5760, 5780, 5800, 5820, 5840, 5860, 5880],
  L: [5362, 5399, 5436, 5473, 5510, 5547, 5584, 5621],
};
const BAND_LABEL = { R: "Raceband", A: "Boscam A", B: "Boscam B", E: "Boscam E", F: "Fatshark", L: "Lowband" };
const MIN_MHZ = 5180, MAX_MHZ = 5917, MAX_PILOTS = 8;   // what the C5's PLL reaches (README)
const FLAG = { FAIL: 1, GAIN: 2, CLIP: 4, FALLBACK: 8 };
const HISTORY_S = 65;
// Every reading also goes into a 5 ms summary per channel (first, lowest,
// highest and last value). Charts wider than ~5 ms per pixel draw from it, so
// their cost doesn't grow with the reading rate: at ~1000 readings per pilot
// per second a 60 s window is ~500,000 readings but ~100,000 summary entries.
const BUCKET_S = 0.005;
const GAP_S = 0.1;   // a longer silence breaks the line

function newSummary() {
  return { last: null, t: [], fFirst: [], fLast: [], fMin: [], fMax: [], rMin: [], rMax: [] };
}

function summaryAdd(s, t, raw, filt) {
  const b = Math.floor(t / BUCKET_S);
  if (b !== s.last) {
    s.last = b;
    s.t.push(b * BUCKET_S);
    s.fFirst.push(filt); s.fLast.push(filt); s.fMin.push(filt); s.fMax.push(filt);
    s.rMin.push(raw); s.rMax.push(raw);
    return;
  }
  const j = s.t.length - 1;
  s.fLast[j] = filt;
  if (filt < s.fMin[j]) s.fMin[j] = filt;
  if (filt > s.fMax[j]) s.fMax[j] = filt;
  if (!isNaN(raw)) {
    if (!(s.rMin[j] <= raw)) s.rMin[j] = raw;
    if (!(s.rMax[j] >= raw)) s.rMax[j] = raw;
  }
}

function summaryTrim(s, tCut) {
  const n = lowerBound(s.t, tCut);
  if (n) for (const k of ["t", "fFirst", "fLast", "fMin", "fMax", "rMin", "rMax"]) s[k].splice(0, n);
}
const $ = id => document.getElementById(id);

// Web Serial only exists on secure pages. The hosted copy forces HTTPS, but an
// http:// link or bookmark can still land here first.
if (location.protocol === "http:" && !/^(localhost|127\.0\.0\.1)$/.test(location.hostname)) {
  location.replace("https://" + location.host + location.pathname + location.search + location.hash);
}

function channelName(mhz) {
  for (const b of ["R", "F", "E", "A", "B", "L"]) {   // Raceband first for shared frequencies
    const i = BANDS[b].indexOf(mhz);
    if (i >= 0) return b + (i + 1);
  }
  return mhz + "";
}

// ---- messages ------------------------------------------------------------------
function log(text, cls) {
  const el = $("log");
  const span = document.createElement("span");
  if (cls) span.className = cls;
  span.textContent = text;
  el.appendChild(span);
  while (el.childNodes.length > 400) el.removeChild(el.firstChild);
  el.scrollTop = el.scrollHeight;
}

function notice(text, kind) {
  const n = $("notice");
  n.textContent = text || "";
  n.className = "notice" + (kind === "err" ? " err" : "");
  if (text) slog("note", text);
}

// ---- session log ------------------------------------------------------------------
// What's needed to explain a problem afterwards: connects and disconnects,
// commands and the C5's replies, and once a second the link's health (records
// received and lost, where the losses happened, and how long the page spent
// drawing). "Download log" saves it as a text file.
const PAGE_VERSION = "2026-10-19";
const SESSION_LOG_MAX = 60000;
const sessionLog = [];
const recentC5 = [];
function slog(kind, text) {
  const t = new Date().toISOString();
  for (const line of String(text).replace(/\n$/, "").split("\n")) sessionLog.push(`${t} ${kind.padEnd(6)} ${line}`);
  if (sessionLog.length > SESSION_LOG_MAX) sessionLog.splice(0, sessionLog.length - SESSION_LOG_MAX);
}

// Per-second counters, filled by feed(), onRecord() and frame().
const health = { bytes: 0, rec: 0, maxRun: 0, renderMax: 0, lost0: 0, drops0: null, crc0: 0, tick: 0 };
setInterval(() => {
  const now = performance.now(), lag = health.tick ? Math.max(0, now - health.tick - 1000) : 0;
  health.tick = now;
  if (!port) return;
  const lost = link.lost - health.lost0, drops = health.drops0 === null ? 0 : link.drops - health.drops0;
  let gap = 0;
  pilots.forEach(p => { const st = windowStats(p, 1); if (st) gap = Math.max(gap, st.gapMs); });
  slog("health", `rx ${health.rec} rec/s ${(health.bytes / 1024).toFixed(1)} KB/s | lost +${lost} (longest run ${health.maxRun})` +
    ` c5-drops +${drops} page-side +${Math.max(0, lost - drops)} | crc +${link.crc - health.crc0}` +
    ` | cycle ${(lastCycleUs / 1000).toFixed(2)} ms gap ${gap.toFixed(1)} ms | draw ${health.renderMax.toFixed(1)} ms lag ${lag.toFixed(0)} ms` +
    ` | totals lost ${link.lost} c5-drops ${link.drops} crc ${link.crc}`);
  Object.assign(health, { bytes: 0, rec: 0, maxRun: 0, renderMax: 0, lost0: link.lost, drops0: link.drops, crc0: link.crc });
}, 1000);

function downloadLog() {
  const info = port ? port.getInfo() : null;
  const head = [
    "FPVZasechka C5 live dashboard session log",
    `saved    ${new Date().toISOString()}`,
    `page     ${PAGE_VERSION} ${location.href}`,
    `browser  ${navigator.userAgent}`,
    `port     ${info ? `connected, USB ${(info.usbVendorId || 0).toString(16)}:${(info.usbProductId || 0).toString(16)}` : "not connected"}`,
    `channels ${pilots.map(p => `${p.name} ${p.mhz}`).join(", ") || "none yet"}`,
    `totals   records lost ${link.lost}, dropped on C5 ${link.drops}, CRC errors ${link.crc}`,
    "",
    "health lines, once a second: rx = records received; lost = gaps in the record sequence;",
    "c5-drops = records the C5 couldn't send because its USB buffer was full (the page wasn't",
    "reading fast enough); page-side = lost but not counted by the C5; draw = slowest frame;",
    "lag = how late the page's one-second timer ran (the page was busy).",
    "",
    "Last lines from the C5:",
    ...recentC5.map(l => "  " + l),
    "",
    "---- log ----",
  ];
  const blob = new Blob([head.join("\n") + "\n" + sessionLog.join("\n") + "\n"], { type: "text/plain" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `c5mk-log-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}.txt`;
  a.click();
}

// ---- framing ----------------------------------------------------------------
function crc16x25(b, start, end) {
  let c = 0xFFFF;
  for (let i = start; i < end; i++) {
    c ^= b[i];
    for (let k = 0; k < 8; k++) c = (c & 1) ? (c >>> 1) ^ 0x8408 : c >>> 1;
  }
  return (~c) & 0xFFFF;
}

let rxBuf = new Uint8Array(0);
// lost, crc and drops count from the connection (drops: the C5's own counter,
// which runs from its boot, less its value when counting started).
const link = { crc: 0, lost: 0, drops: 0, lastSeq: -1, dropsBase: null, dropsRaw: 0, settleUntil: 0 };
// Just after the port opens, the first bytes can be left over from before:
// part of a frame, or records from before the C5 was reset by the open (some
// browsers reset it). Gaps and CRC errors then aren't counted.
const SETTLE_MS = 750;
const settling = () => performance.now() < link.settleUntil;

function feed(chunk) {
  health.bytes += chunk.length;
  const b = new Uint8Array(rxBuf.length + chunk.length);
  b.set(rxBuf);
  b.set(chunk, rxBuf.length);
  let i = 0;
  for (;;) {
    while (i + 1 < b.length && !(b[i] === 0xA5 && b[i + 1] === 0x5A)) i++;
    if (i + 5 > b.length) break;
    const len = b[i + 3] | (b[i + 4] << 8);
    if (len > 4096) { i += 2; continue; }
    if (i + 7 + len > b.length) break;
    const crc = b[i + 5 + len] | (b[i + 6 + len] << 8);
    if (crc16x25(b, i + 2, i + 5 + len) !== crc) { if (!settling()) link.crc++; i += 2; continue; }
    onFrame(String.fromCharCode(b[i + 2]), b.slice(i + 5, i + 5 + len));
    i += 7 + len;
  }
  rxBuf = b.slice(Math.min(i, b.length));
}

const textDecoder = new TextDecoder();
function onFrame(type, p) {
  const dv = new DataView(p.buffer, p.byteOffset, p.byteLength);
  if (type === "T") onText(textDecoder.decode(p));
  else if (type === "R") onRecord(dv);
  else if (type === "C") onCaptureChunk(dv, p);
}

// Console replies: everything goes to the log; a few lines also feed the header.
let lastGainMax = null;
function onText(text) {
  log(text);
  slog("c5", text);
  for (const l of text.replace(/\n$/, "").split("\n")) recentC5.push(l);
  if (recentC5.length > 60) recentC5.splice(0, recentC5.length - 60);
  const g = /gain (\d+) \(max (\d+)\)/.exec(text);
  if (g) { $("inGain").value = g[1]; lastGainMax = +g[2]; }
  const s = /scan (on|off)/.exec(text);
  if (s) setScanning(s[1] === "on");
  if (/-> live/.test(text)) setRadio("radio live", "");
  else if (/NOT live/.test(text) && !/-> live/.test(text)) setRadio("radio check failed", "err");
  const bad = /^pilots: .*/m.exec(text);
  if (bad) notice("The C5 didn't accept that channel list: " + bad[0].replace(/^pilots: /, ""), "err");
}

function setRadio(text, kind) {
  $("radioTag").textContent = text;
  $("radioTag").style.color = kind === "err" ? "var(--bad)" : "";
}

// ---- RSSI records ------------------------------------------------------------
let pilots = [];          // { mhz, name, hidden, t[], raw[], filt[], flags[], floor, lastFlags, clips }
let tOffset = 0, tPrevUs = -1;   // unwraps the C5's 32-bit µs timestamps
let lastCycleUs = 0, lastGain = null;
let recording = false, recRows = [];

function chipSeconds(us) {
  if (tPrevUs >= 0 && us < tPrevUs && tPrevUs - us > 2 ** 31) tOffset += 2 ** 32;
  tPrevUs = us;
  return (us + tOffset) / 1e6;
}

function ensurePilots(list) {
  const same = list.length === pilots.length && list.every((m, k) => pilots[k].mhz === m);
  if (same) return;
  const hiddenBefore = new Set(pilots.filter(p => p.hidden).map(p => p.mhz));
  pilots = list.map(m => ({ mhz: m, name: channelName(m), hidden: hiddenBefore.has(m), t: [], raw: [], filt: [],
                             flags: [], floor: null, lastFlags: 0, clips: 0, s: newSummary() }));
  buildCards();
  $("inPilots").value = list.join(",");
}

// ---- VTX check -----------------------------------------------------------------
// The panel (vtxpanel.js, shared with the vtx/ page) is loaded on first use.
// While it retunes the C5, records go to it and the charts pause; afterwards
// the channel list goes back, and records are ignored until they match it again
// (late ones from the check would otherwise read as a channel change and clear
// the history).
const vtxLink = new EventTarget();
Object.defineProperty(vtxLink, "connected", { get: () => !!port });
vtxLink.send = line => send(line);
vtxLink.setChannels = list => send("pilots " + list.join(","));
let vtxActive = false, spectrumActive = false, vtxRestore = null, vtxRestoreUntil = 0;
function setRetuningControls(busy) {
  document.querySelectorAll(".needs").forEach(el => { el.disabled = busy || !port; });
  $("vtxMount").inert = spectrumActive;
}
vtxLink.beginCheck = () => {
  if (vtxActive || spectrumActive) return false;
  vtxActive = true;
  vtxRestore = pilots.map(p => p.mhz);
  $("vtxSub").textContent = "идёт проверка, графики приостановлены";
  setRetuningControls(true);
  return true;
};
vtxLink.endCheck = () => {
  vtxActive = false;
  $("vtxSub").textContent = "канал, частота и уровень";
  if (vtxRestore && vtxRestore.length) {
    vtxRestoreUntil = performance.now() + 2000;
    send("pilots " + vtxRestore.join(","));
  } else vtxRestore = null;
  setRetuningControls(false);
};
const spectrumLink = new EventTarget();
let spectrumView = null;
Object.defineProperty(spectrumLink, "connected", { get: () => !!port });
spectrumLink.setChannels = list => send("pilots " + list.join(","));
spectrumLink.beginCheck = () => {
  if (!port || vtxActive || spectrumActive || mode === "node" || !scanning || !pilots.length) return false;
  spectrumActive = true;
  vtxRestore = pilots.map(p => p.mhz);
  setRetuningControls(true);
  return true;
};
spectrumLink.endCheck = async () => {
  try {
    if (port && vtxRestore?.length) {
      vtxRestoreUntil = performance.now() + 2000;
      await send("pilots " + vtxRestore.join(","));
    } else vtxRestore = null;
  } finally {
    spectrumActive = false;
    setRetuningControls(false);
  }
};
async function mountFullSpectrum() {
  try {
    const { mountSpectrum } = await import("./spectrum.js");
    spectrumView = mountSpectrum($("spectrumMount"), spectrumLink, {
      waterfall: $("wf"), waterfallNote: $("waterfallHelp"), historyControl: $("selWindow"), pauseControl: $("btnPause"),
    });
  } catch (e) {
    $("spectrumMount").textContent = `Spectrum couldn't load: ${e.message}. Serve this folder over HTTP or HTTPS.`;
  }
}
// Always on the dashboard, loaded with the page.
async function mountVtx() {
  try {
    const m = await import("./vtxpanel.js");
    m.mountVtxCheck($("vtxMount"), vtxLink);
  } catch (e) {
    $("vtxMount").innerHTML = `<p class="dim">The VTX check couldn't load (${e.message}). Browsers don't load it from a file on
      disk: use <a href="../">FPVZasechka</a>, or serve this folder (for example
      <code>python -m http.server</code>).</p>`;
  }
}

function onRecord(dv) {
  const seq = dv.getUint16(0, true), count = dv.getUint8(2), hflags = dv.getUint8(3);
  const drops = dv.getUint32(4, true);
  lastCycleUs = dv.getUint32(8, true);
  // The C5's drop counter only ever rises while it runs: if it fell, the C5
  // restarted and what came before is stale. Count afresh from here.
  const restarted = link.dropsBase !== null && drops < link.dropsRaw;
  if (restarted && !settling()) slog("note", "the C5 restarted; counting from here");
  if (link.dropsBase === null || restarted || settling()) {
    link.dropsBase = drops;
    link.lastSeq = -1;
  }
  link.dropsRaw = drops;
  link.drops = drops - link.dropsBase;
  if (link.lastSeq >= 0) {
    const run = ((seq - link.lastSeq) & 0xFFFF) - 1;
    if (run > 0) { link.lost += run; health.maxRun = Math.max(health.maxRun, run); }
  }
  link.lastSeq = seq;
  health.rec++;
  const recs = [];
  for (let k = 0; k < count; k++) {
    const o = 12 + 14 * k;
    recs.push({ t: dv.getUint32(o, true), raw: dv.getInt16(o + 4, true), filt: dv.getInt16(o + 6, true),
                mhz: dv.getUint16(o + 8, true), gain: dv.getUint8(o + 10), clips: dv.getUint8(o + 11),
                flags: dv.getUint8(o + 12) });
  }
  if (vtxActive || spectrumActive) {
    const entries = recs.map(r => ({ t: chipSeconds(r.t), raw: r.flags & FLAG.FAIL ? NaN : r.raw / 100, filt: r.filt / 100,
                                     mhz: r.mhz, gain: r.gain, clips: r.clips, flags: r.flags }));
    if (spectrumActive && (hflags & 2)) {
      vtxRestore = null;
      setMode("node");
      setScanning(false);
      spectrumLink.dispatchEvent(new Event("unavailable"));
      return;
    }
    (spectrumActive ? spectrumLink : vtxLink).dispatchEvent(new CustomEvent("record", { detail: { seq, cycleUs: lastCycleUs, entries } }));
    return;
  }
  let resumed = false;
  if (vtxRestore) {
    const back = recs.length === vtxRestore.length && recs.every((r, k) => r.mhz === vtxRestore[k]);
    if (!back && performance.now() < vtxRestoreUntil) return;
    vtxRestore = null;
    resumed = true;
  }
  ensurePilots(recs.map(r => r.mhz));
  showLive();
  if ((hflags & 1) && !resumed) pilots.forEach(p => { p.t.length = p.raw.length = p.filt.length = p.flags.length = 0; p.s = newSummary(); });
  setMode(hflags & 2 ? "node" : "scan");
  recs.forEach((r, k) => {
    const p = pilots[k];
    const failed = r.flags & FLAG.FAIL;
    const t = chipSeconds(r.t);
    // In node mode a record repeats each frequency's latest reading until
    // the host comes back to it: keep only new readings.
    if (p.t.length && t === p.t[p.t.length - 1]) return;
    const raw = failed ? NaN : r.raw / 100, filt = r.filt / 100;
    p.t.push(t);
    p.raw.push(raw);
    p.filt.push(filt);
    p.flags.push(r.flags);
    summaryAdd(p.s, t, raw, filt);
    p.lastFlags = r.flags;
    p.clips += r.clips;
    lastGain = r.gain;
    const tCut = p.t[p.t.length - 1] - HISTORY_S;
    if (p.t[0] < tCut - 5) {
      const n = lowerBound(p.t, tCut);
      p.t.splice(0, n); p.raw.splice(0, n); p.filt.splice(0, n); p.flags.splice(0, n);
      summaryTrim(p.s, tCut);
    }
  });
  spectrumView?.updateLive(recs.map(r => ({ mhz: r.mhz, filt: r.flags & FLAG.FAIL ? NaN : r.filt / 100 })));
  if (recording) {
    recRows.push([seq, ...recs.flatMap(r => [r.t, r.raw / 100, r.filt / 100, r.flags])].join(","));
    if (recRows.length % 125 === 0) $("recInfo").textContent = `${recRows.length} cycles`;
  }
}

let mode = null;
function setMode(m) {
  if (m === mode) return;
  mode = m;
  $("modeTag").textContent = m === "node" ? "tuned by FPVZasechka" : "scanning";
}

function lowerBound(arr, v) {
  let lo = 0, hi = arr.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m] < v) lo = m + 1; else hi = m; }
  return lo;
}

// ---- cards -------------------------------------------------------------------
const BAR_LO = -5, BAR_HI = 40;   // the fixed chart scale

function buildCards() {
  const el = $("cards");
  el.innerHTML = "";
  pilots.forEach((p, k) => {
    const d = document.createElement("div");
    d.className = "card" + (p.hidden ? " hidden" : "");
    const col = COLORS[k % COLORS.length];
    d.innerHTML = `<div class="top"><span class="sw" style="background:${col}"></span><span class="name">${p.name}</span>
        <label class="card-toggle"><input type="checkbox" aria-label="Show ${p.name} on the charts" ${p.hidden ? "" : "checked"}></label></div>
      <div class="mhz">${p.mhz} MHz</div>
      <div class="val" id="cVal${k}">–<small>dB</small></div>
      <div class="bar"><i id="cBar${k}" style="background:${col}"></i></div>
      <dl><dt>readings/s</dt><dd id="cRate${k}">–</dd>
          <dt id="cRiseK${k}">min / max</dt><dd id="cRise${k}">–</dd></dl>
      <div class="flags" id="cFlags${k}"></div>
      <canvas class="spark" id="cSpark${k}"></canvas>`;
    const box = d.querySelector("input");
    box.onchange = () => { p.hidden = !box.checked; d.classList.toggle("hidden", p.hidden); };
    el.appendChild(d);
  });
  $("chanSub").textContent = pilots.length ? `${pilots.length} channel${pilots.length > 1 ? "s" : ""}` : "";
}

function setAllHidden(hidden) {
  pilots.forEach(p => { p.hidden = hidden; });
  document.querySelectorAll("#cards .card").forEach(c => {
    c.classList.toggle("hidden", hidden);
    c.querySelector("input").checked = !hidden;
  });
}

function windowStats(p, secs) {
  const n = p.t.length;
  if (n < 2) return null;
  const tEnd = p.t[n - 1], j = lowerBound(p.t, tEnd - secs);
  let mn = Infinity, mx = -Infinity, sum = 0, cnt = 0, gap = 0, fails = 0, fl = 0;
  for (let i = j; i < n; i++) {
    const v = p.filt[i];
    if (!isNaN(v)) { mn = Math.min(mn, v); mx = Math.max(mx, v); sum += v; cnt++; }
    if (i > j) gap = Math.max(gap, p.t[i] - p.t[i - 1]);
    if (p.flags[i] & FLAG.FAIL) fails++;
    fl |= p.flags[i];
  }
  const span = tEnd - p.t[j];
  return { mn, mx, mean: cnt ? sum / cnt : NaN, gapMs: gap * 1000, rate: span > 0 ? (n - 1 - j) / span : 0, fails, fl };
}

function drawSpark(p, k) {
  const cv = $(`cSpark${k}`);
  if (!cv || !cv.offsetParent) return;
  const { ctx, W, H } = fitCanvas(cv);
  ctx.clearRect(0, 0, W, H);
  // From the 5 ms summary: the last 10 s, one point per pixel column (the
  // highest), so a short pass still shows.
  const s = p.s, n = s.t.length;
  if (n < 2) return;
  const tEnd = s.t[n - 1] + BUCKET_S, t0 = tEnd - 10;
  const j = lowerBound(s.t, t0);
  let lo = Infinity, hi = -Infinity;
  for (let i = j; i < n; i++) { lo = Math.min(lo, s.fMin[i]); hi = Math.max(hi, s.fMax[i]); }
  if (!isFinite(lo)) return;
  if (hi - lo < 6) { const m = (hi + lo) / 2; lo = m - 3; hi = m + 3; }
  const cols = Math.max(2, Math.floor(W)), top = new Float32Array(cols).fill(NaN);
  for (let i = j; i < n; i++) {
    const c = Math.min(cols - 1, Math.floor((s.t[i] - t0) / 10 * cols)), v = s.fMax[i];
    if (!(top[c] >= v)) top[c] = v;
  }
  ctx.strokeStyle = COLORS[k % COLORS.length];
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  let pen = false;
  for (let c = 0; c < cols; c++) {
    if (isNaN(top[c])) continue;
    const x = c * W / cols, y = H - 2 - (top[c] - lo) / (hi - lo) * (H - 4);
    pen ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
    pen = true;
  }
  ctx.stroke();
}

function renderCards() {
  let worstGap = 0, minRate = Infinity;
  pilots.forEach((p, k) => {
    const s = windowStats(p, 2);
    if (!s) return;
    const v = p.filt[p.filt.length - 1];
    $(`cVal${k}`).innerHTML = `${v.toFixed(1)}<small>dB</small>`;
    const frac = p.floor === null ? (v - BAR_LO) / (BAR_HI - BAR_LO) : (v - p.floor) / 30;
    $(`cBar${k}`).style.width = `${Math.round(Math.max(0, Math.min(1, frac)) * 100)}%`;
    $(`cRate${k}`).textContent = s.rate.toFixed(0);
    if (p.floor === null) {
      // Over the sparkline's 10 s, from the summary.
      const sm = p.s, j0 = lowerBound(sm.t, sm.t[sm.t.length - 1] - 10);
      const w = { mn: Infinity, mx: -Infinity };
      for (let i = j0; i < sm.t.length; i++) { w.mn = Math.min(w.mn, sm.fMin[i]); w.mx = Math.max(w.mx, sm.fMax[i]); }
      $(`cRiseK${k}`).textContent = "min / max";
      $(`cRise${k}`).textContent = `${w.mn.toFixed(0)} / ${w.mx.toFixed(0)}`;
    } else {
      const rise = v - p.floor;
      $(`cRiseK${k}`).textContent = "above floor";
      $(`cRise${k}`).textContent = `${rise >= 0 ? "+" : ""}${rise.toFixed(1)} dB`;
      $(`cRise${k}`).style.color = rise > 6 ? "var(--ok)" : "";
    }
    const f = [];
    if (s.fl & FLAG.FAIL) f.push(["bad", `capture failed ×${s.fails}`]);
    if (s.fl & FLAG.CLIP) f.push(["warn", "clipping: lower the gain"]);
    if (s.fl & FLAG.GAIN) f.push(["warn", "gain moved"]);
    if (s.fl & FLAG.FALLBACK) f.push(["warn", "stock fallback"]);
    $(`cFlags${k}`).innerHTML = f.map(([c, t]) => `<span class="chip ${c}">${t}</span>`).join("");
    drawSpark(p, k);
    worstGap = Math.max(worstGap, s.gapMs);
    minRate = Math.min(minRate, s.rate);
  });
  setStat("stCycle", lastCycleUs ? (lastCycleUs / 1000).toFixed(2) : "-");
  setStat("stRate", isFinite(minRate) ? minRate.toFixed(0) : "-", minRate < 110 ? "warn" : "");
  setStat("stGap", worstGap ? worstGap.toFixed(1) : "-", worstGap > 10 ? "warn" : "");
  setStat("stSeq", link.lost, link.lost ? "bad" : "");
  setStat("stCrc", link.crc, link.crc ? "bad" : "");
  setStat("stDrops", link.drops, link.drops ? "warn" : "");
  setStat("stGain", lastGain === null ? "-" : lastGain + (lastGainMax ? ` / ${lastGainMax}` : ""));
}

function setStat(id, v, cls) {
  const el = $(id);
  el.querySelector("b").textContent = v;
  el.className = "stat" + (cls ? " " + cls : "");
}

// ---- charts ------------------------------------------------------------------
function fitCanvas(cv) {
  const r = cv.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
  const w = Math.round(r.width * dpr), h = Math.round(r.height * dpr);
  if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
  const ctx = cv.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, W: r.width, H: r.height };
}

function niceStep(range, target) {
  const raw = range / target, p = 10 ** Math.floor(Math.log10(raw)), m = raw / p;
  return p * (m < 1.5 ? 1 : m < 3 ? 2 : m < 7 ? 5 : 10);
}

const AXIS_FONT = '11px "IBM Plex Sans", sans-serif';
function drawAxes(ctx, box, x0, x1, y0, y1, xFmt) {
  ctx.font = AXIS_FONT;
  ctx.strokeStyle = "#252a32";
  ctx.fillStyle = "#8a919c";
  ctx.lineWidth = 1;
  const ys = niceStep(y1 - y0, 6);
  for (let v = Math.ceil(y0 / ys) * ys; v <= y1; v += ys) {
    const y = Math.round(box.Y(v)) + 0.5;
    ctx.beginPath(); ctx.moveTo(box.l, y); ctx.lineTo(box.r, y); ctx.stroke();
    ctx.fillText(v.toFixed(ys < 1 ? 1 : 0), 4, y + 4);
  }
  const xs = niceStep(x1 - x0, Math.max(2, Math.floor((box.r - box.l) / 70)));
  for (let v = Math.ceil(x0 / xs) * xs; v <= x1; v += xs) {
    const x = Math.round(box.X(v)) + 0.5;
    ctx.beginPath(); ctx.moveTo(x, box.t); ctx.lineTo(x, box.b); ctx.stroke();
    ctx.fillText(xFmt(v), x - 12, box.b + 14);
  }
}

let frozenEnd = null;   // chip time at which the chart was paused
let hoverX = null;

function chartView() {
  const span = +$("selWindow").value;
  let tEnd = frozenEnd;
  if (tEnd === null) {
    tEnd = -Infinity;
    pilots.forEach(p => { if (p.t.length) tEnd = Math.max(tEnd, p.t[p.t.length - 1]); });
  }
  return { span, tEnd, t0: tEnd - span, mode: $("selSeries").value };
}

function emptyMessage(ctx, W, H, text) {
  ctx.fillStyle = "#8a919c"; ctx.font = '13px "IBM Plex Sans", sans-serif';
  ctx.fillText(text, 40, H / 2);
}

function renderChart() {
  const cv = $("chart"), { ctx, W, H } = fitCanvas(cv);
  ctx.clearRect(0, 0, W, H);
  const v = chartView();
  if (!isFinite(v.tEnd)) { emptyMessage(ctx, W, H, "Waiting for readings…"); return; }
  const useSummary = v.span / Math.max(1, W - 124) >= BUCKET_S;
  let y0 = BAR_LO, y1 = BAR_HI;
  if ($("selY").value === "auto") {
    y0 = Infinity; y1 = -Infinity;
    pilots.forEach(p => {
      if (p.hidden) return;
      const s = p.s;
      for (let j = lowerBound(s.t, v.t0 - BUCKET_S); j < s.t.length; j++) {
        for (const [lo, hi] of v.mode === "filt" ? [[s.fMin, s.fMax]] : v.mode === "raw" ? [[s.rMin, s.rMax]]
                                                     : [[s.rMin, s.rMax], [s.fMin, s.fMax]]) {
          if (!isNaN(lo[j])) { y0 = Math.min(y0, lo[j]); y1 = Math.max(y1, hi[j]); }
        }
      }
    });
    if (!isFinite(y0)) { y0 = BAR_LO; y1 = BAR_HI; }
    const pad = Math.max(1, (y1 - y0) * 0.08);
    y0 -= pad; y1 += pad;
  }
  const box = { l: 34, r: W - 90, t: 8, b: H - 20 };   // right margin holds the live labels
  box.X = t => box.l + (t - v.t0) / v.span * (box.r - box.l);
  box.Y = d => box.b - (d - y0) / (y1 - y0) * (box.b - box.t);
  drawAxes(ctx, box, -v.span, 0, y0, y1, x => x.toFixed(0) + "s");
  ctx.save();
  ctx.beginPath(); ctx.rect(box.l, box.t, box.r - box.l, box.b - box.t); ctx.clip();
  ctx.lineJoin = "round";
  pilots.forEach((p, k) => {
    if (p.hidden) return;
    const series = v.mode === "filt" ? [[p.filt, 2, 1, false]] : v.mode === "raw" ? [[p.raw, 1.2, 1, true]]
                                                         : [[p.raw, 1, 0.35, true], [p.filt, 2, 1, false]];
    for (const [a, lw, alpha, isRaw] of series) {
      ctx.strokeStyle = COLORS[k % COLORS.length];
      ctx.globalAlpha = alpha;
      ctx.lineWidth = lw;
      if (useSummary) { strokeSummary(ctx, box, v, p.s, isRaw); continue; }
      // One column per pixel: its first, lowest, highest and last reading.
      // The same picture as drawing every reading, peaks included, at a cost
      // that doesn't grow with the window (60 s is ~500,000 readings).
      ctx.beginPath();
      let pen = false, col = null, have = false, first = 0, mn = 0, mx = 0, last = 0;
      const flush = () => {
        if (!have) return;
        const x = box.l + col + 0.5;
        pen ? ctx.lineTo(x, box.Y(first)) : ctx.moveTo(x, box.Y(first));
        if (mx !== mn) { ctx.lineTo(x, box.Y(mn)); ctx.lineTo(x, box.Y(mx)); }
        ctx.lineTo(x, box.Y(last));
        pen = true;
        have = false;
      };
      for (let i = Math.max(0, lowerBound(p.t, v.t0) - 1); i < p.t.length && p.t[i] <= v.tEnd; i++) {
        const val = a[i];
        if (isNaN(val)) { flush(); pen = false; continue; }
        const c = Math.floor(box.X(p.t[i]) - box.l);
        if (c !== col) { flush(); col = c; }
        if (!have) { first = mn = mx = val; have = true; }
        else { if (val < mn) mn = val; if (val > mx) mx = val; }
        last = val;
      }
      flush();
      ctx.stroke();
    }
  });
  ctx.restore();
  ctx.globalAlpha = 1;
  drawLiveLabels(ctx, box, v);
  if (hoverX !== null) drawHover(box, v);
  else $("tip").style.display = "none";
}

// One series from the 5 ms summary: per pixel column its first, lowest,
// highest and last value, as the per-reading path draws it.
function strokeSummary(ctx, box, v, s, raw) {
  const T = s.t, mnA = raw ? s.rMin : s.fMin, mxA = raw ? s.rMax : s.fMax;
  const fA = raw ? s.rMin : s.fFirst, lA = raw ? s.rMax : s.fLast;
  ctx.beginPath();
  let pen = false, col = null, have = false, first = 0, mn = 0, mx = 0, last = 0, prevT = -Infinity;
  const flush = () => {
    if (!have) return;
    const x = box.l + col + 0.5;
    pen ? ctx.lineTo(x, box.Y(first)) : ctx.moveTo(x, box.Y(first));
    if (mx !== mn) { ctx.lineTo(x, box.Y(mn)); ctx.lineTo(x, box.Y(mx)); }
    ctx.lineTo(x, box.Y(last));
    pen = true;
    have = false;
  };
  for (let j = lowerBound(T, v.t0 - BUCKET_S); j < T.length && T[j] <= v.tEnd; j++) {
    if (isNaN(mnA[j]) || T[j] - prevT > GAP_S) { flush(); pen = false; }
    prevT = T[j];
    if (isNaN(mnA[j])) continue;
    const c = Math.floor(box.X(T[j] + BUCKET_S / 2) - box.l);
    if (c !== col) { flush(); col = c; }
    if (!have) { first = fA[j]; mn = mnA[j]; mx = mxA[j]; have = true; }
    else { if (mnA[j] < mn) mn = mnA[j]; if (mxA[j] > mx) mx = mxA[j]; }
    last = lA[j];
  }
  flush();
  ctx.stroke();
}

// A label at the right end of each visible line: channel name and its latest
// value (the value at the paused time when paused). Labels are pushed apart
// so they never overlap, with a leader line back to the line's end.
function drawLiveLabels(ctx, box, v) {
  const series = v.mode === "raw" ? "raw" : "filt";
  const gap = 15;
  const labels = [];
  pilots.forEach((p, k) => {
    if (p.hidden || !p.t.length) return;
    let j = lowerBound(p.t, v.tEnd + 1e-9) - 1;
    while (j >= 0 && isNaN(p[series][j])) j--;
    if (j < 0 || p.t[j] < v.t0) return;
    const val = p[series][j];
    const y = Math.max(box.t + 6, Math.min(box.b - 6, box.Y(val)));
    labels.push({ k, name: p.name, val, x: box.X(p.t[j]), yLine: box.Y(val), y });
  });
  labels.sort((a, b) => a.y - b.y);
  for (let i = 1; i < labels.length; i++) labels[i].y = Math.max(labels[i].y, labels[i - 1].y + gap);
  const over = labels.length ? labels[labels.length - 1].y - (box.b - 6) : 0;
  if (over > 0) labels.forEach(l => { l.y -= over; });
  for (let i = labels.length - 2; i >= 0; i--) labels[i].y = Math.min(labels[i].y, labels[i + 1].y - gap);
  ctx.font = '500 12px "IBM Plex Sans", sans-serif';
  ctx.textBaseline = "middle";
  labels.forEach(l => {
    const col = COLORS[l.k % COLORS.length];
    ctx.strokeStyle = col;
    ctx.globalAlpha = 0.6;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(l.x, Math.max(box.t, Math.min(box.b, l.yLine)));
    ctx.lineTo(box.r + 4, l.y);
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.fillStyle = col;
    ctx.beginPath();
    ctx.arc(l.x, Math.max(box.t, Math.min(box.b, l.yLine)), 2.5, 0, 2 * Math.PI);
    ctx.fill();
    ctx.fillStyle = "#d4d8de";   // label text in ink; the dot and leader carry the colour
    ctx.fillText(`${l.name} ${l.val.toFixed(1)}`, box.r + 7, l.y);
  });
  ctx.textBaseline = "alphabetic";
}

function drawHover(box, v) {
  const cv = $("chart"), ctx = cv.getContext("2d");
  if (hoverX < box.l || hoverX > box.r) { $("tip").style.display = "none"; return; }
  const t = v.t0 + (hoverX - box.l) / (box.r - box.l) * v.span;
  ctx.strokeStyle = "#8a919c"; ctx.setLineDash([4, 4]);
  ctx.beginPath(); ctx.moveTo(hoverX, box.t); ctx.lineTo(hoverX, box.b); ctx.stroke();
  ctx.setLineDash([]);
  let html = `<div class="dim">${(t - v.tEnd).toFixed(2)} s</div>`;
  pilots.forEach((p, k) => {
    if (p.hidden || !p.t.length) return;
    let j = lowerBound(p.t, t);
    if (j >= p.t.length) j = p.t.length - 1;
    if (j > 0 && Math.abs(p.t[j - 1] - t) < Math.abs(p.t[j] - t)) j--;
    const raw = isNaN(p.raw[j]) ? "fail" : p.raw[j].toFixed(1);
    html += `<div><span class="sw" style="background:${COLORS[k % COLORS.length]}"></span>${p.name} ` +
            `${p.filt[j].toFixed(1)} dB <span class="dim">(raw ${raw})</span></div>`;
  });
  const tip = $("tip");
  tip.innerHTML = html;
  tip.style.display = "block";
  const left = hoverX + 14 + tip.offsetWidth > box.r ? hoverX - 14 - tip.offsetWidth : hoverX + 14;
  tip.style.left = Math.max(0, Math.min(left, cv.clientWidth - tip.offsetWidth)) + "px";
  tip.style.top = "10px";
}

$("chart").addEventListener("pointermove", e => { if (e.pointerType !== "touch") hoverX = e.offsetX; });
$("chart").addEventListener("pointerdown", e => { hoverX = e.offsetX; });
$("chart").addEventListener("mouseleave", () => { hoverX = null; });

// ---- waterfall -----------------------------------------------------------------
// Every channel down the chart window, newest at the top. A cell is the highest
// reading in its time slice, so a burst shorter than a slice still shows.
const WF_STOPS = [[0, [12, 16, 28]], [0.35, [24, 92, 170]], [0.6, [57, 160, 229]], [0.8, [176, 214, 250]], [1, [255, 255, 255]]];
function wfColor(x) {   // one hue, dark to light, over 0..1
  x = Math.min(1, Math.max(0, x));
  for (let i = 1; i < WF_STOPS.length; i++) {
    const [b, cb] = WF_STOPS[i], [a, ca] = WF_STOPS[i - 1];
    if (x <= b) return ca.map((c, k) => Math.round(c + (cb[k] - c) * (x - a) / (b - a)));
  }
  return WF_STOPS[WF_STOPS.length - 1][1];
}

let wf = null;   // the last render, for the tooltip: { box, rows, n, slice, db }
const wfImage = document.createElement("canvas");

function renderWaterfall() {
  const cv = $("wf"), { ctx, W, H } = fitCanvas(cv);
  ctx.clearRect(0, 0, W, H);
  const v = chartView(), n = pilots.length;
  wf = null;
  if (!isFinite(v.tEnd) || !n) { emptyMessage(ctx, W, H, "Waiting for readings…"); return; }
  const compact = W < 500;
  const box = { l: compact ? 34 : 44, r: W - (compact ? 42 : 58), t: 4, b: H - (compact && n > 4 ? 36 : 20) };
  const rows = Math.max(1, Math.round(box.b - box.t)), slice = v.span / rows;
  const db = new Float32Array(rows * n).fill(NaN);
  pilots.forEach((p, k) => {
    const s = p.s, a = v.mode === "filt" ? s.fMax : s.rMax;
    for (let i = lowerBound(s.t, v.t0); i < s.t.length && s.t[i] <= v.tEnd; i++) {
      const r = Math.floor((v.tEnd - s.t[i]) / slice), j = r * n + k;
      if (r < 0 || r >= rows || isNaN(a[i])) continue;
      if (!(db[j] >= a[i])) db[j] = a[i];
    }
  });
  let lo = BAR_LO, hi = BAR_HI;
  if ($("selY").value === "auto") {
    lo = Infinity; hi = -Infinity;
    db.forEach(x => { if (!isNaN(x)) { lo = Math.min(lo, x); hi = Math.max(hi, x); } });
    if (!(hi > lo)) { lo = BAR_LO; hi = BAR_HI; }
  }
  wfImage.width = n; wfImage.height = rows;
  const ictx = wfImage.getContext("2d"), img = ictx.createImageData(n, rows);
  for (let j = 0; j < rows * n; j++) {
    const c = isNaN(db[j]) ? [17, 19, 23] : wfColor((db[j] - lo) / (hi - lo));
    img.data[4 * j] = c[0]; img.data[4 * j + 1] = c[1]; img.data[4 * j + 2] = c[2]; img.data[4 * j + 3] = 255;
  }
  ictx.putImageData(img, 0, 0);
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(wfImage, box.l, box.t, box.r - box.l, box.b - box.t);
  // Channel names under their columns, and gaps between the columns.
  const colW = (box.r - box.l) / n;
  ctx.font = AXIS_FONT;
  pilots.forEach((p, k) => {
    ctx.fillStyle = "#c3c8d0";
    const label = p.name, w = ctx.measureText(label).width, cx = box.l + colW * (k + 0.5);
    if (compact) {
      ctx.fillStyle = COLORS[k % COLORS.length];
      ctx.fillText(label, cx - w / 2, box.b + 13 + (n > 4 ? (k % 2) * 14 : 0));
    } else {
      ctx.fillText(label, cx - w / 2 + 6, box.b + 13);
      ctx.fillStyle = COLORS[k % COLORS.length];
      ctx.fillRect(cx - w / 2 - 4, box.b + 6, 7, 7);
    }
    if (k) { ctx.fillStyle = "#191c21"; ctx.fillRect(box.l + colW * k - 1, box.t, 2, box.b - box.t); }
  });
  // Seconds ago, down the left.
  ctx.fillStyle = "#8a919c";
  const ts = niceStep(v.span, 5);
  for (let s = 0; s <= v.span + 1e-9; s += ts) ctx.fillText((s ? "-" : "") + s.toFixed(0) + " s", 2, box.t + s / slice + 4);
  // The colour scale, down the right.
  const lx = box.r + 10;
  for (let y = box.t; y < box.b; y++) {
    const c = wfColor(1 - (y - box.t) / (box.b - box.t));
    ctx.fillStyle = `rgb(${c[0]},${c[1]},${c[2]})`;
    ctx.fillRect(lx, y, 10, 1);
  }
  ctx.fillStyle = "#8a919c";
  const ds = niceStep(hi - lo, 5);
  for (let d = Math.ceil(lo / ds) * ds; d <= hi; d += ds) {
    ctx.fillText(d.toFixed(0), lx + 13, box.b - (d - lo) / (hi - lo) * (box.b - box.t) + 4);
  }
  wf = { box, rows, n, slice, db, colW };
}

function inspectWaterfall(e) {
  const tip = $("wfTip");
  if (spectrumView?.ownsWaterfall()) { tip.style.display = "none"; return; }
  if (!wf) { tip.style.display = "none"; return; }
  const r = $("wf").getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
  const k = Math.floor((x - wf.box.l) / wf.colW), row = Math.floor(y - wf.box.t);
  if (k < 0 || k >= wf.n || row < 0 || row >= wf.rows) { tip.style.display = "none"; return; }
  const d = wf.db[row * wf.n + k], p = pilots[k];
  tip.innerHTML = `<span class="sw" style="background:${COLORS[k % COLORS.length]}"></span>${p.name} · ${p.mhz} MHz<br>` +
    `${(row * wf.slice).toFixed(1)} s ago · ${isNaN(d) ? "no reading" : d.toFixed(1) + " dB"}`;
  tip.style.display = "block";
  tip.style.left = Math.max(0, Math.min(x + 14, r.width - tip.offsetWidth)) + "px";
  tip.style.top = Math.max(0, Math.min(y + 10, r.height - tip.offsetHeight)) + "px";
}
$("wf").addEventListener("pointermove", e => { if (e.pointerType !== "touch") inspectWaterfall(e); });
$("wf").addEventListener("pointerdown", inspectWaterfall);
$("wf").addEventListener("mouseleave", () => { $("wfTip").style.display = "none"; });

// ---- capture spectrum ----------------------------------------------------------
let cap = null;      // { id, lo, gain, total, words: Uint32Array, got }
let spec = null;     // { f[], db[], lo, pilots[] }

function onCaptureChunk(dv, p) {
  const id = dv.getUint16(0, true), lo = dv.getUint16(2, true), gain = dv.getUint8(4), bw = dv.getUint8(5);
  const total = dv.getUint16(6, true), first = dv.getUint16(8, true), count = dv.getUint16(10, true);
  if (!cap || cap.id !== id) cap = { id, lo, gain, bw, total, words: new Uint32Array(total), got: 0 };
  for (let i = 0; i < count; i++) cap.words[first + i] = dv.getUint32(12 + 4 * i, true);
  cap.got += count;
  if (cap.got >= cap.total) { analyseCapture(cap); cap = null; }
}

function fftInPlace(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2;
        const xr = re[b] * cr - im[b] * ci, xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr; im[b] = im[a] - xi;
        re[a] += xr; im[a] += xi;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
}

function analyseCapture(c) {
  const n = c.total, I = new Float64Array(n), Q = new Float64Array(n);
  let mi = 0, mq = 0, clips = 0, gmin = 127, gmax = 0;
  for (let k = 0; k < n; k++) {
    const w = c.words[k];
    I[k] = (w << 22) >> 22;
    Q[k] = (w << 12) >> 22;
    const g = (w >>> 20) & 0x7F;
    gmin = Math.min(gmin, g); gmax = Math.max(gmax, g);
    if (I[k] >= 511 || I[k] <= -512 || Q[k] >= 511 || Q[k] <= -512) clips++;
    mi += I[k]; mq += Q[k];
  }
  mi /= n; mq /= n;
  const seg = 512, segs = Math.floor(n / seg), psd = new Float64Array(seg);
  const win = Float64Array.from({ length: seg }, (_, k) => 0.5 - 0.5 * Math.cos(2 * Math.PI * k / seg));
  const wsum = win.reduce((a, b) => a + b, 0);
  for (let s = 0; s < segs; s++) {
    const re = new Float64Array(seg), im = new Float64Array(seg);
    for (let k = 0; k < seg; k++) { re[k] = (I[s * seg + k] - mi) * win[k]; im[k] = (Q[s * seg + k] - mq) * win[k]; }
    fftInPlace(re, im);
    for (let k = 0; k < seg; k++) psd[k] += (re[k] * re[k] + im[k] * im[k]) / (wsum * wsum * segs);
  }
  // Bin k is baseband frequency fb; the RF offset above the LO is SPECTRUM_SIGN * fb.
  const pts = [];
  for (let k = 0; k < seg; k++) {
    const fb = (k < seg / 2 ? k : k - seg) * FS_MHZ / seg;
    pts.push({ f: SPECTRUM_SIGN * fb, p: psd[k] });
  }
  pts.sort((a, b) => a.f - b.f);
  const bandDb = (center, half = 4) => {
    let s = 0;
    pts.forEach(q => { if (Math.abs(q.f - center) <= half) s += q.p; });
    return 10 * Math.log10(s + 1e-12);
  };
  const near = pilots.map(p => ({ name: p.name, mhz: p.mhz, off: p.mhz - c.lo }))
                     .filter(p => Math.abs(p.off) <= 36 && Math.abs(p.off) >= 2);
  near.forEach(p => { p.sig = bandDb(p.off); p.mir = bandDb(-p.off); });
  spec = { f: pts.map(q => q.f), db: pts.map(q => 10 * Math.log10(q.p + 1e-12)), lo: c.lo, near };
  $("capInfo").textContent = `LO ${c.lo} MHz · ${n} samples · gain field ${gmin === gmax ? gmin : gmin + "-" + gmax}` +
    ` · ${c.bw ? "wide" : "narrow"} · DC ${mi.toFixed(1)}/${mq.toFixed(1)} LSB · clipped ${clips}`;
  $("irTable").innerHTML = near.length ?
    `<table class="ir"><tr><th>channel</th><th>offset</th><th>band dB</th><th>mirror dB</th><th>image rejection</th></tr>` +
    near.map(p => `<tr><td>${p.name}</td><td>${p.off > 0 ? "+" : ""}${p.off} MHz</td><td>${p.sig.toFixed(1)}</td>` +
                   `<td>${p.mir.toFixed(1)}</td><td>${(p.sig - p.mir).toFixed(1)} dB</td></tr>`).join("") + "</table>"
    : `<span class="dim">No scanned channel within ±36 MHz of this LO.</span>`;
  renderSpectrum();
}

function renderSpectrum() {
  const cv = $("spec");
  if (!cv.offsetParent) return;   // hidden (Advanced off)
  const { ctx, W, H } = fitCanvas(cv);
  ctx.clearRect(0, 0, W, H);
  if (!spec) { emptyMessage(ctx, W, H, "No capture yet. A capture pauses the scan for a moment."); return; }
  const y1 = Math.ceil(Math.max(...spec.db) / 10) * 10 + 5, y0 = Math.min(-30, Math.floor(Math.min(...spec.db) / 10) * 10);
  const box = { l: 34, r: W - 8, t: 8, b: H - 20 };
  box.X = f => box.l + (f + 40) / 80 * (box.r - box.l);
  box.Y = d => box.b - (d - y0) / (y1 - y0) * (box.b - box.t);
  drawAxes(ctx, box, -40, 40, y0, y1, x => (x > 0 ? "+" : "") + x.toFixed(0));
  spec.near.forEach(p => {
    const k = pilots.findIndex(q => q.mhz === p.mhz), col = COLORS[k % COLORS.length];
    ctx.fillStyle = col; ctx.globalAlpha = 0.16;
    ctx.fillRect(box.X(p.off - 4), box.t, box.X(p.off + 4) - box.X(p.off - 4), box.b - box.t);
    ctx.globalAlpha = 0.07;
    ctx.fillRect(box.X(-p.off - 4), box.t, box.X(-p.off + 4) - box.X(-p.off - 4), box.b - box.t);
    ctx.globalAlpha = 1; ctx.font = AXIS_FONT;
    ctx.fillStyle = "#d4d8de"; ctx.fillText(p.name, box.X(p.off) - 8, box.t + 12);
    ctx.fillStyle = "#8a919c"; ctx.fillText("mirror", box.X(-p.off) - 16, box.t + 12);
  });
  ctx.strokeStyle = "#e3e6eb"; ctx.lineWidth = 1.3; ctx.beginPath();
  spec.f.forEach((f, i) => { const x = box.X(f), y = box.Y(spec.db[i]); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
  ctx.stroke();
  ctx.fillStyle = "#8a919c"; ctx.font = AXIS_FONT;
  ctx.fillText("MHz from LO (" + spec.lo + ")", box.r - 110, box.b - 6);
}

// ---- channel editor -------------------------------------------------------------
let edSel = [];
const ED_MAIN = { lo: 5630, hi: 5960, bands: ["R", "A", "B", "E", "F"] };
const ED_LOW = { lo: 5340, hi: 5640, bands: ["L"] };

function openEditor() {
  edSel = pilots.map(p => p.mhz);
  drawEditor();
  $("editor").showModal();
}

function toggleCh(mhz) {
  const i = edSel.indexOf(mhz);
  if (i >= 0) edSel.splice(i, 1);
  else if (edSel.length < MAX_PILOTS) edSel.push(mhz);
  drawEditor();
}

function drawEditor() {
  const band = $("edBand").value;
  $("edChannels").replaceChildren();
  BANDS[band].forEach((mhz, i) => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = `${band}${i + 1} · ${mhz} MHz`;
    button.classList.toggle("on", edSel.includes(mhz));
    button.setAttribute("aria-pressed", String(edSel.includes(mhz)));
    button.disabled = mhz < MIN_MHZ || mhz > MAX_MHZ;
    button.onclick = () => toggleCh(mhz);
    $("edChannels").appendChild(button);
  });
  const svg = $("edSvg"), NS = "http://www.w3.org/2000/svg";
  const W = 940, labelW = 96, rowH = 46, axisH = 22, gapH = 24;
  const sections = [ED_MAIN, ED_LOW];
  const H = sections.reduce((h, s) => h + axisH + s.bands.length * rowH, 0) + gapH;
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.innerHTML = "";
  const el = (tag, attrs, parent = svg) => {
    const e = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    parent.appendChild(e);
    return e;
  };
  const sel = new Set(edSel);
  let y = 0;
  sections.forEach((s, si) => {
    const X = f => labelW + 10 + (f - s.lo) / (s.hi - s.lo) * (W - labelW - 20);
    // Frequency axis
    for (let f = Math.ceil(s.lo / 50) * 50; f <= s.hi; f += 50) {
      const t = el("text", { x: X(f), y: y + 14, fill: "#8a919c", "font-size": 11, "text-anchor": "middle" });
      t.textContent = f;
      el("line", { x1: X(f), x2: X(f), y1: y + axisH, y2: y + axisH + s.bands.length * rowH, stroke: "#22262d" });
    }
    y += axisH;
    s.bands.forEach(b => {
      const g = el("g", { class: "bandbtn" });
      el("rect", { x: 2, y: y + 5, width: labelW - 6, height: rowH - 10, rx: 6, fill: "#1f232a", stroke: "#353b45" }, g);
      const t1 = el("text", { x: labelW / 2 - 1, y: y + rowH / 2 - 1, fill: "#e8eaee", "font-size": 14, "font-weight": 700, "text-anchor": "middle" }, g);
      t1.textContent = b;
      const t2 = el("text", { x: labelW / 2 - 1, y: y + rowH / 2 + 13, fill: "#8a919c", "font-size": 10, "text-anchor": "middle" }, g);
      t2.textContent = BAND_LABEL[b];
      g.addEventListener("click", () => {
        edSel = BANDS[b].filter(f => f >= MIN_MHZ && f <= MAX_MHZ).slice(0, MAX_PILOTS);
        drawEditor();
      });
      el("line", { x1: labelW, x2: W, y1: y + rowH, y2: y + rowH, stroke: "#22262d" });
      BANDS[b].forEach((f, i) => {
        const ok = f >= MIN_MHZ && f <= MAX_MHZ, on = sel.has(f);
        const k = edSel.indexOf(f), col = on ? COLORS[k % COLORS.length] : "#3a404a";
        const cx = X(f), base = y + rowH - 3, top = y + 7, half = (X(f + 9) - X(f - 9)) / 2;
        const g2 = el("g", { class: "ch" + (ok ? "" : " off") });
        // A bell for the channel's ~18 MHz of FM video.
        const d = `M${cx - half * 1.6},${base} C${cx - half * 0.7},${base} ${cx - half * 0.55},${top} ${cx},${top} ` +
                  `C${cx + half * 0.55},${top} ${cx + half * 0.7},${base} ${cx + half * 1.6},${base} Z`;
        el("path", { d, fill: col, "fill-opacity": on ? 0.95 : ok ? 0.35 : 0.12, stroke: on ? col : "none" }, g2);
        const n = el("text", { x: cx, y: y + rowH / 2 + 3, fill: on ? "#fff" : ok ? "#c3c8d0" : "#5c636e", "font-size": 12, "font-weight": 700, "text-anchor": "middle" }, g2);
        n.textContent = b + (i + 1);
        const m = el("text", { x: cx, y: y + rowH / 2 + 16, fill: on ? "#f0f3f7" : ok ? "#8a919c" : "#4e555f", "font-size": 9.5, "text-anchor": "middle" }, g2);
        m.textContent = f;
        const tt = el("title", {}, g2);
        tt.textContent = ok ? `${b}${i + 1} · ${f} MHz` : `${b}${i + 1} · ${f} MHz: out of the C5's range`;
        if (ok) g2.addEventListener("click", () => toggleCh(f));
      });
      y += rowH;
    });
    if (si === 0) y += gapH;
  });
  const extra = edSel.filter(f => !Object.values(BANDS).some(b => b.includes(f)));
  $("edCount").textContent = `${edSel.length} of ${MAX_PILOTS} selected` + (extra.length ? ` (incl. ${extra.join(", ")} MHz)` : "");
  $("edOk").disabled = !edSel.length;
}

// ---- serial --------------------------------------------------------------------
let port = null, reader = null, writer = null, scanning = true, connecting = false;
let receiverTransport = null;
// Set by the Disconnect button: the page then leaves the board alone (no
// reconnecting when it's replugged or reset, e.g. while it's being flashed)
// until Connect is pressed or the page is reloaded.
let userDisconnected = false;

async function openPort(p, quiet) {
  if (port || connecting) return;
  connecting = true;
  setConnState("busy", "Connecting…");
  try {
    await p.open({ baudRate: 115200, bufferSize: 1 << 16 });
    // Keep DTR and RTS low so opening the port doesn't reset the C5.
    await p.setSignals({ dataTerminalReady: false, requestToSend: false });
  } catch (e) {
    connecting = false;
    setConnected(false);
    slog("error", `open failed: ${e.message}`);
    if (!quiet) {
      const busy = /open|in use|access/i.test(e.message);
      notice(busy ? "The receiver's port is in use. Close RotorHazard, serial monitors and other tabs using it, then press Connect."
                  : `Couldn't open the receiver: ${e.message}`, "err");
    }
    return;
  }
  port = p;
  connecting = false;
  writer = port.writable.getWriter();
  Object.assign(link, { crc: 0, lost: 0, drops: 0, lastSeq: -1, dropsBase: null, dropsRaw: 0,
                        settleUntil: performance.now() + SETTLE_MS });
  rxBuf = new Uint8Array(0);
  Object.assign(health, { lost0: 0, drops0: 0, crc0: 0 });
  const info = p.getInfo();
  slog("conn", `connected (USB ${(info.usbVendorId || 0).toString(16)}:${(info.usbProductId || 0).toString(16)}${quiet ? ", automatic" : ""})`);
  notice("");
  setConnected(true);
  readLoop();
  await send("status");
  // A C5 that RotorHazard had, or that an S3 had stopped, starts scanning again.
  if (!pilots.length) setTimeout(() => { if (port && !pilots.length) send("scan on"); }, 1500);
  setTimeout(() => {
    if (port && !pilots.length) notice("Connected, but no readings yet. Is this a C5 running FPVZasechka C5 firmware? The Flash firmware button installs it.");
  }, 4000);
}

async function connect() {
  if (!receiverTransport) { notice("USB controls are still loading. Please try again.", "err"); return; }
  userDisconnected = false;
  let p;
  try {
    p = await receiverTransport.requestReceiver();
  } catch (e) {
    return;   // picker closed
  }
  await openPort(p, false);
}

async function readLoop() {
  reader = port.readable.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) feed(value);
    }
  } catch (e) {
    log(`Link error: ${e.message}\n`, "err");
    slog("error", `link error: ${e.message}`);
  } finally {
    reader.releaseLock();
    reader = null;
  }
  if (port) await disconnect(true);
}

async function disconnect(lost) {
  const p = port;
  port = null;
  spectrumLink.dispatchEvent(new Event("unavailable"));
  try { if (reader) await reader.cancel(); } catch (e) {}
  try { if (writer) { writer.releaseLock(); writer = null; } } catch (e) {}
  try { if (p) await p.close(); } catch (e) {}
  setConnected(false);
  slog("conn", lost ? "disconnected (board unplugged or reset)" : "disconnected (Disconnect pressed)");
  if (lost) notice("The receiver was disconnected. Plug it back in and the page reconnects.");
}

async function send(line) {
  if (!writer) return;
  log("> " + line + "\n", "me");
  slog("send", line);
  await writer.write(new TextEncoder().encode(line.trim() + "\n"));
}

function setConnState(state, text) {
  $("dot").className = "dot" + (state === "ok" ? " ok" : state === "busy" ? " busy" : "");
  $("connText").textContent = state === "ok" ? "Подключено" : state === "busy" ? "Подключаем…" : "Нет подключения";
}

function setConnected(on) {
  $("btnConnect").hidden = on;
  $("btnDisconnect").hidden = !on;
  $("btnConnect2").disabled = on;
  setRetuningControls(vtxActive || spectrumActive);
  setConnState(on ? "ok" : "", on ? "Connected" : "Not connected");
  if (!on) { $("modeTag").textContent = ""; mode = null; }
  if (on) showLive();
}

function setScanning(on) {
  scanning = on;
  $("btnScan").textContent = on ? "Остановить сканирование" : "Запустить сканирование";
  $("btnScan").classList.toggle("on", !on);
}

function showLive() {
  if (!$("live").hidden) return;
  $("intro").hidden = $("about").hidden = true;
  $("live").hidden = false;
  showLogsFromLink();
}

// ---- controls ------------------------------------------------------------------
$("btnConnect").onclick = connect;
$("btnConnect2").onclick = connect;
$("btnDisconnect").onclick = () => { userDisconnected = true; disconnect(false); };
$("btnLog").onclick = downloadLog;
$("btnVtx").onclick = () => {
  if (!port) { notice("Сначала подключи C5, чтобы проверить VTX.", "err"); return; }
  $("vtxSection").open = true;
  $("vtxSection").scrollIntoView({ behavior: "smooth", block: "start" });
};
mountVtx();
mountFullSpectrum();
$("btnScan").onclick = () => send(scanning ? "scan off" : "scan on");
$("btnPause").onclick = () => {
  if (frozenEnd === null) { frozenEnd = chartView().tEnd; $("btnPause").textContent = "Продолжить"; $("btnPause").classList.add("on"); }
  else { frozenEnd = null; $("btnPause").textContent = "Пауза"; $("btnPause").classList.remove("on"); }
};
$("btnFloor").onclick = () => pilots.forEach(p => { const s = windowStats(p, 2); if (s) p.floor = s.mean; });
$("btnRec").onclick = () => {
  if (!recording) {
    recording = true;
    recRows = [];
    $("btnRec").textContent = "Stop and save";
    $("btnRec").classList.add("on");
    $("recInfo").textContent = "recording…";
    return;
  }
  recording = false;
  $("btnRec").textContent = "Record CSV";
  $("btnRec").classList.remove("on");
  const head = "seq," + pilots.map(p => `${p.name}_t_us,${p.name}_raw,${p.name}_filt,${p.name}_flags`).join(",");
  const blob = new Blob([head + "\n" + recRows.join("\n") + "\n"], { type: "text/csv" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `c5mk-rssi-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}.csv`;
  a.click();
  $("recInfo").textContent = `saved ${recRows.length} cycles`;
};
$("btnAll").onclick = () => setAllHidden(false);
$("btnNone").onclick = () => setAllHidden(true);
$("btnEdit").onclick = openEditor;
$("btnPilots").onclick = () => { const v = $("inPilots").value.trim(); if (v) send("pilots " + v); };
$("btnApply").onclick = async () => {
  await send("gain " + $("inGain").value);
  await send("settle " + $("inSettle").value);
  await send("n " + $("selN").value);
  await send("alpha " + $("inAlpha").value);
  await send("bw " + $("selBw").value);
};
document.querySelectorAll("button.cmd").forEach(b => { b.onclick = () => send(b.dataset.cmd); });
$("btnSend").onclick = () => { const v = $("inCmd").value.trim(); if (v) { send(v); $("inCmd").value = ""; } };
$("inCmd").addEventListener("keydown", e => { if (e.key === "Enter") $("btnSend").click(); });
$("btnClear").onclick = () => { $("log").innerHTML = ""; };
$("btnCapture").onclick = () => send(`capture ${$("inLo").value} ${$("selCapN").value}`);
$("btnCapPilot").onclick = () => {
  const p = pilots.find(q => !q.hidden);
  if (p) { $("inLo").value = p.mhz - 10; $("btnCapture").click(); }
};

// Channel editor
document.querySelectorAll("[data-preset]").forEach(b => {
  b.onclick = () => { edSel = b.dataset.preset.split(",").map(Number); drawEditor(); };
});
$("edClear").onclick = () => { edSel = []; drawEditor(); };
$("edBand").onchange = drawEditor;
$("edCancel").onclick = () => $("editor").close();
$("edAdd").onclick = () => {
  const f = Math.round(+$("edCustom").value);
  if (f >= MIN_MHZ && f <= MAX_MHZ && !edSel.includes(f) && edSel.length < MAX_PILOTS) { edSel.push(f); drawEditor(); }
  $("edCustom").value = "";
};
$("edOk").onclick = () => {
  const list = [...edSel].sort((a, b) => a - b);
  $("editor").close();
  if (list.length) send("pilots " + list.join(","));
};

// Advanced view, remembered between visits.
const ADV_KEY = "c5mk.advanced";
function setAdvanced(on) {
  document.body.classList.toggle("advanced", on);
  $("advToggle").checked = on;
  try { localStorage.setItem(ADV_KEY, on ? "1" : "0"); } catch (e) {}
  if (on) requestAnimationFrame(renderSpectrum);
}
$("advToggle").onchange = () => setAdvanced($("advToggle").checked);
function showLogsFromLink() {
  if (location.hash !== "#logs") return;
  setAdvanced(true);
  if (!$("live").hidden) $("logs").scrollIntoView();
}
window.addEventListener("hashchange", showLogsFromLink);
showLogsFromLink();
try { setAdvanced(localStorage.getItem(ADV_KEY) === "1"); } catch (e) { setAdvanced(false); }

setConnected(false);
$("intro").hidden = false;
async function setupReceiverTransport() {
  $("btnConnect").disabled = $("btnConnect2").disabled = true;
  try {
    receiverTransport = await import("./dashboard-transport.js");
    const problem = receiverTransport.receiverProblem();
    if (problem) { $("noSerial").textContent = problem; $("noSerial").hidden = false; return; }
    $("btnConnect").disabled = $("btnConnect2").disabled = false;
    receiverTransport.watchReceivers(
      p => { if (!port && !userDisconnected) openPort(p, true); },
      p => { if (port && (p === port || (p.device && p.device === port.device))) disconnect(true); },
    );
    const ports = await receiverTransport.knownReceivers();
    if (ports[0] && !userDisconnected) await openPort(ports[0], true);
  } catch (error) {
    $("noSerial").textContent = `Couldn't load USB connection support: ${error.message}. Open the hosted site or serve this folder over HTTP or HTTPS.`;
    $("noSerial").hidden = false;
  }
}
setupReceiverTransport();

let lastCards = 0, lastWaterfall = 0;
function frame(ts) {
  const t0 = performance.now();
  if (!$("live").hidden) {
    if ($("historySection").open) renderChart();
    // Never both in one frame: each costs ~15-40 ms at 1000 readings/s.
    if (ts - lastWaterfall > 100 && !spectrumView?.ownsWaterfall()) { renderWaterfall(); lastWaterfall = ts; }
    else if (ts - lastCards > 200) { renderCards(); lastCards = ts; }
  }
  health.renderMax = Math.max(health.renderMax, performance.now() - t0);
  requestAnimationFrame(frame);
}
window.addEventListener("resize", renderSpectrum);
requestAnimationFrame(frame);
