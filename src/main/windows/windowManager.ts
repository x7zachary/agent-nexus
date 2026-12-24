import path from 'node:path';
import { BrowserWindow, app, screen } from 'electron';
import {
  isSurfacedUrgent,
  type AlertEvent,
  type DashboardSnapshot,
  type HudDragPhase,
  type NexusSettings,
} from '../../shared/types';
import { getHudQuotaReadings } from '../../shared/hudQuota';
import { resolveUnpackedPath } from '../core/resourcePaths';

export const HUD_WIDTH = 356;
export const HUD_COLLAPSED_HEIGHT = 54;
export const HUD_MINI_WIDTH = 54;
export const HUD_MINI_HEIGHT = 44;
export const HUD_MAX_HEIGHT = 424;
export const HUD_IDLE_OPACITY = 1;
/** See-through enough to show what is underneath, solid enough to still read a command by. */
export const HUD_HOVER_OPACITY = 0.7;
const EDGE_MARGIN_PX = 16;
const HOVER_POLL_INTERVAL_MS = 160;

/**
 * Where something of another size goes to sit at the same relative place along one screen axis.
 * Every place on screen has exactly one counterpart, so the way back leads to where it started.
 */
function keepRelativePlace(
  pos: number,
  areaStart: number,
  areaSize: number,
  fromSize: number,
  toSize: number,
): number {
  const share = Math.max(0, Math.min(1, (pos - areaStart) / Math.max(1, areaSize - fromSize)));
  return Math.round(areaStart + share * Math.max(0, areaSize - toSize));
}

export type HudAutoExpandEvent = 'alert' | 'sync' | 'user_minimize' | 'user_expand';

export function resolveHudAutoExpandState(input: {
  hudMinimized: boolean;
  dndEnabled: boolean;
  urgentCount: number;
  prevAutoExpanded: boolean;
  event: HudAutoExpandEvent;
}): boolean {
  if (
    !input.hudMinimized ||
    input.dndEnabled ||
    input.urgentCount <= 0 ||
    input.event === 'user_minimize' ||
    input.event === 'user_expand'
  ) {
    return false;
  }
  if (input.event === 'alert') {
    return true;
  }
  return input.prevAutoExpanded;
}

export function computeHudSnapshotSignature(snapshot: DashboardSnapshot): string {
  const { counts, settings, deckVisible, hudAutoExpanded, sessions } = snapshot;
  const topUrgent = settings.dndEnabled
    ? []
    : sessions
        .filter(isSurfacedUrgent)
        .slice(0, 3)
        .map((s) => ({
          id: s.id,
          phase: s.phase,
          projectName: s.projectName,
          surface: s.surface,
          title: s.title,
          pendingActionText: s.pendingActionText,
          previewText: s.previewText,
          backgroundTaskCount: s.backgroundTaskCount,
        }));
  return JSON.stringify({
    counts,
    settings,
    deckVisible: Boolean(deckVisible),
    hudAutoExpanded: Boolean(hudAutoExpanded),
    quotaReadings: getHudQuotaReadings(snapshot.quotas),
    topUrgent,
  });
}

export class WindowManager {
  private hudWindow: BrowserWindow | null = null;
  private deckWindow: BrowserWindow | null = null;
  private isQuitting = false;
  private moveDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private hoverPollTimer: ReturnType<typeof setInterval> | null = null;
  private hudOpacity: number | null = null;
  private hudMinimized = false;
  private hudExpandedX: number | null = null;
  private hudAnchorBottomY: number | null = null;
  private lastExpandedHeight = HUD_COLLAPSED_HEIGHT;
  private programmaticHudPos: { x: number; y: number } | null = null;
  /** From the first movement of a drag by the title area until the dropped window is settled. */
  private hudBeingDragged = false;
  private dragOriginBounds: { x: number; y: number; width: number; height: number } | null = null;
  private lastHudSnapshotSig: string | null = null;
  private lastDeckSnapshotSig: string | null = null;
  private popupPatchInFlight: Promise<void> | null = null;
  private displayChangeHandler: (() => void) | null = null;
  private readonly reloadTimestamps = new Map<'hud' | 'deck', number[]>();
  private readonly onPositionSaved: (pos: { x: number; y: number }) => void;
  private readonly onMakeFramelessPopup?: (nativeHandle: Buffer) => Promise<boolean>;
  private readonly onDeckVisibilityChanged?: () => void;

