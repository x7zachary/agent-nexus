import {
  AlertTriangle,
  BellOff,
  CheckCheck,
  ChevronRight,
  FolderKanban,
  Headphones,
  Link2,
  Minus,
  Search,
  Sparkles,
  Square,
  Volume2,
  X,
  Zap,
} from 'lucide-react';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  PHASE_PRIORITY,
  type AgentSession,
  type DashboardSnapshot,
  type NexusSettings,
  type ProviderKind,
  type SurfaceKind,
} from '../../shared/types';
import { NeuralOrb, type OrbMood } from '../components/NeuralOrb';
import { QuotaStrip } from '../components/QuotaStrip';
import { SessionCard } from '../components/SessionCard';

type ProviderFilter = 'all' | ProviderKind;
type SurfaceFilter = 'all' | SurfaceKind;
type DeckViewMode = 'triage' | 'all';

function sortLongestWaitingFirst(a: AgentSession, b: AgentSession): number {
  const aSince = a.unreadSinceMs ?? a.updatedAtMs;
  const bSince = b.unreadSinceMs ?? b.updatedAtMs;
  return aSince - bSince;
}

/** Running sessions report progress all the time, so order them by something that holds still. */
export function compareByTurnStart(a: AgentSession, b: AgentSession): number {
  const diff = (a.turnStartedAtMs ?? a.startedAtMs) - (b.turnStartedAtMs ?? b.startedAtMs);
  return diff || a.id.localeCompare(b.id);
}

const PROVIDER_DISPLAY_NAMES: Record<ProviderKind, string> = {
  antigravity: 'Antigravity',
  claude: 'Claude',
  codex: 'Codex',
};

export function matchesDeckSearch(session: AgentSession, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const haystack = [
    session.projectName,
    session.title,
    session.previewText,
    session.pendingActionText ?? '',
    session.cwd,
    session.provider,
    session.surface,
  ]
    .join(' ')
    .toLowerCase();
  return haystack.includes(q);
}

export function buildQuickJumpList(
  waiting: AgentSession[],
  review: AgentSession[],
  running: AgentSession[],
  viewMode: DeckViewMode,
): AgentSession[] {
  const includeRunning = viewMode === 'all' || (waiting.length === 0 && review.length === 0);
  return [...waiting, ...review, ...(includeRunning ? running : [])].slice(0, 9);
}

function compareWithinPhase(a: AgentSession, b: AgentSession): number {
  return a.phase === 'RUNNING' ? compareByTurnStart(a, b) : sortLongestWaitingFirst(a, b);
}

export function groupSessionsByProject(
  sessions: AgentSession[],
): Array<{ projectName: string; sessions: AgentSession[] }> {
  const map = new Map<string, AgentSession[]>();
  for (const s of sessions) {
    const key = s.projectName?.trim() || '未分类';
    const list = map.get(key);
    if (list) {
      list.push(s);
    } else {
      map.set(key, [s]);
    }
  }
  return Array.from(map.entries())
    .map(([projectName, list]) => {
      list.sort((a, b) => {
        const prioDiff = PHASE_PRIORITY[a.phase] - PHASE_PRIORITY[b.phase];
        if (prioDiff !== 0) return prioDiff;
        return compareWithinPhase(a, b);
      });
      return { projectName, sessions: list };
    })
    .sort((a, b) => {
      const topA = a.sessions[0];
      const topB = b.sessions[0];
      const prioDiff = PHASE_PRIORITY[topA.phase] - PHASE_PRIORITY[topB.phase];
      if (prioDiff !== 0) return prioDiff;
      return compareWithinPhase(topA, topB);
    });
}

export type DeckKeyCommand =
  | { type: 'focus_search' }
  | { type: 'clear_search' }
  | { type: 'jump'; sessionId: string }
  | null;

