import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_NEXUS_SETTINGS } from '../../src/shared/types';

interface MockWinRecord {
  opts: Record<string, unknown>;
  bounds: { x: number; y: number; width: number; height: number };
  opacity: number;
  visible: boolean;
  minimized: boolean;
  focused: boolean;
  handlers: Map<string, Array<(...args: unknown[]) => void>>;
  setOpacitySpy: ReturnType<typeof vi.fn>;
  setResizableSpy: ReturnType<typeof vi.fn>;
  showSpy: ReturnType<typeof vi.fn>;
  hideSpy: ReturnType<typeof vi.fn>;
  restoreSpy: ReturnType<typeof vi.fn>;
  focusSpy: ReturnType<typeof vi.fn>;
}

const createdWindows: MockWinRecord[] = [];
let mockCursorPoint: { x: number; y: number } | null = null;
const primaryWorkArea = { x: 0, y: 0, width: 1920, height: 1040 };
const upperWorkArea = { x: 0, y: -1080, width: 1920, height: 1080 };

vi.mock('electron', () => {
  class MockBrowserWindow {
    public webContents = { send: vi.fn() };
    private readonly rec: MockWinRecord;

    constructor(opts: Record<string, unknown>) {
      const rec: MockWinRecord = {
        opts,
        bounds: {
          x: Number(opts.x ?? 100),
          y: Number(opts.y ?? 100),
          width: Number(opts.width ?? 356),
          height: Number(opts.height ?? 54),
        },
        opacity: 1,
        visible: Boolean(opts.show),
        minimized: false,
        focused: false,
        handlers: new Map(),
        setOpacitySpy: vi.fn((val: number) => {
          rec.opacity = val;
        }),
        setResizableSpy: vi.fn(),
        showSpy: vi.fn(() => {
          rec.visible = true;
          this.emit('show');
        }),
        hideSpy: vi.fn(() => {
          rec.visible = false;
          rec.focused = false;
          this.emit('hide');
        }),
        restoreSpy: vi.fn(() => {
          rec.minimized = false;
          this.emit('restore');
        }),
        focusSpy: vi.fn(() => {
          rec.focused = true;
          this.emit('focus');
        }),
      };
      this.rec = rec;
      createdWindows.push(rec);
    }

    private emit(evt: string, ...args: unknown[]): void {
      const list = this.rec.handlers.get(evt) ?? [];
      for (const cb of [...list]) {
        cb(...args);
      }
    }

    public isDestroyed(): boolean {
      return false;
    }
    public setAlwaysOnTop(): void {}
    public setVisibleOnAllWorkspaces(): void {}
    public setTitle(): void {}
    public getNativeWindowHandle(): Buffer {
      const b = Buffer.alloc(8);
      b.writeBigUInt64LE(0x987654n, 0);
      return b;
    }
    public showInactive(): void {
      this.rec.visible = true;
      this.emit('show');
    }
    public show(): void {
      this.rec.showSpy();
    }
    public hide(): void {
      this.rec.hideSpy();
    }
    public minimize(): void {
      this.rec.minimized = true;
      this.rec.focused = false;
      this.emit('minimize');
    }
    public restore(): void {
      this.rec.restoreSpy();
    }
    public focus(): void {
      this.rec.focusSpy();
    }
    public isVisible(): boolean {
      return this.rec.visible;
    }
    public isMinimized(): boolean {
      return this.rec.minimized;
    }
    public isFocused(): boolean {
      return this.rec.focused;
    }
    public setOpacity(opacity: number): void {
      this.rec.setOpacitySpy(opacity);
    }
    public once(evt: string, cb: (...args: unknown[]) => void): void {
      const wrapped = (...args: unknown[]) => {
        const list = this.rec.handlers.get(evt) ?? [];
        this.rec.handlers.set(
          evt,
          list.filter((fn) => fn !== wrapped),
        );
        return cb(...args);
      };
      const cur = this.rec.handlers.get(evt) ?? [];
      cur.push(wrapped);
      this.rec.handlers.set(evt, cur);
    }
    public on(evt: string, cb: (...args: unknown[]) => void): void {
      const cur = this.rec.handlers.get(evt) ?? [];
      cur.push(cb);
      this.rec.handlers.set(evt, cur);
    }
    public loadFile(): Promise<void> {
      return Promise.resolve();
    }
    public loadURL(): Promise<void> {
      return Promise.resolve();
    }
    public getBounds() {
      return { ...this.rec.bounds };
    }
    public setBounds(next: { x: number; y: number; width: number; height: number }): void {
      const moved = next.x !== this.rec.bounds.x || next.y !== this.rec.bounds.y;
      this.rec.bounds = { ...next };
      if (moved) {
        this.emit('moved');
      }
    }
    public setPosition(x: number, y: number): void {
      const moved = x !== this.rec.bounds.x || y !== this.rec.bounds.y;
      this.rec.bounds = { ...this.rec.bounds, x, y };
      if (moved) {
        this.emit('moved');
      }
    }
    public setResizable(val: boolean): void {
      this.rec.setResizableSpy(val);
    }
    public setMinimumSize(w: number, h: number): void {
      const nextW = Math.max(this.rec.bounds.width, w);
      const nextH = Math.max(this.rec.bounds.height, h);
      if (nextW !== this.rec.bounds.width || nextH !== this.rec.bounds.height) {
        this.rec.bounds = { ...this.rec.bounds, width: nextW, height: nextH };
        this.emit('moved');
      }
    }
    public setMaximumSize(w: number, h: number): void {
      const nextW = Math.min(this.rec.bounds.width, w);
      const nextH = Math.min(this.rec.bounds.height, h);
      if (nextW !== this.rec.bounds.width || nextH !== this.rec.bounds.height) {
        this.rec.bounds = { ...this.rec.bounds, width: nextW, height: nextH };
        this.emit('moved');
      }
    }
  }

  return {
    BrowserWindow: MockBrowserWindow,
    app: {
      getAppPath: () => path.resolve(__dirname, '../..'),
    },
    screen: {
      getPrimaryDisplay: () => ({ workArea: primaryWorkArea }),
      getDisplayNearestPoint: (pt: { x: number; y: number }) => ({
        workArea: pt.y < 0 ? upperWorkArea : primaryWorkArea,
      }),
      getCursorScreenPoint: () => mockCursorPoint ?? { x: -9999, y: -9999 },
    },
  };
});

