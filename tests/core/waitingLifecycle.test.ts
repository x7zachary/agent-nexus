import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { StateStore, WAITING_REMINDER_MS } from '../../src/main/core/stateStore';
import type { AgentSession } from '../../src/shared/types';

const tempDirs: string[] = [];
const ID = 'claude:w1';
const T0 = 1_000_000;

function createStore(): StateStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-nexus-wait-'));
  tempDirs.push(dir);
  const store = new StateStore(path.join(dir, 'nexus-state.json'));
  store.ingestSnapshot('claude', [], true, T0);
  return store;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeSession(overrides: Partial<AgentSession> = {}): AgentSession {
  return {
    id: ID,
    rawId: 'w1',
    provider: 'claude',
    surface: 'desktop',
    projectName: 'demo',
    cwd: 'D:\\Work\\demo',
    title: 'Refactor order book',
    phase: 'RUNNING',
    previewText: 'Working',
    subagentCount: 0,
    startedAtMs: T0,
    updatedAtMs: T0,
    ...overrides,
  };
}

/** What the disk adapter reports for one specific permission prompt, identified by when it started. */
function waitingSince(startedAtMs: number, text = '等待授权 Bash: npm test'): AgentSession {
  return makeSession({
    phase: 'WAITING_ACTION',
    waitReason: 'permission',
    pendingActionText: text,
    turnMarker: `wait:${startedAtMs}`,
    updatedAtMs: startedAtMs,
  });
}

function poll(store: StateStore, session: AgentSession, nowMs: number) {
  return store.ingestSnapshot('claude', [session], false, nowMs);
}

describe('a waiting session the user already jumped to', () => {
  it('stays counted as waiting while the prompt is still open', () => {
    const store = createStore();
    poll(store, waitingSince(T0 + 1000), T0 + 1000);

    store.snoozeWaiting(ID, T0 + 5000);
    const alerts = poll(store, waitingSince(T0 + 1000), T0 + 6000);

    expect(alerts).toHaveLength(0);
    expect(store.getSessionById(ID)?.phase).toBe('WAITING_ACTION');
    expect(store.getSessionById(ID)?.snoozedUntilMs).toBe(T0 + 5000 + WAITING_REMINDER_MS);
  });

  it('is raised again once the reminder is due and the prompt is still open', () => {
    const store = createStore();
    poll(store, waitingSince(T0 + 1000), T0 + 1000);
    store.snoozeWaiting(ID, T0 + 5000);
    poll(store, waitingSince(T0 + 1000), T0 + 6000);

    const due = T0 + 5000 + WAITING_REMINDER_MS;
    const alerts = poll(store, waitingSince(T0 + 1000), due);

    expect(alerts).toHaveLength(1);
    expect(alerts[0].phase).toBe('WAITING_ACTION');
    expect(store.getSessionById(ID)?.snoozedUntilMs).toBeUndefined();
    // One reminder per jump: it stays on screen but does not ring on every poll
    expect(poll(store, waitingSince(T0 + 1000), due + 300)).toHaveLength(0);
  });

  it('forgets the snooze once the prompt is answered', () => {
    const store = createStore();
    poll(store, waitingSince(T0 + 1000), T0 + 1000);
    store.snoozeWaiting(ID, T0 + 5000);

    poll(store, makeSession({ phase: 'RUNNING', updatedAtMs: T0 + 8000 }), T0 + 8000);
    expect(store.getSessionById(ID)?.phase).toBe('RUNNING');

    const alerts = poll(store, waitingSince(T0 + 12_000), T0 + 12_000);
    expect(alerts).toHaveLength(1);
    expect(store.getSessionById(ID)?.snoozedUntilMs).toBeUndefined();
  });

  it('surfaces a second prompt that replaces the first one without a visible running state', () => {
    const store = createStore();
    poll(store, waitingSince(T0 + 1000), T0 + 1000);
    store.snoozeWaiting(ID, T0 + 5000);
    poll(store, waitingSince(T0 + 1000), T0 + 5300);

    const alerts = poll(store, waitingSince(T0 + 9000, '等待授权 Bash: git push'), T0 + 9000);

    expect(alerts).toHaveLength(1);
    expect(store.getSessionById(ID)?.snoozedUntilMs).toBeUndefined();
    expect(store.getSessionById(ID)?.pendingActionText).toContain('git push');
  });

  it('comes straight back when the jump failed', () => {
    const store = createStore();
    poll(store, waitingSince(T0 + 1000), T0 + 1000);
    store.snoozeWaiting(ID, T0 + 5000);

    store.clearWaitingSnooze(ID);

    expect(store.getSessionById(ID)?.phase).toBe('WAITING_ACTION');
    expect(store.getSessionById(ID)?.snoozedUntilMs).toBeUndefined();
    poll(store, waitingSince(T0 + 1000), T0 + 5300);
    expect(store.getSessionById(ID)?.snoozedUntilMs).toBeUndefined();
  });

  it('ignores snooze requests for sessions that are not waiting', () => {
    const store = createStore();
    poll(store, makeSession({ phase: 'RUNNING' }), T0 + 1000);
    expect(store.snoozeWaiting(ID, T0 + 2000)).toBe(false);
    expect(store.getSessionById(ID)?.snoozedUntilMs).toBeUndefined();
  });
});

