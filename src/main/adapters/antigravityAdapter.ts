import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PHASE_PRIORITY,
  type AdapterHealth,
  type AgentSession,
  type SessionPhase,
  type SurfaceKind,
  type WaitReasonKind,
} from '../../shared/types';
import { redactSecrets } from '../security/redact';
import { isSystemTempCwd } from './headlessFilter';
import { readJsonlTail } from './jsonlTailReader';
import {
  getSqliteFileStamp,
  inspectSqliteTableFingerprint,
  querySqliteReadOnly,
  querySqliteReadOnlyDetailed,
} from './sqliteReader';

const KNOWN_AGY_STATUS_RE =
  /^CASCADE_RUN_STATUS_(?:IDLE|RUNNING|UNSPECIFIED|COMPLETED|FAILED|ERROR|CANCELLED|CANCELED)$/i;

interface SummaryRow {
  conversation_id: string;
  title: string;
  preview: string;
  step_count: number;
  last_modified_time: string;
  workspace_uris: string;
  status: string;
  source: string;
  project_id: string;
  agent_name: string;
  not_fully_idle: number;
  parent_conversation_id: string;
  nesting_depth: number;
  last_user_input_time: string;
}

interface ToolCallItem {
  name?: string;
  args?: Record<string, unknown>;
}

interface CachedTranscriptSteps {
  mtimeMs: number;
  size: number;
  steps: Array<Record<string, unknown>>;
}

interface BlockingSignal {
  waitReason: WaitReasonKind;
  pendingActionText: string;
}

const STALE_FEEDBACK_CUTOFF_MS = 24 * 3600 * 1000;
const MID_TURN_TRANSCRIPT_WINDOW_MS = 180_000;
const CURRENT_USERNAME_LOWER = (() => {
  try {
    return os.userInfo().username.trim().toLowerCase();
  } catch {
    return '';
  }
})();
const GENERIC_FALLBACK_TITLES = new Set([
  '',
  'antigravity',
  ...(CURRENT_USERNAME_LOWER ? [CURRENT_USERNAME_LOWER] : []),
]);

const SURFACES: Array<{ dirName: string; surface: SurfaceKind }> = [
  { dirName: 'antigravity-cli', surface: 'terminal' },
  { dirName: 'antigravity', surface: 'desktop' },
  { dirName: 'antigravity-ide', surface: 'ide' },
];

function parseWorkspaceCwd(workspaceUrisJson: string): string {
  try {
    const arr = JSON.parse(workspaceUrisJson) as unknown;
    if (Array.isArray(arr) && typeof arr[0] === 'string' && arr[0].length > 0) {
      const uri = arr[0];
      if (uri.startsWith('file://')) {
        return fileURLToPath(uri);
      }
      return uri;
    }
  } catch {
    // Ignore malformed workspace URI JSON
  }
  return '';
}

function parseTimestampMs(raw: string, fallbackMs: number): number {
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : fallbackMs;
}

function resolveEffectiveSurface(defaultSurface: SurfaceKind, rowSource: string): SurfaceKind {
  const upper = (rowSource || '').toUpperCase();
  if (upper.includes('CLI')) {
    return 'terminal';
  }
  if (upper.includes('IDE')) {
    return 'ide';
  }
  return defaultSurface;
}

export function isUserTranscriptStep(step: Record<string, unknown>): boolean {
  const src = typeof step.source === 'string' ? step.source : '';
  return src === 'USER' || src === 'USER_EXPLICIT' || step.type === 'USER_INPUT';
}

function isChildOrWorkerRow(row: {
  parent_conversation_id?: string;
  nesting_depth?: number;
  agent_name?: string;
}): boolean {
  return Boolean(
    row.parent_conversation_id ||
      (typeof row.nesting_depth === 'number' && row.nesting_depth > 0) ||
      (typeof row.agent_name === 'string' && row.agent_name.trim() !== ''),
  );
}

export function isWorkerAgentTranscript(steps: Array<Record<string, unknown>>): boolean {
  if (steps.length === 0) {
    return false;
  }
  const first = steps[0];
  if (first.step_index === 0 && first.source === 'SYSTEM_SDK') {
    return true;
  }
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    if (step.type === 'PLANNER_RESPONSE' && Array.isArray(step.tool_calls)) {
      const tcs = step.tool_calls as ToolCallItem[];
      if (tcs.some((tc) => tc.name === 'finish')) {
        return true;
      }
    }
  }
  return false;
}

