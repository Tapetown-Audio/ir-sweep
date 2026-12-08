/**
 * ISO 3382 Schroeder Backward-Integration Energy Decay Curve (EDC),
 * Reverberation Time (EDT, T20, T30), Speech Definition (D50), Music Clarity (C80),
 * and 6-Band Octave RT60 Analyzer (125 Hz - 4 kHz).
 */

export const OCTAVE_BANDS_HZ = Object.freeze([125, 250, 500, 1000, 2000, 4000]);

function designButterworthHPF(fc, sampleRate) {
  const w0 = (2 * Math.PI * fc) / sampleRate;
  const cosW = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * Math.SQRT1_2);
  const a0 = 1 + alpha;
  return {
    b0: (1 + cosW) / (2 * a0),
    b1: -(1 + cosW) / a0,
    b2: (1 + cosW) / (2 * a0),
    a1: (-2 * cosW) / a0,
    a2: (1 - alpha) / a0,
  };
}

function designButterworthLPF(fc, sampleRate) {
  const w0 = (2 * Math.PI * fc) / sampleRate;
  const cosW = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * Math.SQRT1_2);
  const a0 = 1 + alpha;
  return {
    b0: (1 - cosW) / (2 * a0),
    b1: (1 - cosW) / a0,
    b2: (1 - cosW) / (2 * a0),
    a1: (-2 * cosW) / a0,
    a2: (1 - alpha) / a0,
  };
}

function runBiquad(input, c) {
  const out = new Float64Array(input.length);
  const { b0, b1, b2, a1, a2 } = c;
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < input.length; i++) {
    const x0 = input[i];
    const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    out[i] = y0;
    x2 = x1;
    x1 = x0;
    y2 = y1;
    y1 = y0;
  }
  return out;
}

/**
 * 2nd-order Butterworth octave bandpass filter (cascaded HPF at fc/sqrt(2) + LPF at fc*sqrt(2)).
 *
 * @param {Float32Array | Float64Array} signal
 * @param {number} centerHz
 * @param {number} sampleRate
 * @returns {Float64Array}
 */
export function filterOctaveBand(signal, centerHz, sampleRate) {
  const fLow = Math.max(10, centerHz / Math.SQRT2);
  const fHigh = Math.min(sampleRate * 0.48, centerHz * Math.SQRT2);
  const hpf = designButterworthHPF(fLow, sampleRate);
  const lpf = designButterworthLPF(fHigh, sampleRate);
  const stage1 = runBiquad(signal, hpf);
  return runBiquad(stage1, lpf);
}

/**
 * Computes Schroeder backward-integrated Energy Decay Curve in dB (0 dB at start).
 *
 * @param {Float64Array} energy
 * @returns {{ edcDb: Float64Array, totalEnergy: number }}
 */
export function computeSchroederEdc(energy) {
  const n = energy.length;
  const cum = new Float64Array(n);
  if (n === 0) {
    return { edcDb: new Float64Array(0), totalEnergy: 0 };
  }
  let acc = 0;
  for (let i = n - 1; i >= 0; i--) {
    acc += energy[i];
    cum[i] = acc;
  }
  const totalEnergy = cum[0];
  const edcDb = new Float64Array(n);
  if (totalEnergy <= 1e-24) {
    edcDb.fill(-120);
    return { edcDb, totalEnergy: 0 };
  }
  const invTotal = 1 / totalEnergy;
  for (let i = 0; i < n; i++) {
    const ratio = cum[i] * invTotal;
    edcDb[i] = ratio > 1e-12 ? 10 * Math.log10(ratio) : -120;
  }
  return { edcDb, totalEnergy };
}

/**
 * Performs ordinary least-squares linear regression on edcDb between upperDb and lowerDb
 * and extrapolates reverberation time for a -60 dB decay.
 *
 * @param {Float64Array} edcDb
 * @param {number} sampleRate
 * @param {number} upperDb e.g. 0 or -5
 * @param {number} lowerDb e.g. -10, -25, or -35
 * @returns {{ rt60Sec: number, slopeDbPerSec: number, r2: number, startSec: number, endSec: number } | null}
 */
