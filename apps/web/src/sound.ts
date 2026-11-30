import type { LedgerEvent } from "@factory/kernel";

/**
 * Original, synthesised mechanical sounds. Each corresponds to a real ledger
 * event, never to UI decoration: a soft latch when a machine starts, a lower
 * settle when it finishes, a wooden knock when an artifact ships.
 */
class Sound {
  private ctx?: AudioContext;
  enabled = localStorage.getItem("factory.sound") !== "off";

  toggle() {
    this.enabled = !this.enabled;
    localStorage.setItem("factory.sound", this.enabled ? "on" : "off");
    if (this.enabled) this.unlock();
    return this.enabled;
  }

  /** Browsers require a gesture before audio can start. */
  unlock() {
    if (!this.ctx) this.ctx = new AudioContext();
    if (this.ctx.state === "suspended") void this.ctx.resume();
  }

  private tone(freq: number, dur: number, type: OscillatorType, gain: number, when = 0) {
    if (!this.enabled || !this.ctx || this.ctx.state !== "running") return;
    const t = this.ctx.currentTime + when;
    const osc = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    const filter = this.ctx.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.value = freq * 3;
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t);
    osc.frequency.exponentialRampToValueAtTime(freq * 0.6, t + dur);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(gain, t + 0.004);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    osc.connect(filter).connect(g).connect(this.ctx.destination);
    osc.start(t);
    osc.stop(t + dur + 0.02);
  }

  forEvent(e: LedgerEvent) {
    switch (e.type) {
      case "job.started":
        this.tone(880, 0.05, "square", 0.03);
        this.tone(1320, 0.04, "square", 0.02, 0.05);
        break;
      case "job.completed":
        this.tone(440, 0.12, "triangle", 0.05);
        break;
      case "artifact.shipped":
        this.tone(196, 0.18, "sine", 0.12);
        this.tone(294, 0.14, "sine", 0.06, 0.06);
        break;
      case "decision.requested":
        this.tone(660, 0.1, "sine", 0.05);
        this.tone(990, 0.16, "sine", 0.04, 0.1);
        break;
      case "job.failed":
      case "order.failed":
        this.tone(140, 0.25, "sawtooth", 0.03);
        break;
    }
  }
}

export const sound = new Sound();