function extractBackgroundTaskId(text: string): string | null {
  const m = text.match(/task id:\s*["']?([^\s"']+)["']?/i);
  return m ? m[1] : null;
}

export function decodeToolArg(raw: unknown): unknown {
  if (typeof raw !== 'string') {
    return raw;
  }
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    trimmed === 'true' ||
    trimmed === 'false' ||
    trimmed === 'null'
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return raw;
    }
  }
  return raw;
}

export function decodeToolArgString(raw: unknown): string {
  const decoded = decodeToolArg(raw);
  return typeof decoded === 'string' ? decoded : '';
}

export function decodeToolArgBool(raw: unknown): boolean {
  const decoded = decodeToolArg(raw);
  return decoded === true || decoded === 'true';
}

export function decodeToolArgObject(raw: unknown): Record<string, unknown> | undefined {
  const decoded = decodeToolArg(raw);
  if (decoded && typeof decoded === 'object' && !Array.isArray(decoded)) {
    return decoded as Record<string, unknown>;
  }
  return undefined;
}

export function decodeToolArgArray(raw: unknown): unknown[] {
  const decoded = decodeToolArg(raw);
  return Array.isArray(decoded) ? decoded : [];
}

export function isAwaitingBackgroundWorkTurn(steps: Array<Record<string, unknown>>): boolean {
  if (steps.length === 0) {
    return false;
  }

  let userEpochStartIdx = 0;
  let subTurnStartIdx = 0;
  let foundSubTurnStart = false;
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    const src = typeof step.source === 'string' ? step.source : '';
    if (!foundSubTurnStart && (isUserTranscriptStep(step) || step.type === 'SYSTEM_MESSAGE' || src === 'SYSTEM')) {
      subTurnStartIdx = i + 1;
      foundSubTurnStart = true;
    }
    if (isUserTranscriptStep(step)) {
      userEpochStartIdx = i + 1;
      break;
    }
  }

  const subTurnSteps = steps.slice(subTurnStartIdx);
  if (subTurnSteps.length === 0) {
    return false;
  }

  // Never mask an explicit user-blocking prompt in the immediate sub-turn
  for (const step of subTurnSteps) {
    if (step.type === 'PLANNER_RESPONSE' && Array.isArray(step.tool_calls)) {
      for (const tc of step.tool_calls as ToolCallItem[]) {
        if (tc.name === 'ask_question') {
          return false;
        }
        if (tc.name === 'write_file' || tc.name === 'edit_file') {
          const meta = decodeToolArgObject(tc.args?.ArtifactMetadata);
          if (meta?.RequestFeedback === true) {
            return false;
          }
        }
      }
    }
  }

  // 1. Track active background run_command tasks across intermediate SYSTEM_MESSAGE wakeups since last USER_INPUT
  const activeBgTaskIds = new Set<string>();
  let hasAnonymousBgTask = false;
  let lastRunCmdIsDaemonOnly = false;

  for (let i = userEpochStartIdx; i < steps.length; i++) {
    const step = steps[i];
    const src = typeof step.source === 'string' ? step.source : '';

    if (step.type === 'PLANNER_RESPONSE' && Array.isArray(step.tool_calls)) {
      const toolCalls = step.tool_calls as ToolCallItem[];
      let sawNonDaemon = false;
      let sawDaemon = false;
      for (const tc of toolCalls) {
        if (tc.name === 'run_command') {
          if (decodeToolArgBool(tc.args?.IsDaemon)) {
            sawDaemon = true;
          } else {
            sawNonDaemon = true;
          }
        } else if (tc.name === 'manage_task' && decodeToolArgString(tc.args?.Action) === 'kill') {
          const killedId = decodeToolArgString(tc.args?.TaskId);
          if (killedId) {
            activeBgTaskIds.delete(killedId);
          } else {
            activeBgTaskIds.clear();
          }
          hasAnonymousBgTask = false;
        }
      }
      if (sawNonDaemon || sawDaemon) {
        lastRunCmdIsDaemonOnly = sawDaemon && !sawNonDaemon;
      }
    } else if (step.type === 'GENERIC') {
      const content = typeof step.content === 'string' ? step.content : '';
      const isBgNotice =
        /Tool is running as a background task/i.test(content) ||
        /running in the background as tasks/i.test(content);
      if (!lastRunCmdIsDaemonOnly && (step.status === 'RUNNING' || isBgNotice)) {
        const taskId = extractBackgroundTaskId(content);
        if (taskId) {
          activeBgTaskIds.add(taskId);
        } else {
          hasAnonymousBgTask = true;
        }
      }
    } else if (step.type === 'SYSTEM_MESSAGE' || src === 'SYSTEM') {
      const content = typeof step.content === 'string' ? step.content : '';
      const isStillRunning = /\bstill running\b/i.test(content);
      const isFinished =
        !isStillRunning &&
        (/\bfinished with (?:result|exit code)\b/i.test(content) ||
          /\btask\b[^\n]*\b(?:finished|completed|terminated|failed)\b/i.test(content));
      if (isFinished) {
        const senderMatch = content.match(/sender=([^\s]+)/);
        const taskIdMatch = extractBackgroundTaskId(content);
        let removedAny = false;
        for (const candidate of [senderMatch?.[1], taskIdMatch]) {
          if (candidate && activeBgTaskIds.has(candidate)) {
            activeBgTaskIds.delete(candidate);
            removedAny = true;
          }
        }
        if (!removedAny && activeBgTaskIds.size === 1 && !senderMatch) {
          activeBgTaskIds.clear();
        }
        hasAnonymousBgTask = false;
      }
    }
  }

  if (activeBgTaskIds.size > 0 || hasAnonymousBgTask) {
    return true;
  }

  // 2. Check immediate sub-turn async agent/workflow/swarm/timer dispatches
  let hasPendingAsyncTool = false;
  let killedAsyncWork = false;
  for (const step of subTurnSteps) {
    if (step.type === 'PLANNER_RESPONSE' && Array.isArray(step.tool_calls)) {
      for (const tc of step.tool_calls as ToolCallItem[]) {
        const manageAction = decodeToolArgString(tc.args?.Action);
        const swarmAction = decodeToolArgString(tc.args?.action);
        if (
          tc.name === 'invoke_subagent' ||
          tc.name === 'send_message' ||
          tc.name === 'run_workflow' ||
          (tc.name === 'swarm' && swarmAction === 'add') ||
          (tc.name === 'schedule' && !decodeToolArgBool(tc.args?.IsDaemon))
        ) {
          hasPendingAsyncTool = true;
          killedAsyncWork = false;
        } else if (
          (tc.name === 'manage_subagents' &&
            (manageAction === 'kill' || manageAction === 'kill_all')) ||
          (tc.name === 'swarm' && swarmAction === 'kill') ||
          (tc.name === 'manage_task' && manageAction === 'kill')
        ) {
          killedAsyncWork = true;
        }
      }
    }
  }

  return hasPendingAsyncTool && !killedAsyncWork;
}

