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
import { normalizeQuotaForNow, parseCodexRateLimits } from '../quota/quotaTracker';
import { redactSecrets } from '../security/redact';
import { isHeadlessCodexOrigin } from './headlessFilter';
import { readJsonlTail } from './jsonlTailReader';
import {
  getSqliteFileStamp,
  inspectSqliteTableFingerprint,
  querySqliteReadOnlyDetailed,
} from './sqliteReader';

interface CodexThreadRow {
  id: string;
  rollout_path: string;
  cwd: string;
  title: string;
  preview: string;
  name: string | null;
  first_user_message: string;
  thread_source: string;
  originator: string;
  approval_mode: string;
  created_at_ms: number;
  updated_at_ms: number;
}

interface RolloutInspectResult {
  mtimeMs: number;
  size: number;
  phase: SessionPhase;
  turnMarker?: string;
  waitReason?: WaitReasonKind;
  pendingActionText?: string;
  previewText: string;
  activeTool?: string;
  contextTokens?: number;
  turnStartedAtMs?: number;
  quota?: ProviderQuota;
}

export class CodexAdapter {
  private readonly codexRoot: string;
  private lastKnown: AgentSession[] = [];
  private lastDbStamp: string | null = null;
  private lastRolloutPaths: string[] = [];
  private lastRolloutStamps: string[] = [];
  private latestQuota: ProviderQuota | null = null;
  private readonly rolloutCache = new Map<string, RolloutInspectResult>();
  private lastNewerDbCheckAtMs = 0;
  private cachedNewerDb: string | null = null;
  private readonly health: AdapterHealth = {
    provider: 'codex',
    status: 'ok',
    parseErrors: 0,
    consecutiveFailures: 0,
  };

  constructor(codexRoot = path.join(os.homedir(), '.codex')) {
    this.codexRoot = codexRoot;
  }

  public getHealth(): AdapterHealth {
    return { ...this.health };
  }

  private detectNewerCodexStateDb(currentDbPath: string, nowMs: number, force = false): string | null {
    if (!force && nowMs - this.lastNewerDbCheckAtMs < 30_000) {
      return this.cachedNewerDb;
    }
    this.lastNewerDbCheckAtMs = nowMs;
    try {
      if (!fs.existsSync(this.codexRoot)) {
        this.cachedNewerDb = null;
        return null;
      }
      const baseExists = fs.existsSync(currentDbPath);
      const baseMtimeMs = baseExists ? fs.statSync(currentDbPath).mtimeMs : -1;
      const entries = fs.readdirSync(this.codexRoot);
      let newestName: string | null = null;
      let newestVer = 5;
      for (const name of entries) {
        const m = name.match(/^state_(\d+)\.sqlite$/i);
        if (!m) continue;
        const ver = Number(m[1]);
        if (!Number.isFinite(ver) || ver <= 5) continue;
        const candidatePath = path.join(this.codexRoot, name);
        const candMtime = fs.statSync(candidatePath).mtimeMs;
        if (!baseExists || candMtime >= baseMtimeMs) {
          if (ver >= newestVer) {
            newestVer = ver;
            newestName = name;
          }
        }
      }
      this.cachedNewerDb = newestName;
      return newestName;
    } catch {
      return null;
    }
  }

