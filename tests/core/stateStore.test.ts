import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { redactSecrets } from '../../src/main/security/redact';
import { resolveUnpackedPath } from '../../src/main/core/resourcePaths';
import { StateStore, mergeField } from '../../src/main/core/stateStore';
import type { AgentSession } from '../../src/shared/types';

const tempDirs: string[] = [];

function createTempStateFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-nexus-store-'));
  tempDirs.push(dir);
  return path.join(dir, 'nexus-state.json');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeSession(overrides: Partial<AgentSession>): AgentSession {
  return {
    id: 'claude:s1',
    rawId: 's1',
    provider: 'claude',
    surface: 'terminal',
    projectName: 'demo-exchange',
    cwd: 'D:\\Work\\demo-exchange',
    title: 'Refactor order book',
    phase: 'IDLE',
    previewText: 'All checks green.',
    subagentCount: 0,
    startedAtMs: 1000,
    updatedAtMs: 2000,
    ...overrides,
  };
}

describe('redactSecrets', () => {
  it('masks bearer tokens, OpenAI/Anthropic/Google keys, GitHub PATs, and key=value secrets', () => {
    const openAiKey = ['sk-proj', '1234567890abcdefghij12345'].join('-');
    const googleKey = ['AIza', 'SyD-1234567890abcdefghijklmno'].join('');
    const ghToken = ['ghp', '1234567890abcdefghijklmnopqrstuv'].join('_');
    const dirty =
      'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9 ' +
      `key1=${openAiKey} ` +
      `google=${googleKey} ` +
      `gh=${ghToken} ` +
      'API_KEY=super_secret_token_999';

    const clean = redactSecrets(dirty);
    expect(clean).not.toContain('eyJhbGciOi');
    expect(clean).not.toContain(['sk-proj', '1234567890'].join('-'));
    expect(clean).not.toContain(['AIza', 'SyD-'].join(''));
    expect(clean).not.toContain(['ghp', '1234567890'].join('_'));
    expect(clean).not.toContain('super_secret_token_999');
    expect(clean).toContain('[REDACTED]');
  });

  it('masks prefixed env vars (DB_PASSWORD, CF_API_TOKEN), JSON password fields, and URL basic auth', () => {
    const dirty =
      'DB_PASSWORD=my_db_secret_999 CF_API_TOKEN=cf_tok_1234567890 ' +
      '{"password": "json_password_12345", "openai_api_key": "custom_secret_value"} ' +
      'postgres://admin:pg_pass_98765@127.0.0.1:5432/prod';

    const clean = redactSecrets(dirty, 400);
    expect(clean).not.toContain('my_db_secret_999');
    expect(clean).not.toContain('cf_tok_1234567890');
    expect(clean).not.toContain('json_password_12345');
    expect(clean).not.toContain('custom_secret_value');
    expect(clean).not.toContain('pg_pass_98765');
    expect(clean).toContain('[REDACTED]');
  });
});

describe('resolveUnpackedPath', () => {
  it('rewrites app.asar base path to app.asar.unpacked for external scripts', () => {
    const packedBase = 'D:\\Work\\agent-nexus\\release\\Agent Nexus-win32-x64\\resources\\app.asar';
    const resolved = resolveUnpackedPath(['scripts', 'win32-helper.ps1'], packedBase);
    expect(resolved).toBe(
      path.join(
        'D:\\Work\\agent-nexus\\release\\Agent Nexus-win32-x64\\resources\\app.asar.unpacked',
        'resources',
        'scripts',
        'win32-helper.ps1',
      ),
    );
  });

  it('resolves directly under project root resources directory during development', () => {
    const devBase = 'D:\\Work\\agent-nexus';
    const resolved = resolveUnpackedPath(['hooks', 'claude-hook-bridge.mjs'], devBase);
    expect(resolved).toBe(
      path.join('D:\\Work\\agent-nexus', 'resources', 'hooks', 'claude-hook-bridge.mjs'),
    );
  });
});

