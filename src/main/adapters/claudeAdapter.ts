import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AdapterHealth,
  AgentSession,
  ProviderQuota,
  SessionPhase,
  SurfaceKind,
  WaitReasonKind,
} from '../../shared/types';
import { describeToolRequest, type ToolRequest } from '../../shared/toolRequest';
import {
  extractClaudeAccountFingerprint,
  normalizeQuotaForNow,
  parseClaudeCachedUsageQuota,
} from '../quota/quotaTracker';
import { redactSecrets } from '../security/redact';
import { countPendingBackgroundTasks } from './claudeBackgroundTasks';
import { isHeadlessClaudeEntrypoint, isSystemTempCwd } from './headlessFilter';
import { readJsonlTail } from './jsonlTailReader';

interface ClaudeSessionJson {
  pid?: number;
  sessionId?: string;
  hostSessionId?: string;
  cwd?: string;
  startedAt?: number;
  promptedAt?: number;
  updatedAt?: number;
  statusUpdatedAt?: number;
  kind?: string;
  entrypoint?: string;
  name?: string;
  status?: string;
  waitingFor?: string;
}

interface TranscriptSummary {
  mtimeMs: number;
  size: number;
  customTitle: string;
  lastPrompt: string;
  previewText: string;
  activeTool?: string;
  lastToolRequest?: ToolRequest;
  contextTokens?: number;
  pendingBackgroundCount: number;
  hasAssistantTurn: boolean;
  isMidTurn: boolean;
  isHeadlessTranscript: boolean;
  lastAssistantTimestampMs: number;
  turnMarker: string;
}

const CLAUDE_MID_TURN_WINDOW_MS = 180_000;
/** Four in five turns that wait for background work resume by themselves within this time. */
const BACKGROUND_HOLD_MS = 10 * 60_000;
/** Same shape Claude Desktop accepts in its own session links. */
const HOST_SESSION_ID_PATTERN = /^local_[A-Za-z0-9-]{1,64}$/;

export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === 'EPERM';
  }
}

function mapSurface(entrypoint?: string): SurfaceKind {
  if (!entrypoint) {
    return 'terminal';
  }
  const lower = entrypoint.toLowerCase();
  if (lower.includes('desktop')) {
    return 'desktop';
  }
  if (lower.includes('ide') || lower.includes('vscode') || lower.includes('jetbrains')) {
    return 'ide';
  }
  return 'terminal';
}

export class ClaudeAdapter {
  private readonly claudeRoot: string;
  private readonly claudeConfigPath: string;
  private readonly isPidAlive: (pid: number) => boolean;
  private readonly jsonlPathBySessionId = new Map<string, string>();
  private readonly transcriptCache = new Map<string, TranscriptSummary>();
  private cachedConfigQuota: { mtimeMs: number; size: number; quota: ProviderQuota | null } | null =
    null;
  private lastAccountFingerprint: string | undefined;
  private readonly health: AdapterHealth = {
    provider: 'claude',
    status: 'ok',
    parseErrors: 0,
    consecutiveFailures: 0,
  };

  constructor(
    claudeRoot = path.join(os.homedir(), '.claude'),
    isPidAlive: (pid: number) => boolean = defaultIsPidAlive,
    claudeConfigPath?: string,
  ) {
    this.claudeRoot = claudeRoot;
    this.isPidAlive = isPidAlive;
    this.claudeConfigPath =
      claudeConfigPath ??
      (path.basename(claudeRoot).toLowerCase() === '.claude'
        ? path.join(path.dirname(claudeRoot), '.claude.json')
        : path.join(claudeRoot, '.claude.json'));
  }

  public getHealth(): AdapterHealth {
    return { ...this.health };
  }

  private refreshCachedQuota(nowMs: number): void {
    try {
      if (!fs.existsSync(this.claudeConfigPath)) {
        return;
      }
      const stat = fs.statSync(this.claudeConfigPath);
      if (
        this.cachedConfigQuota &&
        this.cachedConfigQuota.mtimeMs === stat.mtimeMs &&
        this.cachedConfigQuota.size === stat.size
      ) {
        return;
      }
      const parsed = JSON.parse(fs.readFileSync(this.claudeConfigPath, 'utf-8')) as Record<
        string,
        unknown
      >;
      const accountFp = extractClaudeAccountFingerprint(parsed);
      const accountChanged = Boolean(
        this.lastAccountFingerprint && accountFp && this.lastAccountFingerprint !== accountFp,
      );
      if (accountFp) {
        this.lastAccountFingerprint = accountFp;
      }
      const quota = parseClaudeCachedUsageQuota(parsed, nowMs, Math.floor(stat.mtimeMs));
      const nextQuota: ProviderQuota | null = quota
        ? { ...quota, accountFingerprint: quota.accountFingerprint ?? accountFp }
        : accountChanged
          ? {
              provider: 'claude',
              status: 'unavailable',
              accountFingerprint: accountFp,
              updatedAtMs: nowMs,
            }
          : this.cachedConfigQuota?.quota ?? null;
      this.cachedConfigQuota = {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        quota: nextQuota,
      };
    } catch {
      // Ignore transient half-written .claude.json and retain last known good quota
    }
  }

