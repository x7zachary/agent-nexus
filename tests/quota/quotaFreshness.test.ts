import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { normalizeQuotaForNow } from '../../src/main/quota/quotaTracker';
import { QuotaStrip } from '../../src/renderer/components/QuotaStrip';
import { formatDataAge } from '../../src/shared/hudQuota';
import { DEFAULT_PROVIDER_QUOTAS, type ProviderQuota } from '../../src/shared/types';

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const HOUR = 60 * MIN;

function reading(ageMs: number, overrides: Partial<ProviderQuota> = {}): ProviderQuota {
  return {
    provider: 'claude',
    status: 'ok',
    fiveHour: { key: '5h', label: '5h', remainingPct: 98, resetsAtMs: NOW + HOUR },
    weekly: { key: 'weekly', label: '周', remainingPct: 71, resetsAtMs: NOW + 50 * HOUR },
    detailsText: '5h 剩98% · 周 剩71%',
    updatedAtMs: NOW - ageMs,
    ...overrides,
  };
}

function render(claude: ProviderQuota): string {
  return renderToStaticMarkup(
    React.createElement(QuotaStrip, {
      quotas: { ...DEFAULT_PROVIDER_QUOTAS, claude: normalizeQuotaForNow(claude, NOW) },
      nowMs: NOW,
      onRefresh: () => {},
    }),
  );
}

describe('how old a quota reading is', () => {
  it('formats ages in whole units', () => {
    expect(formatDataAge(45 * MIN)).toBe('45 分钟前');
    expect(formatDataAge(8 * HOUR + 20 * MIN)).toBe('8 小时前');
    expect(formatDataAge(75 * HOUR)).toBe('3 天前');
  });

  it('stays out of the way while the reading is fresh', () => {
    const html = render(reading(10 * MIN));
    expect(html).toContain('5h 98%');
    expect(html).toContain('data-stale="false"');
    expect(html.replace(/ title="[^"]*"/g, '')).not.toContain('分钟前');
  });

  it('greys out an old reading and says how old it is', () => {
    const html = render(reading(8 * HOUR));
    expect(html).toContain('data-stale="true"');
    // Set apart, or "71% 8 小时前" reads like one figure
    expect(html).toContain('>· 8 小时前</span>');
    expect(html).toContain('周 71%');
    // The breakdown in the tooltip belongs to that moment as well
    expect(html).toContain('当时读数：5h 剩98% · 周 剩71%');
  });

  it('keeps warning about a low window even when the reading is old', () => {
    const html = render(
      reading(8 * HOUR, {
        fiveHour: undefined,
        weekly: { key: 'weekly', label: '周', remainingPct: 9, resetsAtMs: NOW + HOUR },
      }),
    );
    expect(html).toMatch(/text-\[#fb7185\]">周 9%/);
  });
});

describe('a window that has reset since the reading', () => {
  const passed = reading(8 * HOUR, {
    fiveHour: { key: '5h', label: '5h', remainingPct: 12, resetsAtMs: NOW - HOUR },
  });

  it('is marked by the tracker', () => {
    const now = normalizeQuotaForNow(passed, NOW);
    expect(now.fiveHour?.resetPassed).toBe(true);
    expect(now.weekly?.resetPassed).toBeUndefined();
  });

  it('is shown as unknown instead of a made-up 100%', () => {
    const html = render(passed);
    expect(html).toContain('5h 未知');
    expect(html).not.toContain('5h 100%');
    expect(html).toContain('周 71%');
    expect(html).toContain('5h 窗口在读数之后已重置，当前余量未知');
    expect(html).toContain('在终端运行一轮 Claude Code 可刷新');
  });

  it('does not turn a pill red because of what the window held before the reset', () => {
    expect(render(passed)).not.toContain('#fb7185');
  });
});
