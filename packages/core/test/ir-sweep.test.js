import test from "node:test";
import assert from "node:assert/strict";
import {
  nextPow2,
  fft,
  ifft,
  convolveLinear,
  parseWav,
  encodeWav,
  generateExponentialSweep,
  generateInverseFilter,
  harmonicOffsetSec,
  deconvolveSweep,
  trimAndCleanIr,
  analyzeImpulseResponse,
  generateRoomSweepDemo,
  generateDryAuditionLoop,
  OCTAVE_BANDS_HZ,
  ROOM_DEMO_SPECS,
  DRY_AUDITION_LOOPS,
} from "../src/index.js";

test("FFT and IFFT roundtrip and exact linear convolution", () => {
  assert.equal(nextPow2(1), 1);
  assert.equal(nextPow2(5), 8);
  assert.equal(nextPow2(1024), 1024);

  const n = 256;
  const orig = new Float64Array(n);
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    orig[i] = Math.sin((2 * Math.PI * 7 * i) / n) + 0.4 * Math.cos((2 * Math.PI * 29 * i) / n);
    re[i] = orig[i];
  }
  fft(re, im);
  ifft(re, im);
  let maxErr = 0;
  for (let i = 0; i < n; i++) {
    maxErr = Math.max(maxErr, Math.abs(re[i] - orig[i]), Math.abs(im[i]));
  }
  assert.ok(maxErr < 1e-12, `FFT roundtrip error too high: ${maxErr}`);

  const a = [1, 2, 3, 4];
  const b = [0.5, -1, 0.25];
  const conv = convolveLinear(a, b);
  const expected = [0.5, 0, -0.25, -0.5, -3.25, 1];
  assert.equal(conv.length, expected.length);
  for (let i = 0; i < expected.length; i++) {
    assert.ok(Math.abs(conv[i] - expected[i]) < 1e-12);
  }
});

test("ESS self-deconvolution produces unit Dirac impulse with side-lobe floor < -45 dB", () => {
  const params = {
    sampleRate: 48000,
    durationSec: 2.5,
    fStartHz: 20,
    fEndHz: 20000,
    levelDbfs: -6,
    leadInSec: 0.1,
    tailSilenceSec: 0.2,
    fadeMs: 20,
  };
  const { sweep, params: normParams } = generateExponentialSweep(params);
  const { inverseF64, expectedZeroLatencyPeakIndex } = generateInverseFilter(normParams);

  const ir = convolveLinear(sweep, inverseF64);
  let peakVal = 0;
  let peakIdx = -1;
  for (let i = 0; i < ir.length; i++) {
    const a = Math.abs(ir[i]);
    if (a > peakVal) {
      peakVal = a;
      peakIdx = i;
    }
  }

  assert.ok(Math.abs(peakVal - 1.0) < 1e-5, `Expected unit peak 1.0, got ${peakVal}`);
  assert.equal(peakIdx, expectedZeroLatencyPeakIndex, "Peak index should match zero-latency index");

  // Measure side-lobe floor outside a +/- 15 ms band-limited sinc neighborhood around peak
  const guardSamples = Math.round(0.015 * normParams.sampleRate);
  let maxSideLobe = 0;
  for (let i = 0; i < ir.length; i++) {
    if (Math.abs(i - peakIdx) <= guardSamples) continue;
    const a = Math.abs(ir[i]);
    if (a > maxSideLobe) maxSideLobe = a;
  }
  const sideLobeDb = 20 * Math.log10(Math.max(maxSideLobe, 1e-12) / peakVal);
  assert.ok(
    sideLobeDb < -45,
    `Expected ESS deconvolution side-lobe floor < -45 dB, got ${sideLobeDb.toFixed(2)} dB`
  );
});

