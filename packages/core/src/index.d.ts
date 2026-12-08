export function nextPow2(n: number): number;
export function fft(re: Float64Array, im: Float64Array): void;
export function ifft(re: Float64Array, im: Float64Array): void;
export function rfft(
  realInput: Float32Array | Float64Array | number[],
  fftSize?: number
): { re: Float64Array; im: Float64Array; size: number };
export function irfft(reIn: Float64Array, imIn: Float64Array): Float64Array;
export function convolveLinear(
  a: Float32Array | Float64Array | number[],
  b: Float32Array | Float64Array | number[]
): Float64Array;

export interface ParsedWav {
  sampleRate: number;
  numChannels: number;
  bitDepth: number;
  formatTag: number;
  formatName: string;
  numFrames: number;
  durationSec: number;
  channels: Float32Array[];
}

export function parseWav(input: ArrayBuffer | ArrayBufferView): ParsedWav;
export function encodeWav(
  channels: Array<Float32Array | Float64Array>,
  sampleRate: number,
  options?: { bitDepth?: 16 | 24 | 32; float?: boolean }
): ArrayBuffer;

export interface SweepOptions {
  sampleRate?: number;
  durationSec?: number;
  fStartHz?: number;
  fEndHz?: number;
  levelDbfs?: number;
  leadInSec?: number;
  tailSilenceSec?: number;
  fadeMs?: number;
}

export interface NormalizedSweepParams {
  sampleRate: number;
  durationSec: number;
  fStartHz: number;
  fEndHz: number;
  levelDbfs: number;
  leadInSec: number;
  tailSilenceSec: number;
  fadeMs: number;
  sweepSamples: number;
  leadInSamples: number;
  tailSamples: number;
  totalSamples: number;
  L: number;
}

export interface GeneratedSweep {
  sweep: Float32Array;
  activeSweep: Float32Array;
  sampleRate: number;
  totalDurationSec: number;
  params: NormalizedSweepParams;
}

export interface InverseFilterResult {
  inverse: Float32Array;
  inverseF64: Float64Array;
  sampleRate: number;
  expectedZeroLatencyPeakIndex: number;
  params: NormalizedSweepParams;
}

export const DEFAULT_SWEEP_PARAMS: Readonly<Required<SweepOptions>>;
export function normalizeSweepParams(
  input?: SweepOptions | GeneratedSweep
): NormalizedSweepParams;
export function generateExponentialSweep(options?: SweepOptions): GeneratedSweep;
export function generateInverseFilter(
  sweepParams?: SweepOptions | GeneratedSweep
): InverseFilterResult;
export function harmonicOffsetSec(
  sweepParams: SweepOptions | GeneratedSweep,
  order?: number
): number;

export interface HarmonicMeasurement {
  order: number;
  offsetSamples: number;
  offsetMs?: number;
  centerSample: number;
  peakIndex?: number;
  peakLinear: number;
  relativeDb: number;
}

export interface DeconvolutionOptions {
  preDelayMs?: number;
  irDurationSec?: number;
  tailFadeMs?: number;
  normalizeDbfs?: number;
  maxCausalDurationSec?: number;
}

export interface TrimmedIrResult {
  irChannels: Float32Array[];
  rawIrChannels: Float32Array[];
  irLengthSamples: number;
  irDurationSec: number;
  preDelaySamples: number;
  preDelayMs: number;
  peakGainAppliedDb: number;
  normalizeDbfs: number;
}

export interface DeconvolutionResult {
  sampleRate: number;
  numChannels: number;
  irChannels: Float32Array[];
  rawIrChannels: Float32Array[];
  causalChannels: Float32Array[];
  causalDirectOffsetSamples: number;
  directPeakSample: number;
  directPeakLinear: number;
  expectedZeroLatencyPeakIndex: number;
  detectedLatencySamples: number;
  detectedLatencyMs: number;
  irLengthSamples: number;
  irDurationSec: number;
  preDelaySamples: number;
  preDelayMs: number;
  normalizeDbfs: number;
  peakGainAppliedDb: number;
  peakToNoiseDb: number;
  harmonics: {
    second: HarmonicMeasurement;
    third: HarmonicMeasurement;
  };
  params: NormalizedSweepParams;
}

