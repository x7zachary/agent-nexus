import { isSurfacedUrgent, type AgentSession } from '../shared/types';

export const FOCUS_NOTICE_MS = 6000;

export function describeFocusMiss(session: AgentSession | undefined): string {
  if (!session) {
    return '未能切到该会话，请手动切换';
  }
  const kept = isSurfacedUrgent(session) ? '提醒已保留，' : '';
  return `未能切到「${session.projectName}」的会话，${kept}请手动切换`;
}
