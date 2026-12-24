import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HudPillView } from '../../src/renderer/views/HudPillView';
import {
  DEFAULT_NEXUS_SETTINGS,
  type AgentSession,
  type DashboardSnapshot,
} from '../../src/shared/types';

let currentBounds = { x: 0, y: 0, width: 356, height: 54 };
let eventHandlers = new Map<string, (...args: unknown[]) => void>();
let emitMovedOnSetBounds = true;

vi.mock('electron', () => {
  class MockBrowserWindow {
    public webContents = { send: vi.fn() };
    constructor(opts: Record<string, unknown>) {
      currentBounds = {
        x: Number(opts.x ?? 0),
        y: Number(opts.y ?? 0),
        width: Number(opts.width ?? 356),
        height: Number(opts.height ?? 54),
      };
    }
    public isDestroyed(): boolean {
      return false;
    }
    public setAlwaysOnTop(): void {}
    public setVisibleOnAllWorkspaces(): void {}
    public setTitle(): void {}
    public getNativeWindowHandle(): Buffer {
      const b = Buffer.alloc(8);
      b.writeBigUInt64LE(0x123456n, 0);
      return b;
    }
    public showInactive(): void {}
    public once(evt: string, cb: (...args: unknown[]) => void): void {
      eventHandlers.set(evt, cb);
    }
    public on(evt: string, cb: (...args: unknown[]) => void): void {
      eventHandlers.set(evt, cb);
    }
    public loadFile(): Promise<void> {
      return Promise.resolve();
    }
    public loadURL(): Promise<void> {
      return Promise.resolve();
    }
    public getBounds() {
      return { ...currentBounds };
    }
    public setBounds(next: { x: number; y: number; width: number; height: number }): void {
      const moved = next.x !== currentBounds.x || next.y !== currentBounds.y;
      currentBounds = { ...next };
      if (moved && emitMovedOnSetBounds) {
        eventHandlers.get('moved')?.();
      }
    }
    public setPosition(x: number, y: number): void {
      const moved = x !== currentBounds.x || y !== currentBounds.y;
      currentBounds = { ...currentBounds, x, y };
      if (moved && emitMovedOnSetBounds) {
        eventHandlers.get('moved')?.();
      }
    }
    public setMinimumSize(_w: number, h: number): void {
      if (currentBounds.height < h) {
        // Simulates Win32 forcing immediate height growth at old y if minSize > currentHeight
        currentBounds = { ...currentBounds, height: h };
        if (emitMovedOnSetBounds) {
          eventHandlers.get('moved')?.();
        }
      }
    }
    public setMaximumSize(_w: number, h: number): void {
      if (currentBounds.height > h) {
        // Simulates Win32 forcing immediate height shrink at old y if maxSize < currentHeight
        currentBounds = { ...currentBounds, height: h };
        if (emitMovedOnSetBounds) {
          eventHandlers.get('moved')?.();
        }
      }
    }
  }

  return {
    BrowserWindow: MockBrowserWindow,
    app: {
      getAppPath: () => path.resolve(__dirname, '../..'),
    },
    screen: {
      getPrimaryDisplay: () => ({
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        workArea: { x: 0, y: 0, width: 1920, height: 1040 },
      }),
      getDisplayNearestPoint: () => ({
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        workArea: { x: 0, y: 0, width: 1920, height: 1040 },
      }),
    },
  };
});