describe('WindowManager HUD opacity, corner-anchored mini-orb & bidirectional Deck toggle', () => {
  beforeEach(() => {
    createdWindows.length = 0;
    mockCursorPoint = null;
    vi.useRealTimers();
  });

  it('applies 0.78 resting opacity, 0.98 hover opacity, and resets to 0.78 on leave or blur while keeping transparent:false', async () => {
    const { WindowManager } = await import('../../src/main/windows/windowManager');
    const wm = new WindowManager(() => {});
    wm.ensureHudWindow(DEFAULT_NEXUS_SETTINGS);

    const hud = createdWindows[0];
    expect(hud.opts.transparent).toBe(false);
    expect(hud.opacity).toBe(0.78);

    wm.setHudHover(true);
    expect(hud.opacity).toBe(0.98);

    wm.setHudHover(false);
    expect(hud.opacity).toBe(0.78);

    wm.setHudHover(true);
    expect(hud.opacity).toBe(0.98);
    for (const cb of hud.handlers.get('blur') ?? []) {
      cb();
    }
    expect(hud.opacity).toBe(0.78);
  });

  it('shrinks and restores HUD anchored to outer corner (right or left half) without overwriting saved position or auto-popping on setHudHeight', async () => {
    vi.useFakeTimers();
    const { WindowManager } = await import('../../src/main/windows/windowManager');
    const onSaved = vi.fn();
    const wm = new WindowManager(onSaved);

    // Default bottom-right: { x: 1548, y: 970, width: 356, height: 54 }
    wm.ensureHudWindow(DEFAULT_NEXUS_SETTINGS);
    const hud = createdWindows[0];
    expect(hud.bounds).toEqual({ x: 1548, y: 970, width: 356, height: 54 });

    wm.setHudMinimized(true);
    // Right edge 1548 + 356 = 1904 -> mini x = 1904 - 54 = 1850; bottom 970 + 54 = 1024 -> mini y = 1024 - 44 = 980
    expect(hud.bounds).toEqual({ x: 1850, y: 980, width: 54, height: 44 });
    expect(hud.setResizableSpy).not.toHaveBeenCalled();

    vi.advanceTimersByTime(300);
    expect(onSaved).not.toHaveBeenCalled();

    // Urgent drawer height request while minimized must NOT pop mini-orb wide, but caches height for next expand
    wm.setHudHeight(180);
    expect(hud.bounds).toEqual({ x: 1850, y: 980, width: 54, height: 44 });

    wm.setHudMinimized(false);
    expect(hud.bounds).toEqual({ x: 1548, y: 844, width: 356, height: 180 });
    expect(onSaved).not.toHaveBeenCalled();

    // Left-half HUD anchors left edge x = 16
    const leftWm = new WindowManager(() => {});
    leftWm.ensureHudWindow({
      ...DEFAULT_NEXUS_SETTINGS,
      hudPosition: { x: 16, y: 970 },
    });
    const leftHud = createdWindows[1];
    leftWm.setHudMinimized(true);
    expect(leftHud.bounds).toEqual({ x: 16, y: 980, width: 54, height: 44 });
  });

  it('drags mini-orb smoothly via dragHud without mid-drag auto-snap, then snaps to edge and updates anchor on drag end', async () => {
    vi.useFakeTimers();
    const { WindowManager } = await import('../../src/main/windows/windowManager');
    const onSaved = vi.fn();
    const wm = new WindowManager(onSaved);

    wm.ensureHudWindow({
      ...DEFAULT_NEXUS_SETTINGS,
      hudMinimized: true,
    });
    const hud = createdWindows[0];
    expect(hud.bounds).toEqual({ x: 1850, y: 980, width: 54, height: 44 });

    wm.dragHud('start', 0, 0);
    wm.dragHud('move', -1842, -972);
    expect(hud.bounds).toEqual({ x: 8, y: 8, width: 54, height: 44 });

    // Mid-drag debounce must NOT snap or save yet
    vi.advanceTimersByTime(300);
    expect(hud.bounds).toEqual({ x: 8, y: 8, width: 54, height: 44 });
    expect(onSaved).not.toHaveBeenCalled();

    wm.dragHud('end', -1842, -972);
    // Snaps within 26px of top-left (0,0) to EDGE_MARGIN_PX = (16, 16)
    expect(hud.bounds).toEqual({ x: 16, y: 16, width: 54, height: 44 });
    expect(onSaved).toHaveBeenCalledWith({ x: 16, y: 16 });

    wm.setHudMinimized(false);
    expect(hud.bounds).toEqual({ x: 16, y: 16, width: 356, height: 54 });
  });

  it('toggles Command Deck open and hidden from HUD even after Deck loses focus to HUD click, and notifies visibility changes', async () => {
    const { WindowManager } = await import('../../src/main/windows/windowManager');
    const onDeckVisChanged = vi.fn();
    const wm = new WindowManager(() => {}, undefined, onDeckVisChanged);

    expect(wm.isDeckExpanded()).toBe(false);

    // First HUD button click opens Deck
    expect(wm.toggleDeckFromHud()).toBe(true);
    const deck = createdWindows[0];
    // Simulate ready-to-show completing initial open
    for (const cb of deck.handlers.get('ready-to-show') ?? []) {
      cb();
    }
    expect(wm.isDeckExpanded()).toBe(true);
    expect(onDeckVisChanged).toHaveBeenCalled();

    // Simulate user clicking HUD toggle button: Windows strips focus from Deck BEFORE IPC arrives
    deck.focused = false;
    expect(deck.visible).toBe(true);

    const callsBeforeHide = onDeckVisChanged.mock.calls.length;
    expect(wm.toggleDeckFromHud()).toBe(false);
    expect(deck.hideSpy).toHaveBeenCalledTimes(1);
    expect(wm.isDeckExpanded()).toBe(false);
    expect(onDeckVisChanged.mock.calls.length).toBeGreaterThan(callsBeforeHide);

    // If Deck was minimized to taskbar, toggleDeckFromHud restores & shows it
    wm.toggleDeckFromHud();
    expect(wm.isDeckExpanded()).toBe(true);
    wm.controlDeckWindow('minimize');
    expect(wm.isDeckExpanded()).toBe(false);

    expect(wm.toggleDeckFromHud()).toBe(true);
    expect(deck.restoreSpy).toHaveBeenCalledTimes(1);
    expect(wm.isDeckExpanded()).toBe(true);
  });

  it('tracks cursor over HTCAPTION drag region and unfocused fast mouse exit via getCursorScreenPoint, and resets opacity on setHudVisible(false)', async () => {
    vi.useFakeTimers();
    const { WindowManager } = await import('../../src/main/windows/windowManager');
    const wm = new WindowManager(() => {});
    wm.ensureHudWindow(DEFAULT_NEXUS_SETTINGS);
    const hud = createdWindows[0];
    for (const cb of hud.handlers.get('ready-to-show') ?? []) {
      await cb();
    }

    expect(hud.opacity).toBe(0.78);

    // Cursor enters HTCAPTION drag region (1600, 990 inside 1548..1904, 970..1024) without DOM mouseenter
    mockCursorPoint = { x: 1600, y: 990 };
    vi.advanceTimersByTime(200);
    expect(hud.opacity).toBe(0.98);

    // Spurious DOM mouseleave when moving from button onto .app-drag must NOT flicker to 0.78 while cursor is inside bounds
    wm.setHudHover(false);
    expect(hud.opacity).toBe(0.98);

    // Unfocused fast cursor exit without blur or DOM mouseleave resets back to 0.78 on poll tick
    mockCursorPoint = { x: 800, y: 500 };
    vi.advanceTimersByTime(200);
    expect(hud.opacity).toBe(0.78);

    // Hiding HUD via tray resets opacity immediately even if hovered
    mockCursorPoint = { x: 1600, y: 990 };
    wm.setHudHover(true);
    expect(hud.opacity).toBe(0.98);
    wm.setHudVisible(false, { ...DEFAULT_NEXUS_SETTINGS, hudVisible: false });
    expect(hud.opacity).toBe(0.78);
  });

  it('preserves negative-Y upper-monitor coordinates and right-edge expanded anchor when moved fires on upper monitor or in mini mode', async () => {
    vi.useFakeTimers();
    const { WindowManager } = await import('../../src/main/windows/windowManager');
    const onSaved = vi.fn();
    const wm = new WindowManager(onSaved);
    wm.ensureHudWindow(DEFAULT_NEXUS_SETTINGS);
    const hud = createdWindows[0];

    // User drags expanded HUD onto upper monitor (workArea.y = -1080..0) near top edge y = -1070
    hud.bounds = { x: 1548, y: -1070, width: 356, height: 54 };
    for (const cb of hud.handlers.get('moved') ?? []) {
      cb();
    }
    vi.advanceTimersByTime(250);

    // Must snap to upper monitor top margin (-1080 + 16 = -1064), NOT clamp y to 0 on primary display!
    expect(hud.bounds.y).toBe(-1064);
    expect(onSaved).toHaveBeenLastCalledWith({ x: 1548, y: -1064 });

    // External OS move while in mini mode on right half (outside 26px snap zone) must convert miniX back to expandedX (1800 + 54 - 356 = 1498)
    onSaved.mockClear();
    wm.setHudMinimized(true);
    hud.bounds = { x: 1800, y: 900, width: 54, height: 44 };
    for (const cb of hud.handlers.get('moved') ?? []) {
      cb();
    }
    vi.advanceTimersByTime(250);

    expect(onSaved).toHaveBeenLastCalledWith({ x: 1498, y: 890 });
  });

  it('auto-expands minimized mini-orb on new alert, holds while urgent > 0, auto-re-minimizes when cleared, and respects manual minimize & DND', async () => {
    const { resolveHudAutoExpandState, computeHudSnapshotSignature } = await import(
      '../../src/main/windows/windowManager'
    );

    // Mini-orb + new alert (not DND, urgent > 0) -> auto-expand
    expect(
      resolveHudAutoExpandState({
        hudMinimized: true,
        dndEnabled: false,
        urgentCount: 1,
        prevAutoExpanded: false,
        event: 'alert',
      }),
    ).toBe(true);

    // sync while urgent > 0 -> stays auto-expanded
    expect(
      resolveHudAutoExpandState({
        hudMinimized: true,
        dndEnabled: false,
        urgentCount: 1,
        prevAutoExpanded: true,
        event: 'sync',
      }),
    ).toBe(true);

    // sync once all urgent items are handled -> shrinks right back to mini-orb
    expect(
      resolveHudAutoExpandState({
        hudMinimized: true,
        dndEnabled: false,
        urgentCount: 0,
        prevAutoExpanded: true,
        event: 'sync',
      }),
    ).toBe(false);

    // user clicks minimize while urgent > 0 -> collapses back and stays collapsed on sync
    expect(
      resolveHudAutoExpandState({
        hudMinimized: true,
        dndEnabled: false,
        urgentCount: 2,
        prevAutoExpanded: true,
        event: 'user_minimize',
      }),
    ).toBe(false);
    expect(
      resolveHudAutoExpandState({
        hudMinimized: true,
        dndEnabled: false,
        urgentCount: 2,
        prevAutoExpanded: false,
        event: 'sync',
      }),
    ).toBe(false);

    // alert while DND is enabled -> stays mini-orb
    expect(
      resolveHudAutoExpandState({
        hudMinimized: true,
        dndEnabled: true,
        urgentCount: 1,
        prevAutoExpanded: false,
        event: 'alert',
      }),
    ).toBe(false);

    // manual expand / non-minimized mode -> autoExpanded is always false
    expect(
      resolveHudAutoExpandState({
        hudMinimized: true,
        dndEnabled: false,
        urgentCount: 1,
        prevAutoExpanded: true,
        event: 'user_expand',
      }),
    ).toBe(false);
    expect(
      resolveHudAutoExpandState({
        hudMinimized: false,
        dndEnabled: false,
        urgentCount: 1,
        prevAutoExpanded: true,
        event: 'alert',
      }),
    ).toBe(false);

    // Signature changes when hudAutoExpanded flips so renderer always updates
    const baseSnap = {
      sessions: [],
      settings: { ...DEFAULT_NEXUS_SETTINGS, hudMinimized: true },
      hooks: {
        claudeInstalled: true,
        antigravityInstalled: true,
        claudeBackupExists: false,
        antigravityBackupExists: false,
        serverPort: 47821,
      },
      counts: { waiting: 1, review: 0, running: 0, idle: 0 },
    };
    expect(computeHudSnapshotSignature({ ...baseSnap, hudAutoExpanded: false })).not.toBe(
      computeHudSnapshotSignature({ ...baseSnap, hudAutoExpanded: true }),
    );
  });
});