export function isSystemServiceRestartTurn(steps: Array<Record<string, unknown>>): boolean {
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    const src = typeof step.source === 'string' ? step.source : '';
    if (src === 'MODEL' || step.type === 'CHECKPOINT' || step.type === 'EPHEMERAL_MESSAGE') {
      continue;
    }
    if (isUserTranscriptStep(step)) {
      return false;
    }
    if (step.type === 'SYSTEM_MESSAGE' || src === 'SYSTEM') {
      const content = typeof step.content === 'string' ? step.content : '';
      if (content.includes('All your background tasks have been stopped')) {
        return true;
      }
    }
  }
  return false;
}

function isMidTurnTranscriptStep(lastStep: Record<string, unknown>): boolean {
  if (lastStep.status === 'RUNNING') {
    return true;
  }
  if (lastStep.type === 'GENERIC') {
    // A tool output step just completed; model has not yet produced its final response
    return true;
  }
  if (isUserTranscriptStep(lastStep) || lastStep.type === 'SYSTEM_MESSAGE') {
    return true;
  }
  if (lastStep.type === 'PLANNER_RESPONSE') {
    const toolCalls = Array.isArray(lastStep.tool_calls) ? lastStep.tool_calls : [];
    if (toolCalls.length > 0) {
      return true;
    }
  }
  return false;
}

