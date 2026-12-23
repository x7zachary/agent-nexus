import type { AgentSession, ProviderKind } from '../../shared/types';

/** How long a finished session has to be on screen before it counts as read. */
const READ_DWELL_MS = 3000;
/** Completions are held back for about two seconds, so that is all there is to observe before one. */
const WATCH_DWELL_MS = 1500;
/** Without any input for this long, nobody can be assumed to be looking. */
const PRESENT_IDLE_MS = 15_000;
const OBSERVATION_VALID_MS = 2500;
const MAX_OBSERVATION_GAP_MS = 4000;

export interface ScreenObservation {
  atMs: number;
  /** The session in the foreground window, or null when it shows none that is being watched for. */
  sessionId: string | null;
  lastInputAtMs: number;
}

export interface ForegroundConversation {
  provider: ProviderKind | '';
  activeId: string;
}

function getOnScreenId(session: AgentSession): string | undefined {
  if (session.surface !== 'desktop') {
    return undefined;
  }
  if (session.provider === 'claude') {
    return session.hostSessionId;
  }
  return session.provider === 'antigravity' ? session.rawId : undefined;
}

export function resolveForegroundSession(
  sessions: AgentSession[],
  shown: ForegroundConversation,
): AgentSession | undefined {
  if (!shown.provider || !shown.activeId) {
    return undefined;
  }
  return sessions.find(
    (s) => s.provider === shown.provider && getOnScreenId(s) === shown.activeId,
  );
}

/** Reading the screen costs the other app something, so do it only while the answer matters. */
export function needsForegroundCheck(session: AgentSession, isSettlingReview: boolean): boolean {
  return (
    getOnScreenId(session) !== undefined &&
    (isSettlingReview ||
      session.phase === 'READY_REVIEW' ||
      (session.phase === 'WAITING_ACTION' && session.snoozedUntilMs !== undefined))
  );
}

/** Works out from successive looks at the foreground window which sessions the user has seen. */
export class ForegroundReadTracker {
  private current: (ScreenObservation & { sessionId: string; sinceMs: number }) | null = null;

  public observe(observation: ScreenObservation): void {
    const { sessionId, atMs } = observation;
    if (sessionId === null) {
      this.current = null;
      return;
    }
    const prev = this.current;
    const continues =
      prev?.sessionId === sessionId && atMs - prev.atMs <= MAX_OBSERVATION_GAP_MS;
    this.current = { ...observation, sessionId, sinceMs: continues ? prev.sinceMs : atMs };
  }

  private getCurrent(sessionId: string, nowMs: number) {
    const current = this.current;
    return current?.sessionId === sessionId && nowMs - current.atMs <= OBSERVATION_VALID_MS
      ? current
      : null;
  }

  /** Someone is at the desk with this session in front of them. */
  public isBeingWatched(sessionId: string, nowMs: number): boolean {
    const current = this.getCurrent(sessionId, nowMs);
    return Boolean(
      current &&
        nowMs - current.sinceMs >= WATCH_DWELL_MS &&
        nowMs - current.lastInputAtMs <= PRESENT_IDLE_MS,
    );
  }

  /** The finished session has been on screen for a while, with the user active since it finished. */
  public hasBeenRead(session: AgentSession, nowMs: number): boolean {
    const current = this.getCurrent(session.id, nowMs);
    const finishedAtMs = session.unreadSinceMs ?? 0;
    return Boolean(
      current &&
        session.phase === 'READY_REVIEW' &&
        nowMs - Math.max(current.sinceMs, finishedAtMs) >= READ_DWELL_MS &&
        current.lastInputAtMs >= finishedAtMs,
    );
  }
}
