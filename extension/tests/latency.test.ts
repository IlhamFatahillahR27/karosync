import { describe, expect, it } from 'vitest';
import { describePeerLatency } from '../src/latency';

describe('describePeerLatency', () => {
  it('sums measured parts with the assumed capture and frame delay', () => {
    const report = describePeerLatency(
      { candidateType: 'host', label: 'LAN P2P', rttMs: 6, jitterBufferMs: 25 },
      30,
    );
    expect(report.totalMs).toBe(88);
    expect(report.summary).toBe('LAN P2P · net 3 · buffer 25 · output 30 ≈ 88 ms');
    expect(report.warnings).toEqual([]);
  });

  it('warns about slow output, jitter and non-LAN routes', () => {
    const report = describePeerLatency(
      { candidateType: 'relay', label: 'Relay', rttMs: null, jitterBufferMs: 120 },
      200,
    );
    expect(report.warnings).toHaveLength(3);
  });

  it('shows only the route before anything is measured', () => {
    const report = describePeerLatency(
      { candidateType: 'unknown', label: 'WebRTC', rttMs: null, jitterBufferMs: null },
      null,
    );
    expect(report.totalMs).toBeNull();
    expect(report.summary).toBe('WebRTC');
  });
});