  private inspectRollout(rolloutPath: string, fallbackPreview: string): RolloutInspectResult {
    if (!rolloutPath || !fs.existsSync(rolloutPath)) {
      return {
        mtimeMs: 0,
        size: 0,
        phase: 'IDLE',
        previewText: fallbackPreview,
      };
    }

    try {
      const stat = fs.statSync(rolloutPath);
      const cached = this.rolloutCache.get(rolloutPath);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        return cached;
      }

      const events = readJsonlTail(rolloutPath, 65536);
      let phase: SessionPhase = cached?.phase === 'RUNNING' ? 'RUNNING' : 'IDLE';
      let turnMarker: string | undefined;
      let completeCount = 0;
      let waitReason: WaitReasonKind | undefined;
      let pendingActionText: string | undefined;
      let previewText = fallbackPreview;
      let activeTool: string | undefined;
      let contextTokens: number | undefined = cached?.contextTokens;
      let turnStartedAtMs: number | undefined = cached?.turnStartedAtMs;
      let quota: ProviderQuota | undefined = cached?.quota;

      for (const ev of events) {
        const topType = typeof ev.type === 'string' ? ev.type : '';
        const payload =
          ev.payload && typeof ev.payload === 'object'
            ? (ev.payload as Record<string, unknown>)
            : {};
        const subType = typeof payload.type === 'string' ? payload.type : '';

        if (topType === 'event_msg' && subType === 'task_started') {
          phase = 'RUNNING';
          turnStartedAtMs =
            typeof ev.timestamp === 'string' ? Date.parse(ev.timestamp) || undefined : undefined;
          waitReason = undefined;
          pendingActionText = undefined;
          activeTool = undefined;
        } else if (
          topType === 'event_msg' &&
          (subType === 'turn_aborted' || subType === 'task_aborted')
        ) {
          phase = 'IDLE';
          waitReason = undefined;
          pendingActionText = undefined;
          activeTool = undefined;
        } else if (topType === 'event_msg' && subType === 'task_complete') {
          phase = 'READY_REVIEW';
          completeCount++;
          turnMarker =
            typeof payload.turn_id === 'string' && payload.turn_id
              ? `turn:${payload.turn_id}`
              : `done:${completeCount}:${stat.size}`;
          waitReason = undefined;
          pendingActionText = undefined;
          activeTool = undefined;
          if (typeof payload.last_agent_message === 'string' && payload.last_agent_message) {
            previewText = payload.last_agent_message;
          }
        } else if (
          topType === 'response_item' &&
          (subType === 'function_call' || subType === 'custom_tool_call')
        ) {
          const toolName = typeof payload.name === 'string' ? payload.name : 'tool';
          activeTool = toolName;
          if (toolName === 'request_user_input') {
            phase = 'WAITING_ACTION';
            waitReason = 'question';
            pendingActionText = '等待你在 Codex 中输入或选择';
          } else {
            phase = 'RUNNING';
          }
        } else if (
          topType === 'response_item' &&
          (subType === 'function_call_output' ||
            subType === 'custom_tool_call_output' ||
            subType === 'reasoning')
        ) {
          activeTool = undefined;
          phase = 'RUNNING';
          waitReason = undefined;
          pendingActionText = undefined;
        } else if (topType === 'event_msg' && subType === 'token_count') {
          const info =
            payload.info && typeof payload.info === 'object'
              ? (payload.info as Record<string, unknown>)
              : payload;
          const lastUsage =
            info.last_token_usage && typeof info.last_token_usage === 'object'
              ? (info.last_token_usage as Record<string, unknown>)
              : undefined;
          if (lastUsage && typeof lastUsage.input_tokens === 'number' && lastUsage.input_tokens > 0) {
            contextTokens = Math.round(lastUsage.input_tokens);
          }
          const rl =
            payload.rate_limits && typeof payload.rate_limits === 'object'
              ? (payload.rate_limits as Record<string, unknown>)
              : undefined;
          if (rl && (rl.primary || rl.secondary)) {
            const parsedQuota = parseCodexRateLimits(rl, Math.floor(stat.mtimeMs) || Date.now());
            if (parsedQuota) {
              quota = parsedQuota;
            }
          }
        } else if (topType === 'response_item' && subType === 'agent_message') {
          if (typeof payload.message === 'string' && payload.message) {
            previewText = payload.message;
          }
        }
      }

      const result: RolloutInspectResult = {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        phase,
        turnMarker,
        waitReason,
        pendingActionText,
        previewText,
        activeTool: phase === 'RUNNING' ? activeTool : undefined,
        contextTokens,
        turnStartedAtMs,
        quota,
      };
      this.rolloutCache.set(rolloutPath, result);
      return result;
    } catch {
      return {
        mtimeMs: 0,
        size: 0,
        phase: 'IDLE',
        previewText: fallbackPreview,
      };
    }
  }

  public poll(nowMs = Date.now()): AgentSession[] {
    const dbPath = path.join(this.codexRoot, 'state_5.sqlite');
    const dbStamp = getSqliteFileStamp(dbPath);
    if (dbStamp === null) {
      this.lastDbStamp = null;
      const newerDb = this.detectNewerCodexStateDb(dbPath, nowMs, true);
      if (newerDb) {
        this.health.status = 'degraded';
        this.health.parseErrors += 1;
        this.health.consecutiveFailures += 1;
        this.health.degradedReason = `检测到 Codex 新版数据库 ${newerDb}（当前适配 state_5.sqlite）`;
      } else {
        this.health.status = 'ok';
        this.health.consecutiveFailures = 0;
        this.health.degradedReason = undefined;
        this.health.lastOkAtMs = nowMs;
      }
      return [];
    }

    const newerDb = this.detectNewerCodexStateDb(dbPath, nowMs, false);
    const hasActiveCached = this.lastKnown.some(
      (s) => s.phase === 'RUNNING' || s.phase === 'WAITING_ACTION',
    );
    if (!hasActiveCached && this.lastDbStamp === dbStamp && this.lastKnown.length > 0) {
      let rolloutsUnchanged = true;
      for (let i = 0; i < this.lastRolloutPaths.length; i++) {
        const p = this.lastRolloutPaths[i];
        let stamp = '0:0';
        try {
          const st = fs.statSync(p);
          stamp = `${st.mtimeMs}:${st.size}`;
        } catch {
          stamp = '0:0';
        }
        if (stamp !== this.lastRolloutStamps[i]) {
          rolloutsUnchanged = false;
          break;
        }
      }
      if (rolloutsUnchanged) {
        if (newerDb) {
          this.health.status = 'degraded';
          this.health.degradedReason = `检测到 Codex 新版数据库 ${newerDb}（当前适配 state_5.sqlite）`;
        } else {
          this.health.status = 'ok';
          this.health.consecutiveFailures = 0;
          this.health.degradedReason = undefined;
          this.health.lastOkAtMs = nowMs;
        }
        return this.lastKnown;
      }
    }

    const queryRes = querySqliteReadOnlyDetailed<CodexThreadRow>(
      dbPath,
      `SELECT
         id,
         rollout_path,
         cwd,
         title,
         preview,
         name,
         first_user_message,
         thread_source,
         originator,
         approval_mode,
         created_at_ms,
         updated_at_ms
       FROM threads
       WHERE archived = 0
         AND thread_source NOT IN ('guardian_review', 'subagent', 'exec')
       ORDER BY updated_at_ms DESC
       LIMIT 25`,
    );

    if (queryRes.rows === null) {
      this.health.consecutiveFailures += 1;
      if (queryRes.errorCode === 'SCHEMA_DRIFT') {
        this.health.parseErrors += 1;
        this.health.status = 'degraded';
        this.health.degradedReason = 'Codex state_5.sqlite 表/字段结构已变更，可能漏通知';
      } else if (this.health.consecutiveFailures >= 3) {
        this.health.status = 'degraded';
        this.health.degradedReason = 'Codex 会话库连续读取失败';
      }
      return this.lastKnown;
    }

    const rows = queryRes.rows;
    if (this.lastDbStamp !== dbStamp || !this.health.schemaFingerprint) {
      const fp = inspectSqliteTableFingerprint(dbPath, 'threads');
      if (fp) {
        this.health.schemaFingerprint = fp;
      }
    }

    const sessions: AgentSession[] = [];
    let freshestQuota: ProviderQuota | null = null;
    for (const row of rows) {
      const cwd = row.cwd || '';
      const projectName = cwd ? path.basename(cwd) : 'Codex';
      const surface: SurfaceKind = (row.originator || '').toLowerCase().includes('desktop')
        ? 'desktop'
        : 'terminal';
      if (isHeadlessCodexOrigin(row.thread_source, row.originator, surface, cwd)) {
        continue;
      }

      const rollout = this.inspectRollout(row.rollout_path, row.preview || '');
      if (
        rollout.quota &&
        (!freshestQuota || (rollout.quota.updatedAtMs ?? 0) > (freshestQuota.updatedAtMs ?? 0))
      ) {
        freshestQuota = normalizeQuotaForNow(rollout.quota, nowMs);
      }
      const updatedAtMs = Math.max(
        Number(row.updated_at_ms) || 0,
        Math.floor(rollout.mtimeMs) || 0,
      ) || nowMs;
      const startedAtMs = Number(row.created_at_ms) || updatedAtMs;

      const rawTitle = row.name || row.title || row.first_user_message || projectName;

      sessions.push({
        id: `codex:${row.id}`,
        rawId: row.id,
        provider: 'codex',
        surface,
        projectName,
        cwd,
        title: redactSecrets(rawTitle, 120),
        phase: rollout.phase,
        turnMarker: rollout.turnMarker,
        waitReason: rollout.waitReason,
        pendingActionText: rollout.pendingActionText
          ? redactSecrets(rollout.pendingActionText, 180)
          : undefined,
        previewText: redactSecrets(rollout.previewText, 220),
        activeTool: rollout.activeTool,
        subagentCount: 0,
        contextTokens: rollout.contextTokens,
        startedAtMs,
        turnStartedAtMs: rollout.turnStartedAtMs,
        updatedAtMs,
      });
    }

    if (
      freshestQuota &&
      (freshestQuota.updatedAtMs ?? 0) >= (this.latestQuota?.updatedAtMs ?? 0)
    ) {
      this.latestQuota = freshestQuota;
    }
    this.lastKnown = sessions;
    this.lastDbStamp = dbStamp;
    const trackedRollouts = rows.slice(0, 3).map((r) => r.rollout_path).filter(Boolean);
    this.lastRolloutPaths = trackedRollouts;
    this.lastRolloutStamps = trackedRollouts.map((p) => {
      try {
        const st = fs.statSync(p);
        return `${st.mtimeMs}:${st.size}`;
      } catch {
        return '0:0';
      }
    });
    if (newerDb) {
      this.health.status = 'degraded';
      this.health.degradedReason = `检测到 Codex 新版数据库 ${newerDb}（当前适配 state_5.sqlite）`;
    } else {
      this.health.status = 'ok';
      this.health.consecutiveFailures = 0;
      this.health.degradedReason = undefined;
      this.health.lastOkAtMs = nowMs;
    }
    return sessions;
  }

  public getLatestQuota(nowMs = Date.now()): ProviderQuota | null {
    return this.latestQuota ? normalizeQuotaForNow(this.latestQuota, nowMs) : null;
  }
}
