/**
 * Pure JavaScript FFT Deconvolution, Direct-Sound Auto-Trim, Harmonic Separation,
 * Tail Fade Cleanup, and Peak Normalization for recorded Exponential Sine Sweeps.
 */

import { convolveLinear } from "./fft.js";
import { generateInverseFilter, normalizeSweepParams } from "./ess.js";

/**
 * Peak-normalizes one or more channels jointly (preserving stereo balance)
 * to a target dBFS ceiling (default -1.0 dBFS).
 *
 * @param {Float32Array[]} channels
 * @param {number} [targetDbfs=-1.0]
 * @returns {{ channels: Float32Array[], peakLinear: number, gainApplied: number, gainDb: number }}
 */
export function normalizeChannels(channels, targetDbfs = -1.0) {
  let peakLinear = 0;
  for (let ch = 0; ch < channels.length; ch++) {
    const buf = channels[ch];
    for (let i = 0; i < buf.length; i++) {
      const a = Math.abs(buf[i]);
      if (a > peakLinear) peakLinear = a;
    }
  }

  const targetLinear = Math.pow(10, targetDbfs / 20);
  const gainApplied = peakLinear > 1e-12 ? targetLinear / peakLinear : 1;
  const gainDb = peakLinear > 1e-12 ? 20 * Math.log10(gainApplied) : 0;

  const out = channels.map((buf) => {
    const copy = new Float32Array(buf.length);
    for (let i = 0; i < buf.length; i++) {
      copy[i] = buf[i] * gainApplied;
    }
    return copy;
  });

  return { channels: out, peakLinear, gainApplied, gainDb };
}

/**
 * Trims and fades an already-aligned or raw IR buffer to a new duration/pre-delay,
 * useful for interactive IR tail length adjustments without re-running FFT deconvolution.
 *
 * @param {Float64Array[] | Float32Array[]} fullAlignedChannels Full causal linear IR starting at directPeak - maxPreDelay
 * @param {number} sampleRate
 * @param {{
 *   directPeakOffsetSamples?: number,
 *   preDelayMs?: number,
 *   irDurationSec?: number,
 *   tailFadeMs?: number,
 *   normalizeDbfs?: number
 * }} [options]
 */
export function trimAndCleanIr(fullAlignedChannels, sampleRate, options = {}) {
  const directPeakOffsetSamples = Math.max(0, Math.round(options.directPeakOffsetSamples ?? 0));
  const preDelayMs = Math.max(0, Number(options.preDelayMs ?? 0.5));
  const irDurationSec = Math.max(0.05, Number(options.irDurationSec ?? 2.5));
  const tailFadeMs = Math.max(5, Number(options.tailFadeMs ?? 150));
  const normalizeDbfs = Number(options.normalizeDbfs ?? -1.0);

  const preDelaySamples = Math.round((preDelayMs / 1000) * sampleRate);
  const startIdx = Math.max(0, directPeakOffsetSamples - preDelaySamples);
  const actualPreDelaySamples = directPeakOffsetSamples - startIdx;

  const available = Math.max(1, fullAlignedChannels[0].length - startIdx);
  const requestedSamples = Math.round(irDurationSec * sampleRate);
  const irLengthSamples = Math.min(available, Math.max(64, requestedSamples));

  const tailFadeSamples = Math.min(
    Math.round((tailFadeMs / 1000) * sampleRate),
    Math.floor(irLengthSamples * 0.25)
  );
  const leadFadeSamples = Math.min(
    Math.round(0.0002 * sampleRate),
    Math.floor(actualPreDelaySamples * 0.5)
  );

  const rawChannels = fullAlignedChannels.map((src) => {
    const out = new Float32Array(irLengthSamples);
    for (let i = 0; i < irLengthSamples; i++) {
      out[i] = src[startIdx + i];
    }
    if (leadFadeSamples > 1) {
      for (let i = 0; i < leadFadeSamples; i++) {
        out[i] *= 0.5 * (1 - Math.cos((Math.PI * i) / leadFadeSamples));
      }
    }
    if (tailFadeSamples > 1) {
      const fadeStart = irLengthSamples - tailFadeSamples;
      for (let i = 0; i < tailFadeSamples; i++) {
        const w = 0.5 * (1 + Math.cos((Math.PI * i) / (tailFadeSamples - 1)));
        out[fadeStart + i] *= w;
      }
      out[irLengthSamples - 1] = 0;
    }
    return out;
  });

  const normalized = normalizeChannels(rawChannels, normalizeDbfs);

  return {
    irChannels: normalized.channels,
    rawIrChannels: rawChannels,
    irLengthSamples,
    irDurationSec: irLengthSamples / sampleRate,
    preDelaySamples: actualPreDelaySamples,
    preDelayMs: (actualPreDelaySamples / sampleRate) * 1000,
    peakGainAppliedDb: normalized.gainDb,
    normalizeDbfs,
  };
}

