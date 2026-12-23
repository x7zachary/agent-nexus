import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { StateStore } from '../../src/main/core/stateStore';
import {
  getHookInstallStatus,
  installHooks,
  needsInstalledHooksSync,
  uninstallHooks,
  type HookTargetPaths,
} from '../../src/main/hooks/hookInstaller';
import { isAllowedLoopbackHost, startHookServer } from '../../src/main/hooks/hookServer';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-hooks-'));
  tempDirs.push(dir);
  return dir;
}

function runNodeScript(
  scriptPath: string,
  args: string[],
  stdinText: string,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stderr.on('data', (d: Buffer) => err.push(d));
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({
        status: code,
        stdout: Buffer.concat(out).toString('utf-8'),
        stderr: Buffer.concat(err).toString('utf-8'),
      });
    });
    child.stdin.end(stdinText, 'utf-8');
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('hookInstaller non-destructive merge & restore', () => {
  it('preserves existing user hooks and settings, avoids Antigravity PreToolUse, is idempotent, and restores original notify-permission.ps1 on uninstall', () => {
    const root = makeTempDir();
    const claudeSettingsPath = path.join(root, 'settings.json');
    const agyHooksPath = path.join(root, 'hooks.json');
    const portFilePath = path.join(root, '.agent-nexus-port.json');

    const originalClaude = {
      model: 'claude-opus',
      hooks: {
        PreToolUse: [
          {
            matcher: 'Bash|PowerShell',
            hooks: [{ type: 'command', command: '& "$HOME/.claude/hooks/guard-shell.ps1" ps-git' }],
          },
        ],
        PreCompact: [
          {
            hooks: [{ type: 'command', command: '& "$HOME/.claude/hooks/log-compact.ps1"' }],
          },
        ],
        Notification: [
          {
            matcher: 'permission_prompt',
            hooks: [
              {
                type: 'command',
                command: '& "$HOME/.claude/hooks/notify-permission.ps1"',
                shell: 'powershell',
                timeout: 15,
              },
            ],
          },
        ],
      },
    };

    const originalAgy = {
      'vault-doc-auto-mirror': {
        PostToolUse: [
          {
            matcher: '.*write.*',
            hooks: [{ type: 'command', command: 'python vault_doc_mirror.py' }],
          },
        ],
      },
    };

    fs.writeFileSync(claudeSettingsPath, JSON.stringify(originalClaude, null, 2), 'utf-8');
    fs.writeFileSync(agyHooksPath, JSON.stringify(originalAgy, null, 2), 'utf-8');

    const paths: HookTargetPaths = {
      claudeSettingsPath,
      antigravityHooksPath: agyHooksPath,
      claudeFallbackPs1Path: 'C:\\Users\\dev\\.claude\\hooks\\notify-permission.ps1',
      portFilePath,
      nodeExePath: process.execPath,
      claudeBridgeScriptPath: path.resolve(__dirname, '../../resources/hooks/claude-hook-bridge.mjs'),
      agyBridgeScriptPath: path.resolve(__dirname, '../../resources/hooks/agy-hook-bridge.mjs'),
    };

    expect(getHookInstallStatus(paths, 47821).claudeInstalled).toBe(false);

    // Install twice to test idempotency
    installHooks(paths, 47821);
    const status = installHooks(paths, 47821);

    expect(status.claudeInstalled).toBe(true);
    expect(status.antigravityInstalled).toBe(true);
    expect(status.claudeBackupExists).toBe(true);
    expect(status.antigravityBackupExists).toBe(true);

    const mergedClaude = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf-8'));
    expect(mergedClaude.model).toBe('claude-opus');
    expect(JSON.stringify(mergedClaude.hooks.PreToolUse)).toContain('guard-shell.ps1');
    expect(JSON.stringify(mergedClaude.hooks.PreCompact)).toContain('log-compact.ps1');
    expect(mergedClaude.hooks.PermissionRequest).toHaveLength(1);
    expect(mergedClaude.hooks.Stop).toHaveLength(1);
    // Original notify-permission.ps1 should be replaced by bridge (with fallback flag) so it does not double-chime
    expect(mergedClaude.hooks.Notification).toHaveLength(1);
    expect(JSON.stringify(mergedClaude.hooks.Notification)).toContain('claude-hook-bridge.mjs');

    const mergedAgy = JSON.parse(fs.readFileSync(agyHooksPath, 'utf-8'));
    expect(mergedAgy['vault-doc-auto-mirror']).toBeDefined();
    expect(mergedAgy['agent-nexus']).toBeDefined();
    expect(mergedAgy['agent-nexus'].PreToolUse).toBeUndefined();
    expect(mergedAgy['agent-nexus'].PostToolUse).toBeUndefined();
    expect(mergedAgy['agent-nexus'].PreInvocation).toBeDefined();
    expect(mergedAgy['agent-nexus'].Stop).toBeDefined();

    // Uninstall should restore original notify-permission.ps1 and clean agent-nexus
    const afterUninstall = uninstallHooks(paths, 47821);
    expect(afterUninstall.claudeInstalled).toBe(false);
    expect(afterUninstall.antigravityInstalled).toBe(false);

    const restoredClaude = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf-8'));
    expect(JSON.stringify(restoredClaude.hooks.Notification)).toContain('notify-permission.ps1');
    expect(JSON.stringify(restoredClaude.hooks.Notification)).not.toContain('claude-hook-bridge.mjs');

    const restoredAgy = JSON.parse(fs.readFileSync(agyHooksPath, 'utf-8'));
    expect(restoredAgy['agent-nexus']).toBeUndefined();
    expect(restoredAgy['vault-doc-auto-mirror']).toBeDefined();
  });

  it('installs Claude statusLine bridge, backs up and restores any pre-existing user statusLine, and detects v1.0 hooks missing statusLine for seamless upgrade', () => {
    const root = makeTempDir();
    const claudeSettingsPath = path.join(root, 'settings.json');
    const agyHooksPath = path.join(root, 'hooks.json');
    const portFilePath = path.join(root, '.agent-nexus-port.json');

    const customStatusLine = { type: 'command', command: 'node C:\\tools\\my-statusline.mjs' };
    fs.writeFileSync(
      claudeSettingsPath,
      JSON.stringify({ theme: 'dark', statusLine: customStatusLine }, null, 2),
      'utf-8',
    );
    fs.writeFileSync(agyHooksPath, '{}', 'utf-8');

    const paths: HookTargetPaths = {
      claudeSettingsPath,
      antigravityHooksPath: agyHooksPath,
      claudeFallbackPs1Path: '',
      portFilePath,
      nodeExePath: 'C:\\Program Files\\nodejs\\node.exe',
      claudeBridgeScriptPath: path.resolve(__dirname, '../../resources/hooks/claude-hook-bridge.mjs'),
      agyBridgeScriptPath: path.resolve(__dirname, '../../resources/hooks/agy-hook-bridge.mjs'),
    };

    installHooks(paths, 47821);
    const afterSecondInstall = installHooks(paths, 47821);
    expect(afterSecondInstall.claudeInstalled).toBe(true);

    const installedCfg = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf-8'));
    expect(installedCfg.statusLine?.type).toBe('command');
    expect(installedCfg.statusLine?.command).toContain('claude-hook-bridge.mjs');
    expect(installedCfg.statusLine?.command).toContain('--event StatusLine');

    // Simulate v1.0 partial config (hooks present, statusLine missing) -> claudeInstalled must be false so upgrade runs
    const v1Cfg = { ...installedCfg };
    delete v1Cfg.statusLine;
    fs.writeFileSync(claudeSettingsPath, JSON.stringify(v1Cfg, null, 2), 'utf-8');
    expect(getHookInstallStatus(paths, 47821).claudeInstalled).toBe(false);

    // Re-install upgrades cleanly, and uninstall restores original customStatusLine
    installHooks(paths, 47821);
    uninstallHooks(paths, 47821);
    const restoredCfg = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf-8'));
    expect(restoredCfg.statusLine).toEqual(customStatusLine);
  });
});

