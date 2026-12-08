/**
 * Angelo Farina (2000) Exponential Sine Sweep (ESS) and Analytical Inverse Filter generator.
 * Zero dependencies, exact phase and -6 dB/octave amplitude envelope.
 *
 * Reference:
 *   A. Farina, "Simultaneous Measurement of Impulse Response and Distortion with a Swept-Sine
 *   Technique", 108th AES Convention, Paris, Feb. 2000.
 */

import { convolveLinear } from "./fft.js";

export const DEFAULT_SWEEP_PARAMS = Object.freeze({
  sampleRate: 48000,
  durationSec: 5,
  fStartHz: 20,
  fEndHz: 20000,
  levelDbfs: -6,
  leadInSec: 0.25,
  tailSilenceSec: 1.5,
  fadeMs: 20,
});

/**
 * Normalizes and validates sweep parameter input.
 * Accepts either a plain options object or the return object of generateExponentialSweep().
 *
 * @param {object} [input]
 */
export function normalizeSweepParams(input = {}) {
  const src = input && input.params ? input.params : input || {};
  const sampleRate = Math.round(Number(src.sampleRate ?? DEFAULT_SWEEP_PARAMS.sampleRate));
  const durationSec = Number(src.durationSec ?? DEFAULT_SWEEP_PARAMS.durationSec);
  const fStartHz = Number(src.fStartHz ?? DEFAULT_SWEEP_PARAMS.fStartHz);
  const rawEndHz = Number(src.fEndHz ?? DEFAULT_SWEEP_PARAMS.fEndHz);
  const levelDbfs = Number(src.levelDbfs ?? DEFAULT_SWEEP_PARAMS.levelDbfs);
  const leadInSec = Math.max(0, Number(src.leadInSec ?? DEFAULT_SWEEP_PARAMS.leadInSec));
  const tailSilenceSec = Math.max(
    0,
    Number(src.tailSilenceSec ?? DEFAULT_SWEEP_PARAMS.tailSilenceSec)
  );
  const fadeMs = Math.max(0, Number(src.fadeMs ?? DEFAULT_SWEEP_PARAMS.fadeMs));

  if (!Number.isFinite(sampleRate) || sampleRate < 8000) {
    throw new Error(`Invalid sampleRate: ${sampleRate}`);
  }
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    throw new Error(`Invalid durationSec: ${durationSec}`);
  }
  if (!Number.isFinite(fStartHz) || fStartHz <= 0) {
    throw new Error(`Invalid fStartHz: ${fStartHz}`);
  }
  const nyquistSafe = sampleRate * 0.49;
  const fEndHz = Math.min(rawEndHz, nyquistSafe);
  if (!Number.isFinite(fEndHz) || fEndHz <= fStartHz) {
    throw new Error(`fEndHz (${rawEndHz}) must be greater than fStartHz (${fStartHz})`);
  }

  const sweepSamples = Math.max(64, Math.round(durationSec * sampleRate));
  const leadInSamples = Math.round(leadInSec * sampleRate);
  const tailSamples = Math.round(tailSilenceSec * sampleRate);
  const actualDurationSec = sweepSamples / sampleRate;
  const L = actualDurationSec / Math.log(fEndHz / fStartHz);

  return {
    sampleRate,
    durationSec: actualDurationSec,
    fStartHz,
    fEndHz,
    levelDbfs,
    leadInSec: leadInSamples / sampleRate,
    tailSilenceSec: tailSamples / sampleRate,
    fadeMs,
    sweepSamples,
    leadInSamples,
    tailSamples,
    totalSamples: leadInSamples + sweepSamples + tailSamples,
    L,
  };
}

/**
 * Builds the active ESS waveform as Float64Array (scaled by levelDbfs) with half-Hann fades.
 *
 * @param {ReturnType<typeof normalizeSweepParams>} p
 * @returns {Float64Array}
 */