describe('acknowledgements saved by earlier versions', () => {
  it('brings back prompts that were hidden only because the user had jumped to them', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-nexus-wait-'));
    tempDirs.push(dir);
    const stateFile = path.join(dir, 'nexus-state.json');
    const now = Date.now();
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        ackWatermarks: { [ID]: now - 1000, 'claude:done': now - 1000 },
        ackTurnMarkers: { [ID]: `wait:${now - 9000}`, 'claude:done': 'asst:u1' },
        settings: {},
      }),
    );

    const store = new StateStore(stateFile);
    store.ingestSnapshot('claude', [waitingSince(now - 9000)], true, now);
    expect(store.getSessionById(ID)?.phase).toBe('WAITING_ACTION');

    // From here on only an explicit dismissal is recorded, and that one does survive a restart
    store.acknowledgeSession(ID);
    const restarted = new StateStore(stateFile);
    restarted.ingestSnapshot('claude', [waitingSince(now - 9000)], true, now + 10_000);
    expect(restarted.getSessionById(ID)?.phase).toBe('IDLE');
    expect(JSON.parse(fs.readFileSync(stateFile, 'utf-8')).ackTurnMarkers['claude:done']).toBe('asst:u1');
  });
});

describe('dismissing', () => {
  it('"mark all read" clears finished sessions but never an open prompt', () => {
    const store = createStore();
    const finished = makeSession({ id: 'claude:r1', rawId: 'r1', phase: 'RUNNING' });
    store.ingestSnapshot('claude', [waitingSince(T0 + 1000), finished], false, T0 + 1000);
    store.ingestSnapshot(
      'claude',
      [waitingSince(T0 + 1000), { ...finished, phase: 'READY_REVIEW', updatedAtMs: T0 + 2000 }],
      false,
      T0 + 2000,
    );
    expect(store.getSessionById('claude:r1')?.phase).toBe('READY_REVIEW');

    store.acknowledgeAll();

    expect(store.getSessionById('claude:r1')?.phase).toBe('IDLE');
    expect(store.getSessionById(ID)?.phase).toBe('WAITING_ACTION');
  });

  it('an explicitly ignored prompt is not revived by the late generic notification', () => {
    const store = createStore();
    store.ingestHookEvent({
      provider: 'claude',
      surface: 'desktop',
      rawSessionId: 'w1',
      phase: 'WAITING_ACTION',
      waitReason: 'permission',
      pendingActionText: '等待授权 Bash: npm test',
      timestampMs: T0 + 1000,
    });
    poll(store, waitingSince(T0 + 1001), T0 + 1300);

    store.acknowledgeSession(ID);
    const alert = store.ingestHookEvent({
      provider: 'claude',
      surface: 'desktop',
      rawSessionId: 'w1',
      phase: 'WAITING_ACTION',
      waitReason: 'permission',
      pendingActionText: 'Claude needs your permission',
      pendingActionIsGeneric: true,
      timestampMs: T0 + 7000,
    });

    expect(alert).toBeNull();
    expect(store.getSessionById(ID)?.phase).toBe('IDLE');
    poll(store, waitingSince(T0 + 1001), T0 + 7300);
    expect(store.getSessionById(ID)?.phase).toBe('IDLE');
  });
});

