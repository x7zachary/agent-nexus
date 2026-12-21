import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import * as HudPillModule from '../../src/renderer/views/HudPillView';
import {
  DEFAULT_NEXUS_SETTINGS,
  type AgentSession,
  type DashboardSnapshot,
} from '../../src/shared/types';

function makeSession(overrides: Partial<AgentSession> = {}): AgentSession {
  return {
    id: 'antigravity:sess-1',
    rawId: 'sess-1',
    provider: 'antigravity',
    surface: 'terminal',
    projectName: 'demo-trader',
    cwd: 'D:\\Work\\demo-trader',
    title: 'Verify backtest output',
    phase: 'WAITING_ACTION',
    pendingActionText: '等待你点击确认或选择',
    previewText: 'Plan ready',
    subagentCount: 0,
    startedAtMs: 1_000,
    updatedAtMs: 2_000,
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<DashboardSnapshot> = {}): DashboardSnapshot {
  return {
    sessions: [
      makeSession(),
      makeSession({
        id: 'claude:sess-2',
        rawId: 'sess-2',
        provider: 'claude',
        projectName: 'Stocks',
        phase: 'READY_REVIEW',
      }),
    ],
    settings: { ...DEFAULT_NEXUS_SETTINGS },
    hooks: {
      claudeInstalled: true,
      antigravityInstalled: true,
      claudeBackupExists: false,
      antigravityBackupExists: false,
      serverPort: 47821,
    },
    counts: { waiting: 1, review: 1, running: 2, idle: 0 },
    ...overrides,
  };
}

describe('HudPillView minimize button, bidirectional Deck toggle & mini-orb pointer gestures', () => {
  it('renders minimize button and reflects deckVisible state on the Command Deck toggle button in expanded mode', () => {
    const closedHtml = renderToStaticMarkup(
      React.createElement(HudPillModule.HudPillView, {
        snapshot: makeSnapshot({ deckVisible: false }),
        onFocusWindow: () => {},
        onAcknowledge: () => {},
        onUpdateSettings: () => {},
        onOpenDeck: () => {},
      }),
    );

    expect(closedHtml).toContain('aria-label="最小化灵动岛"');
    expect(closedHtml).toContain('aria-label="打开全尺寸 AI 指挥舱"');
    expect(closedHtml).toContain('aria-pressed="false"');

    const openHtml = renderToStaticMarkup(
      React.createElement(HudPillModule.HudPillView, {
        snapshot: makeSnapshot({ deckVisible: true }),
        onFocusWindow: () => {},
        onAcknowledge: () => {},
        onUpdateSettings: () => {},
        onOpenDeck: () => {},
      }),
    );

    expect(openHtml).toContain('aria-label="收起 AI 指挥舱"');
    expect(openHtml).toContain('aria-pressed="true"');
  });

  it('renders compact mini-orb with urgent count badge (and no upward drawer) when hudMinimized is true, suppressing badge when 0 or DND', () => {
    const miniUrgentHtml = renderToStaticMarkup(
      React.createElement(HudPillModule.HudPillView, {
        snapshot: makeSnapshot({
          settings: { ...DEFAULT_NEXUS_SETTINGS, hudMinimized: true },
        }),
        onFocusWindow: () => {},
        onAcknowledge: () => {},
        onUpdateSettings: () => {},
        onOpenDeck: () => {},
      }),
    );

    expect(miniUrgentHtml).toContain('展开灵动岛');
    expect(miniUrgentHtml).toContain('>2<');
    expect(miniUrgentHtml).not.toContain('demo-trader');
    expect(miniUrgentHtml).not.toContain('待办 1');
    expect(miniUrgentHtml).not.toContain('在席');

    const miniDndHtml = renderToStaticMarkup(
      React.createElement(HudPillModule.HudPillView, {
        snapshot: makeSnapshot({
          settings: { ...DEFAULT_NEXUS_SETTINGS, hudMinimized: true, dndEnabled: true },
        }),
        onFocusWindow: () => {},
        onAcknowledge: () => {},
        onUpdateSettings: () => {},
        onOpenDeck: () => {},
      }),
    );

    expect(miniDndHtml).toContain('展开灵动岛');
    expect(miniDndHtml).not.toContain('>2<');
  });

  it('distinguishes <5px single-click expand from >=5px pointer drag and handles pointercancel cleanly', () => {
    const mod = HudPillModule as unknown as {
      isPointerDragGesture?: (sx: number, sy: number, ex: number, ey: number) => boolean;
      createMiniOrbDragSession?: (cbs: {
        onDrag: (phase: 'start' | 'move' | 'end', dx: number, dy: number) => void;
        onExpand: () => void;
      }) => {
        pointerDown: (pointerId: number, button: number, screenX: number, screenY: number) => boolean;
        pointerMove: (pointerId: number, screenX: number, screenY: number) => void;
        pointerUp: (pointerId: number, screenX: number, screenY: number) => void;
        pointerCancel: (pointerId: number, screenX: number, screenY: number) => void;
      };
    };

    expect(mod.isPointerDragGesture).toBeTypeOf('function');
    expect(mod.isPointerDragGesture!(100, 100, 103, 103)).toBe(false); // 4.24px < 5px
    expect(mod.isPointerDragGesture!(100, 100, 103, 104)).toBe(true); // 5.0px >= 5px

    expect(mod.createMiniOrbDragSession).toBeTypeOf('function');
    const onDrag = vi.fn();
    const onExpand = vi.fn();
    const session = mod.createMiniOrbDragSession!({ onDrag, onExpand });

    // 1. Right-click ignored
    expect(session.pointerDown(1, 2, 500, 500)).toBe(false);

    // 2. Micro-jitter (<5px) click expands without dragging
    expect(session.pointerDown(2, 0, 500, 500)).toBe(true);
    session.pointerMove(2, 502, 503);
    session.pointerUp(2, 502, 503);
    expect(onExpand).toHaveBeenCalledTimes(1);
    expect(onDrag).not.toHaveBeenCalled();

    // 3. >=5px movement streams start/move/end without expanding
    onExpand.mockClear();
    expect(session.pointerDown(3, 0, 500, 500)).toBe(true);
    session.pointerMove(3, 504, 503); // 5px -> triggers start + first move
    session.pointerMove(3, 530, 540);
    session.pointerUp(3, 530, 540);
    expect(onExpand).not.toHaveBeenCalled();
    expect(onDrag.mock.calls).toEqual([
      ['start', 0, 0],
      ['move', 4, 3],
      ['move', 30, 40],
      ['end', 30, 40],
    ]);

    // 4. pointerCancel before threshold neither drags nor expands
    onDrag.mockClear();
    session.pointerDown(4, 0, 200, 200);
    session.pointerCancel(4, 201, 201);
    expect(onExpand).not.toHaveBeenCalled();
    expect(onDrag).not.toHaveBeenCalled();
  });

  it('keeps zero native HTML title attributes in HudPillView.tsx', () => {
    const hudPath = path.resolve(__dirname, '../../src/renderer/views/HudPillView.tsx');
    const source = fs.readFileSync(hudPath, 'utf-8');
    expect(source).not.toMatch(/\btitle\s*=/);
  });

  it('sizes mini-orb inner button to 42px so 2px .hud-glass border fits inside 44px window without clipping', () => {
    const miniHtml = renderToStaticMarkup(
      React.createElement(HudPillModule.HudPillView, {
        snapshot: makeSnapshot({
          settings: { ...DEFAULT_NEXUS_SETTINGS, hudMinimized: true },
        }),
        onFocusWindow: () => {},
        onAcknowledge: () => {},
        onUpdateSettings: () => {},
        onOpenDeck: () => {},
      }),
    );

    expect(miniHtml).toContain('h-[42px]');
    expect(miniHtml).not.toContain('h-[44px]');
  });

  it('applies compact typography and button sizing when both lowActiveQuotaPct and dndEnabled are active so 356px capsule does not overflow', () => {
    const crowdedSnapshot = makeSnapshot({
      settings: { ...DEFAULT_NEXUS_SETTINGS, dndEnabled: true },
      counts: { waiting: 12, review: 8, running: 5, idle: 0 },
      quotas: {
        antigravity: {
          provider: 'antigravity',
          status: 'ok',
          fiveHour: { key: '5h', label: '5h', remainingPct: 9 },
        },
        claude: { provider: 'claude', status: 'unavailable' },
        codex: { provider: 'codex', status: 'unavailable' },
      },
    });

    const html = renderToStaticMarkup(
      React.createElement(HudPillModule.HudPillView, {
        snapshot: crowdedSnapshot,
        onFocusWindow: () => {},
        onAcknowledge: () => {},
        onUpdateSettings: () => {},
        onOpenDeck: () => {},
      }),
    );

    expect(html).toContain('额度 9%');
    expect(html).toContain('text-[0.75rem]');
    expect(html).toContain('w-6 h-6');
  });

  it('expands full urgent drawer while hudMinimized is true when hudAutoExpanded is true, and returns to mini-orb when false', () => {
    const autoExpandedHtml = renderToStaticMarkup(
      React.createElement(HudPillModule.HudPillView, {
        snapshot: makeSnapshot({
          settings: { ...DEFAULT_NEXUS_SETTINGS, hudMinimized: true },
          hudAutoExpanded: true,
        }),
        onFocusWindow: () => {},
        onAcknowledge: () => {},
        onUpdateSettings: () => {},
        onOpenDeck: () => {},
      }),
    );

    expect(autoExpandedHtml).toContain('demo-trader');
    expect(autoExpandedHtml).toContain('处理');
    expect(autoExpandedHtml).toContain('aria-label="最小化灵动岛"');
    expect(autoExpandedHtml).not.toContain('aria-label="展开灵动岛（2 项待处理）"');

    const collapsedAgainHtml = renderToStaticMarkup(
      React.createElement(HudPillModule.HudPillView, {
        snapshot: makeSnapshot({
          settings: { ...DEFAULT_NEXUS_SETTINGS, hudMinimized: true },
          hudAutoExpanded: false,
        }),
        onFocusWindow: () => {},
        onAcknowledge: () => {},
        onUpdateSettings: () => {},
        onOpenDeck: () => {},
      }),
    );

    expect(collapsedAgainHtml).toContain('aria-label="展开灵动岛（2 项待处理）"');
    expect(collapsedAgainHtml).not.toContain('demo-trader');
  });
});
