# ir-sweep (IR Sweep Lab)

An impulse response is a recording of how a room, spring reverb or speaker cabinet answers a sound, and a convolution reverb can put any track through it. Use it at [ir.tapetownstudio.com](https://ir.tapetownstudio.com/).

Zero-dependency Angelo Farina **Exponential Sine Sweep (ESS)** impulse response generator, FFT deconvolver, ISO 3382 Schroeder RT60 decay analyzer, Web Audio `ConvolverNode` auditioner, and normalized 24-bit WAV IR exporter (`@tapetown-audio/ir-sweep`).

- **Live Workbench:** [ir.tapetownstudio.com](https://ir.tapetownstudio.com/)
- **License:** MIT
- **Built by:** [Tapetown Studio](https://www.tapetownstudio.com/) (Rasmus Bredvig, producer and mixing engineer; Gustav Scheel, mixing and mastering engineer)

## Features

- **Angelo Farina (2000) ESS Stimulus & Inverse Filter (`src/ess.js`):**
  - Exact phase `phi(t) = 2 * pi * f1 * L * (exp(t / L) - 1)` where `L = T / ln(f2 / f1)`.
  - Half-Hann edge fades, configurable sample rate (44.1 / 48 / 88.2 / 96 kHz), duration, frequency span, level, pre-sweep silence, and post-sweep decay tail.
  - Analytical `-6 dB/octave` time-reversed inverse filter normalized so `max(|conv(sweep, inverse)|) === 1.0`.
- **Float64 Radix-2 FFT Deconvolution (`src/fft.js`, `src/deconvolve.js`):**
  - Zero-padded linear convolution in IEEE-754 double precision for mono or stereo sweeps.
  - Separates the causal linear impulse response (`t >= 0`) from pre-peak harmonic distortion impulses (`t = -L * ln(k) < 0`).
  - Auto-detects direct-sound peak and hardware/propagation latency, trims pre-peak distortion with a configurable `0.5 ms` or `0 ms` margin, applies a raised-cosine tail fade-out, and peak-normalizes to `-1.0 dBFS`.
- **ISO 3382 Schroeder RT60 & 6-Band Octave Analysis (`src/rt60.js`):**
  - Computes backward-integrated Energy Decay Curve (EDC), **EDT** (`0 to -10 dB` x 6), **T20** (`-5 to -25 dB` x 3), **T30** (`-5 to -35 dB` x 2), **D50** (`0..50 ms` energy share), and **C80** (`0..80 ms` vs `80 ms..inf` in dB).
  - 6-band octave RT60 (`125 Hz`, `250 Hz`, `500 Hz`, `1 kHz`, `2 kHz`, `4 kHz`) via 2nd-order Butterworth octave bandpass filtering.
- **WAV Reader & 24-Bit Exporter (`src/wav.js`):**
  - Reads 16/24/32-bit PCM, 32/64-bit IEEE float, `WAVE_FORMAT_EXTENSIBLE`, BWF, and RF64 WAV files.
  - Encodes standard uncompressed 24-bit PCM (default), 16-bit PCM, 32-bit PCM, or 32-bit float WAV files ready for DAW convolution reverbs and hardware IR loaders.
- **Deterministic Demos & Dry Loops (`src/demo.js`):**
  - Two realistic synthetic stereo room sweep recordings (Wooden Live Room ~0.85 s RT60 with +18.0 ms latency; Tiled Stairwell ~1.9 s RT60 with +24.5 ms latency) processed through the full deconvolution pipeline.
  - Three dry stereo audition loops (Dry Snare Hit & Rimshot, Dry Plucked Guitar Chord Arpeggio, Dry Claps & Percussion Groove).

## Library Usage (`@tapetown-audio/ir-sweep`)

```js
import {
  generateExponentialSweep,
  deconvolveSweep,
  analyzeImpulseResponse,
  encodeWav,
} from "@tapetown-audio/ir-sweep";

const stimulus = generateExponentialSweep({
  sampleRate: 48000,
  durationSec: 5,
  fStartHz: 20,
  fEndHz: 20000,
  levelDbfs: -6,
  leadInSec: 0.25,
  tailSilenceSec: 1.5,
});

// Export stimulus WAV to play in a room, stairwell, spring tank, or guitar cab:
const sweepWavBuffer = encodeWav([stimulus.sweep], stimulus.sampleRate, { bitDepth: 24 });

// Later, deconvolve recorded mono or stereo channels:
const result = deconvolveSweep(recordedChannels, stimulus.params, {
  preDelayMs: 0.5,
  irDurationSec: 2.5,
  normalizeDbfs: -1.0,
});

const metrics = analyzeImpulseResponse(result.irChannels, result.sampleRate);
console.log({
  latencyMs: result.detectedLatencyMs,
  edt: metrics.edtSec,
  t20: metrics.t20Sec,
  t30: metrics.t30Sec,
  c80Db: metrics.c80Db,
  d50Pct: metrics.d50Pct,
});

// Export normalized 24-bit PCM WAV impulse response:
const irWavBuffer = encodeWav(result.irChannels, result.sampleRate, { bitDepth: 24 });
```

## Development & Tests

```bash
# Sync packages/core/src -> site/public/core
npm run build

# Run zero-dependency Node test suite
npm test

# Serve static site locally
npm run dev
```

## About Tapetown Studio

Built at [Tapetown Studio](https://www.tapetownstudio.com/): mix studio in central Aarhus (open and operating), recording studio on Djursland, and [The Reserve](https://thereserve.dk/) at Friland on Djursland inside Mols Bjerge National Park (about 30 minutes from Aarhus, under 10 minutes from Aarhus Airport), opening in 2027. Mastering is handled in-house (Gustav Scheel), and with Emil Thomsen at ET Mastering.
