/**
 * Deterministic synthetic Room Sweep Scenarios and Dry Audition Loops.
 * Zero external audio files; seeded PRNG produces reproducible stereo room sweeps
 * with realistic early reflections, frequency-damped diffuse decay tails,
 * speaker 2nd-harmonic nonlinearity, and exact acoustic propagation latency.
 */

import { convolveLinear } from "./fft.js";
import { generateExponentialSweep } from "./ess.js";

function createRng(seed) {
  let state = seed >>> 0;
  return function next() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function nextGaussian(rng) {
  const u1 = Math.max(1e-12, rng());
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

/**
 * Simple one-pole lowpass and highpass helpers for shaping frequency-dependent room decay.
 */
function onePoleLowpass(buf, cutoffHz, sr) {
  const out = new Float64Array(buf.length);
  const rc = 1 / (2 * Math.PI * cutoffHz);
  const dt = 1 / sr;
  const a = dt / (rc + dt);
  let y = 0;
  for (let i = 0; i < buf.length; i++) {
    y += a * (buf[i] - y);
    out[i] = y;
  }
  return out;
}

function onePoleHighpass(buf, cutoffHz, sr) {
  const out = new Float64Array(buf.length);
  const rc = 1 / (2 * Math.PI * cutoffHz);
  const dt = 1 / sr;
  const a = rc / (rc + dt);
  let y = 0;
  let prevX = 0;
  for (let i = 0; i < buf.length; i++) {
    const x = buf[i];
    y = a * (y + x - prevX);
    prevX = x;
    out[i] = y;
  }
  return out;
}

/**
 * Builds a deterministic stereo synthetic room impulse response with direct sound,
 * discrete early reflections, and a 3-band frequency-damped diffuse decay tail.
 */
function buildSyntheticRoomIr({
  sampleRate = 48000,
  irDurationSec = 2.6,
  rt60LowSec = 0.95,
  rt60MidSec = 0.85,
  rt60HighSec = 0.62,
  earlyReflections = [],
  diffuseGain = 0.14,
  seed = 101,
}) {
  const n = Math.round(irDurationSec * sampleRate);
  const rng = createRng(seed);
  const channels = [new Float64Array(n), new Float64Array(n)];

  // Direct sound at t = 0
  channels[0][0] = 1.0;
  channels[1][0] = 0.985;

  // Discrete early reflections (slightly decorrelated L/R)
  for (const er of earlyReflections) {
    const idxL = Math.round((er.ms / 1000) * sampleRate);
    const idxR = Math.round(((er.ms + (er.itdMs ?? 0.35)) / 1000) * sampleRate);
    const gL = er.gain * (er.panL ?? 1);
    const gR = er.gain * (er.panR ?? 1);
    if (idxL > 0 && idxL < n) channels[0][idxL] += gL;
    if (idxR > 0 && idxR < n) channels[1][idxR] += gR;
  }

  // 3-band frequency-damped diffuse exponential tails per channel
  const onsetSamples = Math.round(0.018 * sampleRate);
  const kLow = -Math.log(1000) / rt60LowSec; // -6.907755 / RT60 -> -60 dB at t = RT60
  const kMid = -Math.log(1000) / rt60MidSec;
  const kHigh = -Math.log(1000) / rt60HighSec;

  for (let ch = 0; ch < 2; ch++) {
    const rawNoise = new Float64Array(n);
    for (let i = onsetSamples; i < n; i++) {
      rawNoise[i] = nextGaussian(rng);
    }

    const lowNoise = onePoleLowpass(rawNoise, 360, sampleRate);
    const highNoise = onePoleHighpass(rawNoise, 2400, sampleRate);
    const midNoise = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      midNoise[i] = rawNoise[i] - lowNoise[i] - highNoise[i];
    }

    const rampSamples = Math.round(0.014 * sampleRate);
    for (let i = onsetSamples; i < n; i++) {
      const t = (i - onsetSamples) / sampleRate;
      const env =
        i - onsetSamples < rampSamples
          ? (i - onsetSamples) / rampSamples
          : 1.0;
      const val =
        lowNoise[i] * Math.exp(kLow * t) * 1.15 +
        midNoise[i] * Math.exp(kMid * t) * 1.0 +
        highNoise[i] * Math.exp(kHigh * t) * 0.92;
      channels[ch][i] += val * env * diffuseGain;
    }
  }

  return channels;
}

export const ROOM_DEMO_SPECS = Object.freeze([
  {
    id: "wooden-live-room",
    name: "Wooden Live Room",
    shortLabel: "Wooden Live Room (~0.85 s)",
    description:
      "Warm timber live room with early wall reflections, 0.85 s mid-band RT60, subtle 2nd-harmonic speaker nonlinearity, and +18.0 ms propagation latency.",
    expectedLatencyMs: 18.0,
    targetRt60Sec: 0.85,
    sweepParams: {
      sampleRate: 48000,
      durationSec: 3,
      fStartHz: 20,
      fEndHz: 20000,
      levelDbfs: -6,
      leadInSec: 0.15,
      tailSilenceSec: 1.8,
      fadeMs: 20,
    },
    recommendedIrDurationSec: 2.2,
  },
  {
    id: "tiled-stairwell",
    name: "Tiled Stairwell / Bright Hall",
    shortLabel: "Tiled Stairwell (~1.9 s)",
    description:
      "Reflective concrete and tile stairwell with bright upper-mid slap reflections, 1.9 s mid-band RT60, subtle 2nd-harmonic nonlinearity, and +24.5 ms propagation latency.",
    expectedLatencyMs: 24.5,
    targetRt60Sec: 1.9,
    sweepParams: {
      sampleRate: 48000,
      durationSec: 3,
      fStartHz: 20,
      fEndHz: 20000,
      levelDbfs: -6,
      leadInSec: 0.15,
      tailSilenceSec: 2.8,
      fadeMs: 20,
    },
    recommendedIrDurationSec: 3.4,
  },
]);

/**
 * Generates a realistic recorded Exponential Sine Sweep for one of the two built-in
 * synthetic room scenarios. The output is intended to be passed directly into
 * deconvolveSweep() so the full DSP pipeline runs identically to a real room capture.
 *
 * @param {"wooden-live-room" | "tiled-stairwell"} [scenarioId="wooden-live-room"]
 */
export function generateRoomSweepDemo(scenarioId = "wooden-live-room") {
  const spec = ROOM_DEMO_SPECS.find((s) => s.id === scenarioId) ?? ROOM_DEMO_SPECS[0];
  const { sampleRate } = spec.sweepParams;
  const stimulus = generateExponentialSweep(spec.sweepParams);

  const isStairwell = spec.id === "tiled-stairwell";
  const roomIr = isStairwell
    ? buildSyntheticRoomIr({
        sampleRate,
        irDurationSec: 3.8,
        rt60LowSec: 1.85,
        rt60MidSec: 2.08,
        rt60HighSec: 1.82,
        diffuseGain: 0.125,
        seed: 2027,
        earlyReflections: [
          { ms: 12.2, gain: 0.34, panL: 1.0, panR: 0.72, itdMs: 0.45 },
          { ms: 19.6, gain: -0.28, panL: 0.7, panR: 1.0, itdMs: -0.5 },
          { ms: 29.4, gain: 0.25, panL: 0.95, panR: 0.85, itdMs: 0.6 },
          { ms: 43.0, gain: -0.22, panL: 0.82, panR: 0.96, itdMs: -0.4 },
          { ms: 58.5, gain: 0.19, panL: 1.0, panR: 0.8, itdMs: 0.7 },
          { ms: 74.2, gain: -0.15, panL: 0.78, panR: 1.0, itdMs: -0.55 },
        ],
      })
    : buildSyntheticRoomIr({
        sampleRate,
        irDurationSec: 2.4,
        rt60LowSec: 1.02,
        rt60MidSec: 0.93,
        rt60HighSec: 0.66,
        diffuseGain: 0.145,
        seed: 1088,
        earlyReflections: [
          { ms: 7.8, gain: 0.28, panL: 1.0, panR: 0.68, itdMs: 0.35 },
          { ms: 13.4, gain: -0.22, panL: 0.65, panR: 1.0, itdMs: -0.4 },
          { ms: 21.1, gain: 0.18, panL: 0.9, panR: 0.82, itdMs: 0.5 },
          { ms: 31.8, gain: -0.14, panL: 0.8, panR: 0.94, itdMs: -0.35 },
          { ms: 42.5, gain: 0.11, panL: 0.96, panR: 0.75, itdMs: 0.45 },
        ],
      });

  // Apply subtle 2nd-harmonic speaker nonlinearity to stimulus before acoustic propagation
  const harmonicCoef = isStairwell ? 0.018 : 0.016;
  const nonlinearStimulus = new Float64Array(stimulus.sweep.length);
  for (let i = 0; i < stimulus.sweep.length; i++) {
    const x = stimulus.sweep[i];
    nonlinearStimulus[i] = x + harmonicCoef * x * x;
  }

  // Exact acoustic propagation + interface latency
  const latencySamples = Math.round((spec.expectedLatencyMs / 1000) * sampleRate);
  const rngNoise = createRng(isStairwell ? 9912 : 4421);
  const noiseAmp = Math.pow(10, -82 / 20);

  const recordedChannels = roomIr.map((irCh) => {
    const wet = convolveLinear(nonlinearStimulus, irCh);
    const outLen = latencySamples + wet.length;
    const out = new Float32Array(outLen);
    let maxVal = 0;
    for (let i = 0; i < wet.length; i++) {
      const v = wet[i];
      if (Math.abs(v) > maxVal) maxVal = Math.abs(v);
    }
    const scale = maxVal > 0.78 ? 0.78 / maxVal : 1;
    for (let i = 0; i < outLen; i++) {
      const s = i >= latencySamples ? wet[i - latencySamples] * scale : 0;
      out[i] = s + nextGaussian(rngNoise) * noiseAmp;
    }
    return out;
  });

  return {
    id: spec.id,
    name: spec.name,
    shortLabel: spec.shortLabel,
    description: spec.description,
    sampleRate,
    numChannels: 2,
    recordedChannels,
    sweepParams: stimulus.params,
    expectedLatencyMs: spec.expectedLatencyMs,
    expectedLatencySamples: latencySamples,
    targetRt60Sec: spec.targetRt60Sec,
    recommendedIrDurationSec: spec.recommendedIrDurationSec,
  };
}

export const DRY_AUDITION_LOOPS = Object.freeze([
  {
    id: "snare-rimshot",
    name: "Dry Snare Hit & Rimshot",
    durationSec: 2.4,
    description: "Tight close-miked snare hit, ghost hits, and woody rimshot with zero natural ambience.",
  },
  {
    id: "guitar-arpeggio",
    name: "Dry Plucked Guitar Chord Arpeggio",
    durationSec: 3.2,
    description: "Karplus-Strong clean plucked chord arpeggio for auditioning room depth and cabinet warmth.",
  },
  {
    id: "claps-percussion",
    name: "Dry Claps & Percussion Groove",
    durationSec: 2.4,
    description: "Dry studio handclaps, woodblock, and shaker groove to expose early reflections and decay tail.",
  },
]);

function addDrySnare(buf, startSample, sr, amp, rng, isRimshot = false) {
  const len = Math.round((isRimshot ? 0.085 : 0.145) * sr);
  const bodyFreq = isRimshot ? 395 : 192;
  const crackFreq = isRimshot ? 1480 : 340;
  let lp = 0;
  let hp = 0;
  let prev = 0;
  for (let i = 0; i < len && startSample + i < buf.length; i++) {
    const t = i / sr;
    const bodyEnv = Math.exp(-t / (isRimshot ? 0.012 : 0.032));
    const noiseEnv = Math.exp(-t / (isRimshot ? 0.018 : 0.042));
    const clickEnv = Math.exp(-t / 0.0022);

    const tone =
      Math.sin(2 * Math.PI * bodyFreq * t * (1 + 0.12 * Math.exp(-t / 0.008))) * bodyEnv * 0.65 +
      Math.sin(2 * Math.PI * crackFreq * t) * clickEnv * (isRimshot ? 0.85 : 0.35);

    const n = nextGaussian(rng);
    hp = 0.82 * (hp + n - prev);
    prev = n;
    lp += 0.42 * (hp - lp);

    const wire = lp * noiseEnv * (isRimshot ? 0.25 : 0.72);
    buf[startSample + i] += (tone + wire) * amp;
  }
}

function addPluckedString(bufL, bufR, startSample, sr, freqHz, durationSec, amp, pan, rng) {
  const period = Math.max(4, Math.round(sr / freqHz));
  const ring = new Float64Array(period);
  for (let i = 0; i < period; i++) {
    ring[i] = (rng() * 2 - 1) * 0.85;
  }
  const len = Math.round(durationSec * sr);
  const gL = amp * Math.cos(((pan + 1) * Math.PI) / 4);
  const gR = amp * Math.sin(((pan + 1) * Math.PI) / 4);

  let idx = 0;
  for (let i = 0; i < len && startSample + i < bufL.length; i++) {
    const cur = ring[idx];
    const next = ring[(idx + 1) % period];
    const filtered = 0.4975 * (cur + next);
    ring[idx] = filtered;
    idx = (idx + 1) % period;

    const fadeOut =
      i > len - Math.round(0.03 * sr)
        ? (len - i) / Math.round(0.03 * sr)
        : 1.0;
    const sample = cur * fadeOut;
    bufL[startSample + i] += sample * gL;
    bufR[startSample + i] += sample * gR;
  }
}

function addDryClap(buf, startSample, sr, amp, rng) {
  // 4 tight micro-bursts over 24 ms followed by a short dry tail
  const burstsMs = [0, 7.5, 14.5, 22.0];
  let bp1 = 0;
  let bp2 = 0;
  let prev = 0;
  const totalLen = Math.round(0.11 * sr);
  for (let i = 0; i < totalLen && startSample + i < buf.length; i++) {
    const tMs = (i / sr) * 1000;
    let env = 0;
    for (let b = 0; b < burstsMs.length; b++) {
      const dt = tMs - burstsMs[b];
      if (dt >= 0) {
        const tau = b === burstsMs.length - 1 ? 16 : 3.2;
        env += Math.exp(-dt / tau) * (b === burstsMs.length - 1 ? 0.9 : 0.65);
      }
    }
    const n = nextGaussian(rng);
    bp1 = 0.78 * (bp1 + n - prev);
    prev = n;
    bp2 += 0.32 * (bp1 - bp2);
    buf[startSample + i] += bp2 * env * amp;
  }
}

function addWoodblock(buf, startSample, sr, freqHz, amp) {
  const len = Math.round(0.065 * sr);
  for (let i = 0; i < len && startSample + i < buf.length; i++) {
    const t = i / sr;
    const env = Math.exp(-t / 0.011);
    const s =
      (Math.sin(2 * Math.PI * freqHz * t) * 0.75 +
        Math.sin(2 * Math.PI * freqHz * 2.42 * t) * 0.25 * Math.exp(-t / 0.004)) *
      env;
    buf[startSample + i] += s * amp;
  }
}

/**
 * Generates one of the 3 deterministic dry audition loops for real-time Web Audio
 * ConvolverNode Wet/Dry auditioning.
 *
 * @param {"snare-rimshot" | "guitar-arpeggio" | "claps-percussion"} [loopId="snare-rimshot"]
 * @param {number} [sampleRate=48000]
 */
export function generateDryAuditionLoop(loopId = "snare-rimshot", sampleRate = 48000) {
  const meta = DRY_AUDITION_LOOPS.find((l) => l.id === loopId) ?? DRY_AUDITION_LOOPS[0];
  const numFrames = Math.round(meta.durationSec * sampleRate);
  const left = new Float32Array(numFrames);
  const right = new Float32Array(numFrames);

  if (meta.id === "snare-rimshot") {
    const rng = createRng(55101);
    // Clean dry hits spaced with generous breathing room so reverb tails are easy to hear
    addDrySnare(left, Math.round(0.05 * sampleRate), sampleRate, 0.82, rng, false);
    addDrySnare(right, Math.round(0.05 * sampleRate), sampleRate, 0.8, rng, false);

    addDrySnare(left, Math.round(0.75 * sampleRate), sampleRate, 0.34, rng, false);
    addDrySnare(right, Math.round(0.75 * sampleRate), sampleRate, 0.33, rng, false);

    addDrySnare(left, Math.round(1.05 * sampleRate), sampleRate, 0.78, rng, true);
    addDrySnare(right, Math.round(1.05 * sampleRate), sampleRate, 0.76, rng, true);

    addDrySnare(left, Math.round(1.65 * sampleRate), sampleRate, 0.85, rng, false);
    addDrySnare(right, Math.round(1.65 * sampleRate), sampleRate, 0.83, rng, false);
  } else if (meta.id === "guitar-arpeggio") {
    const rng = createRng(66202);
    // Am9 -> Fmaj7 clean dry plucked notes
    const notes = [
      { t: 0.04, hz: 110.0, dur: 1.45, pan: -0.25 }, // A2
      { t: 0.24, hz: 164.81, dur: 1.25, pan: -0.1 }, // E3
      { t: 0.44, hz: 246.94, dur: 1.1, pan: 0.1 }, // B3
      { t: 0.64, hz: 261.63, dur: 1.05, pan: 0.22 }, // C4
      { t: 0.84, hz: 329.63, dur: 0.95, pan: 0.3 }, // E4
      { t: 1.56, hz: 87.31, dur: 1.5, pan: -0.28 }, // F2
      { t: 1.76, hz: 174.61, dur: 1.3, pan: -0.12 }, // F3
      { t: 1.96, hz: 220.0, dur: 1.15, pan: 0.08 }, // A3
      { t: 2.16, hz: 261.63, dur: 0.95, pan: 0.2 }, // C4
      { t: 2.36, hz: 329.63, dur: 0.78, pan: 0.28 }, // E4
    ];
    for (const note of notes) {
      addPluckedString(
        left,
        right,
        Math.round(note.t * sampleRate),
        sampleRate,
        note.hz,
        note.dur,
        0.52,
        note.pan,
        rng
      );
    }
  } else {
    const rng = createRng(77303);
    // Dry handclaps + woodblock hits
    const clapTimes = [0.06, 0.66, 1.26, 1.86];
    for (const t of clapTimes) {
      const s = Math.round(t * sampleRate);
      addDryClap(left, s, sampleRate, 0.72, rng);
      addDryClap(right, s + 6, sampleRate, 0.7, rng);
    }
    const blockEvents = [
      { t: 0.36, hz: 760, amp: 0.5 },
      { t: 0.96, hz: 920, amp: 0.52 },
      { t: 1.56, hz: 760, amp: 0.48 },
      { t: 2.04, hz: 1040, amp: 0.42 },
    ];
    for (const ev of blockEvents) {
      const s = Math.round(ev.t * sampleRate);
      addWoodblock(left, s, sampleRate, ev.hz, ev.amp);
      addWoodblock(right, s, sampleRate, ev.hz, ev.amp * 0.92);
    }
  }

  // Peak normalize cleanly to -2.0 dBFS so ConvolverNode never clips
  let peak = 0;
  for (let i = 0; i < numFrames; i++) {
    const al = Math.abs(left[i]);
    const ar = Math.abs(right[i]);
    if (al > peak) peak = al;
    if (ar > peak) peak = ar;
  }
  const target = Math.pow(10, -2 / 20);
  const scale = peak > 1e-9 ? target / peak : 1;
  for (let i = 0; i < numFrames; i++) {
    left[i] *= scale;
    right[i] *= scale;
  }

  return {
    id: meta.id,
    name: meta.name,
    description: meta.description,
    sampleRate,
    numChannels: 2,
    durationSec: numFrames / sampleRate,
    channels: [left, right],
  };
}