describe('hookServer + bridge scripts online takeover and offline 150ms fallback', () => {
  it('delivers instant WAITING_ACTION and READY_REVIEW when online, and falls back to PowerShell script within fast timeout when offline', async () => {
    const root = makeTempDir();
    const store = new StateStore(path.join(root, 'state.json'));
    const portFilePath = path.join(root, '.agent-nexus-port.json');
    const fallbackMarker = path.join(root, 'fallback-fired.txt');
    const dummyFallbackPs1 = path.join(root, 'dummy-notify.ps1');

    fs.writeFileSync(
      dummyFallbackPs1,
      `$inText = [Console]::In.ReadToEnd()\nSet-Content -Path '${fallbackMarker.replace(/'/g, "''")}' -Value $inText -Encoding UTF8\nexit 0\n`,
      'utf-8',
    );

    const claudeBridge = path.resolve(__dirname, '../../resources/hooks/claude-hook-bridge.mjs');
    const agyBridge = path.resolve(__dirname, '../../resources/hooks/agy-hook-bridge.mjs');

    const server = await startHookServer(store, {
      preferredPort: 0,
      portFilePath,
    });

    try {
      // 1. Online Claude Notification(permission_prompt) -> instant WAITING_ACTION, NO fallback script fired
      const res1 = await runNodeScript(
        claudeBridge,
        [
          '--event',
          'Notification',
          '--port-file',
          portFilePath,
          '--fallback-ps1',
          dummyFallbackPs1,
        ],
        JSON.stringify({
          session_id: 'c-100',
          cwd: 'D:\\Work\\demo-exchange',
          notification_type: 'permission_prompt',
          message: 'Allow Bash(git diff)?',
        }),
      );
      expect(res1.status).toBe(0);
      expect(fs.existsSync(fallbackMarker)).toBe(false);

      const s1 = store.getSessionById('claude:c-100');
      expect(s1?.phase).toBe('WAITING_ACTION');
      expect(s1?.projectName).toBe('demo-exchange');
      expect(s1?.pendingActionText).toContain('Allow Bash(git diff)?');

      // 2. Online Claude Stop -> READY_REVIEW
      const res2 = await runNodeScript(
        claudeBridge,
        ['--event', 'Stop', '--port-file', portFilePath],
        JSON.stringify({
          session_id: 'c-100',
          cwd: 'D:\\Work\\demo-exchange',
          last_assistant_message: 'Diff reviewed, zero regressions found.',
        }),
      );
      expect(res2.status).toBe(0);
      expect(store.getSessionById('claude:c-100')?.phase).toBe('READY_REVIEW');
      expect(store.getSessionById('claude:c-100')?.previewText).toContain('zero regressions');

      // 3. Online Antigravity Stop -> valid protojson stdout + READY_REVIEW desktop surface
      const res3 = await runNodeScript(
        agyBridge,
        ['--event', 'Stop', '--port-file', portFilePath],
        JSON.stringify({
          conversationId: 'agy-200',
          cwd: 'D:\\Work\\demo-video-app',
          transcriptPath:
            'C:\\Users\\dev\\.gemini\\antigravity\\brain\\agy-200\\transcript.jsonl',
          terminationReason: 'NO_TOOL_CALL',
        }),
      );
      expect(res3.status).toBe(0);
      expect(JSON.parse(res3.stdout.trim())).toEqual({ decision: 'allow_stop' });
      expect(store.getSessionById('antigravity:agy-200')?.surface).toBe('desktop');
      expect(store.getSessionById('antigravity:agy-200')?.phase).toBe('READY_REVIEW');
    } finally {
      await server.close();
    }

    // 4. Offline Claude Notification(permission_prompt) -> triggers fallback PowerShell script & exits 0
    const resOffline = await runNodeScript(
      claudeBridge,
      [
        '--event',
        'Notification',
        '--port-file',
        portFilePath,
        '--fallback-ps1',
        dummyFallbackPs1,
      ],
      JSON.stringify({
        session_id: 'c-offline',
        cwd: 'D:\\Work\\demo-core',
        notification_type: 'permission_prompt',
      }),
    );
    expect(resOffline.status).toBe(0);
    expect(fs.existsSync(fallbackMarker)).toBe(true);
    expect(fs.readFileSync(fallbackMarker, 'utf-8')).toContain('D:\\\\Work\\\\demo-core');

    // 5. Offline Antigravity PreInvocation -> fails open fast with {} stdout and exit 0
    const agyOfflineStart = Date.now();
    const resAgyOffline = await runNodeScript(
      agyBridge,
      ['--event', 'PreInvocation', '--port-file', portFilePath],
      JSON.stringify({ conversationId: 'agy-off', invocationNum: 0 }),
    );
    const agyElapsed = Date.now() - agyOfflineStart;
    expect(resAgyOffline.status).toBe(0);
    expect(JSON.parse(resAgyOffline.stdout.trim())).toEqual({});
    expect(agyElapsed).toBeLessThan(1500);
  });

  it('keeps the exact permission request when the generic notification follows, and explains questions and plans', async () => {
    const root = makeTempDir();
    const store = new StateStore(path.join(root, 'state.json'));
    const alerts: string[] = [];
    const server = await startHookServer(store, {
      preferredPort: 0,
      portFilePath: path.join(root, '.agent-nexus-port.json'),
      onAlert: (alert) => alerts.push(alert.summaryText),
    });
    const post = (event: string, body: Record<string, unknown>) =>
      fetch(`http://127.0.0.1:${server.port}/api/events/claude?event=${event}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Nexus-Token': server.token,
          'X-Claude-Entrypoint': 'claude-desktop',
        },
        body: JSON.stringify({ cwd: 'D:\\Work\\demo', entrypoint: 'claude-desktop', ...body }),
      });
    try {
      await post('PermissionRequest', {
        session_id: 'p1',
        tool_name: 'Bash',
        tool_input: { command: 'npm run deploy' },
      });
      await post('Notification', {
        session_id: 'p1',
        notification_type: 'permission_prompt',
        message: 'Claude needs your permission',
      });
      expect(store.getSessionById('claude:p1')?.pendingActionText).toBe('等待授权 Bash: npm run deploy');
      expect(alerts).toEqual(['等待授权 Bash: npm run deploy']);

      await post('PermissionRequest', {
        session_id: 'p2',
        tool_name: 'AskUserQuestion',
        tool_input: { questions: [{ question: '用哪个方案？' }] },
      });
      expect(store.getSessionById('claude:p2')).toMatchObject({
        waitReason: 'question',
        pendingActionText: '用哪个方案？',
      });
    } finally {
      await server.close();
    }
  });

  it('executes installHooks() generated command strings directly in real powershell.exe and cmd.exe, blocks browser Origin CSRF, ignores Claude idle_prompt, and suppresses subagent Stop cards', async () => {
    const root = makeTempDir();
    const store = new StateStore(path.join(root, 'state.json'));
    const portFilePath = path.join(root, '.agent-nexus-port.json');
    const claudeSettingsPath = path.join(root, 'settings.json');
    const agyHooksPath = path.join(root, 'hooks.json');

    const server = await startHookServer(store, {
      preferredPort: 0,
      portFilePath,
      isSubagentId: (id) => id === 'agy-sub-child',
    });

    try {
      const paths: HookTargetPaths = {
        claudeSettingsPath,
        antigravityHooksPath: agyHooksPath,
        claudeFallbackPs1Path: path.join(root, 'nonexistent.ps1'),
        portFilePath,
        nodeExePath: 'C:\\Program Files\\nodejs\\node.exe', // Deliberately path with spaces!
        claudeBridgeScriptPath: path.resolve(__dirname, '../../resources/hooks/claude-hook-bridge.mjs'),
        agyBridgeScriptPath: path.resolve(__dirname, '../../resources/hooks/agy-hook-bridge.mjs'),
      };
      installHooks(paths, server.port);

      const claudeCfg = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf-8'));
      const claudeNotifCmd: string = claudeCfg.hooks.Notification[0].hooks[0].command;
      expect(claudeCfg.hooks.Notification[0].matcher).toBe('permission_prompt|elicitation_dialog');

      const agyCfg = JSON.parse(fs.readFileSync(agyHooksPath, 'utf-8'));
      const agyStopCmd: string = agyCfg['agent-nexus'].Stop[0].command;

      // 1. Execute generated Claude command string inside REAL powershell.exe!
      const psRes = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
        const child = spawn('powershell.exe', ['-NoProfile', '-Command', claudeNotifCmd], {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
        let stderr = '';
        child.stderr.on('data', (d: Buffer) => (stderr += d.toString('utf-8')));
        child.on('close', (code) => resolve({ code, stderr }));
        child.stdin.end(
          JSON.stringify({
            session_id: 'ps-shell-ok',
            cwd: 'D:\\Work\\demo-exchange',
            notification_type: 'permission_prompt',
            message: 'PowerShell host works!',
          }),
          'utf-8',
        );
      });
      expect(psRes.stderr).toBe('');
      expect(psRes.code).toBe(0);
      expect(store.getSessionById('claude:ps-shell-ok')?.phase).toBe('WAITING_ACTION');

      // 2. Execute generated Antigravity command string inside REAL cmd.exe /d /s /c!
      const cmdRes = await new Promise<{ code: number | null; stdout: string }>((resolve) => {
        const child = spawn('cmd.exe', ['/d', '/s', '/c', `"${agyStopCmd}"`], {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsVerbatimArguments: true,
          windowsHide: true,
        });
        let stdout = '';
        child.stdout.on('data', (d: Buffer) => (stdout += d.toString('utf-8')));
        child.on('close', (code) => resolve({ code, stdout }));
        child.stdin.end(
          JSON.stringify({
            conversationId: 'cmd-shell-ok',
            cwd: 'D:\\Work\\demo-ops',
            terminationReason: 'NO_TOOL_CALL',
          }),
          'utf-8',
        );
      });
      expect(cmdRes.code).toBe(0);
      expect(JSON.parse(cmdRes.stdout.trim())).toEqual({ decision: 'allow_stop' });
      expect(store.getSessionById('antigravity:cmd-shell-ok')?.phase).toBe('READY_REVIEW');

      // 3. Claude idle_prompt MUST be ignored (no false WAITING_ACTION after Stop)
      await fetch(`http://127.0.0.1:${server.port}/api/events/claude?event=Notification`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Nexus-Token': server.token },
        body: JSON.stringify({
          session_id: 'idle-ignored',
          cwd: 'D:\\Work\\demo-core',
          notification_type: 'idle_prompt',
        }),
      });
      expect(store.getSessionById('claude:idle-ignored')).toBeUndefined();

      // 4. Antigravity subagent Stop MUST not create phantom top-level card
      await fetch(`http://127.0.0.1:${server.port}/api/events/antigravity?event=Stop`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Nexus-Token': server.token },
        body: JSON.stringify({
          conversationId: 'agy-sub-child',
          cwd: 'D:\\Work\\demo-ops',
          terminationReason: 'NO_TOOL_CALL',
        }),
      });
      expect(store.getSessionById('antigravity:agy-sub-child')).toBeUndefined();

      // 5. Browser Origin header CSRF MUST be rejected with 403
      const csrfRes = await fetch(
        `http://127.0.0.1:${server.port}/api/events/claude?event=Notification`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Nexus-Token': server.token,
            Origin: 'https://evil.example',
          },
          body: JSON.stringify({
            session_id: 'csrf-attempt',
            notification_type: 'permission_prompt',
          }),
        },
      );
      expect(csrfRes.status).toBe(403);
      expect(store.getSessionById('claude:csrf-attempt')).toBeUndefined();
    } finally {
      await server.close();
    }
  });

  it('suppresses Antigravity service-restart SYSTEM_MESSAGE hook events and maps Claude Stop login/synthetic prompts to IDLE', async () => {
    const root = makeTempDir();
    const store = new StateStore(path.join(root, 'state.json'));
    const portFilePath = path.join(root, '.agent-nexus-port.json');
    const agyTranscriptPath = path.join(root, 'agy-restart-transcript.jsonl');
    const claudeTranscriptPath = path.join(root, 'claude-login-transcript.jsonl');

    fs.writeFileSync(
      agyTranscriptPath,
      [
        JSON.stringify({
          step_index: 10,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content:
            '<SYSTEM_MESSAGE>\n[Message] sender=system content=[Notice] All your background tasks have been stopped due to service restart',
        }),
        JSON.stringify({
          step_index: 11,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'Restarted background daemon.',
        }),
      ].join('\n'),
      'utf-8',
    );

    fs.writeFileSync(
      claudeTranscriptPath,
      [
        JSON.stringify({ type: 'user', timestamp: '2026-12-09T01:56:12.439Z' }),
        JSON.stringify({
          type: 'assistant',
          isApiErrorMessage: true,
          message: {
            model: '<synthetic>',
            content: [{ type: 'text', text: 'Not logged in · Please run /login' }],
          },
        }),
      ].join('\n'),
      'utf-8',
    );

    const alerts: unknown[] = [];
    const server = await startHookServer(store, {
      preferredPort: 0,
      portFilePath,
      allowedTranscriptRoots: [root],
      onAlert: (a) => alerts.push(a),
    });

    try {
      // 1. Antigravity service-restart Stop hook -> ignored, no READY_REVIEW card or alert
      await fetch(`http://127.0.0.1:${server.port}/api/events/antigravity?event=Stop`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Nexus-Token': server.token },
        body: JSON.stringify({
          conversationId: 'agy-daemon-restart',
          cwd: 'D:\\Work\\demo-social',
          transcriptPath: agyTranscriptPath,
          terminationReason: 'NO_TOOL_CALL',
        }),
      });
      expect(store.getSessionById('antigravity:agy-daemon-restart')).toBeUndefined();

      // 2. Claude UserPromptSubmit followed by Stop on login screen (<synthetic> / Not logged in) -> settles to IDLE with 0 alerts
      await fetch(`http://127.0.0.1:${server.port}/api/events/claude?event=UserPromptSubmit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Nexus-Token': server.token },
        body: JSON.stringify({
          session_id: 'claude-login-1',
          cwd: 'D:\\Claude',
          prompt: 'hello',
        }),
      });
      await fetch(`http://127.0.0.1:${server.port}/api/events/claude?event=Stop`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Nexus-Token': server.token },
        body: JSON.stringify({
          session_id: 'claude-login-1',
          cwd: 'D:\\Claude',
          transcript_path: claudeTranscriptPath,
          last_assistant_message: 'Not logged in · Please run /login',
        }),
      });
      expect(store.getSessionById('claude:claude-login-1')?.phase).toBe('IDLE');
      expect(alerts).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  it('ingests Claude StatusLine rate_limits via cmd.exe without emitting alerts, echoes clean 1-line terminal stdout online & offline, and fires onAntigravityTurnStopped only for non-subagents', async () => {
    const root = makeTempDir();
    const store = new StateStore(path.join(root, 'state.json'));
    const portFilePath = path.join(root, '.agent-nexus-port.json');
    const claudeSettingsPath = path.join(root, 'settings.json');
    const agyHooksPath = path.join(root, 'hooks.json');

    const alerts: unknown[] = [];
    let agyStopCount = 0;

    const server = await startHookServer(store, {
      preferredPort: 0,
      portFilePath,
      isSubagentId: (id) => id === 'agy-sub-99',
      onAlert: (a) => alerts.push(a),
      onAntigravityTurnStopped: () => {
        agyStopCount++;
      },
    });

    const paths: HookTargetPaths = {
      claudeSettingsPath,
      antigravityHooksPath: agyHooksPath,
      claudeFallbackPs1Path: '',
      portFilePath,
      nodeExePath: process.execPath,
      claudeBridgeScriptPath: path.resolve(__dirname, '../../resources/hooks/claude-hook-bridge.mjs'),
      agyBridgeScriptPath: path.resolve(__dirname, '../../resources/hooks/agy-hook-bridge.mjs'),
    };
    installHooks(paths, server.port);
    const claudeCfg = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf-8'));
    const statusLineCmd: string = claudeCfg.statusLine.command;

    try {
      // 1. Run generated statusLine.command inside real cmd.exe /d /s /c while online
      const cmdOnline = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
        (resolve) => {
          const child = spawn('cmd.exe', ['/d', '/s', '/c', `"${statusLineCmd}"`], {
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsVerbatimArguments: true,
            windowsHide: true,
          });
          let stdout = '';
          let stderr = '';
          child.stdout.on('data', (d: Buffer) => (stdout += d.toString('utf-8')));
          child.stderr.on('data', (d: Buffer) => (stderr += d.toString('utf-8')));
          child.on('close', (code) => resolve({ code, stdout, stderr }));
          child.stdin.end(
            JSON.stringify({
              session_id: 'sl-sess-1',
              model: { display_name: 'Claude Opus 4.6' },
              context_window: { used_percentage: 22.4 },
              rate_limits: {
                five_hour: { used_percentage: 34.0, resets_at: 1_900_000_000 },
                seven_day: { used_percentage: 12.0, resets_at: 1_900_500_000 },
              },
            }),
            'utf-8',
          );
        },
      );

      expect(cmdOnline.code).toBe(0);
      expect(cmdOnline.stderr).toBe('');
      expect(cmdOnline.stdout).toContain('Claude Opus 4.6');
      expect(cmdOnline.stdout).toContain('5h 剩66%');
      expect(store.getQuotas().claude.fiveHour?.remainingPct).toBe(66);
      expect(store.getQuotas().claude.weekly?.remainingPct).toBe(88);
      expect(store.getSessionById('claude:sl-sess-1')).toBeUndefined();
      expect(alerts).toHaveLength(0);

      // 2. Antigravity Stop fires onAntigravityTurnStopped for main conversation, not subagent
      await fetch(`http://127.0.0.1:${server.port}/api/events/antigravity?event=Stop`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Nexus-Token': server.token },
        body: JSON.stringify({ conversationId: 'agy-sub-99', terminationReason: 'NO_TOOL_CALL' }),
      });
      expect(agyStopCount).toBe(0);

      await fetch(`http://127.0.0.1:${server.port}/api/events/antigravity?event=Stop`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Nexus-Token': server.token },
        body: JSON.stringify({ conversationId: 'agy-main-1', terminationReason: 'NO_TOOL_CALL' }),
      });
      expect(agyStopCount).toBe(1);
    } finally {
      await server.close();
    }

    // 3. Offline & missing rate_limits -> exits 0 fast with clean single-line stdout
    const startOff = Date.now();
    const resOff = await runNodeScript(
      paths.claudeBridgeScriptPath,
      ['--event', 'StatusLine', '--port-file', portFilePath],
      JSON.stringify({
        model: { display_name: 'Claude Sonnet 4.6' },
        context_window: { used_percentage: 18 },
      }),
    );
    expect(resOff.status).toBe(0);
    expect(resOff.stderr).toBe('');
    expect(resOff.stdout.trim()).toBe('Claude Sonnet 4.6 · Ctx 18%');
    expect(Date.now() - startOff).toBeLessThan(1500);
  });

  it('enforces shared X-Nexus-Token auth, loopback Host validation, transcriptPath root allowlist, and stable bridge copy sync', async () => {
    const root = makeTempDir();
    const allowedDir = path.join(root, 'allowed-root');
    const outsideDir = path.join(root, 'outside-secret');
    const stableHooksDir = path.join(root, 'stable-hooks');
    fs.mkdirSync(allowedDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    // Outside file mimics a service restart marker — if hookServer ever reads it, event would be dropped.
    const outsideTranscript = path.join(outsideDir, 'leak.jsonl');
    fs.writeFileSync(
      outsideTranscript,
      JSON.stringify({
        step_index: 1,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        content: 'All your background tasks have been stopped',
      }),
      'utf-8',
    );

    const store = new StateStore(path.join(root, 'state.json'));
    const portFilePath = path.join(root, '.agent-nexus-port.json');
    const server = await startHookServer(store, {
      preferredPort: 0,
      portFilePath,
      allowedTranscriptRoots: [allowedDir],
    });

    try {
      // 1. Missing / wrong token -> 401
      const noTokenRes = await fetch(
        `http://127.0.0.1:${server.port}/api/events/claude?event=Notification`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ session_id: 'no-tok', notification_type: 'permission_prompt' }),
        },
      );
      expect(noTokenRes.status).toBe(401);
      expect(store.getSessionById('claude:no-tok')).toBeUndefined();

      const badTokenRes = await fetch(
        `http://127.0.0.1:${server.port}/api/events/claude?event=Notification`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Nexus-Token': 'wrong-token' },
          body: JSON.stringify({ session_id: 'bad-tok', notification_type: 'permission_prompt' }),
        },
      );
      expect(badTokenRes.status).toBe(401);

      // 2. DNS rebinding / non-loopback Host header -> 403
      expect(isAllowedLoopbackHost('127.0.0.1:47821')).toBe(true);
      expect(isAllowedLoopbackHost('localhost:47821')).toBe(true);
      expect(isAllowedLoopbackHost('evil.attacker.com:47821')).toBe(false);
      const badHostStatus = await new Promise<number>((resolve, reject) => {
        const body = JSON.stringify({ session_id: 'rebind', notification_type: 'permission_prompt' });
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port: server.port,
            path: '/api/events/claude?event=Notification',
            method: 'POST',
            headers: {
              Host: 'evil.rebind.local:47821',
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(body),
              'X-Nexus-Token': server.token,
            },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on('error', reject);
        req.end(body);
      });
      expect(badHostStatus).toBe(403);
      expect(store.getSessionById('claude:rebind')).toBeUndefined();

      // 3. Out-of-whitelist transcriptPath MUST NOT be read from disk
      const outsideRes = await fetch(
        `http://127.0.0.1:${server.port}/api/events/antigravity?event=Stop`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Nexus-Token': server.token },
          body: JSON.stringify({
            conversationId: 'agy-outside-path',
            cwd: 'D:\\Work\\agent-nexus',
            transcriptPath: outsideTranscript,
            terminationReason: 'NO_TOOL_CALL',
          }),
        },
      );
      expect(outsideRes.status).toBe(200);
      // Because outsideTranscript was blocked from being read, the Stop event is processed normally instead of being suppressed by outsideTranscript content
      expect(store.getSessionById('antigravity:agy-outside-path')?.phase).toBe('READY_REVIEW');

      // 4. Stable hooks dir copies scripts and detects drift via needsInstalledHooksSync
      const paths: HookTargetPaths = {
        claudeSettingsPath: path.join(root, 'settings.json'),
        antigravityHooksPath: path.join(root, 'hooks.json'),
        claudeFallbackPs1Path: '',
        portFilePath,
        nodeExePath: process.execPath,
        claudeBridgeScriptPath: path.resolve(__dirname, '../../resources/hooks/claude-hook-bridge.mjs'),
        agyBridgeScriptPath: path.resolve(__dirname, '../../resources/hooks/agy-hook-bridge.mjs'),
        stableHooksDir,
      };
      installHooks(paths, server.port);
      const stableClaude = path.join(stableHooksDir, 'claude-hook-bridge.mjs');
      const stableAgy = path.join(stableHooksDir, 'agy-hook-bridge.mjs');
      expect(fs.existsSync(stableClaude)).toBe(true);
      expect(fs.existsSync(stableAgy)).toBe(true);
      expect(fs.readFileSync(paths.claudeSettingsPath, 'utf-8')).toContain(
        JSON.stringify(stableClaude).slice(1, -1),
      );
      expect(fs.readFileSync(paths.antigravityHooksPath, 'utf-8')).toContain(
        JSON.stringify(stableAgy).slice(1, -1),
      );
      expect(needsInstalledHooksSync(paths)).toBe(false);

      // Simulate outdated bridge script in stable dir -> needsInstalledHooksSync returns true
      fs.writeFileSync(stableClaude, '// stale bridge', 'utf-8');
      expect(needsInstalledHooksSync(paths)).toBe(true);

      // Re-sync restores clean state; legacy PostToolUse (*) in hooks.json also triggers sync
      installHooks(paths, server.port);
      expect(needsInstalledHooksSync(paths)).toBe(false);
      const legacyAgy = JSON.parse(fs.readFileSync(paths.antigravityHooksPath, 'utf-8'));
      legacyAgy['agent-nexus'].PostToolUse = [{ matcher: '*', hooks: [] }];
      fs.writeFileSync(paths.antigravityHooksPath, JSON.stringify(legacyAgy, null, 2), 'utf-8');
      expect(needsInstalledHooksSync(paths)).toBe(true);
    } finally {
      await server.close();
    }
  });

  it('keeps Antigravity Stop hook in RUNNING (0 alerts) when awaiting background task or subagent, alerts once task completes, and ignores non-blocking Claude notifications', async () => {
    const root = makeTempDir();
    const store = new StateStore(path.join(root, 'state.json'));
    const portFilePath = path.join(root, '.agent-nexus-port.json');
    const transcriptPath = path.join(root, 'bg-wait-transcript.jsonl');

    // Turn 1: background run_command still RUNNING, model yields turn
    const turn1Lines = [
      JSON.stringify({
        step_index: 2704,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'python train.py', WaitMsBeforeAsync: 10000 } }],
      }),
      JSON.stringify({
        step_index: 2706,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        content: 'Tool is running as a background task with task id: t-99',
      }),
      JSON.stringify({
        step_index: 2707,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: '等待后台任务完成...',
        tool_calls: [],
      }),
    ];
    fs.writeFileSync(transcriptPath, turn1Lines.join('\n'), 'utf-8');

    const alerts: unknown[] = [];
    let stopCallbackCount = 0;
    const server = await startHookServer(store, {
      preferredPort: 0,
      portFilePath,
      allowedTranscriptRoots: [root],
      onAlert: (a) => alerts.push(a),
      onAntigravityTurnStopped: () => {
        stopCallbackCount++;
      },
    });

    try {
      // 1. Intermediate Stop while background task is running -> stays RUNNING, 0 alerts, 0 quota refresh trigger
      await fetch(`http://127.0.0.1:${server.port}/api/events/antigravity?event=Stop`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Nexus-Token': server.token },
        body: JSON.stringify({
          conversationId: 'agy-bg-turn',
          cwd: 'D:\\Work\\demo',
          transcriptPath,
          terminationReason: 'NO_TOOL_CALL',
        }),
      });
      expect(store.getSessionById('antigravity:agy-bg-turn')?.phase).toBe('RUNNING');
      expect(alerts).toHaveLength(0);
      expect(stopCallbackCount).toBe(0);

      // 2. Background task completes (SYSTEM_MESSAGE) and agent delivers final response -> Stop now fires READY_REVIEW!
      const turn2Lines = [
        ...turn1Lines,
        JSON.stringify({
          step_index: 2708,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: 'Task t-99 finished with exit code 0',
        }),
        JSON.stringify({
          step_index: 2709,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: '全部验证已完成，请查看结果。',
          tool_calls: [],
        }),
      ];
      fs.writeFileSync(transcriptPath, turn2Lines.join('\n'), 'utf-8');

      await fetch(`http://127.0.0.1:${server.port}/api/events/antigravity?event=Stop`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Nexus-Token': server.token },
        body: JSON.stringify({
          conversationId: 'agy-bg-turn',
          cwd: 'D:\\Work\\demo',
          transcriptPath,
          terminationReason: 'NO_TOOL_CALL',
        }),
      });
      expect(store.getSessionById('antigravity:agy-bg-turn')?.phase).toBe('READY_REVIEW');
      expect(alerts).toHaveLength(1);
      expect(stopCallbackCount).toBe(1);

      // 3. Non-blocking Claude Notification types (e.g. auth_success) must NOT trigger WAITING_ACTION
      await fetch(`http://127.0.0.1:${server.port}/api/events/claude?event=Notification`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Nexus-Token': server.token },
        body: JSON.stringify({
          session_id: 'claude-info-notif',
          cwd: 'D:\\Work\\demo',
          notification_type: 'auth_success',
          message: 'Logged in',
        }),
      });
      expect(store.getSessionById('claude:claude-info-notif')).toBeUndefined();
      expect(alerts).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  it('suppresses workflow worker (SYSTEM_SDK / finish tool) Stop hooks and keeps parent Stop in RUNNING when hasActiveChildren is true or send_message was dispatched', async () => {
    const root = makeTempDir();
    const store = new StateStore(path.join(root, 'state.json'));
    const portFilePath = path.join(root, '.agent-nexus-port.json');
    const workerTranscript = path.join(root, 'worker-self.jsonl');
    const sendMsgTranscript = path.join(root, 'parent-send-msg.jsonl');

    fs.writeFileSync(
      workerTranscript,
      [
        JSON.stringify({ step_index: 0, source: 'SYSTEM_SDK', type: 'SYSTEM_MESSAGE', status: 'DONE' }),
        JSON.stringify({
          step_index: 39,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [{ name: 'finish', args: {} }],
        }),
        JSON.stringify({ step_index: 40, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'ok' }),
      ].join('\n'),
      'utf-8',
    );

    fs.writeFileSync(
      sendMsgTranscript,
      [
        JSON.stringify({
          step_index: 1087,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [{ name: 'send_message', args: { Recipient: 'sub-1', Message: 'Continue phase 2' } }],
        }),
        JSON.stringify({ step_index: 1088, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Sent' }),
        JSON.stringify({
          step_index: 1089,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: '已通知子代理继续执行阶段 2。',
          tool_calls: [],
        }),
      ].join('\n'),
      'utf-8',
    );

    const alerts: unknown[] = [];
    let activeChildrenFlag = true;
    const server = await startHookServer(store, {
      preferredPort: 0,
      portFilePath,
      allowedTranscriptRoots: [root],
      hasActiveChildren: (id) => id === 'parent-with-db-child' && activeChildrenFlag,
      onAlert: (a) => alerts.push(a),
    });

    try {
      // 1. Workflow worker Stop -> completely ignored (no card, no alert)
      await fetch(`http://127.0.0.1:${server.port}/api/events/antigravity?event=Stop`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Nexus-Token': server.token },
        body: JSON.stringify({
          conversationId: 'wf-worker-99',
          cwd: 'D:\\Work\\demo-social',
          transcriptPath: workerTranscript,
          terminationReason: 'NO_TOOL_CALL',
        }),
      });
      expect(store.getSessionById('antigravity:wf-worker-99')).toBeUndefined();

      // 2. Parent Stop while DB still shows active child subagent -> stays RUNNING, 0 alerts
      await fetch(`http://127.0.0.1:${server.port}/api/events/antigravity?event=Stop`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Nexus-Token': server.token },
        body: JSON.stringify({
          conversationId: 'parent-with-db-child',
          cwd: 'D:\\Work\\demo-guide',
          terminationReason: 'NO_TOOL_CALL',
        }),
      });
      expect(store.getSessionById('antigravity:parent-with-db-child')?.phase).toBe('RUNNING');
      expect(alerts).toHaveLength(0);

      // 3. Parent Stop right after send_message to subagent -> stays RUNNING, 0 alerts
      await fetch(`http://127.0.0.1:${server.port}/api/events/antigravity?event=Stop`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Nexus-Token': server.token },
        body: JSON.stringify({
          conversationId: 'parent-send-msg',
          cwd: 'D:\\Work\\demo-guide',
          transcriptPath: sendMsgTranscript,
          terminationReason: 'NO_TOOL_CALL',
        }),
      });
      expect(store.getSessionById('antigravity:parent-send-msg')?.phase).toBe('RUNNING');
      expect(alerts).toHaveLength(0);

      // Once DB child finishes, subsequent Stop promotes parent to READY_REVIEW
      activeChildrenFlag = false;
      await fetch(`http://127.0.0.1:${server.port}/api/events/antigravity?event=Stop`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Nexus-Token': server.token },
        body: JSON.stringify({
          conversationId: 'parent-with-db-child',
          cwd: 'D:\\Work\\demo-guide',
          terminationReason: 'NO_TOOL_CALL',
        }),
      });
      expect(store.getSessionById('antigravity:parent-with-db-child')?.phase).toBe('READY_REVIEW');
      expect(alerts).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  it('suppresses headless backend CLI hooks (Claude CLAUDE_CODE_ENTRYPOINT=sdk-cli, Antigravity Temp CLI, and windowless terminal parent PIDs) without breaking Desktop hooks', async () => {
    const root = makeTempDir();
    const store = new StateStore(path.join(root, 'state.json'));
    const portFilePath = path.join(root, '.agent-nexus-port.json');
    const claudeBridge = path.resolve(__dirname, '../../resources/hooks/claude-hook-bridge.mjs');
    const agyBridge = path.resolve(__dirname, '../../resources/hooks/agy-hook-bridge.mjs');

    const sdkTranscript = path.join(root, 'claude-sdk-transcript.jsonl');
    fs.writeFileSync(
      sdkTranscript,
      [
        JSON.stringify({ type: 'user', entrypoint: 'sdk-cli' }),
        JSON.stringify({
          type: 'assistant',
          entrypoint: 'sdk-cli',
          message: { content: [{ type: 'text', text: 'Headless answer' }] },
        }),
      ].join('\n'),
      'utf-8',
    );

    const detectedHeadlessIds: string[] = [];
    const seenTerminalPids: number[] = [];
    let allowTerminalWindow = false;
    const alerts: unknown[] = [];

    const server = await startHookServer(store, {
      preferredPort: 0,
      portFilePath,
      allowedTranscriptRoots: [root],
      isTerminalProcessVisible: async (pid) => {
        seenTerminalPids.push(pid);
        return allowTerminalWindow;
      },
      onHeadlessSessionDetected: (sessionId) => {
        detectedHeadlessIds.push(sessionId);
      },
      onAlert: (a) => alerts.push(a),
    });

    try {
      // 1. Claude bridge spawned by `claude -p` (CLAUDE_CODE_ENTRYPOINT=sdk-cli) -> suppressed even when terminal window check is true
      allowTerminalWindow = true;
      const sdkEnvRes = await new Promise<{ status: number | null }>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [claudeBridge, '--event', 'Stop', '--port-file', portFilePath],
          {
            env: { ...process.env, CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' },
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
          },
        );
        child.on('error', reject);
        child.on('close', (status) => resolve({ status }));
        child.stdin.end(
          JSON.stringify({
            session_id: 'claude-sdk-p1',
            cwd: 'D:\\Work\\agent-nexus',
            last_assistant_message: 'Headless print completed.',
          }),
          'utf-8',
        );
      });
      expect(sdkEnvRes.status).toBe(0);
      expect(store.getSessionById('claude:claude-sdk-p1')).toBeUndefined();
      expect(detectedHeadlessIds).toContain('claude:claude-sdk-p1');

      // 2. Claude Stop with sdk-cli in transcript JSONL -> suppressed
      await fetch(`http://127.0.0.1:${server.port}/api/events/claude?event=Stop`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Nexus-Token': server.token },
        body: JSON.stringify({
          session_id: 'claude-sdk-p2',
          cwd: 'D:\\Work\\demo-trader',
          transcript_path: sdkTranscript,
          last_assistant_message: 'SDK JSONL turn completed.',
        }),
      });
      expect(store.getSessionById('claude:claude-sdk-p2')).toBeUndefined();

      // 3. Antigravity CLI in system Temp (like f31a2397) -> suppressed while returning valid allow_stop JSON
      const agyTempRes = await runNodeScript(
        agyBridge,
        ['--event', 'Stop', '--port-file', portFilePath],
        JSON.stringify({
          conversationId: 'agy-temp-headless',
          cwd: 'C:\\Users\\dev\\AppData\\Local\\Temp',
          transcriptPath:
            'C:\\Users\\dev\\.gemini\\antigravity-cli\\brain\\agy-temp-headless\\transcript.jsonl',
          terminationReason: 'NO_TOOL_CALL',
        }),
      );
      expect(agyTempRes.status).toBe(0);
      expect(JSON.parse(agyTempRes.stdout.trim())).toEqual({ decision: 'allow_stop' });
      expect(store.getSessionById('antigravity:agy-temp-headless')).toBeUndefined();
      expect(detectedHeadlessIds).toContain('antigravity:agy-temp-headless');

      // 4. Antigravity CLI in a real project directory, but spawned by a windowless backend server (allowTerminalWindow = false)
      allowTerminalWindow = false;
      const agyWindowlessRes = await runNodeScript(
        agyBridge,
        ['--event', 'Stop', '--port-file', portFilePath],
        JSON.stringify({
          conversationId: 'agy-backend-proc',
          cwd: 'D:\\Work\\demo-trader',
          transcriptPath:
            'C:\\Users\\dev\\.gemini\\antigravity-cli\\brain\\agy-backend-proc\\transcript.jsonl',
          terminationReason: 'NO_TOOL_CALL',
        }),
      );
      expect(agyWindowlessRes.status).toBe(0);
      expect(seenTerminalPids.some((p) => p > 0)).toBe(true);
      expect(store.getSessionById('antigravity:agy-backend-proc')).toBeUndefined();
      expect(detectedHeadlessIds).toContain('antigravity:agy-backend-proc');

      // 5. Antigravity Desktop App hook MUST NOT be blocked by allowTerminalWindow = false
      const agyDesktopRes = await runNodeScript(
        agyBridge,
        ['--event', 'Stop', '--port-file', portFilePath],
        JSON.stringify({
          conversationId: 'agy-desktop-ok',
          cwd: 'D:\\Work\\demo-trader',
          transcriptPath:
            'C:\\Users\\dev\\.gemini\\antigravity\\brain\\agy-desktop-ok\\transcript.jsonl',
          terminationReason: 'NO_TOOL_CALL',
        }),
      );
      expect(agyDesktopRes.status).toBe(0);
      expect(store.getSessionById('antigravity:agy-desktop-ok')?.phase).toBe('READY_REVIEW');
      expect(alerts).toHaveLength(1);
    } finally {
      await server.close();
    }
  });
});