describe('HUD floating island upward popup expansion', () => {
  beforeEach(() => {
    eventHandlers = new Map();
    emitMovedOnSetBounds = true;
    vi.useRealTimers();
  });

  it('renders urgent popup cards above the capsule bar and anchors content to bottom of viewport', () => {
    const waitingSession: AgentSession = {
      id: 'antigravity:sess-1',
      rawId: 'sess-1',
      provider: 'antigravity',
      surface: 'terminal',
      projectName: 'demo-trader',
      cwd: 'D:\\Work\\demo-trader',
      title: 'Check execution plan',
      phase: 'WAITING_ACTION',
      pendingActionText: '等待你点击确认或选择',
      previewText: 'Plan ready',
      subagentCount: 0,
      startedAtMs: 1_000,
      updatedAtMs: 2_000,
    };

    const snapshot: DashboardSnapshot = {
      sessions: [waitingSession],
      settings: DEFAULT_NEXUS_SETTINGS,
      hooks: {
        claudeInstalled: true,
        antigravityInstalled: true,
        claudeBackupExists: false,
        antigravityBackupExists: false,
        serverPort: 47821,
      },
      counts: { waiting: 1, review: 0, running: 0, idle: 0 },
    };

    const html = renderToStaticMarkup(
      React.createElement(HudPillView, {
        snapshot,
        onFocusWindow: () => {},
        onAcknowledge: () => {},
        onUpdateSettings: () => {},
        onOpenDeck: () => {},
      }),
    );

    const urgentIndex = html.indexOf('demo-trader');
    const capsuleIndex = html.indexOf('待办 1');

    expect(urgentIndex).toBeGreaterThan(-1);
    expect(capsuleIndex).toBeGreaterThan(-1);
    expect(urgentIndex).toBeLessThan(capsuleIndex);
    expect(html).toContain('bottom-0');
  });

  it('expands hudWindow upwards keeping bottom edge fixed and does not overwrite saved position on programmatic resize', async () => {
    vi.useFakeTimers();
    const { WindowManager } = await import('../../src/main/windows/windowManager');
    const onPositionSaved = vi.fn();

    const wm = new WindowManager(onPositionSaved);
    wm.ensureHudWindow({
      ...DEFAULT_NEXUS_SETTINGS,
      hudPosition: { x: 1227, y: 819 },
    });

    expect(currentBounds).toEqual({ x: 1227, y: 819, width: 356, height: 54 });

    // Urgent popup expands height from 54 -> 180; bottom edge 819 + 54 = 873 stays anchored, y moves up to 693
    wm.setHudHeight(180);
    expect(currentBounds).toEqual({ x: 1227, y: 693, width: 356, height: 180 });

    // Synthetic Win32 moved event triggered by setBounds must not corrupt saved hudPosition
    vi.advanceTimersByTime(300);
    expect(onPositionSaved).not.toHaveBeenCalled();

    // Closing popup shrinks window back down from top to original capsule y = 819
    wm.setHudHeight(54);
    expect(currentBounds).toEqual({ x: 1227, y: 819, width: 356, height: 54 });
  });

  it('saves collapsed capsule y when user drags HUD while popup is expanded', async () => {
    vi.useFakeTimers();
    const { WindowManager } = await import('../../src/main/windows/windowManager');
    const onPositionSaved = vi.fn();

    const wm = new WindowManager(onPositionSaved);
    wm.ensureHudWindow({
      ...DEFAULT_NEXUS_SETTINGS,
      hudPosition: { x: 1227, y: 819 },
    });

    wm.setHudHeight(180);
    vi.advanceTimersByTime(300);

    // Simulate user dragging expanded 180px window to top-left (1100, 600) -> bottom edge is 780 -> capsule y is 726
    currentBounds = { x: 1100, y: 600, width: 356, height: 180 };
    eventHandlers.get('moved')?.();
    vi.advanceTimersByTime(250);

    expect(onPositionSaved).toHaveBeenCalledWith({ x: 1100, y: 726 });

    // Collapsing after drag anchors to new bottom edge 780 -> y = 726
    wm.setHudHeight(54);
    expect(currentBounds).toEqual({ x: 1100, y: 726, width: 356, height: 54 });
  });

  it('defaults fresh HUD placement to bottom-right and clamps top edge if HUD is near top of screen', async () => {
    const { WindowManager } = await import('../../src/main/windows/windowManager');

    const freshWm = new WindowManager(() => {});
    freshWm.ensureHudWindow(DEFAULT_NEXUS_SETTINGS);
    // workArea 1920x1040, width 356, height 54, margin 16 -> x = 1548, y = 970
    expect(currentBounds).toEqual({ x: 1548, y: 970, width: 356, height: 54 });

    const topWm = new WindowManager(() => {});
    topWm.ensureHudWindow({
      ...DEFAULT_NEXUS_SETTINGS,
      hudPosition: { x: 1400, y: 20 },
    });
    expect(currentBounds).toEqual({ x: 1400, y: 20, width: 356, height: 54 });

    // Expanding to 180 near y=20 clamps to the top of the screen instead of going off-screen (-106)
    topWm.setHudHeight(180);
    expect(currentBounds).toEqual({ x: 1400, y: 0, width: 356, height: 180 });

    // Collapsing restores original capsule y = 20
    topWm.setHudHeight(54);
    expect(currentBounds).toEqual({ x: 1400, y: 20, width: 356, height: 54 });
  });
});
