import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { QuotaStrip, formatContextTokens, formatResetCountdown } from '../../src/renderer/components/QuotaStrip';
import { SessionCard } from '../../src/renderer/components/SessionCard';
import { CommandDeckView } from '../../src/renderer/views/CommandDeckView';
import { HudPillView } from '../../src/renderer/views/HudPillView';
import {
  DEFAULT_NEXUS_SETTINGS,
  DEFAULT_PROVIDER_QUOTAS,
  type AgentSession,
  type DashboardSnapshot,
  type ProviderQuotasMap,
} from '../../src/shared/types';

function makeSession(overrides: Partial<AgentSession>): AgentSession {
  return {
    id: 'claude:s1',
    rawId: 's1',
    provider: 'claude',
    surface: 'desktop',
    projectName: 'agent-nexus',
    cwd: 'D:\\Project\\agent-nexus',
    title: 'Quota UI task',
    phase: 'RUNNING',
    previewText: 'Implementing UI...',
    subagentCount: 0,
    startedAtMs: 1_800_000_000_000,
    updatedAtMs: 1_800_000_030_000,
    ...overrides,
  };
}

describe('QuotaStrip, CommandDeckView, HudPillView, and SessionCard context load UI', () => {
  const nowMs = 1_800_000_060_000;

  it('formats token counts and reset countdowns cleanly', () => {
    expect(formatContextTokens(84_210)).toBe('84k');
    expect(formatContextTokens(517_468)).toBe('517k');
    expect(formatResetCountdown(nowMs + 42 * 60_000, nowMs)).toBe('42m');
    expect(formatResetCountdown(nowMs + (2 * 60 + 10) * 60_000, nowMs)).toBe('2h 10m');
    expect(formatResetCountdown(nowMs + (4 * 24 + 11) * 3_600_000, nowMs)).toBe('4d 11h');
  });

  it('renders QuotaStrip inside CommandDeckView with 5h/weekly windows, coral <15% warning, and unavailable fallback', () => {
    const quotas: ProviderQuotasMap = {
      antigravity: {
        provider: 'antigravity',
        status: 'ok',
        fiveHour: { key: '5h', label: '5h', remainingPct: 81, resetsAtMs: nowMs + 57 * 60_000 },
        weekly: { key: 'weekly', label: '周', remainingPct: 22, resetsAtMs: nowMs + 107 * 3_600_000 },
        detailsText: 'Gemini Models: 5h 剩81% · 周 剩22%\nClaude and GPT models: 5h 剩100% · 周 剩100%',
      },
      claude: {
        provider: 'claude',
        status: 'ok',
        fiveHour: { key: '5h', label: '5h', remainingPct: 12, resetsAtMs: nowMs + 25 * 60_000 },
        weekly: { key: 'weekly', label: '周', remainingPct: 88 },
      },
      codex: {
        provider: 'codex',
        status: 'unavailable',
      },
    };

    const snapshot: DashboardSnapshot = {
      sessions: [makeSession({})],
      settings: DEFAULT_NEXUS_SETTINGS,
      hooks: {
        claudeInstalled: true,
        antigravityInstalled: true,
        claudeBackupExists: true,
        antigravityBackupExists: true,
        serverPort: 47821,
      },
      quotas,
      counts: { waiting: 0, review: 0, running: 1, idle: 0 },
    };

    const html = renderToStaticMarkup(
      React.createElement(CommandDeckView, {
        snapshot,
        nowMs,
        onFocusWindow: () => {},
        onAcknowledge: () => {},
        onAcknowledgeAll: () => {},
        onUpdateSettings: () => {},
        onToggleHooks: () => {},
        onWindowControl: () => {},
        onCreateShortcut: () => {},
        onRefreshQuotas: () => {},
      }),
    );

    expect(html).toContain('AGY');
    expect(html).toContain('5h 81%');
    expect(html).toContain('周 22%');
    expect(html).toContain('5h 12%');
    expect(html).toContain('#fb7185');
    expect(html).toContain('刷新配额余量');

    // Unavailable Claude specifically renders 待CLI刷新
    const unavailHtml = renderToStaticMarkup(
      React.createElement(QuotaStrip, {
        quotas: DEFAULT_PROVIDER_QUOTAS,
        nowMs,
        onRefresh: () => {},
      }),
    );
    expect(unavailHtml).toContain('待CLI刷新');
  });

  it('renders SessionCard single-turn Ctx badge across normal (<180k), amber (180k-299k), and coral (>=300k) tiers', () => {
    const noneHtml = renderToStaticMarkup(
      React.createElement(SessionCard, {
        session: makeSession({ contextTokens: undefined }),
        nowMs,
        onFocusWindow: () => {},
        onAcknowledge: () => {},
      }),
    );
    expect(noneHtml).not.toContain('Ctx ');

    const normalHtml = renderToStaticMarkup(
      React.createElement(SessionCard, {
        session: makeSession({ contextTokens: 84_000 }),
        nowMs,
        onFocusWindow: () => {},
        onAcknowledge: () => {},
      }),
    );
    expect(normalHtml).toContain('Ctx 84k');
    expect(normalHtml).not.toContain('#fbbf24');
    expect(normalHtml).not.toContain('#fb7185');

    const amberHtml = renderToStaticMarkup(
      React.createElement(SessionCard, {
        session: makeSession({ contextTokens: 214_000 }),
        nowMs,
        onFocusWindow: () => {},
        onAcknowledge: () => {},
      }),
    );
    expect(amberHtml).toContain('Ctx 214k');
    expect(amberHtml).toContain('#fbbf24');

    const coralHtml = renderToStaticMarkup(
      React.createElement(SessionCard, {
        session: makeSession({ contextTokens: 340_000 }),
        nowMs,
        onFocusWindow: () => {},
        onAcknowledge: () => {},
      }),
    );
    expect(coralHtml).toContain('Ctx 340k');
    expect(coralHtml).toContain('#fb7185');
    expect(coralHtml).toContain('/compact');
  });

  it('shows HudPillView low-quota warning ONLY when an active RUNNING or WAITING_ACTION provider drops below 15%', () => {
    const lowClaudeQuotas: ProviderQuotasMap = {
      ...DEFAULT_PROVIDER_QUOTAS,
      claude: {
        provider: 'claude',
        status: 'ok',
        fiveHour: { key: '5h', label: '5h', remainingPct: 9 },
      },
    };

    // 1. Claude only has an IDLE session -> HUD stays quiet
    const idleSnap: DashboardSnapshot = {
      sessions: [makeSession({ phase: 'IDLE', provider: 'claude' })],
      settings: DEFAULT_NEXUS_SETTINGS,
      hooks: {
        claudeInstalled: true,
        antigravityInstalled: true,
        claudeBackupExists: false,
        antigravityBackupExists: false,
        serverPort: 47821,
      },
      quotas: lowClaudeQuotas,
      counts: { waiting: 0, review: 0, running: 0, idle: 1 },
    };
    const quietHud = renderToStaticMarkup(
      React.createElement(HudPillView, {
        snapshot: idleSnap,
        onFocusWindow: () => {},
        onAcknowledge: () => {},
        onUpdateSettings: () => {},
        onOpenDeck: () => {},
      }),
    );
    expect(quietHud).not.toContain('额度 9%');
    expect(quietHud).toContain('>Nexus<');

    // 2. Claude has an active RUNNING session -> HUD surfaces 额度 9% warning & compacts wordmark + whitespace-nowrap so 356px capsule never wraps
    const activeSnap: DashboardSnapshot = {
      ...idleSnap,
      sessions: [makeSession({ phase: 'RUNNING', provider: 'claude' })],
      counts: { waiting: 0, review: 0, running: 1, idle: 0 },
    };
    const alertHud = renderToStaticMarkup(
      React.createElement(HudPillView, {
        snapshot: activeSnap,
        onFocusWindow: () => {},
        onAcknowledge: () => {},
        onUpdateSettings: () => {},
        onOpenDeck: () => {},
      }),
    );
    expect(alertHud).toContain('额度 9%');
    expect(alertHud).toContain('whitespace-nowrap');
    expect(alertHud).not.toContain('>Nexus<');

    // PAYG / Team Antigravity quota displays summaryLabel instead of unavailable hint
    const paygHtml = renderToStaticMarkup(
      React.createElement(QuotaStrip, {
        quotas: {
          ...DEFAULT_PROVIDER_QUOTAS,
          antigravity: {
            provider: 'antigravity',
            status: 'ok',
            summaryLabel: '团队/按量',
            detailsText: 'Gemini Models: pay-as-you-go overages managed by your administrator.',
          },
        },
        nowMs,
        onRefresh: () => {},
      }),
    );
    expect(paygHtml).toContain('团队/按量');
    expect(paygHtml).not.toContain('待刷新');
    expect(paygHtml).not.toContain('点击右侧刷新按钮');
  });
});
