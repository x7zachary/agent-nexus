import {
  spawn,
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import type { AlertEvent, ProviderKind, SurfaceKind } from '../../shared/types';
import type { ForegroundConversation } from '../core/foregroundReadTracker';
import { resolveUnpackedPath } from '../core/resourcePaths';
import { redactSecrets } from '../security/redact';

export interface FocusDiagnosticEntry {
  timestampMs: number;
  provider: ProviderKind;
  surface: SurfaceKind;
  projectName: string;
  focused: boolean;
  selectedItem: boolean;
  matchedExe: string;
  matchedTitle: string;
  matchScore: number;
  selectionPath: string;
  durationMs: number;
}

export interface FocusTarget {
  pid?: number;
  rawId?: string;
  /** Claude Desktop's own session ID, compared with the one in the address of the visible page. */
  hostSessionId?: string;
  provider: ProviderKind;
  surface: SurfaceKind;
  projectName: string;
  cwd?: string;
  title?: string;
  uiaTargetTitle?: string;
  /** Leave the window order alone. */
  selectOnly?: boolean;
  /** Only check whether the target is already on screen; never click anything. */
  activeOnly?: boolean;
}

export interface FocusResult {
  focused: boolean;
  selectedItem: boolean;
  matchedExe: string;
  matchedTitle: string;
  matchScore: number;
  selectionPath: string;
  /** ID of the visible conversation, 'none' when the app shows something else, '' when unreadable. */
  activeId: string;
  /** A Claude window has the target's title, which is that of the session with the focus in it. */
  titleShown: boolean;
}

export class TtsDebouncer {
  private readonly speakFn: (utterance: string) => void;
  private readonly batchWindowMs: number;
  private readonly cooldownMs: number;
  private readonly queue: AlertEvent[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastSpokenAtMs = -Infinity;

  constructor(
    speakFn: (utterance: string) => void,
    batchWindowMs = 650,
    cooldownMs = 8000,
  ) {
    this.speakFn = speakFn;
    this.batchWindowMs = batchWindowMs;
    this.cooldownMs = cooldownMs;
  }

  public enqueue(alert: AlertEvent): void {
    const existingIdx = this.queue.findIndex((a) => a.sessionId === alert.sessionId);
    if (existingIdx >= 0) {
      this.queue[existingIdx] = alert;
    } else {
      this.queue.push(alert);
    }

    if (this.timer) {
      return;
    }

    const now = Date.now();
    const sinceLast = now - this.lastSpokenAtMs;
    const delay =
      sinceLast >= this.cooldownMs
        ? this.batchWindowMs
        : Math.max(this.batchWindowMs, this.cooldownMs - sinceLast);

    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, delay);
  }

  private flush(): void {
    if (this.queue.length === 0) {
      return;
    }
    const items = this.queue.splice(0, this.queue.length);
    this.lastSpokenAtMs = Date.now();

    if (items.length === 1) {
      const a = items[0];
      if (a.phase === 'WAITING_ACTION') {
        const suffix =
          a.waitReason === 'plan_review'
            ? '计划待你审阅'
            : a.waitReason === 'question' || a.waitReason === 'elicitation'
              ? '等待你选择'
              : '等待你确认';
        this.speakFn(`${a.projectName}，${suffix}`);
      } else {
        this.speakFn(`${a.projectName}，任务已完成`);
      }
      return;
    }

    const waitingCount = items.filter((a) => a.phase === 'WAITING_ACTION').length;
    const leadProject = items[0].projectName;
    if (waitingCount > 0) {
      this.speakFn(`${leadProject} 等 ${items.length} 个任务需要你处理`);
    } else {
      this.speakFn(`${leadProject} 等 ${items.length} 个任务已完成，可查看结果`);
    }
  }

  public clearPending(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.queue.length = 0;
  }

  public dispose(): void {
    this.clearPending();
  }
}

interface PendingRpc {
  resolve: (resp: Record<string, unknown>) => void;
  timer: ReturnType<typeof setTimeout>;
}

export const AWAY_ALARM_WAV_PATH = 'C:\\Windows\\Media\\Alarm05.wav';

export function buildAwayModePowerShellCommand(
  playAlarmWav = true,
  wavPath = AWAY_ALARM_WAV_PATH,
): string {
  const escapedWavPath = wavPath.replace(/'/g, "''");
  const alarmBlock = playAlarmWav
    ? `try { if (Test-Path '${escapedWavPath}') { (New-Object System.Media.SoundPlayer '${escapedWavPath}').PlaySync() } } catch {}`
    : '';
  return ["$ErrorActionPreference = 'SilentlyContinue'", alarmBlock, 'exit 0']
    .filter(Boolean)
    .join('\n');
}

export class Win32Bridge {
  private readonly scriptPath: string;
  private readonly diagnosticLogPath?: string;
  private readonly focusDiagnostics: FocusDiagnosticEntry[] = [];
  private worker: ChildProcessWithoutNullStreams | null = null;
  private ttsProcess: ChildProcess | null = null;
  private nextRpcId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly ttsDebouncer: TtsDebouncer;
  private disposed = false;

  private playAlarmWithTts = false;

  constructor(
    scriptPath = resolveUnpackedPath(['scripts', 'win32-helper.ps1']),
    diagnosticLogPath?: string,
  ) {
    this.scriptPath = scriptPath;
    this.diagnosticLogPath = diagnosticLogPath;
    this.ttsDebouncer = new TtsDebouncer((text) => {
      this.spawnIsolatedTts(text, this.playAlarmWithTts);
    });
  }

  public getRecentFocusDiagnostics(): FocusDiagnosticEntry[] {
    return [...this.focusDiagnostics];
  }

  private recordFocusDiagnostic(entry: FocusDiagnosticEntry): void {
    this.focusDiagnostics.push(entry);
    if (this.focusDiagnostics.length > 40) {
      this.focusDiagnostics.splice(0, this.focusDiagnostics.length - 40);
    }
    if (!this.diagnosticLogPath) {
      return;
    }
    const tmpPath = `${this.diagnosticLogPath}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.diagnosticLogPath), { recursive: true });
      const payload = JSON.stringify(this.focusDiagnostics.slice(-30), null, 2);
      fs.writeFileSync(tmpPath, payload, 'utf-8');
      fs.renameSync(tmpPath, this.diagnosticLogPath);
    } catch {
      try {
        if (fs.existsSync(tmpPath)) {
          fs.unlinkSync(tmpPath);
        }
      } catch {
        // Ignore diagnostic temp cleanup failure
      }
    }
  }

  /**
   * Plays Claude-style Alarm05.wav synchronously inside an isolated short-lived
   * process so playback never contends with Win32 window focus RPC, and
   * stopSpeaking() terminates ringing instantaneously.
   */
  private spawnIsolatedTts(_text: string, withAlarmWav = false): void {
    if (this.disposed || !withAlarmWav) {
      return;
    }
    this.killActiveTtsProcess();

    try {
      const psScript = buildAwayModePowerShellCommand(true);
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
        {
          stdio: 'ignore',
          windowsHide: true,
        },
      );
      this.ttsProcess = child;
      const safetyKill = setTimeout(() => {
        if (this.ttsProcess === child) {
          this.killActiveTtsProcess();
        }
      }, 10_000);
      child.once('exit', () => {
        clearTimeout(safetyKill);
        if (this.ttsProcess === child) {
          this.ttsProcess = null;
        }
      });
    } catch {
      // Ignore TTS spawn errors
    }
  }

  private killActiveTtsProcess(): void {
    const proc = this.ttsProcess;
    this.ttsProcess = null;
    if (proc && !proc.killed) {
      try {
        proc.kill();
      } catch {
        // Ignore
      }
    }
  }

  public stopSpeaking(): void {
    this.ttsDebouncer.clearPending();
    this.killActiveTtsProcess();
  }

  private ensureWorker(): ChildProcessWithoutNullStreams | null {
    if (this.disposed) {
      return null;
    }
    if (this.worker && !this.worker.killed) {
      return this.worker;
    }

    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', this.scriptPath],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );

    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) return;
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        const id = Number(parsed.id);
        const item = this.pending.get(id);
        if (item) {
          clearTimeout(item.timer);
          this.pending.delete(id);
          item.resolve(parsed);
        }
      } catch {
        // Ignore non-JSON console lines
      }
    });

    child.on('exit', () => {
      if (this.worker === child) {
        this.worker = null;
      }
      for (const [id, item] of this.pending.entries()) {
        clearTimeout(item.timer);
        this.pending.delete(id);
        item.resolve({ ok: false });
      }
    });

    this.worker = child;
    return child;
  }

  private callRpc(
    payload: Record<string, unknown>,
    timeoutMs = 5000,
  ): Promise<Record<string, unknown>> {
    const child = this.ensureWorker();
    if (!child) {
      return Promise.resolve({ ok: false });
    }
    const id = this.nextRpcId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ ok: false });
      }, timeoutMs);
      this.pending.set(id, { resolve, timer });
      try {
        child.stdin.write(`${JSON.stringify({ id, ...payload })}\n`, 'utf-8');
      } catch {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve({ ok: false });
      }
    });
  }

  public async ping(): Promise<boolean> {
    const res = await this.callRpc({ cmd: 'ping' }, 8000);
    return res.ok === true;
  }

  public async selfTestAncestorLookup(
    targetPid: number,
  ): Promise<{ ok: boolean; uiaLoaded: boolean; foundTargetPid: boolean }> {
    const res = await this.callRpc({ cmd: 'selfTest', targetPid }, 5000);
    return {
      ok: res.ok === true,
      uiaLoaded: res.uiaLoaded === true,
      foundTargetPid: res.foundTargetPid === true,
    };
  }

  public async makeFramelessPopup(nativeHandle: Buffer): Promise<boolean> {
    if (!nativeHandle || nativeHandle.length < 4) {
      return false;
    }
    const hwnd =
      nativeHandle.length >= 8
        ? nativeHandle.readBigUInt64LE(0).toString()
        : String(nativeHandle.readUInt32LE(0));
    const res = await this.callRpc({ cmd: 'makePopupFrameless', hwnd }, 3000);
    return res.ok === true;
  }

  public async selfTestPopupStyle(): Promise<{
    ok: boolean;
    afterStyle: string;
    dwmRoundHr: number;
  }> {
    const res = await this.callRpc({ cmd: 'selfTestPopup' }, 5000);
    return {
      ok: res.ok === true,
      afterStyle: typeof res.afterStyle === 'string' ? res.afterStyle : '0x0',
      dwmRoundHr: typeof res.dwmRoundHr === 'number' ? res.dwmRoundHr : -1,
    };
  }

  public async focusSessionWindow(target: FocusTarget): Promise<FocusResult> {
    const startMs = Date.now();
    const res = await this.callRpc({ cmd: 'focus', ...target }, 5500);
    const focused = res.ok === true;
    const selectedItem = res.selectedItem === true;
    const matchedExe = typeof res.matchedExe === 'string' ? res.matchedExe : '';
    const matchedTitle =
      typeof res.matchedTitle === 'string' ? redactSecrets(res.matchedTitle, 80) : '';
    const matchScore = typeof res.matchScore === 'number' ? res.matchScore : 0;
    const selectionPath = typeof res.selectionPath === 'string' ? res.selectionPath : 'none';
    const activeId = typeof res.activeId === 'string' ? res.activeId : '';
    // Repeated checks while an app switches pages would only crowd real jumps out of the log
    if (!(target.activeOnly && target.selectOnly)) {
      this.recordFocusDiagnostic({
        timestampMs: startMs,
        provider: target.provider,
        surface: target.surface,
        projectName: target.projectName,
        focused,
        selectedItem,
        matchedExe,
        matchedTitle,
        matchScore,
        selectionPath,
        durationMs: Math.max(0, Date.now() - startMs),
      });
    }
    return {
      focused,
      selectedItem,
      matchedExe,
      matchedTitle,
      matchScore,
      selectionPath,
      activeId,
      titleShown: res.titleShown === true,
    };
  }

  /** Says which conversation the foreground window shows, if its title matches a watched session. */
  public async inspectForeground(
    watched: Array<{ provider: ProviderKind; title: string }>,
  ): Promise<ForegroundConversation & { ok: boolean }> {
    const res = await this.callRpc({ cmd: 'inspectForeground', watched }, 1500);
    return {
      ok: res.ok === true,
      provider: res.provider === 'claude' || res.provider === 'antigravity' ? res.provider : '',
      activeId: typeof res.activeId === 'string' ? res.activeId : '',
    };
  }

  public async inspectTerminalHosts(
    pids: number[] = [],
    timeoutMs = 1200,
  ): Promise<{
    ok: boolean;
    hasGenericTerminalWindow: boolean;
    reachablePids: Record<number, boolean>;
  }> {
    const validPids = Array.from(
      new Set(pids.filter((p) => Number.isInteger(p) && p > 0)),
    );
    const res = await this.callRpc({ cmd: 'inspectTerminalHosts', pids: validPids }, timeoutMs);
    if (res.ok !== true) {
      return {
        ok: false,
        hasGenericTerminalWindow: true,
        reachablePids: {},
      };
    }
    const rawMap =
      res.reachablePids && typeof res.reachablePids === 'object'
        ? (res.reachablePids as Record<string, unknown>)
        : {};
    const reachablePids: Record<number, boolean> = {};
    for (const [k, v] of Object.entries(rawMap)) {
      const num = Number(k);
      if (Number.isInteger(num) && num > 0) {
        reachablePids[num] = Boolean(v);
      }
    }
    return {
      ok: true,
      hasGenericTerminalWindow: res.hasGenericTerminalWindow === true,
      reachablePids,
    };
  }

  public async selfTestWindowMatch(
    req: {
      pid?: number;
      provider: ProviderKind;
      surface: SurfaceKind;
      projectName: string;
      cwd?: string;
      title?: string;
      uiaTargetTitle?: string;
    },
    windows: Array<{ handle: number; pid: number; exeName: string; title: string }>,
  ): Promise<{ ok: boolean; matchedHandle: number; matchedExe: string }> {
    const res = await this.callRpc({ cmd: 'selfTestWindowMatch', req, windows }, 5000);
    return {
      ok: res.ok === true,
      matchedHandle: typeof res.matchedHandle === 'number' ? res.matchedHandle : 0,
      matchedExe: typeof res.matchedExe === 'string' ? res.matchedExe : '',
    };
  }

  public async selfTestSidebarMatch(params: {
    winLeft: number;
    winWidth: number;
    winTop?: number;
    winHeight?: number;
    elLeft: number;
    elTop?: number;
    elWidth: number;
    elHeight: number;
    origPct?: number;
    viewPct?: number;
    urlValue?: string;
    rawId?: string;
  }): Promise<{
    ok: boolean;
    sidebarAllowed: boolean;
    agyLinkMatched: boolean;
    externalWebBlocked: boolean;
    scrollerAllowed: boolean;
    scrollStops: number[];
  }> {
    const res = await this.callRpc({ cmd: 'selfTestSidebarMatch', ...params }, 5000);
    return {
      ok: res.ok === true,
      sidebarAllowed: res.sidebarAllowed === true,
      agyLinkMatched: res.agyLinkMatched === true,
      externalWebBlocked: res.externalWebBlocked === true,
      scrollerAllowed: res.scrollerAllowed === true,
      scrollStops: Array.isArray(res.scrollStops)
        ? res.scrollStops.map((v) => Number(v)).filter((v) => Number.isFinite(v))
        : [],
    };
  }

  public async selfTestScrollerPick(
    winRect: { left: number; top: number; width: number; height: number },
    candidates: Array<{
      id: string;
      left: number;
      top: number;
      width: number;
      height: number;
      vScrollable: boolean;
      agyLinkCount: number;
    }>,
  ): Promise<{ ok: boolean; pickedId: string }> {
    const res = await this.callRpc({ cmd: 'selfTestScrollerPick', winRect, candidates }, 5000);
    return {
      ok: res.ok === true,
      pickedId: typeof res.pickedId === 'string' ? res.pickedId : '',
    };
  }

  public async selfTestConversationLookup(params: {
    provider?: ProviderKind;
    url?: string;
    windowTitle?: string;
    title?: string;
    rows?: Array<{ top: number; height: number }>;
  }): Promise<{ ok: boolean; conversationId: string; titleShown: boolean; distinctRows: number }> {
    const res = await this.callRpc({ cmd: 'selfTestConversationLookup', ...params }, 5000);
    return {
      ok: res.ok === true,
      conversationId: typeof res.conversationId === 'string' ? res.conversationId : '',
      titleShown: res.titleShown === true,
      distinctRows: typeof res.distinctRows === 'number' ? res.distinctRows : -1,
    };
  }

  public speakAlert(alert: AlertEvent, withAlarmWav = false): void {
    this.playAlarmWithTts = withAlarmWav;
    this.ttsDebouncer.enqueue(alert);
  }

  public async createDesktopShortcut(
    targetPath: string,
    shortcutPath: string,
    iconPath?: string,
  ): Promise<boolean> {
    const res = await this.callRpc(
      { cmd: 'createShortcut', targetPath, shortcutPath, iconPath },
      5000,
    );
    return res.ok === true;
  }

  public async dispose(): Promise<void> {
    this.disposed = true;
    this.stopSpeaking();
    const child = this.worker;
    this.worker = null;
    if (!child) {
      return;
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // Ignore
        }
        resolve();
      }, 600);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        child.stdin.end();
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  }
}