describe('what the prompt is about', () => {
  const specific = {
    provider: 'claude' as const,
    surface: 'desktop' as const,
    rawSessionId: 'w1',
    phase: 'WAITING_ACTION' as const,
    waitReason: 'permission' as const,
    pendingActionText: '等待授权 Bash: npm run deploy',
  };
  const generic = {
    ...specific,
    pendingActionText: 'Claude needs your permission',
    pendingActionIsGeneric: true,
  };

  it('keeps the exact command when the generic notification follows six seconds later', () => {
    const store = createStore();
    store.ingestHookEvent({ ...specific, timestampMs: T0 + 1000 });
    const second = store.ingestHookEvent({ ...generic, timestampMs: T0 + 7000 });

    expect(second).toBeNull();
    expect(store.getSessionById(ID)?.pendingActionText).toBe('等待授权 Bash: npm run deploy');
    poll(store, waitingSince(T0 + 1001), T0 + 7300);
    expect(store.getSessionById(ID)?.pendingActionText).toBe('等待授权 Bash: npm run deploy');
  });

  it('prefers the command the hook named over the last tool seen in the transcript', () => {
    const store = createStore();
    store.ingestHookEvent({ ...specific, timestampMs: T0 + 1000 });

    // Several tools requested in one message: the transcript tail ends with a different one
    poll(store, waitingSince(T0 + 1001, '等待授权 Read: README.md'), T0 + 1300);

    expect(store.getSessionById(ID)?.pendingActionText).toBe('等待授权 Bash: npm run deploy');
  });

  it('does not carry the old command over to the next prompt', () => {
    const store = createStore();
    store.ingestHookEvent({ ...specific, timestampMs: T0 + 1000 });
    poll(store, waitingSince(T0 + 1001), T0 + 1300);

    poll(store, waitingSince(T0 + 9000, '等待授权 Bash: git push'), T0 + 9000);

    expect(store.getSessionById(ID)?.pendingActionText).toBe('等待授权 Bash: git push');
  });

  it('keeps the details the hook does not know about', () => {
    const store = createStore();
    poll(
      store,
      makeSession({ hostSessionId: 'local_1', turnStartedAtMs: T0 - 500, projectId: 'p1' }),
      T0 + 500,
    );
    store.ingestHookEvent({ ...specific, timestampMs: T0 + 1000 });
    expect(store.getSessionById(ID)).toMatchObject({
      hostSessionId: 'local_1',
      turnStartedAtMs: T0 - 500,
      projectId: 'p1',
    });
  });

  it('still uses the generic text when nothing better is known', () => {
    const store = createStore();
    const alert = store.ingestHookEvent({ ...generic, timestampMs: T0 + 1000 });
    expect(alert).not.toBeNull();
    expect(store.getSessionById(ID)?.pendingActionText).toBe('Claude needs your permission');
  });

  it('does not re-open a snoozed prompt when the generic notification arrives late', () => {
    const store = createStore();
    store.ingestHookEvent({ ...specific, timestampMs: T0 + 1000 });
    store.snoozeWaiting(ID, T0 + 3000);

    expect(store.ingestHookEvent({ ...generic, timestampMs: T0 + 7000 })).toBeNull();
    expect(store.getSessionById(ID)?.snoozedUntilMs).toBe(T0 + 3000 + WAITING_REMINDER_MS);
  });

  it('re-opens immediately when a new specific request arrives during the snooze', () => {
    const store = createStore();
    store.ingestHookEvent({ ...specific, timestampMs: T0 + 1000 });
    store.snoozeWaiting(ID, T0 + 3000);

    const alert = store.ingestHookEvent({
      ...specific,
      pendingActionText: '等待授权 Bash: git push',
      timestampMs: T0 + 9000,
    });

    expect(alert).not.toBeNull();
    expect(store.getSessionById(ID)?.snoozedUntilMs).toBeUndefined();
    expect(store.getSessionById(ID)?.pendingActionText).toBe('等待授权 Bash: git push');
  });
});

describe('when the current turn began', () => {
  it('is taken from the adapter, or from the moment the session was seen to start', () => {
    const store = createStore();
    poll(store, makeSession({ phase: 'READY_REVIEW', updatedAtMs: T0 + 1 }), T0 + 100);
    poll(store, makeSession({ phase: 'RUNNING', updatedAtMs: T0 + 5000 }), T0 + 5000);
    expect(store.getSessionById(ID)?.turnStartedAtMs).toBe(T0 + 5000);
    // Later polls and a prompt in between belong to the same turn
    poll(store, waitingSince(T0 + 7000), T0 + 7000);
    poll(store, makeSession({ phase: 'RUNNING', updatedAtMs: T0 + 9000 }), T0 + 9000);
    expect(store.getSessionById(ID)?.turnStartedAtMs).toBe(T0 + 5000);

    poll(store, makeSession({ turnStartedAtMs: T0 + 8000, updatedAtMs: T0 + 9500 }), T0 + 9500);
    expect(store.getSessionById(ID)?.turnStartedAtMs).toBe(T0 + 8000);
  });

  it('stays open for sessions that were already running when Nexus started', () => {
    const store = createStore();
    poll(store, makeSession({ phase: 'RUNNING' }), T0 + 100);
    poll(store, makeSession({ phase: 'RUNNING', updatedAtMs: T0 + 1300 }), T0 + 1300);
    expect(store.getSessionById(ID)?.turnStartedAtMs).toBeUndefined();
  });

  it('starts with the user\'s message when a hook reports one', () => {
    const store = createStore();
    poll(store, makeSession({ phase: 'READY_REVIEW', turnStartedAtMs: T0 - 9000 }), T0 + 100);
    store.ingestHookEvent({
      provider: 'claude',
      rawSessionId: 'w1',
      phase: 'RUNNING',
      timestampMs: T0 + 4000,
    });
    expect(store.getSessionById(ID)?.turnStartedAtMs).toBe(T0 + 4000);
  });
});