export function resolveDeckKeyCommand(input: {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  isComposing?: boolean;
  isTypingTarget: boolean;
  searchQuery: string;
  quickJumpIds: string[];
}): DeckKeyCommand {
  if (input.ctrlKey || input.metaKey || input.altKey || input.isComposing) {
    return null;
  }
  if (input.key === 'Escape') {
    if (input.searchQuery || input.isTypingTarget) {
      return { type: 'clear_search' };
    }
    return null;
  }
  if (input.isTypingTarget) {
    return null;
  }
  if (input.key === '/') {
    return { type: 'focus_search' };
  }
  if (/^[1-9]$/.test(input.key)) {
    const idx = Number(input.key) - 1;
    const sessionId = input.quickJumpIds[idx];
    if (sessionId) {
      return { type: 'jump', sessionId };
    }
  }
  return null;
}

export interface CommandDeckViewProps {
  snapshot: DashboardSnapshot;
  nowMs: number;
  onFocusWindow: (sessionId: string) => void;
  onAcknowledge: (sessionId: string) => void;
  onAcknowledgeAll: () => void;
  onUpdateSettings: (patch: Partial<NexusSettings>) => void;
  onToggleHooks: (enable: boolean) => void;
  onWindowControl: (action: 'minimize' | 'maximize' | 'close') => void;
  onCreateShortcut: () => void;
  onRefreshQuotas?: () => void;
  focusNotice?: string | null;
  onDismissFocusNotice?: () => void;
}

function ToggleSwitch({
  checked,
  onChange,
  icon,
  label,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  icon: React.ReactNode;
  label: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      className={
        checked
          ? 'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[0.8125rem] font-medium bg-white/[0.1] text-[#f3f5f8] border border-white/[0.16]'
          : 'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[0.8125rem] font-medium bg-transparent text-[#98a6ba] border border-white/[0.07] hover:text-[#f3f5f8]'
      }
    >
      {icon}
      <span>{label}</span>
    </button>
  );
}

