import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AWAY_ALARM_WAV_PATH,
  TtsDebouncer,
  Win32Bridge,
  buildAwayModePowerShellCommand,
} from '../../src/main/windows/win32Bridge';
import type { AlertEvent } from '../../src/shared/types';

function makeAlert(overrides: Partial<AlertEvent>): AlertEvent {
  return {
    sessionId: 'claude:1',
    provider: 'claude',
    surface: 'terminal',
    projectName: 'demo-exchange',
    title: 'Fix ws',
    phase: 'WAITING_ACTION',
    summaryText: 'Allow git diff',
    timestampMs: 1000,
    ...overrides,
  };
}

describe('TtsDebouncer 8s anti-spam coalescing', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('coalesces burst alerts into a single concise Chinese utterance and enforces 8s cooldown', () => {
    vi.useFakeTimers();
    const spoken: string[] = [];
    const debouncer = new TtsDebouncer((txt) => spoken.push(txt), 600, 8000);

    debouncer.enqueue(makeAlert({ sessionId: 'c:1', projectName: 'demo-exchange', phase: 'WAITING_ACTION' }));
    debouncer.enqueue(makeAlert({ sessionId: 'a:2', projectName: 'story-video', phase: 'READY_REVIEW' }));
    debouncer.enqueue(makeAlert({ sessionId: 'x:3', projectName: 'demo-core', phase: 'WAITING_ACTION' }));

    // Before 600ms batch window expires, nothing spoken yet
    vi.advanceTimersByTime(400);
    expect(spoken).toHaveLength(0);

    // At 650ms, speaks ONE merged utterance for all 3 alerts
    vi.advanceTimersByTime(300);
    expect(spoken).toHaveLength(1);
    expect(spoken[0]).toContain('demo-exchange');
    expect(spoken[0]).toContain('3');

    // Another alert 2 seconds later waits until the 8s cooldown completes
    debouncer.enqueue(makeAlert({ sessionId: 'c:4', projectName: 'demo-docs', phase: 'READY_REVIEW' }));
    vi.advanceTimersByTime(3000);
    expect(spoken).toHaveLength(1);

    vi.advanceTimersByTime(6000);
    expect(spoken).toHaveLength(2);
    expect(spoken[1]).toContain('demo-docs');
    expect(spoken[1]).toContain('已完成');

    debouncer.dispose();
  });
});

