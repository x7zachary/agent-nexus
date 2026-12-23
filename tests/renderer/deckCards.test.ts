import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SessionCard } from '../../src/renderer/components/SessionCard';
import {
  CommandDeckView,
  buildQuickJumpList,
  compareByTurnStart,
  groupSessionsByProject,
} from '../../src/renderer/views/CommandDeckView';
import {
  DEFAULT_NEXUS_SETTINGS,
  type AgentSession,
  type DashboardSnapshot,
} from '../../src/shared/types';

const NOW = 10_000_000;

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
    waitReason: 'permission',
    pendingActionText: '等待授权 Bash: npm test',
    previewText: 'Working',
    subagentCount: 0,
    startedAtMs: NOW - 60_000,
    updatedAtMs: NOW - 30_000,
    ...overrides,
  };
}

function renderCard(session: AgentSession, nowMs = NOW): string {
  return renderToStaticMarkup(
    React.createElement(SessionCard, {
      session,
      nowMs,
      onFocusWindow: () => {},
      onAcknowledge: () => {},
    }),
  );
}

function renderDeck(sessions: AgentSession[]): string {
  const count = (phase: AgentSession['phase']) => sessions.filter((s) => s.phase === phase).length;
  const snapshot: DashboardSnapshot = {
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
  return renderToStaticMarkup(
    React.createElement(CommandDeckView, {
      snapshot,
      nowMs: NOW,
      onFocusWindow: () => {},
      onAcknowledge: () => {},
      onAcknowledgeAll: () => {},
      onUpdateSettings: () => {},
      onToggleHooks: () => {},
      onWindowControl: () => {},
      onCreateShortcut: () => {},
    }),
  );
}

describe('deck handling of open prompts', () => {
  it('says that a prompt the user jumped to is still waiting', () => {
    expect(renderCard(makeSession({ snoozedUntilMs: NOW + 30_000 }))).toContain('已跳转，仍在等你');
    expect(renderCard(makeSession())).toContain('请求执行确认');
  });

  it('offers "mark all read" only when there is something finished to read', () => {
    expect(renderDeck([makeSession()])).not.toContain('全部已阅');
    expect(renderDeck([makeSession(), makeSession({ id: 'claude:r', phase: 'READY_REVIEW' })])).toContain(
      '全部已阅',
    );
  });
});

describe('deck empty state', () => {
  it('does not claim a screen position for the floating island', () => {
    const html = renderDeck([]);
    expect(html).toContain('悬浮灵动岛');
    expect(html).not.toContain('右上角');
  });
});

describe('deck cards for turns with background work', () => {
  it('says that background work goes on instead of claiming it is thinking or finished', () => {
    const running = renderCard(makeSession({ phase: 'RUNNING', backgroundTaskCount: 1 }));
    expect(running).toContain('后台仍在跑');
    expect(running).not.toContain('正在思考与生成');
    const several = renderCard(makeSession({ phase: 'RUNNING', backgroundTaskCount: 3 }));
    expect(several).toContain('3 个后台任务仍在跑');
    const stopped = renderCard(makeSession({ phase: 'READY_REVIEW', backgroundTaskCount: 1 }));
    expect(stopped).toContain('本轮已停，后台仍在跑');
    expect(stopped).not.toContain('已完成');
  });
});

describe('recognising a card', () => {
  const heading = (html: string) => /<h3[^>]*>([\s\S]*?)<\/h3>/.exec(html)?.[1].replace(/<[^>]+>/g, '');

  it('leads with the project and keeps the session title as a second line', () => {
    const html = renderCard(makeSession({ projectName: 'Alpha', title: 'Refactor order book' }));
    expect(heading(html)).toBe('Alpha');
    expect(html).toContain('Refactor order book');
  });

  it('does not repeat itself when title, preview or project say the same thing', () => {
    const count = (html: string, text: string) => html.split(text).length - 1;
    const long = '看一下这个项目，从使用者的角度帮我优化';
    const promptOnly = renderCard(
      makeSession({ phase: 'RUNNING', title: long, previewText: `${long}。\n你自己先弄清楚` }),
    );
    expect(count(promptOnly, long)).toBe(1);
    expect(promptOnly).toContain('你自己先弄清楚');

    const named = renderCard(makeSession({ phase: 'RUNNING', projectName: 'Alpha', title: 'alpha' }));
    expect(named).not.toContain('>alpha<');
    const extended = renderCard(makeSession({ projectName: 'OrderBook', title: 'Order book refactoring' }));
    expect(extended).toContain('Order book refactoring');

    // A short title that merely starts the preview is still information of its own
    const short = renderCard(makeSession({ phase: 'RUNNING', title: 'Fix', previewText: 'Fixing the parser' }));
    expect(short).toContain('>Fix<');
  });

  it('shortens connector tool names in the status', () => {
    const html = renderCard(
      makeSession({ phase: 'RUNNING', activeTool: 'mcp__playwright-local__browser_click' }),
    );
    expect(html).toContain('正在执行 playwright-local · browser_click');
    expect(html).not.toContain('mcp__');
  });
});

describe('time and order of running sessions', () => {
  const running = (id: string, overrides: Partial<AgentSession> = {}) =>
    makeSession({ id: `claude:${id}`, rawId: id, phase: 'RUNNING', title: id, ...overrides });

  it('counts from the start of the current turn, not from when the app was opened', () => {
    const html = renderCard(
      running('a', { startedAtMs: NOW - 26 * 3_600_000, turnStartedAtMs: NOW - 95_000 }),
    );
    expect(html).toContain('1m 35s');
    expect(html).not.toContain('26h');
    expect(renderCard(running('a', { startedAtMs: NOW - 60_000 }))).toContain('1m 00s');
  });

  it('keeps its order while the sessions report progress', () => {
    const a = running('a', { turnStartedAtMs: NOW - 3000, updatedAtMs: NOW - 10 });
    const b = running('b', { turnStartedAtMs: NOW - 9000, updatedAtMs: NOW - 900 });
    const ids = (list: AgentSession[]) =>
      buildQuickJumpList([], [], [...list].sort(compareByTurnStart), 'triage').map((s) => s.rawId);
    expect(ids([a, b])).toEqual(['b', 'a']);
    expect(ids([{ ...b, updatedAtMs: NOW }, a])).toEqual(['b', 'a']);
    // Equal starts still have one fixed order
    expect(ids([running('d'), running('c')])).toEqual(['c', 'd']);
  });

  it('numbers running cards in that order in the deck itself', () => {
    const html = renderDeck([
      running('newer', { turnStartedAtMs: NOW - 3000, updatedAtMs: NOW }),
      running('older', { turnStartedAtMs: NOW - 9000, updatedAtMs: NOW - 5000 }),
    ]);
    expect(html.indexOf('>older<')).toBeLessThan(html.indexOf('>newer<'));
  });

  it('keeps project groups in place as well', () => {
    const groups = (updatedA: number, updatedB: number) =>
      groupSessionsByProject([
        running('a', { projectName: 'Alpha', turnStartedAtMs: NOW - 9000, updatedAtMs: updatedA }),
        running('b', { projectName: 'Bravo', turnStartedAtMs: NOW - 3000, updatedAtMs: updatedB }),
        running('a2', { projectName: 'Alpha', turnStartedAtMs: NOW - 5000, updatedAtMs: updatedB }),
      ]).map((g) => `${g.projectName}:${g.sessions.map((s) => s.rawId).join('+')}`);
    expect(groups(1, 2)).toEqual(['Alpha:a+a2', 'Bravo:b']);
    expect(groups(2, 1)).toEqual(['Alpha:a+a2', 'Bravo:b']);
  });
});
