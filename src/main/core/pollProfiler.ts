export interface PollSample {
  antigravityMs: number;
  claudeMs: number;
  codexMs: number;
  storeMs: number;
  totalMs: number;
}

export interface StageStats {
  p50: number;
  p95: number;
  max: number;
}

export interface PollProfileSummary {
  sampleCount: number;
  antigravity: StageStats;
  claude: StageStats;
  codex: StageStats;
  store: StageStats;
  total: StageStats;
}

function round1(val: number): number {
  return Math.round(val * 10) / 10;
}

function summarizeValues(values: number[]): StageStats {
  if (values.length === 0) {
    return { p50: 0, p95: 0, max: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const idx = (q: number) => Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q));
  return {
    p50: round1(sorted[idx(0.5)]),
    p95: round1(sorted[idx(0.95)]),
    max: round1(sorted[sorted.length - 1]),
  };
}

export class PollProfiler {
  private readonly capacity: number;
  private readonly samples: PollSample[] = [];
  private cursor = 0;

  constructor(capacity = 120) {
    this.capacity = Math.max(1, capacity);
  }

  public record(sample: PollSample): void {
    if (this.samples.length < this.capacity) {
      this.samples.push(sample);
    } else {
      this.samples[this.cursor] = sample;
      this.cursor = (this.cursor + 1) % this.capacity;
    }
  }

  public getSummary(): PollProfileSummary {
    return {
      sampleCount: this.samples.length,
      antigravity: summarizeValues(this.samples.map((s) => s.antigravityMs)),
      claude: summarizeValues(this.samples.map((s) => s.claudeMs)),
      codex: summarizeValues(this.samples.map((s) => s.codexMs)),
      store: summarizeValues(this.samples.map((s) => s.storeMs)),
      total: summarizeValues(this.samples.map((s) => s.totalMs)),
    };
  }
}