/**
 * Deconvolves a mono or stereo recorded Exponential Sine Sweep using FFT linear convolution
 * with the exact analytical Farina inverse filter.
 *
 * Separates the linear room/cabinet/spring impulse response (at t >= 0) from pre-peak
 * harmonic distortion impulses (at t = -L * ln(k) < 0), auto-detects direct-sound peak
 * and system/propagation latency, trims pre-peak distortion cleanly, applies tail fade-out,
 * and peak-normalizes to -1.0 dBFS.
 *
 * @param {Float32Array | Float32Array[] | Float64Array[]} recordedInput
 * @param {object} sweepParams
 * @param {{
 *   preDelayMs?: number,
 *   irDurationSec?: number,
 *   tailFadeMs?: number,
 *   normalizeDbfs?: number,
 *   maxCausalDurationSec?: number
 * }} [options]
 */
export function deconvolveSweep(recordedInput, sweepParams, options = {}) {
  const params = normalizeSweepParams(sweepParams);
  const { sampleRate, sweepSamples, leadInSamples, L } = params;

  const recordedChannels = Array.isArray(recordedInput) ? recordedInput : [recordedInput];
  if (recordedChannels.length === 0 || !recordedChannels[0] || recordedChannels[0].length === 0) {
    throw new Error("deconvolveSweep requires non-empty recorded audio channels");
  }

  const { inverseF64, expectedZeroLatencyPeakIndex } = generateInverseFilter(params);

  // Zero-padded FFT linear convolution per channel
  const fullConvolutions = recordedChannels.map((ch) => convolveLinear(ch, inverseF64));
  const convLength = fullConvolutions[0].length;
  const numChannels = fullConvolutions.length;

  // Locate direct-sound linear impulse peak across all channels simultaneously
  // (preserves stereo ITD between L and R).
  // Search causal region starting near sweepSamples - 1 (allowing early trim tolerance).
  const searchStart = Math.max(0, Math.min(convLength - 1, Math.floor(sweepSamples * 0.5)));
  let directPeakSample = searchStart;
  let directPeakEnergy = -1;
  let directPeakAbs = 0;

  for (let i = searchStart; i < convLength; i++) {
    let e = 0;
    let maxCh = 0;
    for (let ch = 0; ch < numChannels; ch++) {
      const v = fullConvolutions[ch][i];
      e += v * v;
      const av = Math.abs(v);
      if (av > maxCh) maxCh = av;
    }
    if (e > directPeakEnergy) {
      directPeakEnergy = e;
      directPeakAbs = maxCh;
      directPeakSample = i;
    }
  }

  // Fallback to full range if recording was truncated shorter than sweep
  if (directPeakAbs < 1e-12) {
    for (let i = 0; i < searchStart; i++) {
      let e = 0;
      let maxCh = 0;
      for (let ch = 0; ch < numChannels; ch++) {
        const v = fullConvolutions[ch][i];
        e += v * v;
        const av = Math.abs(v);
        if (av > maxCh) maxCh = av;
      }
      if (e > directPeakEnergy) {
        directPeakEnergy = e;
        directPeakAbs = maxCh;
        directPeakSample = i;
      }
    }
  }

  // Exact latency relative to expected zero-latency sweep alignment
  const detectedLatencySamples = directPeakSample - expectedZeroLatencyPeakIndex;
  const detectedLatencyMs = (detectedLatencySamples / sampleRate) * 1000;

  // Measure separated pre-peak harmonic distortion impulses (k = 2, 3)
  function measureHarmonicPeak(order) {
    const offsetSamples = Math.round(L * Math.log(order) * sampleRate);
    const center = directPeakSample - offsetSamples;
    const halfWin = Math.max(16, Math.round(0.006 * sampleRate));
    const start = Math.max(0, center - halfWin);
    const end = Math.min(directPeakSample - Math.round(0.02 * sampleRate), center + halfWin);
    if (end <= start) {
      return { order, offsetSamples, centerSample: center, peakLinear: 0, relativeDb: -120 };
    }
    let maxAbs = 0;
    let peakIndex = center;
    for (let i = start; i <= end; i++) {
      for (let ch = 0; ch < numChannels; ch++) {
        const av = Math.abs(fullConvolutions[ch][i]);
        if (av > maxAbs) {
          maxAbs = av;
          peakIndex = i;
        }
      }
    }
    const relativeDb =
      directPeakAbs > 1e-12 && maxAbs > 1e-12
        ? 20 * Math.log10(maxAbs / directPeakAbs)
        : -120;
    return {
      order,
      offsetSamples,
      offsetMs: (offsetSamples / sampleRate) * 1000,
      centerSample: center,
      peakIndex,
      peakLinear: maxAbs,
      relativeDb,
    };
  }

  const harmonic2 = measureHarmonicPeak(2);
  const harmonic3 = measureHarmonicPeak(3);

  // Extract a clean causal slice starting up to 10 ms before directPeakSample
  // (still well after the 2nd harmonic impulse, which sits hundreds of ms earlier)
  const maxPreBufferSamples = Math.min(
    directPeakSample,
    Math.round(0.01 * sampleRate)
  );
  const causalStart = directPeakSample - maxPreBufferSamples;
  const maxCausalSamples = Math.round((options.maxCausalDurationSec ?? 10) * sampleRate);
  const causalEnd = Math.min(convLength, causalStart + maxCausalSamples);
  const causalChannels = fullConvolutions.map((conv) => conv.subarray(causalStart, causalEnd));

  const preDelayMs = options.preDelayMs ?? 0.5;
  const irDurationSec = options.irDurationSec ?? 2.5;
  const tailFadeMs = options.tailFadeMs ?? 150;
  const normalizeDbfs = options.normalizeDbfs ?? -1.0;

  const trimmed = trimAndCleanIr(causalChannels, sampleRate, {
    directPeakOffsetSamples: maxPreBufferSamples,
    preDelayMs,
    irDurationSec,
    tailFadeMs,
    normalizeDbfs,
  });

  // Compute noise floor estimate from the pre-peak region between H2 and direct sound
  let noiseRmsSum = 0;
  let noiseCount = 0;
  const nfEnd = Math.max(0, directPeakSample - Math.round(0.025 * sampleRate));
  const nfStart = Math.max(0, directPeakSample - Math.round(0.12 * sampleRate));
  for (let i = nfStart; i < nfEnd; i++) {
    for (let ch = 0; ch < numChannels; ch++) {
      const v = fullConvolutions[ch][i];
      noiseRmsSum += v * v;
      noiseCount++;
    }
  }
  const noiseRms = noiseCount > 0 ? Math.sqrt(noiseRmsSum / noiseCount) : 0;
  const peakToNoiseDb =
    directPeakAbs > 1e-12 && noiseRms > 1e-12
      ? 20 * Math.log10(directPeakAbs / noiseRms)
      : 120;

  return {
    sampleRate,
    numChannels,
    irChannels: trimmed.irChannels,
    rawIrChannels: trimmed.rawIrChannels,
    causalChannels: causalChannels.map((c) => Float32Array.from(c)),
    causalDirectOffsetSamples: maxPreBufferSamples,
    directPeakSample,
    directPeakLinear: directPeakAbs,
    expectedZeroLatencyPeakIndex,
    detectedLatencySamples,
    detectedLatencyMs,
    irLengthSamples: trimmed.irLengthSamples,
    irDurationSec: trimmed.irDurationSec,
    preDelaySamples: trimmed.preDelaySamples,
    preDelayMs: trimmed.preDelayMs,
    normalizeDbfs,
    peakGainAppliedDb: trimmed.peakGainAppliedDb,
    peakToNoiseDb,
    harmonics: {
      second: harmonic2,
      third: harmonic3,
    },
    params,
  };
}
