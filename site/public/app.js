import {
  parseWav,
  encodeWav,
  generateExponentialSweep,
  deconvolveSweep,
  trimAndCleanIr,
  analyzeImpulseResponse,
  generateRoomSweepDemo,
  generateDryAuditionLoop,
  DRY_AUDITION_LOOPS,
} from "./core/index.js";

const $ = (id) => document.getElementById(id);

const state = {
  // Raw recorded source (for re-deconvolution if Step 1 params change)
  recordedSource: null, // { name, channels, sampleRate, isDemo, demoId }
  // Current deconvolution + trimmed IR + ISO 3382 analysis
  deconv: null,
  trimmed: null,
  analysis: null,
  preDelayMs: 0.5,
  irDurationSec: 2.2,
  // Audition player
  audioCtx: null,
  isPlaying: false,
  drySourceId: "snare-rimshot", // or "custom"
  customDry: null, // { name, channels, sampleRate }
  dryCache: new Map(),
  wetMix: 0.5,
  nodes: null, // { source, dryGain, wetGain, convolver, masterGain }
  // Live capture state
  liveCapture: null, // { ctx, stream, processor, source, silentGain, rafId, stop }
};

function getStep1Params() {
  const sampleRate = Number($("param-sr").value);
  const durationSec = Number($("param-dur").value);
  const [fStartHz, fEndHz] = $("param-range").value.split("-").map(Number);
  const levelDbfs = Number($("param-level").value);
  const tailSilenceSec = Number($("param-tail").value);
  return {
    sampleRate,
    durationSec,
    fStartHz,
    fEndHz,
    levelDbfs,
    leadInSec: 0.25,
    tailSilenceSec,
    fadeMs: 20,
  };
}

function setStep1Params(p) {
  const srSelect = $("param-sr");
  if ([...srSelect.options].some((o) => Number(o.value) === p.sampleRate)) {
    srSelect.value = String(p.sampleRate);
  }
  const durSelect = $("param-dur");
  if ([...durSelect.options].some((o) => Number(o.value) === Math.round(p.durationSec))) {
    durSelect.value = String(Math.round(p.durationSec));
  }
  const rangeVal = `${Math.round(p.fStartHz)}-${Math.round(p.fEndHz)}`;
  const rangeSelect = $("param-range");
  if ([...rangeSelect.options].some((o) => o.value === rangeVal)) {
    rangeSelect.value = rangeVal;
  }
  const lvlSelect = $("param-level");
  if ([...lvlSelect.options].some((o) => Number(o.value) === Math.round(p.levelDbfs))) {
    lvlSelect.value = String(Math.round(p.levelDbfs));
  }
  const tailSelect = $("param-tail");
  const closestTail = [...tailSelect.options].reduce((best, o) =>
    Math.abs(Number(o.value) - p.tailSilenceSec) < Math.abs(Number(best.value) - p.tailSilenceSec)
      ? o
      : best
  );
  if (closestTail) tailSelect.value = closestTail.value;
  updateStimulusSummary();
}

function updateStimulusSummary() {
  const p = getStep1Params();
  const totalSec = p.leadInSec + p.durationSec + p.tailSilenceSec;
  $("stimulus-summary").textContent =
    `${(p.sampleRate / 1000).toFixed(p.sampleRate % 1000 === 0 ? 0 : 1)} kHz` +
    ` \u00b7 ${p.durationSec.toFixed(1)} s sweep` +
    ` \u00b7 ${p.fStartHz} Hz to ${(p.fEndHz / 1000).toFixed(0)} kHz` +
    ` \u00b7 ${p.levelDbfs} dBFS` +
    ` \u00b7 ${p.tailSilenceSec.toFixed(1)} s tail (${totalSec.toFixed(2)} s total)`;
}