function buildActiveSweepF64(p) {
  const { sampleRate, fStartHz, sweepSamples, L, levelDbfs, fadeMs } = p;
  const gain = Math.pow(10, levelDbfs / 20);
  const active = new Float64Array(sweepSamples);
  const twoPiF1L = 2 * Math.PI * fStartHz * L;
  const invSrL = 1 / (sampleRate * L);

  for (let n = 0; n < sweepSamples; n++) {
    const phi = twoPiF1L * (Math.exp(n * invSrL) - 1);
    active[n] = Math.sin(phi) * gain;
  }

  const fadeSamples = Math.min(
    Math.round((fadeMs / 1000) * sampleRate),
    Math.floor(sweepSamples / 4)
  );
  if (fadeSamples > 1) {
    const invFade = Math.PI / fadeSamples;
    for (let i = 0; i < fadeSamples; i++) {
      const w = 0.5 * (1 - Math.cos(i * invFade));
      active[i] *= w;
      active[sweepSamples - 1 - i] *= w;
    }
  }

  return active;
}

/**
 * Generates an Angelo Farina Exponential Sine Sweep stimulus with optional
 * pre-sweep lead-in silence and post-sweep decay silence.
 *
 * @param {object} [options]
 * @returns {{
 *   sweep: Float32Array,
 *   activeSweep: Float32Array,
 *   sampleRate: number,
 *   totalDurationSec: number,
 *   params: ReturnType<typeof normalizeSweepParams>
 * }}
 */
export function generateExponentialSweep(options = {}) {
  const params = normalizeSweepParams(options);
  const activeF64 = buildActiveSweepF64(params);
  const activeSweep = Float32Array.from(activeF64);

  const sweep = new Float32Array(params.totalSamples);
  sweep.set(activeSweep, params.leadInSamples);

  return {
    sweep,
    activeSweep,
    sampleRate: params.sampleRate,
    totalDurationSec: params.totalSamples / params.sampleRate,
    params,
  };
}

/**
 * Generates the exact analytical Farina inverse filter for a given ESS parameter set.
 * Time-reversed active sweep multiplied by exact -6 dB/octave exponential decay exp(-t / L),
 * normalized so max(|conv(sweep, inverse)|) === 1.0.
 *
 * @param {object} sweepParams
 * @returns {{
 *   inverse: Float32Array,
 *   inverseF64: Float64Array,
 *   sampleRate: number,
 *   expectedZeroLatencyPeakIndex: number,
 *   params: ReturnType<typeof normalizeSweepParams>
 * }}
 */
export function generateInverseFilter(sweepParams = {}) {
  const params = normalizeSweepParams(sweepParams);
  const { sampleRate, sweepSamples, leadInSamples, L } = params;
  const activeF64 = buildActiveSweepF64(params);

  // Time-reversed sweep weighted by exact -6 dB/octave envelope exp(-t / L)
  // At u = 0 (reversed end = fEndHz), weight = 1.0.
  // At u = sweepSamples - 1 (reversed start = fStartHz), weight = fStartHz / fEndHz.
  const rawInverse = new Float64Array(sweepSamples);
  const invSrL = 1 / (sampleRate * L);
  for (let u = 0; u < sweepSamples; u++) {
    const revSample = activeF64[sweepSamples - 1 - u];
    rawInverse[u] = revSample * Math.exp(-u * invSrL);
  }

  // Exact normalization via self-convolution so max(|conv(sweep, inverse)|) === 1.0
  const selfConv = convolveLinear(activeF64, rawInverse);
  let maxAbs = 0;
  for (let i = 0; i < selfConv.length; i++) {
    const a = Math.abs(selfConv[i]);
    if (a > maxAbs) maxAbs = a;
  }

  const normScale = maxAbs > 0 ? 1 / maxAbs : 1;
  const inverseF64 = new Float64Array(sweepSamples);
  for (let u = 0; u < sweepSamples; u++) {
    inverseF64[u] = rawInverse[u] * normScale;
  }

  return {
    inverse: Float32Array.from(inverseF64),
    inverseF64,
    sampleRate,
    expectedZeroLatencyPeakIndex: leadInSamples + sweepSamples - 1,
    params,
  };
}

/**
 * Returns the exact negative time offset (in seconds before the linear IR peak)
 * where the k-th harmonic distortion impulse lands under Angelo Farina ESS deconvolution.
 *
 * @param {object} sweepParams
 * @param {number} order Harmonic order (e.g. 2 for 2nd harmonic, 3 for 3rd harmonic)
 * @returns {number}
 */
export function harmonicOffsetSec(sweepParams, order = 2) {
  const params = normalizeSweepParams(sweepParams);
  return params.L * Math.log(order);
}
