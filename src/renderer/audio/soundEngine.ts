import type { SessionPhase } from '../../shared/types';

class SoundEngine {
  private ctx: AudioContext | null = null;
  private lastPlayedAtMs = 0;

  private ensureContext(): AudioContext | null {
    try {
      if (!this.ctx) {
        this.ctx = new AudioContext();
      }
      if (this.ctx.state === 'suspended') {
        void this.ctx.resume();
      }
      return this.ctx;
    } catch {
      return null;
    }
  }

  public playAlertChime(phase: Extract<SessionPhase, 'WAITING_ACTION' | 'READY_REVIEW'>): void {
    const nowMs = Date.now();
    // 1.4s minimum spacing so simultaneous batch alerts play one clean chord instead of clipping
    if (nowMs - this.lastPlayedAtMs < 1400) {
      return;
    }
    this.lastPlayedAtMs = nowMs;

    const ctx = this.ensureContext();
    if (!ctx) return;

    const t0 = ctx.currentTime + 0.01;
    if (phase === 'WAITING_ACTION') {
      // Warm Amber two-pulse attention interval (D5 -> A5 gentle sine+triangle blend)
      this.scheduleTone(ctx, 587.33, t0, 0.16, 0.09, 'triangle');
      this.scheduleTone(ctx, 880.0, t0 + 0.13, 0.28, 0.11, 'sine');
    } else {
      // Crisp Emerald completion harmonic triad shimmer (C5 -> G5 -> E6)
      this.scheduleTone(ctx, 523.25, t0, 0.18, 0.07, 'sine');
      this.scheduleTone(ctx, 783.99, t0 + 0.09, 0.24, 0.08, 'sine');
      this.scheduleTone(ctx, 1318.51, t0 + 0.18, 0.34, 0.06, 'sine');
    }
  }

  private scheduleTone(
    ctx: AudioContext,
    freq: number,
    startTime: number,
    duration: number,
    peakGain: number,
    type: OscillatorType,
  ): void {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = type;
    osc.frequency.setValueAtTime(freq, startTime);

    gain.gain.setValueAtTime(0.0001, startTime);
    gain.gain.exponentialRampToValueAtTime(peakGain, startTime + 0.018);
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);

    osc.connect(gain);
    gain.connect(ctx.destination);

    osc.start(startTime);
    osc.stop(startTime + duration + 0.02);
  }
}

export const soundEngine = new SoundEngine();
