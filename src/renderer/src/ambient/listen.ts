// A style like a song (docs/ambient-music.md, "A style like a song"): the
// window decodes a song the person picks, hears its tempo and whether its key
// is major or minor, and drops it. The song never plays, nothing of it is
// kept, and the first mate writes the style from the words alone. The key's
// home note is heard but not named: the composer only moves a style up or
// down by it, and its name differs by language (B is H in German).

export type Heard = { bpm: number; minor: boolean };

/** Enough for a song's beat and notes; a ten-minute song decodes to about 26 MB a channel. */
export const HEARING_RATE = 11_025;
/** A bigger file is refused before it is read: decoding holds all of it at once. */
export const LARGEST_SONG = 64 * 1024 * 1024;
/** At most this much from the song's middle is heard; less than this is too little to hear. */
const HEARD_SECONDS = 60;
const SHORTEST_SECONDS = 6;

// The beat is read from how much the sound changes, 86 times a second.
const ONSET_SIZE = 1024;
const ONSET_HOP = 128;
// Notes are read 2.7 Hz apart, two readings to a semitone even at 100 Hz.
const NOTE_SIZE = 4096;
const NOTE_HOP = 2048;
const LOWEST_NOTE_HZ = 100;
const HIGHEST_NOTE_HZ = 2_000;
const SLOWEST_BPM = 40;
const FASTEST_BPM = 200;
// Half and double a tempo both repeat; a tempo nearer this is the likelier
// one, falling off by an octave's distance (librosa's beat tracker's prior).
const LIKELIEST_BPM = 120;

// Krumhansl and Kessler's key profiles: how strongly each of the twelve notes,
// counted up from the home note, belongs to a major or a minor key.
const MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

/** A song's tempo and its key's mode from its samples, one channel; null when it is too short or silent. */
export function hear(samples: Float32Array, rate: number): Heard | null {
  const heard = Math.min(samples.length, Math.round(HEARD_SECONDS * rate));
  if (heard < SHORTEST_SECONDS * rate) return null;
  const from = Math.floor((samples.length - heard) / 2);
  const middle = samples.subarray(from, from + heard);
  const bpm = tempo(middle, rate);
  const minor = minorKey(middle, rate);
  if (bpm === null || minor === null) return null;
  return { bpm, minor };
}

/** Decodes a picked file at the hearing rate and hears it; null when it cannot be decoded or heard. */
export async function hearFile(file: Blob): Promise<Heard | null> {
  if (file.size > LARGEST_SONG) return null;
  const ctx = new OfflineAudioContext(1, 1, HEARING_RATE);
  let decoded: AudioBuffer;
  try {
    decoded = await ctx.decodeAudioData(await file.arrayBuffer());
  } catch {
    return null;
  }
  const mono = new Float32Array(decoded.length);
  for (let channel = 0; channel < decoded.numberOfChannels; channel += 1) {
    const data = decoded.getChannelData(channel);
    for (let i = 0; i < mono.length; i += 1)
      mono[i] = (mono[i] ?? 0) + (data[i] ?? 0) / decoded.numberOfChannels;
  }
  return hear(mono, decoded.sampleRate);
}

function tempo(samples: Float32Array, rate: number): number | null {
  const change = onsets(samples);
  const perSecond = rate / ONSET_HOP;
  // Each lag's agreement, with the mean taken out, so only repeats count.
  const mean = change.reduce((sum, x) => sum + x, 0) / change.length;
  if (mean <= 0) return null;
  const centred = change.map((x) => x - mean);
  const shortest = Math.floor((60 * perSecond) / FASTEST_BPM);
  const longest = Math.ceil((60 * perSecond) / SLOWEST_BPM);
  const agreement = new Float64Array(longest + 2);
  for (let lag = shortest - 1; lag <= longest + 1; lag += 1) {
    let sum = 0;
    for (let t = 0; t + lag < centred.length; t += 1)
      sum += (centred[t] ?? 0) * (centred[t + lag] ?? 0);
    agreement[lag] = sum / (centred.length - lag);
  }
  let best = -1;
  let bestScore = 0;
  for (let lag = shortest; lag <= longest; lag += 1) {
    const bpm = (60 * perSecond) / lag;
    const score = (agreement[lag] ?? 0) * Math.exp(-0.5 * Math.log2(bpm / LIKELIEST_BPM) ** 2);
    if (score > bestScore) {
      bestScore = score;
      best = lag;
    }
  }
  if (best < 0) return null;
  // The peak between whole lags, from the parabola through it and its neighbours.
  const [a, b, c] = [agreement[best - 1] ?? 0, agreement[best] ?? 0, agreement[best + 1] ?? 0];
  const bend = a - 2 * b + c;
  const lag = bend < 0 ? best + (0.5 * (a - c)) / bend : best;
  return Math.round((60 * perSecond) / lag);
}

