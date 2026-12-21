import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type {
  AlertEvent,
  NormalizedHookEvent,
  SessionPhase,
  SurfaceKind,
  WaitReasonKind,
} from '../../shared/types';
import type { StateStore } from '../core/stateStore';
import {
  isAwaitingBackgroundWorkTurn,
  isSystemServiceRestartTurn,
  isWorkerAgentTranscript,
} from '../adapters/antigravityAdapter';
import { isHeadlessClaudeEntrypoint, isSystemTempCwd } from '../adapters/headlessFilter';
import { readJsonlTail } from '../adapters/jsonlTailReader';
import { parseClaudeStatusLineQuota } from '../quota/quotaTracker';

export interface HookServerOptions {
  preferredPort?: number;
  portFilePath?: string;
  authToken?: string;
  allowedTranscriptRoots?: string[];
  isSubagentId?: (rawId: string) => boolean;
  hasActiveChildren?: (rawId: string) => boolean;
  isTerminalProcessVisible?: (parentPid: number) => boolean | Promise<boolean>;
  onHeadlessSessionDetected?: (sessionId: string) => void;
  onAlert?: (alert: AlertEvent) => void;
  onStateChanged?: () => void;
  onAntigravityTurnStopped?: () => void;
}

export interface RunningHookServer {
  port: number;
  token: string;
  close: () => Promise<void>;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

export function isAllowedLoopbackHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) {
    return false;
  }
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx < 0) return false;
    const hostPart = trimmed.slice(0, closeIdx + 1);
    const rest = trimmed.slice(closeIdx + 1);
    return LOOPBACK_HOSTS.has(hostPart) && (rest === '' || /^:\d+$/.test(rest));
  }
  const colonIdx = trimmed.indexOf(':');
  const hostPart = colonIdx >= 0 ? trimmed.slice(0, colonIdx) : trimmed;
  const portPart = colonIdx >= 0 ? trimmed.slice(colonIdx + 1) : '';
  return LOOPBACK_HOSTS.has(hostPart) && (portPart === '' || /^\d+$/.test(portPart));
}

