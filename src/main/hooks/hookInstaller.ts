import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HookInstallStatus } from '../../shared/types';
import { resolveUnpackedPath } from '../core/resourcePaths';

export interface HookTargetPaths {
  claudeSettingsPath: string;
  antigravityHooksPath: string;
  claudeFallbackPs1Path: string;
  portFilePath: string;
  nodeExePath: string;
  claudeBridgeScriptPath: string;
  agyBridgeScriptPath: string;
  /** Optional stable directory where bridge scripts are copied so external tool configs never dangle on app move/repack. */
  stableHooksDir?: string;
}

interface ClaudeHookGroup {
  matcher?: string;
  hooks?: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

const CLAUDE_BRIDGE_MARKER = 'claude-hook-bridge.mjs';
const LEGACY_NOTIFY_MARKER = 'notify-permission.ps1';
const AGY_HOOK_KEY = 'agent-nexus';

export function detectSystemNodeExe(): string {
  const standardWinNode = 'C:\\Program Files\\nodejs\\node.exe';
  if (fs.existsSync(standardWinNode)) {
    return standardWinNode;
  }
  if (!process.versions.electron) {
    return process.execPath;
  }
  return 'node';
}

export function getDefaultStableHooksDir(): string {
  const localAppData =
    process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(localAppData, 'agent-nexus', 'hooks');
}

export function getDefaultHookTargetPaths(appPathOverride?: string): HookTargetPaths {
  const home = os.homedir();
  return {
    claudeSettingsPath: path.join(home, '.claude', 'settings.json'),
    antigravityHooksPath: path.join(home, '.gemini', 'config', 'hooks.json'),
    claudeFallbackPs1Path: path.join(home, '.claude', 'hooks', 'notify-permission.ps1'),
    portFilePath: path.join(home, '.agent-nexus-port.json'),
    nodeExePath: detectSystemNodeExe(),
    claudeBridgeScriptPath: resolveUnpackedPath(['hooks', 'claude-hook-bridge.mjs'], appPathOverride),
    agyBridgeScriptPath: resolveUnpackedPath(['hooks', 'agy-hook-bridge.mjs'], appPathOverride),
    stableHooksDir: getDefaultStableHooksDir(),
  };
}

function resolveEffectiveBridgePaths(
  paths: HookTargetPaths,
  syncFiles: boolean,
): { claudeBridge: string; agyBridge: string } {
  if (!paths.stableHooksDir) {
    return {
      claudeBridge: paths.claudeBridgeScriptPath,
      agyBridge: paths.agyBridgeScriptPath,
    };
  }
  const claudeTarget = path.join(paths.stableHooksDir, 'claude-hook-bridge.mjs');
  const agyTarget = path.join(paths.stableHooksDir, 'agy-hook-bridge.mjs');
  if (syncFiles) {
    fs.mkdirSync(paths.stableHooksDir, { recursive: true });
    if (fs.existsSync(paths.claudeBridgeScriptPath)) {
      fs.copyFileSync(paths.claudeBridgeScriptPath, claudeTarget);
    }
    if (fs.existsSync(paths.agyBridgeScriptPath)) {
      fs.copyFileSync(paths.agyBridgeScriptPath, agyTarget);
    }
  }
  return {
    claudeBridge: claudeTarget,
    agyBridge: agyTarget,
  };
}

function filesDiffer(srcPath: string, dstPath: string): boolean {
  try {
    if (!fs.existsSync(srcPath)) return false;
    if (!fs.existsSync(dstPath)) return true;
    const srcBuf = fs.readFileSync(srcPath);
    const dstBuf = fs.readFileSync(dstPath);
    return !srcBuf.equals(dstBuf);
  } catch {
    return true;
  }
}

export function needsInstalledHooksSync(paths: HookTargetPaths): boolean {
  if (hasLegacyClaudeHooksWithoutStatusLine(paths)) {
    return true;
  }
  const { claudeBridge, agyBridge } = resolveEffectiveBridgePaths(paths, false);
  let hasAnyInstalled = false;

  try {
    if (fs.existsSync(paths.claudeSettingsPath)) {
      const raw = fs.readFileSync(paths.claudeSettingsPath, 'utf-8');
      if (raw.includes(CLAUDE_BRIDGE_MARKER)) {
        hasAnyInstalled = true;
        if (paths.stableHooksDir) {
          const obj = JSON.parse(raw) as Record<string, unknown>;
          const hooksStr = JSON.stringify(obj.hooks ?? {});
          const statusStr = JSON.stringify(obj.statusLine ?? {});
          const expectedNorm = JSON.stringify(claudeBridge).slice(1, -1);
          if (!hooksStr.includes(expectedNorm) || !statusStr.includes(expectedNorm)) {
            return true;
          }
          if (filesDiffer(paths.claudeBridgeScriptPath, claudeBridge)) {
            return true;
          }
        }
      }
    }
  } catch {
    // Ignore parse errors
  }

  try {
    if (fs.existsSync(paths.antigravityHooksPath)) {
      const raw = fs.readFileSync(paths.antigravityHooksPath, 'utf-8');
      const obj = JSON.parse(raw) as Record<string, unknown>;
      if (obj && typeof obj === 'object' && obj[AGY_HOOK_KEY]) {
        hasAnyInstalled = true;
        const entry = obj[AGY_HOOK_KEY] as Record<string, unknown>;
        // Upgrade older installs that still mounted high-overhead PostToolUse (*)
        if (entry && typeof entry === 'object' && 'PostToolUse' in entry) {
          return true;
        }
        if (paths.stableHooksDir) {
          const entryStr = JSON.stringify(entry);
          const expectedNorm = JSON.stringify(agyBridge).slice(1, -1);
          if (!entryStr.includes(expectedNorm)) {
            return true;
          }
          if (filesDiffer(paths.agyBridgeScriptPath, agyBridge)) {
            return true;
          }
        }
      }
    }
  } catch {
    // Ignore parse errors
  }

  return hasAnyInstalled && false;
}

function quoteArg(val: string): string {
  return `"${val.replace(/"/g, '\\"')}"`;
}

function isNexusClaudeGroup(group: ClaudeHookGroup): boolean {
  return JSON.stringify(group).includes(CLAUDE_BRIDGE_MARKER);
}

function isLegacyNotifyGroup(group: ClaudeHookGroup): boolean {
  return JSON.stringify(group).includes(LEGACY_NOTIFY_MARKER);
}

export function hasLegacyClaudeHooksWithoutStatusLine(paths: HookTargetPaths): boolean {
  try {
    if (!fs.existsSync(paths.claudeSettingsPath)) {
      return false;
    }
    const obj = JSON.parse(fs.readFileSync(paths.claudeSettingsPath, 'utf-8')) as Record<
      string,
      unknown
    >;
    const hooksHasBridge = JSON.stringify(obj.hooks ?? {}).includes(CLAUDE_BRIDGE_MARKER);
    const statusLineHasBridge = JSON.stringify(obj.statusLine ?? {}).includes(CLAUDE_BRIDGE_MARKER);
    return hooksHasBridge && !statusLineHasBridge;
  } catch {
    return false;
  }
}

export function getHookInstallStatus(
  paths: HookTargetPaths,
  serverPort: number,
): HookInstallStatus {
  let claudeInstalled = false;
  let antigravityInstalled = false;

  try {
    if (fs.existsSync(paths.claudeSettingsPath)) {
      const obj = JSON.parse(fs.readFileSync(paths.claudeSettingsPath, 'utf-8')) as Record<
        string,
        unknown
      >;
      const hooksHasBridge = JSON.stringify(obj.hooks ?? {}).includes(CLAUDE_BRIDGE_MARKER);
      const statusLineHasBridge = JSON.stringify(obj.statusLine ?? {}).includes(
        CLAUDE_BRIDGE_MARKER,
      );
      claudeInstalled = hooksHasBridge && statusLineHasBridge;
    }
  } catch {
    claudeInstalled = false;
  }

  try {
    if (fs.existsSync(paths.antigravityHooksPath)) {
      const obj = JSON.parse(fs.readFileSync(paths.antigravityHooksPath, 'utf-8')) as Record<
        string,
        unknown
      >;
      antigravityInstalled = Boolean(obj && typeof obj === 'object' && obj[AGY_HOOK_KEY]);
    }
  } catch {
    antigravityInstalled = false;
  }

  return {
    claudeInstalled,
    antigravityInstalled,
    claudeBackupExists: fs.existsSync(`${paths.claudeSettingsPath}.bak-agent-nexus`),
    antigravityBackupExists: fs.existsSync(`${paths.antigravityHooksPath}.bak-agent-nexus`),
    serverPort,
  };
}

export function installHooks(paths: HookTargetPaths, serverPort: number): HookInstallStatus {
  const effectiveBridges = resolveEffectiveBridgePaths(paths, true);

  // 1. Install Claude Code hooks (preserving guard-shell.ps1, log-compact.ps1, and all non-hook settings)
  fs.mkdirSync(path.dirname(paths.claudeSettingsPath), { recursive: true });
  const claudeBackupPath = `${paths.claudeSettingsPath}.bak-agent-nexus`;
  const savedNotifyPath = `${paths.claudeSettingsPath}.nexus-saved-notify.json`;
  const savedStatusLinePath = `${paths.claudeSettingsPath}.nexus-saved-statusline.json`;

  let claudeObj: Record<string, unknown> = {};
  if (fs.existsSync(paths.claudeSettingsPath)) {
    const raw = fs.readFileSync(paths.claudeSettingsPath, 'utf-8');
    if (!fs.existsSync(claudeBackupPath)) {
      fs.writeFileSync(claudeBackupPath, raw, 'utf-8');
    }
    claudeObj = JSON.parse(raw) as Record<string, unknown>;
  }

  const hooksSection =
    claudeObj.hooks && typeof claudeObj.hooks === 'object' && !Array.isArray(claudeObj.hooks)
      ? ({ ...(claudeObj.hooks as Record<string, unknown>) } as Record<string, ClaudeHookGroup[]>)
      : {};

  // Save displaced notify-permission.ps1 group once so uninstall can restore it faithfully
  const existingNotifications = Array.isArray(hooksSection.Notification)
    ? hooksSection.Notification
    : [];
  const legacyNotifyGroups = existingNotifications.filter(
    (g) => isLegacyNotifyGroup(g) && !isNexusClaudeGroup(g),
  );
  if (legacyNotifyGroups.length > 0 && !fs.existsSync(savedNotifyPath)) {
    fs.writeFileSync(savedNotifyPath, JSON.stringify(legacyNotifyGroups, null, 2), 'utf-8');
  }

  const buildClaudeCmd = (eventName: string, includeFallback = false): string => {
    const parts = [
      '&',
      quoteArg(paths.nodeExePath),
      quoteArg(effectiveBridges.claudeBridge),
      '--event',
      eventName,
      '--port-file',
      quoteArg(paths.portFilePath),
    ];
    if (includeFallback && paths.claudeFallbackPs1Path) {
      parts.push('--fallback-ps1', quoteArg(paths.claudeFallbackPs1Path));
    }
    return parts.join(' ');
  };

  hooksSection.Notification = [
    ...existingNotifications.filter((g) => !isNexusClaudeGroup(g) && !isLegacyNotifyGroup(g)),
    {
      matcher: 'permission_prompt|elicitation_dialog',
      hooks: [
        {
          type: 'command',
          command: buildClaudeCmd('Notification', true),
          shell: 'powershell',
          timeout: 15,
        },
      ],
    },
  ];

  const mergeEventGroup = (eventName: string, matcher?: string) => {
    const prev = Array.isArray(hooksSection[eventName]) ? hooksSection[eventName] : [];
    const cleaned = prev.filter((g) => !isNexusClaudeGroup(g));
    const entry: ClaudeHookGroup = {
      ...(matcher !== undefined ? { matcher } : {}),
      hooks: [
        {
          type: 'command',
          command: buildClaudeCmd(eventName, false),
          shell: 'powershell',
          timeout: 5,
        },
      ],
    };
    hooksSection[eventName] = [...cleaned, entry];
  };

  mergeEventGroup('PermissionRequest', '');
  mergeEventGroup('UserPromptSubmit');
  mergeEventGroup('Stop');

  if (
    claudeObj.statusLine !== undefined &&
    !JSON.stringify(claudeObj.statusLine).includes(CLAUDE_BRIDGE_MARKER) &&
    !fs.existsSync(savedStatusLinePath)
  ) {
    fs.writeFileSync(savedStatusLinePath, JSON.stringify(claudeObj.statusLine, null, 2), 'utf-8');
  }

  claudeObj.statusLine = {
    type: 'command',
    command: [
      quoteArg(paths.nodeExePath),
      quoteArg(effectiveBridges.claudeBridge),
      '--event',
      'StatusLine',
      '--port-file',
      quoteArg(paths.portFilePath),
    ].join(' '),
  };

  claudeObj.hooks = hooksSection;
  fs.writeFileSync(paths.claudeSettingsPath, JSON.stringify(claudeObj, null, 2), 'utf-8');

  // 2. Install Antigravity hooks (STRICTLY NO PreToolUse; preserves vault-doc-auto-mirror)
  fs.mkdirSync(path.dirname(paths.antigravityHooksPath), { recursive: true });
  const agyBackupPath = `${paths.antigravityHooksPath}.bak-agent-nexus`;

  let agyObj: Record<string, unknown> = {};
  if (fs.existsSync(paths.antigravityHooksPath)) {
    const raw = fs.readFileSync(paths.antigravityHooksPath, 'utf-8');
    if (!fs.existsSync(agyBackupPath)) {
      fs.writeFileSync(agyBackupPath, raw, 'utf-8');
    }
    agyObj = JSON.parse(raw) as Record<string, unknown>;
  }

  const buildAgyCmd = (eventName: string): string =>
    [
      quoteArg(paths.nodeExePath),
      quoteArg(effectiveBridges.agyBridge),
      '--event',
      eventName,
      '--port-file',
      quoteArg(paths.portFilePath),
    ].join(' ');

  // Intentionally omit PreToolUse and PostToolUse (*): spawning node.exe on every tool call adds host latency;
  // PreInvocation + Stop + adaptive 300ms poll during WAITING_ACTION covers all state transitions with zero tool overhead.
  agyObj[AGY_HOOK_KEY] = {
    enabled: true,
    PreInvocation: [
      {
        type: 'command',
        command: buildAgyCmd('PreInvocation'),
        timeout: 3,
      },
    ],
    Stop: [
      {
        type: 'command',
        command: buildAgyCmd('Stop'),
        timeout: 3,
      },
    ],
  };

  fs.writeFileSync(paths.antigravityHooksPath, JSON.stringify(agyObj, null, 2), 'utf-8');

  return getHookInstallStatus(paths, serverPort);
}

export function uninstallHooks(paths: HookTargetPaths, serverPort: number): HookInstallStatus {
  const savedNotifyPath = `${paths.claudeSettingsPath}.nexus-saved-notify.json`;
  const savedStatusLinePath = `${paths.claudeSettingsPath}.nexus-saved-statusline.json`;

  if (fs.existsSync(paths.claudeSettingsPath)) {
    const claudeObj = JSON.parse(fs.readFileSync(paths.claudeSettingsPath, 'utf-8')) as Record<
      string,
      unknown
    >;
    let modified = false;

    if (claudeObj.hooks && typeof claudeObj.hooks === 'object' && !Array.isArray(claudeObj.hooks)) {
      const hooksSection = { ...(claudeObj.hooks as Record<string, ClaudeHookGroup[]>) };

      for (const key of Object.keys(hooksSection)) {
        if (Array.isArray(hooksSection[key])) {
          const remaining = hooksSection[key].filter((g) => !isNexusClaudeGroup(g));
          if (remaining.length > 0) {
            hooksSection[key] = remaining;
          } else {
            delete hooksSection[key];
          }
        }
      }

      if (fs.existsSync(savedNotifyPath)) {
        try {
          const savedGroups = JSON.parse(
            fs.readFileSync(savedNotifyPath, 'utf-8'),
          ) as ClaudeHookGroup[];
          const curNotif = Array.isArray(hooksSection.Notification)
            ? hooksSection.Notification
            : [];
          hooksSection.Notification = [...curNotif, ...savedGroups];
          fs.unlinkSync(savedNotifyPath);
        } catch {
          // Ignore malformed saved notify backup
        }
      }

      claudeObj.hooks = hooksSection;
      modified = true;
    }

    if (fs.existsSync(savedStatusLinePath)) {
      try {
        claudeObj.statusLine = JSON.parse(fs.readFileSync(savedStatusLinePath, 'utf-8'));
        fs.unlinkSync(savedStatusLinePath);
        modified = true;
      } catch {
        // Ignore malformed saved statusLine backup
      }
    } else if (
      claudeObj.statusLine &&
      JSON.stringify(claudeObj.statusLine).includes(CLAUDE_BRIDGE_MARKER)
    ) {
      delete claudeObj.statusLine;
      modified = true;
    }

    if (modified) {
      fs.writeFileSync(paths.claudeSettingsPath, JSON.stringify(claudeObj, null, 2), 'utf-8');
    }
  }

  if (fs.existsSync(paths.antigravityHooksPath)) {
    const agyObj = JSON.parse(fs.readFileSync(paths.antigravityHooksPath, 'utf-8')) as Record<
      string,
      unknown
    >;
    delete agyObj[AGY_HOOK_KEY];
    fs.writeFileSync(paths.antigravityHooksPath, JSON.stringify(agyObj, null, 2), 'utf-8');
  }

  return getHookInstallStatus(paths, serverPort);
}