test("deconvolveSweep recovers exact +18.0 ms propagation latency and strips pre-peak region", () => {
  const sampleRate = 48000;
  const params = {
    sampleRate,
    durationSec: 2,
    fStartHz: 20,
    fEndHz: 20000,
    levelDbfs: -6,
    leadInSec: 0.1,
    tailSilenceSec: 0.5,
    fadeMs: 20,
  };
  const { sweep, params: normParams } = generateExponentialSweep(params);
  const latencyMs = 18.0;
  const latencySamples = Math.round((latencyMs / 1000) * sampleRate); // 864 samples

  const delayed = new Float32Array(sweep.length + latencySamples);
  delayed.set(sweep, latencySamples);

  const result = deconvolveSweep([delayed], normParams, {
    preDelayMs: 0.5,
    irDurationSec: 0.5,
    normalizeDbfs: -1.0,
  });

  assert.equal(result.detectedLatencySamples, latencySamples);
  assert.ok(
    Math.abs(result.detectedLatencyMs - 18.0) < 0.05,
    `Expected +18.0 ms latency, got ${result.detectedLatencyMs.toFixed(3)} ms`
  );

  // Peak should be normalized to -1.0 dBFS and positioned right at preDelaySamples
  const expectedPeakLinear = Math.pow(10, -1.0 / 20);
  let peakVal = 0;
  let peakIdx = -1;
  const ch = result.irChannels[0];
  for (let i = 0; i < ch.length; i++) {
    const a = Math.abs(ch[i]);
    if (a > peakVal) {
      peakVal = a;
      peakIdx = i;
    }
  }
  assert.ok(Math.abs(peakVal - expectedPeakLinear) < 1e-4);
  assert.equal(peakIdx, result.preDelaySamples);
});

test("ESS cleanly separates linear IR from 2nd-harmonic distortion impulse at -L*ln(2)", () => {
  const sampleRate = 48000;
  const params = {
    sampleRate,
    durationSec: 3,
    fStartHz: 20,
    fEndHz: 20000,
    levelDbfs: -6,
    leadInSec: 0.1,
    tailSilenceSec: 0.6,
    fadeMs: 20,
  };
  const { sweep, params: normParams } = generateExponentialSweep(params);

  // Inject deliberate 5% 2nd-harmonic distortion (y = x + 0.05 * x^2)
  const distorted = new Float32Array(sweep.length);
  for (let i = 0; i < sweep.length; i++) {
    const x = sweep[i];
    distorted[i] = x + 0.05 * x * x;
  }

  const deconv = deconvolveSweep([distorted], normParams, {
    preDelayMs: 0.5,
    irDurationSec: 0.6,
    normalizeDbfs: -1.0,
  });

  // 2nd harmonic should be clearly detected at -L * ln(2) before the linear peak
  const expectedH2OffsetSec = harmonicOffsetSec(normParams, 2);
  assert.ok(expectedH2OffsetSec > 0.25 && expectedH2OffsetSec < 0.35);
  assert.ok(
    deconv.harmonics.second.relativeDb > -45 && deconv.harmonics.second.relativeDb < -15,
    `Expected detectable H2 impulse, got ${deconv.harmonics.second.relativeDb.toFixed(1)} dB`
  );

  // And in the trimmed causal IR (t >= -0.5 ms), no H2 energy should leak into the linear IR tail
  const ch = deconv.irChannels[0];
  let tailMax = 0;
  const tailStart = deconv.preDelaySamples + Math.round(0.03 * sampleRate);
  for (let i = tailStart; i < ch.length; i++) {
    const a = Math.abs(ch[i]);
    if (a > tailMax) tailMax = a;
  }
  const tailDb = 20 * Math.log10(Math.max(tailMax, 1e-12));
  assert.ok(tailDb < -45, `Trimmed linear IR tail should remain clean (< -45 dB), got ${tailDb.toFixed(1)} dB`);
});

