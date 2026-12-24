import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_NEXUS_SETTINGS,
  DEFAULT_PROVIDER_QUOTAS,
  type AgentSession,
  type DashboardSnapshot,
} from '../../src/shared/types';

type MenuTemplateItem = {
  label?: string;
  checked?: boolean;
  enabled?: boolean;
  click?: (item: { checked: boolean }) => void;
};

const {
  trayInstances,
  menuTemplates,
  createdWindows,
} = vi.hoisted(() => ({
  trayInstances: [] as Array<{
    setToolTip: ReturnType<typeof vi.fn>;
    setContextMenu: ReturnType<typeof vi.fn>;
    on: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
  }>,
  menuTemplates: [] as MenuTemplateItem[][],
  createdWindows: [] as Array<{
    id: number;
    visible: boolean;
    minimized: boolean;
    handlers: Map<string, Array<(...args: unknown[]) => void>>;
    webContents: { send: ReturnType<typeof vi.fn> };
    emit: (event: string) => void;
  }>,
}));

vi.mock('electron', () => {
  class MockTray {
    public setToolTip = vi.fn();
    public setContextMenu = vi.fn();
    public on = vi.fn();
    public destroy = vi.fn();
    constructor(_image: unknown) {
      trayInstances.push(this);
    }
  }

  class MockBrowserWindow {
    public id = createdWindows.length + 1;
    public visible = false;
    public minimized = false;
    public handlers = new Map<string, Array<(...args: unknown[]) => void>>();
    public webContents = { send: vi.fn() };
    private bounds = { x: 100, y: 100, width: 356, height: 54 };

    constructor(opts: { x?: number; y?: number; width?: number; height?: number }) {
      this.bounds = {
        x: opts.x ?? 100,
        y: opts.y ?? 100,
        width: opts.width ?? 356,
        height: opts.height ?? 54,
      };
      createdWindows.push(this);
    }

    isDestroyed() { return false; }
    isVisible() { return this.visible; }
    isMinimized() { return this.minimized; }
    isFocused() { return this.visible; }
    getBounds() { return { ...this.bounds }; }
    setBounds(b: { x: number; y: number; width: number; height: number }) { this.bounds = { ...b }; }
    setPosition(x: number, y: number) { this.bounds.x = x; this.bounds.y = y; }
    setMinimumSize() {}
    setMaximumSize() {}
    setOpacity() {}
    setTitle() {}
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    getNativeWindowHandle() { return Buffer.alloc(8); }
    loadFile() { return Promise.resolve(); }
    loadURL() { return Promise.resolve(); }
    show() {
      this.visible = true;
      this.emit('show');
    }
    showInactive() {
      this.visible = true;
      this.emit('show');
    }
    hide() {
      this.visible = false;
      this.emit('hide');
    }
    focus() {}
    restore() {
      this.minimized = false;
      this.emit('restore');
    }
    on(event: string, fn: (...args: unknown[]) => void) {
      const list = this.handlers.get(event) ?? [];
      list.push(fn);
      this.handlers.set(event, list);
    }
    once(event: string, fn: (...args: unknown[]) => void) {
      this.on(event, fn);
    }
    emit(event: string) {
      for (const fn of this.handlers.get(event) ?? []) {
        fn();
      }
    }
  }

  return {
    app: { getAppPath: () => 'D:\\Project\\agent-nexus' },
    nativeImage: { createFromPath: () => ({}) },
    Tray: MockTray,
    Menu: {
      buildFromTemplate: vi.fn((template: MenuTemplateItem[]) => {
        menuTemplates.push(template);
        return { template };
      }),
    },
    BrowserWindow: MockBrowserWindow,
    screen: {
      getPrimaryDisplay: () => ({
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        workArea: { x: 0, y: 0, width: 1920, height: 1040 },
      }),
      getDisplayNearestPoint: () => ({
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        workArea: { x: 0, y: 0, width: 1920, height: 1040 },
      }),
      getCursorScreenPoint: () => ({ x: 0, y: 0 }),
    },
  };
});

