/**
 * @tapetown-audio/ir-sweep
 * Zero-dependency ESM library for Angelo Farina Exponential Sine Sweep (ESS)
 * impulse response generation, FFT deconvolution, ISO 3382 Schroeder RT60 decay analysis,
 * WAV encoding/decoding, and deterministic room/dry audition generators.
 */

export { nextPow2, fft, ifft, rfft, irfft, convolveLinear } from "./fft.js";
export { parseWav, encodeWav } from "./wav.js";
export {
  DEFAULT_SWEEP_PARAMS,
  normalizeSweepParams,
  generateExponentialSweep,
  generateInverseFilter,
  harmonicOffsetSec,
} from "./ess.js";
export { normalizeChannels, trimAndCleanIr, deconvolveSweep } from "./deconvolve.js";
export {
  OCTAVE_BANDS_HZ,
  filterOctaveBand,
  computeSchroederEdc,
  fitEdcRegression,
  downsampleEdc,
  downsampleWaveform,
  analyzeImpulseResponse,
} from "./rt60.js";
export {
  ROOM_DEMO_SPECS,
  DRY_AUDITION_LOOPS,
  generateRoomSweepDemo,
  generateDryAuditionLoop,
} from "./demo.js";