  public getLatestQuota(nowMs = Date.now()): ProviderQuota | null {
    this.refreshCachedQuota(nowMs);
    return this.cachedConfigQuota?.quota
      ? normalizeQuotaForNow(this.cachedConfigQuota.quota, nowMs)
      : null;
  }

  private resolveSessionJsonlPath(sessionId: string): string | null {
    const cached = this.jsonlPathBySessionId.get(sessionId);
    if (cached && fs.existsSync(cached)) {
      return cached;
    }

    const projectsDir = path.join(this.claudeRoot, 'projects');
    if (!fs.existsSync(projectsDir)) {
      return null;
    }

    try {
      const subdirs = fs.readdirSync(projectsDir, { withFileTypes: true });
      for (const dirent of subdirs) {
        if (!dirent.isDirectory()) {
          continue;
        }
        const candidate = path.join(projectsDir, dirent.name, `${sessionId}.jsonl`);
        if (fs.existsSync(candidate)) {
          this.jsonlPathBySessionId.set(sessionId, candidate);
          return candidate;
        }
      }
    } catch {
      // Ignore transient directory scan errors
    }

    return null;
  }

  private readTranscriptSummary(sessionId: string): TranscriptSummary | null {
    const filePath = this.resolveSessionJsonlPath(sessionId);
    if (!filePath) {
      return null;
    }

    try {
      const stat = fs.statSync(filePath);
      const prev = this.transcriptCache.get(filePath);
      if (prev && prev.mtimeMs === stat.mtimeMs && prev.size === stat.size) {
        return prev;
      }

      const records = readJsonlTail(filePath, 65536);
      let customTitle = '';
      let lastPrompt = '';
      let previewText = '';
      let activeTool: string | undefined;
      let lastToolRequest: ToolRequest | undefined;
      let contextTokens: number | undefined;
      let hasAssistantTurn = false;
      let isMidTurn = false;
      let isHeadlessTranscript = false;
      let lastAssistantTimestampMs = 0;
      let lastAssistantKey = '';
      let assistantCount = 0;

      for (const rec of records) {
        if (
          rec.isSidechain === true ||
          isHeadlessClaudeEntrypoint(
            typeof rec.entrypoint === 'string' ? rec.entrypoint : undefined,
          )
        ) {
          isHeadlessTranscript = true;
        }
        const recType = typeof rec.type === 'string' ? rec.type : '';
        if (recType === 'custom-title' && typeof rec.customTitle === 'string') {
          customTitle = rec.customTitle;
        } else if (recType === 'last-prompt' && typeof rec.lastPrompt === 'string') {
          lastPrompt = rec.lastPrompt;
        } else if (recType === 'assistant' && rec.message && typeof rec.message === 'object') {
          const msg = rec.message as {
            content?: unknown;
            model?: unknown;
            stop_reason?: unknown;
            usage?: Record<string, unknown>;
          };
          if (rec.isApiErrorMessage === true || msg.model === '<synthetic>') {
            activeTool = undefined;
            isMidTurn = false;
            continue;
          }
          hasAssistantTurn = true;
          assistantCount++;
          if (msg.usage && typeof msg.usage === 'object') {
            const promptSum =
              (Number(msg.usage.input_tokens) || 0) +
              (Number(msg.usage.cache_creation_input_tokens) || 0) +
              (Number(msg.usage.cache_read_input_tokens) || 0);
            if (promptSum > 0) {
              contextTokens = Math.round(promptSum);
            }
          }
          if (typeof rec.timestamp === 'string') {
            const parsedTs = Date.parse(rec.timestamp);
            if (Number.isFinite(parsedTs) && parsedTs > 0) {
              lastAssistantTimestampMs = Math.max(lastAssistantTimestampMs, parsedTs);
            }
          }
          lastAssistantKey =
            (typeof rec.uuid === 'string' && rec.uuid) ||
            (typeof rec.requestId === 'string' && rec.requestId) ||
            String(assistantCount);
          const stopReason = typeof msg.stop_reason === 'string' ? msg.stop_reason : undefined;
          if (typeof msg.content === 'string') {
            previewText = msg.content;
            activeTool = undefined;
            isMidTurn = stopReason === 'tool_use';
          } else if (Array.isArray(msg.content)) {
            let latestToolInMsg: string | undefined;
            let hasTextBlock = false;
            let hasThinkingBlock = false;
            for (const block of msg.content) {
              if (!block || typeof block !== 'object') continue;
              const b = block as {
                type?: string;
                text?: string;
                name?: string;
                input?: Record<string, unknown>;
              };
              if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
                previewText = b.text;
                hasTextBlock = true;
              } else if (b.type === 'tool_use' && typeof b.name === 'string') {
                latestToolInMsg = b.name;
                lastToolRequest = describeToolRequest(
                  b.name,
                  b.input && typeof b.input === 'object' ? b.input : undefined,
                );
              } else if (b.type === 'thinking') {
                hasThinkingBlock = true;
              }
            }
            activeTool = latestToolInMsg;
            if (
              stopReason === 'tool_use' ||
              latestToolInMsg !== undefined ||
              (hasThinkingBlock && !hasTextBlock && stopReason !== 'end_turn')
            ) {
              isMidTurn = true;
            } else {
              isMidTurn = false;
            }
          }
        } else if (recType === 'user') {
          // A user prompt or tool_result arrived; waiting for next assistant response
          activeTool = undefined;
          isMidTurn = true;
        } else if (
          recType === 'api-request' ||
          recType === 'api-request-blob' ||
          recType === 'progress'
        ) {
          isMidTurn = true;
        } else if (
          recType === 'system' &&
          (rec.subtype === 'stop_hook_summary' || rec.subtype === 'turn_duration')
        ) {
          activeTool = undefined;
          isMidTurn = false;
        }
      }

      const summary: TranscriptSummary = {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        customTitle,
        lastPrompt,
        previewText,
        activeTool,
        lastToolRequest,
        contextTokens,
        pendingBackgroundCount: countPendingBackgroundTasks(records),
        hasAssistantTurn,
        isMidTurn,
        isHeadlessTranscript,
        lastAssistantTimestampMs,
        turnMarker: lastAssistantKey ? `asst:${lastAssistantKey}` : `sz:${stat.size}`,
      };
      this.transcriptCache.set(filePath, summary);
      return summary;
    } catch {
      return null;
    }
  }

  public poll(nowMs = Date.now()): AgentSession[] {
    this.refreshCachedQuota(nowMs);
    const sessionsDir = path.join(this.claudeRoot, 'sessions');
    if (!fs.existsSync(sessionsDir)) {
      return [];
    }

    let entries: string[] = [];
    try {
      entries = fs.readdirSync(sessionsDir).filter((f) => f.endsWith('.json'));
    } catch {
      return [];
    }

    const bySessionId = new Map<string, AgentSession>();
    let parsedOkCount = 0;
    let parseFailCount = 0;
    let schemaMismatchCount = 0;
    let latestSchemaFp: string | undefined;

    for (const fileName of entries) {
      const fullPath = path.join(sessionsDir, fileName);
      try {
        const stat = fs.statSync(fullPath);
        const rawObj = JSON.parse(fs.readFileSync(fullPath, 'utf-8')) as unknown;
        if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) {
          schemaMismatchCount += 1;
          continue;
        }
        const data = rawObj as ClaudeSessionJson;
        if (
          typeof data.sessionId !== 'string' &&
          typeof data.pid !== 'number' &&
          typeof data.cwd !== 'string' &&
          typeof data.status !== 'string'
        ) {
          schemaMismatchCount += 1;
          continue;
        }
        parsedOkCount += 1;
        latestSchemaFp = `sessions:${Object.keys(data).sort().join(',')}`;
        if (typeof data.pid === 'number' && !this.isPidAlive(data.pid)) {
          continue;
        }
        const sessionId = data.sessionId || path.basename(fileName, '.json');
        const cwd = data.cwd || '';
        const projectName = cwd ? path.basename(cwd) : 'Claude';
        const surface = mapSurface(data.entrypoint);
        const transcript = this.readTranscriptSummary(sessionId);
        if (
          isHeadlessClaudeEntrypoint(data.entrypoint, data.kind) ||
          transcript?.isHeadlessTranscript ||
          (surface === 'terminal' && isSystemTempCwd(cwd))
        ) {
          continue;
        }

        const rawStatus = (data.status || 'idle').toLowerCase();
        const waitingForText = typeof data.waitingFor === 'string' ? data.waitingFor.trim() : '';
        const isWaiting =
          rawStatus === 'waiting' ||
          rawStatus === 'waiting_for_input' ||
          rawStatus === 'needs_input' ||
          rawStatus === 'blocked' ||
          Boolean(waitingForText);
        const statusRunning =
          !isWaiting &&
          (rawStatus === 'running' ||
            rawStatus === 'working' ||
            rawStatus === 'busy' ||
            rawStatus === 'active');
        const transcriptMidTurn = Boolean(
          !isWaiting &&
            transcript?.isMidTurn &&
            nowMs - Math.floor(transcript.mtimeMs) <= CLAUDE_MID_TURN_WINDOW_MS,
        );
        const isRunning = statusRunning || transcriptMidTurn;

        const backgroundTaskCount =
          !isWaiting && !isRunning && transcript?.hasAssistantTurn
            ? transcript.pendingBackgroundCount
            : 0;
        const isHeldByBackground =
          backgroundTaskCount > 0 &&
          nowMs - (transcript?.lastAssistantTimestampMs ?? 0) <= BACKGROUND_HOLD_MS;

        const phase: SessionPhase = isWaiting
          ? 'WAITING_ACTION'
          : isRunning || isHeldByBackground
            ? 'RUNNING'
            : transcript?.hasAssistantTurn
              ? 'READY_REVIEW'
              : 'IDLE';
        let waitReason: WaitReasonKind | undefined;
        let pendingActionText: string | undefined;
        if (isWaiting) {
          if (/question|ask|choice|select/i.test(waitingForText)) {
            waitReason = 'question';
          } else if (/elicit|input|form/i.test(waitingForText)) {
            waitReason = 'elicitation';
          } else if (/plan|review/i.test(waitingForText)) {
            waitReason = 'plan_review';
          } else {
            waitReason = 'permission';
          }
          const request = transcript?.lastToolRequest;
          if (request) {
            pendingActionText = request.text;
            if (request.waitReason !== 'permission') {
              waitReason = request.waitReason;
            }
          } else {
            pendingActionText = waitingForText
              ? `等待你处理: ${waitingForText}`
              : '等待你在 Claude 中确认或选择';
          }
        }

        const updatedAtMs = isWaiting
          ? Math.max(
              data.statusUpdatedAt ?? 0,
              data.updatedAt ?? 0,
              Math.floor(transcript?.mtimeMs ?? 0),
              Math.floor(stat.mtimeMs),
            )
          : !isRunning && phase === 'READY_REVIEW' && (transcript?.lastAssistantTimestampMs ?? 0) > 0
            ? transcript!.lastAssistantTimestampMs
            : Math.max(
                data.updatedAt ?? 0,
                data.statusUpdatedAt ?? 0,
                Math.floor(transcript?.mtimeMs ?? 0),
                Math.floor(stat.mtimeMs),
              );
        const startedAtMs = data.startedAt ?? (updatedAtMs || nowMs);

        const turnMarker = isWaiting
          ? `wait:${data.statusUpdatedAt ?? data.updatedAt ?? transcript?.turnMarker ?? stat.size}`
          : transcript?.turnMarker;

        const title =
          transcript?.customTitle ||
          data.name ||
          transcript?.lastPrompt ||
          projectName;

        const session: AgentSession = {
          id: `claude:${sessionId}`,
          rawId: sessionId,
          hostSessionId:
            typeof data.hostSessionId === 'string' && HOST_SESSION_ID_PATTERN.test(data.hostSessionId)
              ? data.hostSessionId
              : undefined,
          provider: 'claude',
          surface,
          projectName,
          cwd,
          title: redactSecrets(title, 120),
          phase,
          turnMarker,
          waitReason,
          pendingActionText: pendingActionText ? redactSecrets(pendingActionText, 180) : undefined,
          previewText: redactSecrets(transcript?.previewText || transcript?.lastPrompt || '', 220),
          activeTool: isRunning ? transcript?.activeTool : undefined,
          subagentCount: 0,
          backgroundTaskCount: backgroundTaskCount || undefined,
          contextTokens: transcript?.contextTokens,
          pid: data.pid,
          startedAtMs,
          turnStartedAtMs: typeof data.promptedAt === 'number' ? data.promptedAt : undefined,
          updatedAtMs: updatedAtMs || nowMs,
        };

        const existing = bySessionId.get(sessionId);
        if (!existing || session.updatedAtMs >= existing.updatedAtMs) {
          bySessionId.set(sessionId, session);
        }
      } catch {
        parseFailCount += 1;
        // Skip unreadable or half-written session json
      }
    }

    if (latestSchemaFp) {
      this.health.schemaFingerprint = latestSchemaFp;
    }
    if (entries.length > 0 && parsedOkCount === 0 && (parseFailCount > 0 || schemaMismatchCount > 0)) {
      this.health.parseErrors += parseFailCount + schemaMismatchCount;
      this.health.consecutiveFailures += 1;
      if (schemaMismatchCount > 0 || this.health.consecutiveFailures >= 3) {
        this.health.status = 'degraded';
        this.health.degradedReason = 'Claude 会话文件格式异常，可能漏通知';
      }
    } else {
      this.health.status = 'ok';
      this.health.consecutiveFailures = 0;
      this.health.degradedReason = undefined;
      this.health.lastOkAtMs = nowMs;
    }

    return Array.from(bySessionId.values());
  }
}