import { TrayManager } from '../../src/main/windows/trayManager';
import { WindowManager, computeHudSnapshotSignature } from '../../src/main/windows/windowManager';

function makeSnapshot(overrides: Partial<DashboardSnapshot> = {}): DashboardSnapshot {
  return {
    sessions: [],
    settings: { ...DEFAULT_NEXUS_SETTINGS },
    hooks: {
      claudeInstalled: true,
      antigravityInstalled: true,
      claudeBackupExists: true,
      antigravityBackupExists: true,
      serverPort: 47821,
    },
    counts: { waiting: 0, review: 0, running: 0, idle: 0 },
    ...overrides,
  };
}

describe('P0-3 hot-path throttling & tray DND fix', () => {
  it('TrayManager skips setToolTip/setContextMenu when state signature is unchanged and clears dndEnabled on Desk/Away click', () => {
    trayInstances.length = 0;
    menuTemplates.length = 0;

    const updates: Array<Record<string, unknown>> = [];
    const manager = new TrayManager({
      onOpenDeck: () => {},
      onUpdateSettings: (patch) => updates.push(patch as Record<string, unknown>),
      onAcknowledgeAll: () => {},
      onCreateShortcut: () => {},
      onQuit: () => {},
    });

    const snap = makeSnapshot({
      settings: { ...DEFAULT_NEXUS_SETTINGS, dndEnabled: true, soundEnabled: false },
    });
    manager.init(snap);
    const tray = trayInstances[0];
    expect(tray.setToolTip).toHaveBeenCalledTimes(1);
    expect(tray.setContextMenu).toHaveBeenCalledTimes(1);

    // Repeated identical poll snapshots must NOT rebuild tray menu
    manager.update(snap);
    manager.update(makeSnapshot({ settings: { ...DEFAULT_NEXUS_SETTINGS, dndEnabled: true, soundEnabled: false } }));
    expect(tray.setToolTip).toHaveBeenCalledTimes(1);
    expect(tray.setContextMenu).toHaveBeenCalledTimes(1);

    // Verify while muted, neither Desk nor Away radio is checked, and clicking Desk/Away clears dndEnabled
    const latestTemplate = menuTemplates[menuTemplates.length - 1];
    const deskItem = latestTemplate.find((i) => i.label?.includes('人在桌前'))!;
    const awayItem = latestTemplate.find((i) => i.label?.includes('离席响亮'))!;
    expect(deskItem.checked).toBe(false);
    expect(awayItem.checked).toBe(false);

    deskItem.click?.({ checked: true });
    awayItem.click?.({ checked: true });
    expect(updates[0]).toEqual({ soundEnabled: true, dndEnabled: false, soundProfile: 'desk' });
    expect(updates[1]).toEqual({ soundEnabled: true, dndEnabled: false, soundProfile: 'away' });

    // Changing counts DOES trigger tray update once
    manager.update(makeSnapshot({ counts: { waiting: 1, review: 0, running: 0, idle: 0 } }));
    expect(tray.setToolTip).toHaveBeenCalledTimes(2);
    expect(tray.setContextMenu).toHaveBeenCalledTimes(2);
    manager.dispose();
  });

  it('offers "mark all read" in the tray only when there is something finished to read', () => {
    menuTemplates.length = 0;
    const manager = new TrayManager({
      onOpenDeck: () => {},
      onUpdateSettings: () => {},
      onAcknowledgeAll: () => {},
      onCreateShortcut: () => {},
      onQuit: () => {},
    });
    const markAllItem = () =>
      menuTemplates[menuTemplates.length - 1].find((i) => i.label === '全部标为已阅')!;

    manager.init(makeSnapshot({ counts: { waiting: 2, review: 0, running: 0, idle: 0 } }));
    expect(markAllItem().enabled).toBe(false);
    manager.update(makeSnapshot({ counts: { waiting: 2, review: 1, running: 0, idle: 0 } }));
    expect(markAllItem().enabled).toBe(true);
    manager.dispose();
  });

  it('refreshes the HUD when a prompt is folded away or raised again even though the counts are equal', () => {
    const waiting: AgentSession = {
      id: 'claude:w1',
      rawId: 'w1',
      provider: 'claude',
      surface: 'desktop',
      projectName: 'demo',
      cwd: 'D:\\Work\\demo',
      title: 'Task',
      phase: 'WAITING_ACTION',
      previewText: '',
      subagentCount: 0,
      startedAtMs: 1,
      updatedAtMs: 1,
    };
    const counts = { waiting: 1, review: 0, running: 0, idle: 0 };
    const open = computeHudSnapshotSignature(makeSnapshot({ sessions: [waiting], counts }));
    const folded = computeHudSnapshotSignature(
      makeSnapshot({ sessions: [{ ...waiting, snoozedUntilMs: 5000 }], counts }),
    );
    expect(folded).not.toBe(open);
  });

  it('refreshes the HUD when what a tool in use has left changes, even while plenty is left', () => {
    const running = { provider: 'claude', phase: 'RUNNING' } as AgentSession;
    const signatureAt = (remainingPct: number) =>
      computeHudSnapshotSignature(
        makeSnapshot({
          sessions: [running],
          quotas: {
            ...DEFAULT_PROVIDER_QUOTAS,
            claude: {
              provider: 'claude',
              status: 'ok',
              weekly: { key: 'weekly', label: '周', remainingPct },
            },
          },
        }),
      );
    expect(signatureAt(35)).not.toBe(signatureAt(36));
  });

  it('WindowManager deduplicates identical snapshots and skips broadcasts to hidden Deck until shown', () => {
    createdWindows.length = 0;
    let visibilityCallbacks = 0;
    const wm = new WindowManager(
      () => {},
      undefined,
      () => {
        visibilityCallbacks++;
      },
    );

    const hud = wm.ensureHudWindow(DEFAULT_NEXUS_SETTINGS);
    const deck = wm.ensureDeckWindow(false);
    const hudMock = createdWindows[0];
    const deckMock = createdWindows[1];
    expect(hud).toBeDefined();
    expect(deck).toBeDefined();
    expect(deckMock.visible).toBe(false);

    const s1 = makeSnapshot();
    wm.broadcastSnapshot(s1);
    wm.broadcastSnapshot(s1);
    // HUD receives once (second identical skipped); hidden Deck receives ZERO
    expect(hudMock.webContents.send).toHaveBeenCalledTimes(1);
    expect(deckMock.webContents.send).toHaveBeenCalledTimes(0);

    // Showing Deck resets its cache and triggers visibility callback; subsequent push delivers fresh snapshot
    wm.ensureDeckWindow(true);
    expect(visibilityCallbacks).toBeGreaterThanOrEqual(1);
    wm.broadcastSnapshot(s1);
    expect(hudMock.webContents.send).toHaveBeenCalledTimes(1);
    expect(deckMock.webContents.send).toHaveBeenCalledTimes(1);

    // Repeating same snapshot while Deck is visible skips both windows
    wm.broadcastSnapshot(s1);
    expect(hudMock.webContents.send).toHaveBeenCalledTimes(1);
    expect(deckMock.webContents.send).toHaveBeenCalledTimes(1);

    // Unrelated IDLE session churn must NOT re-render HUD, while Deck still receives the update
    const s2 = makeSnapshot({
      sessions: [
        {
          id: 'antigravity:idle-1',
          rawId: 'idle-1',
          provider: 'antigravity',
          surface: 'desktop',
          projectName: 'demo',
          cwd: 'D:\\Project\\demo',
          title: 'Background archived chat',
          phase: 'IDLE',
          previewText: 'Updated idle preview',
          subagentCount: 0,
          startedAtMs: 1000,
          updatedAtMs: 2000,
        },
      ],
    });
    wm.broadcastSnapshot(s2);
    expect(hudMock.webContents.send).toHaveBeenCalledTimes(1);
    expect(deckMock.webContents.send).toHaveBeenCalledTimes(2);

    wm.markQuitting();
  });
});
