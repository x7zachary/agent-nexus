import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PollProfiler } from '../../src/main/core/pollProfiler';
import {
  CommandDeckView,
  buildQuickJumpList,
  groupSessionsByProject,
  matchesDeckSearch,
  resolveDeckKeyCommand,
} from '../../src/renderer/views/CommandDeckView';
import { HudPillView } from '../../src/renderer/views/HudPillView';
import {
  DEFAULT_NEXUS_SETTINGS,
  type AgentSession,
  type DashboardSnapshot,
} from '../../src/shared/types';

function makeSession(overrides: Partial<AgentSession>): AgentSession {
  return {
    id: 'claude:s1',
    rawId: 's1',
    provider: 'claude',
    surface: 'terminal',
    projectName: 'agent-nexus',
    cwd: 'D:\\Work\\agent-nexus',
    title: 'Task 1',
    phase: 'WAITING_ACTION',
    pendingActionText: 'Allow command',
    previewText: 'Working...',
    subagentCount: 0,
    startedAtMs: 1_000,
    updatedAtMs: 2_000,
    unreadSinceMs: 2_000,
    ...overrides,
  };
}

function makeSnapshot(sessions: AgentSession[]): DashboardSnapshot {
  return {
    sessions,
    settings: { ...DEFAULT_NEXUS_SETTINGS },
    hooks: {
      claudeInstalled: true,
      antigravityInstalled: true,
      claudeBackupExists: true,
      antigravityBackupExists: true,
      serverPort: 47821,
    },
    counts: {
      waiting: sessions.filter((s) => s.phase === 'WAITING_ACTION').length,
      review: sessions.filter((s) => s.phase === 'READY_REVIEW').length,
      running: sessions.filter((s) => s.phase === 'RUNNING').length,
      idle: sessions.filter((s) => s.phase === 'IDLE').length,
    },
  };
}