function parseStepCountMarker(marker?: string): number {
  if (!marker) return 0;
  const match = marker.match(/^(?:step|wait):(\d+)/);
  return match ? Number(match[1]) || 0 : 0;
}

function mergeAntigravityDuplicate(existing: AgentSession, candidate: AgentSession): AgentSession {
  // Never allow a Desktop FTS mirror's fake IDLE/READY_REVIEW to override an active WAITING_ACTION or RUNNING row
  const existingIsActive =
    existing.phase === 'WAITING_ACTION' || existing.phase === 'RUNNING';
  const candidateIsActive =
    candidate.phase === 'WAITING_ACTION' || candidate.phase === 'RUNNING';

  let winningPhaseSource: AgentSession;
  if (existingIsActive && !candidateIsActive) {
    winningPhaseSource = existing;
  } else if (candidateIsActive && !existingIsActive) {
    winningPhaseSource = candidate;
  } else if (PHASE_PRIORITY[candidate.phase] < PHASE_PRIORITY[existing.phase]) {
    winningPhaseSource = candidate;
  } else if (PHASE_PRIORITY[existing.phase] < PHASE_PRIORITY[candidate.phase]) {
    winningPhaseSource = existing;
  } else {
    winningPhaseSource = candidate.updatedAtMs >= existing.updatedAtMs ? candidate : existing;
  }

  const existingTitleGeneric = GENERIC_FALLBACK_TITLES.has(existing.title.trim().toLowerCase());
  const candidateTitleGeneric = GENERIC_FALLBACK_TITLES.has(candidate.title.trim().toLowerCase());
  const bestTitle =
    !existingTitleGeneric && candidateTitleGeneric
      ? existing.title
      : !candidateTitleGeneric && existingTitleGeneric
        ? candidate.title
        : candidate.updatedAtMs >= existing.updatedAtMs
          ? candidate.title
          : existing.title;

  const maxStep = Math.max(
    parseStepCountMarker(existing.turnMarker),
    parseStepCountMarker(candidate.turnMarker),
  );

  const contextTokens =
    candidate.updatedAtMs >= existing.updatedAtMs
      ? candidate.contextTokens ?? existing.contextTokens
      : existing.contextTokens ?? candidate.contextTokens;

  return {
    ...winningPhaseSource,
    title: bestTitle,
    projectId: winningPhaseSource.projectId || existing.projectId || candidate.projectId || '',
    previewText:
      candidate.updatedAtMs >= existing.updatedAtMs && candidate.previewText
        ? candidate.previewText
        : existing.previewText || candidate.previewText,
    subagentCount: Math.max(existing.subagentCount, candidate.subagentCount),
    contextTokens,
    updatedAtMs: Math.max(existing.updatedAtMs, candidate.updatedAtMs),
    turnMarker:
      winningPhaseSource.phase === 'WAITING_ACTION'
        ? `wait:${maxStep}:${winningPhaseSource.waitReason ?? 'action'}`
        : `step:${maxStep}`,
  };
}

function extractAgyContextTokens(tailSteps: Array<Record<string, unknown>>): number | undefined {
  for (let i = tailSteps.length - 1; i >= 0; i--) {
    const step = tailSteps[i];
    if (step.type !== 'PLANNER_RESPONSE') continue;
    const hasInput = typeof step.input_tokens === 'number';
    const hasCache = typeof step.cache_read_tokens === 'number';
    if (!hasInput && !hasCache) continue;
    const sum = (Number(step.input_tokens) || 0) + (Number(step.cache_read_tokens) || 0);
    if (sum > 0) {
      return Math.round(sum);
    }
  }
  return undefined;
}

export class AntigravityAdapter {
  private readonly geminiRoot: string;
  private readonly lastKnownByDir = new Map<string, AgentSession[]>();
  private readonly lastDbStampByDir = new Map<string, string>();
  private readonly schemaFpByDir = new Map<string, string>();
  private readonly transcriptCache = new Map<string, CachedTranscriptSteps>();
  private readonly knownSubagentIds = new Set<string>();
  private readonly knownTopLevelIds = new Set<string>();
  private readonly health: AdapterHealth = {
    provider: 'antigravity',
    status: 'ok',
    parseErrors: 0,
    consecutiveFailures: 0,
  };

