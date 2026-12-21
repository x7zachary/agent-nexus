import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_NEXUS_SETTINGS,
  DEFAULT_PROVIDER_QUOTAS,
  PHASE_PRIORITY,
  compareSessionsByPriority,
  type AdapterHealth,
  type AdapterHealthMap,
  type AgentSession,
  type AlertEvent,
  type DashboardSnapshot,
  type HookInstallStatus,
  type NexusSettings,
  type NormalizedHookEvent,
  type ProviderKind,
  type ProviderQuota,
  type ProviderQuotasMap,
  type SessionPhase,
} from '../../shared/types';
import { normalizeQuotaForNow } from '../quota/quotaTracker';
import { redactSecrets } from '../security/redact';

interface PersistedState {
  ackWatermarks: Record<string, number>;
  ackTurnMarkers?: Record<string, string>;
  quotas?: Partial<ProviderQuotasMap>;
  settings: NexusSettings;
}

interface HookOverrideRecord {
  phase: SessionPhase;
  waitReason?: AgentSession['waitReason'];
  pendingActionText?: string;
  previewText?: string;
  activeTool?: string;
  appliedAtMs: number;
  expiresAtMs: number;
}

export interface AckRollbackToken {
  sessionId: string;
  prevSession: AgentSession;
  prevWatermark: number | undefined;
  prevTurnMarker: string | undefined;
  prevObservedActive: boolean;
  prevOverride: HookOverrideRecord | undefined;
}

export interface StateStoreOptions {
  /** Hold candidate READY_REVIEW transitions in RUNNING for this duration to absorb inter-step / queued-message handoffs. */
  readyReviewSettleMs?: number;
}

interface PendingReadyReviewRecord {
  firstSeenAtMs: number;
  previewText?: string;
  fromHook: boolean;
}

export interface FieldCandidate<T> {
  value: T | undefined;
  sourcePriority: number;
  observedAtMs: number;
}

export function mergeField<T>(
  prev: FieldCandidate<T> | undefined,
  incoming: FieldCandidate<T>,
): FieldCandidate<T> | undefined {
  if (incoming.value === undefined) {
    return prev;
  }
  if (!prev || prev.value === undefined) {
    return incoming;
  }
  if (incoming.observedAtMs > prev.observedAtMs) {
    return incoming;
  }
  if (
    incoming.observedAtMs === prev.observedAtMs &&
    incoming.sourcePriority >= prev.sourcePriority
  ) {
    return incoming;
  }
  return prev;
}

const HOOK_GRACE_WINDOW_MS = 4500;
const POST_STOP_DB_FLUSH_GRACE_MS = 650;
const PENDING_CWD_HOOK_TTL_MS = 10_000;
const MAX_WATERMARK_AGE_MS = 30 * 24 * 3600 * 1000;
const MAX_RETAINED_WATERMARKS = 300;

export function sanitizeSettingsPatch(patch: unknown): Partial<NexusSettings> {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return {};
  }
  const src = patch as Record<string, unknown>;
  const out: Partial<NexusSettings> = {};
  if (typeof src.soundEnabled === 'boolean') out.soundEnabled = src.soundEnabled;
  if (src.soundProfile === 'desk' || src.soundProfile === 'away') {
    out.soundProfile = src.soundProfile;
  }
  if (typeof src.ttsEnabled === 'boolean') out.ttsEnabled = src.ttsEnabled;
  if (typeof src.dndEnabled === 'boolean') out.dndEnabled = src.dndEnabled;
  if (typeof src.hudVisible === 'boolean') out.hudVisible = src.hudVisible;
  if (typeof src.hudMinimized === 'boolean') out.hudMinimized = src.hudMinimized;
  if (typeof src.autoLaunch === 'boolean') out.autoLaunch = src.autoLaunch;
  if (src.hudPosition && typeof src.hudPosition === 'object' && !Array.isArray(src.hudPosition)) {
    const pos = src.hudPosition as Record<string, unknown>;
    if (
      typeof pos.x === 'number' &&
      Number.isFinite(pos.x) &&
      typeof pos.y === 'number' &&
      Number.isFinite(pos.y)
    ) {
      out.hudPosition = { x: Math.round(pos.x), y: Math.round(pos.y) };
    }
  }
  return out;
}

function normalizePathKey(p: string): string {
  return path.normalize(p).replace(/[\\/]+$/, '').toLowerCase();
}

