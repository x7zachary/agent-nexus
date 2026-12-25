import { motion } from 'framer-motion';
import {
  AlertTriangle,
  ArrowUpRight,
  BellOff,
  Check,
  CheckCircle2,
  Headphones,
  LayoutGrid,
  Minus,
  RotateCw,
  Volume2,
  X,
} from 'lucide-react';
import React, { useEffect, useRef } from 'react';
import {
  isSurfacedUrgent,
  type DashboardSnapshot,
  type HudDragPhase,
  type NexusSettings,
  type ProviderKind,
  type SurfaceKind,
} from '../../shared/types';
import { SHORT_PROVIDER_LABELS, getHudQuotaReadings } from '../../shared/hudQuota';
import { stripPermissionPrefix } from '../../shared/toolRequest';
import { NeuralOrb, type OrbMood } from '../components/NeuralOrb';
import { describeBackgroundWork } from '../components/SessionCard';

const PROVIDER_LABELS: Record<ProviderKind, string> = {
  antigravity: 'Antigravity',
  claude: 'Claude',
  codex: 'Codex',
};

/** The desktop app is the usual place to work in, so only the other ones are spelled out. */
const SURFACE_SUFFIXES: Record<SurfaceKind, string> = {
  desktop: '',
  terminal: ' 终端',
  ide: ' IDE',
};

function quotaToneClass(pct: number, isStale: boolean): string {
  if (pct < 15) return 'font-semibold text-[#fb7185]';
  if (pct < 30) return 'font-medium text-[#fbbf24]';
  return isStale ? '' : 'text-[#f3f5f8]';
}

export const HUD_DRAG_THRESHOLD_PX = 5;

export function isPointerDragGesture(
  startX: number,
  startY: number,
  endX: number,
  endY: number,
): boolean {
  return Math.hypot(endX - startX, endY - startY) >= HUD_DRAG_THRESHOLD_PX;
}

export interface MiniOrbDragCallbacks {
  onDrag: (phase: HudDragPhase, dx: number, dy: number) => void;
  onExpand: () => void;
}

export function createMiniOrbDragSession(callbacks: MiniOrbDragCallbacks) {
  let activePointerId: number | null = null;
  let startX = 0;
  let startY = 0;
  let dragging = false;

  return {
    pointerDown(pointerId: number, button: number, screenX: number, screenY: number): boolean {
      if (button !== 0) {
        return false;
      }
      activePointerId = pointerId;
      startX = screenX;
      startY = screenY;
      dragging = false;
      return true;
    },
    pointerMove(pointerId: number, screenX: number, screenY: number): void {
      if (activePointerId !== pointerId) {
        return;
      }
      const dx = screenX - startX;
      const dy = screenY - startY;
      if (!dragging && isPointerDragGesture(startX, startY, screenX, screenY)) {
        dragging = true;
        callbacks.onDrag('start', 0, 0);
      }
      if (dragging) {
        callbacks.onDrag('move', dx, dy);
      }
    },
    pointerUp(pointerId: number, screenX: number, screenY: number): void {
      if (activePointerId !== pointerId) {
        return;
      }
      const wasDragging = dragging;
      const dx = screenX - startX;
      const dy = screenY - startY;
      activePointerId = null;
      dragging = false;
      if (wasDragging) {
        callbacks.onDrag('end', dx, dy);
      } else {
        callbacks.onExpand();
      }
    },
    pointerCancel(pointerId: number, screenX: number, screenY: number): void {
      if (activePointerId !== pointerId) {
        return;
      }
      const wasDragging = dragging;
      const dx = screenX - startX;
      const dy = screenY - startY;
      activePointerId = null;
      dragging = false;
      if (wasDragging) {
        callbacks.onDrag('end', dx, dy);
      }
    },
  };
}

export interface HudPillViewProps {
  snapshot: DashboardSnapshot;
  onFocusWindow: (sessionId: string) => void;
  onAcknowledge: (sessionId: string) => void;
  onUpdateSettings: (patch: Partial<NexusSettings>) => void;
  onOpenDeck: () => void;
  onToggleDeck?: () => void;
  focusNotice?: string | null;
}

