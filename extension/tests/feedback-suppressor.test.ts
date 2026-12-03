import { describe, expect, it } from 'vitest';
import {
  FeedbackDetector,
  NOTCH_COUNT,
  NOTCH_MAX_CUT_DB,
  NotchAllocator,
} from '../src/feedback-suppressor';

const SAMPLE_RATE = 48000;
const FFT_SIZE = 2048;

function spectrum(peaks: Record<number, number>): Float32Array {
  const data = new Float32Array(FFT_SIZE / 2).fill(-100);
  for (const [bin, db] of Object.entries(peaks)) {
    data[Number(bin)] = db;
  }
  return data;
}

function run(frames: (index: number) => Float32Array): number | null {
  const detector = new FeedbackDetector({ sampleRate: SAMPLE_RATE, fftSize: FFT_SIZE });
  for (let i = 0; i <= 12; i += 1) {
    const found = detector.process(frames(i), i * 50);
    if (found !== null) {
      return found;
    }
  }
  return null;
}

describe('FeedbackDetector', () => {
  it('confirms a stable lone peak', () => {
    expect(run(() => spectrum({ 100: -20 }))).toBeCloseTo((100 * SAMPLE_RATE) / FFT_SIZE, 1);
  });

  it('ignores voice-like harmonics, moving pitch, quiet and broad peaks', () => {
    expect(run(() => spectrum({ 40: -20, 80: -30, 120: -35 }))).toBeNull();
    expect(run((i) => spectrum({ [100 + i * 3]: -20 }))).toBeNull();
    expect(run(() => spectrum({ 100: -60 }))).toBeNull();
    const broad: Record<number, number> = {};
    for (let bin = 90; bin <= 110; bin += 1) {
      broad[bin] = bin === 100 ? -20 : -24;
    }
    expect(run(() => spectrum(broad))).toBeNull();
  });
});

describe('NotchAllocator', () => {
  it('deepens repeats, reuses the quietest notch when full and releases gradually', () => {
    const allocator = new NotchAllocator();
    expect(allocator.add(1000, 0).gainDb).toBe(-12);
    expect(allocator.add(1010, 10).gainDb).toBe(-15);
    expect(allocator.add(1000, 20).gainDb).toBe(NOTCH_MAX_CUT_DB);
    expect(allocator.add(1000, 30).gainDb).toBe(NOTCH_MAX_CUT_DB);

    for (let i = 1; i < NOTCH_COUNT; i += 1) {
      allocator.add(1000 + i * 500, 100 + i);
    }
    expect(allocator.add(7000, 200).index).toBe(0);

    expect(allocator.release(1000)).toEqual([]);
    for (let now = 70_000; now <= 100_000; now += 5_000) {
      allocator.release(now);
    }
    expect(allocator.activeFrequencies()).toEqual([]);
  });
});
