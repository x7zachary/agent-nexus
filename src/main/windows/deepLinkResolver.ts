import type { AgentSession } from '../../shared/types';

export interface SessionJumpPlan {
  primaryDeepLink?: string;
  wakeDeepLink?: string;
  uiaTargetTitle?: string;
  useWin32TabOrItemSelect: boolean;
}

export function resolveSessionJumpPlan(session: AgentSession): SessionJumpPlan {
  if (session.provider === 'codex' && session.surface === 'desktop') {
    return {
      primaryDeepLink: session.rawId
        ? `codex://threads/${encodeURIComponent(session.rawId)}`
        : 'codex://',
      uiaTargetTitle: session.title,
      useWin32TabOrItemSelect: true,
    };
  }

  if (session.provider === 'antigravity' && session.surface === 'desktop') {
    return {
      wakeDeepLink: 'antigravity://focus',
      uiaTargetTitle: session.title,
      useWin32TabOrItemSelect: true,
    };
  }

  if (session.provider === 'claude' && session.surface === 'desktop') {
    return {
      wakeDeepLink: 'claude://',
      uiaTargetTitle: session.title,
      useWin32TabOrItemSelect: true,
    };
  }

  return {
    uiaTargetTitle: session.title,
    useWin32TabOrItemSelect: true,
  };
}
