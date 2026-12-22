import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { app, globalShortcut, ipcMain, shell } from 'electron';
import type {
  AgentSession,
  AlertEvent,
  HookInstallStatus,
  HudDragPhase,
  NexusSettings,
} from '../shared/types';
import { AntigravityAdapter } from './adapters/antigravityAdapter';
import { ClaudeAdapter } from './adapters/claudeAdapter';
import { CodexAdapter } from './adapters/codexAdapter';
import { PollProfiler } from './core/pollProfiler';
import { resolveUnpackedPath } from './core/resourcePaths';
import { StateStore } from './core/stateStore';
import {
  getDefaultHookTargetPaths,
  getHookInstallStatus,
  installHooks,
  needsInstalledHooksSync,
  uninstallHooks,
} from './hooks/hookInstaller';
import { startHookServer, type RunningHookServer } from './hooks/hookServer';
import { AgyQuotaPoller } from './quota/quotaTracker';
import { didSessionJumpSucceed, resolveSessionJumpPlan } from './windows/deepLinkResolver';
import { TrayManager } from './windows/trayManager';
import { Win32Bridge } from './windows/win32Bridge';
import {
  WindowManager,
  resolveHudAutoExpandState,
  type HudAutoExpandEvent,
} from './windows/windowManager';

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  void bootstrapApp();
}

