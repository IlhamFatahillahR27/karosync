import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

interface Processor {
  port: { onmessage: ((event: { data: unknown }) => void) | null; postMessage(m: unknown): void };
  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
}

const SAMPLE_RATE = 48000;

function createProcessor(): { processor: Processor; reports: unknown[] } {
  const source = readFileSync(new URL('../public/worklets/noise-gate.js', import.meta.url), 'utf8');
  const reports: unknown[] = [];
  class FakeBase {
    public port = { onmessage: null, postMessage: (m: unknown) => reports.push(m) };
  }
  let registered: (new () => Processor) | null = null;
  new Function('AudioWorkletProcessor', 'registerProcessor', 'sampleRate', source)(
    FakeBase,
    (_name: string, ctor: new () => Processor) => {
      registered = ctor;
    },
    SAMPLE_RATE,
  );
  return { processor: new registered!(), reports };
}

function feed(processor: Processor, amplitude: number, seconds: number): number {
  let last = 0;
  for (let i = 0; i < Math.ceil((seconds * SAMPLE_RATE) / 128); i += 1) {
    const output = new Float32Array(128);
    processor.process([[new Float32Array(128).fill(amplitude)]], [[output]]);
    last = output[127]!;
  }
  return last;
}

describe('noise gate worklet', () => {
  it('blocks bleed, opens for vocals, holds, closes and stops when disposed', () => {
    const { processor, reports } = createProcessor();
    processor.port.onmessage!({
      data: { type: 'config', enabled: true, threshold: 0.035, holdMs: 260 },
    });

    expect(feed(processor, 0.01, 0.1)).toBe(0);
    expect(feed(processor, 0.25, 0.05)).toBeCloseTo(0.25, 3);
    expect(feed(processor, 0.005, 0.15)).toBeCloseTo(0.005, 4);
    expect(feed(processor, 0.005, 1)).toBeLessThan(0.00001);
    expect(reports.at(-1)).toEqual({ type: 'gate', gateOpen: false });

    processor.port.onmessage!({ data: { type: 'dispose' } });
    expect(processor.process([[]], [[new Float32Array(128)]])).toBe(false);
  });
});
