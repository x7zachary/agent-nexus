import { RefreshCw } from 'lucide-react';
import React from 'react';
import {
  DEFAULT_PROVIDER_QUOTAS,
  type ProviderKind,
  type ProviderQuota,
  type ProviderQuotasMap,
  type QuotaWindow,
} from '../../shared/types';

export function formatContextTokens(tokens: number): string {
  const safe = Math.max(0, Math.round(tokens));
  if (safe >= 1_000_000) {
    return `${(safe / 1_000_000).toFixed(1)}M`;
  }
  if (safe >= 1_000) {
    return `${Math.round(safe / 1_000)}k`;
  }
  return `${safe}`;
}

export function formatResetCountdown(resetsAtMs: number, nowMs: number): string {
  const diffMs = Math.max(0, resetsAtMs - nowMs);
  const totalMins = Math.max(1, Math.ceil(diffMs / 60_000));
  if (totalMins < 60) {
    return `${totalMins}m`;
  }
  const totalHours = Math.floor(totalMins / 60);
  const remMins = totalMins % 60;
  if (totalHours < 24) {
    return remMins > 0 ? `${totalHours}h ${remMins}m` : `${totalHours}h`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

/** Readings only change while a tool is in use, so older ones need to say when they were taken. */
const STALE_READING_MS = 30 * 60_000;

export function formatDataAge(ageMs: number): string {
  const mins = Math.max(0, Math.floor(ageMs / 60_000));
  if (mins < 60) {
    return `${mins} 分钟前`;
  }
  const hours = Math.floor(mins / 60);
  return hours < 24 ? `${hours} 小时前` : `${Math.floor(hours / 24)} 天前`;
}

const SHORT_PROVIDER_LABELS: Record<ProviderKind, string> = {
  antigravity: 'AGY',
  claude: 'Claude',
  codex: 'Codex',
};

const UNAVAILABLE_HINTS: Record<ProviderKind, string> = {
  antigravity: '待刷新',
  claude: '待CLI刷新',
  codex: '无快照',
};

const REFRESH_HINTS: Record<ProviderKind, string> = {
  antigravity: '点击右侧刷新按钮可更新',
  claude: '在终端运行一轮 Claude Code 可刷新',
  codex: '运行一轮 Codex 可刷新',
};

function windowToneClass(pct: number, isStale: boolean): string {
  if (pct < 15) {
    return 'font-semibold text-[#fb7185]';
  }
  if (pct < 30) {
    return 'font-medium text-[#fbbf24]';
  }
  return isStale ? 'text-[#98a6ba]' : 'text-[#f3f5f8]';
}

function getReadingAgeMs(quota: ProviderQuota, nowMs: number): number | undefined {
  return typeof quota.updatedAtMs === 'number' && (quota.fiveHour || quota.weekly)
    ? Math.max(0, nowMs - quota.updatedAtMs)
    : undefined;
}

function pillSurfaceClass(quota: ProviderQuota): string {
  const minPct = Math.min(
    quota.fiveHour?.remainingPct ?? 100,
    quota.weekly?.remainingPct ?? 100,
  );
  if ((quota.fiveHour || quota.weekly) && minPct < 15) {
    return 'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[0.8125rem] bg-[#fb7185]/[0.09] border border-[#fb7185]/40';
  }
  if ((quota.fiveHour || quota.weekly) && minPct < 30) {
    return 'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[0.8125rem] bg-[#f59e0b]/[0.08] border border-[#f59e0b]/30';
  }
  return 'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[0.8125rem] bg-white/[0.035] border border-white/[0.07]';
}

function buildQuotaTooltip(quota: ProviderQuota, nowMs: number): string {
  const lines: string[] = [];
  const ageMs = getReadingAgeMs(quota, nowMs);
  const isOld = ageMs !== undefined && ageMs > STALE_READING_MS;
  const resetWindows = [quota.fiveHour, quota.weekly].filter((w) => w?.resetPassed);
  if (ageMs !== undefined) {
    const readAt = new Date(quota.updatedAtMs!).toLocaleString('zh-CN', {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
    lines.push(`数据时间：${readAt}（${formatDataAge(ageMs)}）`);
  }
  if (quota.detailsText) {
    lines.push(
      isOld || resetWindows.length > 0 ? `当时读数：${quota.detailsText}` : quota.detailsText,
    );
  }
  for (const w of resetWindows) {
    lines.push(`${w!.label} 窗口在读数之后已重置，当前余量未知`);
  }
  const winNotes: string[] = [];
  for (const w of [quota.fiveHour, quota.weekly]) {
    if (w && typeof w.resetsAtMs === 'number' && w.resetsAtMs > nowMs) {
      winNotes.push(`${w.label} 重置倒计时: ${formatResetCountdown(w.resetsAtMs, nowMs)}`);
    }
  }
  if (winNotes.length > 0) {
    lines.push(winNotes.join(' · '));
  }
  if (isOld || resetWindows.length > 0) {
    lines.push(REFRESH_HINTS[quota.provider]);
  }
  if (quota.status === 'stale') {
    lines.push('上次缓存快照（刚才刷新未连通）');
  } else if (!quota.fiveHour && !quota.weekly && quota.status !== 'ok') {
    if (quota.provider === 'claude') {
      lines.push('在终端运行一轮 Claude Code 后自动同步 5h / 7d 订阅余量');
    } else if (quota.provider === 'antigravity') {
      lines.push('点击右侧刷新按钮调用 agy usage --json 获取当前配额');
    } else {
      lines.push('最近 Codex 会话中无订阅限额字段');
    }
  }
  return lines.join('\n');
}

function WindowSegment({
  win,
  nowMs,
  showCountdown,
  isStale,
}: {
  win: QuotaWindow;
  nowMs: number;
  showCountdown: boolean;
  isStale: boolean;
}) {
  if (win.resetPassed) {
    return <span className="text-[#98a6ba]">{win.label} 未知</span>;
  }
  const countdown =
    showCountdown && typeof win.resetsAtMs === 'number' && win.resetsAtMs > nowMs
      ? formatResetCountdown(win.resetsAtMs, nowMs)
      : '';
  return (
    <span className={windowToneClass(win.remainingPct, isStale)}>
      {win.label} {win.remainingPct}%
      {countdown ? <span className="text-[#98a6ba] font-normal"> ({countdown})</span> : null}
    </span>
  );
}

export interface QuotaStripProps {
  quotas?: ProviderQuotasMap;
  nowMs: number;
  onRefresh: () => void;
}

export const QuotaStrip: React.FC<QuotaStripProps> = ({ quotas, nowMs, onRefresh }) => {
  const resolved = quotas ?? DEFAULT_PROVIDER_QUOTAS;
  const anyLoading =
    resolved.antigravity.status === 'loading' ||
    resolved.claude.status === 'loading' ||
    resolved.codex.status === 'loading';

  return (
    <div className="flex flex-wrap items-center gap-2 tabular-nums">
      {(['antigravity', 'claude', 'codex'] as const).map((provider) => {
        const q = resolved[provider] ?? DEFAULT_PROVIDER_QUOTAS[provider];
        const hasNumbers = Boolean(q.fiveHour || q.weekly);
        const ageMs = getReadingAgeMs(q, nowMs);
        const isStale = ageMs !== undefined && ageMs > STALE_READING_MS;
        return (
          <div
            key={provider}
            className={pillSurfaceClass(q)}
            data-stale={isStale}
            title={buildQuotaTooltip(q, nowMs)}
          >
            <span className="font-medium text-[#98a6ba]">{SHORT_PROVIDER_LABELS[provider]}</span>
            {hasNumbers ? (
              <span className="inline-flex items-center gap-1.5 font-code">
                {q.fiveHour && (
                  <WindowSegment
                    win={q.fiveHour}
                    nowMs={nowMs}
                    showCountdown={q.fiveHour.remainingPct < 85}
                    isStale={isStale}
                  />
                )}
                {q.fiveHour && q.weekly && (
                  <span className="text-[#64748b]" aria-hidden="true">
                    ·
                  </span>
                )}
                {q.weekly && (
                  <WindowSegment
                    win={q.weekly}
                    nowMs={nowMs}
                    showCountdown={!q.fiveHour && q.weekly.remainingPct < 85}
                    isStale={isStale}
                  />
                )}
              </span>
            ) : q.status === 'ok' && q.summaryLabel ? (
              <span className="text-[#98a6ba]">{q.summaryLabel}</span>
            ) : (
              <span className="text-[#64748b]">
                {q.status === 'loading' ? '刷新中…' : UNAVAILABLE_HINTS[provider]}
              </span>
            )}
            {isStale && (
              <span className="text-[0.75rem] text-[#98a6ba]">· {formatDataAge(ageMs)}</span>
            )}
          </div>
        );
      })}

      <button
        type="button"
        onClick={onRefresh}
        aria-label="刷新配额余量"
        title="立即刷新配额余量"
        className="inline-flex items-center justify-center min-w-7 min-h-7 px-1.5 rounded-lg text-[#98a6ba] hover:text-[#f3f5f8] hover:bg-white/[0.08] border border-white/[0.07]"
      >
        <RefreshCw
          className={anyLoading ? 'w-3.5 h-3.5 animate-spin text-[#38bdf8]' : 'w-3.5 h-3.5'}
          aria-hidden="true"
        />
      </button>
    </div>
  );
};