async function bootstrapApp(): Promise<void> {
  app.setAppUserModelId('com.agentnexus.desktop');
  app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

  await app.whenReady();

  const stateFilePath = path.join(app.getPath('userData'), 'nexus-state.json');
  const store = new StateStore(stateFilePath, { readyReviewSettleMs: 2400 });
  const agyAdapter = new AntigravityAdapter();
  const claudeAdapter = new ClaudeAdapter();
  const codexAdapter = new CodexAdapter();
  const win32 = new Win32Bridge(
    resolveUnpackedPath(['scripts', 'win32-helper.ps1'], app.getAppPath()),
    path.join(app.getPath('userData'), 'focus-diagnostics.json'),
  );

  let hookServerPort = 47821;
  const hookPaths = getDefaultHookTargetPaths(app.getAppPath());
  let cachedHooksState: HookInstallStatus | null = null;

  const refreshHooksState = (): HookInstallStatus => {
    cachedHooksState = getHookInstallStatus(hookPaths, hookServerPort);
    return cachedHooksState;
  };

  const getHooksState = (): HookInstallStatus => cachedHooksState ?? refreshHooksState();

  const windowManager = new WindowManager(
    (pos) => {
      store.updateSettings({ hudPosition: pos });
      pushSnapshot();
    },
    (nativeHandle) => win32.makeFramelessPopup(nativeHandle),
    () => {
      if (windowManager.isDeckExpanded()) {
        refreshHooksState();
      }
      pushSnapshot();
    },
  );

  const applyAutoLaunch = (enabled: boolean): void => {
    if (!app.isPackaged) {
      return;
    }
    try {
      app.setLoginItemSettings({
        openAtLogin: enabled,
        args: ['--minimized'],
      });
    } catch {
      // Ignore login item errors in restricted environments
    }
  };

  let hudAutoExpanded = false;

  const syncHudAutoExpand = (event: HudAutoExpandEvent): boolean => {
    const settings = store.getSettings();
    const baseSnapshot = store.getDashboardSnapshot(getHooksState());
    const urgentCount = baseSnapshot.counts.waiting + baseSnapshot.counts.review;
    const nextAuto = resolveHudAutoExpandState({
      hudMinimized: Boolean(settings.hudMinimized),
      dndEnabled: settings.dndEnabled,
      urgentCount,
      prevAutoExpanded: hudAutoExpanded,
      event,
    });
    hudAutoExpanded = nextAuto;
    const effectiveMinimized = Boolean(settings.hudMinimized) && !nextAuto;
    windowManager.setHudMinimized(effectiveMinimized);
    return nextAuto;
  };

  const handleUpdateSettings = (patch: Partial<NexusSettings>): NexusSettings => {
    const updated = store.updateSettings(patch);
    if (
      patch.soundEnabled === false ||
      patch.soundProfile === 'desk' ||
      patch.ttsEnabled === false ||
      patch.dndEnabled === true
    ) {
      win32.stopSpeaking();
    }
    if (patch.hudVisible !== undefined) {
      windowManager.setHudVisible(updated.hudVisible, updated);
    }
    if (patch.hudMinimized === true) {
      syncHudAutoExpand('user_minimize');
    } else if (patch.hudMinimized === false) {
      syncHudAutoExpand('user_expand');
    } else if (patch.dndEnabled !== undefined) {
      syncHudAutoExpand('sync');
    }
    if (patch.autoLaunch !== undefined) {
      applyAutoLaunch(updated.autoLaunch);
    }
    pushSnapshot();
    return updated;
  };

  const handleCreateShortcut = async (): Promise<boolean> => {
    const desktopDir = app.getPath('desktop');
    const shortcutPath = path.join(desktopDir, 'Agent Nexus.lnk');
    const targetPath = process.execPath;
    const iconPath = resolveUnpackedPath(['icon.ico'], app.getAppPath());
    return win32.createDesktopShortcut(targetPath, shortcutPath, iconPath);
  };

  let hookServer: RunningHookServer | null = null;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let isShuttingDown = false;
  let quotaStartupTimer: ReturnType<typeof setTimeout> | null = null;
  let quotaIntervalTimer: ReturnType<typeof setInterval> | null = null;

  const agyQuotaPoller = new AgyQuotaPoller({
    minCooldownMs: 180_000,
    initialQuota: store.getQuotas().antigravity,
    onQuota: (q) => {
      store.updateProviderQuota(q);
      pushSnapshot();
    },
  });

  const trayManager = new TrayManager({
    onOpenDeck: () => windowManager.ensureDeckWindow(true),
    onUpdateSettings: (patch) => {
      handleUpdateSettings(patch);
    },
    onAcknowledgeAll: () => {
      win32.stopSpeaking();
      store.acknowledgeAll();
      pushSnapshot();
    },
    onCreateShortcut: () => {
      void handleCreateShortcut();
    },
    onQuit: () => {
      windowManager.markQuitting();
      app.quit();
    },
  });

  const dispatchAlerts = (alerts: AlertEvent[]): void => {
    if (alerts.length === 0) return;
    const settings = store.getSettings();
    if (!settings.dndEnabled && settings.hudMinimized) {
      syncHudAutoExpand('alert');
      pushSnapshot();
    }
    if (settings.dndEnabled || !settings.soundEnabled) return;

    for (const alert of alerts) {
      if (settings.soundProfile === 'away') {
        // Away mode: Claude-style Alarm05.wav chime (no TTS speech)
        win32.speakAlert(alert, true);
      } else {
        // Desk mode: subtle WebAudio harmonic chime in renderer
        windowManager.broadcastAlert(alert);
      }
    }
  };

  const getFullSnapshot = () => ({
    ...store.getDashboardSnapshot(getHooksState()),
    deckVisible: windowManager.isDeckExpanded(),
    hudAutoExpanded,
  });

  const pushSnapshot = (): void => {
    syncHudAutoExpand('sync');
    const snapshot = getFullSnapshot();
    windowManager.broadcastSnapshot(snapshot);
    trayManager.update(snapshot);
  };

  const pollProfiler = new PollProfiler(120);
  let pollPassCount = 0;
  let lastSlowLogAtMs = 0;
  const appBootedAtMs = Date.now();
  const knownHeadlessSessionIds = new Set<string>();
  const recordHeadlessSession = (sessionId: string): void => {
    if (!sessionId) return;
    knownHeadlessSessionIds.add(sessionId);
    if (knownHeadlessSessionIds.size > 512) {
      const oldest = knownHeadlessSessionIds.values().next().value;
      if (oldest) {
        knownHeadlessSessionIds.delete(oldest);
      }
    }
  };

  let cachedTermCheck: {
    atMs: number;
    ok: boolean;
    hasGenericTerminalWindow: boolean;
    reachablePids: Record<number, boolean>;
  } = {
    atMs: 0,
    ok: false,
    hasGenericTerminalWindow: true,
    reachablePids: {},
  };
  let termCheckInFlight = false;

  const refreshTerminalVisibilityAsync = (pids: number[], nowMs: number): void => {
    if (termCheckInFlight || isShuttingDown) return;
    const hasUncachedPid = pids.some((p) => !(p in cachedTermCheck.reachablePids));
    if (!hasUncachedPid && nowMs - cachedTermCheck.atMs < 4000) {
      return;
    }
    termCheckInFlight = true;
    void win32
      .inspectTerminalHosts(pids, 900)
      .then((res) => {
        if (res.ok) {
          cachedTermCheck = {
            atMs: Date.now(),
            ok: true,
            hasGenericTerminalWindow: res.hasGenericTerminalWindow,
            reachablePids: res.reachablePids,
          };
        }
      })
      .catch(() => {
        // Keep previous cached terminal check
      })
      .finally(() => {
        termCheckInFlight = false;
      });
  };

  const filterVisibleTerminalSessions = (
    sessions: AgentSession[],
    isBootstrap: boolean,
  ): AgentSession[] =>
    sessions.filter((s) => {
      if (knownHeadlessSessionIds.has(s.id)) {
        return false;
      }
      if (s.surface !== 'terminal' || !cachedTermCheck.ok) {
        return true;
      }
      if (s.pid && s.pid in cachedTermCheck.reachablePids) {
        if (!cachedTermCheck.reachablePids[s.pid]) {
          recordHeadlessSession(s.id);
          return false;
        }
        return true;
      }
      if (!cachedTermCheck.hasGenericTerminalWindow) {
        if (
          s.phase === 'RUNNING' ||
          s.phase === 'WAITING_ACTION' ||
          (!isBootstrap && s.updatedAtMs >= appBootedAtMs)
        ) {
          recordHeadlessSession(s.id);
          return false;
        }
        return isBootstrap;
      }
      return true;
    });

  const runPollPass = (isBootstrap: boolean): void => {
    const now = Date.now();
    const t0 = performance.now();
    const rawAgySessions = agyAdapter.poll(now);
    const t1 = performance.now();
    const rawClaudeSessions = claudeAdapter.poll(now);
    const t2 = performance.now();
    const rawCodexSessions = codexAdapter.poll(now);
    const t3 = performance.now();

    const hasAnyTerminalSession =
      rawAgySessions.some((s) => s.surface === 'terminal') ||
      rawClaudeSessions.some((s) => s.surface === 'terminal') ||
      rawCodexSessions.some((s) => s.surface === 'terminal');
    if (hasAnyTerminalSession || now - cachedTermCheck.atMs >= 15_000) {
      const activeTerminalPids = rawClaudeSessions
        .filter((s) => s.surface === 'terminal' && typeof s.pid === 'number' && s.pid > 0)
        .map((s) => s.pid!);
      refreshTerminalVisibilityAsync(activeTerminalPids, now);
    }

    const agySessions = filterVisibleTerminalSessions(rawAgySessions, isBootstrap);
    const claudeSessions = filterVisibleTerminalSessions(rawClaudeSessions, isBootstrap);
    const codexSessions = filterVisibleTerminalSessions(rawCodexSessions, isBootstrap);

    const a1 = store.ingestSnapshot('antigravity', agySessions, isBootstrap, now);
    const a2 = store.ingestSnapshot('claude', claudeSessions, isBootstrap, now);
    const a3 = store.ingestSnapshot('codex', codexSessions, isBootstrap, now);
    const claudeQuota = claudeAdapter.getLatestQuota(now);
    if (claudeQuota) {
      store.updateProviderQuota(claudeQuota);
    }
    const codexQuota = codexAdapter.getLatestQuota(now);
    if (codexQuota) {
      store.updateProviderQuota(codexQuota);
    }
    store.updateAdapterHealth(agyAdapter.getHealth());
    store.updateAdapterHealth(claudeAdapter.getHealth());
    store.updateAdapterHealth(codexAdapter.getHealth());
    pushSnapshot();
    const t4 = performance.now();

    pollPassCount++;
    const sample = {
      antigravityMs: t1 - t0,
      claudeMs: t2 - t1,
      codexMs: t3 - t2,
      storeMs: t4 - t3,
      totalMs: t4 - t0,
    };
    pollProfiler.record(sample);
    if (
      (process.env.NEXUS_PROFILE_POLL === '1' && pollPassCount % 30 === 0) ||
      (!isBootstrap && sample.totalMs >= 300 && now - lastSlowLogAtMs >= 60_000)
    ) {
      lastSlowLogAtMs = now;
      const summary = pollProfiler.getSummary();
      console.warn('[nexus:poll-profile]', JSON.stringify(summary));
    }

    dispatchAlerts([...a1, ...a2, ...a3]);
  };

  hookServer = await startHookServer(store, {
    preferredPort: 47821,
    portFilePath: hookPaths.portFilePath,
    isSubagentId: (rawId) => agyAdapter.isKnownSubagent(rawId),
    hasActiveChildren: (rawId) => agyAdapter.hasActiveChildSubagents(rawId),
    isTerminalProcessVisible: async (parentPid) => {
      const res = await win32.inspectTerminalHosts([parentPid], 95);
      if (!res.ok) {
        return true;
      }
      cachedTermCheck = {
        atMs: Date.now(),
        ok: true,
        hasGenericTerminalWindow: res.hasGenericTerminalWindow,
        reachablePids: { ...cachedTermCheck.reachablePids, ...res.reachablePids },
      };
      return res.reachablePids[parentPid] ?? res.hasGenericTerminalWindow;
    },
    onHeadlessSessionDetected: (sessionId) => {
      recordHeadlessSession(sessionId);
    },
    onStateChanged: () => pushSnapshot(),
    onAlert: (alert) => dispatchAlerts([alert]),
    onAntigravityTurnStopped: () => {
      void agyQuotaPoller.refresh(false);
    },
  });
  hookServerPort = hookServer.port;

  // Seamlessly sync already-mounted hooks (upgrades v1.0 statusLine, stable bridge path, and token-aware bridges)
  if (needsInstalledHooksSync(hookPaths)) {
    try {
      installHooks(hookPaths, hookServerPort);
    } catch {
      // Ignore upgrade errors on locked settings files
    }
  }
  refreshHooksState();

  // Prime Win32 terminal host snapshot before initial cold-start bootstrap pass
  try {
    const initTerm = await win32.inspectTerminalHosts([], 1200);
    if (initTerm.ok) {
      cachedTermCheck = {
        atMs: Date.now(),
        ok: true,
        hasGenericTerminalWindow: initTerm.hasGenericTerminalWindow,
        reachablePids: initTerm.reachablePids,
      };
    }
  } catch {
    // Fail-open if Win32 helper fails to start
  }

  // Initial cold-start bootstrap pass (silently baselines historical completed tasks to IDLE)
  runPollPass(true);

  const initialSettings = store.getSettings();
  const launchedMinimized =
    process.argv.includes('--minimized') || process.env.NEXUS_HEADLESS_SMOKE === '1';

  windowManager.ensureHudWindow(initialSettings);
  if (
    initialSettings.hudMinimized &&
    !initialSettings.dndEnabled &&
    store.getDashboardSnapshot(getHooksState()).counts.waiting > 0
  ) {
    syncHudAutoExpand('alert');
    pushSnapshot();
  }
  windowManager.ensureDeckWindow(!launchedMinimized);
  trayManager.init(getFullSnapshot());

  // Register IPC channels
  ipcMain.handle('nexus:getSnapshot', () => getFullSnapshot());
  ipcMain.handle('nexus:acknowledgeSession', (_e, sessionId: string) => {
    win32.stopSpeaking();
    store.acknowledgeSession(sessionId);
    pushSnapshot();
  });
  ipcMain.handle('nexus:acknowledgeAll', () => {
    win32.stopSpeaking();
    store.acknowledgeAll();
    pushSnapshot();
  });
  ipcMain.handle('nexus:focusSessionWindow', async (_e, sessionId: string) => {
    win32.stopSpeaking();
    const session = store.getSessionById(sessionId);
    if (!session) return false;

    const wasAutoExpanded = hudAutoExpanded;
    const rollback =
      session.phase === 'READY_REVIEW' || session.phase === 'WAITING_ACTION'
        ? store.acknowledgeSessionWithRollback(sessionId)
        : null;
    if (rollback) {
      pushSnapshot();
    }

    const plan = resolveSessionJumpPlan(session);

    // 1. Open direct thread deep-link only for providers whose protocol targets an exact thread ID (Codex Desktop)
    let protocolOpened = false;
    if (plan.primaryDeepLink) {
      try {
        await shell.openExternal(plan.primaryDeepLink);
        protocolOpened = true;
        await new Promise((r) => setTimeout(r, 110));
      } catch {
        protocolOpened = false;
      }
    }

    // 2. Activate exact existing window handle + select matching Windows Terminal tab or Desktop App conversation item
    let res = await win32.focusSessionWindow({
      pid: session.pid,
      rawId: session.rawId,
      provider: session.provider,
      surface: session.surface,
      projectName: session.projectName,
      cwd: session.cwd,
      title: session.title,
      uiaTargetTitle: plan.uiaTargetTitle,
    });

    // 3. Only if no visible Desktop App window exists on screen (hidden to system tray), wake it without spawning a new project window
    if (!res.focused && plan.wakeDeepLink) {
      try {
        await shell.openExternal(plan.wakeDeepLink);
        protocolOpened = true;
        await new Promise((r) => setTimeout(r, 220));
        res = await win32.focusSessionWindow({
          pid: session.pid,
          rawId: session.rawId,
          provider: session.provider,
          surface: session.surface,
          projectName: session.projectName,
          cwd: session.cwd,
          title: session.title,
          uiaTargetTitle: plan.uiaTargetTitle,
        });
      } catch {
        // Ignore tray-wake deep-link error
      }
    }

    const succeeded = didSessionJumpSucceed(session, protocolOpened, res);
    if (!succeeded) {
      console.warn(
        '[nexus:focus-miss]',
        JSON.stringify({
          provider: session.provider,
          surface: session.surface,
          selectionPath: res.selectionPath,
          matchedExe: res.matchedExe,
          matchScore: res.matchScore,
        }),
      );
      if (rollback) {
        store.revertAcknowledge(rollback);
        if (wasAutoExpanded) {
          syncHudAutoExpand('alert');
        }
        pushSnapshot();
      }
      return false;
    }

    // 4. Hide Command Deck after target window has taken focus so Deck never covers the target
    windowManager.hideDeckIfVisible();
    return true;
  });
  ipcMain.handle('nexus:updateSettings', (_e, patch: Partial<NexusSettings>) =>
    handleUpdateSettings(patch),
  );
  ipcMain.handle('nexus:toggleHooks', (_e, enable: boolean) => {
    const status = enable
      ? installHooks(hookPaths, hookServerPort)
      : uninstallHooks(hookPaths, hookServerPort);
    cachedHooksState = status;
    pushSnapshot();
    return status;
  });
  ipcMain.handle('nexus:setHudHeight', (_e, height: number) => {
    windowManager.setHudHeight(height);
  });
  ipcMain.handle('nexus:saveHudPosition', (_e, x: number, y: number) => {
    store.updateSettings({ hudPosition: { x, y } });
    pushSnapshot();
  });
  ipcMain.handle('nexus:openCommandDeck', () => {
    windowManager.ensureDeckWindow(true);
    pushSnapshot();
  });
  ipcMain.handle('nexus:toggleCommandDeck', () => {
    windowManager.toggleDeckFromHud();
    pushSnapshot();
  });
  ipcMain.handle('nexus:setHudHover', (_e, hovered: boolean) => {
    windowManager.setHudHover(Boolean(hovered));
  });
  ipcMain.handle(
    'nexus:dragHud',
    (_e, phase: HudDragPhase, offsetX?: number, offsetY?: number) => {
      windowManager.dragHud(phase, offsetX, offsetY);
    },
  );
  ipcMain.handle('nexus:windowControl', (_e, action: 'minimize' | 'maximize' | 'close') => {
    windowManager.controlDeckWindow(action);
  });
  ipcMain.handle('nexus:createDesktopShortcut', () => handleCreateShortcut());
  ipcMain.handle('nexus:refreshQuotas', async () => {
    runPollPass(false);
    await agyQuotaPoller.refresh(true);
  });

  // Global hotkey Alt+Shift+A
  try {
    globalShortcut.register('Alt+Shift+A', () => {
      windowManager.toggleDeckWindow();
    });
  } catch {
    // Ignore shortcut registration conflict
  }

  app.on('second-instance', (_event, commandLine) => {
    if (!commandLine.includes('--minimized')) {
      windowManager.ensureDeckWindow(true);
    }
  });

  const NORMAL_POLL_MS = 1200;
  const SETTLE_POLL_MS = 600;
  const FAST_WAIT_POLL_MS = 300;
  const scheduleNextPoll = (): void => {
    if (isShuttingDown) {
      return;
    }
    const hasWaiting = store.getSessions().some((s) => s.phase === 'WAITING_ACTION');
    const delayMs = hasWaiting
      ? FAST_WAIT_POLL_MS
      : store.hasPendingReadyReviews()
        ? SETTLE_POLL_MS
        : NORMAL_POLL_MS;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      runPollPass(false);
      scheduleNextPoll();
    }, delayMs);
  };
  scheduleNextPoll();

  if (!process.env.NEXUS_SMOKE_EXIT_MS) {
    quotaStartupTimer = setTimeout(() => {
      void agyQuotaPoller.refresh(false);
    }, 2000);

    quotaIntervalTimer = setInterval(() => {
      const hasActiveAgy = store
        .getSessions()
        .some((s) => s.provider === 'antigravity' && s.phase !== 'IDLE');
      if (hasActiveAgy) {
        void agyQuotaPoller.refresh(false);
      }
    }, 15 * 60_000);
  }

  if (process.env.NEXUS_SMOKE_EXIT_MS) {
    const ms = Number(process.env.NEXUS_SMOKE_EXIT_MS) || 2500;
    setTimeout(() => {
      windowManager.markQuitting();
      app.quit();
    }, ms);
  }

  app.on('before-quit', () => {
    isShuttingDown = true;
    windowManager.markQuitting();
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    if (quotaStartupTimer) {
      clearTimeout(quotaStartupTimer);
      quotaStartupTimer = null;
    }
    if (quotaIntervalTimer) {
      clearInterval(quotaIntervalTimer);
      quotaIntervalTimer = null;
    }
    globalShortcut.unregisterAll();
    trayManager.dispose();
    void hookServer?.close();
    void win32.dispose();
  });
}
