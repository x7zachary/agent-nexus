import { describe, expect, it } from 'vitest';
import {
  DEFAULT_NEXUS_SETTINGS,
  PHASE_PRIORITY,
  compareSessionsByPriority,
  type AgentSession,
} from '../../src/shared/types';

function makeSession(overrides: Partial<AgentSession>): AgentSession {
  return {
    id: 'claude:s1',
    rawId: 's1',
    provider: 'claude',
    surface: 'terminal',
    projectName: 'demo',
    cwd: 'D:\\Project\\demo',
    title: 'Demo task',
    phase: 'IDLE',
    previewText: '',
    subagentCount: 0,
    startedAtMs: 1000,
    updatedAtMs: 2000,
    ...overrides,
  };
}

describe('shared/types priority ordering and defaults', () => {
  it('orders sessions strictly by WAITING_ACTION > READY_REVIEW > RUNNING > IDLE and updatedAtMs descending', () => {
    const idleRecent = makeSession({ id: 'claude:1', phase: 'IDLE', updatedAtMs: 9000 });
    const runningOlder = makeSession({ id: 'agy:2', phase: 'RUNNING', updatedAtMs: 3000 });
    const runningNewer = makeSession({ id: 'agy:3', phase: 'RUNNING', updatedAtMs: 5000 });
    const readyReview = makeSession({ id: 'codex:4', phase: 'READY_REVIEW', updatedAtMs: 4000 });
    const waitingOlder = makeSession({ id: 'claude:5', phase: 'WAITING_ACTION', updatedAtMs: 2500 });
    const waitingNewer = makeSession({ id: 'claude:6', phase: 'WAITING_ACTION', updatedAtMs: 6000 });

    const sorted = [
      idleRecent,
      runningOlder,
      readyReview,
      waitingOlder,
      runningNewer,
      waitingNewer,
    ].sort(compareSessionsByPriority);

    expect(sorted.map((s) => s.id)).toEqual([
      'claude:6',
      'claude:5',
      'codex:4',
      'agy:3',
      'agy:2',
      'claude:1',
    ]);
  });

  it('exposes expected numeric priority weights and safe default settings', () => {
    expect(PHASE_PRIORITY.WAITING_ACTION).toBeLessThan(PHASE_PRIORITY.READY_REVIEW);
    expect(PHASE_PRIORITY.READY_REVIEW).toBeLessThan(PHASE_PRIORITY.RUNNING);
    expect(PHASE_PRIORITY.RUNNING).toBeLessThan(PHASE_PRIORITY.IDLE);
    expect(DEFAULT_NEXUS_SETTINGS.soundEnabled).toBe(true);
    expect(DEFAULT_NEXUS_SETTINGS.dndEnabled).toBe(false);
    expect(DEFAULT_NEXUS_SETTINGS.hudVisible).toBe(true);
  });
});