export class StateStore {
  private readonly persistPath: string;
  private readonly readyReviewSettleMs: number;
  private readonly sessions = new Map<string, AgentSession>();
  private readonly ackWatermarks = new Map<string, number>();
  private readonly ackTurnMarkers = new Map<string, string>();
  private readonly alertedTokens = new Map<string, string>();
  private readonly observedActiveIds = new Set<string>();
  private readonly hookOverrides = new Map<string, HookOverrideRecord>();
  private readonly pendingReadyReviews = new Map<string, PendingReadyReviewRecord>();
  private readonly contextTokenMeta = new Map<string, FieldCandidate<number>>();
  private readonly pendingCwdHooks = new Map<
    string,
    { event: NormalizedHookEvent; expiresAtMs: number }
  >();
  private readonly adapterHealth = new Map<ProviderKind, AdapterHealth>();
  private readonly quotas = new Map<ProviderKind, ProviderQuota>();
  private settings: NexusSettings = { ...DEFAULT_NEXUS_SETTINGS };
  private bootedAtMs = 0;

  constructor(persistPath: string, options: StateStoreOptions = {}) {
    this.persistPath = persistPath;
    this.readyReviewSettleMs = Math.max(0, options.readyReviewSettleMs ?? 0);
    this.loadPersisted();
  }

  public hasPendingReadyReviews(): boolean {
    return this.pendingReadyReviews.size > 0;
  }

  private loadPersisted(): void {
    try {
      if (!fs.existsSync(this.persistPath)) {
        return;
      }
      const raw = JSON.parse(fs.readFileSync(this.persistPath, 'utf-8')) as Partial<PersistedState>;
      if (raw.ackWatermarks && typeof raw.ackWatermarks === 'object') {
        for (const [k, v] of Object.entries(raw.ackWatermarks)) {
          if (typeof v === 'number') {
            this.ackWatermarks.set(k, v);
          }
        }
      }
      if (raw.ackTurnMarkers && typeof raw.ackTurnMarkers === 'object') {
        for (const [k, v] of Object.entries(raw.ackTurnMarkers)) {
          if (typeof v === 'string' && v) {
            this.ackTurnMarkers.set(k, v);
          }
        }
      }
      if (raw.settings && typeof raw.settings === 'object') {
        this.settings = { ...DEFAULT_NEXUS_SETTINGS, ...sanitizeSettingsPatch(raw.settings) };
      }
      if (raw.quotas && typeof raw.quotas === 'object') {
        for (const provider of ['antigravity', 'claude', 'codex'] as const) {
          const q = raw.quotas[provider];
          if (q && typeof q === 'object' && q.provider === provider) {
            this.quotas.set(provider, q);
          }
        }
      }
    } catch {
      // Corrupt state cache is safely ignored and recreated on next save.
    }
  }

  private pruneWatermarks(nowMs = Date.now()): void {
    const cutoffMs = nowMs - MAX_WATERMARK_AGE_MS;
    const inactive: Array<[string, number]> = [];
    for (const [id, ts] of this.ackWatermarks.entries()) {
      if (this.sessions.has(id)) {
        continue;
      }
      if (ts < cutoffMs) {
        this.ackWatermarks.delete(id);
        this.ackTurnMarkers.delete(id);
        continue;
      }
      inactive.push([id, ts]);
    }
    if (this.ackWatermarks.size > MAX_RETAINED_WATERMARKS) {
      inactive.sort((a, b) => a[1] - b[1]);
      let excess = this.ackWatermarks.size - MAX_RETAINED_WATERMARKS;
      for (const [id] of inactive) {
        if (excess <= 0) break;
        this.ackWatermarks.delete(id);
        this.ackTurnMarkers.delete(id);
        excess--;
      }
    }
    for (const id of Array.from(this.ackTurnMarkers.keys())) {
      if (!this.ackWatermarks.has(id)) {
        this.ackTurnMarkers.delete(id);
      }
    }
  }