  constructor(
    onPositionSaved: (pos: { x: number; y: number }) => void,
    onMakeFramelessPopup?: (nativeHandle: Buffer) => Promise<boolean>,
    onDeckVisibilityChanged?: () => void,
  ) {
    this.onPositionSaved = onPositionSaved;
    this.onMakeFramelessPopup = onMakeFramelessPopup;
    this.onDeckVisibilityChanged = onDeckVisibilityChanged;
  }

  private applyHudOpacity(win: BrowserWindow, opacity: number): void {
    if (!win.isDestroyed() && typeof win.setOpacity === 'function') {
      if (this.hudOpacity !== opacity) {
        this.hudOpacity = opacity;
        win.setOpacity(opacity);
      }
    }
  }

  private isCursorInsideHud(): boolean | null {
    if (
      !this.hudWindow ||
      this.hudWindow.isDestroyed() ||
      typeof screen.getCursorScreenPoint !== 'function'
    ) {
      return null;
    }
    if (typeof this.hudWindow.isVisible === 'function' && !this.hudWindow.isVisible()) {
      return false;
    }
    const pt = screen.getCursorScreenPoint();
    const b = this.hudWindow.getBounds();
    return pt.x >= b.x && pt.x < b.x + b.width && pt.y >= b.y && pt.y < b.y + b.height;
  }

  private startHudHoverWatch(): void {
    if (this.hoverPollTimer || typeof screen.getCursorScreenPoint !== 'function') {
      return;
    }
    this.hoverPollTimer = setInterval(() => {
      if (!this.hudWindow || this.hudWindow.isDestroyed()) {
        this.stopHudHoverWatch();
        return;
      }
      this.keepHudAboveTaskbar(this.hudWindow);
      const inside = this.isCursorInsideHud();
      if (inside !== null) {
        this.applyHudOpacity(this.hudWindow, inside ? HUD_HOVER_OPACITY : HUD_IDLE_OPACITY);
      }
    }, HOVER_POLL_INTERVAL_MS);
    (this.hoverPollTimer as { unref?: () => void }).unref?.();
  }

  /** The taskbar is always-on-top as well, so any click on it would bury a HUD placed there. */
  private keepHudAboveTaskbar(win: BrowserWindow): void {
    const b = win.getBounds();
    const free = screen.getDisplayNearestPoint({
      x: b.x + Math.round(b.width / 2),
      y: b.y + Math.round(b.height / 2),
    }).workArea;
    const isOnTaskbar =
      b.x < free.x ||
      b.y < free.y ||
      b.x + b.width > free.x + free.width ||
      b.y + b.height > free.y + free.height;
    if (isOnTaskbar) {
      win.moveTop();
    }
  }

  private stopHudHoverWatch(): void {
    if (this.hoverPollTimer) {
      clearInterval(this.hoverPollTimer);
      this.hoverPollTimer = null;
    }
  }

  private async applyFramelessPopup(win: BrowserWindow): Promise<void> {
    if (!this.onMakeFramelessPopup || win.isDestroyed()) {
      return;
    }
    if (this.popupPatchInFlight) {
      return this.popupPatchInFlight;
    }
    const wrapped = (async () => {
      try {
        await this.onMakeFramelessPopup!(win.getNativeWindowHandle());
      } catch {
        // Ignore native style patch error
      }
    })();
    this.popupPatchInFlight = wrapped;
    try {
      await wrapped;
    } finally {
      if (this.popupPatchInFlight === wrapped) {
        this.popupPatchInFlight = null;
      }
    }
  }

