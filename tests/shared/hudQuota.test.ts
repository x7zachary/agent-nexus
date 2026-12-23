import { describe, expect, it } from 'vitest';
import { getHudQuotaReadings } from '../../src/shared/hudQuota';
import type {
  AgentSession,
  ProviderKind,
  ProviderQuota,
  QuotaWindow,
  SessionPhase,
} from '../../src/shared/types';

const NOW = 1_800_000_000_000;

function win(key: QuotaWindow['key'], remainingPct: number, resetPassed?: boolean): QuotaWindow {
  return { key, label: key === '5h' ? '5h' : '周', remainingPct, resetPassed };
}

function quota(provider: ProviderKind, overrides: Partial<ProviderQuota>): ProviderQuota {
  return { provider, status: 'ok', updatedAtMs: NOW, ...overrides };
}

function read(
  phases: Partial<Record<ProviderKind, SessionPhase>>,
  quotas: Partial<Record<ProviderKind, ProviderQuota>>,
) {
  const sessions = Object.entries(phases).map(
    ([provider, phase]) => ({ provider, phase }) as AgentSession,
  );
  return getHudQuotaReadings(
    {
      sessions,
      quotas: {
        antigravity: quota('antigravity', { status: 'unavailable' }),
        claude: quota('claude', { status: 'unavailable' }),
        codex: quota('codex', { status: 'unavailable' }),
        ...quotas,
      },
    },
    NOW,
  );
}

describe('getHudQuotaReadings', () => {
  it('shows every tool in use, each with whichever window has less left', () => {
    expect(
      read(
        { antigravity: 'WAITING_ACTION', claude: 'RUNNING' },
        {
          antigravity: quota('antigravity', { fiveHour: win('5h', 89), weekly: win('weekly', 13) }),
          claude: quota('claude', { fiveHour: win('5h', 20), weekly: win('weekly', 36) }),
        },
      ),
    ).toEqual([
      { provider: 'antigravity', label: '周', remainingPct: 13 },
      { provider: 'claude', label: '5h', remainingPct: 20 },
    ]);
  });

  it('leaves out tools that are not in use or have no reading', () => {
    expect(
      read(
        { claude: 'IDLE', codex: 'RUNNING' },
        { claude: quota('claude', { fiveHour: win('5h', 9) }) },
      ),
    ).toEqual([]);
  });

  it('never picks a window that has reset since it was read', () => {
    const reset = win('5h', 100, true);
    expect(
      read(
        { claude: 'RUNNING' },
        { claude: quota('claude', { fiveHour: reset, weekly: win('weekly', 100) }) },
      ),
    ).toEqual([{ provider: 'claude', label: '周', remainingPct: 100 }]);
    expect(
      read({ claude: 'RUNNING' }, { claude: quota('claude', { fiveHour: reset }) }),
    ).toEqual([]);
  });

  it('says how old a reading is once it is more than 30 minutes old', () => {
    const at = (ageMs: number) =>
      read(
        { claude: 'RUNNING' },
        { claude: quota('claude', { weekly: win('weekly', 36), updatedAtMs: NOW - ageMs }) },
      )[0].ageText;
    expect(at(30 * 60_000)).toBeUndefined();
    expect(at(25 * 3_600_000)).toBe('1 天前');
  });
});
