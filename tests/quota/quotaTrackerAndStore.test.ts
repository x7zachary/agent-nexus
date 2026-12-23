import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StateStore } from '../../src/main/core/stateStore';
import {
  AgyQuotaPoller,
  ClaudeQuotaPoller,
  buildAgyExecSpec,
  buildClaudeUsageExecSpec,
  normalizeQuotaForNow,
  parseAgyUsageJson,
  parseClaudeCachedUsageQuota,
  parseClaudeStatusLineQuota,
  parseClaudeUsageReply,
  parseCodexRateLimits,
} from '../../src/main/quota/quotaTracker';

const REAL_AGY_SAMPLE = JSON.stringify({
  conversation_id: '',
  status: 'SUCCESS',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            {
              id: 'gemini-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 0.21606987714767456,
              reset_time: '2026-12-14T17:18:17Z',
            },
            {
              id: 'gemini-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 0.8101765513420105,
              reset_time: '2026-12-10T07:00:27Z',
            },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 1 },
            { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1 },
          ],
        },
      ],
    },
  },
});

describe('quotaTracker parsers, expiry rollover, single-flight poller, and StateStore persistence', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.useRealTimers();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir && fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('parses real agy usage --json output with Gemini primary buckets, multi-group tooltip details, and bottleneck surfacing', () => {
    const nowMs = Date.parse('2026-12-10T06:00:00Z');
    const q = parseAgyUsageJson(REAL_AGY_SAMPLE, nowMs)!;
    expect(q.provider).toBe('antigravity');
    expect(q.status).toBe('ok');
    expect(q.fiveHour?.remainingPct).toBe(81);
    expect(q.fiveHour?.resetsAtMs).toBe(Date.parse('2026-12-10T07:00:27Z'));
    expect(q.weekly?.remainingPct).toBe(22);
    expect(q.weekly?.resetsAtMs).toBe(Date.parse('2026-12-14T17:18:17Z'));
    expect(q.detailsText).toContain('Gemini Models');
    expect(q.detailsText).toContain('Claude and GPT models');

    // When secondary 3P group becomes critically constrained (<30% and lower than Gemini), surface bottleneck
    const constrained3pSample = JSON.stringify({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                { id: 'gemini-5h', window: '5h', remaining_fraction: 0.9, reset_time: '2026-12-10T09:00:00Z' },
                { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.8 },
              ],
            },
            {
              name: 'Claude and GPT models',
              buckets: [
                { id: '3p-5h', window: '5h', remaining_fraction: 0.08, reset_time: '2026-12-10T08:00:00Z' },
                { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.7 },
              ],
            },
          ],
        },
      },
    });
    const qBottleneck = parseAgyUsageJson(constrained3pSample, nowMs)!;
    expect(qBottleneck.fiveHour?.remainingPct).toBe(8);
  });

  it('parses Claude statusLine rate_limits and rolls expired resets_at windows back to 100% automatically', () => {
    const t0 = 1_746_530_000_000;
    const reset5hSec = 1_746_540_000;
    const reset7dSec = 1_746_799_200;
    const { quota } = parseClaudeStatusLineQuota(
      {
        model: { display_name: 'Claude Opus 4.6' },
        rate_limits: {
          five_hour: { used_percentage: 88.4, resets_at: reset5hSec },
          seven_day: { used_percentage: 35.2, resets_at: reset7dSec },
        },
      },
      t0,
    );
    expect(quota?.fiveHour?.remainingPct).toBe(12);
    expect(quota?.weekly?.remainingPct).toBe(65);

    const after5hReset = normalizeQuotaForNow(quota!, reset5hSec * 1000 + 1000);
    expect(after5hReset.fiveHour?.remainingPct).toBe(100);
    expect(after5hReset.fiveHour?.resetsAtMs).toBeUndefined();
    expect(after5hReset.weekly?.remainingPct).toBe(65);
  });

  it('enforces single-flight and cooldown on AgyQuotaPoller and degrades to stale on transient CLI error', async () => {
    let calls = 0;
    let shouldFail = false;
    const seen: string[] = [];
    const poller = new AgyQuotaPoller({
      minCooldownMs: 180_000,
      runner: async () => {
        calls++;
        await new Promise((r) => setTimeout(r, 20));
        if (shouldFail) {
          throw new Error('agy timeout');
        }
        return REAL_AGY_SAMPLE;
      },
      onQuota: (q) => seen.push(`${q.status}:${q.fiveHour?.remainingPct ?? 'none'}`),
    });

    const [r1, r2] = await Promise.all([
      poller.refresh(false, Date.parse('2026-12-10T06:00:00Z')),
      poller.refresh(false, Date.parse('2026-12-10T06:00:01Z')),
    ]);
    expect(calls).toBe(1);
    expect(r1?.fiveHour?.remainingPct).toBe(81);
    expect(r2?.fiveHour?.remainingPct).toBe(81);

    // Within 180s cooldown -> skipped unless forced
    await poller.refresh(false, Date.parse('2026-12-10T06:01:00Z'));
    expect(calls).toBe(1);

    // Forced refresh fails -> marks last known good snapshot as stale instead of wiping it
    shouldFail = true;
    const stale = await poller.refresh(true, Date.parse('2026-12-10T06:01:10Z'));
    expect(calls).toBe(2);
    expect(stale?.status).toBe('stale');
    expect(stale?.fiveHour?.remainingPct).toBe(81);
    expect(seen).toContain('stale:81');
  });

  it('uses injected nowMs in AgyQuotaPoller.refresh regardless of wall-clock Date.now, preserves initialQuota as stale on cold-start failure, and wraps .cmd via cmd.exe on Windows', async () => {
    // Advance system clock past REAL_AGY_SAMPLE's 2026-12-10T07:00:27Z reset_time
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-20T00:00:00Z'));

    const injectedNow = Date.parse('2026-12-10T06:00:00Z');
    const pollerDeterministic = new AgyQuotaPoller({
      runner: async () => REAL_AGY_SAMPLE,
      onQuota: () => {},
    });
    const deterministicRes = await pollerDeterministic.refresh(false, injectedNow);
    expect(deterministicRes?.fiveHour?.remainingPct).toBe(81);

    // Cold-start failure with persisted initialQuota must degrade to stale (not unavailable)
    const persistedSeed = parseAgyUsageJson(REAL_AGY_SAMPLE, injectedNow)!;
    const coldStatuses: string[] = [];
    const coldPoller = new AgyQuotaPoller({
      initialQuota: persistedSeed,
      runner: async () => {
        throw new Error('offline on boot');
      },
      onQuota: (q) => coldStatuses.push(`${q.status}:${q.fiveHour?.remainingPct ?? 'none'}`),
    });
    const coldRes = await coldPoller.refresh(false, injectedNow + 5000);
    expect(coldRes?.status).toBe('stale');
    expect(coldRes?.fiveHour?.remainingPct).toBe(81);
    expect(coldStatuses).toEqual(['stale:81']);

    // Node 22 CVE-2024-27980 safe .cmd invocation spec
    const cmdSpec = buildAgyExecSpec('agy.cmd');
    expect(cmdSpec.file).toBe('cmd.exe');
    expect(cmdSpec.args).toEqual(['/d', '/s', '/c', 'agy.cmd usage --json']);
    const exeSpec = buildAgyExecSpec('agy.exe');
    expect(exeSpec.file).toBe('agy.exe');
    expect(exeSpec.args).toEqual(['usage', '--json']);
  });

  // What claude 2.1.337 answers to a get_usage request, cut down to the parts that matter
  const claudeUsageReply = (rateLimits: unknown): string =>
    [
      JSON.stringify({ type: 'system', subtype: 'ui_invalidate' }),
      JSON.stringify({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: 'usage',
          response: { rate_limits_available: true, rate_limits: rateLimits },
        },
      }),
      '',
    ].join('\n');

  it('reads what is left and when it resets from the Claude CLI usage reply', () => {
    const now = Date.parse('2026-12-23T17:00:00Z');
    const quota = parseClaudeUsageReply(
      claudeUsageReply({
        five_hour: { utilization: 53, resets_at: '2026-12-23T19:50:00+00:00' },
        seven_day: { utilization: 41, resets_at: '2026-12-24T13:00:00+00:00' },
        seven_day_opus: null,
      }),
      now,
    );
    expect(quota).toMatchObject({
      provider: 'claude',
      status: 'ok',
      updatedAtMs: now,
      fiveHour: { label: '5H', remainingPct: 47, resetsAtMs: Date.parse('2026-12-23T19:50:00Z') },
      weekly: { remainingPct: 59, resetsAtMs: Date.parse('2026-12-24T13:00:00Z') },
    });
    // The CLI answers "success" with no limits when it was not allowed to ask for them
    expect(parseClaudeUsageReply(claudeUsageReply(null), now)).toBeNull();
    expect(parseClaudeUsageReply('not json', now)).toBeNull();
  });

  it('keeps the last Claude reading and its time when the CLI cannot answer', async () => {
    const seen: string[] = [];
    let reply = claudeUsageReply({ five_hour: { utilization: 53 } });
    const poller = new ClaudeQuotaPoller({
      runner: async () => reply,
      onQuota: (q) => seen.push(`${q.provider}:${q.status}:${q.fiveHour?.remainingPct}`),
    });
    await poller.refresh(false, 1_000_000);
    reply = claudeUsageReply(null);
    const stale = await poller.refresh(false, 9_000_000);
    expect(seen).toEqual(['claude:ok:47', 'claude:stale:47']);
    expect(stale?.updatedAtMs).toBe(1_000_000);
  });

  it('asks the Claude CLI without starting a turn, saving a session, or inheriting another session', () => {
    const spec = buildClaudeUsageExecSpec('claude.exe', {
      PATH: 'x',
      CLAUDE_CODE_SESSION_ID: 'parent',
      ANTHROPIC_BASE_URL: 'http://parent',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    });
    expect(spec.file).toBe('claude.exe');
    expect(spec.args).toContain('--no-session-persistence');
    expect(spec.args).toContain('--safe-mode');
    expect(JSON.parse(spec.input)).toMatchObject({
      type: 'control_request',
      request: { subtype: 'get_usage' },
    });
    expect(spec.env).toEqual({
      PATH: 'x',
      DISABLE_TELEMETRY: '1',
      DISABLE_ERROR_REPORTING: '1',
      DISABLE_GROWTHBOOK: '1',
      DISABLE_AUTOUPDATER: '1',
    });
    const cmdSpec = buildClaudeUsageExecSpec('claude.cmd', {});
    expect(cmdSpec.file).toBe('cmd.exe');
    expect(cmdSpec.args[3]).toMatch(/^claude\.cmd -p /);
  });

  it('persists quotas across StateStore restarts, normalizes expired persisted quotas, and preserves contextTokens across hook overrides', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-qstore-'));
    tempDirs.push(dir);
    const stateFile = path.join(dir, 'nexus-state.json');

    const store1 = new StateStore(stateFile);
    const { quota } = parseClaudeStatusLineQuota(
      {
        rate_limits: {
          five_hour: { used_percentage: 40, resets_at: 1_800_003_600 },
          seven_day: { used_percentage: 20, resets_at: 1_800_600_000 },
        },
      },
      1_800_000_000_000,
    );
    store1.updateProviderQuota(quota!);
    store1.ingestSnapshot(
      'antigravity',
      [
        {
          id: 'antigravity:c1',
          rawId: 'c1',
          provider: 'antigravity',
          surface: 'terminal',
          projectName: 'agent-nexus',
          cwd: 'D:\\Project\\agent-nexus',
          title: 'Quota task',
          phase: 'RUNNING',
          previewText: 'Working',
          subagentCount: 0,
          contextTokens: 142_500,
          startedAtMs: 1000,
          updatedAtMs: 2000,
        },
      ],
      false,
      2000,
    );

    // Hook arrives without contextTokens -> must keep 142_500
    store1.ingestHookEvent({
      provider: 'antigravity',
      rawSessionId: 'c1',
      phase: 'READY_REVIEW',
      previewText: 'Done',
      timestampMs: 2500,
    });
    expect(store1.getSessionById('antigravity:c1')?.contextTokens).toBe(142_500);

    // Reload from disk before 5h expiry -> 60%
    const store2 = new StateStore(stateFile);
    expect(store2.getQuotas(1_800_000_010_000).claude.fiveHour?.remainingPct).toBe(60);
    // Query after 5h expiry -> automatically 100%, weekly still 80%
    expect(store2.getQuotas(1_800_003_601_000).claude.fiveHour?.remainingPct).toBe(100);
    expect(store2.getQuotas(1_800_003_601_000).claude.weekly?.remainingPct).toBe(80);

    const codexQ = parseCodexRateLimits(
      {
        plan_type: 'plus',
        primary: { used_percent: 25, window_minutes: 300, resets_at: 1_900_000_000 },
        secondary: { used_percent: 64, window_minutes: 10080, resets_at: 1_900_400_000 },
      },
      1_800_000_000_000,
    );
    expect(codexQ?.fiveHour?.remainingPct).toBe(75);
    expect(codexQ?.weekly?.remainingPct).toBe(36);
  });

  it('parses Claude .claude.json cachedUsageUtilization and prevents older cached snapshots from overwriting fresher StatusLine quota', () => {
    const nowMs = Date.parse('2026-12-10T16:00:00Z');
    const fetchedAtMs = 1_796_917_711_449;
    const reset5hIso = '2026-12-10T20:10:00.108858+00:00';
    const reset7dIso = '2026-12-17T13:00:00.108879+00:00';

    const cachedQuota = parseClaudeCachedUsageQuota(
      {
        cachedUsageUtilization: {
          fetchedAtMs,
          utilization: {
            five_hour: {
              utilization: 36,
              utilization_precise: 35.3,
              resets_at: reset5hIso,
            },
            seven_day: {
              utilization: 3,
              utilization_precise: 2.3,
              resets_at: reset7dIso,
            },
          },
        },
      },
      nowMs,
    );

    expect(cachedQuota).not.toBeNull();
    expect(cachedQuota?.provider).toBe('claude');
    expect(cachedQuota?.status).toBe('ok');
    expect(cachedQuota?.updatedAtMs).toBe(fetchedAtMs);
    expect(cachedQuota?.fiveHour?.remainingPct).toBe(64);
    expect(cachedQuota?.fiveHour?.resetsAtMs).toBe(Date.parse(reset5hIso));
    expect(cachedQuota?.weekly?.remainingPct).toBe(97);
    expect(cachedQuota?.weekly?.resetsAtMs).toBe(Date.parse(reset7dIso));

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-claude-monotonic-'));
    tempDirs.push(dir);
    const store = new StateStore(path.join(dir, 'nexus-state.json'));

    // 1. Seed with cached .claude.json snapshot
    store.updateProviderQuota(cachedQuota!);
    expect(store.getQuotas(nowMs).claude.fiveHour?.remainingPct).toBe(64);

    // 2. Fresher StatusLine push arrives 5 minutes later -> updates to 58%
    const { quota: statusLineQuota } = parseClaudeStatusLineQuota(
      {
        rate_limits: {
          five_hour: { used_percentage: 42, resets_at: Math.floor(Date.parse(reset5hIso) / 1000) },
          seven_day: { used_percentage: 4, resets_at: Math.floor(Date.parse(reset7dIso) / 1000) },
        },
      },
      fetchedAtMs + 300_000,
    );
    store.updateProviderQuota(statusLineQuota!);
    expect(store.getQuotas(nowMs).claude.fiveHour?.remainingPct).toBe(58);

    // 3. Re-ingesting the older cachedQuota on next poll tick MUST NOT regress 58% back to 64%
    store.updateProviderQuota(cachedQuota!);
    expect(store.getQuotas(nowMs).claude.fiveHour?.remainingPct).toBe(58);

    // 4. Newer .claude.json refresh arrives 10 minutes later -> updates to 50%
    const newerCachedQuota = parseClaudeCachedUsageQuota(
      {
        cachedUsageUtilization: {
          fetchedAtMs: fetchedAtMs + 600_000,
          utilization: {
            five_hour: { utilization: 50, resets_at: reset5hIso },
            seven_day: { utilization: 5, resets_at: reset7dIso },
          },
        },
      },
      nowMs,
    );
    store.updateProviderQuota(newerCachedQuota!);
    expect(store.getQuotas(nowMs).claude.fiveHour?.remainingPct).toBe(50);
  });

  it('handles Antigravity Workspace/PAYG empty buckets cleanly and clears stale persisted percentages', () => {
    const paygSample = JSON.stringify({
      conversation_id: '',
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              description:
                'Your Gemini usage draws from your quota, with optional pay-as-you-go overages managed by your administrator.',
              buckets: [],
            },
            {
              name: 'Third-Party Models',
              description: 'Not included in base quota. Usage is billed pay-as-you-go.',
              buckets: [],
            },
          ],
        },
      },
    });

    const tOld = Date.parse('2026-12-18T10:00:00Z');
    const tNew = Date.parse('2026-12-20T23:00:00Z');
    const q = parseAgyUsageJson(paygSample, tNew)!;
    expect(q.provider).toBe('antigravity');
    expect(q.status).toBe('ok');
    expect(q.summaryLabel).toBe('团队/按量');
    expect(q.fiveHour).toBeUndefined();
    expect(q.weekly).toBeUndefined();
    expect(q.detailsText).toContain('pay-as-you-go');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-agy-payg-'));
    tempDirs.push(dir);
    const stateFile = path.join(dir, 'nexus-state.json');
    const store1 = new StateStore(stateFile);
    store1.updateProviderQuota({
      provider: 'antigravity',
      status: 'stale',
      fiveHour: { key: '5h', label: '5H', remainingPct: 100 },
      weekly: { key: 'weekly', label: '周', remainingPct: 74 },
      updatedAtMs: tOld,
    });
    store1.updateProviderQuota(q);

    const store2 = new StateStore(stateFile);
    const loaded = store2.getQuotas(tNew).antigravity;
    expect(loaded.status).toBe('ok');
    expect(loaded.summaryLabel).toBe('团队/按量');
    expect(loaded.fiveHour).toBeUndefined();
    expect(loaded.weekly).toBeUndefined();
  });
});