  private attachDisplayListeners(): void {
    if (this.displayChangeHandler || typeof screen.on !== 'function') {
      return;
    }
    this.displayChangeHandler = () => {
      this.reclampHudToVisibleDisplay();
    };
    screen.on('display-added', this.displayChangeHandler);
    screen.on('display-removed', this.displayChangeHandler);
    screen.on('display-metrics-changed', this.displayChangeHandler);
  }

  private detachDisplayListeners(): void {
    if (!this.displayChangeHandler || typeof screen.removeListener !== 'function') {
      return;
    }
    screen.removeListener('display-added', this.displayChangeHandler);
    screen.removeListener('display-removed', this.displayChangeHandler);
    screen.removeListener('display-metrics-changed', this.displayChangeHandler);
    this.displayChangeHandler = null;
  }

  private attachCrashRecovery(win: BrowserWindow, kind: 'hud' | 'deck'): void {
    const wc = win.webContents as {
      on?: (event: string, listener: (...args: unknown[]) => void) => void;
    };
    if (!wc || typeof wc.on !== 'function') {
      return;
    }
    wc.on('render-process-gone', (_event: unknown, details: unknown) => {
      if (this.isQuitting || win.isDestroyed()) {
        return;
      }
      const reason =
        details && typeof details === 'object'
          ? String((details as { reason?: unknown }).reason ?? '')
          : '';
      if (reason === 'clean-exit') {
        return;
      }
      const nowMs = Date.now();
      const recent = (this.reloadTimestamps.get(kind) ?? []).filter((ts) => nowMs - ts < 60_000);
      if (recent.length >= 3) {
        return;
      }
      recent.push(nowMs);
      this.reloadTimestamps.set(kind, recent);
      if (kind === 'hud') {
        this.lastHudSnapshotSig = null;
      } else {
        this.lastDeckSnapshotSig = null;
      }
      this.loadView(win, kind);
    });
  }

  public reclampHudToVisibleDisplay(): void {
    if (!this.hudWindow || this.hudWindow.isDestroyed()) {
      return;
    }
    const bounds = this.hudWindow.getBounds();
    const anchorTopY = (this.hudAnchorBottomY ?? bounds.y + bounds.height) - HUD_COLLAPSED_HEIGHT;
    const safePos = this.resolveSafeHudPosition({
      x: this.hudExpandedX ?? bounds.x,
      y: anchorTopY,
    });
    this.hudExpandedX = safePos.x;
    this.hudAnchorBottomY = safePos.y + HUD_COLLAPSED_HEIGHT;
    const target = this.computeHudTargetBounds(
      this.hudExpandedX,
      this.hudAnchorBottomY,
      this.hudMinimized,
      this.lastExpandedHeight,
    );
    this.applyHudBounds(target);
  }

  public markQuitting(): void {
    this.isQuitting = true;
    this.stopHudHoverWatch();
    this.detachDisplayListeners();
  }

  private getIconPath(): string {
    return resolveUnpackedPath(['icon.ico'], app.getAppPath());
  }

  private getPreloadPath(): string {
    return path.join(__dirname, '..', 'preload.js');
  }

  private loadView(win: BrowserWindow, hash: 'hud' | 'deck'): void {
    const devServerUrl = process.env.VITE_DEV_SERVER_URL;
    if (devServerUrl) {
      void win.loadURL(`${devServerUrl}#${hash}`);
    } else {
      const htmlPath = path.join(app.getAppPath(), 'dist', 'index.html');
      void win.loadFile(htmlPath, { hash });
    }
  }

  private resolveSafeHudPosition(saved?: { x: number; y: number }): { x: number; y: number } {
    const primary = screen.getPrimaryDisplay().workArea;
    if (!saved) {
      return {
        x: primary.x + primary.width - HUD_WIDTH - EDGE_MARGIN_PX,
        y: primary.y + primary.height - HUD_COLLAPSED_HEIGHT - EDGE_MARGIN_PX,
      };
    }

    const display = screen.getDisplayNearestPoint(saved).bounds;
    return {
      x: keepRelativePlace(saved.x, display.x, display.width, HUD_WIDTH, HUD_WIDTH),
      y: keepRelativePlace(
        saved.y,
        display.y,
        display.height,
        HUD_COLLAPSED_HEIGHT,
        HUD_COLLAPSED_HEIGHT,
      ),
    };
  }