describe('P0-4 PollProfiler, HUD overflow indicator & CommandDeck triage view', () => {
  it('PollProfiler computes bounded p50/p95/max over ring buffer capacity', () => {
    const profiler = new PollProfiler(5);
    for (let i = 1; i <= 7; i++) {
      profiler.record({
        antigravityMs: i * 10,
        claudeMs: i * 2,
        codexMs: i,
        storeMs: 1,
        totalMs: i * 13 + 1,
      });
    }
    // Last 5 samples are i = 3,4,5,6,7 -> antigravityMs = [30, 40, 50, 60, 70]
    const summary = profiler.getSummary();
    expect(summary.sampleCount).toBe(5);
    expect(summary.antigravity.p50).toBe(50);
    expect(summary.antigravity.max).toBe(70);
    expect(summary.total.max).toBe(92);
  });

  it('HudPillView overflow footer says whether the hidden tasks wait for approval or for reading', () => {
    const sessions = [1, 2, 3, 4, 5].map((n) =>
      makeSession({
        id: `claude:u-${n}`,
        rawId: `u-${n}`,
        projectName: `Proj${n}`,
        phase: n <= 3 ? 'WAITING_ACTION' : 'READY_REVIEW',
      }),
    );

    const html = renderToStaticMarkup(
      React.createElement(HudPillView, {
        snapshot: makeSnapshot(sessions),
        onFocusWindow: () => {},
        onAcknowledge: () => {},
        onUpdateSettings: () => {},
        onOpenDeck: () => {},
      }),
    );

    expect(html).toContain('Proj1');
    expect(html).toContain('Proj3');
    expect(html).not.toContain('Proj4');
    expect(html).toContain('+2 项待阅 · 展开指挥舱');

    const mixedHtml = renderToStaticMarkup(
      React.createElement(HudPillView, {
        snapshot: makeSnapshot(
          sessions.map((s, i) => (i === 3 ? { ...s, phase: 'WAITING_ACTION' as const } : s)),
        ),
        onFocusWindow: () => {},
        onAcknowledge: () => {},
        onUpdateSettings: () => {},
        onOpenDeck: () => {},
      }),
    );
    expect(mixedHtml).toContain('+1 项待办 +1 项待阅 · 展开指挥舱');
  });

  it('CommandDeckView defaults to noise-reduced triage view: sorts longest-waiting first, collapses RUNNING when urgent items exist, and renders focusNotice', () => {
    const sessions: AgentSession[] = [
      makeSession({
        id: 'claude:newer-wait',
        rawId: 'newer-wait',
        projectName: 'NewerWait',
        title: 'Newer Wait Task',
        phase: 'WAITING_ACTION',
        unreadSinceMs: 9_000,
      }),
      makeSession({
        id: 'claude:older-wait',
        rawId: 'older-wait',
        projectName: 'OlderWait',
        title: 'Older Wait Task',
        phase: 'WAITING_ACTION',
        unreadSinceMs: 3_000,
      }),
      makeSession({
        id: 'codex:bg-run',
        rawId: 'bg-run',
        provider: 'codex',
        projectName: 'BgRunner',
        title: 'Background Indexing',
        phase: 'RUNNING',
      }),
    ];

    const html = renderToStaticMarkup(
      React.createElement(CommandDeckView, {
        snapshot: makeSnapshot(sessions),
        nowMs: 10_000,
        onFocusWindow: () => {},
        onAcknowledge: () => {},
        onAcknowledgeAll: () => {},
        onUpdateSettings: () => {},
        onToggleHooks: () => {},
        onWindowControl: () => {},
        onCreateShortcut: () => {},
        focusNotice: '未定位到原窗口，已为你保留该待办',
      }),
    );

    // Longest-waiting session appears before newer-waiting session
    expect(html.indexOf('Older Wait Task')).toBeLessThan(html.indexOf('Newer Wait Task'));
    // In triage mode with urgent items, RUNNING is tucked inside collapsed <details> (no open attribute)
    expect(html).toContain('需要我 (2)');
    expect(html).toContain('<details class="history-disclosure"><summary>');
    expect(html).toContain('正在后台运行 (1)');
    expect(html).toContain('未定位到原窗口，已为你保留该待办');

    // When urgent queue is empty, RUNNING disclosure opens automatically so active work is visible
    const runningOnlyHtml = renderToStaticMarkup(
      React.createElement(CommandDeckView, {
        snapshot: makeSnapshot([sessions[2]]),
        nowMs: 10_000,
        onFocusWindow: () => {},
        onAcknowledge: () => {},
        onAcknowledgeAll: () => {},
        onUpdateSettings: () => {},
        onToggleHooks: () => {},
        onWindowControl: () => {},
        onCreateShortcut: () => {},
      }),
    );
    expect(runningOnlyHtml).toContain('<details class="history-disclosure" open="">');
  });

  it('supports Deck search, project grouping, 1-9 quick-jump shortcuts, and adapterHealth degraded alert banner', () => {
    const s1 = makeSession({
      id: 'agy:health',
      rawId: 'health',
      provider: 'antigravity',
      projectName: '示例项目在线',
      title: '发布首页',
      phase: 'WAITING_ACTION',
      unreadSinceMs: 1_000,
    });
    const s2 = makeSession({
      id: 'claude:nexus',
      rawId: 'nexus',
      provider: 'claude',
      projectName: 'agent-nexus',
      title: '修复通知',
      phase: 'READY_REVIEW',
      unreadSinceMs: 2_000,
    });
    const s3 = makeSession({
      id: 'codex:health-api',
      rawId: 'health-api',
      provider: 'codex',
      projectName: '示例项目在线',
      title: '补充接口测试',
      phase: 'RUNNING',
    });

    // Search matching
    expect(matchesDeckSearch(s1, '示例项目')).toBe(true);
    expect(matchesDeckSearch(s2, '示例项目')).toBe(false);
    expect(matchesDeckSearch(s2, 'claude')).toBe(true);

    // Quick-jump list ordering & cap
    const qjTriage = buildQuickJumpList([s1], [s2], [s3], 'triage');
    expect(qjTriage.map((s) => s.id)).toEqual(['agy:health', 'claude:nexus']);
    const qjAll = buildQuickJumpList([s1], [s2], [s3], 'all');
    expect(qjAll.map((s) => s.id)).toEqual(['agy:health', 'claude:nexus', 'codex:health-api']);

    // Project grouping merges sessions by projectName and keeps highest-priority group first
    const groups = groupSessionsByProject([s3, s2, s1]);
    expect(groups).toHaveLength(2);
    expect(groups[0].projectName).toBe('示例项目在线');
    expect(groups[0].sessions.map((s) => s.id)).toEqual(['agy:health', 'codex:health-api']);

    // Keyboard resolver respects typing target and modifier keys
    expect(
      resolveDeckKeyCommand({
        key: '/',
        isTypingTarget: false,
        searchQuery: '',
        quickJumpIds: ['agy:health'],
      }),
    ).toEqual({ type: 'focus_search' });
    expect(
      resolveDeckKeyCommand({
        key: '1',
        isTypingTarget: false,
        searchQuery: '',
        quickJumpIds: ['agy:health', 'claude:nexus'],
      }),
    ).toEqual({ type: 'jump', sessionId: 'agy:health' });
    expect(
      resolveDeckKeyCommand({
        key: '1',
        isTypingTarget: true,
        searchQuery: '1',
        quickJumpIds: ['agy:health'],
      }),
    ).toBeNull();
    expect(
      resolveDeckKeyCommand({
        key: '1',
        ctrlKey: true,
        isTypingTarget: false,
        searchQuery: '',
        quickJumpIds: ['agy:health'],
      }),
    ).toBeNull();
    expect(
      resolveDeckKeyCommand({
        key: 'Escape',
        isTypingTarget: true,
        searchQuery: '示例项目',
        quickJumpIds: ['agy:health'],
      }),
    ).toEqual({ type: 'clear_search' });

    // Rendered banner, search input, group toggle, and <kbd> shortcut badges
    const snap = makeSnapshot([s1, s2, s3]);
    snap.adapterHealth = {
      antigravity: {
        provider: 'antigravity',
        status: 'degraded',
        parseErrors: 1,
        consecutiveFailures: 1,
        degradedReason: 'Antigravity 数据库结构变更，可能漏通知',
      },
      claude: { provider: 'claude', status: 'ok', parseErrors: 0, consecutiveFailures: 0 },
      codex: { provider: 'codex', status: 'ok', parseErrors: 0, consecutiveFailures: 0 },
    };
    const html = renderToStaticMarkup(
      React.createElement(CommandDeckView, {
        snapshot: snap,
        nowMs: 10_000,
        onFocusWindow: () => {},
        onAcknowledge: () => {},
        onAcknowledgeAll: () => {},
        onUpdateSettings: () => {},
        onToggleHooks: () => {},
        onWindowControl: () => {},
        onCreateShortcut: () => {},
      }),
    );
    expect(html).toContain('数据源降级告警');
    expect(html).toContain('Antigravity 数据库结构变更，可能漏通知');
    expect(html).toContain('搜索任务… (/)');
    expect(html).toContain('按项目分组');
    expect(html).toContain('>1</kbd>');
    expect(html).toContain('>2</kbd>');
  });
});
