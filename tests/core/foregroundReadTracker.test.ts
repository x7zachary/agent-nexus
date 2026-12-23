import { describe, expect, it } from 'vitest';
import {
  ForegroundReadTracker,
  needsForegroundCheck,
  resolveForegroundSession,
} from '../../src/main/core/foregroundReadTracker';
import type { AgentSession } from '../../src/shared/types';

const T0 = 1_000_000;
const HOST_ID = 'local_11111111-1111-4111-8111-111111111111';

function makeSession(overrides: Partial<AgentSession> = {}): AgentSession {
  return {
    id: 'claude:s1',
    rawId: 's1',
    hostSessionId: HOST_ID,
    provider: 'claude',
    surface: 'desktop',
    projectName: 'demo',
    cwd: 'D:\\Work\\demo',
    title: 'Task',
    phase: 'READY_REVIEW',
    previewText: '',
    subagentCount: 0,
    startedAtMs: T0,
    updatedAtMs: T0,
    unreadSinceMs: T0,
    ...overrides,
  };
}

/** Looks at the screen once a second from one moment to another. */
function watch(
  tracker: ForegroundReadTracker,
  fromMs: number,
  toMs: number,
  options: { sessionId?: string | null; lastInputAtMs?: (atMs: number) => number } = {},
): void {
  for (let atMs = fromMs; atMs <= toMs; atMs += 1000) {
    tracker.observe({
      atMs,
      sessionId: options.sessionId === undefined ? 'claude:s1' : options.sessionId,
      lastInputAtMs: options.lastInputAtMs ? options.lastInputAtMs(atMs) : atMs,
    });
  }
}

describe('reading a finished session by looking at it', () => {
  it('counts after a few seconds on screen', () => {
    const tracker = new ForegroundReadTracker();
    watch(tracker, T0 + 5000, T0 + 7000);
    expect(tracker.hasBeenRead(makeSession(), T0 + 7000)).toBe(false);
    watch(tracker, T0 + 8000, T0 + 8000);
    expect(tracker.hasBeenRead(makeSession(), T0 + 8000)).toBe(true);
  });

  it('starts over when the user looked at something else in between', () => {
    const tracker = new ForegroundReadTracker();
    watch(tracker, T0 + 1000, T0 + 3000);
    watch(tracker, T0 + 4000, T0 + 4000, { sessionId: null });
    watch(tracker, T0 + 5000, T0 + 6000);
    expect(tracker.hasBeenRead(makeSession(), T0 + 6000)).toBe(false);
    watch(tracker, T0 + 7000, T0 + 8000);
    expect(tracker.hasBeenRead(makeSession(), T0 + 8000)).toBe(true);
  });

  it('needs a sign of life after the session finished, so an empty chair reads nothing', () => {
    const tracker = new ForegroundReadTracker();
    watch(tracker, T0 - 5000, T0 + 60_000, { lastInputAtMs: () => T0 - 6000 });
    expect(tracker.hasBeenRead(makeSession(), T0 + 60_000)).toBe(false);
  });

  it('never applies to an open prompt, to other sessions or to outdated observations', () => {
    const tracker = new ForegroundReadTracker();
    watch(tracker, T0 + 1000, T0 + 9000);
    expect(tracker.hasBeenRead(makeSession({ phase: 'WAITING_ACTION' }), T0 + 9000)).toBe(false);
    expect(tracker.hasBeenRead(makeSession({ id: 'claude:s2' }), T0 + 9000)).toBe(false);
    expect(tracker.hasBeenRead(makeSession(), T0 + 20_000)).toBe(false);
  });
});

describe('watching a session while it finishes', () => {
  it('is recognised only when someone is at the desk with that session in front', () => {
    const present = new ForegroundReadTracker();
    watch(present, T0, T0 + 2000);
    expect(present.isBeingWatched('claude:s1', T0 + 2000)).toBe(true);
    expect(present.isBeingWatched('claude:s2', T0 + 2000)).toBe(false);

    const away = new ForegroundReadTracker();
    watch(away, T0, T0 + 2000, { lastInputAtMs: () => T0 - 20_000 });
    expect(away.isBeingWatched('claude:s1', T0 + 2000)).toBe(false);

    const passing = new ForegroundReadTracker();
    watch(passing, T0 + 2000, T0 + 2000);
    expect(passing.isBeingWatched('claude:s1', T0 + 2000)).toBe(false);
  });
});

describe('matching the screen to a session', () => {
  const agy = makeSession({
    id: 'antigravity:c1',
    rawId: 'c1',
    provider: 'antigravity',
    hostSessionId: undefined,
  });

  it('goes by conversation ID, not by title', () => {
    const twin = makeSession({ id: 'claude:s2', rawId: 's2', hostSessionId: 'local_2' });
    const all = [twin, makeSession(), agy];
    expect(resolveForegroundSession(all, { provider: 'claude', activeId: HOST_ID })?.id).toBe('claude:s1');
    expect(resolveForegroundSession(all, { provider: 'antigravity', activeId: 'c1' })?.id).toBe('antigravity:c1');
    expect(resolveForegroundSession(all, { provider: 'claude', activeId: 'none' })).toBeUndefined();
    expect(resolveForegroundSession(all, { provider: '', activeId: '' })).toBeUndefined();
  });

  it('looks at the screen only when something can come of it', () => {
    expect(needsForegroundCheck(makeSession(), false)).toBe(true);
    expect(needsForegroundCheck(agy, false)).toBe(true);
    expect(needsForegroundCheck(makeSession({ phase: 'RUNNING' }), false)).toBe(false);
    expect(needsForegroundCheck(makeSession({ phase: 'RUNNING' }), true)).toBe(true);
    expect(needsForegroundCheck(makeSession({ phase: 'WAITING_ACTION' }), false)).toBe(false);
    expect(needsForegroundCheck(makeSession({ phase: 'WAITING_ACTION', snoozedUntilMs: 5 }), false)).toBe(true);
    // No way to tell which session these show
    expect(needsForegroundCheck(makeSession({ surface: 'terminal' }), false)).toBe(false);
    expect(needsForegroundCheck(makeSession({ hostSessionId: undefined }), false)).toBe(false);
    expect(needsForegroundCheck(makeSession({ provider: 'codex' }), false)).toBe(false);
  });
});