test("ISO 3382 Schroeder T20/T30 and 6-band octave RT60 recover known 1.00 s synthetic decay within +/-8%", () => {
  const sampleRate = 48000;
  const targetRt60 = 1.0;
  const irDurSec = 2.6;
  const n = Math.round(irDurSec * sampleRate);
  const k = -Math.log(1000) / targetRt60; // -6.907755 s^-1 => -60 dB at t = 1.00 s

  // Deterministic white-noise-modulated exponential decay (broadband flat spectrum)
  let state = 133742;
  function rand() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  const chL = new Float32Array(n);
  const chR = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const env = Math.exp((k * i) / sampleRate);
    chL[i] = (rand() * 2 - 1) * env;
    chR[i] = (rand() * 2 - 1) * env;
  }

  const analysis = analyzeImpulseResponse([chL, chR], sampleRate, { directIndex: 0 });
  assert.ok(analysis.t20Sec !== null, "T20 should be computed");
  assert.ok(analysis.t30Sec !== null, "T30 should be computed");
  assert.ok(analysis.edtSec !== null, "EDT should be computed");

  const t20Err = Math.abs(analysis.t20Sec - targetRt60) / targetRt60;
  const t30Err = Math.abs(analysis.t30Sec - targetRt60) / targetRt60;
  assert.ok(
    t20Err <= 0.08,
    `Expected T20 within +/-8% of 1.00 s, got ${analysis.t20Sec.toFixed(3)} s`
  );
  assert.ok(
    t30Err <= 0.08,
    `Expected T30 within +/-8% of 1.00 s, got ${analysis.t30Sec.toFixed(3)} s`
  );

  // Check D50 and C80 bounds for a diffuse 1.00 s exponential decay:
  // Integral_0^0.05 exp(-13.8155 t) dt / Integral_0^inf = 1 - exp(-0.6908) = 49.9%
  assert.ok(
    analysis.d50Pct > 40 && analysis.d50Pct < 60,
    `Expected D50 near ~50%, got ${analysis.d50Pct.toFixed(1)}%`
  );
  // C80: 1 - exp(-1.1052) = 66.9% early vs 33.1% late => ~ +3.0 dB
  assert.ok(
    analysis.c80Db > 1.5 && analysis.c80Db < 4.5,
    `Expected C80 near ~3.0 dB, got ${analysis.c80Db.toFixed(2)} dB`
  );

  // All 6 octave bands should recover ~1.00 s within +/-12%
  assert.equal(analysis.octaveBands.length, OCTAVE_BANDS_HZ.length);
  for (const band of analysis.octaveBands) {
    assert.ok(band.rt60Sec !== null, `Band ${band.label} should produce RT60`);
    const bandErr = Math.abs(band.rt60Sec - targetRt60) / targetRt60;
    assert.ok(
      bandErr <= 0.12,
      `Band ${band.label} RT60 ${band.rt60Sec.toFixed(3)} s exceeded +/-12% of 1.00 s`
    );
  }
});

test("24-bit PCM, 16-bit PCM, and 32-bit float WAV encode/decode roundtrip", () => {
  const sr = 48000;
  const n = 2048;
  const chL = new Float32Array(n);
  const chR = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    chL[i] = 0.85 * Math.sin((2 * Math.PI * 440 * i) / sr);
    chR[i] = 0.65 * Math.cos((2 * Math.PI * 880 * i) / sr);
  }

  // 24-bit PCM (default)
  const wav24 = encodeWav([chL, chR], sr);
  const parsed24 = parseWav(wav24);
  assert.equal(parsed24.sampleRate, sr);
  assert.equal(parsed24.numChannels, 2);
  assert.equal(parsed24.bitDepth, 24);
  assert.equal(parsed24.numFrames, n);
  let maxErr24 = 0;
  for (let i = 0; i < n; i++) {
    maxErr24 = Math.max(
      maxErr24,
      Math.abs(parsed24.channels[0][i] - chL[i]),
      Math.abs(parsed24.channels[1][i] - chR[i])
    );
  }
  assert.ok(maxErr24 < 1e-6, `24-bit WAV roundtrip error too high: ${maxErr24}`);

  // 16-bit PCM
  const wav16 = encodeWav([chL], sr, { bitDepth: 16 });
  const parsed16 = parseWav(wav16);
  assert.equal(parsed16.bitDepth, 16);
  assert.equal(parsed16.numChannels, 1);

  // 32-bit IEEE float
  const wav32f = encodeWav([chL, chR], sr, { bitDepth: 32, float: true });
  const parsed32f = parseWav(wav32f);
  assert.equal(parsed32f.bitDepth, 32);
  assert.equal(parsed32f.formatTag, 3);
  assert.ok(Math.abs(parsed32f.channels[0][123] - chL[123]) < 1e-7);
});