export function normalizeChannels(
  channels: Float32Array[],
  targetDbfs?: number
): {
  channels: Float32Array[];
  peakLinear: number;
  gainApplied: number;
  gainDb: number;
};
export function trimAndCleanIr(
  fullAlignedChannels: Float64Array[] | Float32Array[],
  sampleRate: number,
  options?: {
    directPeakOffsetSamples?: number;
    preDelayMs?: number;
    irDurationSec?: number;
    tailFadeMs?: number;
    normalizeDbfs?: number;
  }
): TrimmedIrResult;
export function deconvolveSweep(
  recordedInput: Float32Array | Float32Array[] | Float64Array[],
  sweepParams: SweepOptions | GeneratedSweep,
  options?: DeconvolutionOptions
): DeconvolutionResult;

export interface EdcFit {
  rt60Sec: number;
  slopeDbPerSec: number;
  r2: number;
  startSec: number;
  endSec: number;
}

export interface OctaveBandRt60 {
  centerHz: number;
  label: string;
  rt60Sec: number | null;
  edtSec: number | null;
  t20Sec: number | null;
  t30Sec: number | null;
  method: "T20" | "T30" | "EDT" | "n/a";
  r2: number | null;
}

export interface ImpulseAnalysis {
  sampleRate: number;
  numChannels: number;
  directIndex: number;
  durationSec: number;
  edtSec: number | null;
  t20Sec: number | null;
  t30Sec: number | null;
  rt60Sec: number | null;
  d50Ratio: number;
  d50Pct: number;
  c80Db: number;
  fits: {
    edt: EdcFit | null;
    t20: EdcFit | null;
    t30: EdcFit | null;
  };
  octaveBands: OctaveBandRt60[];
  edcPlot: Array<{ tSec: number; db: number }>;
  waveformPlot: Array<{ tSec: number; min: number; max: number }>;
}

export const OCTAVE_BANDS_HZ: readonly number[];
export function filterOctaveBand(
  signal: Float32Array | Float64Array,
  centerHz: number,
  sampleRate: number
): Float64Array;
export function computeSchroederEdc(energy: Float64Array): {
  edcDb: Float64Array;
  totalEnergy: number;
};
export function fitEdcRegression(
  edcDb: Float64Array,
  sampleRate: number,
  upperDb: number,
  lowerDb: number
): EdcFit | null;
export function downsampleEdc(
  edcDb: Float64Array,
  sampleRate: number,
  points?: number
): Array<{ tSec: number; db: number }>;
export function downsampleWaveform(
  channels: Float32Array[] | Float64Array[],
  sampleRate: number,
  buckets?: number
): Array<{ tSec: number; min: number; max: number }>;
export function analyzeImpulseResponse(
  irInput: Float32Array | Float32Array[] | Float64Array[],
  sampleRate: number,
  options?: { directIndex?: number; edcPoints?: number; wavePoints?: number }
): ImpulseAnalysis;

export interface RoomDemoSpec {
  id: "wooden-live-room" | "tiled-stairwell";
  name: string;
  shortLabel: string;
  description: string;
  expectedLatencyMs: number;
  targetRt60Sec: number;
  sweepParams: Required<SweepOptions>;
  recommendedIrDurationSec: number;
}

export interface RoomSweepDemo {
  id: "wooden-live-room" | "tiled-stairwell";
  name: string;
  shortLabel: string;
  description: string;
  sampleRate: number;
  numChannels: number;
  recordedChannels: Float32Array[];
  sweepParams: NormalizedSweepParams;
  expectedLatencyMs: number;
  expectedLatencySamples: number;
  targetRt60Sec: number;
  recommendedIrDurationSec: number;
}

export interface DryLoopSpec {
  id: "snare-rimshot" | "guitar-arpeggio" | "claps-percussion";
  name: string;
  durationSec: number;
  description: string;
}

export interface DryAuditionLoop {
  id: "snare-rimshot" | "guitar-arpeggio" | "claps-percussion";
  name: string;
  description: string;
  sampleRate: number;
  numChannels: number;
  durationSec: number;
  channels: Float32Array[];
}

export const ROOM_DEMO_SPECS: readonly RoomDemoSpec[];
export const DRY_AUDITION_LOOPS: readonly DryLoopSpec[];
export function generateRoomSweepDemo(
  scenarioId?: "wooden-live-room" | "tiled-stairwell"
): RoomSweepDemo;
export function generateDryAuditionLoop(
  loopId?: "snare-rimshot" | "guitar-arpeggio" | "claps-percussion",
  sampleRate?: number
): DryAuditionLoop;