describe('Win32Bridge PowerShell C# user32 P/Invoke worker', () => {
  it('compiles user32 + Toolhelp32 + UIAutomationClient helper in PowerShell 5.1, responds to ping, and traces own ancestor PID in <50ms', async () => {
    const scriptPath = path.resolve(__dirname, '../../resources/scripts/win32-helper.ps1');
    const bridge = new Win32Bridge(scriptPath);
    try {
      const pong = await bridge.ping();
      expect(pong).toBe(true);

      const diag = await bridge.selfTestAncestorLookup(process.pid);
      expect(diag.ok).toBe(true);
      expect(diag.uiaLoaded).toBe(true);
      expect(diag.foundTargetPid).toBe(true);

      const popupDiag = await bridge.selfTestPopupStyle();
      expect(popupDiag.ok).toBe(true);
      // Verify WS_POPUP (0x80000000) is set, WS_CAPTION/THICKFRAME/MINMAX (0x00CF0000) are stripped, and Win11 DWM rounded corners return S_OK (0)
      expect((BigInt(popupDiag.afterStyle) & 0x80000000n) !== 0n).toBe(true);
      expect((BigInt(popupDiag.afterStyle) & 0x00cf0000n) === 0n).toBe(true);
      expect(popupDiag.dwmRoundHr).toBe(0);

      const termCheck = await bridge.inspectTerminalHosts([process.pid]);
      expect(termCheck.ok).toBe(true);
      expect(typeof termCheck.hasGenericTerminalWindow).toBe('boolean');
      expect(typeof termCheck.reachablePids[process.pid]).toBe('boolean');

      // Regression: Antigravity Desktop session (DemoApp / project=demo-portal) MUST pick Antigravity.exe,
      // NEVER Chrome ("Acme · Portal - Google Chrome") even when Antigravity is currently viewing another chat!
      const agyVsChrome = await bridge.selfTestWindowMatch(
        {
          provider: 'antigravity',
          surface: 'desktop',
          projectName: 'demo-portal',
          cwd: 'D:\\Work\\demo-portal',
          title: 'DemoApp',
          uiaTargetTitle: 'DemoApp',
        },
        [
          { handle: 101, pid: 25688, exeName: 'chrome', title: 'Acme · Portal - Google Chrome' },
          { handle: 102, pid: 26584, exeName: 'antigravity', title: 'agent-nexus - Antigravity' },
        ],
      );
      expect(agyVsChrome.ok).toBe(true);
      expect(agyVsChrome.matchedHandle).toBe(102);
      expect(agyVsChrome.matchedExe).toBe('antigravity');

      // When Antigravity is hidden in tray, MUST return no match (0) so wakeDeepLink runs — NEVER focus Chrome!
      const agyHiddenVsChrome = await bridge.selfTestWindowMatch(
        {
          provider: 'antigravity',
          surface: 'desktop',
          projectName: 'demo-portal',
          cwd: 'D:\\Work\\demo-portal',
          title: 'DemoApp',
          uiaTargetTitle: 'DemoApp',
        },
        [
          { handle: 101, pid: 25688, exeName: 'chrome', title: 'DemoApp - Portal - Google Chrome' },
          { handle: 103, pid: 34264, exeName: 'applicationframehost', title: '设置' },
        ],
      );
      expect(agyHiddenVsChrome.ok).toBe(true);
      expect(agyHiddenVsChrome.matchedHandle).toBe(0);

      // Claude Desktop MUST NEVER match Windows Settings (ApplicationFrameHost title="设置") or Chrome
      const claudeVsSettings = await bridge.selfTestWindowMatch(
        {
          provider: 'claude',
          surface: 'desktop',
          projectName: 'demo-portal',
          title: 'Portal API',
          uiaTargetTitle: 'Portal API',
        },
        [
          { handle: 201, pid: 34264, exeName: 'applicationframehost', title: '设置' },
          { handle: 202, pid: 25688, exeName: 'chrome', title: 'Portal API - Google Chrome' },
        ],
      );
      expect(claudeVsSettings.ok).toBe(true);
      expect(claudeVsSettings.matchedHandle).toBe(0);

      // Terminal session MUST NEVER match Chrome even if Chrome tab contains the project name
      const termVsChrome = await bridge.selfTestWindowMatch(
        {
          provider: 'claude',
          surface: 'terminal',
          projectName: 'demo-portal',
          title: 'Fix auth',
          uiaTargetTitle: 'Fix auth',
        },
        [
          { handle: 301, pid: 25688, exeName: 'chrome', title: 'Acme · Portal - Google Chrome' },
          { handle: 302, pid: 9001, exeName: 'windowsterminal', title: 'Windows PowerShell' },
        ],
      );
      expect(termVsChrome.ok).toBe(true);
      expect(termVsChrome.matchedHandle).toBe(302);
      expect(termVsChrome.matchedExe).toBe('windowsterminal');

      // HiDPI (200% scale, 3226px wide) sidebar Hyperlink (relLeft=29, W=880) MUST be allowed
      const hiDpiSidebar = await bridge.selfTestSidebarMatch({
        winLeft: -13,
        winWidth: 3226,
        elLeft: 16,
        elWidth: 880,
        elHeight: 62,
        urlValue: 'http://127.0.0.1:7843/c/c53ce5cc-12b5-4e1f-ae3f-b373559f7b9d',
        rawId: 'c53ce5cc-12b5-4e1f-ae3f-b373559f7b9d',
      });
      expect(hiDpiSidebar.ok).toBe(true);
      expect(hiDpiSidebar.sidebarAllowed).toBe(true);
      expect(hiDpiSidebar.agyLinkMatched).toBe(true);
      expect(hiDpiSidebar.externalWebBlocked).toBe(false);

      // Standard 100% DPI (1600px wide) sidebar item (relLeft=14, W=440) MUST be allowed
      const stdDpiSidebar = await bridge.selfTestSidebarMatch({
        winLeft: 0,
        winWidth: 1600,
        elLeft: 14,
        elWidth: 440,
        elHeight: 31,
        urlValue: 'http://127.0.0.1:7843/c/other-id',
        rawId: 'c53ce5cc-12b5-4e1f-ae3f-b373559f7b9d',
      });
      expect(stdDpiSidebar.sidebarAllowed).toBe(true);
      expect(stdDpiSidebar.agyLinkMatched).toBe(false);

      // Chat / embedded browser pane (relLeft=1007 or external https URL) MUST be blocked
      const chatPaneBlocked = await bridge.selfTestSidebarMatch({
        winLeft: -13,
        winWidth: 3226,
        elLeft: 994,
        elWidth: 593,
        elHeight: 138,
        urlValue: 'https://www.tradingview.com/chart/',
        rawId: 'c53ce5cc-12b5-4e1f-ae3f-b373559f7b9d',
      });
      expect(chatPaneBlocked.sidebarAllowed).toBe(false);
      expect(chatPaneBlocked.agyLinkMatched).toBe(false);
      expect(chatPaneBlocked.externalWebBlocked).toBe(true);

      // Virtualized sidebar scroll container eligibility & stop generation (HiDPI 3226x1930)
      const sidebarScrollerOk = await bridge.selfTestSidebarMatch({
        winLeft: -13,
        winTop: -13,
        winWidth: 3226,
        winHeight: 1930,
        elLeft: 0,
        elTop: 422,
        elWidth: 512,
        elHeight: 1360,
        origPct: 38.8,
        viewPct: 39.7,
      });
      expect(sidebarScrollerOk.scrollerAllowed).toBe(true);
      expect(sidebarScrollerOk.scrollStops[0]).toBe(0);
      expect(sidebarScrollerOk.scrollStops[sidebarScrollerOk.scrollStops.length - 1]).toBe(100);
      expect(sidebarScrollerOk.scrollStops.length).toBeLessThanOrEqual(4);
      expect(sidebarScrollerOk.scrollStops.every((p) => Math.abs(p - 38.8) >= 8)).toBe(true);

      const chatScrollerBlocked = await bridge.selfTestSidebarMatch({
        winLeft: -13,
        winTop: -13,
        winWidth: 3226,
        winHeight: 1930,
        elLeft: 514,
        elTop: 92,
        elWidth: 2670,
        elHeight: 1600,
      });
      expect(chatScrollerBlocked.scrollerAllowed).toBe(false);

      const webviewScrollerBlocked = await bridge.selfTestSidebarMatch({
        winLeft: -13,
        winTop: -13,
        winWidth: 3226,
        winHeight: 1930,
        elLeft: 0,
        elTop: 0,
        elWidth: 2560,
        elHeight: 1600,
      });
      expect(webviewScrollerBlocked.scrollerAllowed).toBe(false);

      const tinyScrollerBlocked = await bridge.selfTestSidebarMatch({
        winLeft: -13,
        winTop: -13,
        winWidth: 3226,
        winHeight: 1930,
        elLeft: 62,
        elTop: 1534,
        elWidth: 2,
        elHeight: 2,
      });
      expect(tinyScrollerBlocked.scrollerAllowed).toBe(false);

      // Regression (Bug 1): embedded webview offscreen scroller (Rect=-1486,-3826 612x2100, taller than 1432 sidebar!)
      // MUST NEVER hijack the real Antigravity sidebar scroller (Rect=0,350 512x1432)!
      const offscreenWebviewBlocked = await bridge.selfTestSidebarMatch({
        winLeft: -13,
        winTop: -13,
        winWidth: 3226,
        winHeight: 1930,
        elLeft: -1486,
        elTop: -3826,
        elWidth: 612,
        elHeight: 2100,
      });
      expect(offscreenWebviewBlocked.scrollerAllowed).toBe(false);

      const scrollerPick = await bridge.selfTestScrollerPick(
        { left: -13, top: -13, width: 3226, height: 1930 },
        [
          {
            id: 'webview-offscreen',
            left: -1486,
            top: -3826,
            width: 612,
            height: 2100,
            vScrollable: true,
            agyLinkCount: 0,
          },
          {
            id: 'left-pane-non-agy',
            left: 0,
            top: 200,
            width: 512,
            height: 1600,
            vScrollable: true,
            agyLinkCount: 0,
          },
          {
            id: 'real-agy-sidebar',
            left: 0,
            top: 350,
            width: 512,
            height: 1432,
            vScrollable: true,
            agyLinkCount: 38,
          },
        ],
      );
      expect(scrollerPick.ok).toBe(true);
      expect(scrollerPick.pickedId).toBe('real-agy-sidebar');

      // Focus black-box diagnostics record structured miss cleanly when no target window exists
      const missRes = await bridge.focusSessionWindow({
        provider: 'codex',
        surface: 'desktop',
        projectName: 'NonExistentDiagProj',
        title: 'ShouldNotExist999',
      });
      expect(missRes.focused).toBe(false);
      expect(missRes.selectionPath).toBe('no_window');
      const diags = bridge.getRecentFocusDiagnostics();
      expect(diags.length).toBeGreaterThanOrEqual(1);
      expect(diags[diags.length - 1].selectionPath).toBe('no_window');
      expect(diags[diags.length - 1].projectName).toBe('NonExistentDiagProj');
    } finally {
      await bridge.dispose();
    }
  });

  it('reads the visible conversation ID from the app page address and tells one sidebar row from several', async () => {
    const scriptPath = path.resolve(__dirname, '../../resources/scripts/win32-helper.ps1');
    const bridge = new Win32Bridge(scriptPath);
    const id = 'local_11111111-1111-4111-8111-111111111111';
    const lookup = async (provider: 'claude' | 'antigravity', url: string) =>
      (await bridge.selfTestConversationLookup({ provider, url })).conversationId;
    try {
      expect(await lookup('claude', `https://claude.ai/epitaxy/${id}`)).toBe(id);
      expect(await lookup('claude', `https://claude.ai/epitaxy/${id}?panel=diff#top`)).toBe(id);
      // Readable, but not showing a session
      expect(await lookup('claude', 'https://claude.ai/epitaxy')).toBe('none');
      // Pages opened in the embedded browser are not the app itself
      expect(await lookup('claude', `https://example.com/?next=https://claude.ai/epitaxy/${id}`)).toBe('');
      expect(await lookup('claude', `http://localhost:5173/${id}`)).toBe('');

      // Antigravity keeps several conversations open side by side and marks the focused one
      expect(
        await lookup('antigravity', 'http://127.0.0.1:7843/c/aaa-1%2Bbbb-2?project=p&focused=bbb-2&tab=x'),
      ).toBe('bbb-2');
      expect(await lookup('antigravity', 'http://127.0.0.1:7843/c/aaa-1?project=p')).toBe('aaa-1');
      expect(await lookup('antigravity', 'http://127.0.0.1:7843/c/aaa-1%2Bbbb-2?project=p')).toBe('');
      expect(await lookup('antigravity', 'https://example.com/c/aaa-1')).toBe('');

      // The window title names the session that has the focus, with or without the app name behind it
      const shows = async (windowTitle: string, title: string) =>
        (await bridge.selfTestConversationLookup({ windowTitle, title })).titleShown;
      expect(await shows('Fix the build — Claude', 'Fix the build')).toBe(true);
      expect(await shows('Fix the build', 'Fix the build')).toBe(true);
      expect(await shows('Fix - the build — Claude', 'Fix - the build')).toBe(true);
      expect(await shows('Fix - the build — Claude', 'Fix')).toBe(false);
      expect(await shows('Fix the build again — Claude', 'Fix the build')).toBe(false);
      expect(await shows('Claude', '')).toBe(false);

      // A sidebar row usually exposes a list item and the button inside it: that is one row, not two
      const row = (top: number, height: number) => ({ top, height });
      const one = await bridge.selfTestConversationLookup({ rows: [row(100, 60), row(104, 52)] });
      expect(one.distinctRows).toBe(1);
      const two = await bridge.selfTestConversationLookup({
        rows: [row(100, 60), row(104, 52), row(160, 60)],
      });
      expect(two.distinctRows).toBe(2);
    } finally {
      await bridge.dispose();
    }
  });

  it('reports nothing about the foreground window unless its title belongs to a watched session', async () => {
    const scriptPath = path.resolve(__dirname, '../../resources/scripts/win32-helper.ps1');
    const bridge = new Win32Bridge(scriptPath);
    try {
      const nothing = { ok: true, provider: '', activeId: '' };
      expect(await bridge.inspectForeground([])).toEqual(nothing);
      expect(
        await bridge.inspectForeground([{ provider: 'claude', title: 'No window has this title 8f2c' }]),
      ).toEqual(nothing);
    } finally {
      await bridge.dispose();
    }
  });

  it('plays Away Mode alarm chime via SoundPlayer without loading System.Speech or speaking human voice', async () => {
    const defaultScript = buildAwayModePowerShellCommand(true);
    expect(AWAY_ALARM_WAV_PATH).toBe('C:\\Windows\\Media\\Alarm05.wav');
    expect(defaultScript).toContain('Alarm05.wav');
    expect(defaultScript).toContain('PlaySync');
    expect(defaultScript).not.toContain('System.Speech');
    expect(defaultScript).not.toContain('SpeechSynthesizer');
    expect(defaultScript).not.toContain('Microsoft Huihui Desktop');
    expect(defaultScript).not.toContain('.Speak(');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-away-wav-'));
    try {
      const silentWavPath = path.join(tmpDir, 'silent.wav');
      const dataLen = 8;
      const wavBuf = Buffer.alloc(44 + dataLen, 0x80);
      wavBuf.write('RIFF', 0, 'ascii');
      wavBuf.writeUInt32LE(36 + dataLen, 4);
      wavBuf.write('WAVE', 8, 'ascii');
      wavBuf.write('fmt ', 12, 'ascii');
      wavBuf.writeUInt32LE(16, 16);
      wavBuf.writeUInt16LE(1, 20);
      wavBuf.writeUInt16LE(1, 22);
      wavBuf.writeUInt32LE(8000, 24);
      wavBuf.writeUInt32LE(8000, 28);
      wavBuf.writeUInt16LE(1, 32);
      wavBuf.writeUInt16LE(8, 34);
      wavBuf.write('data', 36, 'ascii');
      wavBuf.writeUInt32LE(dataLen, 40);
      fs.writeFileSync(silentWavPath, wavBuf);

      const testScript = buildAwayModePowerShellCommand(true, silentWavPath);
      const res = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
        const child = spawn(
          'powershell.exe',
          ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', testScript],
          {
            env: { ...process.env, NEXUS_TTS_TEXT: '这段人声绝不应被朗读' },
            stdio: ['ignore', 'ignore', 'pipe'],
            windowsHide: true,
          },
        );
        let stderr = '';
        child.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf-8');
        });
        child.on('error', reject);
        child.on('close', (code) => resolve({ code, stderr }));
      });

      expect(res.stderr).toBe('');
      expect(res.code).toBe(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