export const HudPillView: React.FC<HudPillViewProps> = ({
  snapshot,
  onFocusWindow,
  onAcknowledge,
  onUpdateSettings,
  onOpenDeck,
  onToggleDeck,
  focusNotice,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const { counts, sessions, settings } = snapshot;
  const isMinimized = Boolean(settings.hudMinimized) && !Boolean(snapshot.hudAutoExpanded);
  const deckExpanded = Boolean(snapshot.deckVisible);

  const onUpdateSettingsRef = useRef(onUpdateSettings);
  onUpdateSettingsRef.current = onUpdateSettings;

  const dragSessionRef = useRef<ReturnType<typeof createMiniOrbDragSession> | null>(null);
  if (!dragSessionRef.current) {
    dragSessionRef.current = createMiniOrbDragSession({
      onDrag: (phase, dx, dy) => {
        void window.nexusApi?.dragHud(phase, dx, dy);
      },
      onExpand: () => {
        onUpdateSettingsRef.current({ hudMinimized: false });
      },
    });
  }

  const mood: OrbMood =
    counts.waiting > 0
      ? 'waiting'
      : counts.review > 0
        ? 'review'
        : counts.running > 0
          ? 'running'
          : 'idle';

  const urgentCount = settings.dndEnabled ? 0 : counts.waiting + counts.review;

  const allUrgentSessions = settings.dndEnabled ? [] : sessions.filter(isSurfacedUrgent);
  const urgentSessions = allUrgentSessions.slice(0, 3);
  const overflowUrgentSessions = allUrgentSessions.slice(3);
  const overflowUrgentCount = overflowUrgentSessions.length;
  const overflowWaitingCount = overflowUrgentSessions.filter(
    (s) => s.phase === 'WAITING_ACTION',
  ).length;
  const overflowLabel = [
    { count: overflowWaitingCount, noun: '待办' },
    { count: overflowUrgentCount - overflowWaitingCount, noun: '待阅' },
  ]
    .filter(({ count }) => count > 0)
    .map(({ count, noun }) => `+${count} 项${noun}`)
    .join(' ');

  const quotaReadings = getHudQuotaReadings(snapshot.quotas);

  const compactBrand =
    settings.dndEnabled || counts.waiting + counts.review + counts.running >= 10;

  useEffect(() => {
    if (isMinimized) {
      return;
    }
    const el = containerRef.current;
    if (!el) return;

    const syncHeight = () => {
      const rect = el.getBoundingClientRect();
      const targetHeight = Math.ceil(rect.height);
      void window.nexusApi?.setHudHeight(targetHeight);
    };

    syncHeight();
    const observer = new ResizeObserver(syncHeight);
    observer.observe(el);
    return () => observer.disconnect();
  }, [isMinimized, urgentSessions.length, overflowUrgentCount, settings.dndEnabled]);

  const handleMouseEnter = () => {
    void window.nexusApi?.setHudHover(true);
  };

  const handleMouseLeave = () => {
    void window.nexusApi?.setHudHover(false);
  };

  if (isMinimized) {
    return (
      <div
        ref={containerRef}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
        className="fixed inset-x-0 bottom-0 w-full"
      >
        <div className="hud-glass rounded-[8px] overflow-hidden" data-mood={mood}>
          <button
            type="button"
            onPointerDown={(e) => {
              const accepted = dragSessionRef.current?.pointerDown(
                e.pointerId,
                e.button,
                e.screenX,
                e.screenY,
              );
              if (accepted) {
                try {
                  e.currentTarget.setPointerCapture(e.pointerId);
                } catch {
                  // Ignore pointer capture errors in synthetic test environments
                }
              }
            }}
            onPointerMove={(e) => {
              dragSessionRef.current?.pointerMove(e.pointerId, e.screenX, e.screenY);
            }}
            onPointerUp={(e) => {
              try {
                if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                  e.currentTarget.releasePointerCapture(e.pointerId);
                }
              } catch {
                // Ignore pointer capture release errors
              }
              dragSessionRef.current?.pointerUp(e.pointerId, e.screenX, e.screenY);
            }}
            onPointerCancel={(e) => {
              dragSessionRef.current?.pointerCancel(e.pointerId, e.screenX, e.screenY);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onUpdateSettings({ hudMinimized: false });
              }
            }}
            className="app-no-drag w-full h-[42px] flex items-center justify-center gap-1.5 px-2 cursor-pointer hover:bg-white/[0.06]"
            aria-label={
              urgentCount > 0 ? `展开灵动岛（${urgentCount} 项待处理）` : '展开灵动岛'
            }
          >
            <NeuralOrb mood={mood} size={20} />
            {urgentCount > 0 && (
              <span
                className={
                  counts.waiting > 0
                    ? 'text-[0.75rem] font-semibold tabular-nums text-[#fbbf24]'
                    : 'text-[0.75rem] font-semibold tabular-nums text-[#34d399]'
                }
              >
                {urgentCount}
              </span>
            )}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      className="fixed inset-x-0 bottom-0 w-full"
    >
      <div className="hud-glass rounded-[8px] overflow-hidden" data-mood={mood}>
        {/* Auto-expanding urgent drawer (grows upwards above capsule) */}
        {urgentSessions.length > 0 && (
          <div className="app-no-drag overflow-hidden border-b border-white/[0.08]">
            <motion.div
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
              className="divide-y divide-white/[0.06]"
            >
              {urgentSessions.map((item) => {
                const isWait = item.phase === 'WAITING_ACTION';
                return (
                  <div
                    key={item.id}
                    onClick={() => onFocusWindow(item.id)}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onFocusWindow(item.id);
                      }
                    }}
                    className="flex items-center justify-between gap-2.5 px-3.5 py-2.5 cursor-pointer hover:bg-white/[0.06]"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 text-[0.8125rem]">
                        {isWait ? (
                          <AlertTriangle
                            className="w-3.5 h-3.5 shrink-0 text-[#fbbf24]"
                            aria-hidden="true"
                          />
                        ) : (
                          <CheckCircle2
                            className="w-3.5 h-3.5 shrink-0 text-[#34d399]"
                            aria-hidden="true"
                          />
                        )}
                        <span className="font-semibold text-[#f3f5f8] truncate">
                          {item.projectName}
                        </span>
                        <span className="text-[#98a6ba] shrink-0">
                          · {PROVIDER_LABELS[item.provider]}
                          {SURFACE_SUFFIXES[item.surface]}
                        </span>
                      </div>
                      <p
                        className={
                          isWait
                            ? 'm-0 mt-0.5 text-[0.8125rem] leading-snug text-[#c9d3e0] break-words line-clamp-2'
                            : 'm-0 mt-0.5 text-[0.8125rem] text-[#98a6ba] truncate'
                        }
                      >
                        {isWait
                          ? stripPermissionPrefix(item.pendingActionText ?? '') ||
                            '等待你点击确认或选择'
                          : [
                              describeBackgroundWork(item.backgroundTaskCount),
                              item.previewText || item.title,
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                      </p>
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onAcknowledge(item.id);
                        }}
                        className="inline-flex items-center justify-center w-7 h-7 rounded-md text-[#98a6ba] hover:text-[#f3f5f8] hover:bg-white/[0.08]"
                        aria-label={isWait ? '忽略本次' : '标为已阅'}
                      >
                        {isWait ? (
                          <X className="w-3.5 h-3.5" aria-hidden="true" />
                        ) : (
                          <Check className="w-3.5 h-3.5" aria-hidden="true" />
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onFocusWindow(item.id);
                        }}
                        className={
                          isWait
                            ? 'inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[0.8125rem] font-semibold bg-[#f59e0b] text-[#070a0f] hover:bg-[#fbbf24]'
                            : 'inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[0.8125rem] font-semibold bg-[#10b981] text-[#070a0f] hover:bg-[#34d399]'
                        }
                      >
                        <span>{isWait ? '处理' : '查看'}</span>
                        <ArrowUpRight className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                );
              })}
              {overflowUrgentCount > 0 && (
                <button
                  type="button"
                  onClick={() => (onToggleDeck ?? onOpenDeck)()}
                  className="w-full flex items-center justify-between px-3.5 py-2 text-[0.75rem] font-medium text-[#98a6ba] hover:text-[#f3f5f8] hover:bg-white/[0.06] cursor-pointer"
                >
                  <span>{overflowLabel} · 展开指挥舱</span>
                  <ArrowUpRight className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              )}
            </motion.div>
          </div>
        )}

        {focusNotice && (
          <div
            role="status"
            className="app-no-drag flex items-start gap-1.5 px-3.5 py-2 border-b border-white/[0.08] bg-[#f59e0b]/12 text-[0.75rem] leading-snug text-[#fde68a]"
          >
            <AlertTriangle
              className="w-3.5 h-3.5 mt-px shrink-0 text-[#fbbf24]"
              aria-hidden="true"
            />
            <span className="min-w-0 break-words">{focusNotice}</span>
          </div>
        )}

        {/* What each tool has left, on its own line because the capsule has no room for it. Always a
            single line: with two tools there is no room for the age, which the dimmed color still
            tells, and a reset that does not fit wraps out of sight. */}
        {quotaReadings.length > 0 && (
          <div className="app-drag flex items-center justify-between gap-x-0.5 px-3 py-1.5 border-b border-white/[0.06] text-[0.8125rem] tabular-nums whitespace-nowrap">
            {quotaReadings.map(({ provider, label, remainingPct, resetText, ageText }) => (
              <span
                key={provider}
                role="img"
                aria-label={`${SHORT_PROVIDER_LABELS[provider]} ${label} 额度剩余 ${remainingPct}%${resetText ? `，${resetText} 重置` : ''}${ageText ? `（${ageText}）` : ''}`}
                className="flex flex-wrap gap-x-1.5 h-5 leading-5 min-w-min overflow-hidden text-[#98a6ba]"
              >
                <span>
                  {SHORT_PROVIDER_LABELS[provider]}{' '}
                  <span className={quotaToneClass(remainingPct, Boolean(ageText))}>
                    {label} {remainingPct}%
                  </span>
                </span>
                {resetText && (
                  <span className="inline-flex items-center gap-x-0.5">
                    <RotateCw size={11} aria-hidden="true" />
                    {resetText}
                  </span>
                )}
                {ageText && quotaReadings.length === 1 && <span>· {ageText.replace(' ', '')}</span>}
              </span>
            ))}
          </div>
        )}

        {/* Bottom compact draggable capsule strip */}
        <div
          className={
            compactBrand
              ? 'app-drag flex items-center justify-between gap-1 px-2 h-[52px]'
              : 'app-drag flex items-center justify-between gap-1.5 px-2.5 h-[52px]'
          }
        >
          <div className="flex items-center gap-2 min-w-0 shrink-0">
            <NeuralOrb mood={mood} size={20} />
            {!compactBrand && (
              <span className="text-[0.875rem] font-semibold tracking-tight text-[#f3f5f8]">
                Nexus
              </span>
            )}
          </div>

          <div
            className={
              compactBrand
                ? 'flex items-center gap-1 text-[0.75rem] tabular-nums whitespace-nowrap'
                : 'flex items-center gap-2 text-[0.8125rem] tabular-nums whitespace-nowrap'
            }
          >
            <span
              className={
                counts.waiting > 0 ? 'font-semibold text-[#fbbf24]' : 'text-[#98a6ba]'
              }
            >
              待办 {counts.waiting}
            </span>
            <span
              className={
                counts.review > 0 ? 'font-semibold text-[#34d399]' : 'text-[#98a6ba]'
              }
            >
              待阅 {counts.review}
            </span>
            <span
              className={
                counts.running > 0 ? 'font-medium text-[#38bdf8]' : 'text-[#98a6ba]'
              }
            >
              运行 {counts.running}
            </span>
            {settings.dndEnabled && (
              <BellOff className="w-3.5 h-3.5 shrink-0 text-[#98a6ba]" aria-label="勿扰已开启" />
            )}
          </div>

          <div className="app-no-drag flex items-center gap-0.5 shrink-0 whitespace-nowrap">
            <button
              type="button"
              onClick={() =>
                onUpdateSettings({
                  soundEnabled: true,
                  dndEnabled: false,
                  soundProfile: settings.soundProfile === 'away' ? 'desk' : 'away',
                })
              }
              className={
                settings.soundProfile === 'away' && !settings.dndEnabled && settings.soundEnabled
                  ? `inline-flex items-center gap-1 ${compactBrand ? 'px-1 text-[0.75rem]' : 'px-1.5 text-[0.8125rem]'} py-1 rounded-lg font-medium bg-[#f59e0b]/20 text-[#fbbf24] hover:bg-[#f59e0b]/30`
                  : `inline-flex items-center gap-1 ${compactBrand ? 'px-1 text-[0.75rem]' : 'px-1.5 text-[0.8125rem]'} py-1 rounded-lg text-[#98a6ba] hover:text-[#f3f5f8] hover:bg-white/[0.08]`
              }
              aria-label={
                settings.soundProfile === 'away'
                  ? '切换为人在桌前柔和轻音'
                  : '切换为离席响铃'
              }
            >
              {settings.soundProfile === 'away' ? (
                <>
                  <Volume2 className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>离席</span>
                </>
              ) : (
                <>
                  <Headphones className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>在席</span>
                </>
              )}
            </button>

            <button
              type="button"
              onClick={() => onUpdateSettings({ hudMinimized: true })}
              className={`inline-flex items-center justify-center ${compactBrand ? 'w-6 h-6' : 'w-7 h-7'} rounded-lg text-[#98a6ba] hover:text-[#f3f5f8] hover:bg-white/[0.08]`}
              aria-label="最小化灵动岛"
            >
              <Minus className="w-3.5 h-3.5" aria-hidden="true" />
            </button>

            <button
              type="button"
              aria-pressed={deckExpanded}
              onClick={() => (onToggleDeck ?? onOpenDeck)()}
              className={
                deckExpanded
                  ? `inline-flex items-center justify-center ${compactBrand ? 'w-6 h-6' : 'w-7 h-7'} rounded-lg bg-[#38bdf8]/20 text-[#38bdf8] hover:bg-[#38bdf8]/30`
                  : `inline-flex items-center justify-center ${compactBrand ? 'w-6 h-6' : 'w-7 h-7'} rounded-lg text-[#98a6ba] hover:text-[#f3f5f8] hover:bg-white/[0.08]`
              }
              aria-label={deckExpanded ? '收起 AI 指挥舱' : '打开全尺寸 AI 指挥舱'}
            >
              <LayoutGrid className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
