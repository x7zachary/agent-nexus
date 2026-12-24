import type { AgentSession } from '../../shared/types';
import { didSessionJumpSucceed, resolveSessionJumpPlan } from './deepLinkResolver';
import type { FocusResult, FocusTarget } from './win32Bridge';

const POLL_INTERVAL_MS = 120;
/** How long a running app gets to switch pages after a link, or after a click in its sidebar. */
const SWITCH_TIMEOUT_MS = 1500;
const CLICK_TIMEOUT_MS = 800;
/** An app that has no window yet needs longer to show one. */
const WAKE_TIMEOUT_MS = 4000;

export interface SessionJumpDeps {
  focus: (target: FocusTarget) => Promise<FocusResult>;
  openExternal: (url: string) => Promise<void>;
  wait: (ms: number) => Promise<void>;
  nowMs: () => number;
  /** True once the user has asked for another jump, so this one must stop moving windows. */
  isSuperseded: () => boolean;
}

export interface SessionJumpResult {
  outcome: 'arrived' | 'missed' | 'superseded';
  last: FocusResult;
}

function normalizeTitle(title: string): string {
  return title.trim().toLowerCase();
}

export async function jumpToSession(
  session: AgentSession,
  knownSessions: AgentSession[],
  deps: SessionJumpDeps,
): Promise<SessionJumpResult> {
  const plan = resolveSessionJumpPlan(session);
  const isClaudeDesktop = session.provider === 'claude' && session.surface === 'desktop';
  const titleIsUnique = !knownSessions.some(
    (other) =>
      other.id !== session.id &&
      other.provider === session.provider &&
      other.surface === session.surface &&
      normalizeTitle(other.title) === normalizeTitle(session.title),
  );
  const target: FocusTarget = {
    pid: session.pid,
    rawId: session.rawId,
    hostSessionId: session.hostSessionId,
    provider: session.provider,
    surface: session.surface,
    projectName: session.projectName,
    cwd: session.cwd,
    title: session.title,
    // Claude rows can only be told apart by title, so never pick one of several equal ones
    uiaTargetTitle: isClaudeDesktop && !titleIsUnique ? undefined : plan.uiaTargetTitle,
  };

  if (plan.sessionDeepLink) {
    return jumpBySessionLink(plan.sessionDeepLink, target, titleIsUnique, deps);
  }

  const tryOpen = async (url: string, settleMs: number): Promise<boolean> => {
    try {
      await deps.openExternal(url);
      await deps.wait(settleMs);
      return true;
    } catch {
      return false;
    }
  };

  let protocolOpened = false;
  if (plan.primaryDeepLink) {
    protocolOpened = await tryOpen(plan.primaryDeepLink, 110);
  }
  let last = await deps.focus(target);
  // Only when no window exists at all (hidden to the tray): wake it without spawning a new project window
  if (!last.focused && plan.wakeDeepLink && (await tryOpen(plan.wakeDeepLink, 220))) {
    protocolOpened = true;
    last = await deps.focus(target);
  }
  return {
    outcome: didSessionJumpSucceed(session, protocolOpened, last) ? 'arrived' : 'missed',
    last,
  };
}

async function jumpBySessionLink(
  link: string,
  target: FocusTarget,
  titleIsUnique: boolean,
  deps: SessionJumpDeps,
): Promise<SessionJumpResult> {
  let last = await deps.focus({ ...target, activeOnly: true });
  if (last.selectedItem) {
    return { outcome: 'arrived', last };
  }
  let canReadVisibleSession = Boolean(last.activeId);
  // The address names only the session in the main pane. One that is open beside it or in a window of
  // its own shows up in the window title alone, which several sessions can share.
  const titleProvesArrival = titleIsUnique || !last.titleShown;

  const waitUntilVisible = async (
    timeoutMs: number,
  ): Promise<'arrived' | 'missed' | 'superseded'> => {
    const deadlineMs = deps.nowMs() + timeoutMs;
    while (deps.nowMs() < deadlineMs) {
      await deps.wait(POLL_INTERVAL_MS);
      if (deps.isSuperseded()) {
        return 'superseded';
      }
      last = await deps.focus({ ...target, activeOnly: true, selectOnly: true });
      canReadVisibleSession = canReadVisibleSession || Boolean(last.activeId);
      if (last.selectedItem || (titleProvesArrival && last.titleShown)) {
        return 'arrived';
      }
    }
    return 'missed';
  };

  let linkOpened = false;
  try {
    await deps.openExternal(link);
    linkOpened = true;
  } catch {
    // No handler registered for the link: the sidebar is the only way left
  }
  if (linkOpened) {
    const viaLink = await waitUntilVisible(last.focused ? SWITCH_TIMEOUT_MS : WAKE_TIMEOUT_MS);
    if (viaLink !== 'missed') {
      return { outcome: viaLink, last };
    }
  }

  if (!titleIsUnique) {
    return { outcome: 'missed', last };
  }
  const clicked = await deps.focus(target);
  if (clicked.selectedItem) {
    const viaTitle = await waitUntilVisible(CLICK_TIMEOUT_MS);
    last = clicked;
    if (viaTitle !== 'missed') {
      return { outcome: viaTitle, last };
    }
  }
  // Nothing on screen says which session is showing: rely on the exact link or the only matching row
  const plausible = !canReadVisibleSession && clicked.focused && (linkOpened || clicked.selectedItem);
  return { outcome: plausible ? 'arrived' : 'missed', last: clicked };
}