  private savePersisted(): void {
    const tmpPath = `${this.persistPath}.${process.pid}.tmp`;
    try {
      this.pruneWatermarks();
      fs.mkdirSync(path.dirname(this.persistPath), { recursive: true });
      const persistedQuotas: Partial<ProviderQuotasMap> = {};
      for (const [k, v] of this.quotas.entries()) {
        if (v.status === 'ok' || v.status === 'stale') {
          persistedQuotas[k] = v;
        }
      }
      const data: PersistedState = {
        ackWatermarks: Object.fromEntries(this.ackWatermarks.entries()),
        ackTurnMarkers: Object.fromEntries(this.ackTurnMarkers.entries()),
        quotas: persistedQuotas,
        settings: this.settings,
      };
      const serialized = JSON.stringify(data, null, 2);
      try {
        fs.writeFileSync(tmpPath, serialized, 'utf-8');
        fs.renameSync(tmpPath, this.persistPath);
      } catch (renameErr: unknown) {
        try {
          if (fs.existsSync(tmpPath)) {
            fs.unlinkSync(tmpPath);
          }
        } catch {
          // Ignore temp cleanup failure
        }
        const code = (renameErr as NodeJS.ErrnoException)?.code;
        if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
          fs.writeFileSync(this.persistPath, serialized, 'utf-8');
        }
      }
    } catch {
      // Ignore transient disk write failures.
    }
  }

  private sanitizeSession(session: AgentSession): AgentSession {
    return {
      ...session,
      title: redactSecrets(session.title, 120) || session.projectName || 'Untitled Session',
      previewText: redactSecrets(session.previewText, 220),
      pendingActionText: session.pendingActionText
        ? redactSecrets(session.pendingActionText, 180)
        : undefined,
    };
  }

  public ingestSnapshot(
    provider: ProviderKind,
    incoming: AgentSession[],
    isBootstrap: boolean,
    nowMs = Date.now(),
  ): AlertEvent[] {
    const alerts: AlertEvent[] = [];
    const seenIds = new Set<string>();
    let dirtyPersist = false;
    if (isBootstrap && this.bootedAtMs === 0) {
      this.bootedAtMs = nowMs;
    }

    // Pre-deduplicate incoming batch keeping higher-priority active phases and newest timestamp
    const dedupedIncoming = new Map<string, AgentSession>();
    for (const candidate of incoming) {
      const prev = dedupedIncoming.get(candidate.id);
      if (!prev) {
        dedupedIncoming.set(candidate.id, candidate);
      } else if (PHASE_PRIORITY[candidate.phase] < PHASE_PRIORITY[prev.phase]) {
        dedupedIncoming.set(candidate.id, {
          ...candidate,
          contextTokens: candidate.contextTokens ?? prev.contextTokens,
          updatedAtMs: Math.max(prev.updatedAtMs, candidate.updatedAtMs),
        });
      } else if (
        PHASE_PRIORITY[candidate.phase] === PHASE_PRIORITY[prev.phase] &&
        candidate.updatedAtMs > prev.updatedAtMs
      ) {
        dedupedIncoming.set(candidate.id, {
          ...candidate,
          contextTokens: candidate.contextTokens ?? prev.contextTokens,
        });
      }
    }

    for (const rawItem of dedupedIncoming.values()) {
      const item = this.sanitizeSession(rawItem);
      seenIds.add(item.id);
      const existing = this.sessions.get(item.id);
      let override = this.hookOverrides.get(item.id);

      let effectivePhase: SessionPhase = item.phase;
      let waitReason = item.waitReason;
      let pendingActionText = item.pendingActionText;
      let previewText = item.previewText || existing?.previewText || '';
      let activeTool = item.activeTool;

      if (override) {
        if (item.updatedAtMs > override.appliedAtMs) {
          this.hookOverrides.delete(item.id);
          override = undefined;
        } else {
          const isStickyPhase =
            override.phase === 'WAITING_ACTION' ||
            (override.phase === 'READY_REVIEW' && item.phase !== 'IDLE');
          if (isStickyPhase || nowMs < override.expiresAtMs) {
            effectivePhase = override.phase;
            waitReason = override.waitReason ?? waitReason;
            pendingActionText = override.pendingActionText ?? pendingActionText;
            previewText = override.previewText || previewText;
            activeTool = override.activeTool ?? activeTool;
          } else {
            this.hookOverrides.delete(item.id);
            override = undefined;
          }
        }
      }

      const watermark = this.ackWatermarks.get(item.id) ?? 0;
      const lastAckMarker = this.ackTurnMarkers.get(item.id);
      const markerUnchanged = Boolean(
        !override && item.turnMarker && lastAckMarker && item.turnMarker === lastAckMarker,
      );

      if (isBootstrap) {
        if (effectivePhase === 'RUNNING' || effectivePhase === 'WAITING_ACTION') {
          this.observedActiveIds.add(item.id);
        }
        if (effectivePhase === 'READY_REVIEW' || effectivePhase === 'IDLE') {
          if (item.updatedAtMs > watermark) {
            this.ackWatermarks.set(item.id, item.updatedAtMs);
            dirtyPersist = true;
          }
          if (item.turnMarker && item.turnMarker !== lastAckMarker) {
            this.ackTurnMarkers.set(item.id, item.turnMarker);
            dirtyPersist = true;
          }
          effectivePhase = 'IDLE';
        } else if (
          effectivePhase === 'WAITING_ACTION' &&
          (item.updatedAtMs <= watermark || markerUnchanged)
        ) {
          effectivePhase = 'IDLE';
          this.observedActiveIds.delete(item.id);
        }
      } else {
        if (effectivePhase === 'RUNNING') {
          const pending = this.pendingReadyReviews.get(item.id);
          if (pending) {
            const withinPostStopFlush =
              pending.fromHook &&
              nowMs - pending.firstSeenAtMs < POST_STOP_DB_FLUSH_GRACE_MS &&
              item.updatedAtMs <= pending.firstSeenAtMs;
            if (!withinPostStopFlush) {
              this.pendingReadyReviews.delete(item.id);
            }
          }
          this.observedActiveIds.add(item.id);
          this.alertedTokens.delete(item.id);
        } else if (effectivePhase === 'WAITING_ACTION') {
          this.pendingReadyReviews.delete(item.id);
          const effectiveTs = override ? override.appliedAtMs : item.updatedAtMs;
          if (effectiveTs <= watermark || markerUnchanged) {
            if (item.updatedAtMs > watermark) {
              this.ackWatermarks.set(item.id, item.updatedAtMs);
              dirtyPersist = true;
            }
            effectivePhase = 'IDLE';
          } else {
            this.observedActiveIds.add(item.id);
          }
        } else if (effectivePhase === 'READY_REVIEW') {
          const effectiveTs = override ? override.appliedAtMs : item.updatedAtMs;
          const alreadyUnreadReview = existing?.phase === 'READY_REVIEW';
          const neverRanWithoutNewMarker = Boolean(
            !override &&
              existing &&
              !alreadyUnreadReview &&
              !this.observedActiveIds.has(item.id) &&
              (!item.turnMarker || item.turnMarker === existing.turnMarker),
          );
          const lateDiscoveredHistorical = Boolean(
            !override &&
              !existing &&
              !this.observedActiveIds.has(item.id) &&
              this.bootedAtMs > 0 &&
              (item.updatedAtMs < this.bootedAtMs || item.startedAtMs < this.bootedAtMs),
          );

          if (
            effectiveTs <= watermark ||
            markerUnchanged ||
            neverRanWithoutNewMarker ||
            lateDiscoveredHistorical
          ) {
            this.pendingReadyReviews.delete(item.id);
            // Silently advance watermark so harmless FTS/viewer mtime touches never false-alarm
            if (item.updatedAtMs > watermark) {
              this.ackWatermarks.set(item.id, item.updatedAtMs);
              dirtyPersist = true;
            }
            if (item.turnMarker && item.turnMarker !== lastAckMarker) {
              this.ackTurnMarkers.set(item.id, item.turnMarker);
              dirtyPersist = true;
            }
            effectivePhase = 'IDLE';
          } else if (this.readyReviewSettleMs > 0 && !alreadyUnreadReview) {
            let pending = this.pendingReadyReviews.get(item.id);
            if (!pending) {
              pending = {
                firstSeenAtMs: nowMs,
                previewText: previewText || undefined,
                fromHook: false,
              };
              this.pendingReadyReviews.set(item.id, pending);
            } else if (!previewText && pending.previewText) {
              previewText = pending.previewText;
            }

            if (nowMs - pending.firstSeenAtMs < this.readyReviewSettleMs) {
              effectivePhase = 'RUNNING';
              this.observedActiveIds.add(item.id);
            } else {
              this.pendingReadyReviews.delete(item.id);
            }
          }
        } else {
          this.pendingReadyReviews.delete(item.id);
        }
      }

      const unreadSinceMs =
        effectivePhase === 'WAITING_ACTION' || effectivePhase === 'READY_REVIEW'
          ? existing?.unreadSinceMs ?? nowMs
          : undefined;

      const mergedCtx = mergeField(this.contextTokenMeta.get(item.id), {
        value: item.contextTokens,
        sourcePriority: 1,
        observedAtMs: item.updatedAtMs,
      });
      if (mergedCtx) {
        this.contextTokenMeta.set(item.id, mergedCtx);
      }

      const merged: AgentSession = {
        ...item,
        contextTokens: mergedCtx?.value ?? item.contextTokens ?? existing?.contextTokens,
        phase: effectivePhase,
        waitReason: effectivePhase === 'WAITING_ACTION' ? waitReason : undefined,
        pendingActionText: effectivePhase === 'WAITING_ACTION' ? pendingActionText : undefined,
        previewText,
        activeTool: effectivePhase === 'RUNNING' ? activeTool : undefined,
        unreadSinceMs,
      };

      this.sessions.set(item.id, merged);

      if (effectivePhase === 'WAITING_ACTION' || effectivePhase === 'READY_REVIEW') {
        const effectiveTs = override ? override.appliedAtMs : merged.updatedAtMs;
        // Key READY_REVIEW dedup token by turnMarker (or stable unreadSinceMs) so post-completion mtime touches never re-alert
        const tokenIdentity =
          effectivePhase === 'READY_REVIEW' && !override
            ? merged.turnMarker || `unread:${merged.unreadSinceMs ?? effectiveTs}`
            : String(effectiveTs);
        const token = `${effectivePhase}:${merged.waitReason ?? ''}:${merged.pendingActionText ?? ''}:${tokenIdentity}`;
        const prevToken = this.alertedTokens.get(item.id);
        if (prevToken !== token) {
          this.alertedTokens.set(item.id, token);
          if (effectivePhase === 'READY_REVIEW') {
            this.observedActiveIds.delete(item.id);
          }
          const alreadyAlertedViaStopHook =
            effectivePhase === 'READY_REVIEW' &&
            !override &&
            Boolean(prevToken && prevToken.startsWith('hook:READY_REVIEW:'));
          if (!alreadyAlertedViaStopHook) {
            alerts.push({
              sessionId: merged.id,
              provider: merged.provider,
              surface: merged.surface,
              projectName: merged.projectName,
              title: merged.title,
              phase: effectivePhase,
              waitReason: merged.waitReason,
              summaryText:
                (effectivePhase === 'WAITING_ACTION'
                  ? merged.pendingActionText || merged.previewText
                  : merged.previewText) || merged.title,
              timestampMs: nowMs,
            });
          }
        }
      }
    }

    for (const [id, existing] of this.sessions.entries()) {
      if (existing.provider === provider && !seenIds.has(id)) {
        const override = this.hookOverrides.get(id);
        const pending = this.pendingReadyReviews.get(id);
        const keepForPending =
          pending &&
          nowMs - pending.firstSeenAtMs <
            Math.max(HOOK_GRACE_WINDOW_MS, this.readyReviewSettleMs + 1500);
        if ((!override || nowMs >= override.expiresAtMs) && !keepForPending) {
          this.sessions.delete(id);
          this.hookOverrides.delete(id);
          this.pendingReadyReviews.delete(id);
          this.observedActiveIds.delete(id);
          this.contextTokenMeta.delete(id);
        }
      }
    }

    // Flush pending cwd-fallback hooks whose real session has now appeared
    for (const [key, entry] of Array.from(this.pendingCwdHooks.entries())) {
      if (nowMs >= entry.expiresAtMs) {
        this.pendingCwdHooks.delete(key);
        continue;
      }
      if (entry.event.provider !== provider || !entry.event.cwd) {
        continue;
      }
      const targetCwd = normalizePathKey(entry.event.cwd);
      let bestMatch: AgentSession | undefined;
      for (const candidate of this.sessions.values()) {
        if (candidate.provider === provider && candidate.cwd) {
          if (normalizePathKey(candidate.cwd) === targetCwd) {
            if (!bestMatch || candidate.updatedAtMs > bestMatch.updatedAtMs) {
              bestMatch = candidate;
            }
          }
        }
      }
      if (bestMatch) {
        this.pendingCwdHooks.delete(key);
        const claimedAlert = this.ingestHookEvent({
          ...entry.event,
          rawSessionId: bestMatch.rawId,
        });
        if (claimedAlert) {
          alerts.push(claimedAlert);
        }
      }
    }

    if (dirtyPersist) {
      this.savePersisted();
    }

    return alerts;
  }

  public ingestHookEvent(event: NormalizedHookEvent): AlertEvent | null {
    const nowMs = event.timestampMs ?? Date.now();
    let resolvedRawId = event.rawSessionId;

    if (resolvedRawId.startsWith('cwd-') && event.cwd) {
      const targetCwd = normalizePathKey(event.cwd);
      let bestMatch: AgentSession | undefined;
      for (const candidate of this.sessions.values()) {
        if (candidate.provider === event.provider && candidate.cwd) {
          if (normalizePathKey(candidate.cwd) === targetCwd) {
            if (!bestMatch || candidate.updatedAtMs > bestMatch.updatedAtMs) {
              bestMatch = candidate;
            }
          }
        }
      }
      if (bestMatch) {
        resolvedRawId = bestMatch.rawId;
      } else {
        this.pendingCwdHooks.set(`${event.provider}:${targetCwd}`, {
          event: { ...event, timestampMs: nowMs },
          expiresAtMs: nowMs + PENDING_CWD_HOOK_TTL_MS,
        });
        return null;
      }
    }

    const id = `${event.provider}:${resolvedRawId}`;
    const existing = this.sessions.get(id);
    const cwd = event.cwd || existing?.cwd || '';
    const projectName =
      event.projectName ||
      existing?.projectName ||
      (cwd ? path.basename(cwd) : event.provider.toUpperCase());

    const pendingActionText = event.pendingActionText
      ? redactSecrets(event.pendingActionText, 180)
      : undefined;
    const previewText = event.previewText
      ? redactSecrets(event.previewText, 220)
      : existing?.previewText || '';

    const deferReadyReview = event.phase === 'READY_REVIEW' && this.readyReviewSettleMs > 0;
    if (deferReadyReview) {
      this.hookOverrides.delete(id);
      this.observedActiveIds.add(id);
      const prevPending = this.pendingReadyReviews.get(id);
      this.pendingReadyReviews.set(id, {
        firstSeenAtMs: prevPending?.firstSeenAtMs ?? nowMs,
        previewText: previewText || prevPending?.previewText,
        fromHook: true,
      });
    } else {
      this.pendingReadyReviews.delete(id);
      this.hookOverrides.set(id, {
        phase: event.phase,
        waitReason: event.waitReason,
        pendingActionText,
        previewText,
        activeTool: event.activeTool,
        appliedAtMs: nowMs,
        expiresAtMs: nowMs + HOOK_GRACE_WINDOW_MS,
      });
    }

    if (event.phase === 'RUNNING' || event.phase === 'WAITING_ACTION') {
      this.observedActiveIds.add(id);
    }
    if (event.phase === 'RUNNING') {
      this.alertedTokens.delete(id);
    } else if (event.phase === 'IDLE') {
      this.observedActiveIds.delete(id);
      this.alertedTokens.delete(id);
    }

    const effectiveHookPhase: SessionPhase = deferReadyReview ? 'RUNNING' : event.phase;

    const mergedCtx = mergeField(this.contextTokenMeta.get(id), {
      value: event.contextTokens,
      sourcePriority: 2,
      observedAtMs: nowMs,
    });
    if (mergedCtx) {
      this.contextTokenMeta.set(id, mergedCtx);
    }

    const updated: AgentSession = {
      id,
      rawId: resolvedRawId,
      provider: event.provider,
      surface: event.surface ?? existing?.surface ?? 'terminal',
      projectName,
      projectId: existing?.projectId,
      cwd,
      title: redactSecrets(event.title || existing?.title || projectName, 120),
      phase: effectiveHookPhase,
      turnMarker: existing?.turnMarker,
      waitReason: effectiveHookPhase === 'WAITING_ACTION' ? event.waitReason : undefined,
      pendingActionText:
        effectiveHookPhase === 'WAITING_ACTION' ? pendingActionText : undefined,
      previewText,
      activeTool: effectiveHookPhase === 'RUNNING' ? event.activeTool : undefined,
      subagentCount: existing?.subagentCount ?? 0,
      contextTokens: mergedCtx?.value ?? event.contextTokens ?? existing?.contextTokens,
      pid: event.pid ?? existing?.pid,
      startedAtMs: existing?.startedAtMs ?? nowMs,
      updatedAtMs: nowMs,
      unreadSinceMs:
        effectiveHookPhase === 'WAITING_ACTION' || effectiveHookPhase === 'READY_REVIEW'
          ? existing?.unreadSinceMs ?? nowMs
          : undefined,
    };

    this.sessions.set(id, updated);

    if (effectiveHookPhase === 'WAITING_ACTION' || effectiveHookPhase === 'READY_REVIEW') {
      if (effectiveHookPhase === 'READY_REVIEW') {
        this.observedActiveIds.delete(id);
      }
      const token = `hook:${effectiveHookPhase}:${updated.waitReason ?? ''}:${updated.pendingActionText ?? ''}:${nowMs}`;
      if (this.alertedTokens.get(id) !== token) {
        this.alertedTokens.set(id, token);
        return {
          sessionId: id,
          provider: updated.provider,
          surface: updated.surface,
          projectName: updated.projectName,
          title: updated.title,
          phase: effectiveHookPhase,
          waitReason: updated.waitReason,
          summaryText:
            (effectiveHookPhase === 'WAITING_ACTION'
              ? updated.pendingActionText || updated.previewText
              : updated.previewText) || updated.title,
          timestampMs: nowMs,
        };
      }
    }

    return null;
  }

  public acknowledgeSessionWithRollback(sessionId: string): AckRollbackToken | null {
    const existing = this.sessions.get(sessionId);
    const override = this.hookOverrides.get(sessionId);
    const rollback: AckRollbackToken | null =
      existing && (existing.phase === 'READY_REVIEW' || existing.phase === 'WAITING_ACTION')
        ? {
            sessionId,
            prevSession: { ...existing },
            prevWatermark: this.ackWatermarks.get(sessionId),
            prevTurnMarker: this.ackTurnMarkers.get(sessionId),
            prevObservedActive: this.observedActiveIds.has(sessionId),
            prevOverride: override ? { ...override } : undefined,
          }
        : null;

    const mark = Math.max(existing?.updatedAtMs ?? 0, override?.appliedAtMs ?? 0) || Date.now();
    this.ackWatermarks.set(sessionId, mark);
    if (existing?.turnMarker) {
      this.ackTurnMarkers.set(sessionId, existing.turnMarker);
    }
    this.observedActiveIds.delete(sessionId);
    this.hookOverrides.delete(sessionId);
    this.pendingReadyReviews.delete(sessionId);
    if (existing && (existing.phase === 'READY_REVIEW' || existing.phase === 'WAITING_ACTION')) {
      this.sessions.set(sessionId, {
        ...existing,
        phase: 'IDLE',
        waitReason: undefined,
        pendingActionText: undefined,
        unreadSinceMs: undefined,
      });
    }
    this.savePersisted();
    return rollback;
  }

  public revertAcknowledge(token: AckRollbackToken | null): boolean {
    if (!token) {
      return false;
    }
    const { sessionId } = token;
    if (token.prevWatermark === undefined) {
      this.ackWatermarks.delete(sessionId);
    } else {
      this.ackWatermarks.set(sessionId, token.prevWatermark);
    }
    if (token.prevTurnMarker === undefined) {
      this.ackTurnMarkers.delete(sessionId);
    } else {
      this.ackTurnMarkers.set(sessionId, token.prevTurnMarker);
    }
    if (token.prevObservedActive) {
      this.observedActiveIds.add(sessionId);
    } else {
      this.observedActiveIds.delete(sessionId);
    }
    if (token.prevOverride) {
      this.hookOverrides.set(sessionId, { ...token.prevOverride });
    }
    const current = this.sessions.get(sessionId);
    if (!current || current.phase === 'IDLE') {
      this.sessions.set(sessionId, {
        ...(current ?? token.prevSession),
        phase: token.prevSession.phase,
        waitReason: token.prevSession.waitReason,
        pendingActionText: token.prevSession.pendingActionText,
        unreadSinceMs: token.prevSession.unreadSinceMs,
      });
    }
    this.savePersisted();
    return true;
  }

  public acknowledgeSession(sessionId: string): void {
    this.acknowledgeSessionWithRollback(sessionId);
  }

  public acknowledgeAll(): void {
    for (const [id, session] of this.sessions.entries()) {
      if (session.phase === 'READY_REVIEW' || session.phase === 'WAITING_ACTION') {
        const override = this.hookOverrides.get(id);
        const mark = Math.max(session.updatedAtMs, override?.appliedAtMs ?? 0);
        this.ackWatermarks.set(id, mark);
        if (session.turnMarker) {
          this.ackTurnMarkers.set(id, session.turnMarker);
        }
        this.observedActiveIds.delete(id);
        this.hookOverrides.delete(id);
        this.sessions.set(id, {
          ...session,
          phase: 'IDLE',
          waitReason: undefined,
          pendingActionText: undefined,
          unreadSinceMs: undefined,
        });
      }
    }
    this.savePersisted();
  }

  public getSessions(): AgentSession[] {
    return Array.from(this.sessions.values()).sort(compareSessionsByPriority);
  }

  public getSessionById(sessionId: string): AgentSession | undefined {
    return this.sessions.get(sessionId);
  }

  public getSettings(): NexusSettings {
    return { ...this.settings };
  }

  public updateSettings(patch: Partial<NexusSettings>): NexusSettings {
    this.settings = { ...this.settings, ...sanitizeSettingsPatch(patch) };
    this.savePersisted();
    return this.getSettings();
  }

  public updateSessionContextTokens(
    provider: ProviderKind,
    params: {
      rawSessionId?: string;
      cwd?: string;
      contextTokens: number;
      observedAtMs?: number;
      sourcePriority?: number;
    },
  ): boolean {
    if (!Number.isFinite(params.contextTokens) || params.contextTokens <= 0) {
      return false;
    }
    let target: AgentSession | undefined;
    if (params.rawSessionId) {
      target = this.sessions.get(`${provider}:${params.rawSessionId}`);
    }
    if (!target && params.cwd) {
      const targetCwd = normalizePathKey(params.cwd);
      for (const candidate of this.sessions.values()) {
        if (candidate.provider === provider && candidate.cwd) {
          if (normalizePathKey(candidate.cwd) === targetCwd) {
            if (!target || candidate.updatedAtMs > target.updatedAtMs) {
              target = candidate;
            }
          }
        }
      }
    }
    if (!target) {
      return false;
    }
    const mergedCtx = mergeField(this.contextTokenMeta.get(target.id), {
      value: Math.round(params.contextTokens),
      sourcePriority: params.sourcePriority ?? 2,
      observedAtMs: params.observedAtMs ?? Date.now(),
    });
    if (!mergedCtx || mergedCtx.value === undefined) {
      return false;
    }
    this.contextTokenMeta.set(target.id, mergedCtx);
    if (target.contextTokens === mergedCtx.value) {
      return false;
    }
    this.sessions.set(target.id, {
      ...target,
      contextTokens: mergedCtx.value,
    });
    return true;
  }

  public updateAdapterHealth(health: AdapterHealth): void {
    this.adapterHealth.set(health.provider, { ...health });
  }

  public getAdapterHealth(): AdapterHealthMap {
    const getOrDefault = (provider: ProviderKind): AdapterHealth =>
      this.adapterHealth.has(provider)
        ? { ...this.adapterHealth.get(provider)! }
        : {
            provider,
            status: 'ok',
            parseErrors: 0,
            consecutiveFailures: 0,
          };
    return {
      antigravity: getOrDefault('antigravity'),
      claude: getOrDefault('claude'),
      codex: getOrDefault('codex'),
    };
  }

  public updateProviderQuota(quota: ProviderQuota): void {
    const prev = this.quotas.get(quota.provider);
    const accountSwitched = Boolean(
      prev?.accountFingerprint &&
        quota.accountFingerprint &&
        prev.accountFingerprint !== quota.accountFingerprint,
    );
    if (
      !accountSwitched &&
      prev &&
      (prev.status === 'ok' || prev.status === 'stale') &&
      typeof prev.updatedAtMs === 'number' &&
      typeof quota.updatedAtMs === 'number' &&
      quota.updatedAtMs < prev.updatedAtMs
    ) {
      return;
    }
    this.quotas.set(quota.provider, quota);
    if (
      accountSwitched ||
      ((quota.status === 'ok' || quota.status === 'stale') &&
        (!prev ||
          prev.status !== quota.status ||
          prev.fiveHour?.remainingPct !== quota.fiveHour?.remainingPct ||
          prev.weekly?.remainingPct !== quota.weekly?.remainingPct ||
          prev.fiveHour?.resetsAtMs !== quota.fiveHour?.resetsAtMs ||
          prev.weekly?.resetsAtMs !== quota.weekly?.resetsAtMs ||
          prev.summaryLabel !== quota.summaryLabel ||
          prev.detailsText !== quota.detailsText ||
          prev.accountFingerprint !== quota.accountFingerprint))
    ) {
      this.savePersisted();
    }
  }

  public getQuotas(nowMs = Date.now()): ProviderQuotasMap {
    return {
      antigravity: this.quotas.has('antigravity')
        ? normalizeQuotaForNow(this.quotas.get('antigravity')!, nowMs)
        : { ...DEFAULT_PROVIDER_QUOTAS.antigravity },
      claude: this.quotas.has('claude')
        ? normalizeQuotaForNow(this.quotas.get('claude')!, nowMs)
        : { ...DEFAULT_PROVIDER_QUOTAS.claude },
      codex: this.quotas.has('codex')
        ? normalizeQuotaForNow(this.quotas.get('codex')!, nowMs)
        : { ...DEFAULT_PROVIDER_QUOTAS.codex },
    };
  }

  public getDashboardSnapshot(hooks: HookInstallStatus, nowMs = Date.now()): DashboardSnapshot {
    const sessions = this.getSessions();
    let waiting = 0;
    let review = 0;
    let running = 0;
    let idle = 0;
    for (const s of sessions) {
      if (s.phase === 'WAITING_ACTION') waiting++;
      else if (s.phase === 'READY_REVIEW') review++;
      else if (s.phase === 'RUNNING') running++;
      else idle++;
    }
    return {
      sessions,
      settings: this.getSettings(),
      hooks,
      quotas: this.getQuotas(nowMs),
      adapterHealth: this.getAdapterHealth(),
      counts: { waiting, review, running, idle },
    };
  }
}
