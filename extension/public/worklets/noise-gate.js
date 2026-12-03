// KaroSync noise gate running on the audio thread, so it opens without waiting for
// the side panel's UI loop and keeps working while the panel is not painting.
// Lives in public/ so it ships as a real file (extension CSP blocks data: URLs).

const GATE_ATTACK_SEC = 0.003;
const GATE_RELEASE_SEC = 0.055;
const GATE_HYSTERESIS_RATIO = 0.72;
const REPORT_INTERVAL_SEC = 0.02;
const DETECTOR_WINDOW_BLOCKS = 2;

class KaroSyncNoiseGate extends AudioWorkletProcessor {
  constructor() {
    super();
    this.enabled = true;
    this.threshold = 0.035;
    this.holdSec = 0.26;
    this.gateOpen = false;
    this.gain = 0;
    this.quietSec = 0;
    this.sinceReportSec = 0;
    this.recentPowers = new Array(DETECTOR_WINDOW_BLOCKS).fill(0);
    this.powerIndex = 0;
    this.alive = true;
    this.attackCoef = 1 - Math.exp(-1 / (GATE_ATTACK_SEC * sampleRate));
    this.releaseCoef = 1 - Math.exp(-1 / (GATE_RELEASE_SEC * sampleRate));

    this.port.onmessage = (event) => {
      const message = event.data;
      if (message.type === 'dispose') {
        this.alive = false;
        return;
      }
      if (message.type === 'config') {
        this.enabled = message.enabled;
        this.threshold = message.threshold;
        this.holdSec = message.holdMs / 1000;
      }
    };
  }

  process(inputs, outputs) {
    const input = inputs[0] ?? [];
    const output = outputs[0] ?? [];
    const blockLength = output[0]?.length ?? 128;
    const blockSec = blockLength / sampleRate;

    let sumSquares = 0;
    const reference = input[0];
    if (reference) {
      for (let i = 0; i < reference.length; i += 1) {
        sumSquares += reference[i] * reference[i];
      }
    }
    this.recentPowers[this.powerIndex] = sumSquares / blockLength;
    this.powerIndex = (this.powerIndex + 1) % DETECTOR_WINDOW_BLOCKS;
    const rms = Math.sqrt(
      this.recentPowers.reduce((total, power) => total + power, 0) / DETECTOR_WINDOW_BLOCKS,
    );

    if (!this.enabled || rms >= this.threshold) {
      this.gateOpen = true;
      this.quietSec = 0;
    } else if (this.gateOpen) {
      if (rms >= this.threshold * GATE_HYSTERESIS_RATIO) {
        this.quietSec = 0;
      } else {
        this.quietSec += blockSec;
        if (this.quietSec >= this.holdSec) {
          this.gateOpen = false;
        }
      }
    }

    const target = this.gateOpen ? 1 : 0;
    const coef = this.gateOpen ? this.attackCoef : this.releaseCoef;
    for (let i = 0; i < blockLength; i += 1) {
      this.gain += (target - this.gain) * coef;
      for (let channel = 0; channel < output.length; channel += 1) {
        const source = input[channel] ?? input[0];
        output[channel][i] = source ? source[i] * this.gain : 0;
      }
    }

    this.sinceReportSec += blockSec;
    if (this.sinceReportSec >= REPORT_INTERVAL_SEC) {
      this.sinceReportSec = 0;
      this.port.postMessage({ type: 'gate', gateOpen: this.gateOpen });
    }

    return this.alive;
  }
}

registerProcessor('karosync-noise-gate', KaroSyncNoiseGate);
