import type { ProviderKind, ProviderQuotasMap } from './types';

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

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

/** The local clock time of a reset, with the day named unless it is today. */
export function formatResetTime(resetsAtMs: number, nowMs: number): string {
  const reset = new Date(Math.round(resetsAtMs / 60_000) * 60_000);
  const time = [reset.getHours(), reset.getMinutes()]
    .map((n) => String(n).padStart(2, '0'))
    .join(':');
  const daysAhead = Math.round(
    (new Date(reset).setHours(0, 0, 0, 0) - new Date(nowMs).setHours(0, 0, 0, 0)) / 86_400_000,
  );
  if (daysAhead <= 0) return time;
  if (daysAhead === 1) return `明天 ${time}`;
  if (daysAhead === 2) return `后天 ${time}`;
  // Past a week the same weekday comes round again
  if (daysAhead > 7) return `${reset.getMonth() + 1}月${reset.getDate()}日 ${time}`;
  return `${WEEKDAYS[reset.getDay()]} ${time}`;
}

export interface HudQuotaReading {
  provider: ProviderKind;
  label: string;
  remainingPct: number;
  /** When the window shown here resets, e.g. "19:50" or "明天 13:00". */
  resetText?: string;
  /** Set only when the reading is too old to be taken as current. */
  ageText?: string;
}

/** For each tool with a reading, the window (5h or weekly) that has less left. */
export function getHudQuotaReadings(
  quotas: ProviderQuotasMap | undefined,
  nowMs = Date.now(),
): HudQuotaReading[] {
  if (!quotas) return [];
  const readings: HudQuotaReading[] = [];
  for (const provider of ['antigravity', 'claude', 'codex'] as const) {
    const quota = quotas[provider];
    if (!quota) continue;
    // A window that has reset since it was read says nothing about what is left now
    const windows = [quota.fiveHour, quota.weekly].filter((w) => w && !w.resetPassed);
    const tightest = windows.reduce(
      (min, w) => (!min || w!.remainingPct < min.remainingPct ? w : min),
      undefined,
    );
    if (!tightest) continue;
    const { label, remainingPct, resetsAtMs } = tightest;
    const ageMs = quota.updatedAtMs === undefined ? 0 : nowMs - quota.updatedAtMs;
    readings.push({
      provider,
      label,
      remainingPct,
      ...(resetsAtMs !== undefined ? { resetText: formatResetTime(resetsAtMs, nowMs) } : {}),
      ...(ageMs > STALE_READING_MS ? { ageText: formatDataAge(ageMs) } : {}),
    });
  }
  return readings;
}
