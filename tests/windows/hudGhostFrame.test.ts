import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_NEXUS_SETTINGS } from '../../src/shared/types';

const browserWindowCalls: Array<Record<string, unknown>> = [];
const mockSetResizable = vi.fn();
const mockSetMinimumSize = vi.fn();
const mockSetMaximumSize = vi.fn();
const mockSetTitle = vi.fn();
const mockShowInactive = vi.fn();
const mockLoadFile = vi.fn((_p?: string, _opts?: unknown) => Promise.resolve());
let currentBounds = { x: 1400, y: 16, width: 356, height: 54 };
const eventHandlers = new Map<string, (...args: unknown[]) => void>();
const wcEventHandlers = new Map<string, (...args: unknown[]) => void>();
let mockWorkArea = { x: 0, y: 0, width: 1920, height: 1040 };

vi.mock('electron', () => {
  class MockBrowserWindow {
    public webContents = {
      send: vi.fn(),
      on: (evt: string, cb: (...args: unknown[]) => void) => {
        wcEventHandlers.set(evt, cb);
      },
    };
    constructor(opts: Record<string, unknown>) {
      browserWindowCalls.push(opts);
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
    public setTitle(t: string): void {
      mockSetTitle(t);
    }
    public getNativeWindowHandle(): Buffer {
      const b = Buffer.alloc(8);
      b.writeBigUInt64LE(0x123456n, 0);
      return b;
    }
    public showInactive(): void {
      mockShowInactive();
    }
    public once(evt: string, cb: (...args: unknown[]) => void): void {
      eventHandlers.set(evt, cb);
    }
    public on(evt: string, cb: (...args: unknown[]) => void): void {
      eventHandlers.set(evt, cb);
    }
    public loadFile(p?: string, opts?: unknown): Promise<void> {
      return mockLoadFile(p, opts);
    }
    public loadURL(): Promise<void> {
      return Promise.resolve();
    }
    public getBounds() {
      return { ...currentBounds };
    }
    public setBounds(next: { x: number; y: number; width: number; height: number }): void {
      currentBounds = { ...next };
    }
    public setResizable(val: boolean): void {
      mockSetResizable(val);
    }
    public setMinimumSize(w: number, h: number): void {
      mockSetMinimumSize(w, h);
    }
    public setMaximumSize(w: number, h: number): void {
      mockSetMaximumSize(w, h);
    }
  }

  return {
    BrowserWindow: MockBrowserWindow,
    app: {
      getAppPath: () => path.resolve(__dirname, '../..'),
    },
    screen: {
      getPrimaryDisplay: () => ({ bounds: { ...mockWorkArea }, workArea: { ...mockWorkArea } }),
      getDisplayNearestPoint: () => ({ bounds: { ...mockWorkArea }, workArea: { ...mockWorkArea } }),
      on: vi.fn(),
      removeListener: vi.fn(),
    },
  };
});

describe('HUD ghost white frame & native tooltip suppression on Windows 11', () => {
  it('configures hudWindow with transparent:false + Win11 roundedCorners:true (bypassing Electron 35 transparent DWM titlebar bug), enforces WS_POPUP, and resizes without calling setResizable', async () => {
    const { WindowManager } = await import('../../src/main/windows/windowManager');
    const order: string[] = [];
    mockShowInactive.mockImplementation(() => order.push('showInactive'));
    const makePopupSpy = vi.fn(async () => {
      order.push('makePopup');
      return true;
    });

    const wm = new WindowManager(() => {}, makePopupSpy);
    wm.ensureHudWindow(DEFAULT_NEXUS_SETTINGS);

    expect(browserWindowCalls).toHaveLength(1);
    const opts = browserWindowCalls[0];
    expect(opts.frame).toBe(false);
    expect(opts.transparent).toBe(false);
    expect(opts.roundedCorners).toBe(true);
    expect(opts.backgroundColor).toBe('#0c121d');
    expect(opts.title).toBe('');

    const readyHandler = eventHandlers.get('ready-to-show');
    await readyHandler?.();
    expect(makePopupSpy).toHaveBeenCalled();
    expect(order[0]).toBe('makePopup');
    expect(order[order.length - 1]).toBe('showInactive');

    const blurHandler = eventHandlers.get('blur');
    expect(blurHandler).toBeTypeOf('function');
    const callsBeforeBlur = makePopupSpy.mock.calls.length;
    blurHandler?.();
    expect(makePopupSpy.mock.calls.length).toBeGreaterThan(callsBeforeBlur);

    const titleHandler = eventHandlers.get('page-title-updated');
    expect(titleHandler).toBeTypeOf('function');
    const preventDefault = vi.fn();
    titleHandler?.({ preventDefault });
    expect(preventDefault).toHaveBeenCalledTimes(1);

    wm.setHudHeight(180);
    expect(mockSetResizable).not.toHaveBeenCalled();
    expect(mockSetMinimumSize).toHaveBeenCalledWith(356, 180);
    expect(mockSetMaximumSize).toHaveBeenCalledWith(356, 180);
    expect(currentBounds.height).toBe(180);

    wm.setHudHeight(54);
    expect(mockSetResizable).not.toHaveBeenCalled();
    expect(currentBounds.height).toBe(54);
  });

  it('fills 100% of hudWindow with zero outer transparent margin and zero native HTML title tooltips', () => {
    const rootDir = path.resolve(__dirname, '../..');
    const hudSource = fs.readFileSync(
      path.join(rootDir, 'src', 'renderer', 'views', 'HudPillView.tsx'),
      'utf-8',
    );
    const indexHtml = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf-8');

    expect(hudSource).not.toMatch(/\btitle\s*=/);
    expect(hudSource).not.toContain('px-2 pt-1.5 pb-2');
    expect(indexHtml).toMatch(/<title><\/title>/);
  });

  it('avoids GPU-heavy backdrop-filter on opaque .hud-glass and removes Framer Motion infinite JS loops from NeuralOrb', () => {
    const rootDir = path.resolve(__dirname, '../..');
    const themeCss = fs.readFileSync(
      path.join(rootDir, 'src', 'renderer', 'styles', 'theme.css'),
      'utf-8',
    );
    const hudGlassMatch = themeCss.match(/\.hud-glass\s*\{[^}]*\}/);
    expect(hudGlassMatch).not.toBeNull();
    expect(hudGlassMatch![0]).not.toContain('backdrop-filter');

    const orbSource = fs.readFileSync(
      path.join(rootDir, 'src', 'renderer', 'components', 'NeuralOrb.tsx'),
      'utf-8',
    );
    expect(orbSource).not.toContain('framer-motion');
    expect(orbSource).not.toMatch(/repeat\s*:\s*Infinity/);
  });

  it('reclamps off-screen HUD back into visible display workArea without calling setResizable and recovers from render-process-gone', async () => {
    const { WindowManager } = await import('../../src/main/windows/windowManager');
    mockSetResizable.mockClear();
    mockLoadFile.mockClear();
    wcEventHandlers.clear();
    mockWorkArea = { x: 0, y: 0, width: 1920, height: 1040 };

    const wm = new WindowManager(() => {});
    wm.ensureHudWindow({
      ...DEFAULT_NEXUS_SETTINGS,
      hudPosition: { x: 1800, y: 900 },
    });
    expect(mockLoadFile).toHaveBeenCalledTimes(1);

    // Simulate unplugging secondary monitor (workArea shrinks to 1280x720)
    mockWorkArea = { x: 0, y: 0, width: 1280, height: 720 };
    wm.reclampHudToVisibleDisplay();
    expect(mockSetResizable).not.toHaveBeenCalled();
    expect(currentBounds.x + currentBounds.width).toBeLessThanOrEqual(1280);
    expect(currentBounds.y + currentBounds.height).toBeLessThanOrEqual(720);

    // Simulate unexpected renderer crash -> reloads view once
    const goneHandler = wcEventHandlers.get('render-process-gone');
    expect(goneHandler).toBeTypeOf('function');
    goneHandler?.({}, { reason: 'crashed' });
    expect(mockLoadFile).toHaveBeenCalledTimes(2);
  });
});
