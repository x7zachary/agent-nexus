import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { describeFocusMiss } from '../../src/renderer/focusNotice';
import { HudPillView, type HudPillViewProps } from '../../src/renderer/views/HudPillView';
import {
  DEFAULT_NEXUS_SETTINGS,
  type AgentSession,
  type DashboardSnapshot,
} from '../../src/shared/types';

function makeSession(overrides: Partial<AgentSession> = {}): AgentSession {
  return {
    id: 'claude:w1',
    rawId: 'w1',
    provider: 'claude',
    surface: 'desktop',
    projectName: 'demo',
    cwd: 'D:\\Work\\demo',
    title: 'Refactor order book',
    phase: 'WAITING_ACTION',
    pendingActionText: '等待授权 Bash: npm test',
    previewText: 'Working',
    subagentCount: 0,
    startedAtMs: 1_000,
    updatedAtMs: 2_000,
    ...overrides,
  };
}

function makeSnapshot(sessions: AgentSession[]): DashboardSnapshot {
  const count = (phase: AgentSession['phase']) => sessions.filter((s) => s.phase === phase).length;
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
      waiting: count('WAITING_ACTION'),
      review: count('READY_REVIEW'),
      running: count('RUNNING'),
      idle: count('IDLE'),
    },
  };
}

function renderHud(sessions: AgentSession[], props: Partial<HudPillViewProps> = {}): string {
  return renderToStaticMarkup(
    React.createElement(HudPillView, {
      snapshot: makeSnapshot(sessions),
      onFocusWindow: () => {},
      onAcknowledge: () => {},
      onUpdateSettings: () => {},
      onOpenDeck: () => {},
      ...props,
    }),
  );
}

describe('HUD rows for prompts the user already jumped to', () => {
  it('folds the row away but keeps counting the prompt', () => {
    const html = renderHud([makeSession({ snoozedUntilMs: 99_000 })]);
    expect(html).not.toContain('npm test');
    expect(html).not.toContain('处理');
    expect(html).toContain('待办 1');
  });

  it('does not let folded prompts push others into the overflow line', () => {
    const html = renderHud([
      makeSession({ id: 'claude:a', projectName: 'Alpha', snoozedUntilMs: 99_000 }),
      makeSession({ id: 'claude:b', projectName: 'Bravo' }),
      makeSession({ id: 'claude:c', projectName: 'Charlie' }),
      makeSession({ id: 'claude:d', projectName: 'Delta' }),
    ]);
    expect(html).not.toContain('Alpha');
    expect(html).toContain('Delta');
    expect(html).not.toContain('项待处理 · 展开指挥舱');
    expect(html).toContain('待办 4');
  });
});

describe('HUD row buttons', () => {
  it('offers to ignore an open prompt and to mark a finished session as read', () => {
    expect(renderHud([makeSession()])).toContain('aria-label="忽略本次"');
    expect(renderHud([makeSession()])).not.toContain('aria-label="标为已阅"');
    expect(renderHud([makeSession({ phase: 'READY_REVIEW' })])).toContain('aria-label="标为已阅"');
  });
});

describe('a jump that did not arrive', () => {
  it('is reported on the island itself, not only in the deck', () => {
    const notice = describeFocusMiss(makeSession());
    const html = renderHud([makeSession()], { focusNotice: notice });
    expect(html).toContain('role="status"');
    expect(html).toContain(notice);
    expect(renderHud([makeSession()])).not.toContain('role="status"');
  });

  it('names the project, and promises a kept reminder only when there is one', () => {
    expect(describeFocusMiss(makeSession({ projectName: 'Alpha' }))).toBe(
      '未能切到「Alpha」的会话，提醒已保留，请手动切换',
    );
    expect(describeFocusMiss(makeSession({ projectName: 'Alpha', phase: 'RUNNING' }))).toBe(
      '未能切到「Alpha」的会话，请手动切换',
    );
    expect(describeFocusMiss(undefined)).toBe('未能切到该会话，请手动切换');
  });
});

describe('what a HUD row says', () => {
  it('does not present a paused turn as finished while its background work goes on', () => {
    const html = renderHud([
      makeSession({ phase: 'READY_REVIEW', previewText: '等测试跑完', backgroundTaskCount: 1 }),
    ]);
    expect(html).toContain('后台仍在跑 · 等测试跑完');
  });

  it('names the tool that is asking instead of "App"', () => {
    const labelled = (overrides: Partial<AgentSession>) => renderHud([makeSession(overrides)]);
    expect(labelled({})).toContain('· Claude<');
    expect(labelled({ provider: 'antigravity' })).toContain('· Antigravity<');
    expect(labelled({ provider: 'codex' })).toContain('· Codex<');
    expect(labelled({ surface: 'terminal' })).toContain('· Claude 终端<');
    expect(labelled({ surface: 'ide' })).toContain('· Claude IDE<');
    expect(labelled({})).not.toContain('App');
  });

  it('gives the command two lines and spends none of them on a fixed prefix', () => {
    const html = renderHud([makeSession({ pendingActionText: '等待授权 Bash: npm run deploy' })]);
    expect(html).toMatch(/<p class="[^"]*line-clamp-2[^"]*">Bash: npm run deploy<\/p>/);
    expect(renderHud([makeSession({ pendingActionText: '等待授权执行 Custom' })])).toContain('>Custom</p>');
    expect(renderHud([makeSession({ pendingActionText: undefined })])).toContain('等待你点击确认或选择');
  });
});
