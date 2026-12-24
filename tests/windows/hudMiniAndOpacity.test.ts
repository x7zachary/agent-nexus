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
  moveTopSpy: ReturnType<typeof vi.fn>;
  showSpy: ReturnType<typeof vi.fn>;
  hideSpy: ReturnType<typeof vi.fn>;
  restoreSpy: ReturnType<typeof vi.fn>;
  focusSpy: ReturnType<typeof vi.fn>;
}

const createdWindows: MockWinRecord[] = [];
let mockCursorPoint: { x: number; y: number } | null = null;
const primaryWorkArea = { x: 0, y: 0, width: 1920, height: 1040 };
const primaryBounds = { x: 0, y: 0, width: 1920, height: 1080 };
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
        moveTopSpy: vi.fn(),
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
    public moveTop(): void {
      this.rec.moveTopSpy();
    }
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
      getPrimaryDisplay: () => ({ bounds: primaryBounds, workArea: primaryWorkArea }),
      getDisplayNearestPoint: (pt: { x: number; y: number }) => ({
        bounds: pt.y < 0 ? upperWorkArea : primaryBounds,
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

  it('is solid at rest and see-through only under the mouse, while keeping transparent:false', async () => {
    const { WindowManager } = await import('../../src/main/windows/windowManager');
    const wm = new WindowManager(() => {});
    wm.ensureHudWindow(DEFAULT_NEXUS_SETTINGS);

    const hud = createdWindows[0];
    expect(hud.opts.transparent).toBe(false);
    expect(hud.opacity).toBe(1);

    wm.setHudHover(true);
    expect(hud.opacity).toBe(0.7);

    wm.setHudHover(false);
    expect(hud.opacity).toBe(1);

    wm.setHudHover(true);
    expect(hud.opacity).toBe(0.7);
    for (const cb of hud.handlers.get('blur') ?? []) {
      cb();
    }
    expect(hud.opacity).toBe(1);
  });

  it('shrinks and restores HUD in place without overwriting saved position or auto-popping on setHudHeight', async () => {
    vi.useFakeTimers();
    const { WindowManager } = await import('../../src/main/windows/windowManager');
    const onSaved = vi.fn();
    const wm = new WindowManager(onSaved);

    // Default bottom-right: { x: 1548, y: 970, width: 356, height: 54 }
    wm.ensureHudWindow(DEFAULT_NEXUS_SETTINGS);
    const hud = createdWindows[0];
    expect(hud.bounds).toEqual({ x: 1548, y: 970, width: 356, height: 54 });

    wm.setHudMinimized(true);
    // 1548 of the 1564px the bar can travel -> the same share of the orb's 1866px; likewise 970/1026 of 1036
    expect(hud.bounds).toEqual({ x: 1847, y: 979, width: 54, height: 44 });
    expect(hud.setResizableSpy).not.toHaveBeenCalled();

    vi.advanceTimersByTime(300);
    expect(onSaved).not.toHaveBeenCalled();

    // Urgent drawer height request while minimized must NOT pop mini-orb wide, but caches height for next expand
    wm.setHudHeight(180);
    expect(hud.bounds).toEqual({ x: 1847, y: 979, width: 54, height: 44 });

    wm.setHudMinimized(false);
    expect(hud.bounds).toEqual({ x: 1548, y: 844, width: 356, height: 180 });
    expect(onSaved).not.toHaveBeenCalled();

    // On the left the orb stays at the left end of the bar
    const leftWm = new WindowManager(() => {});
    leftWm.ensureHudWindow({
      ...DEFAULT_NEXUS_SETTINGS,
      hudPosition: { x: 16, y: 970 },
    });
    const leftHud = createdWindows[1];
    leftWm.setHudMinimized(true);
    expect(leftHud.bounds).toEqual({ x: 19, y: 979, width: 54, height: 44 });
  });

  it('drags mini-orb smoothly via dragHud, leaves it where it was dropped, and saves only on drag end', async () => {
    vi.useFakeTimers();
    const { WindowManager } = await import('../../src/main/windows/windowManager');
    const onSaved = vi.fn();
    const wm = new WindowManager(onSaved);

    wm.ensureHudWindow({
      ...DEFAULT_NEXUS_SETTINGS,
      hudMinimized: true,
    });
    const hud = createdWindows[0];
    expect(hud.bounds).toEqual({ x: 1847, y: 979, width: 54, height: 44 });

    wm.dragHud('start', 0, 0);
    wm.dragHud('move', -1839, -971);
    expect(hud.bounds).toEqual({ x: 8, y: 8, width: 54, height: 44 });

    // Mid-drag debounce must NOT save yet
    vi.advanceTimersByTime(300);
    expect(hud.bounds).toEqual({ x: 8, y: 8, width: 54, height: 44 });
    expect(onSaved).not.toHaveBeenCalled();

    wm.dragHud('end', -1839, -971);
    expect(hud.bounds).toEqual({ x: 8, y: 8, width: 54, height: 44 });
    expect(onSaved).toHaveBeenCalledWith({ x: 7, y: 8 });

    wm.setHudMinimized(false);
    expect(hud.bounds).toEqual({ x: 7, y: 8, width: 356, height: 54 });
  });

  it('keeps the orb where it was dropped anywhere on the screen, through expanding, minimizing and a restart', async () => {
    vi.useFakeTimers();
    const { WindowManager } = await import('../../src/main/windows/windowManager');
    for (const x of [0, 300, 700, 940, 1000, 1100, 1500, 1866]) {
      for (const y of [0, 12, 25, 500, 1036]) {
        createdWindows.length = 0;
        const onSaved = vi.fn();
        const wm = new WindowManager(onSaved);
        wm.ensureHudWindow({ ...DEFAULT_NEXUS_SETTINGS, hudMinimized: true });
        const hud = createdWindows[0];
        const start = { ...hud.bounds };
        wm.dragHud('start');
        wm.dragHud('end', x - start.x, y - start.y);
        const dropped = { ...hud.bounds };
        expect(Math.abs(dropped.x - x)).toBeLessThanOrEqual(1);
        expect(Math.abs(dropped.y - y)).toBeLessThanOrEqual(1);

        wm.setHudMinimized(false);
        expect(hud.bounds.x).toBeGreaterThanOrEqual(0);
        expect(hud.bounds.x + hud.bounds.width).toBeLessThanOrEqual(1920);
        wm.setHudMinimized(true);
        expect(hud.bounds).toEqual(dropped);

        const restarted = new WindowManager(() => {});
        restarted.ensureHudWindow({
          ...DEFAULT_NEXUS_SETTINGS,
          hudMinimized: true,
          hudPosition: onSaved.mock.lastCall![0],
        });
        expect(createdWindows[1].bounds).toEqual(dropped);
      }
    }
  });

  it('leaves the bar flush against any edge, and brings it back only when it was dropped partly off screen', async () => {
    vi.useFakeTimers();
    const { WindowManager } = await import('../../src/main/windows/windowManager');
    const wm = new WindowManager(() => {});
    wm.ensureHudWindow(DEFAULT_NEXUS_SETTINGS);
    const hud = createdWindows[0];
    const dropAt = (x: number, y: number) => {
      hud.bounds = { ...hud.bounds, x, y };
      for (const cb of hud.handlers.get('moved') ?? []) {
        cb();
      }
      vi.advanceTimersByTime(250);
      return [hud.bounds.x, hud.bounds.y];
    };
    expect(dropAt(0, 0)).toEqual([0, 0]);
    expect(dropAt(1564, 0)).toEqual([1564, 0]);
    expect(dropAt(1564, 986)).toEqual([1564, 986]);
    expect(dropAt(10, 980)).toEqual([10, 980]);
    // The taskbar is part of the screen too
    expect(dropAt(16, 1026)).toEqual([16, 1026]);
    expect(dropAt(1800, 1060)).toEqual([1564, 1026]);
  });

  it('stays above the taskbar while it sits on it, and leaves the window order alone elsewhere', async () => {
    vi.useFakeTimers();
    const { WindowManager } = await import('../../src/main/windows/windowManager');
    const wm = new WindowManager(() => {});
    // 1010 + 54 reaches past the work area's bottom at 1040
    wm.ensureHudWindow({ ...DEFAULT_NEXUS_SETTINGS, hudPosition: { x: 16, y: 1010 } });
    const hud = createdWindows[0];
    expect(hud.bounds.y).toBe(1010);
    for (const cb of hud.handlers.get('ready-to-show') ?? []) {
      await cb();
    }
    vi.advanceTimersByTime(200);
    expect(hud.moveTopSpy).toHaveBeenCalled();

    hud.bounds = { ...hud.bounds, y: 900 };
    hud.moveTopSpy.mockClear();
    vi.advanceTimersByTime(1000);
    expect(hud.moveTopSpy).not.toHaveBeenCalled();
  });

  it('does not pull the bar back to its old place when its height changes during a drag', async () => {
    vi.useFakeTimers();
    const { WindowManager } = await import('../../src/main/windows/windowManager');
    const onSaved = vi.fn();
    const wm = new WindowManager(onSaved);
    wm.ensureHudWindow(DEFAULT_NEXUS_SETTINGS);
    const hud = createdWindows[0];
    const emit = (event: string) => {
      for (const cb of hud.handlers.get(event) ?? []) {
        cb();
      }
    };
    emit('will-move');
    hud.bounds = { x: 600, y: 400, width: 356, height: 54 };
    // Electron repeats any resize made during a drag once the button is released, which would
    // put the bar back where it was at that moment, so the window must be left alone until then
    wm.setHudHeight(180);
    expect(hud.bounds).toEqual({ x: 600, y: 400, width: 356, height: 54 });
    hud.bounds = { x: 620, y: 420, width: 356, height: 54 };
    emit('moved');
    wm.setHudHeight(200);
    expect(hud.bounds).toEqual({ x: 620, y: 420, width: 356, height: 54 });

    vi.advanceTimersByTime(250);
    expect(hud.bounds).toEqual({ x: 620, y: 274, width: 356, height: 200 });
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(onSaved).toHaveBeenCalledWith({ x: 620, y: 420 });

    // Minimizing itself mid-drag must land the orb where the bar was let go
    emit('will-move');
    wm.setHudMinimized(true);
    hud.bounds = { ...hud.bounds, x: 0, y: 840 };
    emit('moved');
    vi.advanceTimersByTime(250);
    expect(hud.bounds).toEqual({ x: 0, y: 996, width: 54, height: 44 });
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

  it('tracks cursor over HTCAPTION drag region and unfocused fast mouse exit via getCursorScreenPoint, and turns solid again on setHudVisible(false)', async () => {
    vi.useFakeTimers();
    const { WindowManager } = await import('../../src/main/windows/windowManager');
    const wm = new WindowManager(() => {});
    wm.ensureHudWindow(DEFAULT_NEXUS_SETTINGS);
    const hud = createdWindows[0];
    for (const cb of hud.handlers.get('ready-to-show') ?? []) {
      await cb();
    }

    expect(hud.opacity).toBe(1);

    // Cursor enters HTCAPTION drag region (1600, 990 inside 1548..1904, 970..1024) without DOM mouseenter
    mockCursorPoint = { x: 1600, y: 990 };
    vi.advanceTimersByTime(200);
    expect(hud.opacity).toBe(0.7);

    // Spurious DOM mouseleave when moving from button onto .app-drag must NOT flicker to solid while cursor is inside bounds
    wm.setHudHover(false);
    expect(hud.opacity).toBe(0.7);

    // Unfocused fast cursor exit without blur or DOM mouseleave turns solid on poll tick
    mockCursorPoint = { x: 800, y: 500 };
    vi.advanceTimersByTime(200);
    expect(hud.opacity).toBe(1);

    // Losing focus with the cursor still inside must not flash it solid
    mockCursorPoint = { x: 1600, y: 990 };
    vi.advanceTimersByTime(200);
    for (const cb of hud.handlers.get('blur') ?? []) {
      cb();
    }
    expect(hud.opacity).toBe(0.7);

    // Hiding HUD via tray makes it solid immediately even if hovered
    mockCursorPoint = { x: 1600, y: 990 };
    wm.setHudHover(true);
    expect(hud.opacity).toBe(0.7);
    wm.setHudVisible(false, { ...DEFAULT_NEXUS_SETTINGS, hudVisible: false });
    expect(hud.opacity).toBe(1);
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

    // Must stay on the upper monitor, NOT clamp y to 0 on primary display!
    expect(hud.bounds.y).toBe(-1070);
    expect(onSaved).toHaveBeenLastCalledWith({ x: 1548, y: -1070 });

    // External OS move while in mini mode must convert the orb's place back to the bar's (1800 / 1866 of 1564)
    onSaved.mockClear();
    wm.setHudMinimized(true);
    hud.bounds = { x: 1800, y: 900, width: 54, height: 44 };
    for (const cb of hud.handlers.get('moved') ?? []) {
      cb();
    }
    vi.advanceTimersByTime(250);

    expect(onSaved).toHaveBeenLastCalledWith({ x: 1509, y: 891 });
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