  private computeHudTargetBounds(
    fallbackExpandedX: number,
    anchorBottomY: number,
    minimized: boolean,
    expandedHeight: number,
  ): { x: number; y: number; width: number; height: number } {
    const collapsedTopY = anchorBottomY - HUD_COLLAPSED_HEIGHT;
    const area = screen.getDisplayNearestPoint({
      x: fallbackExpandedX,
      y: collapsedTopY,
    }).bounds;

    if (minimized) {
      return {
        x: keepRelativePlace(fallbackExpandedX, area.x, area.width, HUD_WIDTH, HUD_MINI_WIDTH),
        y: keepRelativePlace(
          collapsedTopY,
          area.y,
          area.height,
          HUD_COLLAPSED_HEIGHT,
          HUD_MINI_HEIGHT,
        ),
        width: HUD_MINI_WIDTH,
        height: HUD_MINI_HEIGHT,
      };
    }

    return {
      x: keepRelativePlace(fallbackExpandedX, area.x, area.width, HUD_WIDTH, HUD_WIDTH),
      y: Math.max(area.y, anchorBottomY - expandedHeight),
      width: HUD_WIDTH,
      height: expandedHeight,
    };
  }

  /** Takes the place the user dragged the window to, brought back inside the screen if needed. */
  private settleDroppedHud(dropped: {
    x: number;
    y: number;
    width: number;
    height: number;
  }): void {
    const area = screen.getDisplayNearestPoint({
      x: dropped.x + Math.round(dropped.width / 2),
      y: dropped.y + Math.round(dropped.height / 2),
    }).bounds;
    // It may have been told to minimize or expand meanwhile, so go by what was dropped
    const isOrb = dropped.width < HUD_WIDTH / 2;
    const width = isOrb ? HUD_MINI_WIDTH : HUD_WIDTH;
    const height = isOrb ? HUD_MINI_HEIGHT : HUD_COLLAPSED_HEIGHT;
    // Cards grow upwards from the bar, so it is the bar at the bottom that marks the place
    const barTopY = dropped.y + dropped.height - height;
    const x = keepRelativePlace(dropped.x, area.x, area.width, width, HUD_WIDTH);
    const y = keepRelativePlace(barTopY, area.y, area.height, height, HUD_COLLAPSED_HEIGHT);
    this.hudExpandedX = x;
    this.hudAnchorBottomY = y + HUD_COLLAPSED_HEIGHT;
    this.applyHudBounds(
      this.computeHudTargetBounds(
        x,
        this.hudAnchorBottomY,
        this.hudMinimized,
        this.lastExpandedHeight,
      ),
    );
    this.onPositionSaved({ x, y });
  }

  private applyHudBounds(next: { x: number; y: number; width: number; height: number }): void {
    // Electron repeats a resize made during a drag once the button is released, which would pull
    // the window back; settleDroppedHud applies whatever changed meanwhile
    if (!this.hudWindow || this.hudWindow.isDestroyed() || this.hudBeingDragged) {
      return;
    }
    const bounds = this.hudWindow.getBounds();
    if (
      bounds.x === next.x &&
      bounds.y === next.y &&
      bounds.width === next.width &&
      bounds.height === next.height
    ) {
      return;
    }

    this.programmaticHudPos = { x: next.x, y: next.y };
    if (next.width >= bounds.width && next.height >= bounds.height) {
      this.hudWindow.setMaximumSize(next.width, next.height);
      this.hudWindow.setBounds(next);
      this.hudWindow.setMinimumSize(next.width, next.height);
    } else if (next.width <= bounds.width && next.height <= bounds.height) {
      this.hudWindow.setMinimumSize(next.width, next.height);
      this.hudWindow.setBounds(next);
      this.hudWindow.setMaximumSize(next.width, next.height);
    } else {
      this.hudWindow.setMinimumSize(
        Math.min(bounds.width, next.width),
        Math.min(bounds.height, next.height),
      );
      this.hudWindow.setMaximumSize(
        Math.max(bounds.width, next.width),
        Math.max(bounds.height, next.height),
      );
      this.hudWindow.setBounds(next);
      this.hudWindow.setMinimumSize(next.width, next.height);
      this.hudWindow.setMaximumSize(next.width, next.height);
    }
  }

