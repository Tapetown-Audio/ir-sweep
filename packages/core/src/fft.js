/**
 * Pure JavaScript radix-2 Cooley-Tukey FFT / IFFT and zero-padded linear convolution.
 * Zero dependencies, IEEE-754 Float64 internal precision for high-dynamic-range
 * impulse response deconvolution.
 */

const twiddleCache = new Map();

function getTwiddles(n) {
  const cached = twiddleCache.get(n);
  if (cached) return cached;
  const half = n >>> 1;
  const cos = new Float64Array(half);
  const sin = new Float64Array(half);
  const factor = (-2 * Math.PI) / n;
  for (let i = 0; i < half; i++) {
    const angle = factor * i;
    cos[i] = Math.cos(angle);
    sin[i] = Math.sin(angle);
  }
  const entry = { cos, sin };
  if (twiddleCache.size >= 6) {
    const oldestKey = twiddleCache.keys().next().value;
    twiddleCache.delete(oldestKey);
  }
  twiddleCache.set(n, entry);
  return entry;
}

/**
 * Returns the smallest power of two >= n.
 * @param {number} n
 * @returns {number}
 */
export function nextPow2(n) {
  if (n <= 1) return 1;
  let p = 1;
  while (p < n) p *= 2;
  return p;
}

/**
 * In-place radix-2 Cooley-Tukey complex FFT.
 * @param {Float64Array} re
 * @param {Float64Array} im
 */
export function fft(re, im) {
  const n = re.length;
  if (n <= 1) return;
  if ((n & (n - 1)) !== 0) {
    throw new Error(`FFT length must be a power of 2, got ${n}`);
  }
  if (im.length !== n) {
    throw new Error("Real and imaginary buffers must have identical length");
  }

  // Bit-reversal permutation
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >>> 1;
    for (; (j & bit) !== 0; bit >>>= 1) {
      j ^= bit;
    }
    j ^= bit;
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }

  const { cos, sin } = getTwiddles(n);

  for (let size = 2; size <= n; size <<= 1) {
    const halfSize = size >>> 1;
    const tableStep = n / size;
    for (let i = 0; i < n; i += size) {
      for (let j = 0, k = 0; j < halfSize; j++, k += tableStep) {
        const idxEven = i + j;
        const idxOdd = idxEven + halfSize;
        const wr = cos[k];
        const wi = sin[k];
        const or = re[idxOdd];
        const oi = im[idxOdd];
        const tr = or * wr - oi * wi;
        const ti = or * wi + oi * wr;
        re[idxOdd] = re[idxEven] - tr;
        im[idxOdd] = im[idxEven] - ti;
        re[idxEven] += tr;
        im[idxEven] += ti;
      }
    }
  }
}

/**
 * In-place radix-2 Cooley-Tukey complex IFFT (normalized by 1 / N).
 * @param {Float64Array} re
 * @param {Float64Array} im
 */
export function ifft(re, im) {
  const n = re.length;
  if (n <= 1) return;
  for (let i = 0; i < n; i++) {
    im[i] = -im[i];
  }
  fft(re, im);
  const invN = 1 / n;
  for (let i = 0; i < n; i++) {
    re[i] *= invN;
    im[i] = -im[i] * invN;
  }
}

/**
 * Forward FFT of a real-valued sequence, zero-padded to fftSize (default: nextPow2(length)).
 * @param {Float32Array | Float64Array | number[]} realInput
 * @param {number} [fftSize]
 * @returns {{ re: Float64Array, im: Float64Array, size: number }}
 */
export function rfft(realInput, fftSize) {
  const size = fftSize ? nextPow2(Math.max(fftSize, realInput.length)) : nextPow2(realInput.length);
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  for (let i = 0; i < realInput.length; i++) {
    re[i] = realInput[i];
  }
  fft(re, im);
  return { re, im, size };
}

/**
 * Inverse FFT returning the real part as a Float64Array.
 * Does not mutate inputs.
 * @param {Float64Array} reIn
 * @param {Float64Array} imIn
 * @returns {Float64Array}
 */
export function irfft(reIn, imIn) {
  const re = new Float64Array(reIn);
  const im = new Float64Array(imIn);
  ifft(re, im);
  return re;
}

/**
 * Exact zero-padded linear convolution of two real sequences via radix-2 FFT.
 * Output length is a.length + b.length - 1.
 *
 * @param {Float32Array | Float64Array | number[]} a
 * @param {Float32Array | Float64Array | number[]} b
 * @returns {Float64Array}
 */
export function convolveLinear(a, b) {
  if (!a || !b || a.length === 0 || b.length === 0) {
    return new Float64Array(0);
  }
  const outLen = a.length + b.length - 1;
  const n = nextPow2(outLen);

  const reA = new Float64Array(n);
  const imA = new Float64Array(n);
  for (let i = 0; i < a.length; i++) reA[i] = a[i];

  const reB = new Float64Array(n);
  const imB = new Float64Array(n);
  for (let i = 0; i < b.length; i++) reB[i] = b[i];

  fft(reA, imA);
  fft(reB, imB);

  for (let i = 0; i < n; i++) {
    const ar = reA[i];
    const ai = imA[i];
    const br = reB[i];
    const bi = imB[i];
    reA[i] = ar * br - ai * bi;
    imA[i] = ar * bi + ai * br;
  }

  ifft(reA, imA);
  return reA.subarray(0, outLen);
}
