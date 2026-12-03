/**
 * Adaptive acoustic feedback (howling) suppression.
 *
 * A howl shows up as one narrow, strong and very stable spectral peak without the
 * harmonic series a voice has. Once such a peak persists, a narrow peaking filter
 * cuts it. Biquad filters add no buffering delay.
 */

export interface FeedbackDetectorOptions {
  sampleRate: number;
  fftSize: number;
  minLevelDb?: number;
  prominenceDb?: number;
  narrownessDb?: number;
  harmonicRangeDb?: number;
  persistMs?: number;
  maxGapMs?: number;
  minHz?: number;
  maxHz?: number;
}

interface FeedbackCandidate {
  bin: number;
  firstSeenMs: number;
  lastSeenMs: number;
}

const NARROWNESS_OFFSET_BINS = 6;
const HARMONIC_SEARCH_BINS = 2;

export class FeedbackDetector {
  private readonly binHz: number;
  private readonly minLevelDb: number;
  private readonly prominenceDb: number;
  private readonly narrownessDb: number;
  private readonly harmonicRangeDb: number;
  private readonly persistMs: number;
  private readonly maxGapMs: number;
  private readonly minHz: number;
  private readonly maxHz: number;
  private candidate: FeedbackCandidate | null = null;

  constructor(options: FeedbackDetectorOptions) {
    this.binHz = options.sampleRate / options.fftSize;
    this.minLevelDb = options.minLevelDb ?? -45;
    this.prominenceDb = options.prominenceDb ?? 25;
    this.narrownessDb = options.narrownessDb ?? 15;
    this.harmonicRangeDb = options.harmonicRangeDb ?? 30;
    this.persistMs = options.persistMs ?? 400;
    this.maxGapMs = options.maxGapMs ?? 150;
    this.minHz = options.minHz ?? 150;
    this.maxHz = options.maxHz ?? 8000;
  }

  /** Returns the howl frequency in Hz once it has persisted long enough, otherwise null. */
  public process(spectrumDb: Float32Array, nowMs: number): number | null {
    const bin = this.findHowlBin(spectrumDb);
    if (bin === null) {
      if (this.candidate && nowMs - this.candidate.lastSeenMs > this.maxGapMs) {
        this.candidate = null;
      }
      return null;
    }

    const current = this.candidate;
    if (
      !current ||
      Math.abs(bin - current.bin) > 1 ||
      nowMs - current.lastSeenMs > this.maxGapMs
    ) {
      this.candidate = { bin, firstSeenMs: nowMs, lastSeenMs: nowMs };
      return null;
    }

    current.lastSeenMs = nowMs;
    if (nowMs - current.firstSeenMs < this.persistMs) {
      return null;
    }

    this.candidate = null;
    return this.interpolateHz(spectrumDb, bin);
  }

  public reset(): void {
    this.candidate = null;
  }

  private findHowlBin(spectrumDb: Float32Array): number | null {
    const first = Math.max(NARROWNESS_OFFSET_BINS, Math.floor(this.minHz / this.binHz));
    const last = Math.min(
      spectrumDb.length - 1 - NARROWNESS_OFFSET_BINS,
      Math.ceil(this.maxHz / this.binHz),
    );

    let peakBin = -1;
    let peakDb = -Infinity;
    let sumDb = 0;
    let count = 0;
    for (let i = first; i <= last; i += 1) {
      const db = Math.max(-120, spectrumDb[i] ?? -120);
      sumDb += db;
      count += 1;
      if (db > peakDb) {
        peakDb = db;
        peakBin = i;
      }
    }

    if (peakBin < 0 || peakDb < this.minLevelDb || peakDb - sumDb / count < this.prominenceDb) {
      return null;
    }

    const shoulderDb = Math.max(
      spectrumDb[peakBin - NARROWNESS_OFFSET_BINS] ?? -120,
      spectrumDb[peakBin + NARROWNESS_OFFSET_BINS] ?? -120,
    );
    if (peakDb - shoulderDb < this.narrownessDb) {
      return null;
    }

    // Voices carry strong partials at related frequencies; a howl does not
    for (const ratio of [1 / 3, 1 / 2, 2, 3]) {
      const center = Math.round(peakBin * ratio);
      if (center >= spectrumDb.length || center * this.binHz < 60) {
        continue;
      }
      for (let i = center - HARMONIC_SEARCH_BINS; i <= center + HARMONIC_SEARCH_BINS; i += 1) {
        const db = spectrumDb[i];
        if (db !== undefined && db > peakDb - this.harmonicRangeDb) {
          return null;
        }
      }
    }

    return peakBin;
  }