function triggerBlobDownload(arrayBuffer, filename, mimeType = "audio/wav") {
  const blob = new Blob([arrayBuffer], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function slugify(name) {
  return String(name || "impulse-response")
    .toLowerCase()
    .replace(/\.[^.]+$/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "impulse-response";
}

function showError(boxId, textId, msg) {
  const box = $(boxId);
  const txt = $(textId);
  if (!msg) {
    box.hidden = true;
    txt.textContent = "";
  } else {
    txt.textContent = msg;
    box.hidden = false;
  }
}

async function decodeLocalAudioFile(file) {
  const arrayBuffer = await file.arrayBuffer();
  try {
    const wav = parseWav(arrayBuffer);
    return {
      channels: wav.channels,
      sampleRate: wav.sampleRate,
      formatLabel: wav.formatName,
    };
  } catch {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) {
      throw new Error("Unsupported WAV format and Web Audio decoding is unavailable in this browser.");
    }
    const tmpCtx = new AudioCtx();
    try {
      const audioBuf = await tmpCtx.decodeAudioData(arrayBuffer.slice(0));
      const channels = [];
      for (let ch = 0; ch < Math.min(2, audioBuf.numberOfChannels); ch++) {
        channels.push(new Float32Array(audioBuf.getChannelData(ch)));
      }
      return {
        channels,
        sampleRate: audioBuf.sampleRate,
        formatLabel: "Web Audio decoded",
      };
    } finally {
      tmpCtx.close().catch(() => {});
    }
  }
}

function ensureAudioContext() {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) {
    throw new Error("Web Audio API is not supported in this browser.");
  }
  if (!state.audioCtx) {
    state.audioCtx = new AudioCtx();
  }
  if (state.audioCtx.state === "suspended") {
    state.audioCtx.resume().catch(() => {});
  }
  return state.audioCtx;
}

function channelsToAudioBuffer(ctx, channels, sampleRate) {
  const buf = ctx.createBuffer(channels.length, channels[0].length, sampleRate);
  for (let ch = 0; ch < channels.length; ch++) {
    buf.copyToChannel(channels[ch], ch);
  }
  return buf;
}

function getActiveDryBuffer(ctx) {
  if (state.drySourceId === "custom" && state.customDry) {
    return channelsToAudioBuffer(ctx, state.customDry.channels, state.customDry.sampleRate);
  }
  const key = `${state.drySourceId}@${ctx.sampleRate}`;
  if (!state.dryCache.has(key)) {
    const loop = generateDryAuditionLoop(state.drySourceId, ctx.sampleRate);
    state.dryCache.set(key, channelsToAudioBuffer(ctx, loop.channels, loop.sampleRate));
  }
  return state.dryCache.get(key);
}

function stopAudition() {
  if (state.nodes) {
    try {
      state.nodes.source.stop();
    } catch {
      // already stopped
    }
    try {
      state.nodes.source.disconnect();
      state.nodes.dryGain.disconnect();
      state.nodes.wetGain.disconnect();
      state.nodes.convolver.disconnect();
      state.nodes.masterGain.disconnect();
    } catch {
      // ignore
    }
    state.nodes = null;
  }
  state.isPlaying = false;
  $("audition-play-btn").textContent = "Play";
}

function applyWetDryGains() {
  if (!state.nodes || !state.audioCtx) return;
  const now = state.audioCtx.currentTime;
  const mix = state.wetMix;
  const dry = Math.cos(mix * Math.PI * 0.5);
  const wet = Math.sin(mix * Math.PI * 0.5);
  state.nodes.dryGain.gain.setTargetAtTime(dry, now, 0.015);
  state.nodes.wetGain.gain.setTargetAtTime(wet, now, 0.015);
}

function startAudition() {
  if (!state.trimmed || !state.deconv) return;
  stopAudition();
  const ctx = ensureAudioContext();
  const dryBuf = getActiveDryBuffer(ctx);
  const irBuf = channelsToAudioBuffer(ctx, state.trimmed.irChannels, state.deconv.sampleRate);

  const source = ctx.createBufferSource();
  source.buffer = dryBuf;
  source.loop = true;

  const convolver = ctx.createConvolver();
  convolver.normalize = true;
  convolver.buffer = irBuf;

  const dryGain = ctx.createGain();
  const wetGain = ctx.createGain();
  const masterGain = ctx.createGain();
  masterGain.gain.value = 0.9;

  const mix = state.wetMix;
  dryGain.gain.value = Math.cos(mix * Math.PI * 0.5);
  wetGain.gain.value = Math.sin(mix * Math.PI * 0.5);

  source.connect(dryGain);
  source.connect(convolver);
  convolver.connect(wetGain);
  dryGain.connect(masterGain);
  wetGain.connect(masterGain);
  masterGain.connect(ctx.destination);

  source.start(0);
  state.nodes = { source, dryGain, wetGain, convolver, masterGain };
  state.isPlaying = true;
  $("audition-play-btn").textContent = "Stop";
}

function updateLiveConvolverIr() {
  if (!state.isPlaying || !state.nodes || !state.audioCtx || !state.trimmed || !state.deconv) {
    return;
  }
  const irBuf = channelsToAudioBuffer(
    state.audioCtx,
    state.trimmed.irChannels,
    state.deconv.sampleRate
  );
  state.nodes.convolver.buffer = irBuf;
}

function updateAuditionStatus() {
  const dryMeta = DRY_AUDITION_LOOPS.find((d) => d.id === state.drySourceId);
  const dryName =
    state.drySourceId === "custom" && state.customDry
      ? state.customDry.name
      : dryMeta
      ? dryMeta.name
      : "Dry loop";
  const chLabel = state.deconv?.numChannels === 2 ? "stereo" : "mono";
  $("audition-status").textContent = `Source: ${dryName} -> ${chLabel} deconvolved IR (${state.trimmed ? state.trimmed.irDurationSec.toFixed(2) : "--"} s).`;
}

function fmtSec(val) {
  return val === null || !Number.isFinite(val) ? "n/a" : `${val.toFixed(2)} s`;
}

function renderIrEdcSvg(analysis, irDurationSec) {
  const svg = $("ir-edc-svg");
  const W = 840;
  const H = 310;
  const padL = 56;
  const padR = 20;
  const plotW = W - padL - padR;

  const waveTop = 18;
  const waveH = 92;
  const waveMid = waveTop + waveH / 2;

  const edcTop = 148;
  const edcH = 132;
  const edcBot = edcTop + edcH;

  const maxT = Math.max(0.1, irDurationSec);
  const xForT = (t) => padL + (Math.min(maxT, Math.max(0, t)) / maxT) * plotW;
  const yForDb = (db) => {
    const clamped = Math.max(-65, Math.min(0, db));
    return edcTop + (-clamped / 65) * edcH;
  };

  const parts = [];
  parts.push(`<rect x="0" y="0" width="${W}" height="${H}" fill="#ffffff"/>`);

  // Waveform subplot frame & zero line
  parts.push(
    `<rect x="${padL}" y="${waveTop}" width="${plotW}" height="${waveH}" fill="#fafafa" stroke="#d4d4d4" stroke-width="1"/>`
  );
  parts.push(
    `<line x1="${padL}" y1="${waveMid}" x2="${padL + plotW}" y2="${waveMid}" stroke="#737373" stroke-width="1" stroke-dasharray="3 3"/>`
  );
  parts.push(
    `<text x="${padL - 8}" y="${waveTop + 10}" text-anchor="end" font-family="IBM Plex Mono, monospace" font-size="10" fill="#525252">+1.0</text>`
  );
  parts.push(
    `<text x="${padL - 8}" y="${waveMid + 3}" text-anchor="end" font-family="IBM Plex Mono, monospace" font-size="10" fill="#525252">0.0</text>`
  );
  parts.push(
    `<text x="${padL - 8}" y="${waveTop + waveH}" text-anchor="end" font-family="IBM Plex Mono, monospace" font-size="10" fill="#525252">-1.0</text>`
  );

  // Waveform spikes
  const wave = analysis.waveformPlot || [];
  let wavePath = "";
  for (let i = 0; i < wave.length; i++) {
    const pt = wave[i];
    const x = xForT(pt.tSec).toFixed(1);
    const y1 = (waveMid - pt.max * (waveH * 0.46)).toFixed(1);
    const y2 = (waveMid - pt.min * (waveH * 0.46)).toFixed(1);
    wavePath += `M${x} ${y1}V${y2}`;
  }
  parts.push(`<path d="${wavePath}" stroke="#000000" stroke-width="1.25" fill="none"/>`);

  // Divider
  parts.push(
    `<line x1="${padL}" y1="128" x2="${padL + plotW}" y2="128" stroke="#737373" stroke-width="1" stroke-dasharray="4 4"/>`
  );

  // EDC subplot frame
  parts.push(
    `<rect x="${padL}" y="${edcTop}" width="${plotW}" height="${edcH}" fill="#fafafa" stroke="#d4d4d4" stroke-width="1"/>`
  );

  // Horizontal dB gridlines
  const dbTicks = [0, -5, -25, -35, -60];
  for (const db of dbTicks) {
    const y = yForDb(db).toFixed(1);
    const isRef = db === -5 || db === -25 || db === -35;
    parts.push(
      `<line x1="${padL}" y1="${y}" x2="${padL + plotW}" y2="${y}" stroke="${isRef ? "#a3a3a3" : "#e5e5e5"}" stroke-width="1" stroke-dasharray="${isRef ? "3 3" : "2 3"}"/>`
    );
    parts.push(
      `<text x="${padL - 8}" y="${Number(y) + 3}" text-anchor="end" font-family="IBM Plex Mono, monospace" font-size="10" fill="#525252">${db} dB</text>`
    );
  }

  // Vertical time ticks (5 divisions)
  const tickCount = 5;
  for (let i = 0; i <= tickCount; i++) {
    const t = (maxT * i) / tickCount;
    const x = xForT(t).toFixed(1);
    parts.push(
      `<line x1="${x}" y1="${edcTop}" x2="${x}" y2="${edcBot}" stroke="#e5e5e5" stroke-width="1"/>`
    );
    parts.push(
      `<text x="${x}" y="${edcBot + 16}" text-anchor="middle" font-family="IBM Plex Mono, monospace" font-size="10" fill="#525252">${t.toFixed(2)} s</text>`
    );
  }

  // Schroeder EDC curve
  const edc = analysis.edcPlot || [];
  if (edc.length > 1) {
    const pts = edc.map((p) => `${xForT(p.tSec).toFixed(1)},${yForDb(p.db).toFixed(1)}`).join(" ");
    parts.push(`<polyline points="${pts}" fill="none" stroke="#000000" stroke-width="2"/>`);
  }

  // Regression fit reference line (T30 or T20)
  const primaryFit = analysis.fits?.t30 || analysis.fits?.t20;
  const fitLabel = analysis.fits?.t30 ? "T30 fit" : analysis.fits?.t20 ? "T20 fit" : null;
  if (primaryFit && primaryFit.slopeDbPerSec < 0) {
    const t0 = primaryFit.startSec;
    const y0Db = -5;
    const t60 = t0 + (-60 - y0Db) / primaryFit.slopeDbPerSec;
    const clampedEndT = Math.min(maxT, t60);
    const endDb = y0Db + primaryFit.slopeDbPerSec * (clampedEndT - t0);
    parts.push(
      `<line x1="${xForT(t0).toFixed(1)}" y1="${yForDb(y0Db).toFixed(1)}" x2="${xForT(clampedEndT).toFixed(1)}" y2="${yForDb(endDb).toFixed(1)}" stroke="#000000" stroke-width="1.25" stroke-dasharray="6 4"/>`
    );
    if (fitLabel) {
      parts.push(
        `<text x="${padL + plotW - 6}" y="${edcTop + 14}" text-anchor="end" font-family="IBM Plex Mono, monospace" font-size="10" fill="#000000">${fitLabel}: ${primaryFit.rt60Sec.toFixed(2)} s (R\u00b2 ${primaryFit.r2.toFixed(3)})</text>`
      );
    }
  }

  svg.innerHTML = parts.join("");
}

function renderOctaveSvg(analysis) {
  const svg = $("octave-svg");
  const W = 840;
  const H = 210;
  const padL = 56;
  const padR = 24;
  const padT = 26;
  const padB = 34;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const bands = analysis.octaveBands || [];
  const validVals = bands.map((b) => b.rt60Sec).filter((v) => v !== null && Number.isFinite(v));
  const rawMax = Math.max(0.5, ...validVals, analysis.t20Sec || 0);
  const yMax = Math.ceil(rawMax * 4) / 4; // clean 0.25 s step ceiling

  const yForSec = (s) => padT + plotH - (Math.min(yMax, Math.max(0, s)) / yMax) * plotH;

  const parts = [];
  parts.push(`<rect x="0" y="0" width="${W}" height="${H}" fill="#ffffff"/>`);
  parts.push(
    `<rect x="${padL}" y="${padT}" width="${plotW}" height="${plotH}" fill="#fafafa" stroke="#d4d4d4" stroke-width="1"/>`
  );

  // Horizontal gridlines (4 divisions)
  for (let i = 0; i <= 4; i++) {
    const val = (yMax * i) / 4;
    const y = yForSec(val).toFixed(1);
    parts.push(
      `<line x1="${padL}" y1="${y}" x2="${padL + plotW}" y2="${y}" stroke="${i === 0 ? "#000000" : "#e5e5e5"}" stroke-width="1"/>`
    );
    parts.push(
      `<text x="${padL - 8}" y="${Number(y) + 3}" text-anchor="end" font-family="IBM Plex Mono, monospace" font-size="10" fill="#525252">${val.toFixed(2)} s</text>`
    );
  }

  // Broadband T20 dashed reference line
  if (analysis.t20Sec !== null && Number.isFinite(analysis.t20Sec)) {
    const yRef = yForSec(analysis.t20Sec).toFixed(1);
    parts.push(
      `<line x1="${padL}" y1="${yRef}" x2="${padL + plotW}" y2="${yRef}" stroke="#000000" stroke-width="1" stroke-dasharray="5 4"/>`
    );
    parts.push(
      `<text x="${padL + plotW - 6}" y="${Number(yRef) - 5}" text-anchor="end" font-family="IBM Plex Mono, monospace" font-size="10" fill="#000000">Broadband T20: ${analysis.t20Sec.toFixed(2)} s</text>`
    );
  }

  // Octave bars
  const slotW = plotW / Math.max(1, bands.length);
  const barW = Math.min(72, slotW * 0.56);

  bands.forEach((b, idx) => {
    const cx = padL + slotW * (idx + 0.5);
    const x = (cx - barW / 2).toFixed(1);
    if (b.rt60Sec !== null && Number.isFinite(b.rt60Sec)) {
      const y = yForSec(b.rt60Sec);
      const h = Math.max(1, padT + plotH - y);
      parts.push(
        `<rect x="${x}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" fill="#000000"/>`
      );
      parts.push(
        `<text x="${cx.toFixed(1)}" y="${(y - 6).toFixed(1)}" text-anchor="middle" font-family="IBM Plex Mono, monospace" font-size="11" font-weight="600" fill="#000000">${b.rt60Sec.toFixed(2)} s</text>`
      );
    } else {
      parts.push(
        `<text x="${cx.toFixed(1)}" y="${(padT + plotH - 8).toFixed(1)}" text-anchor="middle" font-family="IBM Plex Mono, monospace" font-size="10" fill="#737373">n/a</text>`
      );
    }
    parts.push(
      `<text x="${cx.toFixed(1)}" y="${H - 12}" text-anchor="middle" font-family="IBM Plex Mono, monospace" font-size="11" fill="#000000">${b.label}</text>`
    );
  });

  svg.innerHTML = parts.join("");
}

function renderOctaveTable(analysis) {
  const tbody = $("octave-tbody");
  tbody.innerHTML = "";
  for (const b of analysis.octaveBands) {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td><strong>${b.label}</strong></td>
      <td class="num">${fmtSec(b.rt60Sec)}</td>
      <td class="num">${fmtSec(b.edtSec)}</td>
      <td class="num">${fmtSec(b.t20Sec)}</td>
      <td class="num">${fmtSec(b.t30Sec)}</td>
      <td>${b.method}</td>
      <td class="num">${b.r2 !== null ? b.r2.toFixed(3) : "n/a"}</td>
    `;
    tbody.appendChild(tr);
  }
}

function renderInspector() {
  const { deconv, trimmed, analysis, recordedSource } = state;
  if (!deconv || !trimmed || !analysis) return;

  $("step-3").hidden = false;
  $("ir-source-title").textContent = `IR Inspector: ${recordedSource?.name || "Captured Sweep"}`;

  $("m-edt").textContent = fmtSec(analysis.edtSec);
  $("m-t20").textContent = fmtSec(analysis.t20Sec);
  $("m-t30").textContent = fmtSec(analysis.t30Sec);
  $("m-c80-d50").textContent = `${analysis.c80Db >= 0 ? "+" : ""}${analysis.c80Db.toFixed(1)} dB / ${analysis.d50Pct.toFixed(0)}%`;

  const latSign = deconv.detectedLatencyMs >= 0 ? "+" : "";
  $("m-latency").textContent = `${latSign}${deconv.detectedLatencyMs.toFixed(2)} ms`;
  $("m-latency-sub").textContent = `${deconv.detectedLatencySamples} samples trimmed`;

  const chStr = deconv.numChannels === 2 ? "Stereo" : "Mono";
  const srKhz = (deconv.sampleRate / 1000).toFixed(deconv.sampleRate % 1000 === 0 ? 0 : 1);
  $("m-ir-len").textContent = `${trimmed.irDurationSec.toFixed(2)} s`;
  $("m-ir-format").textContent = `${chStr} \u00b7 ${srKhz} kHz \u00b7 -1.0 dBFS`;

  const h2 = deconv.harmonics.second;
  $("m-h2").textContent = h2.relativeDb <= -110 ? "< -110 dB" : `${h2.relativeDb.toFixed(1)} dB`;
  $("m-h2-sub").textContent = `at -${(h2.offsetMs || 0).toFixed(0)} ms (stripped)`;

  $("m-snr").textContent = `${deconv.peakToNoiseDb.toFixed(1)} dB`;

  $("ir-trim-label").textContent = `${trimmed.irDurationSec.toFixed(2)} s`;
  $("predelay-05-btn").setAttribute("aria-pressed", state.preDelayMs > 0 ? "true" : "false");
  $("predelay-00-btn").setAttribute("aria-pressed", state.preDelayMs === 0 ? "true" : "false");

  renderIrEdcSvg(analysis, trimmed.irDurationSec);
  renderOctaveSvg(analysis);
  renderOctaveTable(analysis);
  updateAuditionStatus();
}

function applyTrimAndAnalyze() {
  if (!state.deconv) return;
  const trimmed = trimAndCleanIr(state.deconv.causalChannels, state.deconv.sampleRate, {
    directPeakOffsetSamples: state.deconv.causalDirectOffsetSamples,
    preDelayMs: state.preDelayMs,
    irDurationSec: state.irDurationSec,
    tailFadeMs: Math.min(180, Math.round(state.irDurationSec * 150)),
    normalizeDbfs: -1.0,
  });
  state.trimmed = trimmed;
  state.analysis = analyzeImpulseResponse(trimmed.irChannels, state.deconv.sampleRate, {
    directIndex: trimmed.preDelaySamples,
  });
  renderInspector();
  updateLiveConvolverIr();
}

function runDeconvolution(sweepParamsOverride = null, preferredIrDurSec = null) {
  if (!state.recordedSource) return;
  showError("deconv-error", "deconv-error-text", "");

  try {
    const baseParams = sweepParamsOverride || getStep1Params();
    const params = {
      ...baseParams,
      sampleRate: state.recordedSource.sampleRate,
    };

    const maxAvailDur = Math.max(
      0.5,
      Math.min(
        6.0,
        state.recordedSource.channels[0].length / state.recordedSource.sampleRate
      )
    );
    const defaultDur = preferredIrDurSec ?? Math.min(2.5, Math.max(0.5, maxAvailDur));

    const deconv = deconvolveSweep(state.recordedSource.channels, params, {
      preDelayMs: state.preDelayMs,
      irDurationSec: defaultDur,
      normalizeDbfs: -1.0,
      maxCausalDurationSec: 8.0,
    });

    state.deconv = deconv;
    const causalMaxSec = Math.max(
      0.3,
      (deconv.causalChannels[0].length - deconv.causalDirectOffsetSamples) / deconv.sampleRate
    );
    const slider = $("ir-trim-slider");
    slider.min = "0.2";
    slider.max = Math.min(6.0, causalMaxSec).toFixed(2);
    state.irDurationSec = Math.min(defaultDur, Number(slider.max));
    slider.value = state.irDurationSec.toFixed(2);

    applyTrimAndAnalyze();
    $("re-deconvolve-btn").disabled = false;
  } catch (err) {
    showError("deconv-error", "deconv-error-text", err.message || String(err));
  }
}

function loadRoomDemo(demoId) {
  stopAudition();
  showError("deconv-error", "deconv-error-text", "");
  const demo = generateRoomSweepDemo(demoId);
  setStep1Params(demo.sweepParams);
  state.recordedSource = {
    name: `${demo.name} (Synthetic Sweep Demo)`,
    channels: demo.recordedChannels,
    sampleRate: demo.sampleRate,
    isDemo: true,
    demoId: demo.id,
  };
  $("sweep-drop-zone").classList.add("is-loaded");
  $("drop-title").textContent = state.recordedSource.name;
  $("drop-state").textContent = "loaded";
  $("drop-meta").textContent =
    `${demo.numChannels} ch \u00b7 ${(demo.sampleRate / 1000).toFixed(0)} kHz \u00b7 ` +
    `${(demo.recordedChannels[0].length / demo.sampleRate).toFixed(2)} s recorded sweep \u00b7 ` +
    `deconvolved through full FFT pipeline.`;

  runDeconvolution(demo.sweepParams, demo.recommendedIrDurationSec);
  $("step-3").scrollIntoView({ behavior: "smooth", block: "start" });
}

async function handleRecordedFile(file) {
  if (!file) return;
  stopAudition();
  showError("deconv-error", "deconv-error-text", "");
  $("drop-state").textContent = "decoding...";
  try {
    const decoded = await decodeLocalAudioFile(file);
    state.recordedSource = {
      name: file.name,
      channels: decoded.channels,
      sampleRate: decoded.sampleRate,
      isDemo: false,
      demoId: null,
    };

    // Sync Step 1 sample rate selector if file rate is in the dropdown
    const srSelect = $("param-sr");
    if ([...srSelect.options].some((o) => Number(o.value) === decoded.sampleRate)) {
      srSelect.value = String(decoded.sampleRate);
      updateStimulusSummary();
    }

    const durSec = decoded.channels[0].length / decoded.sampleRate;
    $("sweep-drop-zone").classList.add("is-loaded");
    $("drop-title").textContent = file.name;
    $("drop-state").textContent = "loaded";
    $("drop-meta").textContent =
      `${decoded.channels.length} ch \u00b7 ${decoded.sampleRate} Hz \u00b7 ${durSec.toFixed(2)} s (${decoded.formatLabel})`;

    runDeconvolution();
  } catch (err) {
    $("drop-state").textContent = "error";
    showError("deconv-error", "deconv-error-text", err.message || "Could not decode audio file.");
  }
}

async function startLiveCapture() {
  stopAudition();
  showError("capture-error", "capture-error-text", "");

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showError(
      "capture-error",
      "capture-error-text",
      "Live Browser Capture requires navigator.mediaDevices.getUserMedia over HTTPS or localhost."
    );
    return;
  }

  const baseParams = getStep1Params();
  let stream = null;
  let ctx = null;

  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
    });

    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    try {
      ctx = new AudioCtx({ sampleRate: baseParams.sampleRate });
    } catch {
      ctx = new AudioCtx();
    }
    if (ctx.state === "suspended") await ctx.resume();

    const actualSr = ctx.sampleRate;
    const captureParams = { ...baseParams, sampleRate: actualSr };
    const { sweep, params } = generateExponentialSweep(captureParams);

    const micSource = ctx.createMediaStreamSource(stream);
    const inCh = Math.min(2, micSource.channelCount || 1);
    const processor = ctx.createScriptProcessor(4096, inCh, 1);
    const silentGain = ctx.createGain();
    silentGain.gain.value = 0;

    const chunks = Array.from({ length: inCh }, () => []);
    let recordedFrames = 0;
    const totalCaptureSec = params.totalSamples / actualSr + 0.35;
    const targetFrames = Math.ceil(totalCaptureSec * actualSr);

    let finished = false;
    const startTime = performance.now();

    const finishCapture = (cancelled = false) => {
      if (finished) return;
      finished = true;
      if (state.liveCapture?.rafId) cancelAnimationFrame(state.liveCapture.rafId);
      try {
        sweepSource.stop();
      } catch {
        // already ended
      }
      try {
        processor.disconnect();
        micSource.disconnect();
        silentGain.disconnect();
      } catch {
        // ignore
      }
      stream.getTracks().forEach((t) => t.stop());
      ctx.close().catch(() => {});

      state.liveCapture = null;
      $("capture-bar").hidden = true;
      $("cancel-capture-btn").hidden = true;
      $("live-capture-btn").disabled = false;
      $("download-sweep-btn").disabled = false;

      if (cancelled || recordedFrames < params.sweepSamples * 0.5) {
        $("step1-status").textContent = cancelled
          ? "Live capture stopped before sweep finished."
          : "Recorded capture was too short to deconvolve.";
        return;
      }

      const channels = chunks.map((chChunks) => {
        const merged = new Float32Array(recordedFrames);
        let offset = 0;
        for (const c of chChunks) {
          merged.set(c, offset);
          offset += c.length;
        }
        return merged;
      });

      state.recordedSource = {
        name: `Live Capture (${(actualSr / 1000).toFixed(actualSr % 1000 === 0 ? 0 : 1)} kHz, ${inCh} ch)`,
        channels,
        sampleRate: actualSr,
        isDemo: false,
        demoId: null,
      };
      $("sweep-drop-zone").classList.add("is-loaded");
      $("drop-title").textContent = state.recordedSource.name;
      $("drop-state").textContent = "captured";
      $("drop-meta").textContent =
        `${inCh} ch \u00b7 ${actualSr} Hz \u00b7 ${(recordedFrames / actualSr).toFixed(2)} s live recording`;
      $("step1-status").textContent = "Live capture complete and deconvolved.";
      runDeconvolution(params);
    };

    processor.onaudioprocess = (ev) => {
      if (finished) return;
      const buf = ev.inputBuffer;
      for (let ch = 0; ch < inCh; ch++) {
        chunks[ch].push(new Float32Array(buf.getChannelData(ch)));
      }
      recordedFrames += buf.length;
      if (recordedFrames >= targetFrames) {
        finishCapture(false);
      }
    };

    micSource.connect(processor);
    processor.connect(silentGain);
    silentGain.connect(ctx.destination);

    // Play generated sweep out through speakers/interface
    const sweepBuf = ctx.createBuffer(1, sweep.length, actualSr);
    sweepBuf.copyToChannel(sweep, 0);
    const sweepSource = ctx.createBufferSource();
    sweepSource.buffer = sweepBuf;
    sweepSource.connect(ctx.destination);
    sweepSource.start(ctx.currentTime + 0.05);

    $("capture-bar").hidden = false;
    $("cancel-capture-btn").hidden = false;
    $("live-capture-btn").disabled = true;
    $("download-sweep-btn").disabled = true;
    $("step1-status").textContent = `Playing ESS at ${actualSr} Hz and capturing microphone input (AEC/NS/AGC disabled)...`;

    const tick = () => {
      if (finished) return;
      const elapsed = (performance.now() - startTime) / 1000;
      const pct = Math.min(100, (elapsed / totalCaptureSec) * 100);
      $("capture-progress").style.width = `${pct.toFixed(1)}%`;
      $("capture-timer").textContent = `${Math.min(elapsed, totalCaptureSec).toFixed(1)} s / ${totalCaptureSec.toFixed(1)} s`;
      if (elapsed < params.leadInSec) {
        $("capture-phase").textContent = "Lead-in silence (stay quiet)...";
      } else if (elapsed < params.leadInSec + params.durationSec) {
        $("capture-phase").textContent = "Playing Exponential Sine Sweep...";
      } else {
        $("capture-phase").textContent = "Capturing room decay tail...";
      }
      state.liveCapture.rafId = requestAnimationFrame(tick);
    };

    state.liveCapture = {
      stop: () => finishCapture(true),
      rafId: requestAnimationFrame(tick),
    };
  } catch (err) {
    if (stream) stream.getTracks().forEach((t) => t.stop());
    if (ctx) ctx.close().catch(() => {});
    $("capture-bar").hidden = true;
    $("cancel-capture-btn").hidden = true;
    $("live-capture-btn").disabled = false;
    $("download-sweep-btn").disabled = false;
    showError(
      "capture-error",
      "capture-error-text",
      err?.message || "Microphone access was denied or no audio input device is available."
    );
  }
}

function buildAcousticReport() {
  const { deconv, trimmed, analysis, recordedSource } = state;
  if (!deconv || !trimmed || !analysis) return "";
  const lines = [
    "IR SWEEP LAB - ACOUSTIC MEASUREMENT REPORT",
    "Tool: https://ir.tapetownstudio.com/ (@tapetown-audio/ir-sweep, Tapetown Studio)",
    "------------------------------------------------------------",
    `Source:            ${recordedSource?.name || "Captured Sweep"}`,
    `Format:            ${deconv.numChannels === 2 ? "Stereo" : "Mono"}, ${deconv.sampleRate} Hz, 24-bit WAV export (-1.0 dBFS peak)`,
    `IR Length:         ${trimmed.irDurationSec.toFixed(2)} s (pre-delay margin: ${trimmed.preDelayMs.toFixed(2)} ms)`,
    `Trimmed Latency:   ${deconv.detectedLatencyMs >= 0 ? "+" : ""}${deconv.detectedLatencyMs.toFixed(2)} ms (${deconv.detectedLatencySamples} samples)`,
    `2nd Harmonic Sep.: ${deconv.harmonics.second.relativeDb <= -110 ? "< -110 dB" : `${deconv.harmonics.second.relativeDb.toFixed(1)} dB`} at -${(deconv.harmonics.second.offsetMs || 0).toFixed(0)} ms (stripped)`,
    `Peak-to-Noise:     ${deconv.peakToNoiseDb.toFixed(1)} dB`,
    "",
    "ISO 3382 BROADBAND METRICS (SCHROEDER BACKWARD INTEGRATION)",
    `EDT (0 to -10 dB): ${fmtSec(analysis.edtSec)}`,
    `T20 (-5 to -25 dB): ${fmtSec(analysis.t20Sec)}`,
    `T30 (-5 to -35 dB): ${fmtSec(analysis.t30Sec)}`,
    `D50 (Definition):  ${analysis.d50Pct.toFixed(1)}%`,
    `C80 (Clarity):     ${analysis.c80Db >= 0 ? "+" : ""}${analysis.c80Db.toFixed(1)} dB`,
    "",
    "6-BAND OCTAVE RT60 PROFILE",
  ];
  for (const b of analysis.octaveBands) {
    lines.push(
      `  ${b.label.padEnd(7)}  RT60: ${fmtSec(b.rt60Sec).padEnd(8)} (${b.method}, EDT ${fmtSec(b.edtSec)}, T20 ${fmtSec(b.t20Sec)}, T30 ${fmtSec(b.t30Sec)})`
    );
  }
  return lines.join("\n");
}

function wireEvents() {
  for (const id of ["param-sr", "param-dur", "param-range", "param-level", "param-tail"]) {
    $(id).addEventListener("change", updateStimulusSummary);
  }

  $("download-sweep-btn").addEventListener("click", () => {
    const p = getStep1Params();
    const { sweep, params } = generateExponentialSweep(p);
    const wav = encodeWav([sweep], params.sampleRate, { bitDepth: 24 });
    const fname = `ess-${params.sampleRate}hz-${Math.round(params.durationSec)}s-${Math.round(params.fStartHz)}-${Math.round(params.fEndHz)}hz.wav`;
    triggerBlobDownload(wav, fname);
    $("step1-status").textContent = `Downloaded ${fname} (24-bit PCM WAV).`;
  });

  $("live-capture-btn").addEventListener("click", startLiveCapture);
  $("cancel-capture-btn").addEventListener("click", () => {
    if (state.liveCapture) state.liveCapture.stop();
  });

  // Drop zone
  const dz = $("sweep-drop-zone");
  const fileInput = $("sweep-file-input");
  dz.addEventListener("click", () => fileInput.click());
  dz.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      fileInput.click();
    }
  });
  fileInput.addEventListener("change", () => {
    if (fileInput.files && fileInput.files[0]) {
      handleRecordedFile(fileInput.files[0]);
      fileInput.value = "";
    }
  });
  dz.addEventListener("dragover", (e) => {
    e.preventDefault();
    dz.classList.add("is-dragover");
  });
  dz.addEventListener("dragleave", () => dz.classList.remove("is-dragover"));
  dz.addEventListener("drop", (e) => {
    e.preventDefault();
    dz.classList.remove("is-dragover");
    const file = e.dataTransfer?.files?.[0];
    if (file) handleRecordedFile(file);
  });

  $("demo-wood-btn").addEventListener("click", () => loadRoomDemo("wooden-live-room"));
  $("demo-stair-btn").addEventListener("click", () => loadRoomDemo("tiled-stairwell"));
  $("re-deconvolve-btn").addEventListener("click", () => runDeconvolution());

  // Audition controls
  $("audition-play-btn").addEventListener("click", () => {
    if (state.isPlaying) stopAudition();
    else startAudition();
  });

  document.querySelectorAll("[data-dry]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.drySourceId = btn.dataset.dry;
      document.querySelectorAll("[data-dry]").forEach((b) => {
        b.setAttribute("aria-pressed", b === btn ? "true" : "false");
      });
      updateAuditionStatus();
      if (state.isPlaying) startAudition();
    });
  });

  const customDryInput = $("custom-dry-input");
  $("custom-dry-btn").addEventListener("click", () => customDryInput.click());
  customDryInput.addEventListener("change", async () => {
    const file = customDryInput.files?.[0];
    customDryInput.value = "";
    if (!file) return;
    try {
      const decoded = await decodeLocalAudioFile(file);
      state.customDry = {
        name: file.name,
        channels: decoded.channels,
        sampleRate: decoded.sampleRate,
      };
      state.drySourceId = "custom";
      document.querySelectorAll("[data-dry]").forEach((b) => b.setAttribute("aria-pressed", "false"));
      updateAuditionStatus();
      if (state.isPlaying) startAudition();
    } catch (err) {
      showError("deconv-error", "deconv-error-text", `Custom dry file error: ${err.message}`);
    }
  });

  $("wet-dry-slider").addEventListener("input", (e) => {
    const pct = Number(e.target.value);
    state.wetMix = pct / 100;
    $("wet-dry-label").textContent = `${pct}% Wet / ${100 - pct}% Dry`;
    applyWetDryGains();
  });

  $("ir-trim-slider").addEventListener("input", (e) => {
    state.irDurationSec = Number(e.target.value);
    applyTrimAndAnalyze();
  });

  $("predelay-05-btn").addEventListener("click", () => {
    state.preDelayMs = 0.5;
    applyTrimAndAnalyze();
  });
  $("predelay-00-btn").addEventListener("click", () => {
    state.preDelayMs = 0;
    applyTrimAndAnalyze();
  });

  // Export 24-bit WAV IR
  $("export-ir-btn").addEventListener("click", () => {
    if (!state.trimmed || !state.deconv) return;
    const wav = encodeWav(state.trimmed.irChannels, state.deconv.sampleRate, { bitDepth: 24 });
    const slug = slugify(state.recordedSource?.name);
    const chTag = state.deconv.numChannels === 2 ? "stereo" : "mono";
    const fname = `${slug}-ir-${state.deconv.sampleRate}hz-${chTag}-24bit.wav`;
    triggerBlobDownload(wav, fname);
    $("export-meta-note").textContent = `Exported ${fname} (-1.0 dBFS, 24-bit PCM).`;
  });

  // Copy acoustic report
  $("copy-report-btn").addEventListener("click", async () => {
    const report = buildAcousticReport();
    if (!report) return;
    const btn = $("copy-report-btn");
    try {
      await navigator.clipboard.writeText(report);
      const prev = btn.textContent;
      btn.textContent = "Copied";
      setTimeout(() => {
        btn.textContent = prev;
      }, 1600);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = report;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
  });

  // Space key shortcut for audition play/stop
  window.addEventListener("keydown", (e) => {
    if (e.code !== "Space") return;
    if ($("step-3").hidden) return;
    const tag = document.activeElement?.tagName;
    if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA" || tag === "BUTTON") return;
    e.preventDefault();
    if (state.isPlaying) stopAudition();
    else startAudition();
  });
}

document.addEventListener("DOMContentLoaded", () => {
  updateStimulusSummary();
  wireEvents();
});