export const CommandDeckView: React.FC<CommandDeckViewProps> = ({
  snapshot,
  nowMs,
  onFocusWindow,
  onAcknowledge,
  onAcknowledgeAll,
  onUpdateSettings,
  onToggleHooks,
  onWindowControl,
  onCreateShortcut,
  onRefreshQuotas,
  focusNotice,
  onDismissFocusNotice,
}) => {
  const [viewMode, setViewMode] = useState<DeckViewMode>('triage');
  const [providerFilter, setProviderFilter] = useState<ProviderFilter>('all');
  const [surfaceFilter, setSurfaceFilter] = useState<SurfaceFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [groupByProject, setGroupByProject] = useState(false);
  const [shortcutFeedback, setShortcutFeedback] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const { counts, sessions, settings, hooks } = snapshot;
  const hooksActive = hooks.claudeInstalled && hooks.antigravityInstalled;
  const degradedAdapters = useMemo(
    () =>
      Object.values(snapshot.adapterHealth ?? {}).filter((h) => h.status === 'degraded'),
    [snapshot.adapterHealth],
  );

  const mood: OrbMood =
    counts.waiting > 0
      ? 'waiting'
      : counts.review > 0
        ? 'review'
        : counts.running > 0
          ? 'running'
          : 'idle';

  const filtered = useMemo(() => {
    return sessions.filter((s) => {
      if (providerFilter !== 'all' && s.provider !== providerFilter) return false;
      if (surfaceFilter !== 'all' && s.surface !== surfaceFilter) return false;
      if (!matchesDeckSearch(s, searchQuery)) return false;
      return true;
    });
  }, [sessions, providerFilter, surfaceFilter, searchQuery]);

  const waitingList = useMemo(
    () => filtered.filter((s) => s.phase === 'WAITING_ACTION').sort(sortLongestWaitingFirst),
    [filtered],
  );
  const reviewList = useMemo(
    () => filtered.filter((s) => s.phase === 'READY_REVIEW').sort(sortLongestWaitingFirst),
    [filtered],
  );
  const runningList = useMemo(
    () => filtered.filter((s) => s.phase === 'RUNNING').sort(compareByTurnStart),
    [filtered],
  );
  const idleList = useMemo(
    () => filtered.filter((s) => s.phase === 'IDLE').slice(0, 24),
    [filtered],
  );
  const hasUrgent = waitingList.length > 0 || reviewList.length > 0;
  const quickJumpList = useMemo(
    () => buildQuickJumpList(waitingList, reviewList, runningList, viewMode),
    [waitingList, reviewList, runningList, viewMode],
  );
  const shortcutIndexById = useMemo(() => {
    const map = new Map<string, number>();
    quickJumpList.forEach((s, idx) => {
      map.set(s.id, idx + 1);
    });
    return map;
  }, [quickJumpList]);
  const groupedActive = useMemo(() => {
    const active =
      viewMode === 'all' || !hasUrgent
        ? [...waitingList, ...reviewList, ...runningList]
        : [...waitingList, ...reviewList];
    return groupSessionsByProject(active);
  }, [viewMode, hasUrgent, waitingList, reviewList, runningList]);

  useEffect(() => {
    if (snapshot.deckVisible === false) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toUpperCase() ?? '';
      const isTypingTarget =
        tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(target?.isContentEditable);
      const cmd = resolveDeckKeyCommand({
        key: e.key,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        altKey: e.altKey,
        isComposing: e.isComposing,
        isTypingTarget,
        searchQuery,
        quickJumpIds: quickJumpList.map((s) => s.id),
      });
      if (!cmd) return;
      if (cmd.type === 'focus_search') {
        e.preventDefault();
        searchInputRef.current?.focus();
      } else if (cmd.type === 'clear_search') {
        e.preventDefault();
        setSearchQuery('');
        searchInputRef.current?.blur();
      } else if (cmd.type === 'jump') {
        e.preventDefault();
        onFocusWindow(cmd.sessionId);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [snapshot.deckVisible, searchQuery, quickJumpList, onFocusWindow]);

  const handleShortcutClick = () => {
    onCreateShortcut();
    setShortcutFeedback(true);
    setTimeout(() => setShortcutFeedback(false), 2200);
  };

  return (
    <div className="deck-shell">
      <div className="deck-ambient" data-mood={mood} />

      {/* Custom Frameless Window Header & Telemetry Masthead */}
      <header className="app-drag flex items-center justify-between gap-4 px-6 h-14 border-b border-white/[0.08] bg-[#070a0f]/75 backdrop-blur-xl shrink-0">
        <div className="flex items-center gap-3">
          <NeuralOrb mood={mood} size={26} paused={snapshot.deckVisible === false} />
          <h1 className="m-0 text-[1.125rem] font-semibold tracking-tight text-[#f3f5f8]">
            Agent Nexus
          </h1>
          <span className="text-[0.8125rem] text-[#98a6ba] pl-1">
            终端与桌面 AI 任务总控舱
          </span>
        </div>

        <div className="app-no-drag flex items-center gap-2">
          {/* Two-way Sound Profile Switch: Desk (subtle chime) vs Away (Claude Alarm05) */}
          <div
            role="tablist"
            aria-label="提醒声音模式"
            className="inline-flex p-0.5 rounded-lg bg-white/[0.05] border border-white/[0.09]"
          >
            <button
              type="button"
              role="tab"
              aria-selected={
                settings.soundEnabled && !settings.dndEnabled && settings.soundProfile === 'desk'
              }
              onClick={() =>
                onUpdateSettings({
                  soundEnabled: true,
                  dndEnabled: false,
                  soundProfile: 'desk',
                })
              }
              className={
                settings.soundEnabled && !settings.dndEnabled && settings.soundProfile === 'desk'
                  ? 'inline-flex items-center gap-1.5 px-3 py-1 rounded-md text-[0.8125rem] font-medium bg-[#38bdf8]/20 text-[#f3f5f8]'
                  : 'inline-flex items-center gap-1.5 px-3 py-1 rounded-md text-[0.8125rem] text-[#98a6ba] hover:text-[#f3f5f8]'
              }
              title="坐在电脑前使用：仅播放柔和双音和弦，不播报长语音"
            >
              <Headphones className="w-3.5 h-3.5 text-[#38bdf8]" aria-hidden="true" />
              <span>人在桌前</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={
                settings.soundEnabled && !settings.dndEnabled && settings.soundProfile === 'away'
              }
              onClick={() =>
                onUpdateSettings({
                  soundEnabled: true,
                  dndEnabled: false,
                  soundProfile: 'away',
                })
              }
              className={
                settings.soundEnabled && !settings.dndEnabled && settings.soundProfile === 'away'
                  ? 'inline-flex items-center gap-1.5 px-3 py-1 rounded-md text-[0.8125rem] font-medium bg-[#f59e0b]/25 text-[#fde68a]'
                  : 'inline-flex items-center gap-1.5 px-3 py-1 rounded-md text-[0.8125rem] text-[#98a6ba] hover:text-[#f3f5f8]'
              }
              title="离开座位使用：Claude 同款 Alarm05 响亮闹铃"
            >
              <Volume2 className="w-3.5 h-3.5 text-[#fbbf24]" aria-hidden="true" />
              <span>离席响铃</span>
            </button>
          </div>

          <ToggleSwitch
            checked={settings.dndEnabled || !settings.soundEnabled}
            onChange={(muted) =>
              onUpdateSettings({
                dndEnabled: muted,
                soundEnabled: muted ? false : true,
              })
            }
            icon={<BellOff className="w-3.5 h-3.5 text-[#fbbf24]" aria-hidden="true" />}
            label="静音勿扰"
          />
          <ToggleSwitch
            checked={hooksActive}
            onChange={(next) => onToggleHooks(next)}
            icon={<Zap className="w-3.5 h-3.5 text-[#38bdf8]" aria-hidden="true" />}
            label={hooksActive ? '毫秒推送已挂载' : '挂载实时推送'}
          />

          <button
            type="button"
            onClick={handleShortcutClick}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-[0.8125rem] text-[#98a6ba] hover:text-[#f3f5f8] hover:bg-white/[0.06]"
            title="发送快捷方式到桌面"
          >
            <Link2 className="w-3.5 h-3.5" aria-hidden="true" />
            <span>{shortcutFeedback ? '已生成快捷方式' : '桌面图标'}</span>
          </button>

          <div className="h-4 w-px bg-white/[0.1] mx-1" aria-hidden="true" />

          <button
            type="button"
            onClick={() => onWindowControl('minimize')}
            className="inline-flex items-center justify-center w-8 h-8 rounded-lg text-[#98a6ba] hover:text-[#f3f5f8] hover:bg-white/[0.08]"
            aria-label="最小化"
          >
            <Minus className="w-4 h-4" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => onWindowControl('maximize')}
            className="inline-flex items-center justify-center w-8 h-8 rounded-lg text-[#98a6ba] hover:text-[#f3f5f8] hover:bg-white/[0.08]"
            aria-label="最大化或还原"
          >
            <Square className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => onWindowControl('close')}
            className="inline-flex items-center justify-center w-8 h-8 rounded-lg text-[#98a6ba] hover:text-white hover:bg-red-500/80"
            aria-label="收起至系统托盘"
            title="隐藏到托盘继续守护"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>
      </header>

      {/* Toolbar: Live Status Summary + Connected Segmented Filter Controls */}
      <div className="flex flex-wrap items-center justify-between gap-4 px-6 py-3.5 border-b border-white/[0.06] shrink-0">
        <div className="flex items-center gap-6 text-[0.9375rem] tabular-nums">
          <div className="flex items-center gap-2">
            <span className="w-2 h-2 rounded-full bg-[#f59e0b]" aria-hidden="true" />
            <span className="text-[#98a6ba]">待你操作</span>
            <strong className="font-semibold text-[#f3f5f8]">{counts.waiting}</strong>
          </div>
          <div className="flex items-center gap-2">
            <span className="w-2 h-2 rounded-full bg-[#10b981]" aria-hidden="true" />
            <span className="text-[#98a6ba]">已完成待阅</span>
            <strong className="font-semibold text-[#f3f5f8]">{counts.review}</strong>
          </div>
          <div className="flex items-center gap-2">
            <span className="w-2 h-2 rounded-full bg-[#38bdf8]" aria-hidden="true" />
            <span className="text-[#98a6ba]">运行中</span>
            <strong className="font-semibold text-[#f3f5f8]">{counts.running}</strong>
          </div>
          <div className="h-4 w-px bg-white/[0.08] hidden sm:block" aria-hidden="true" />
          <QuotaStrip
            quotas={snapshot.quotas}
            nowMs={nowMs}
            onRefresh={() => onRefreshQuotas?.()}
          />
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {/* Focus Mode: Triage ("需要我" noise reduction) vs Full View */}
          <div
            role="tablist"
            aria-label="视图降噪模式"
            className="inline-flex p-0.5 rounded-lg bg-white/[0.045] border border-white/[0.07]"
          >
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'triage'}
              onClick={() => setViewMode('triage')}
              className={
                viewMode === 'triage'
                  ? 'px-3 py-1 rounded-md text-[0.8125rem] font-medium bg-[#38bdf8]/20 text-[#f3f5f8]'
                  : 'px-3 py-1 rounded-md text-[0.8125rem] text-[#98a6ba] hover:text-[#f3f5f8]'
              }
            >
              需要我 ({waitingList.length + reviewList.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'all'}
              onClick={() => setViewMode('all')}
              className={
                viewMode === 'all'
                  ? 'px-3 py-1 rounded-md text-[0.8125rem] font-medium bg-white/[0.12] text-[#f3f5f8]'
                  : 'px-3 py-1 rounded-md text-[0.8125rem] text-[#98a6ba] hover:text-[#f3f5f8]'
              }
            >
              全部会话
            </button>
          </div>

          {/* Segmented Provider Tabs */}
          <div
            role="tablist"
            aria-label="按工具筛选"
            className="inline-flex p-0.5 rounded-lg bg-white/[0.045] border border-white/[0.07]"
          >
            {(
              [
                ['all', '全部工具'],
                ['antigravity', 'Antigravity'],
                ['claude', 'Claude'],
                ['codex', 'Codex'],
              ] as const
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                role="tab"
                aria-selected={providerFilter === val}
                onClick={() => setProviderFilter(val)}
                className={
                  providerFilter === val
                    ? 'px-3 py-1 rounded-md text-[0.8125rem] font-medium bg-white/[0.12] text-[#f3f5f8]'
                    : 'px-3 py-1 rounded-md text-[0.8125rem] text-[#98a6ba] hover:text-[#f3f5f8]'
                }
              >
                {label}
              </button>
            ))}
          </div>

          {/* Segmented Surface Tabs */}
          <div
            role="tablist"
            aria-label="按运行载体筛选"
            className="inline-flex p-0.5 rounded-lg bg-white/[0.045] border border-white/[0.07]"
          >
            {(
              [
                ['all', '全部载体'],
                ['terminal', '终端'],
                ['desktop', '桌面 App'],
                ['ide', 'IDE'],
              ] as const
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                role="tab"
                aria-selected={surfaceFilter === val}
                onClick={() => setSurfaceFilter(val)}
                className={
                  surfaceFilter === val
                    ? 'px-2.5 py-1 rounded-md text-[0.8125rem] font-medium bg-white/[0.12] text-[#f3f5f8]'
                    : 'px-2.5 py-1 rounded-md text-[0.8125rem] text-[#98a6ba] hover:text-[#f3f5f8]'
                }
              >
                {label}
              </button>
            ))}
          </div>

          {/* Search Input (/ shortcut) */}
          <div className="relative inline-flex items-center">
            <Search
              className="w-3.5 h-3.5 text-[#98a6ba] absolute left-2.5 pointer-events-none"
              aria-hidden="true"
            />
            <input
              ref={searchInputRef}
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="搜索任务… (/)"
              aria-label="搜索任务"
              className="w-40 focus:w-52 transition-all pl-8 pr-6 py-1 rounded-lg text-[0.8125rem] bg-white/[0.045] border border-white/[0.09] text-[#f3f5f8] placeholder:text-[#64748b] focus:border-[#38bdf8]/50 focus:outline-none"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label="清除搜索"
                className="absolute right-1.5 inline-flex items-center justify-center w-4 h-4 rounded text-[#98a6ba] hover:text-[#f3f5f8]"
              >
                <X className="w-3 h-3" aria-hidden="true" />
              </button>
            )}
          </div>

          <button
            type="button"
            aria-pressed={groupByProject}
            onClick={() => setGroupByProject((prev) => !prev)}
            className={
              groupByProject
                ? 'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[0.8125rem] font-medium bg-[#38bdf8]/20 text-[#f3f5f8] border border-[#38bdf8]/40'
                : 'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[0.8125rem] text-[#98a6ba] bg-white/[0.045] border border-white/[0.07] hover:text-[#f3f5f8]'
            }
          >
            <FolderKanban className="w-3.5 h-3.5" aria-hidden="true" />
            <span>按项目分组</span>
          </button>

          {counts.review > 0 && (
            <button
              type="button"
              onClick={onAcknowledgeAll}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[0.8125rem] font-medium text-[#f3f5f8] bg-white/[0.07] hover:bg-white/[0.12]"
            >
              <CheckCheck className="w-3.5 h-3.5 text-[#34d399]" aria-hidden="true" />
              <span>全部已阅</span>
            </button>
          )}
        </div>
      </div>

      {/* Main Workspace Scroll Stage */}
      <main className="flex-1 overflow-y-auto px-6 py-6 space-y-8">
        {degradedAdapters.length > 0 && (
          <div
            role="alert"
            className="flex flex-col gap-1 px-4 py-2.5 rounded-xl bg-[#f59e0b]/12 border border-[#f59e0b]/40 text-[0.875rem] text-[#fde68a]"
          >
            <div className="flex items-center gap-2 font-medium">
              <AlertTriangle className="w-4 h-4 shrink-0 text-[#fbbf24]" aria-hidden="true" />
              <span>数据源降级告警（可能存在上游格式变更或读取异常）</span>
            </div>
            <ul className="m-0 pl-6 space-y-0.5 text-[0.8125rem] text-[#fde68a]/90">
              {degradedAdapters.map((h) => (
                <li key={h.provider}>
                  <strong>{PROVIDER_DISPLAY_NAMES[h.provider]}</strong>：
                  {h.degradedReason || '会话数据解析异常，请检查版本兼容性'}
                </li>
              ))}
            </ul>
          </div>
        )}

        {focusNotice && (
          <div
            role="status"
            className="flex items-center justify-between gap-3 px-4 py-2.5 rounded-xl bg-[#f59e0b]/12 border border-[#f59e0b]/35 text-[0.875rem] text-[#fde68a]"
          >
            <div className="flex items-center gap-2 min-w-0">
              <AlertTriangle className="w-4 h-4 shrink-0 text-[#fbbf24]" aria-hidden="true" />
              <span className="truncate">{focusNotice}</span>
            </div>
            {onDismissFocusNotice && (
              <button
                type="button"
                onClick={onDismissFocusNotice}
                className="inline-flex items-center justify-center w-6 h-6 rounded-md text-[#fde68a]/80 hover:text-white hover:bg-white/[0.08]"
                aria-label="关闭提示"
              >
                <X className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            )}
          </div>
        )}

        {waitingList.length === 0 && reviewList.length === 0 && runningList.length === 0 && (
          <section className="py-14 flex flex-col items-center justify-center text-center">
            <Sparkles className="w-8 h-8 text-[#38bdf8] mb-3 opacity-80" aria-hidden="true" />
            <h2 className="m-0 text-[1.0625rem] font-semibold text-[#f3f5f8]">
              当前没有阻塞或待查看的活跃任务
            </h2>
            <p className="m-0 mt-1.5 text-[0.9375rem] text-[#98a6ba] max-w-[52ch]">
              你可以在任意终端或桌面 App 照常并行开展工作，一旦出现权限询问、选项确认或执行完成，悬浮灵动岛与本面板会第一时间提醒你。
            </p>
          </section>
        )}

        {groupByProject && groupedActive.length > 0 && (
          <div className="space-y-6">
            {groupedActive.map((group) => (
              <section key={group.projectName} className="space-y-3">
                <h2 className="m-0 flex items-center gap-2 text-[1.0625rem] font-semibold text-[#f3f5f8]">
                  <FolderKanban className="w-4 h-4 text-[#38bdf8]" aria-hidden="true" />
                  <span>{group.projectName}</span>
                  <span className="text-[0.8125rem] font-normal text-[#98a6ba]">
                    ({group.sessions.length})
                  </span>
                </h2>
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                  {group.sessions.map((s) => (
                    <SessionCard
                      key={s.id}
                      session={s}
                      nowMs={nowMs}
                      shortcutKey={shortcutIndexById.get(s.id)}
                      onFocusWindow={onFocusWindow}
                      onAcknowledge={onAcknowledge}
                    />
                  ))}
                </div>
              </section>
            ))}
          </div>
        )}

        {!groupByProject && waitingList.length > 0 && (
          <section className="space-y-3.5">
            <h2 className="m-0 text-[1.0625rem] font-semibold text-[#fbbf24]">
              等待你决策与确认 ({waitingList.length})
            </h2>
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              {waitingList.map((s) => (
                <SessionCard
                  key={s.id}
                  session={s}
                  nowMs={nowMs}
                  shortcutKey={shortcutIndexById.get(s.id)}
                  onFocusWindow={onFocusWindow}
                  onAcknowledge={onAcknowledge}
                />
              ))}
            </div>
          </section>
        )}

        {!groupByProject && reviewList.length > 0 && (
          <section className="space-y-3.5">
            <h2 className="m-0 text-[1.0625rem] font-semibold text-[#34d399]">
              已完成，待查看结果 ({reviewList.length})
            </h2>
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              {reviewList.map((s) => (
                <SessionCard
                  key={s.id}
                  session={s}
                  nowMs={nowMs}
                  shortcutKey={shortcutIndexById.get(s.id)}
                  onFocusWindow={onFocusWindow}
                  onAcknowledge={onAcknowledge}
                />
              ))}
            </div>
          </section>
        )}

        {!groupByProject && runningList.length > 0 && viewMode === 'all' && (
          <section className="space-y-3.5">
            <h2 className="m-0 text-[1.0625rem] font-semibold text-[#38bdf8]">
              正在思考与执行 ({runningList.length})
            </h2>
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
              {runningList.map((s) => (
                <SessionCard
                  key={s.id}
                  session={s}
                  nowMs={nowMs}
                  shortcutKey={shortcutIndexById.get(s.id)}
                  onFocusWindow={onFocusWindow}
                  onAcknowledge={onAcknowledge}
                />
              ))}
            </div>
          </section>
        )}

        {runningList.length > 0 && viewMode === 'triage' && (!groupByProject || hasUrgent) && (
          <details className="history-disclosure" open={!hasUrgent}>
            <summary>
              <ChevronRight className="chevron-icon w-4 h-4 shrink-0" aria-hidden="true" />
              <span className="text-[#38bdf8]">正在后台运行 ({runningList.length})</span>
            </summary>
            <div className="pt-4 grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
              {runningList.map((s) => (
                <SessionCard
                  key={s.id}
                  session={s}
                  nowMs={nowMs}
                  shortcutKey={shortcutIndexById.get(s.id)}
                  onFocusWindow={onFocusWindow}
                  onAcknowledge={onAcknowledge}
                />
              ))}
            </div>
          </details>
        )}

        {idleList.length > 0 && (
          <details className="history-disclosure">
            <summary>
              <ChevronRight className="chevron-icon w-4 h-4 shrink-0" aria-hidden="true" />
              <span>近期已归档与静默会话 ({idleList.length})</span>
            </summary>
            <div className="pt-4 grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3.5">
              {idleList.map((s) => (
                <SessionCard
                  key={s.id}
                  session={s}
                  nowMs={nowMs}
                  onFocusWindow={onFocusWindow}
                  onAcknowledge={onAcknowledge}
                />
              ))}
            </div>
          </details>
        )}
      </main>
    </div>
  );
};