  private interpolateHz(spectrumDb: Float32Array, bin: number): number {
    const left = spectrumDb[bin - 1] ?? -120;
    const mid = spectrumDb[bin] ?? -120;
    const right = spectrumDb[bin + 1] ?? -120;
    const denominator = left - 2 * mid + right;
    const offset = denominator === 0 ? 0 : (0.5 * (left - right)) / denominator;
    return (bin + Math.max(-0.5, Math.min(0.5, offset))) * this.binHz;
  }
}

export interface NotchAssignment {
  index: number;
  frequencyHz: number;
  gainDb: number;
}

interface NotchSlot {
  frequencyHz: number;
  gainDb: number;
  lastHitMs: number;
  lastReleaseMs: number;
}

export const NOTCH_COUNT = 6;
export const NOTCH_Q = 30;
export const NOTCH_INITIAL_GAIN_DB = -12;
export const NOTCH_MAX_CUT_DB = -18;
const NOTCH_DEEPEN_STEP_DB = 3;
const NOTCH_HOLD_MS = 60_000;
const NOTCH_RELEASE_INTERVAL_MS = 5_000;
const SAME_FREQUENCY_TOLERANCE = 0.03;

/** Decides which of the fixed notch filters cuts which frequency, and how deeply. */
export class NotchAllocator {
  private slots: Array<NotchSlot | null> = new Array<NotchSlot | null>(NOTCH_COUNT).fill(null);

  public add(frequencyHz: number, nowMs: number): NotchAssignment {
    let index = this.slots.findIndex(
      (slot) =>
        slot !== null &&
        Math.abs(slot.frequencyHz - frequencyHz) / slot.frequencyHz <= SAME_FREQUENCY_TOLERANCE,
    );
    const existing = index >= 0 ? this.slots[index] : null;

    if (index < 0) {
      index = this.slots.indexOf(null);
    }
    if (index < 0) {
      // Reuse the notch that has been quiet the longest
      index = this.slots.reduce(
        (oldest, slot, i) => (slot!.lastHitMs < this.slots[oldest]!.lastHitMs ? i : oldest),
        0,
      );
    }

    const gainDb = existing
      ? Math.max(NOTCH_MAX_CUT_DB, existing.gainDb - NOTCH_DEEPEN_STEP_DB)
      : NOTCH_INITIAL_GAIN_DB;
    this.slots[index] = { frequencyHz, gainDb, lastHitMs: nowMs, lastReleaseMs: nowMs };
    return { index, frequencyHz, gainDb };
  }

  /** Gradually lifts notches that have not been needed for a while. */
  public release(nowMs: number): NotchAssignment[] {
    const changes: NotchAssignment[] = [];
    this.slots.forEach((slot, index) => {
      if (
        !slot ||
        nowMs - slot.lastHitMs < NOTCH_HOLD_MS ||
        nowMs - slot.lastReleaseMs < NOTCH_RELEASE_INTERVAL_MS
      ) {
        return;
      }
      slot.lastReleaseMs = nowMs;
      slot.gainDb = Math.min(0, slot.gainDb + NOTCH_DEEPEN_STEP_DB);
      changes.push({ index, frequencyHz: slot.frequencyHz, gainDb: slot.gainDb });
      if (slot.gainDb === 0) {
        this.slots[index] = null;
      }
    });
    return changes;
  }

  public activeFrequencies(): number[] {
    return this.slots
      .filter((slot): slot is NotchSlot => slot !== null)
      .map((slot) => Math.round(slot.frequencyHz));
  }

  public clear(): void {
    this.slots.fill(null);
  }
}
