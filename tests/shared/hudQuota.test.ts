import { describe, expect, it } from 'vitest';
import { formatResetTime, getHudQuotaReadings } from '../../src/shared/hudQuota';
import type { ProviderKind, ProviderQuota, QuotaWindow } from '../../src/shared/types';

// A Wednesday morning, local time: what counts as "tomorrow" depends on the user's own calendar
const NOW = new Date(2026, 11, 23, 9, 30).getTime();

function win(
  key: QuotaWindow['key'],
  remainingPct: number,
  extra: Partial<QuotaWindow> = {},
): QuotaWindow {
  return { key, label: key === '5h' ? '5H' : '周', remainingPct, ...extra };
}

function quota(provider: ProviderKind, overrides: Partial<ProviderQuota>): ProviderQuota {
  return { provider, status: 'ok', updatedAtMs: NOW, ...overrides };
}

function read(quotas: Partial<Record<ProviderKind, ProviderQuota>>) {
  return getHudQuotaReadings(
    {
      antigravity: quota('antigravity', { status: 'unavailable' }),
      claude: quota('claude', { status: 'unavailable' }),
      codex: quota('codex', { status: 'unavailable' }),
      ...quotas,
    },
    NOW,
  );
}

describe('formatResetTime', () => {
  const at = (day: number, hour: number, minute: number, second = 0) =>
    formatResetTime(new Date(2026, 11, day, hour, minute, second).getTime(), NOW);

  it('gives just the time for today, and names the day from tomorrow on', () => {
    expect(at(23, 19, 50)).toBe('19:50');
    expect(at(24, 9, 5)).toBe('明天 09:05');
    expect(at(25, 13, 0)).toBe('后天 13:00');
    expect(at(26, 0, 0)).toBe('周六 00:00');
    expect(at(27, 4, 16)).toBe('周日 04:16');
    expect(at(30, 9, 0)).toBe('周三 09:00');
  });

  it('goes by calendar day, not by how many hours are left', () => {
    const lateEvening = new Date(2026, 11, 23, 23, 50).getTime();
    expect(formatResetTime(new Date(2026, 11, 24, 0, 10).getTime(), lateEvening)).toBe(
      '明天 00:10',
    );
  });

  it('rounds a reset that lands a moment before the minute', () => {
    expect(at(23, 19, 59, 59)).toBe('20:00');
    expect(at(23, 23, 59, 59)).toBe('明天 00:00');
  });

  it('gives the date when a weekday would be ambiguous', () => {
    expect(at(31, 8, 0)).toBe('12月31日 08:00');
  });
});

describe('getHudQuotaReadings', () => {
  it('shows every tool that has a reading, each with whichever window has less left', () => {
    expect(
      read({
        antigravity: quota('antigravity', { fiveHour: win('5h', 89), weekly: win('weekly', 13) }),
        claude: quota('claude', { fiveHour: win('5h', 20), weekly: win('weekly', 36) }),
      }),
    ).toEqual([
      { provider: 'antigravity', label: '周', remainingPct: 13 },
      { provider: 'claude', label: '5H', remainingPct: 20 },
    ]);
  });

  it('says when the window it shows will reset, not the other one', () => {
    expect(
      read({
        claude: quota('claude', {
          fiveHour: win('5h', 47, { resetsAtMs: new Date(2026, 11, 23, 19, 50).getTime() }),
          weekly: win('weekly', 59, { resetsAtMs: NOW + 20 * 3_600_000 }),
        }),
      }),
    ).toEqual([{ provider: 'claude', label: '5H', remainingPct: 47, resetText: '19:50' }]);
  });

  it('never picks a window that has reset since it was read', () => {
    const reset = win('5h', 100, { resetPassed: true });
    expect(
      read({ claude: quota('claude', { fiveHour: reset, weekly: win('weekly', 100) }) }),
    ).toEqual([{ provider: 'claude', label: '周', remainingPct: 100 }]);
    expect(read({ claude: quota('claude', { fiveHour: reset }) })).toEqual([]);
  });

  it('says how old a reading is once it is more than 30 minutes old', () => {
    const at = (ageMs: number) =>
      read({ claude: quota('claude', { weekly: win('weekly', 36), updatedAtMs: NOW - ageMs }) })[0]
        .ageText;
    expect(at(30 * 60_000)).toBeUndefined();
    expect(at(25 * 3_600_000)).toBe('1 天前');
  });
});