/** How much the sound grows from one moment to the next, the louder notes counted less. */
function onsets(samples: Float32Array): number[] {
  const change: number[] = [];
  let before: Float64Array | null = null;
  spectra(samples, ONSET_SIZE, ONSET_HOP, (magnitude) => {
    const now = magnitude.map((x) => Math.log1p(100 * x));
    let grew = 0;
    if (before)
      for (let k = 0; k < now.length; k += 1) grew += Math.max(0, (now[k] ?? 0) - (before[k] ?? 0));
    change.push(grew);
    before = now;
  });
  return change.slice(1);
}

/** Whether the key that best fits the notes heard is minor, over all twelve home notes. */
function minorKey(samples: Float32Array, rate: number): boolean | null {
  const notes = new Float64Array(12);
  const binHz = rate / NOTE_SIZE;
  const lowest = Math.ceil(LOWEST_NOTE_HZ / binHz);
  const highest = Math.min(NOTE_SIZE / 2 - 1, Math.floor(HIGHEST_NOTE_HZ / binHz));
  spectra(samples, NOTE_SIZE, NOTE_HOP, (magnitude) => {
    // Only a bin louder than both neighbours is a note; the rest is its spill.
    // A note counts by the square root of how loud it is, so a quieter tune
    // still counts beside a loud bass: counted by loudness itself, Tavern
    // embers' notes fit its relative major, C, better than its own A minor.
    for (let k = lowest; k <= highest; k += 1) {
      const x = magnitude[k] ?? 0;
      if (x <= (magnitude[k - 1] ?? 0) || x < (magnitude[k + 1] ?? 0)) continue;
      const midi = 69 + 12 * Math.log2((k * binHz) / 440);
      const note = ((Math.round(midi) % 12) + 12) % 12;
      notes[note] = (notes[note] ?? 0) + Math.sqrt(x);
    }
  });
  if (notes.every((x) => x === 0)) return null;
  let best = { minor: false, fit: Number.NEGATIVE_INFINITY };
  for (let tonic = 0; tonic < 12; tonic += 1) {
    const heard = Array.from({ length: 12 }, (_, step) => notes[(tonic + step) % 12] ?? 0);
    for (const [profile, minor] of [
      [MAJOR, false],
      [MINOR, true],
    ] as const) {
      const fit = correlation(heard, profile);
      if (fit > best.fit) best = { minor, fit };
    }
  }
  return best.minor;
}

function correlation(a: readonly number[], b: readonly number[]): number {
  const meanA = a.reduce((sum, x) => sum + x, 0) / a.length;
  const meanB = b.reduce((sum, x) => sum + x, 0) / b.length;
  let both = 0;
  let onlyA = 0;
  let onlyB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = (a[i] ?? 0) - meanA;
    const y = (b[i] ?? 0) - meanB;
    both += x * y;
    onlyA += x * x;
    onlyB += y * y;
  }
  return both / Math.sqrt(onlyA * onlyB || 1);
}

/** Each Hann-windowed frame's magnitudes, bin 0 to half the size. */
function spectra(
  samples: Float32Array,
  size: number,
  hop: number,
  each: (magnitude: Float64Array) => void,
): void {
  const window = Float64Array.from(
    { length: size },
    (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size),
  );
  const turns = twiddles(size);
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  const magnitude = new Float64Array(size / 2 + 1);
  for (let start = 0; start + size <= samples.length; start += hop) {
    for (let i = 0; i < size; i += 1) {
      re[i] = (samples[start + i] ?? 0) * (window[i] ?? 0);
      im[i] = 0;
    }
    fft(re, im, turns);
    for (let k = 0; k <= size / 2; k += 1) magnitude[k] = Math.hypot(re[k] ?? 0, im[k] ?? 0) / size;
    each(magnitude);
  }
}

function twiddles(size: number): { cos: Float64Array; sin: Float64Array } {
  const half = size / 2;
  return {
    cos: Float64Array.from({ length: half }, (_, k) => Math.cos((-2 * Math.PI * k) / size)),
    sin: Float64Array.from({ length: half }, (_, k) => Math.sin((-2 * Math.PI * k) / size)),
  };
}

/** An in-place radix-2 transform; the size is a power of two. */
function fft(
  re: Float64Array,
  im: Float64Array,
  turns: { cos: Float64Array; sin: Float64Array },
): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i += 1) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j] ?? 0, re[i] ?? 0];
      [im[i], im[j]] = [im[j] ?? 0, im[i] ?? 0];
    }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const stride = n / size;
    for (let start = 0; start < n; start += size) {
      for (let k = 0; k < half; k += 1) {
        const wr = turns.cos[k * stride] ?? 1;
        const wi = turns.sin[k * stride] ?? 0;
        const i = start + k;
        const j = i + half;
        const tr = wr * (re[j] ?? 0) - wi * (im[j] ?? 0);
        const ti = wr * (im[j] ?? 0) + wi * (re[j] ?? 0);
        re[j] = (re[i] ?? 0) - tr;
        im[j] = (im[i] ?? 0) - ti;
        re[i] = (re[i] ?? 0) + tr;
        im[i] = (im[i] ?? 0) + ti;
      }
    }
  }
}
