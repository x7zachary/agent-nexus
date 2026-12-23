export type ProviderKind = 'antigravity' | 'claude' | 'codex';
export type SurfaceKind = 'terminal' | 'desktop' | 'ide';
export type SessionPhase = 'WAITING_ACTION' | 'READY_REVIEW' | 'RUNNING' | 'IDLE';
export type WaitReasonKind = 'permission' | 'question' | 'plan_review' | 'elicitation';
export type SoundProfile = 'desk' | 'away';
export type HudDragPhase = 'start' | 'move' | 'end';

export interface AgentSession {
  id: string;
  rawId: string;
  /** The desktop app's own ID for this session, which is what its links and pages use. */
  hostSessionId?: string;
  provider: ProviderKind;
  surface: SurfaceKind;
  projectName: string;
  projectId?: string;
  cwd: string;
  title: string;
  phase: SessionPhase;
  turnMarker?: string;
  suspectedWait?: boolean;
  waitReason?: WaitReasonKind;
  pendingActionText?: string;
  previewText: string;
  activeTool?: string;
  subagentCount: number;
  /** Set when the turn has ended but background work it started is still going. */
  backgroundTaskCount?: number;
  contextTokens?: number;
  pid?: number;
  startedAtMs: number;
  /** When the user's latest message started the current turn. */
  turnStartedAtMs?: number;
  updatedAtMs: number;
  unreadSinceMs?: number;
  /** Set while an open prompt the user already jumped to is holding back its next reminder. */
  snoozedUntilMs?: number;
}

/** Whether a session should claim attention right now, as opposed to merely being counted. */
export function isSurfacedUrgent(session: AgentSession): boolean {
  return (
    session.phase === 'READY_REVIEW' ||
    (session.phase === 'WAITING_ACTION' && session.snoozedUntilMs === undefined)
  );
}

export interface NexusSettings {
  soundEnabled: boolean;
  soundProfile: SoundProfile;
  ttsEnabled: boolean;
  dndEnabled: boolean;
  hudVisible: boolean;
  hudMinimized?: boolean;
  hudPosition?: { x: number; y: number };
  autoLaunch: boolean;
}

export interface HookInstallStatus {
  claudeInstalled: boolean;
  antigravityInstalled: boolean;
  claudeBackupExists: boolean;
  antigravityBackupExists: boolean;
  serverPort: number;
}

export interface AlertEvent {
  sessionId: string;
  provider: ProviderKind;
  surface: SurfaceKind;
  projectName: string;
  title: string;
  phase: 'WAITING_ACTION' | 'READY_REVIEW';
  waitReason?: WaitReasonKind;
  summaryText: string;
  timestampMs: number;
}

export interface NormalizedHookEvent {
  provider: 'claude' | 'antigravity';
  surface?: SurfaceKind;
  rawSessionId: string;
  cwd?: string;
  projectName?: string;
  title?: string;
  phase: SessionPhase;
  waitReason?: WaitReasonKind;
  pendingActionText?: string;
  /** The text only says that something is waiting, not what. */
  pendingActionIsGeneric?: boolean;
  previewText?: string;
  activeTool?: string;
  contextTokens?: number;
  pid?: number;
  timestampMs?: number;
}

export interface QuotaWindow {
  key: '5h' | 'weekly';
  label: string;
  remainingPct: number;
  resetsAtMs?: number;
  /** The window has reset since this was read, so what is left now is not known. */
  resetPassed?: boolean;
}

export interface ProviderQuota {
  provider: ProviderKind;
  status: 'ok' | 'stale' | 'unavailable' | 'loading';
  fiveHour?: QuotaWindow;
  weekly?: QuotaWindow;
  summaryLabel?: string;
  detailsText?: string;
  accountFingerprint?: string;
  updatedAtMs?: number;
}

export type ProviderQuotasMap = Record<ProviderKind, ProviderQuota>;

export interface AdapterHealth {
  provider: ProviderKind;
  status: 'ok' | 'degraded';
  lastOkAtMs?: number;
  parseErrors: number;
  consecutiveFailures: number;
  schemaFingerprint?: string;
  degradedReason?: string;
}

export type AdapterHealthMap = Record<ProviderKind, AdapterHealth>;

export const DEFAULT_PROVIDER_QUOTAS: ProviderQuotasMap = {
  antigravity: { provider: 'antigravity', status: 'unavailable' },
  claude: { provider: 'claude', status: 'unavailable' },
  codex: { provider: 'codex', status: 'unavailable' },
};

export interface DashboardSnapshot {
  sessions: AgentSession[];
  settings: NexusSettings;
  hooks: HookInstallStatus;
  quotas?: ProviderQuotasMap;
  adapterHealth?: AdapterHealthMap;
  deckVisible?: boolean;
  hudAutoExpanded?: boolean;
  counts: {
    waiting: number;
    review: number;
    running: number;
    idle: number;
  };
}

export interface NexusIpcApi {
  getSnapshot: () => Promise<DashboardSnapshot>;
  onSnapshot: (cb: (snapshot: DashboardSnapshot) => void) => () => void;
  onAlert: (cb: (alert: AlertEvent) => void) => () => void;
  acknowledgeSession: (sessionId: string) => Promise<void>;
  acknowledgeAll: () => Promise<void>;
  focusSessionWindow: (sessionId: string) => Promise<boolean>;
  updateSettings: (patch: Partial<NexusSettings>) => Promise<NexusSettings>;
  toggleHooks: (enable: boolean) => Promise<HookInstallStatus>;
  setHudHeight: (height: number) => Promise<void>;
  saveHudPosition: (x: number, y: number) => Promise<void>;
  openCommandDeck: () => Promise<void>;
  toggleCommandDeck: () => Promise<void>;
  setHudHover: (hovered: boolean) => Promise<void>;
  dragHud: (phase: HudDragPhase, offsetX?: number, offsetY?: number) => Promise<void>;
  windowControl: (action: 'minimize' | 'maximize' | 'close') => Promise<void>;
  createDesktopShortcut: () => Promise<boolean>;
  refreshQuotas: () => Promise<void>;
}

export const PHASE_PRIORITY: Record<SessionPhase, number> = {
  WAITING_ACTION: 0,
  READY_REVIEW: 1,
  RUNNING: 2,
  IDLE: 3,
};

export const DEFAULT_NEXUS_SETTINGS: NexusSettings = {
  soundEnabled: true,
  soundProfile: 'desk',
  ttsEnabled: false,
  dndEnabled: false,
  hudVisible: true,
  hudMinimized: false,
  autoLaunch: false,
};

export function compareSessionsByPriority(a: AgentSession, b: AgentSession): number {
  const prioDiff = PHASE_PRIORITY[a.phase] - PHASE_PRIORITY[b.phase];
  if (prioDiff !== 0) {
    return prioDiff;
  }
  return b.updatedAtMs - a.updatedAtMs;
}