  constructor(geminiRoot = path.join(os.homedir(), '.gemini')) {
    this.geminiRoot = geminiRoot;
  }

  public getHealth(): AdapterHealth {
    return { ...this.health };
  }

  public isKnownSubagent(rawId: string): boolean {
    if (!rawId) {
      return false;
    }
    if (this.knownSubagentIds.has(rawId)) {
      return true;
    }
    if (this.knownTopLevelIds.has(rawId)) {
      return false;
    }

    for (const { dirName } of SURFACES) {
      const dbPath = path.join(this.geminiRoot, dirName, 'conversation_summaries.db');
      if (!fs.existsSync(dbPath)) {
        continue;
      }
      const rows = querySqliteReadOnly<{
        agent_name: string;
        parent_conversation_id: string;
        nesting_depth: number;
      }>(
        dbPath,
        `SELECT agent_name, parent_conversation_id, nesting_depth
         FROM conversation_summaries
         WHERE conversation_id = ?
         LIMIT 1`,
        [rawId],
      );
      if (rows && rows.length > 0) {
        if (isChildOrWorkerRow(rows[0])) {
          this.knownSubagentIds.add(rawId);
          return true;
        }
        this.knownTopLevelIds.add(rawId);
        return false;
      }
    }

    return false;
  }

  public hasActiveChildSubagents(rawId: string): boolean {
    if (!rawId) {
      return false;
    }
    for (const { dirName } of SURFACES) {
      const dbPath = path.join(this.geminiRoot, dirName, 'conversation_summaries.db');
      if (!fs.existsSync(dbPath)) {
        continue;
      }
      const rows = querySqliteReadOnly<{ active: number }>(
        dbPath,
        `SELECT 1 AS active
         FROM conversation_summaries
         WHERE parent_conversation_id = ?
           AND killed = 0
           AND (status = 'CASCADE_RUN_STATUS_RUNNING' OR not_fully_idle = 1)
         LIMIT 1`,
        [rawId],
      );
      if (rows && rows.length > 0) {
        return true;
      }
    }
    return false;
  }

