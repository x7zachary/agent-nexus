import {
  AlertTriangle,
  AppWindow,
  ArrowUpRight,
  Check,
  CheckCircle2,
  Code2,
  Cpu,
  GitFork,
  Loader2,
  Terminal,
} from 'lucide-react';
import React from 'react';
import { formatToolName } from '../../shared/toolRequest';
import type { AgentSession, ProviderKind, SurfaceKind, WaitReasonKind } from '../../shared/types';
import { formatContextTokens } from './QuotaStrip';

const PROVIDER_NAMES: Record<ProviderKind, string> = {
  antigravity: 'Antigravity',
  claude: 'Claude',
  codex: 'Codex',
};

const SURFACE_NAMES: Record<SurfaceKind, string> = {
  terminal: '终端',
  desktop: '桌面 App',
  ide: 'IDE',
};

const WAIT_REASON_LABELS: Record<WaitReasonKind, string> = {
  permission: '请求执行确认',
  question: '等待你做选择',
  plan_review: '方案待你审阅',
  elicitation: '等待输入确认',
};

export function formatRelativeElapsed(targetMs: number, nowMs: number): string {
  const diffSec = Math.max(0, Math.floor((nowMs - targetMs) / 1000));
  if (diffSec < 60) {
    return `${diffSec}s`;
  }
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  if (mins < 60) {
    return `${mins}m ${String(secs).padStart(2, '0')}s`;
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hours}h ${remMins}m`;
}

export function describeBackgroundWork(taskCount: number | undefined): string | undefined {
  if (!taskCount) {
    return undefined;
  }
  return taskCount === 1 ? '后台仍在跑' : `${taskCount} 个后台任务仍在跑`;
}

/** Shorter titles than this can open a preview by coincidence. */
const MIN_REPEATED_LENGTH = 8;

function toComparable(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]/gu, '');
}

/** Sessions without a title of their own borrow the project name or the first prompt. */
function addsInformation(title: string, projectName: string, previewText: string): boolean {
  const own = toComparable(title);
  const preview = toComparable(previewText);
  return (
    own !== toComparable(projectName) &&
    own !== preview &&
    !(own.length >= MIN_REPEATED_LENGTH && preview.startsWith(own))
  );
}

function SurfaceIcon({ surface }: { surface: SurfaceKind }) {
  if (surface === 'desktop') {
    return <AppWindow className="w-4 h-4 shrink-0 text-[#98a6ba]" aria-hidden="true" />;
  }
  if (surface === 'ide') {
    return <Code2 className="w-4 h-4 shrink-0 text-[#98a6ba]" aria-hidden="true" />;
  }
  return <Terminal className="w-4 h-4 shrink-0 text-[#98a6ba]" aria-hidden="true" />;
}

export interface SessionCardProps {
  session: AgentSession;
  nowMs: number;
  shortcutKey?: number;
  onFocusWindow: (sessionId: string) => void;
  onAcknowledge: (sessionId: string) => void;
}

export const SessionCard: React.FC<SessionCardProps> = ({
  session,
  nowMs,
  shortcutKey,
  onFocusWindow,
  onAcknowledge,
}) => {
  const isWaiting = session.phase === 'WAITING_ACTION';
  const isReview = session.phase === 'READY_REVIEW';
  const isRunning = session.phase === 'RUNNING';

  const backgroundText = describeBackgroundWork(session.backgroundTaskCount);
  const statusText = isWaiting
    ? session.snoozedUntilMs !== undefined
      ? '已跳转，仍在等你'
      : session.waitReason
        ? WAIT_REASON_LABELS[session.waitReason]
        : '等待你确认'
    : isReview
      ? backgroundText
        ? `本轮已停，${backgroundText}`
        : '已完成，待看结果'
      : isRunning
        ? backgroundText ??
          (session.activeTool
            ? `正在执行 ${formatToolName(session.activeTool)}`
            : '正在思考与生成')
        : '已处理';

  const timerBaseMs =
    isWaiting || isReview
      ? session.unreadSinceMs || session.updatedAtMs
      : isRunning
        ? session.turnStartedAtMs ?? session.startedAtMs
        : session.updatedAtMs;

  const previewText = isWaiting ? '' : session.previewText;
  const showTitle = addsInformation(session.title, session.projectName, previewText);

  return (
    <article className="session-surface flex flex-col gap-3" data-phase={session.phase}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h3 className="m-0 text-[1.0625rem] font-semibold leading-snug text-[#f3f5f8] truncate">
            <button
              type="button"
              onClick={() => onFocusWindow(session.id)}
              className="text-left hover:text-[#38bdf8] truncate max-w-full bg-transparent border-0 p-0 font-semibold"
              title="点击直接跳转至该任务窗口"
            >
              {session.projectName}
            </button>
          </h3>

          <div className="mt-1 flex items-center gap-2 text-[0.8125rem] text-[#98a6ba] whitespace-nowrap overflow-hidden">
            <SurfaceIcon surface={session.surface} />
            <span>
              {PROVIDER_NAMES[session.provider]} {SURFACE_NAMES[session.surface]}
            </span>
            {session.subagentCount > 0 && (
              <>
                <span aria-hidden="true">·</span>
                <span className="inline-flex items-center gap-1 text-[#38bdf8]">
                  <GitFork className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>{session.subagentCount} 子任务</span>
                </span>
              </>
            )}
            {typeof session.contextTokens === 'number' && session.contextTokens > 0 && (
              <>
                <span aria-hidden="true">·</span>
                <span
                  className={
                    session.contextTokens >= 300_000
                      ? 'font-code font-semibold text-[#fb7185]'
                      : session.contextTokens >= 180_000
                        ? 'font-code font-medium text-[#fbbf24]'
                        : 'font-code text-[#98a6ba]'
                  }
                  title={
                    session.contextTokens >= 300_000
                      ? '单轮上下文过重 (≥300k)，建议执行 /compact 或新开干净会话'
                      : session.contextTokens >= 180_000
                        ? '单轮上下文偏高 (≥180k)，留意推理质量退化'
                        : '最近一轮 Prompt 上下文体积'
                  }
                >
                  Ctx {formatContextTokens(session.contextTokens)}
                </span>
              </>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2 min-w-0 max-w-[55%] text-[0.8125rem] whitespace-nowrap">
          {isWaiting && (
            <span className="inline-flex items-center gap-1.5 min-w-0 font-medium text-[#fbbf24]">
              <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span className="truncate">{statusText}</span>
            </span>
          )}
          {isReview && (
            <span className="inline-flex items-center gap-1.5 min-w-0 font-medium text-[#34d399]">
              <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span className="truncate">{statusText}</span>
            </span>
          )}
          {isRunning && (
            <span className="inline-flex items-center gap-1.5 min-w-0 font-medium text-[#38bdf8]">
              <Loader2 className="w-4 h-4 shrink-0 animate-spin" aria-hidden="true" />
              <span className="truncate">{statusText}</span>
            </span>
          )}
          {session.phase === 'IDLE' && (
            <span className="inline-flex items-center gap-1.5 min-w-0 text-[#98a6ba]">
              <Cpu className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate">{statusText}</span>
            </span>
          )}
          <span className="font-code shrink-0 text-[#98a6ba] pl-1">
            {formatRelativeElapsed(timerBaseMs, nowMs)}
          </span>
        </div>
      </div>

      {showTitle && (
        <p className="m-0 text-[0.9375rem] leading-snug text-[#c9d3e0] truncate">{session.title}</p>
      )}

      {isWaiting && session.pendingActionText && (
        <div className="pl-3 py-2 pr-3 bg-white/[0.038] border-l-2 border-[#f59e0b] rounded-r-lg">
          <p className="m-0 font-code text-[0.8125rem] leading-relaxed text-[#fde68a] break-all line-clamp-2">
            {session.pendingActionText}
          </p>
        </div>
      )}

      {previewText && (
        <p className="m-0 text-[0.9375rem] leading-relaxed text-[#98a6ba] line-clamp-2">
          {previewText}
        </p>
      )}

      <div className="mt-auto flex items-center justify-between gap-3 pt-1">
        <span className="font-code text-[0.8125rem] text-[#98a6ba] truncate max-w-[55%]">
          {session.cwd || PROVIDER_NAMES[session.provider]}
        </span>

        <div className="flex items-center gap-2 shrink-0">
          {(isWaiting || isReview) && (
            <button
              type="button"
              onClick={() => onAcknowledge(session.id)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[0.8125rem] font-medium text-[#98a6ba] hover:text-[#f3f5f8] hover:bg-white/[0.06]"
            >
              <Check className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{isWaiting ? '忽略本次' : '标为已阅'}</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => onFocusWindow(session.id)}
            className={
              isWaiting
                ? 'inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-[0.8125rem] font-semibold bg-[#f59e0b] text-[#070a0f] hover:bg-[#fbbf24]'
                : isReview
                  ? 'inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-[0.8125rem] font-semibold bg-[#10b981] text-[#070a0f] hover:bg-[#34d399]'
                  : 'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[0.8125rem] font-medium bg-white/[0.06] text-[#f3f5f8] hover:bg-white/[0.11]'
            }
          >
            {typeof shortcutKey === 'number' && shortcutKey >= 1 && shortcutKey <= 9 && (
              <kbd className="inline-flex items-center justify-center min-w-[1.2rem] px-1 py-0.5 rounded bg-black/25 text-[0.75rem] leading-none font-code">
                {shortcutKey}
              </kbd>
            )}
            <span>{isWaiting ? '去处理' : isReview ? '看结果' : '唤起窗口'}</span>
            <ArrowUpRight className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>
    </article>
  );
};