describe('StateStore cold-start anti-thundering-herd and 4-phase transitions', () => {
  it('silently baselines historical completed sessions to IDLE on bootstrap while preserving active WAITING_ACTION', () => {
    const store = new StateStore(createTempStateFile());
    const historicalReady = Array.from({ length: 20 }, (_, i) =>
      makeSession({
        id: `claude:hist-${i}`,
        rawId: `hist-${i}`,
        phase: 'READY_REVIEW',
        updatedAtMs: 10_000 + i,
      }),
    );
    const activeWaiting = makeSession({
      id: 'antigravity:wait-1',
      rawId: 'wait-1',
      provider: 'antigravity',
      surface: 'desktop',
      phase: 'WAITING_ACTION',
      waitReason: 'plan_review',
      pendingActionText: 'Review implementation_plan.md',
      updatedAtMs: 50_000,
    });

    const alerts = store.ingestSnapshot('claude', historicalReady, true);
    const agyAlerts = store.ingestSnapshot('antigravity', [activeWaiting], true);

    expect(alerts).toHaveLength(0);
    expect(agyAlerts).toHaveLength(1);
    expect(agyAlerts[0].phase).toBe('WAITING_ACTION');

    const all = store.getSessions();
    expect(all[0].id).toBe('antigravity:wait-1');
    expect(all[0].phase).toBe('WAITING_ACTION');
    expect(all.filter((s) => s.id.startsWith('claude:hist-')).every((s) => s.phase === 'IDLE')).toBe(
      true,
    );
  });

  it('emits alert once on RUNNING -> READY_REVIEW, clears on acknowledgeSession, and re-alerts on a subsequent new turn', () => {
    const store = new StateStore(createTempStateFile());

    // Bootstrap idle
    store.ingestSnapshot('codex', [makeSession({ id: 'codex:t1', rawId: 't1', provider: 'codex', phase: 'IDLE', updatedAtMs: 1000 })], true);

    // Turn 1 starts running
    const a1 = store.ingestSnapshot('codex', [makeSession({ id: 'codex:t1', rawId: 't1', provider: 'codex', phase: 'RUNNING', updatedAtMs: 2000 })], false);
    expect(a1).toHaveLength(0);

    // Turn 1 completes -> READY_REVIEW + 1 alert
    const shortSk = ['sk', '1234567890abcdefghij'].join('-');
    const a2 = store.ingestSnapshot('codex', [makeSession({ id: 'codex:t1', rawId: 't1', provider: 'codex', phase: 'READY_REVIEW', previewText: `Finished with key=${shortSk}`, updatedAtMs: 3000 })], false);
    expect(a2).toHaveLength(1);
    expect(a2[0].phase).toBe('READY_REVIEW');
    expect(a2[0].summaryText).not.toContain(['sk', '1234567890'].join('-'));

    // Duplicate poll at same timestamp -> 0 new alerts
    const a3 = store.ingestSnapshot('codex', [makeSession({ id: 'codex:t1', rawId: 't1', provider: 'codex', phase: 'READY_REVIEW', updatedAtMs: 3000 })], false);
    expect(a3).toHaveLength(0);

    // User clicks Acknowledge -> transitions to IDLE
    store.acknowledgeSession('codex:t1');
    expect(store.getSessions().find((s) => s.id === 'codex:t1')?.phase).toBe('IDLE');

    // Poll still sees timestamp 3000 -> remains IDLE because watermark >= 3000
    store.ingestSnapshot('codex', [makeSession({ id: 'codex:t1', rawId: 't1', provider: 'codex', phase: 'READY_REVIEW', updatedAtMs: 3000 })], false);
    expect(store.getSessions().find((s) => s.id === 'codex:t1')?.phase).toBe('IDLE');

    // Turn 2 runs and finishes at 5000 -> triggers fresh READY_REVIEW alert
    store.ingestSnapshot('codex', [makeSession({ id: 'codex:t1', rawId: 't1', provider: 'codex', phase: 'RUNNING', updatedAtMs: 4000 })], false);
    const a4 = store.ingestSnapshot('codex', [makeSession({ id: 'codex:t1', rawId: 't1', provider: 'codex', phase: 'READY_REVIEW', updatedAtMs: 5000 })], false);
    expect(a4).toHaveLength(1);
    expect(store.getSessions().find((s) => s.id === 'codex:t1')?.phase).toBe('READY_REVIEW');
  });

  it('protects fresh hook events from stale poll snapshots during the grace window', () => {
    const store = new StateStore(createTempStateFile());
    const now = 100_000;

    const alert = store.ingestHookEvent({
      provider: 'claude',
      surface: 'terminal',
      rawSessionId: 's99',
      cwd: 'D:\\Work\\demo-exchange',
      projectName: 'demo-exchange',
      phase: 'WAITING_ACTION',
      waitReason: 'permission',
      pendingActionText: 'Bash(git status)',
      timestampMs: now,
    });

    expect(alert).not.toBeNull();
    expect(alert?.phase).toBe('WAITING_ACTION');

    // 1 second later, disk poller hasn't seen hook state yet and reports RUNNING at now - 500
    store.ingestSnapshot(
      'claude',
      [
        makeSession({
          id: 'claude:s99',
          rawId: 's99',
          phase: 'RUNNING',
          updatedAtMs: now - 500,
        }),
      ],
      false,
      now + 1000,
    );

    expect(store.getSessions().find((s) => s.id === 'claude:s99')?.phase).toBe('WAITING_ACTION');
  });

  it('keeps hook WAITING_ACTION sticky beyond 4.5s until disk updatedAtMs advances, merges cwd-fallback hook into existing session, and honors persisted ackWatermarks on WAITING_ACTION after restart', () => {
    const stateFile = createTempStateFile();
    const store = new StateStore(stateFile);
    const t0 = 100_000;

    // Poll discovers live running Claude session with real UUID
    store.ingestSnapshot(
      'claude',
      [
        makeSession({
          id: 'claude:real-uuid-1',
          rawId: 'real-uuid-1',
          cwd: 'D:\\Work\\demo-exchange',
          phase: 'RUNNING',
          updatedAtMs: t0,
        }),
      ],
      false,
      t0,
    );

    // Hook fires WITHOUT session_id (cwd-derived rawSessionId) at t0 + 500
    store.ingestHookEvent({
      provider: 'claude',
      rawSessionId: 'cwd-deadbeef',
      cwd: 'D:\\Work\\demo-exchange',
      phase: 'WAITING_ACTION',
      waitReason: 'permission',
      pendingActionText: 'Allow Bash(git status)?',
      timestampMs: t0 + 500,
    });

    // Should merge into claude:real-uuid-1 rather than creating a second card
    expect(store.getSessions()).toHaveLength(1);
    expect(store.getSessionById('claude:real-uuid-1')?.phase).toBe('WAITING_ACTION');

    // 15 seconds later (well past 4.5s), disk snapshot still has updatedAtMs === t0 -> MUST stay WAITING_ACTION!
    store.ingestSnapshot(
      'claude',
      [
        makeSession({
          id: 'claude:real-uuid-1',
          rawId: 'real-uuid-1',
          cwd: 'D:\\Work\\demo-exchange',
          phase: 'RUNNING',
          updatedAtMs: t0,
        }),
      ],
      false,
      t0 + 15_000,
    );
    expect(store.getSessionById('claude:real-uuid-1')?.phase).toBe('WAITING_ACTION');

    // User clicks Ignore/Acknowledge on a plan_review WAITING_ACTION session, then restarts app
    store.ingestSnapshot(
      'antigravity',
      [
        makeSession({
          id: 'antigravity:plan-old',
          rawId: 'plan-old',
          provider: 'antigravity',
          phase: 'WAITING_ACTION',
          waitReason: 'plan_review',
          updatedAtMs: 50_000,
        }),
      ],
      false,
      t0 + 16_000,
    );
    store.acknowledgeSession('antigravity:plan-old');
    expect(store.getSessionById('antigravity:plan-old')?.phase).toBe('IDLE');

    // Simulate app restart reading the same persisted stateFile
    const restartedStore = new StateStore(stateFile);
    const bootAlerts = restartedStore.ingestSnapshot(
      'antigravity',
      [
        makeSession({
          id: 'antigravity:plan-old',
          rawId: 'plan-old',
          provider: 'antigravity',
          phase: 'WAITING_ACTION',
          waitReason: 'plan_review',
          updatedAtMs: 50_000,
        }),
      ],
      true,
      t0 + 20_000,
    );
    expect(bootAlerts).toHaveLength(0);
    expect(restartedStore.getSessionById('antigravity:plan-old')?.phase).toBe('IDLE');
  });

  it('prevents infinite TTS ping-pong and stuck un-dismissable cards when duplicate session IDs with different timestamps arrive in a snapshot', () => {
    const store = new StateStore(createTempStateFile());
    store.ingestSnapshot('antigravity', [], true, 1000);

    const newerVersion = makeSession({
      id: 'antigravity:dup-1',
      rawId: 'dup-1',
      provider: 'antigravity',
      surface: 'desktop',
      phase: 'READY_REVIEW',
      updatedAtMs: 9000,
    });
    const olderVersion = makeSession({
      id: 'antigravity:dup-1',
      rawId: 'dup-1',
      provider: 'antigravity',
      surface: 'ide',
      phase: 'READY_REVIEW',
      updatedAtMs: 5000,
    });

    // Poll 1 with duplicate entries (newer first, older second)
    const alerts1 = store.ingestSnapshot('antigravity', [newerVersion, olderVersion], false, 10_000);
    expect(alerts1).toHaveLength(1);
    expect(store.getSessionById('antigravity:dup-1')?.updatedAtMs).toBe(9000);

    // Poll 2 1.2s later with the exact same array -> MUST emit 0 alerts (no ping-pong loop!)
    const alerts2 = store.ingestSnapshot('antigravity', [newerVersion, olderVersion], false, 11_200);
    expect(alerts2).toHaveLength(0);

    // Poll 3 stays IDLE!
    store.acknowledgeSession('antigravity:dup-1');
    const alerts3 = store.ingestSnapshot('antigravity', [newerVersion, olderVersion], false, 12_400);
    expect(alerts3).toHaveLength(0);
    expect(store.getSessionById('antigravity:dup-1')?.phase).toBe('IDLE');
  });

  it('suppresses false READY_REVIEW alerts when mtime bumps without a new turnMarker or prior RUNNING state, and persists desk/away soundProfile', () => {
    const stateFile = createTempStateFile();
    const store = new StateStore(stateFile);

    expect(store.getSettings().soundProfile).toBe('desk');
    store.updateSettings({ soundProfile: 'away' });

    // Bootstrap idle session at step:10
    store.ingestSnapshot(
      'antigravity',
      [
        makeSession({
          id: 'antigravity:s1',
          rawId: 's1',
          provider: 'antigravity',
          phase: 'READY_REVIEW',
          turnMarker: 'step:10',
          updatedAtMs: 1000,
        }),
      ],
      true,
      1000,
    );

    // User merely opens/views old conversation in App -> updatedAtMs bumps to 5000, but turnMarker is STILL step:10 and it never ran!
    const falseAlerts = store.ingestSnapshot(
      'antigravity',
      [
        makeSession({
          id: 'antigravity:s1',
          rawId: 's1',
          provider: 'antigravity',
          phase: 'READY_REVIEW',
          turnMarker: 'step:10',
          updatedAtMs: 5000,
        }),
      ],
      false,
      5000,
    );
    expect(falseAlerts).toHaveLength(0);
    expect(store.getSessionById('antigravity:s1')?.phase).toBe('IDLE');

    // Now user actually runs a turn (RUNNING -> READY_REVIEW with step:14)
    store.ingestSnapshot(
      'antigravity',
      [
        makeSession({
          id: 'antigravity:s1',
          rawId: 's1',
          provider: 'antigravity',
          phase: 'RUNNING',
          turnMarker: 'step:13',
          updatedAtMs: 7000,
        }),
      ],
      false,
      7000,
    );
    const realAlerts = store.ingestSnapshot(
      'antigravity',
      [
        makeSession({
          id: 'antigravity:s1',
          rawId: 's1',
          provider: 'antigravity',
          phase: 'READY_REVIEW',
          turnMarker: 'step:14',
          updatedAtMs: 8000,
        }),
      ],
      false,
      8000,
    );
    expect(realAlerts).toHaveLength(1);
    expect(realAlerts[0].phase).toBe('READY_REVIEW');

    // FTS touches updatedAtMs from 8000 -> 8500 while turnMarker is STILL step:14 -> MUST NOT re-alert!
    const dupFtsAlerts = store.ingestSnapshot(
      'antigravity',
      [
        makeSession({
          id: 'antigravity:s1',
          rawId: 's1',
          provider: 'antigravity',
          phase: 'READY_REVIEW',
          turnMarker: 'step:14',
          updatedAtMs: 8500,
        }),
      ],
      false,
      8500,
    );
    expect(dupFtsAlerts).toHaveLength(0);

    const reloaded = new StateStore(stateFile);
    expect(reloaded.getSettings().soundProfile).toBe('away');
  });

  it('silently baselines historical READY_REVIEW sessions first discovered after bootstrap (e.g. opening Claude Desktop or SQLite busy recovery)', () => {
    const stateFile = createTempStateFile();
    const store = new StateStore(stateFile);
    const bootMs = 1_796_779_931_000;

    // Cold boot happens while Claude Desktop is closed (empty snapshot)
    store.ingestSnapshot('claude', [], true, bootMs);

    // 24 minutes later, user opens Claude Desktop which exposes a 2-day-old finished session for the first time
    const twoDaysAgoMs = 1_796_652_111_876;
    const lateAlerts = store.ingestSnapshot(
      'claude',
      [
        makeSession({
          id: 'claude:old-desk-1',
          rawId: 'old-desk-1',
          provider: 'claude',
          surface: 'desktop',
          phase: 'READY_REVIEW',
          turnMarker: 'asst:old-uuid-1',
          startedAtMs: bootMs + 24 * 60_000,
          updatedAtMs: twoDaysAgoMs,
        }),
      ],
      false,
      bootMs + 24 * 60_000,
    );

    expect(lateAlerts).toHaveLength(0);
    expect(store.getSessionById('claude:old-desk-1')?.phase).toBe('IDLE');

    // Also if user clicks an old Antigravity/Codex conversation (#30 -> enters top 25 with mtime bumped to now, but startedAtMs < bootMs and never ran)
    const clickedOldAlerts = store.ingestSnapshot(
      'antigravity',
      [
        makeSession({
          id: 'antigravity:old-clicked',
          rawId: 'old-clicked',
          provider: 'antigravity',
          surface: 'desktop',
          phase: 'READY_REVIEW',
          turnMarker: 'step:42',
          startedAtMs: bootMs - 12 * 3600_000,
          updatedAtMs: bootMs + 25 * 60_000,
        }),
      ],
      false,
      bootMs + 25 * 60_000,
    );

    expect(clickedOldAlerts).toHaveLength(0);
    expect(store.getSessionById('antigravity:old-clicked')?.phase).toBe('IDLE');
  });

  it('honors persisted ackTurnMarkers on WAITING_ACTION when FTS bumps updatedAtMs and avoids double-alerting when Stop hook hands off to disk poll', () => {
    const stateFile = createTempStateFile();
    const store = new StateStore(stateFile);
    const t0 = 1_000_000;

    store.ingestSnapshot('antigravity', [], true, t0);

    // Plan WAITING_ACTION arrives and is acknowledged at step:20
    store.ingestSnapshot(
      'antigravity',
      [
        makeSession({
          id: 'antigravity:plan-fts',
          rawId: 'plan-fts',
          provider: 'antigravity',
          phase: 'WAITING_ACTION',
          waitReason: 'plan_review',
          turnMarker: 'step:20',
          startedAtMs: t0 + 1000,
          updatedAtMs: t0 + 2000,
        }),
      ],
      false,
      t0 + 2000,
    );
    store.acknowledgeSession('antigravity:plan-fts');

    // FTS mirror bumps updatedAtMs to t0 + 9000 while turnMarker is still step:20 -> MUST remain IDLE!
    const ftsPlanAlerts = store.ingestSnapshot(
      'antigravity',
      [
        makeSession({
          id: 'antigravity:plan-fts',
          rawId: 'plan-fts',
          provider: 'antigravity',
          phase: 'WAITING_ACTION',
          waitReason: 'plan_review',
          turnMarker: 'step:20',
          startedAtMs: t0 + 1000,
          updatedAtMs: t0 + 9000,
        }),
      ],
      false,
      t0 + 9000,
    );
    expect(ftsPlanAlerts).toHaveLength(0);
    expect(store.getSessionById('antigravity:plan-fts')?.phase).toBe('IDLE');

    // Online Stop hook fires READY_REVIEW (1st alert), then 1.2s later disk poller flushes with updatedAtMs > hook ts -> MUST NOT emit duplicate 2nd alert!
    store.ingestHookEvent({
      provider: 'claude',
      rawSessionId: 'c-handoff',
      phase: 'RUNNING',
      timestampMs: t0 + 10_000,
    });
    const hookAlert = store.ingestHookEvent({
      provider: 'claude',
      rawSessionId: 'c-handoff',
      phase: 'READY_REVIEW',
      previewText: 'Done via hook',
      timestampMs: t0 + 11_000,
    });
    expect(hookAlert).not.toBeNull();

    const diskFlushAlerts = store.ingestSnapshot(
      'claude',
      [
        makeSession({
          id: 'claude:c-handoff',
          rawId: 'c-handoff',
          provider: 'claude',
          phase: 'READY_REVIEW',
          turnMarker: 'asst:u-1',
          startedAtMs: t0 + 10_000,
          updatedAtMs: t0 + 11_500,
        }),
      ],
      false,
      t0 + 12_200,
    );
    expect(diskFlushAlerts).toHaveLength(0);
    expect(store.getSessionById('claude:c-handoff')?.phase).toBe('READY_REVIEW');
  });

  it('reverts optimistic acknowledgement cleanly when window focus fails so urgent task is never lost', () => {
    const stateFile = createTempStateFile();
    const store = new StateStore(stateFile);
    const t0 = 2_000_000;

    store.ingestSnapshot('claude', [], true, t0);
    store.ingestHookEvent({
      provider: 'claude',
      rawSessionId: 'c-jump-fail',
      phase: 'WAITING_ACTION',
      waitReason: 'permission',
      pendingActionText: 'Allow git status?',
      timestampMs: t0 + 1000,
    });

    const token = store.acknowledgeSessionWithRollback('claude:c-jump-fail');
    expect(token).not.toBeNull();
    expect(store.getSessionById('claude:c-jump-fail')?.phase).toBe('IDLE');

    expect(store.revertAcknowledge(token)).toBe(true);
    const restored = store.getSessionById('claude:c-jump-fail');
    expect(restored?.phase).toBe('WAITING_ACTION');
    expect(restored?.waitReason).toBe('permission');
    expect(restored?.pendingActionText).toBe('Allow git status?');
  });

  it('holds candidate READY_REVIEW in RUNNING during readyReviewSettleMs window, cancels false completion if next queued step resumes RUNNING, and commits once genuinely settled while keeping WAITING_ACTION instant', () => {
    const stateFile = createTempStateFile();
    const store = new StateStore(stateFile, { readyReviewSettleMs: 2400 });
    const t0 = 5_000_000;

    store.ingestSnapshot('antigravity', [], true, t0);

    // 1. WAITING_ACTION must ALWAYS fire instantaneously (0ms delay)
    const waitAlert = store.ingestHookEvent({
      provider: 'claude',
      rawSessionId: 'c-instant-wait',
      phase: 'WAITING_ACTION',
      waitReason: 'permission',
      pendingActionText: 'Allow Bash?',
      timestampMs: t0 + 100,
    });
    expect(waitAlert).not.toBeNull();
    expect(store.getSessionById('claude:c-instant-wait')?.phase).toBe('WAITING_ACTION');

    expect(store.isSettlingReview('claude:c-instant-wait')).toBe(false);

    // 2. Step 1 starts RUNNING, then fires Stop hook at t0 + 1000 while a queued follow-up message resumes RUNNING at t0 + 1600
    store.ingestHookEvent({
      provider: 'antigravity',
      rawSessionId: 'agy-queued',
      phase: 'RUNNING',
      timestampMs: t0 + 500,
    });
    const prematureHookAlert = store.ingestHookEvent({
      provider: 'antigravity',
      rawSessionId: 'agy-queued',
      phase: 'READY_REVIEW',
      previewText: '阶段 1 已完成',
      timestampMs: t0 + 1000,
    });
    expect(prematureHookAlert).toBeNull();
    expect(store.getSessionById('antigravity:agy-queued')?.phase).toBe('RUNNING');
    expect(store.hasPendingReadyReviews()).toBe(true);
    expect(store.isSettlingReview('antigravity:agy-queued')).toBe(true);

    // Queued message dequeues 600ms later -> PreInvocation / poll sees RUNNING -> cancels pending settle!
    store.ingestHookEvent({
      provider: 'antigravity',
      rawSessionId: 'agy-queued',
      phase: 'RUNNING',
      timestampMs: t0 + 1600,
    });
    expect(store.hasPendingReadyReviews()).toBe(false);

    // 3. Final step finishes at t0 + 5000 -> stays RUNNING at +1200ms, then commits READY_REVIEW + emits 1 alert at +2500ms
    const stopHook2 = store.ingestHookEvent({
      provider: 'antigravity',
      rawSessionId: 'agy-queued',
      phase: 'READY_REVIEW',
      previewText: '全部任务已完成',
      timestampMs: t0 + 5000,
    });
    expect(stopHook2).toBeNull();
    expect(store.getSessionById('antigravity:agy-queued')?.phase).toBe('RUNNING');

    const midSettleAlerts = store.ingestSnapshot(
      'antigravity',
      [
        makeSession({
          id: 'antigravity:agy-queued',
          rawId: 'agy-queued',
          provider: 'antigravity',
          phase: 'READY_REVIEW',
          turnMarker: 'step:42',
          previewText: '全部任务已完成',
          startedAtMs: t0 + 500,
          updatedAtMs: t0 + 5000,
        }),
      ],
      false,
      t0 + 6200,
    );
    expect(midSettleAlerts).toHaveLength(0);
    expect(store.getSessionById('antigravity:agy-queued')?.phase).toBe('RUNNING');

    const settledAlerts = store.ingestSnapshot(
      'antigravity',
      [
        makeSession({
          id: 'antigravity:agy-queued',
          rawId: 'agy-queued',
          provider: 'antigravity',
          phase: 'READY_REVIEW',
          turnMarker: 'step:42',
          previewText: '全部任务已完成',
          startedAtMs: t0 + 500,
          updatedAtMs: t0 + 5000,
        }),
      ],
      false,
      t0 + 7500,
    );
    expect(settledAlerts).toHaveLength(1);
    expect(settledAlerts[0].phase).toBe('READY_REVIEW');
    expect(settledAlerts[0].summaryText).toContain('全部任务已完成');
    expect(store.getSessionById('antigravity:agy-queued')?.phase).toBe('READY_REVIEW');
    expect(store.hasPendingReadyReviews()).toBe(false);

    // 4. Subsequent 1.2s / 2.4s / FTS-bumped poll passes BEFORE user views or acknowledges MUST keep READY_REVIEW visible (never self-dismiss to IDLE or oscillate to RUNNING, and 0 duplicate alerts)
    const firstUnreadSince = store.getSessionById('antigravity:agy-queued')?.unreadSinceMs;
    const followUpPoll1 = store.ingestSnapshot(
      'antigravity',
      [
        makeSession({
          id: 'antigravity:agy-queued',
          rawId: 'agy-queued',
          provider: 'antigravity',
          phase: 'READY_REVIEW',
          turnMarker: 'step:42',
          previewText: '全部任务已完成',
          startedAtMs: t0 + 500,
          updatedAtMs: t0 + 5000,
        }),
      ],
      false,
      t0 + 8700,
    );
    expect(followUpPoll1).toHaveLength(0);
    expect(store.getSessionById('antigravity:agy-queued')?.phase).toBe('READY_REVIEW');
    expect(store.getSessionById('antigravity:agy-queued')?.unreadSinceMs).toBe(firstUnreadSince);

    const followUpPollFtsBump = store.ingestSnapshot(
      'antigravity',
      [
        makeSession({
          id: 'antigravity:agy-queued',
          rawId: 'agy-queued',
          provider: 'antigravity',
          phase: 'READY_REVIEW',
          turnMarker: 'step:42',
          previewText: '全部任务已完成',
          startedAtMs: t0 + 500,
          updatedAtMs: t0 + 12_000,
        }),
      ],
      false,
      t0 + 12_500,
    );
    expect(followUpPollFtsBump).toHaveLength(0);
    expect(store.getSessionById('antigravity:agy-queued')?.phase).toBe('READY_REVIEW');

    // Only explicit user acknowledge clears it to IDLE
    store.acknowledgeSession('antigravity:agy-queued');
    expect(store.getSessionById('antigravity:agy-queued')?.phase).toBe('IDLE');
  });

  it('persists atomically without leaving .tmp files, prunes stale >30d/over-300 watermarks, sanitizes IPC settings patch, and redacts extended secret tokens', () => {
    const stateFile = createTempStateFile();
    const dir = path.dirname(stateFile);
    const nowMs = Date.now();
    const oldMs = nowMs - 45 * 24 * 3600 * 1000;

    // Seed with 1 expired (>30d) watermark and 310 recent inactive watermarks
    const seedWatermarks: Record<string, number> = {
      'antigravity:expired-old': oldMs,
    };
    const seedTurnMarkers: Record<string, string> = {
      'antigravity:expired-old': 'step:1',
    };
    for (let i = 0; i < 310; i++) {
      const id = `claude:recent-${i}`;
      seedWatermarks[id] = nowMs - (310 - i) * 1000;
      seedTurnMarkers[id] = `asst:${i}`;
    }
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        ackWatermarks: seedWatermarks,
        ackTurnMarkers: seedTurnMarkers,
        settings: { soundEnabled: true, soundProfile: 'desk', ttsEnabled: false, dndEnabled: false, hudVisible: true, autoLaunch: false },
      }),
      'utf-8',
    );

    const store = new StateStore(stateFile);
    // Keep expired-old NOT in active sessions -> should be pruned along with oldest 10 inactive entries
    const patched = store.updateSettings({
      soundProfile: 'away',
      unknownField: 'evil',
      soundEnabled: 'not-a-boolean',
      hudPosition: { x: 120.4, y: 240.6 },
    } as Record<string, unknown>);
    expect(patched.soundProfile).toBe('away');
    expect(patched.soundEnabled).toBe(true);
    expect(patched.hudPosition).toEqual({ x: 120, y: 241 });
    expect('unknownField' in patched).toBe(false);

    // No leftover .tmp files
    const files = fs.readdirSync(dir);
    expect(files.some((f) => f.endsWith('.tmp'))).toBe(false);

    const persisted = JSON.parse(fs.readFileSync(stateFile, 'utf-8')) as {
      ackWatermarks: Record<string, number>;
      ackTurnMarkers: Record<string, string>;
    };
    expect(persisted.ackWatermarks['antigravity:expired-old']).toBeUndefined();
    expect(persisted.ackTurnMarkers['antigravity:expired-old']).toBeUndefined();
    expect(Object.keys(persisted.ackWatermarks).length).toBeLessThanOrEqual(300);
    expect(persisted.ackWatermarks['claude:recent-309']).toBeDefined();

    // Extended secret redaction patterns
    const antKey = ['sk-ant', 'api03-1234567890abcdef'].join('-');
    const awsKey = ['AKIA', '1234567890ABCDEF'].join('');
    const slackKey = ['xoxb', '1234567890-abcdef'].join('-');
    const privHeader = ['-----BEGIN ', 'RSA PRIVATE KEY-----'].join('');
    const redacted = redactSecrets(
      `k1=${antKey} k2=${awsKey} k3=${slackKey} ${privHeader}`,
      400,
    );
    expect(redacted).not.toContain(antKey);
    expect(redacted).not.toContain(awsKey);
    expect(redacted).not.toContain(slackKey);
    expect(redacted).not.toContain('BEGIN RSA PRIVATE KEY');
  });

  it('merges fields deterministically via mergeField, connects StatusLine contextTokens without ghosts, buffers unmatched cwd- hooks until real session appears, and clears stale quota on account switch', () => {
    // 1. mergeField rules
    expect(
      mergeField(
        { value: 100, sourcePriority: 2, observedAtMs: 2000 },
        { value: 200, sourcePriority: 1, observedAtMs: 2000 },
      )?.value,
    ).toBe(100);
    expect(
      mergeField(
        { value: 100, sourcePriority: 1, observedAtMs: 2000 },
        { value: 200, sourcePriority: 2, observedAtMs: 2000 },
      )?.value,
    ).toBe(200);
    expect(
      mergeField(
        { value: 100, sourcePriority: 2, observedAtMs: 2000 },
        { value: 300, sourcePriority: 1, observedAtMs: 2500 },
      )?.value,
    ).toBe(300);
    expect(
      mergeField(
        { value: 100, sourcePriority: 2, observedAtMs: 2000 },
        { value: undefined, sourcePriority: 5, observedAtMs: 9999 },
      )?.value,
    ).toBe(100);

    const stateFile = createTempStateFile();
    const store = new StateStore(stateFile);
    const t0 = 500_000;

    // 2. cwd- hook arriving BEFORE real session exists MUST NOT create a claude:cwd-xxx ghost card
    const earlyAlert = store.ingestHookEvent({
      provider: 'claude',
      rawSessionId: 'cwd-abc12345',
      cwd: 'D:\\Work\\Health',
      phase: 'WAITING_ACTION',
      waitReason: 'permission',
      pendingActionText: 'Allow npm test',
      timestampMs: t0,
    });
    expect(earlyAlert).toBeNull();
    expect(store.getSessions()).toHaveLength(0);

    // When real session arrives within 10s TTL -> claims pending cwd- hook & emits alert
    const claimAlerts = store.ingestSnapshot(
      'claude',
      [
        makeSession({
          id: 'claude:real-health-1',
          rawId: 'real-health-1',
          cwd: 'D:\\Work\\Health',
          phase: 'RUNNING',
          contextTokens: 45_000,
          updatedAtMs: t0 - 100,
        }),
      ],
      false,
      t0 + 1000,
    );
    expect(store.getSessions()).toHaveLength(1);
    expect(store.getSessionById('claude:real-health-1')?.phase).toBe('WAITING_ACTION');
    expect(claimAlerts).toHaveLength(1);
    expect(claimAlerts[0].sessionId).toBe('claude:real-health-1');

    // 3. StatusLine contextTokens updates existing session and resists older transcript poll overwrite
    expect(
      store.updateSessionContextTokens('claude', {
        rawSessionId: 'nonexistent-sid',
        cwd: 'D:\\Work\\Nonexistent',
        contextTokens: 99_000,
        observedAtMs: t0 + 2000,
      }),
    ).toBe(false);
    expect(store.getSessionById('claude:nonexistent-sid')).toBeUndefined();

    expect(
      store.updateSessionContextTokens('claude', {
        rawSessionId: 'real-health-1',
        contextTokens: 120_000,
        observedAtMs: t0 + 5000,
        sourcePriority: 2,
      }),
    ).toBe(true);
    expect(store.getSessionById('claude:real-health-1')?.contextTokens).toBe(120_000);

    // Older transcript poll (updatedAtMs < t0 + 5000) MUST NOT clobber fresher StatusLine tokens
    store.ingestSnapshot(
      'claude',
      [
        makeSession({
          id: 'claude:real-health-1',
          rawId: 'real-health-1',
          cwd: 'D:\\Work\\Health',
          phase: 'RUNNING',
          contextTokens: 60_000,
          updatedAtMs: t0 + 3000,
        }),
      ],
      false,
      t0 + 6000,
    );
    expect(store.getSessionById('claude:real-health-1')?.contextTokens).toBe(120_000);

    // Newer transcript poll (updatedAtMs > t0 + 5000) updates cleanly
    store.ingestSnapshot(
      'claude',
      [
        makeSession({
          id: 'claude:real-health-1',
          rawId: 'real-health-1',
          cwd: 'D:\\Work\\Health',
          phase: 'RUNNING',
          contextTokens: 135_000,
          updatedAtMs: t0 + 7000,
        }),
      ],
      false,
      t0 + 7500,
    );
    expect(store.getSessionById('claude:real-health-1')?.contextTokens).toBe(135_000);

    // Expired cwd- hook (>10s) is dropped silently without ghosting
    store.ingestHookEvent({
      provider: 'claude',
      rawSessionId: 'cwd-expired1',
      cwd: 'D:\\Work\\Gone',
      phase: 'WAITING_ACTION',
      timestampMs: t0,
    });
    store.ingestSnapshot(
      'claude',
      [
        makeSession({
          id: 'claude:late-gone',
          rawId: 'late-gone',
          cwd: 'D:\\Work\\Gone',
          phase: 'RUNNING',
          updatedAtMs: t0 + 20_000,
        }),
      ],
      false,
      t0 + 20_000,
    );
    expect(store.getSessionById('claude:late-gone')?.phase).toBe('RUNNING');
    expect(store.getSessionById('claude:cwd-expired1')).toBeUndefined();

    // 4. Multi-account quota switch bypasses older-timestamp guard and wipes stale quota from disk
    store.updateProviderQuota({
      provider: 'claude',
      status: 'ok',
      fiveHour: { key: '5h', label: '5h', remainingPct: 42 },
      accountFingerprint: 'claude:acct-a',
      updatedAtMs: t0 + 50_000,
    });
    expect(store.getQuotas().claude.fiveHour?.remainingPct).toBe(42);

    // Switching to acct-b with unavailable status clears acct-a immediately & removes from nexus-state.json
    store.updateProviderQuota({
      provider: 'claude',
      status: 'unavailable',
      accountFingerprint: 'claude:acct-b',
      updatedAtMs: t0 + 10_000,
    });
    expect(store.getQuotas().claude.status).toBe('unavailable');
    expect(store.getQuotas().claude.fiveHour).toBeUndefined();
    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf-8')) as {
      quotas?: Record<string, unknown>;
    };
    expect(saved.quotas?.claude).toBeUndefined();
  });
});
