import type { DashboardSnapshot, ProviderKind } from './types';

/** Readings only change while a tool is in use, so older ones need to say when they were taken. */
export const STALE_READING_MS = 30 * 60_000;

export const SHORT_PROVIDER_LABELS: Record<ProviderKind, string> = {
  antigravity: 'AGY',
  claude: 'Claude',
  codex: 'Codex',
};

export function formatDataAge(ageMs: number): string {
  const mins = Math.max(0, Math.floor(ageMs / 60_000));
  if (mins < 60) {
    return `${mins} 分钟前`;
  }
  const hours = Math.floor(mins / 60);
  return hours < 24 ? `${hours} 小时前` : `${Math.floor(hours / 24)} 天前`;
}

export interface HudQuotaReading {
  provider: ProviderKind;
  label: string;
  remainingPct: number;
  /** Set only when the reading is too old to be taken as current. */
  ageText?: string;
}

/** For each tool in use, the window (5h or weekly) that has less left. */
export function getHudQuotaReadings(
  { sessions, quotas }: Pick<DashboardSnapshot, 'sessions' | 'quotas'>,
  nowMs = Date.now(),
): HudQuotaReading[] {
  if (!quotas) return [];
  const readings: HudQuotaReading[] = [];
  for (const provider of ['antigravity', 'claude', 'codex'] as const) {
    const inUse = sessions.some(
      (s) => s.provider === provider && (s.phase === 'RUNNING' || s.phase === 'WAITING_ACTION'),
    );
    const quota = quotas[provider];
    if (!inUse || !quota) continue;
    // A window that has reset since it was read says nothing about what is left now
    const windows = [quota.fiveHour, quota.weekly].filter((w) => w && !w.resetPassed);
    const tightest = windows.reduce(
      (min, w) => (!min || w!.remainingPct < min.remainingPct ? w : min),
      undefined,
    );
    if (!tightest) continue;
    const ageMs = quota.updatedAtMs === undefined ? 0 : nowMs - quota.updatedAtMs;
    readings.push({
      provider,
      label: tightest.label,
      remainingPct: tightest.remainingPct,
      ...(ageMs > STALE_READING_MS ? { ageText: formatDataAge(ageMs) } : {}),
    });
  }
  return readings;
}
