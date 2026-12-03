import type { RouteInfo } from './webrtc-receiver';

/** Typical phone microphone capture delay. Browsers do not expose the real value. */
export const ASSUMED_CAPTURE_MS = 20;
export const OPUS_FRAME_MS = 10;
export const SLOW_OUTPUT_WARNING_MS = 60;
export const HIGH_JITTER_WARNING_MS = 80;

export interface PeerLatencyReport {
  /** Null until at least one measured component is available. */
  totalMs: number | null;
  summary: string;
  detail: string;
  warnings: string[];
}

export function describePeerLatency(
  route: RouteInfo,
  outputLatencyMs: number | null,
): PeerLatencyReport {
  const networkMs = route.rttMs !== null ? Math.round(route.rttMs / 2) : null;
  const bufferMs = route.jitterBufferMs;
  const parts: string[] = [route.label];
  let measuredMs = 0;
  let measuredCount = 0;

  for (const [name, value] of [
    ['net', networkMs],
    ['buffer', bufferMs],
    ['output', outputLatencyMs],
  ] as const) {
    if (value === null) {
      continue;
    }
    parts.push(`${name} ${value}`);
    measuredMs += value;
    measuredCount += 1;
  }

  const totalMs = measuredCount > 0 ? measuredMs + ASSUMED_CAPTURE_MS + OPUS_FRAME_MS : null;
  const summary = totalMs === null ? route.label : `${parts.join(' · ')} ≈ ${totalMs} ms`;

  const warnings: string[] = [];
  if (outputLatencyMs !== null && outputLatencyMs > SLOW_OUTPUT_WARNING_MS) {
    warnings.push('Output audio lambat: cek Bluetooth/HDMI atau coba speaker kabel.');
  }
  if (bufferMs !== null && bufferMs > HIGH_JITTER_WARNING_MS) {
    warnings.push('Jitter buffer tinggi: sinyal Wi-Fi tidak stabil.');
  }
  if (route.candidateType === 'relay' || route.candidateType === 'srflx') {
    warnings.push('Rute bukan LAN: samakan Wi-Fi HP dan laptop.');
  }

  return {
    totalMs,
    summary,
    detail: `Perkiraan: termasuk asumsi capture HP ${ASSUMED_CAPTURE_MS} ms + frame Opus ${OPUS_FRAME_MS} ms. Delay pemrosesan TV tidak terukur.`,
    warnings,
  };
}