  public ensureHudWindow(settings: NexusSettings): BrowserWindow {
    if (this.hudWindow && !this.hudWindow.isDestroyed()) {
      return this.hudWindow;
    }

    const expandedPos = this.resolveSafeHudPosition(settings.hudPosition);
    this.hudExpandedX = expandedPos.x;
    this.hudAnchorBottomY = expandedPos.y + HUD_COLLAPSED_HEIGHT;
    this.lastExpandedHeight = HUD_COLLAPSED_HEIGHT;
    this.hudMinimized = Boolean(settings.hudMinimized);
    this.hudOpacity = null;
    this.programmaticHudPos = null;
    this.hudBeingDragged = false;
    this.dragOriginBounds = null;

    const initialBounds = this.computeHudTargetBounds(
      this.hudExpandedX,
      this.hudAnchorBottomY,
      this.hudMinimized,
      this.lastExpandedHeight,
    );

    const win = new BrowserWindow({
      x: initialBounds.x,
      y: initialBounds.y,
      width: initialBounds.width,
      height: initialBounds.height,
      frame: false,
      transparent: false,
      roundedCorners: true,
      backgroundColor: '#0c121d',
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      hasShadow: true,
      title: '',
      show: false,
      icon: this.getIconPath(),
      webPreferences: {
        preload: this.getPreloadPath(),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });

    win.on('page-title-updated', (e) => {
      e.preventDefault();
    });
    win.setTitle('');
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    this.applyHudOpacity(win, HUD_IDLE_OPACITY);

    const initialPopupPatch = this.applyFramelessPopup(win);

    win.once('ready-to-show', async () => {
      await initialPopupPatch;
      await this.applyFramelessPopup(win);
      if (settings.hudVisible && !win.isDestroyed()) {
        win.showInactive();
        this.startHudHoverWatch();
      }
    });

    win.on('blur', () => {
      if (this.isCursorInsideHud() !== true) {
        this.applyHudOpacity(win, HUD_IDLE_OPACITY);
      }
      void this.applyFramelessPopup(win);
    });

    win.on('focus', () => {
      void this.applyFramelessPopup(win);
    });

    win.on('will-move', () => {
      this.hudBeingDragged = true;
      if (this.moveDebounceTimer) {
        clearTimeout(this.moveDebounceTimer);
        this.moveDebounceTimer = null;
      }
    });

    win.on('moved', () => {
      if (!this.hudWindow || this.hudWindow.isDestroyed()) return;
      if (this.dragOriginBounds) return;
      const current = this.hudWindow.getBounds();
      if (
        !this.hudBeingDragged &&
        this.programmaticHudPos &&
        Math.abs(current.x - this.programmaticHudPos.x) <= 1 &&
        Math.abs(current.y - this.programmaticHudPos.y) <= 1
      ) {
        return;
      }
      this.programmaticHudPos = null;
      this.hudBeingDragged = true;

      if (this.moveDebounceTimer) {
        clearTimeout(this.moveDebounceTimer);
      }
      this.moveDebounceTimer = setTimeout(() => {
        this.hudBeingDragged = false;
        if (!this.hudWindow || this.hudWindow.isDestroyed() || this.dragOriginBounds) return;
        this.settleDroppedHud(this.hudWindow.getBounds());
      }, 220);
    });

    this.attachCrashRecovery(win, 'hud');
    this.attachDisplayListeners();
    this.loadView(win, 'hud');
    this.hudWindow = win;
    return win;
  }

  public setHudHover(hovered: boolean): void {
    if (!this.hudWindow || this.hudWindow.isDestroyed()) {
      return;
    }
    if (hovered) {
      this.applyHudOpacity(this.hudWindow, HUD_HOVER_OPACITY);
      this.startHudHoverWatch();
      return;
    }
    if (this.isCursorInsideHud() === true) {
      return;
    }
    this.applyHudOpacity(this.hudWindow, HUD_IDLE_OPACITY);
  }

  public setHudMinimized(minimized: boolean): void {
    this.hudMinimized = minimized;
    if (!this.hudWindow || this.hudWindow.isDestroyed()) {
      return;
    }
    if (minimized) {
      this.applyHudOpacity(this.hudWindow, HUD_IDLE_OPACITY);
    }
    const bounds = this.hudWindow.getBounds();
    const expandedX = this.hudExpandedX ?? bounds.x;
    const anchorBottomY = this.hudAnchorBottomY ?? bounds.y + bounds.height;
    this.hudExpandedX = expandedX;
    this.hudAnchorBottomY = anchorBottomY;

    const target = this.computeHudTargetBounds(
      expandedX,
      anchorBottomY,
      minimized,
      this.lastExpandedHeight,
    );
    this.applyHudBounds(target);
  }

  public dragHud(phase: HudDragPhase, offsetX = 0, offsetY = 0): void {
    if (!this.hudWindow || this.hudWindow.isDestroyed()) {
      return;
    }
    if (this.moveDebounceTimer) {
      clearTimeout(this.moveDebounceTimer);
      this.moveDebounceTimer = null;
      this.hudBeingDragged = false;
    }

    if (phase === 'start') {
      this.dragOriginBounds = this.hudWindow.getBounds();
      return;
    }

    const origin = this.dragOriginBounds ?? this.hudWindow.getBounds();
    if (!this.dragOriginBounds) {
      this.dragOriginBounds = origin;
    }

    const nextX = Math.round(origin.x + offsetX);
    const nextY = Math.round(origin.y + offsetY);

    if (phase === 'move') {
      this.programmaticHudPos = { x: nextX, y: nextY };
      this.hudWindow.setPosition(nextX, nextY, false);
      return;
    }

    this.dragOriginBounds = null;
    this.settleDroppedHud({ ...origin, x: nextX, y: nextY });
  }

  public setHudVisible(visible: boolean, settings: NexusSettings): void {
    const win = this.ensureHudWindow(settings);
    if (visible) {
      void this.applyFramelessPopup(win).then(() => {
        if (!win.isDestroyed()) {
          win.showInactive();
          win.setAlwaysOnTop(true, 'screen-saver');
          this.startHudHoverWatch();
        }
      });
    } else {
      this.stopHudHoverWatch();
      this.applyHudOpacity(win, HUD_IDLE_OPACITY);
      win.hide();
    }
  }

  public setHudHeight(targetHeight: number): void {
    const clamped = Math.round(
      Math.max(HUD_COLLAPSED_HEIGHT, Math.min(HUD_MAX_HEIGHT, targetHeight)),
    );
    this.lastExpandedHeight = clamped;
    if (!this.hudWindow || this.hudWindow.isDestroyed() || this.hudMinimized) {
      return;
    }
    const bounds = this.hudWindow.getBounds();
    const expandedX = this.hudExpandedX ?? bounds.x;
    const anchorBottomY = this.hudAnchorBottomY ?? bounds.y + bounds.height;
    this.hudExpandedX = expandedX;
    this.hudAnchorBottomY = anchorBottomY;

    const target = this.computeHudTargetBounds(expandedX, anchorBottomY, false, clamped);
    this.applyHudBounds({
      ...target,
      x: bounds.x,
    });
  }

  public ensureDeckWindow(showImmediately = false): BrowserWindow {
    if (this.deckWindow && !this.deckWindow.isDestroyed()) {
      if (showImmediately) {
        if (this.deckWindow.isMinimized()) {
          this.deckWindow.restore();
        }
        this.deckWindow.show();
        this.deckWindow.focus();
      }
      return this.deckWindow;
    }

    const win = new BrowserWindow({
      width: 1240,
      height: 820,
      minWidth: 960,
      minHeight: 640,
      frame: false,
      backgroundColor: '#070A0F',
      show: false,
      title: 'Agent Nexus',
      icon: this.getIconPath(),
      webPreferences: {
        preload: this.getPreloadPath(),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });

    const notifyDeckVisibility = () => {
      if (this.isDeckExpanded()) {
        this.lastDeckSnapshotSig = null;
      }
      this.onDeckVisibilityChanged?.();
    };
    win.on('show', notifyDeckVisibility);
    win.on('hide', notifyDeckVisibility);
    win.on('minimize', notifyDeckVisibility);
    win.on('restore', notifyDeckVisibility);

    win.once('ready-to-show', () => {
      if (showImmediately) {
        win.show();
        win.focus();
      }
    });

    win.on('close', (e) => {
      if (!this.isQuitting) {
        e.preventDefault();
        win.hide();
      }
    });

    this.attachCrashRecovery(win, 'deck');
    this.loadView(win, 'deck');
    this.deckWindow = win;
    return win;
  }

  public isDeckExpanded(): boolean {
    return Boolean(
      this.deckWindow &&
        !this.deckWindow.isDestroyed() &&
        this.deckWindow.isVisible() &&
        !this.deckWindow.isMinimized(),
    );
  }

  public toggleDeckFromHud(): boolean {
    if (this.isDeckExpanded()) {
      this.deckWindow!.hide();
      return false;
    }
    this.ensureDeckWindow(true);
    return true;
  }

  public toggleDeckWindow(): void {
    if (this.deckWindow && !this.deckWindow.isDestroyed() && this.deckWindow.isVisible()) {
      if (this.deckWindow.isFocused()) {
        this.deckWindow.hide();
        return;
      }
    }
    this.ensureDeckWindow(true);
  }

  public controlDeckWindow(action: 'minimize' | 'maximize' | 'close'): void {
    if (!this.deckWindow || this.deckWindow.isDestroyed()) {
      return;
    }
    if (action === 'minimize') {
      this.deckWindow.minimize();
    } else if (action === 'maximize') {
      if (this.deckWindow.isMaximized()) {
        this.deckWindow.unmaximize();
      } else {
        this.deckWindow.maximize();
      }
    } else if (action === 'close') {
      this.deckWindow.hide();
    }
  }

  public hideDeckIfVisible(): void {
    if (this.deckWindow && !this.deckWindow.isDestroyed() && this.deckWindow.isVisible()) {
      this.deckWindow.hide();
    }
  }

  public broadcastSnapshot(snapshot: DashboardSnapshot, force = false): void {
    if (this.hudWindow && !this.hudWindow.isDestroyed()) {
      const hudSig = computeHudSnapshotSignature(snapshot);
      if (force || hudSig !== this.lastHudSnapshotSig) {
        this.lastHudSnapshotSig = hudSig;
        this.hudWindow.webContents.send('nexus:snapshot', snapshot);
      }
    }
    if (this.deckWindow && !this.deckWindow.isDestroyed() && this.isDeckExpanded()) {
      const deckSig = JSON.stringify(snapshot);
      if (force || deckSig !== this.lastDeckSnapshotSig) {
        this.lastDeckSnapshotSig = deckSig;
        this.deckWindow.webContents.send('nexus:snapshot', snapshot);
      }
    }
  }

  public broadcastAlert(alert: AlertEvent): void {
    // Send alert only to HUD if always visible, else to Deck so audio plays exactly once!
    const audioHost =
      this.hudWindow && !this.hudWindow.isDestroyed()
        ? this.hudWindow
        : this.deckWindow && !this.deckWindow.isDestroyed()
          ? this.deckWindow
          : null;
    if (audioHost) {
      audioHost.webContents.send('nexus:alert', alert);
    }
  }
}
