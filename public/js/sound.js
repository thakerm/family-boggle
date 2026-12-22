// Subtle Web Audio chimes for Family Boggle (dice shake, word add, crossing warn, 10s ticks, buzzer!)

export class BoggleSound {
  constructor() {
    this.enabled = true;
    try {
      if (localStorage.getItem('boggle-sfx') === 'off') this.enabled = false;
    } catch {}
    this.ctx = null;
  }

  _ctx() {
    if (!this.enabled) return null;
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      this.ctx = new AC();
    }
    if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
    return this.ctx;
  }

  toggle() {
    this.enabled = !this.enabled;
    try {
      localStorage.setItem('boggle-sfx', this.enabled ? 'on' : 'off');
    } catch {}
    return this.enabled;
  }

  _tone(freq, dur = 0.08, type = 'sine', vol = 0.06, delay = 0) {
    const ctx = this._ctx();
    if (!ctx) return;
    const t = ctx.currentTime + delay;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t);
    gain.gain.setValueAtTime(vol, t);
    gain.gain.exponentialRampToValueAtTime(0.001, t + dur);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(t);
    osc.stop(t + dur + 0.01);
  }

  shake() {
    [220, 310, 260, 380, 440].forEach((f, i) => this._tone(f, 0.05, 'triangle', 0.05, i * 0.045));
  }

  tap() {
    this._tone(520, 0.035, 'triangle', 0.035);
  }

  wordAdded() {
    this._tone(587, 0.07, 'sine', 0.05, 0);
    this._tone(880, 0.1, 'sine', 0.05, 0.06);
  }

  warn() {
    this._tone(180, 0.12, 'sawtooth', 0.05);
  }

  tick() {
    this._tone(740, 0.04, 'sine', 0.04);
  }

  buzzer() {
    this._tone(220, 0.45, 'sawtooth', 0.07, 0);
    this._tone(185, 0.5, 'sawtooth', 0.06, 0.15);
  }
}