export function fitEdcRegression(edcDb, sampleRate, upperDb, lowerDb) {
  const n = edcDb.length;
  if (n < 8) return null;

  let iStart = -1;
  let iEnd = -1;

  if (upperDb >= 0) {
    iStart = 0;
  } else {
    for (let i = 0; i < n; i++) {
      if (edcDb[i] <= upperDb) {
        iStart = i;
        break;
      }
    }
  }
  if (iStart < 0) return null;

  for (let i = iStart + 1; i < n; i++) {
    if (edcDb[i] <= lowerDb) {
      iEnd = i;
      break;
    }
  }
  if (iEnd < 0 || iEnd - iStart < 4) return null;

  // Subsample stride for very long spans so regression stays O(1000) and numerically exact
  const countRaw = iEnd - iStart + 1;
  const stride = Math.max(1, Math.floor(countRaw / 2000));
  let count = 0;
  let sumT = 0;
  let sumY = 0;
  let sumTT = 0;
  let sumTY = 0;
  let sumYY = 0;

  for (let i = iStart; i <= iEnd; i += stride) {
    const t = i / sampleRate;
    const y = edcDb[i];
    sumT += t;
    sumY += y;
    sumTT += t * t;
    sumTY += t * y;
    sumYY += y * y;
    count++;
  }

  const denom = count * sumTT - sumT * sumT;
  if (denom <= 1e-18) return null;

  const slope = (count * sumTY - sumT * sumY) / denom;
  if (!Number.isFinite(slope) || slope >= -1e-6) return null;

  const rt60Sec = -60 / slope;
  const numR = count * sumTY - sumT * sumY;
  const denR = Math.sqrt(Math.max(0, denom * (count * sumYY - sumY * sumY)));
  const r = denR > 1e-18 ? numR / denR : 0;

  return {
    rt60Sec,
    slopeDbPerSec: slope,
    r2: r * r,
    startSec: iStart / sampleRate,
    endSec: iEnd / sampleRate,
  };
}

/**
 * Downsamples an EDC curve for crisp monochrome SVG plotting.
 *
 * @param {Float64Array} edcDb
 * @param {number} sampleRate
 * @param {number} [points=240]
 * @returns {Array<{ tSec: number, db: number }>}
 */
export function downsampleEdc(edcDb, sampleRate, points = 240) {
  const n = edcDb.length;
  if (n === 0) return [];
  const count = Math.min(points, n);
  const out = new Array(count);
  for (let i = 0; i < count; i++) {
    const idx = Math.min(n - 1, Math.round((i / Math.max(1, count - 1)) * (n - 1)));
    out[i] = {
      tSec: idx / sampleRate,
      db: Math.max(-65, Math.min(0, edcDb[idx])),
    };
  }
  return out;
}

/**
 * Downsamples an IR waveform into min/max peak buckets for crisp monochrome SVG plotting.
 *
 * @param {Float32Array[] | Float64Array[]} channels
 * @param {number} sampleRate
 * @param {number} [buckets=260]
 * @returns {Array<{ tSec: number, min: number, max: number }>}
 */
export function downsampleWaveform(channels, sampleRate, buckets = 260) {
  const n = channels[0]?.length ?? 0;
  if (n === 0) return [];
  const count = Math.min(buckets, n);
  const numChannels = channels.length;

  let peak = 0;
  for (let ch = 0; ch < numChannels; ch++) {
    const buf = channels[ch];
    for (let i = 0; i < n; i++) {
      const a = Math.abs(buf[i]);
      if (a > peak) peak = a;
    }
  }
  const invPeak = peak > 1e-12 ? 1 / peak : 1;

  const out = new Array(count);
  for (let b = 0; b < count; b++) {
    const start = Math.floor((b * n) / count);
    const end = Math.max(start + 1, Math.floor(((b + 1) * n) / count));
    let mn = 0;
    let mx = 0;
    for (let i = start; i < end; i++) {
      let s = 0;
      for (let ch = 0; ch < numChannels; ch++) s += channels[ch][i];
      s = (s / numChannels) * invPeak;
      if (s < mn) mn = s;
      if (s > mx) mx = s;
    }
    out[b] = {
      tSec: ((start + end) * 0.5) / sampleRate,
      min: mn,
      max: mx,
    };
  }
  return out;
}

/**
 * Full ISO 3382 Schroeder acoustic analysis of a mono or stereo impulse response.
 * Computes EDT, T20, T30, D50, C80, 6-band octave RT60 (125 Hz - 4 kHz),
 * and downsampled EDC & IR waveform plotting series.
 *
 * @param {Float32Array | Float32Array[] | Float64Array[]} irInput
 * @param {number} sampleRate
 * @param {{ directIndex?: number, edcPoints?: number, wavePoints?: number }} [options]
 */