test("Both built-in room demos pass full deconvolution + Schroeder analysis cleanly", () => {
  assert.equal(ROOM_DEMO_SPECS.length, 2);

  // Demo 1: Wooden Live Room (~0.85 s, +18.0 ms latency)
  const wood = generateRoomSweepDemo("wooden-live-room");
  const woodDeconv = deconvolveSweep(wood.recordedChannels, wood.sweepParams, {
    preDelayMs: 0.5,
    irDurationSec: wood.recommendedIrDurationSec,
    normalizeDbfs: -1.0,
  });
  assert.equal(woodDeconv.numChannels, 2);
  assert.ok(
    Math.abs(woodDeconv.detectedLatencyMs - wood.expectedLatencyMs) < 0.15,
    `Wood demo latency mismatch: got ${woodDeconv.detectedLatencyMs.toFixed(2)} ms`
  );
  assert.ok(
    woodDeconv.harmonics.second.relativeDb > -65,
    `Wood demo should exhibit separated H2 harmonic distortion`
  );
  const woodAnalysis = analyzeImpulseResponse(woodDeconv.irChannels, woodDeconv.sampleRate);
  assert.ok(
    woodAnalysis.t20Sec !== null && woodAnalysis.t20Sec > 0.65 && woodAnalysis.t20Sec < 1.15,
    `Wood demo T20 expected ~0.85 s, got ${woodAnalysis.t20Sec}`
  );
  assert.ok(woodAnalysis.edcPlot.length >= 100);
  assert.ok(woodAnalysis.waveformPlot.length >= 100);

  // Demo 2: Tiled Stairwell (~1.9 s, +24.5 ms latency)
  const stair = generateRoomSweepDemo("tiled-stairwell");
  const stairDeconv = deconvolveSweep(stair.recordedChannels, stair.sweepParams, {
    preDelayMs: 0.5,
    irDurationSec: stair.recommendedIrDurationSec,
    normalizeDbfs: -1.0,
  });
  assert.ok(
    Math.abs(stairDeconv.detectedLatencyMs - stair.expectedLatencyMs) < 0.15,
    `Stairwell demo latency mismatch: got ${stairDeconv.detectedLatencyMs.toFixed(2)} ms`
  );
  const stairAnalysis = analyzeImpulseResponse(stairDeconv.irChannels, stairDeconv.sampleRate);
  assert.ok(
    stairAnalysis.t20Sec !== null && stairAnalysis.t20Sec > 1.5 && stairAnalysis.t20Sec < 2.3,
    `Stairwell demo T20 expected ~1.9 s, got ${stairAnalysis.t20Sec}`
  );
  assert.ok(stairAnalysis.t20Sec > woodAnalysis.t20Sec, "Stairwell RT60 must be longer than Wood Room");

  // Re-trim helper test
  const trimmedShort = trimAndCleanIr(woodDeconv.causalChannels, woodDeconv.sampleRate, {
    directPeakOffsetSamples: woodDeconv.causalDirectOffsetSamples,
    preDelayMs: 0,
    irDurationSec: 1.0,
  });
  assert.equal(trimmedShort.preDelaySamples, 0);
  assert.ok(Math.abs(trimmedShort.irDurationSec - 1.0) < 0.01);
});

test("All 3 deterministic dry audition loops generate valid stereo audio", () => {
  assert.equal(DRY_AUDITION_LOOPS.length, 3);
  for (const spec of DRY_AUDITION_LOOPS) {
    const loopA = generateDryAuditionLoop(spec.id, 48000);
    const loopB = generateDryAuditionLoop(spec.id, 48000);
    assert.equal(loopA.numChannels, 2);
    assert.equal(loopA.channels[0].length, Math.round(spec.durationSec * 48000));
    let peak = 0;
    for (let i = 0; i < loopA.channels[0].length; i++) {
      assert.equal(loopA.channels[0][i], loopB.channels[0][i], "Dry loop must be deterministic");
      peak = Math.max(peak, Math.abs(loopA.channels[0][i]), Math.abs(loopA.channels[1][i]));
    }
    assert.ok(peak > 0.5 && peak <= 0.85, `Dry loop ${spec.id} peak out of range: ${peak}`);
  }
});
