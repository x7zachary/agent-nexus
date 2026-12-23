import type { AgentSession } from '../../shared/types';

export interface SessionJumpPlan {
  /** Opens one exact session; whether it worked can be checked by reading the visible session's ID. */
  sessionDeepLink?: string;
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
      sessionDeepLink: session.hostSessionId
        ? `claude://code/continue?session=${encodeURIComponent(session.hostSessionId)}`
        : undefined,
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

export function didSessionJumpSucceed(
  session: AgentSession,
  protocolOpened: boolean,
  res: { focused: boolean; selectedItem: boolean; selectionPath?: string },
): boolean {
  // Antigravity Desktop handles all projects inside a single multi-conversation shell window:
  // activating the window onto an unrelated chat without selecting the target conversation is a miss
  // and must trigger optimistic-ack rollback so the notification is never silently swallowed.
  // The same holds for Claude Desktop.
  if (
    session.surface === 'desktop' &&
    ((session.provider === 'antigravity' && session.rawId) || session.provider === 'claude')
  ) {
    return res.focused && res.selectedItem;
  }
  return protocolOpened || res.focused;
}