export function analyzeImpulseResponse(irInput, sampleRate, options = {}) {
  const channels = Array.isArray(irInput) ? irInput : [irInput];
  if (channels.length === 0 || !channels[0] || channels[0].length === 0) {
    throw new Error("analyzeImpulseResponse requires non-empty IR channels");
  }
  const numChannels = channels.length;
  const totalLen = channels[0].length;

  // Locate direct sound arrival peak if not provided
  let directIndex = options.directIndex;
  if (!Number.isInteger(directIndex) || directIndex < 0 || directIndex >= totalLen) {
    let maxE = -1;
    directIndex = 0;
    // Search within the first 50 ms (or full IR if shorter) for direct-sound peak
    const searchLimit = Math.min(totalLen, Math.max(64, Math.round(0.05 * sampleRate)));
    for (let i = 0; i < searchLimit; i++) {
      let e = 0;
      for (let ch = 0; ch < numChannels; ch++) {
        const v = channels[ch][i];
        e += v * v;
      }
      if (e > maxE) {
        maxE = e;
        directIndex = i;
      }
    }
  }

  const tailLen = totalLen - directIndex;
  const energy = new Float64Array(tailLen);
  const invCh = 1 / numChannels;
  for (let i = 0; i < tailLen; i++) {
    let e = 0;
    for (let ch = 0; ch < numChannels; ch++) {
      const v = channels[ch][directIndex + i];
      e += v * v;
    }
    energy[i] = e * invCh;
  }

  const { edcDb, totalEnergy } = computeSchroederEdc(energy);
  const edtFit = fitEdcRegression(edcDb, sampleRate, 0, -10);
  const t20Fit = fitEdcRegression(edcDb, sampleRate, -5, -25);
  const t30Fit = fitEdcRegression(edcDb, sampleRate, -5, -35);

  // D50 (Definition: ratio of energy in first 50 ms to total energy)
  const idx50 = Math.min(tailLen, Math.round(0.05 * sampleRate));
  let e50 = 0;
  for (let i = 0; i < idx50; i++) e50 += energy[i];
  const d50Ratio = totalEnergy > 1e-24 ? e50 / totalEnergy : 0;
  const d50Pct = d50Ratio * 100;

  // C80 (Clarity: ratio of energy in 0..80 ms vs 80 ms..inf in dB)
  const idx80 = Math.min(tailLen, Math.round(0.08 * sampleRate));
  let e80Early = 0;
  let e80Late = 0;
  for (let i = 0; i < idx80; i++) e80Early += energy[i];
  for (let i = idx80; i < tailLen; i++) e80Late += energy[i];
  const c80Db =
    e80Late > 1e-24
      ? 10 * Math.log10(Math.max(e80Early, 1e-24) / e80Late)
      : e80Early > 0
      ? 40
      : 0;

  // 6-Band Octave RT60 (125, 250, 500, 1000, 2000, 4000 Hz)
  const octaveBands = OCTAVE_BANDS_HZ.map((centerHz) => {
    const bandEnergy = new Float64Array(tailLen);
    for (let ch = 0; ch < numChannels; ch++) {
      const slice = channels[ch].subarray(directIndex);
      const filtered = filterOctaveBand(slice, centerHz, sampleRate);
      for (let i = 0; i < tailLen; i++) {
        bandEnergy[i] += filtered[i] * filtered[i] * invCh;
      }
    }
    const bandSchroeder = computeSchroederEdc(bandEnergy);
    const bandEdt = fitEdcRegression(bandSchroeder.edcDb, sampleRate, 0, -10);
    const bandT20 = fitEdcRegression(bandSchroeder.edcDb, sampleRate, -5, -25);
    const bandT30 = fitEdcRegression(bandSchroeder.edcDb, sampleRate, -5, -35);

    const rt60Sec = bandT20?.rt60Sec ?? bandT30?.rt60Sec ?? bandEdt?.rt60Sec ?? null;
    const method = bandT20 ? "T20" : bandT30 ? "T30" : bandEdt ? "EDT" : "n/a";

    return {
      centerHz,
      label: centerHz >= 1000 ? `${centerHz / 1000} kHz` : `${centerHz} Hz`,
      rt60Sec,
      edtSec: bandEdt?.rt60Sec ?? null,
      t20Sec: bandT20?.rt60Sec ?? null,
      t30Sec: bandT30?.rt60Sec ?? null,
      method,
      r2: bandT20?.r2 ?? bandEdt?.r2 ?? null,
    };
  });

  const rt60Sec = t30Fit?.rt60Sec ?? t20Fit?.rt60Sec ?? edtFit?.rt60Sec ?? null;

  return {
    sampleRate,
    numChannels,
    directIndex,
    durationSec: tailLen / sampleRate,
    edtSec: edtFit?.rt60Sec ?? null,
    t20Sec: t20Fit?.rt60Sec ?? null,
    t30Sec: t30Fit?.rt60Sec ?? null,
    rt60Sec,
    d50Ratio,
    d50Pct,
    c80Db,
    fits: {
      edt: edtFit,
      t20: t20Fit,
      t30: t30Fit,
    },
    octaveBands,
    edcPlot: downsampleEdc(edcDb, sampleRate, options.edcPoints ?? 240),
    waveformPlot: downsampleWaveform(channels, sampleRate, options.wavePoints ?? 260),
  };
}