export function isAuthorizedToken(provided: string | string[] | undefined, expected: string): boolean {
  if (typeof provided !== 'string' || !provided || !expected) {
    return false;
  }
  const a = Buffer.from(provided, 'utf-8');
  const b = Buffer.from(expected, 'utf-8');
  if (a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

export function isAllowedTranscriptPath(targetPath: string, allowedRoots: string[]): boolean {
  if (!targetPath || allowedRoots.length === 0) {
    return false;
  }
  let realTarget: string;
  try {
    realTarget = fs.realpathSync(targetPath);
  } catch {
    return false;
  }
  const normTarget =
    process.platform === 'win32'
      ? path.resolve(realTarget).toLowerCase()
      : path.resolve(realTarget);

  for (const root of allowedRoots) {
    if (!root) continue;
    let realRoot: string;
    try {
      realRoot = fs.realpathSync(root);
    } catch {
      realRoot = path.resolve(root);
    }
    const normRoot =
      process.platform === 'win32'
        ? path.resolve(realRoot).toLowerCase()
        : path.resolve(realRoot);
    const rel = path.relative(normRoot, normTarget);
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
      return true;
    }
  }
  return false;
}

function detectAgySurface(payload: Record<string, unknown>): SurfaceKind {
  const probe = `${String(payload.transcriptPath ?? '')} ${String(payload.artifactDirectoryPath ?? '')}`.toLowerCase();
  if (probe.includes('antigravity-cli')) {
    return 'terminal';
  }
  if (probe.includes('antigravity-ide')) {
    return 'ide';
  }
  return 'desktop';
}

function detectClaudeSurface(entrypoint: string): SurfaceKind {
  const lower = entrypoint.trim().toLowerCase();
  if (lower.includes('desktop')) {
    return 'desktop';
  }
  if (lower.includes('ide') || lower.includes('vscode') || lower.includes('jetbrains')) {
    return 'ide';
  }
  return 'terminal';
}

function isHeadlessClaudeTranscript(
  transcriptPath: string | undefined,
  allowedRoots: string[],
): boolean {
  if (!transcriptPath || !isAllowedTranscriptPath(transcriptPath, allowedRoots)) {
    return false;
  }
  const records = readJsonlTail(transcriptPath, 32768);
  for (const rec of records) {
    if (
      rec.isSidechain === true ||
      isHeadlessClaudeEntrypoint(typeof rec.entrypoint === 'string' ? rec.entrypoint : undefined)
    ) {
      return true;
    }
  }
  return false;
}

function isClaudeLoginOrSyntheticTurn(
  lastMsg: string,
  transcriptPath: string | undefined,
  allowedRoots: string[],
): boolean {
  const trimmed = lastMsg.trim();
  if (/^(not logged in\b|please run \/login\b|login successful\b)/i.test(trimmed)) {
    return true;
  }
  if (transcriptPath && isAllowedTranscriptPath(transcriptPath, allowedRoots)) {
    const records = readJsonlTail(transcriptPath, 32768);
    for (let i = records.length - 1; i >= 0; i--) {
      const rec = records[i];
      if (rec.type === 'assistant') {
        const msg =
          rec.message && typeof rec.message === 'object'
            ? (rec.message as { model?: unknown })
            : undefined;
        return rec.isApiErrorMessage === true || msg?.model === '<synthetic>';
      }
    }
  }
  return false;
}

function normalizeClaudeEvent(
  eventName: string,
  payload: Record<string, unknown>,
  allowedRoots: string[],
  headerEntrypoint = '',
  onHeadlessSessionDetected?: (sessionId: string) => void,
): NormalizedHookEvent | null {
  const rawSessionId =
    (typeof payload.session_id === 'string' && payload.session_id) ||
    (typeof payload.sessionId === 'string' && payload.sessionId) ||
    (typeof payload.cwd === 'string' && payload.cwd
      ? `cwd-${Buffer.from(payload.cwd).toString('hex').slice(0, 16)}`
      : 'claude-active');

  const cwd = typeof payload.cwd === 'string' ? payload.cwd : '';
  const effectiveEntrypoint =
    headerEntrypoint || (typeof payload.entrypoint === 'string' ? payload.entrypoint : '');
  const kind = typeof payload.kind === 'string' ? payload.kind : undefined;
  const surface = detectClaudeSurface(effectiveEntrypoint);
  const transcriptPath =
    typeof payload.transcript_path === 'string' ? payload.transcript_path : undefined;

  if (
    isHeadlessClaudeEntrypoint(effectiveEntrypoint, kind) ||
    (surface === 'terminal' && isSystemTempCwd(cwd)) ||
    isHeadlessClaudeTranscript(transcriptPath, allowedRoots)
  ) {
    onHeadlessSessionDetected?.(`claude:${rawSessionId}`);
    return null;
  }

  const projectName = cwd ? path.basename(cwd) : 'Claude';

  if (eventName === 'PermissionRequest') {
    const toolName = typeof payload.tool_name === 'string' ? payload.tool_name : 'Tool';
    const toolInput =
      payload.tool_input && typeof payload.tool_input === 'object'
        ? (payload.tool_input as Record<string, unknown>)
        : {};
    const detail =
      (typeof toolInput.command === 'string' && toolInput.command) ||
      (typeof toolInput.file_path === 'string' && toolInput.file_path) ||
      '';
    return {
      provider: 'claude',
      surface,
      rawSessionId,
      cwd,
      projectName,
      phase: 'WAITING_ACTION',
      waitReason: 'permission',
      pendingActionText: detail ? `等待授权 ${toolName}: ${detail}` : `等待授权执行 ${toolName}`,
    };
  }

  if (eventName === 'Notification') {
    const notifType =
      typeof payload.notification_type === 'string' ? payload.notification_type : '';
    if (notifType && notifType !== 'permission_prompt' && notifType !== 'elicitation_dialog') {
      return null;
    }
    const message = typeof payload.message === 'string' ? payload.message : '';
    let waitReason: WaitReasonKind = 'permission';
    if (notifType === 'elicitation_dialog') {
      waitReason = 'elicitation';
    }
    return {
      provider: 'claude',
      surface,
      rawSessionId,
      cwd,
      projectName,
      phase: 'WAITING_ACTION',
      waitReason,
      pendingActionText: message || '等待你在 Claude 中确认或选择',
    };
  }

  if (eventName === 'UserPromptSubmit') {
    const promptText = typeof payload.prompt === 'string' ? payload.prompt : undefined;
    return {
      provider: 'claude',
      surface,
      rawSessionId,
      cwd,
      projectName,
      title: promptText,
      phase: 'RUNNING',
    };
  }

  if (eventName === 'Stop') {
    const rawAssistantMsg =
      typeof payload.last_assistant_message === 'string' ? payload.last_assistant_message : '';
    if (isClaudeLoginOrSyntheticTurn(rawAssistantMsg, transcriptPath, allowedRoots)) {
      return {
        provider: 'claude',
        surface,
        rawSessionId,
        cwd,
        projectName,
        phase: 'IDLE',
      };
    }
    const lastMsg = rawAssistantMsg || '本轮任务已执行完毕，待查看结果';
    return {
      provider: 'claude',
      surface,
      rawSessionId,
      cwd,
      projectName,
      phase: 'READY_REVIEW',
      previewText: lastMsg,
    };
  }

  return null;
}

function normalizeAgyEvent(
  eventName: string,
  payload: Record<string, unknown>,
  allowedRoots: string[],
  hasActiveChildren?: (rawId: string) => boolean,
  onHeadlessSessionDetected?: (sessionId: string) => void,
): NormalizedHookEvent | null {
  const rawSessionId =
    typeof payload.conversationId === 'string' && payload.conversationId
      ? payload.conversationId
      : '';
  if (!rawSessionId) {
    return null;
  }

  const cwd = typeof payload.cwd === 'string' ? payload.cwd : '';
  const surface = detectAgySurface(payload);
  if (surface === 'terminal' && isSystemTempCwd(cwd)) {
    onHeadlessSessionDetected?.(`antigravity:${rawSessionId}`);
    return null;
  }

  const transcriptPath =
    typeof payload.transcriptPath === 'string' ? payload.transcriptPath : '';
  let tailSteps: Array<Record<string, unknown>> = [];
  if (transcriptPath && isAllowedTranscriptPath(transcriptPath, allowedRoots)) {
    tailSteps = readJsonlTail(transcriptPath, 49152);
    if (isSystemServiceRestartTurn(tailSteps) || isWorkerAgentTranscript(tailSteps)) {
      return null;
    }
  }

  const projectName = cwd ? path.basename(cwd) : 'Antigravity';
  const lastUserInput =
    typeof payload.lastUserInput === 'string' && payload.lastUserInput
      ? payload.lastUserInput
      : undefined;

  if (eventName === 'PreInvocation') {
    return {
      provider: 'antigravity',
      surface,
      rawSessionId,
      cwd,
      projectName,
      title: lastUserInput,
      phase: 'RUNNING',
    };
  }

  if (eventName === 'PostToolUse') {
    const toolCall =
      payload.toolCall && typeof payload.toolCall === 'object'
        ? (payload.toolCall as { name?: string })
        : undefined;
    return {
      provider: 'antigravity',
      surface,
      rawSessionId,
      cwd,
      projectName,
      title: lastUserInput,
      phase: 'RUNNING',
      activeTool: toolCall?.name,
    };
  }

  if (eventName === 'Stop') {
    const reason =
      typeof payload.terminationReason === 'string' ? payload.terminationReason : 'NO_TOOL_CALL';
    if (
      reason !== 'USER_CANCELED' &&
      (isAwaitingBackgroundWorkTurn(tailSteps) || Boolean(hasActiveChildren?.(rawSessionId)))
    ) {
      return {
        provider: 'antigravity',
        surface,
        rawSessionId,
        cwd,
        projectName,
        title: lastUserInput,
        phase: 'RUNNING',
      };
    }
    const phase: SessionPhase = reason === 'USER_CANCELED' ? 'IDLE' : 'READY_REVIEW';
    return {
      provider: 'antigravity',
      surface,
      rawSessionId,
      cwd,
      projectName,
      title: lastUserInput,
      phase,
      previewText: phase === 'READY_REVIEW' ? '会话执行完毕，等待你查看产出结果' : undefined,
    };
  }

  return null;
}

function listenOnPort(server: http.Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      const addr = server.address();
      resolve(typeof addr === 'object' && addr ? addr.port : port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
}

export async function startHookServer(
  store: StateStore,
  options: HookServerOptions = {},
): Promise<RunningHookServer> {
  const preferredPort = options.preferredPort ?? 47821;
  const portFilePath =
    options.portFilePath ?? path.join(os.homedir(), '.agent-nexus-port.json');
  const authToken = options.authToken ?? crypto.randomBytes(24).toString('hex');
  const allowedTranscriptRoots = options.allowedTranscriptRoots ?? [
    path.join(os.homedir(), '.claude'),
    path.join(os.homedir(), '.gemini'),
    path.join(os.homedir(), '.codex'),
  ];

  const server = http.createServer((req, res) => {
    if (req.headers.origin || req.headers['sec-fetch-site']) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'forbidden_origin' }));
      return;
    }

    if (!isAllowedLoopbackHost(req.headers.host)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'forbidden_host' }));
      return;
    }

    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method !== 'POST' || !url.pathname.startsWith('/api/events/')) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false }));
      return;
    }

    if (!isAuthorizedToken(req.headers['x-nexus-token'], authToken)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
      return;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    req.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes <= 262_144) {
        chunks.push(chunk);
      }
    });

    req.on('end', () => {
      void (async () => {
        try {
          const raw = Buffer.concat(chunks).toString('utf-8');
          const payload = raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {};
          const eventName =
            url.searchParams.get('event') ||
            (typeof payload.hookEventName === 'string' ? payload.hookEventName : '');
          const rawParentPid = req.headers['x-nexus-parent-pid'];
          const parentPid =
            typeof rawParentPid === 'string' ? Number(rawParentPid) || 0 : 0;
          const headerEntrypoint =
            typeof req.headers['x-nexus-entrypoint'] === 'string'
              ? req.headers['x-nexus-entrypoint']
              : '';

          let normalized: NormalizedHookEvent | null = null;
          if (url.pathname === '/api/events/claude') {
            if (eventName === 'StatusLine') {
              const nowMs = Date.now();
              const { quota, contextTokens } = parseClaudeStatusLineQuota(payload, nowMs);
              let changed = false;
              if (quota) {
                store.updateProviderQuota(quota);
                changed = true;
              }
              if (typeof contextTokens === 'number' && contextTokens > 0) {
                const rawSid =
                  (typeof payload.session_id === 'string' && payload.session_id) ||
                  (typeof payload.sessionId === 'string' && payload.sessionId) ||
                  undefined;
                const workspaceObj =
                  payload.workspace && typeof payload.workspace === 'object'
                    ? (payload.workspace as Record<string, unknown>)
                    : undefined;
                const cwd =
                  (typeof payload.cwd === 'string' && payload.cwd) ||
                  (typeof workspaceObj?.current_dir === 'string' && workspaceObj.current_dir) ||
                  undefined;
                if (
                  store.updateSessionContextTokens('claude', {
                    rawSessionId: rawSid,
                    cwd,
                    contextTokens,
                    observedAtMs: nowMs,
                    sourcePriority: 2,
                  })
                ) {
                  changed = true;
                }
              }
              if (changed) {
                options.onStateChanged?.();
              }
            } else {
              normalized = normalizeClaudeEvent(
                eventName,
                payload,
                allowedTranscriptRoots,
                headerEntrypoint,
                options.onHeadlessSessionDetected,
              );
            }
          } else if (url.pathname === '/api/events/antigravity') {
            if (
              typeof payload.conversationId === 'string' &&
              options.isSubagentId?.(payload.conversationId)
            ) {
              normalized = null;
            } else {
              normalized = normalizeAgyEvent(
                eventName,
                payload,
                allowedTranscriptRoots,
                options.hasActiveChildren,
                options.onHeadlessSessionDetected,
              );
              if (normalized && options.isSubagentId?.(normalized.rawSessionId)) {
                normalized = null;
              }
            }
          }

          if (
            normalized &&
            (normalized.surface ?? 'terminal') === 'terminal' &&
            parentPid > 0 &&
            options.isTerminalProcessVisible
          ) {
            let visible = true;
            try {
              visible = await options.isTerminalProcessVisible(parentPid);
            } catch {
              visible = true;
            }
            if (!visible) {
              options.onHeadlessSessionDetected?.(
                `${normalized.provider}:${normalized.rawSessionId}`,
              );
              normalized = null;
            }
          }

          if (
            normalized &&
            url.pathname === '/api/events/antigravity' &&
            eventName === 'Stop' &&
            normalized.phase !== 'RUNNING'
          ) {
            options.onAntigravityTurnStopped?.();
          }

          if (normalized) {
            const alert = store.ingestHookEvent(normalized);
            options.onStateChanged?.();
            if (alert) {
              options.onAlert?.(alert);
            }
          }

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false }));
        }
      })();
    });
  });

  let boundPort: number;
  try {
    boundPort = await listenOnPort(server, preferredPort);
  } catch {
    boundPort = await listenOnPort(server, 0);
  }

  try {
    fs.mkdirSync(path.dirname(portFilePath), { recursive: true });
    fs.writeFileSync(
      portFilePath,
      JSON.stringify({ port: boundPort, token: authToken, pid: process.pid, updatedAt: Date.now() }),
      { encoding: 'utf-8', mode: 0o600 },
    );
  } catch {
    // Non-fatal if home dir write fails
  }

  return {
    port: boundPort,
    token: authToken,
    close: () =>
      new Promise<void>((resolve) => {
        try {
          if (fs.existsSync(portFilePath)) {
            fs.unlinkSync(portFilePath);
          }
        } catch {
          // Ignore port file cleanup error
        }
        server.close(() => resolve());
      }),
  };
}