  private getTranscriptTail(appDir: string, conversationId: string): Array<Record<string, unknown>> {
    const transcriptPath = path.join(
      appDir,
      'brain',
      conversationId,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    );
    if (!fs.existsSync(transcriptPath)) {
      return [];
    }
    try {
      const stat = fs.statSync(transcriptPath);
      const cached = this.transcriptCache.get(transcriptPath);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        return cached.steps;
      }
      const steps = readJsonlTail(transcriptPath, 49152);
      this.transcriptCache.set(transcriptPath, {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        steps,
      });
      return steps;
    } catch {
      return [];
    }
  }

  private detectRunningBlock(
    tailSteps: Array<Record<string, unknown>>,
    nowMs: number,
  ): { block?: BlockingSignal; activeTool?: string } {
    if (tailSteps.length === 0) {
      return {};
    }

    const trailingGenerics: Array<Record<string, unknown>> = [];
    let idx = tailSteps.length - 1;
    while (idx >= 0 && tailSteps[idx].type === 'GENERIC') {
      trailingGenerics.push(tailSteps[idx]);
      idx -= 1;
    }
    if (idx < 0) {
      return {};
    }

    const plannerStep = tailSteps[idx];
    const toolCalls = Array.isArray(plannerStep.tool_calls)
      ? (plannerStep.tool_calls as ToolCallItem[])
      : [];
    if (
      plannerStep.type !== 'PLANNER_RESPONSE' ||
      toolCalls.length === 0 ||
      trailingGenerics.length >= toolCalls.length
    ) {
      return {};
    }

    const stepTimeMs =
      typeof plannerStep.created_at === 'string'
        ? parseTimestampMs(plannerStep.created_at, nowMs)
        : nowMs;

    const askCall = toolCalls.find((tc) => tc.name === 'ask_question');
    if (askCall) {
      const hasAnswer = trailingGenerics.some(
        (g) => typeof g.content === 'string' && /\bA1:/m.test(g.content),
      );
      if (!hasAnswer) {
        const questions = decodeToolArgArray(askCall.args?.questions) as Array<{
          question?: string;
        }>;
        return {
          block: {
            waitReason: 'question',
            pendingActionText: questions[0]?.question || '等待你选择回答',
          },
        };
      }
    }

    const bypassCall = toolCalls.find(
      (tc) => tc.name === 'run_command' && decodeToolArgBool(tc.args?.BypassSandbox),
    );
    if (bypassCall) {
      if (nowMs - stepTimeMs >= 2500) {
        const cmdLine =
          decodeToolArgString(bypassCall.args?.CommandLine) ||
          decodeToolArgString(bypassCall.args?.toolSummary) ||
          '请求沙箱外执行命令';
        return {
          block: {
            waitReason: 'permission',
            pendingActionText: `请求执行: ${cmdLine}`,
          },
        };
      }
      return { activeTool: 'run_command' };
    }

    const uploadCall = toolCalls.find((tc) => {
      if (tc.name !== 'webview_browser') {
        return false;
      }
      const files = decodeToolArgArray(tc.args?.upload_files);
      return files.some((item) => typeof item === 'string' && item.trim().length > 0);
    });
    if (uploadCall) {
      if (nowMs - stepTimeMs >= 2500) {
        const uploadFiles = decodeToolArgArray(uploadCall.args?.upload_files)
          .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          .map((item) => item.trim());
        return {
          block: {
            waitReason: 'permission',
            pendingActionText: `浏览器请求上传文件授权: ${uploadFiles.join(', ')}`,
          },
        };
      }
      return { activeTool: 'webview_browser' };
    }

    return { activeTool: toolCalls[0]?.name };
  }

  public poll(nowMs = Date.now()): AgentSession[] {
    const dedupedByConvId = new Map<string, AgentSession>();
    let anyDbExists = false;
    let hadAnySuccess = false;
    let hadDbError = false;
    let hadSchemaDrift = false;
    let driftReason: string | undefined;

    for (const { dirName, surface: defaultSurface } of SURFACES) {
      const appDir = path.join(this.geminiRoot, dirName);
      const dbPath = path.join(appDir, 'conversation_summaries.db');
      const dbStamp = getSqliteFileStamp(dbPath);
      if (dbStamp === null) {
        this.lastDbStampByDir.delete(dirName);
        this.schemaFpByDir.delete(dirName);
        continue;
      }
      anyDbExists = true;

      const cachedDirSessions = this.lastKnownByDir.get(dirName);
      const hasActiveCached = Boolean(
        cachedDirSessions?.some(
          (item) => item.phase === 'RUNNING' || item.phase === 'WAITING_ACTION',
        ),
      );
      if (
        cachedDirSessions &&
        !hasActiveCached &&
        this.lastDbStampByDir.get(dirName) === dbStamp
      ) {
        hadAnySuccess = true;
        for (const item of cachedDirSessions) {
          const prev = dedupedByConvId.get(item.rawId);
          dedupedByConvId.set(
            item.rawId,
            prev ? mergeAntigravityDuplicate(prev, item) : item,
          );
        }
        continue;
      }

      const queryRes = querySqliteReadOnlyDetailed<SummaryRow>(
        dbPath,
        `SELECT
           conversation_id,
           title,
           preview,
           step_count,
           last_modified_time,
           workspace_uris,
           status,
           source,
           project_id,
           agent_name,
           not_fully_idle,
           parent_conversation_id,
           nesting_depth,
           last_user_input_time
         FROM conversation_summaries
         WHERE killed = 0
         ORDER BY last_modified_time DESC
         LIMIT 60`,
      );

      if (queryRes.rows === null) {
        if (queryRes.errorCode === 'SCHEMA_DRIFT') {
          hadSchemaDrift = true;
          this.health.parseErrors += 1;
          const shortErr = (queryRes.errorMessage || 'schema mismatch').slice(0, 80);
          driftReason = `Antigravity 数据库结构变更，可能漏通知 (${shortErr})`;
        } else {
          hadDbError = true;
        }
        const cached = this.lastKnownByDir.get(dirName);
        if (cached) {
          for (const item of cached) {
            const prev = dedupedByConvId.get(item.rawId);
            dedupedByConvId.set(
              item.rawId,
              prev ? mergeAntigravityDuplicate(prev, item) : item,
            );
          }
        }
        continue;
      }

      const rows = queryRes.rows;
      hadAnySuccess = true;
      if (this.lastDbStampByDir.get(dirName) !== dbStamp || !this.schemaFpByDir.has(dirName)) {
        const fp = inspectSqliteTableFingerprint(dbPath, 'conversation_summaries');
        if (fp) {
          this.schemaFpByDir.set(dirName, fp);
        }
      }
      if (!hadSchemaDrift) {
        for (const row of rows) {
          const st = typeof row.status === 'string' ? row.status.trim() : '';
          if (st && !KNOWN_AGY_STATUS_RE.test(st)) {
            hadSchemaDrift = true;
            this.health.parseErrors += 1;
            driftReason = `Antigravity 新增未适配状态: ${st}`;
            break;
          }
        }
      }

      const subagentCounts = new Map<string, number>();
      const activeChildParents = new Set<string>();
      const childBlockingByParent = new Map<string, BlockingSignal>();

      for (const row of rows) {
        if (isChildOrWorkerRow(row)) {
          this.knownSubagentIds.add(row.conversation_id);
          if (row.parent_conversation_id) {
            subagentCounts.set(
              row.parent_conversation_id,
              (subagentCounts.get(row.parent_conversation_id) ?? 0) + 1,
            );
            const childActive =
              row.status === 'CASCADE_RUN_STATUS_RUNNING' || Boolean(row.not_fully_idle);
            if (childActive) {
              activeChildParents.add(row.parent_conversation_id);
              if (!childBlockingByParent.has(row.parent_conversation_id)) {
                const childSteps = this.getTranscriptTail(appDir, row.conversation_id);
                const { block } = this.detectRunningBlock(childSteps, nowMs);
                if (block) {
                  childBlockingByParent.set(row.parent_conversation_id, block);
                }
              }
            }
          }
        }
      }

      const surfaceSessions: AgentSession[] = [];
      for (const row of rows) {
        if (isChildOrWorkerRow(row)) {
          continue;
        }
        this.knownTopLevelIds.add(row.conversation_id);
        if (surfaceSessions.length >= 25) {
          break;
        }

        const surface = resolveEffectiveSurface(defaultSurface, row.source);
        const cwd = parseWorkspaceCwd(row.workspace_uris);
        if (surface === 'terminal' && isSystemTempCwd(cwd)) {
          continue;
        }
        const projectName = cwd ? path.basename(cwd) : 'Antigravity';
        const updatedAtMs = parseTimestampMs(row.last_modified_time, nowMs);
        const startedAtMs = parseTimestampMs(row.last_user_input_time, updatedAtMs);
        let isRunning =
          row.status === 'CASCADE_RUN_STATUS_RUNNING' ||
          Boolean(row.not_fully_idle) ||
          activeChildParents.has(row.conversation_id);

        const tailSteps =
          isRunning || nowMs - updatedAtMs <= STALE_FEEDBACK_CUTOFF_MS
            ? this.getTranscriptTail(appDir, row.conversation_id)
            : [];

        const isServiceRestartMaintenance = isSystemServiceRestartTurn(tailSteps);

        // If transcript shows the turn is mid-flight or yielding for an active background task/subagent, keep RUNNING!
        if (
          !isRunning &&
          !isServiceRestartMaintenance &&
          tailSteps.length > 0 &&
          nowMs - updatedAtMs <= MID_TURN_TRANSCRIPT_WINDOW_MS
        ) {
          const lastStep = tailSteps[tailSteps.length - 1];
          if (isMidTurnTranscriptStep(lastStep) || isAwaitingBackgroundWorkTurn(tailSteps)) {
            isRunning = true;
          }
        }

        const maxTranscriptStep =
          tailSteps.length > 0
            ? Number(tailSteps[tailSteps.length - 1].step_index ?? row.step_count) ||
              row.step_count
            : row.step_count;

        const hasMeaningfulTurn =
          row.step_count > 0 || Boolean(row.preview?.trim()) || tailSteps.length > 0;

        let phase: SessionPhase = isServiceRestartMaintenance
          ? 'IDLE'
          : isRunning
            ? 'RUNNING'
            : hasMeaningfulTurn
              ? 'READY_REVIEW'
              : 'IDLE';
        let waitReason: WaitReasonKind | undefined;
        let pendingActionText: string | undefined;
        let activeTool: string | undefined;
        let previewText = row.preview || '';

        if (tailSteps.length > 0) {
          const lastStep = tailSteps[tailSteps.length - 1];
          const lastContent = typeof lastStep.content === 'string' ? lastStep.content : '';
          if (lastContent) {
            previewText = lastContent;
          }
        }

        if (isRunning && !isServiceRestartMaintenance) {
          const { block, activeTool: detectedTool } = this.detectRunningBlock(tailSteps, nowMs);
          const childBlock = childBlockingByParent.get(row.conversation_id);
          const effectiveBlock = block ?? childBlock;
          if (effectiveBlock) {
            phase = 'WAITING_ACTION';
            waitReason = effectiveBlock.waitReason;
            pendingActionText = effectiveBlock.pendingActionText;
          } else {
            activeTool = detectedTool;
          }
        } else if (
          !isServiceRestartMaintenance &&
          tailSteps.length > 0 &&
          nowMs - updatedAtMs <= STALE_FEEDBACK_CUTOFF_MS
        ) {
          let requestedFeedback = false;
          let feedbackPath = '';
          for (let i = tailSteps.length - 1; i >= 0; i--) {
            const step = tailSteps[i];
            if (isUserTranscriptStep(step)) {
              break;
            }
            const toolCalls = Array.isArray(step.tool_calls)
              ? (step.tool_calls as ToolCallItem[])
              : [];
            for (const tc of toolCalls) {
              if (tc.name === 'write_file' || tc.name === 'edit_file') {
                const meta = decodeToolArgObject(tc.args?.ArtifactMetadata);
                if (meta?.RequestFeedback === true) {
                  requestedFeedback = true;
                  const decodedPath = decodeToolArgString(tc.args?.Path);
                  feedbackPath = decodedPath ? path.basename(decodedPath) : '计划文档';
                  break;
                }
              }
            }
            if (requestedFeedback) {
              break;
            }
          }

          if (requestedFeedback) {
            phase = 'WAITING_ACTION';
            waitReason = 'plan_review';
            pendingActionText = `待审阅确认: ${feedbackPath}`;
          }
        }

        const stepNum = Math.max(row.step_count, maxTranscriptStep);
        const turnMarker =
          phase === 'WAITING_ACTION'
            ? `wait:${stepNum}:${waitReason ?? 'action'}`
            : `step:${stepNum}`;

        const candidate: AgentSession = {
          id: `antigravity:${row.conversation_id}`,
          rawId: row.conversation_id,
          provider: 'antigravity',
          surface,
          projectName,
          projectId: row.project_id || '',
          cwd,
          title: redactSecrets(row.title || projectName, 120),
          phase,
          turnMarker,
          waitReason,
          pendingActionText: pendingActionText ? redactSecrets(pendingActionText, 180) : undefined,
          previewText: redactSecrets(previewText, 220),
          activeTool,
          subagentCount: subagentCounts.get(row.conversation_id) ?? 0,
          contextTokens: extractAgyContextTokens(tailSteps),
          startedAtMs,
          turnStartedAtMs: Date.parse(row.last_user_input_time) || undefined,
          updatedAtMs,
        };

        surfaceSessions.push(candidate);
        const existing = dedupedByConvId.get(candidate.rawId);
        dedupedByConvId.set(
          candidate.rawId,
          existing ? mergeAntigravityDuplicate(existing, candidate) : candidate,
        );
      }

      this.lastKnownByDir.set(dirName, surfaceSessions);
      this.lastDbStampByDir.set(dirName, dbStamp);
    }

    const combinedFp = Array.from(this.schemaFpByDir.values())[0];
    if (combinedFp) {
      this.health.schemaFingerprint = combinedFp;
    }
    if (hadSchemaDrift) {
      this.health.status = 'degraded';
      this.health.consecutiveFailures += 1;
      this.health.degradedReason = driftReason;
    } else if (hadDbError && !hadAnySuccess) {
      this.health.consecutiveFailures += 1;
      if (this.health.consecutiveFailures >= 3) {
        this.health.status = 'degraded';
        this.health.degradedReason = 'Antigravity 会话库连续读取失败';
      }
    } else {
      this.health.status = 'ok';
      this.health.consecutiveFailures = 0;
      this.health.degradedReason = undefined;
      if (hadAnySuccess || !anyDbExists) {
        this.health.lastOkAtMs = nowMs;
      }
    }

    return Array.from(dedupedByConvId.values());
  }
}
