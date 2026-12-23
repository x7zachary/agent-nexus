import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { ClaudeAdapter } from '../../src/main/adapters/claudeAdapter';
import { CodexAdapter } from '../../src/main/adapters/codexAdapter';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('ClaudeAdapter', () => {
  it('discovers live CLI and Claude Desktop sessions, ignores dead PIDs, and extracts customTitle and assistant preview from JSONL', () => {
    const claudeRoot = makeTempDir('nexus-claude-');
    const sessionsDir = path.join(claudeRoot, 'sessions');
    const projectDir = path.join(claudeRoot, 'projects', 'D--Work-demo-exchange');
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });

    // Live desktop session (idle -> READY_REVIEW candidate)
    fs.writeFileSync(
      path.join(sessionsDir, 'sess-desk.json'),
      JSON.stringify({
        pid: 1001,
        sessionId: 'sess-desk',
        cwd: 'D:\\Work\\demo-exchange',
        startedAt: 1_796_700_000_000,
        updatedAt: 1_796_700_050_000,
        entrypoint: 'claude-desktop',
        name: 'Fallback Name',
        status: 'idle',
      }),
      'utf-8',
    );
    fs.writeFileSync(
      path.join(projectDir, 'sess-desk.jsonl'),
      [
        JSON.stringify({ type: 'custom-title', customTitle: 'Orderbook latency audit', sessionId: 'sess-desk' }),
        JSON.stringify({
          type: 'assistant',
          sessionId: 'sess-desk',
          message: {
            content: [{ type: 'text', text: 'Latency reduced from 14ms to 3.2ms across WS shards.' }],
          },
        }),
      ].join('\n'),
      'utf-8',
    );

    // Live CLI session currently running a tool
    fs.writeFileSync(
      path.join(sessionsDir, 'sess-cli.json'),
      JSON.stringify({
        pid: 1002,
        sessionId: 'sess-cli',
        cwd: 'D:\\Work\\demo-core',
        startedAt: 1_796_700_010_000,
        updatedAt: 1_796_700_060_000,
        entrypoint: 'cli',
        status: 'running',
      }),
      'utf-8',
    );
    fs.writeFileSync(
      path.join(projectDir, 'sess-cli.jsonl'),
      [
        JSON.stringify({ type: 'last-prompt', lastPrompt: 'Run backtest on BTC 4h', sessionId: 'sess-cli' }),
        JSON.stringify({
          type: 'assistant',
          sessionId: 'sess-cli',
          message: {
            content: [
              { type: 'text', text: 'Starting backtest simulation...' },
              { type: 'tool_use', name: 'Bash', input: { command: 'python backtest.py' } },
            ],
          },
        }),
      ].join('\n'),
      'utf-8',
    );

    // Dead PID session -> filtered out
    fs.writeFileSync(
      path.join(sessionsDir, 'sess-dead.json'),
      JSON.stringify({
        pid: 9999,
        sessionId: 'sess-dead',
        cwd: 'D:\\Work\\old',
        entrypoint: 'cli',
        status: 'idle',
      }),
      'utf-8',
    );

    const alivePids = new Set([1001, 1002]);
    const adapter = new ClaudeAdapter(claudeRoot, (pid) => alivePids.has(pid));
    const sessions = adapter.poll(1_796_700_065_000);

    expect(sessions.map((s) => s.rawId).sort()).toEqual(['sess-cli', 'sess-desk']);

    const desk = sessions.find((s) => s.rawId === 'sess-desk')!;
    expect(desk.surface).toBe('desktop');
    expect(desk.projectName).toBe('demo-exchange');
    expect(desk.title).toBe('Orderbook latency audit');
    expect(desk.phase).toBe('READY_REVIEW');
    expect(desk.previewText).toContain('Latency reduced from 14ms');

    const cli = sessions.find((s) => s.rawId === 'sess-cli')!;
    expect(cli.surface).toBe('terminal');
    expect(cli.projectName).toBe('demo-core');
    expect(cli.title).toBe('Run backtest on BTC 4h');
    expect(cli.phase).toBe('RUNNING');
    expect(cli.activeTool).toBe('Bash');
  });

  it('keeps a newly opened empty Claude session with no assistant reply in IDLE rather than READY_REVIEW', () => {
    const claudeRoot = makeTempDir('nexus-claude-empty-');
    const sessionsDir = path.join(claudeRoot, 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(
      path.join(sessionsDir, 'sess-fresh.json'),
      JSON.stringify({
        pid: 2001,
        sessionId: 'sess-fresh',
        cwd: 'D:\\Work\\demo-ops',
        entrypoint: 'cli',
        status: 'idle',
      }),
      'utf-8',
    );
    const adapter = new ClaudeAdapter(claudeRoot, () => true);
    const sessions = adapter.poll(1_796_700_000_000);
    expect(sessions[0].phase).toBe('IDLE');
  });

  it('ignores synthetic login/API-error assistant records and preserves historical assistant timestamp when Claude Desktop touches cost-state on startup', () => {
    const claudeRoot = makeTempDir('nexus-claude-login-');
    const sessionsDir = path.join(claudeRoot, 'sessions');
    const projectDir = path.join(claudeRoot, 'projects', 'D--Claude');
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });

    const twoDaysAgoIso = '2026-12-07T14:01:51.876Z';
    const twoDaysAgoMs = Date.parse(twoDaysAgoIso);
    const loginNowMs = 1_796_781_369_442;

    // 1. Synthetic login-required session (Not logged in · Please run /login) -> MUST remain IDLE
    fs.writeFileSync(
      path.join(sessionsDir, '6802.json'),
      JSON.stringify({
        pid: 3001,
        sessionId: 'sess-login-err',
        cwd: 'D:\\Claude',
        startedAt: loginNowMs,
        updatedAt: loginNowMs + 5000,
        entrypoint: 'claude-desktop',
        status: 'idle',
      }),
      'utf-8',
    );
    fs.writeFileSync(
      path.join(projectDir, 'sess-login-err.jsonl'),
      [
        JSON.stringify({ type: 'user', timestamp: '2026-12-09T01:56:12.439Z' }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'syn-err-1',
          isApiErrorMessage: true,
          timestamp: '2026-12-09T01:56:14.081Z',
          message: {
            model: '<synthetic>',
            content: [{ type: 'text', text: 'Not logged in · Please run /login' }],
          },
        }),
        JSON.stringify({ type: 'cost-state' }),
      ].join('\n'),
      'utf-8',
    );

    // 2. Old finished conversation reopened by Claude Desktop today (appends cost-state & creates new PID json today)
    fs.writeFileSync(
      path.join(sessionsDir, '67756.json'),
      JSON.stringify({
        pid: 3002,
        sessionId: 'sess-old-reopened',
        cwd: 'D:\\Claude',
        startedAt: loginNowMs,
        updatedAt: loginNowMs,
        entrypoint: 'claude-desktop',
        status: 'idle',
      }),
      'utf-8',
    );
    fs.writeFileSync(
      path.join(projectDir, 'sess-old-reopened.jsonl'),
      [
        JSON.stringify({ type: 'user', timestamp: '2026-12-07T14:01:40.000Z' }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'asst-old-1',
          timestamp: twoDaysAgoIso,
          message: {
            model: 'claude-opus-4-6',
            content: [{ type: 'text', text: 'Report generated two days ago.' }],
          },
        }),
        JSON.stringify({ type: 'cost-state' }),
      ].join('\n'),
      'utf-8',
    );

    const adapter = new ClaudeAdapter(claudeRoot, () => true);
    const sessions = adapter.poll(loginNowMs + 6000);

    const loginSess = sessions.find((s) => s.rawId === 'sess-login-err')!;
    expect(loginSess.phase).toBe('IDLE');

    const oldReopened = sessions.find((s) => s.rawId === 'sess-old-reopened')!;
    expect(oldReopened.updatedAtMs).toBe(twoDaysAgoMs);
  });

  it('extracts single-turn contextTokens from latest non-synthetic assistant usage across input, cache_creation, and cache_read', () => {
    const claudeRoot = makeTempDir('nexus-claude-ctx-');
    const sessionsDir = path.join(claudeRoot, 'sessions');
    const projectDir = path.join(claudeRoot, 'projects', 'D--Work-demo-core');
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });

    fs.writeFileSync(
      path.join(sessionsDir, 'sess-ctx.json'),
      JSON.stringify({
        pid: 4100,
        sessionId: 'sess-ctx',
        cwd: 'D:\\Work\\demo-core',
        startedAt: 1_796_800_000_000,
        updatedAt: 1_796_800_010_000,
        entrypoint: 'claude-desktop',
        status: 'idle',
      }),
      'utf-8',
    );
    fs.writeFileSync(
      path.join(projectDir, 'sess-ctx.jsonl'),
      [
        JSON.stringify({
          type: 'assistant',
          uuid: 'a1',
          timestamp: '2026-12-10T04:00:00.000Z',
          message: {
            model: 'claude-opus-5-5',
            usage: {
              input_tokens: 120,
              cache_creation_input_tokens: 14_880,
              cache_read_input_tokens: 70_000,
              output_tokens: 600,
            },
            content: [{ type: 'text', text: 'Completed audit.' }],
          },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'syn-ignore',
          isApiErrorMessage: true,
          message: {
            model: '<synthetic>',
            usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
            content: [{ type: 'text', text: 'Synthetic notice' }],
          },
        }),
      ].join('\n'),
      'utf-8',
    );

    const adapter = new ClaudeAdapter(claudeRoot, () => true);
    const sessions = adapter.poll(1_796_800_020_000);
    expect(sessions[0].contextTokens).toBe(85_000);
  });

  it('reads sibling .claude.json cachedUsageUtilization for Desktop/sdk-cli users, updates on mtime change, and survives transient half-written JSON', () => {
    const fakeHome = makeTempDir('nexus-claude-home-');
    const claudeRoot = path.join(fakeHome, '.claude');
    const claudeJsonPath = path.join(fakeHome, '.claude.json');
    fs.mkdirSync(path.join(claudeRoot, 'sessions'), { recursive: true });

    const nowMs = Date.parse('2026-12-10T16:00:00Z');
    fs.writeFileSync(
      claudeJsonPath,
      JSON.stringify({
        cachedUsageUtilization: {
          fetchedAtMs: 1_796_917_711_449,
          utilization: {
            five_hour: {
              utilization: 36,
              utilization_precise: 35.3,
              resets_at: '2026-12-10T20:10:00.108858+00:00',
            },
            seven_day: {
              utilization: 3,
              utilization_precise: 2.3,
              resets_at: '2026-12-17T13:00:00.108879+00:00',
            },
          },
        },
      }),
      'utf-8',
    );

    const adapter = new ClaudeAdapter(claudeRoot, () => true);
    adapter.poll(nowMs);
    const q1 = adapter.getLatestQuota(nowMs);
    expect(q1?.provider).toBe('claude');
    expect(q1?.fiveHour?.remainingPct).toBe(64);
    expect(q1?.weekly?.remainingPct).toBe(97);

    // Transiently half-written JSON -> preserves last good quota rather than returning null
    fs.writeFileSync(claudeJsonPath, '{"cachedUsageUtilization": {', 'utf-8');
    const brokenTimeSec = Math.floor(nowMs / 1000) + 10;
    fs.utimesSync(claudeJsonPath, brokenTimeSec, brokenTimeSec);
    expect(adapter.getLatestQuota(nowMs + 10_000)?.fiveHour?.remainingPct).toBe(64);

    // Subsequent clean write -> refreshes quota
    fs.writeFileSync(
      claudeJsonPath,
      JSON.stringify({
        cachedUsageUtilization: {
          fetchedAtMs: 1_796_918_000_000,
          utilization: {
            five_hour: {
              utilization: 45,
              resets_at: '2026-12-10T20:10:00.108858+00:00',
            },
            seven_day: {
              utilization: 4,
              resets_at: '2026-12-17T13:00:00.108879+00:00',
            },
          },
        },
      }),
      'utf-8',
    );
    const updatedTimeSec = brokenTimeSec + 10;
    fs.utimesSync(claudeJsonPath, updatedTimeSec, updatedTimeSec);
    const q2 = adapter.getLatestQuota(nowMs + 20_000);
    expect(q2?.fiveHour?.remainingPct).toBe(55);
    expect(q2?.weekly?.remainingPct).toBe(96);
  });
});

describe('CodexAdapter', () => {
  it('reads Codex Desktop and CLI threads from state_5.sqlite, filters guardian_review subthreads, and parses rollout task_started / task_complete', () => {
    const codexRoot = makeTempDir('nexus-codex-');
    const dbPath = path.join(codexRoot, 'state_5.sqlite');
    const rolloutRunning = path.join(codexRoot, 'rollout-run.jsonl');
    const rolloutDone = path.join(codexRoot, 'rollout-done.jsonl');

    fs.writeFileSync(
      rolloutRunning,
      [
        JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } }),
        JSON.stringify({
          type: 'response_item',
          payload: { type: 'function_call', name: 'shell', call_id: 'c1' },
        }),
      ].join('\n'),
      'utf-8',
    );

    fs.writeFileSync(
      rolloutDone,
      [
        JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 't2' } }),
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'task_complete',
            turn_id: 't2',
            last_agent_message: 'Completed migration and all 42 tests passed.',
          },
        }),
      ].join('\n'),
      'utf-8',
    );

    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE threads (
        id text PRIMARY KEY,
        rollout_path text NOT NULL DEFAULT "",
        cwd text NOT NULL DEFAULT "",
        title text NOT NULL DEFAULT "",
        preview text NOT NULL DEFAULT "",
        name text,
        first_user_message text NOT NULL DEFAULT "",
        thread_source text NOT NULL DEFAULT "user",
        originator text NOT NULL DEFAULT "",
        approval_mode text NOT NULL DEFAULT "on-request",
        archived integer NOT NULL DEFAULT 0,
        created_at_ms integer NOT NULL DEFAULT 0,
        updated_at_ms integer NOT NULL DEFAULT 0
      );
    `);

    const ins = db.prepare(`
      INSERT INTO threads (
        id, rollout_path, cwd, title, preview, thread_source, originator, archived, created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    ins.run(
      'th-desktop-done',
      rolloutDone,
      'D:\\Work\\demo-docs',
      'Epub parser fix',
      'Old preview',
      'user',
      'Codex Desktop',
      0,
      1_796_700_000_000,
      1_796_700_080_000,
    );
    ins.run(
      'th-cli-run',
      rolloutRunning,
      'D:\\Work\\Game',
      'Shader pipeline optimization',
      'Working...',
      'user',
      'codex_cli_rs',
      0,
      1_796_700_010_000,
      1_796_700_090_000,
    );
    ins.run(
      'th-guardian',
      rolloutDone,
      'D:\\Work\\demo-docs',
      'Internal guardian check',
      '',
      'guardian_review',
      'Codex Desktop',
      0,
      1_796_700_000_000,
      1_796_700_085_000,
    );
    db.close();

    const adapter = new CodexAdapter(codexRoot);
    const sessions = adapter.poll(1_796_700_091_000);

    expect(sessions.map((s) => s.rawId).sort()).toEqual(['th-cli-run', 'th-desktop-done']);

    const deskDone = sessions.find((s) => s.rawId === 'th-desktop-done')!;
    expect(deskDone.surface).toBe('desktop');
    expect(deskDone.projectName).toBe('demo-docs');
    expect(deskDone.phase).toBe('READY_REVIEW');
    expect(deskDone.previewText).toContain('Completed migration and all 42 tests passed.');

    const cliRun = sessions.find((s) => s.rawId === 'th-cli-run')!;
    expect(cliRun.surface).toBe('terminal');
    expect(cliRun.projectName).toBe('Game');
    expect(cliRun.phase).toBe('RUNNING');
    expect(cliRun.activeTool).toBe('shell');
  });

  it('keeps Codex session RUNNING when >64KB tool output pushes task_started out of tail window, and marks turn_aborted as IDLE', () => {
    const codexRoot = makeTempDir('nexus-codex-large-');
    const dbPath = path.join(codexRoot, 'state_5.sqlite');
    const rolloutLargeRunning = path.join(codexRoot, 'rollout-large.jsonl');
    const rolloutAborted = path.join(codexRoot, 'rollout-aborted.jsonl');

    const hugeOutput = 'x'.repeat(70_000);
    fs.writeFileSync(
      rolloutLargeRunning,
      [
        JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } }),
        JSON.stringify({
          type: 'response_item',
          payload: { type: 'function_call_output', output: hugeOutput },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: { type: 'function_call', name: 'shell', call_id: 'c2' },
        }),
      ].join('\n'),
      'utf-8',
    );

    fs.writeFileSync(
      rolloutAborted,
      [
        JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 't2' } }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'turn_aborted', turn_id: 't2' } }),
      ].join('\n'),
      'utf-8',
    );

    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE threads (
        id text PRIMARY KEY,
        rollout_path text NOT NULL DEFAULT "",
        cwd text NOT NULL DEFAULT "",
        title text NOT NULL DEFAULT "",
        preview text NOT NULL DEFAULT "",
        name text,
        first_user_message text NOT NULL DEFAULT "",
        thread_source text NOT NULL DEFAULT "user",
        originator text NOT NULL DEFAULT "",
        approval_mode text NOT NULL DEFAULT "on-request",
        archived integer NOT NULL DEFAULT 0,
        created_at_ms integer NOT NULL DEFAULT 0,
        updated_at_ms integer NOT NULL DEFAULT 0
      );
    `);
    const ins = db.prepare(
      'INSERT INTO threads (id, rollout_path, cwd, title, thread_source, originator, archived, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, 0, 1000, 2000)',
    );
    ins.run('th-large', rolloutLargeRunning, 'D:\\Work\\Game', 'Large build', 'user', 'codex_cli_rs');
    ins.run('th-abort', rolloutAborted, 'D:\\Work\\demo-core', 'Aborted run', 'user', 'Codex Desktop');
    db.close();

    const adapter = new CodexAdapter(codexRoot);
    const sessions = adapter.poll(3000);

    expect(sessions.find((s) => s.rawId === 'th-large')?.phase).toBe('RUNNING');
    expect(sessions.find((s) => s.rawId === 'th-abort')?.phase).toBe('IDLE');
  });

  it('knows when the current Codex turn began, even after its first event has left the tail window', () => {
    const codexRoot = makeTempDir('nexus-codex-turn-start-');
    const rollout = path.join(codexRoot, 'rollout.jsonl');
    const startedAt = Date.parse('2026-12-20T08:00:00.000Z');
    const event = (type: string, atMs?: number) =>
      JSON.stringify({
        ...(atMs === undefined ? {} : { timestamp: new Date(atMs).toISOString() }),
        type: 'event_msg',
        payload: { type, turn_id: 't' },
      });
    fs.writeFileSync(
      rollout,
      `${[event('task_started', startedAt - 60_000), event('task_complete'), event('task_started', startedAt)].join('\n')}\n`,
    );
    const db = new DatabaseSync(path.join(codexRoot, 'state_5.sqlite'));
    db.exec(`
      CREATE TABLE threads (
        id text PRIMARY KEY, rollout_path text NOT NULL, cwd text NOT NULL, title text NOT NULL,
        preview text NOT NULL DEFAULT "", name text, first_user_message text NOT NULL DEFAULT "",
        thread_source text NOT NULL DEFAULT "user", originator text NOT NULL DEFAULT "",
        approval_mode text NOT NULL DEFAULT "on-request", archived integer NOT NULL DEFAULT 0,
        created_at_ms integer NOT NULL DEFAULT 0, updated_at_ms integer NOT NULL DEFAULT 0
      );
    `);
    db.prepare(
      'INSERT INTO threads (id, rollout_path, cwd, title, originator, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, 1000, 2000)',
    ).run('th', rollout, 'D:\\Work\\Game', 'Build', 'Codex Desktop');
    db.close();

    const adapter = new CodexAdapter(codexRoot);
    expect(adapter.poll(3000)[0]).toMatchObject({ phase: 'RUNNING', turnStartedAtMs: startedAt });

    fs.appendFileSync(
      rollout,
      `${JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', output: 'x'.repeat(70_000) } })}\n`,
    );
    expect(adapter.poll(4000)[0]).toMatchObject({ phase: 'RUNNING', turnStartedAtMs: startedAt });
  });

  it('extracts Codex contextTokens and retains last non-null rate_limits even when trailing token_count events have null primary/secondary', () => {
    const codexRoot = makeTempDir('nexus-codex-quota-');
    const dbPath = path.join(codexRoot, 'state_5.sqlite');
    const rolloutPath = path.join(codexRoot, 'rollout-quota.jsonl');

    fs.writeFileSync(
      rolloutPath,
      [
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              last_token_usage: { input_tokens: 64_000, cached_input_tokens: 60_000, output_tokens: 300 },
            },
            rate_limits: {
              plan_type: 'plus',
              primary: { used_percent: 18, window_minutes: 300, resets_at: 1_900_000_000 },
              secondary: { used_percent: 64, window_minutes: 10080, resets_at: 1_900_400_000 },
            },
          },
        }),
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              last_token_usage: { input_tokens: 117_387, cached_input_tokens: 116_864, output_tokens: 152 },
            },
            rate_limits: {
              plan_type: null,
              primary: null,
              secondary: null,
            },
          },
        }),
        JSON.stringify({
          type: 'event_msg',
          payload: { type: 'task_complete', turn_id: 'tq1', last_agent_message: 'Done' },
        }),
      ].join('\n'),
      'utf-8',
    );

    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE threads (
        id text PRIMARY KEY,
        rollout_path text NOT NULL DEFAULT "",
        cwd text NOT NULL DEFAULT "",
        title text NOT NULL DEFAULT "",
        preview text NOT NULL DEFAULT "",
        name text,
        first_user_message text NOT NULL DEFAULT "",
        thread_source text NOT NULL DEFAULT "user",
        originator text NOT NULL DEFAULT "",
        approval_mode text NOT NULL DEFAULT "on-request",
        archived integer NOT NULL DEFAULT 0,
        created_at_ms integer NOT NULL DEFAULT 0,
        updated_at_ms integer NOT NULL DEFAULT 0
      );
    `);
    db.prepare(
      'INSERT INTO threads (id, rollout_path, cwd, title, thread_source, originator, archived, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, 0, 1000, 5000)',
    ).run('th-quota', rolloutPath, 'D:\\Work\\demo-core', 'Quota check', 'user', 'codex_cli_rs');
    db.close();

    const adapter = new CodexAdapter(codexRoot);
    const sessions = adapter.poll(1_800_000_000_000);
    expect(sessions[0].contextTokens).toBe(117_387);

    const quota = adapter.getLatestQuota();
    expect(quota?.provider).toBe('codex');
    expect(quota?.fiveHour?.remainingPct).toBe(82);
    expect(quota?.weekly?.remainingPct).toBe(36);
  });

  it('retains active thread quota & contextTokens when >64KB tool output pushes earlier token_count out of tail window, without regressing to an older unarchived thread quota', () => {
    const codexRoot = makeTempDir('nexus-codex-bigtail-');
    const dbPath = path.join(codexRoot, 'state_5.sqlite');
    const rolloutOlder = path.join(codexRoot, 'rollout-older.jsonl');
    const rolloutActive = path.join(codexRoot, 'rollout-active.jsonl');

    fs.writeFileSync(
      rolloutOlder,
      [
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: { last_token_usage: { input_tokens: 20_000 } },
            rate_limits: {
              plan_type: 'plus',
              primary: { used_percent: 10, window_minutes: 300, resets_at: 1_900_000_000 },
            },
          },
        }),
      ].join('\n'),
      'utf-8',
    );
    const oldTimeSec = 1_799_990_000;
    fs.utimesSync(rolloutOlder, oldTimeSec, oldTimeSec);

    const activeFirstLine = JSON.stringify({
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: { last_token_usage: { input_tokens: 95_000 } },
        rate_limits: {
          plan_type: 'plus',
          primary: { used_percent: 92, window_minutes: 300, resets_at: 1_900_000_000 },
        },
      },
    });
    fs.writeFileSync(rolloutActive, `${activeFirstLine}\n`, 'utf-8');
    const activeTime1Sec = 1_800_000_000;
    fs.utimesSync(rolloutActive, activeTime1Sec, activeTime1Sec);

    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE threads (
        id text PRIMARY KEY,
        rollout_path text NOT NULL DEFAULT "",
        cwd text NOT NULL DEFAULT "",
        title text NOT NULL DEFAULT "",
        preview text NOT NULL DEFAULT "",
        name text,
        first_user_message text NOT NULL DEFAULT "",
        thread_source text NOT NULL DEFAULT "user",
        originator text NOT NULL DEFAULT "",
        approval_mode text NOT NULL DEFAULT "on-request",
        archived integer NOT NULL DEFAULT 0,
        created_at_ms integer NOT NULL DEFAULT 0,
        updated_at_ms integer NOT NULL DEFAULT 0
      );
    `);
    const ins = db.prepare(
      'INSERT INTO threads (id, rollout_path, cwd, title, thread_source, originator, archived, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)',
    );
    ins.run('th-older', rolloutOlder, 'D:\\Work\\demo-docs', 'Old task', 'user', 'codex_cli_rs', oldTimeSec * 1000, oldTimeSec * 1000);
    ins.run('th-active', rolloutActive, 'D:\\Work\\demo-core', 'Active heavy task', 'user', 'codex_cli_rs', activeTime1Sec * 1000, activeTime1Sec * 1000);
    db.close();

    const adapter = new CodexAdapter(codexRoot);
    const s1 = adapter.poll(activeTime1Sec * 1000 + 1000);
    expect(s1.find((s) => s.rawId === 'th-active')?.contextTokens).toBe(95_000);
    expect(adapter.getLatestQuota()?.fiveHour?.remainingPct).toBe(8);

    // Append >70KB tool output pushing activeFirstLine out of 64KB tail
    const hugeChunk = JSON.stringify({
      type: 'response_item',
      payload: { type: 'function_call_output', output: 'z'.repeat(72_000) },
    });
    fs.appendFileSync(rolloutActive, `${hugeChunk}\n`, 'utf-8');
    const activeTime2Sec = activeTime1Sec + 30;
    fs.utimesSync(rolloutActive, activeTime2Sec, activeTime2Sec);

    const s2 = adapter.poll(activeTime2Sec * 1000 + 1000);
    expect(s2.find((s) => s.rawId === 'th-active')?.contextTokens).toBe(95_000);
    // Must stay 8%, NOT regress to th-older's 90%!
    expect(adapter.getLatestQuota()?.fiveHour?.remainingPct).toBe(8);
  });

  it('excludes Codex thread_source="subagent" child threads and keeps Claude mid-turn tool_use/api-request transcripts in RUNNING even when session json status is idle or omitted', () => {
    // 1. Codex subagent exclusion
    const codexRoot = makeTempDir('nexus-codex-sub-');
    const dbPath = path.join(codexRoot, 'state_5.sqlite');
    const rolloutSubDone = path.join(codexRoot, 'rollout-sub.jsonl');
    const rolloutUserRun = path.join(codexRoot, 'rollout-user.jsonl');
    fs.writeFileSync(
      rolloutSubDone,
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'task_complete', turn_id: 'sub-1', last_agent_message: 'Subagent step done' },
      }),
      'utf-8',
    );
    fs.writeFileSync(
      rolloutUserRun,
      JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'main-1' } }),
      'utf-8',
    );

    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE threads (
        id text PRIMARY KEY,
        rollout_path text NOT NULL DEFAULT "",
        cwd text NOT NULL DEFAULT "",
        title text NOT NULL DEFAULT "",
        preview text NOT NULL DEFAULT "",
        name text,
        first_user_message text NOT NULL DEFAULT "",
        thread_source text NOT NULL DEFAULT "user",
        originator text NOT NULL DEFAULT "",
        approval_mode text NOT NULL DEFAULT "on-request",
        archived integer NOT NULL DEFAULT 0,
        created_at_ms integer NOT NULL DEFAULT 0,
        updated_at_ms integer NOT NULL DEFAULT 0
      );
    `);
    const ins = db.prepare(
      'INSERT INTO threads (id, rollout_path, cwd, title, thread_source, originator, archived, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)',
    );
    ins.run('th-sub-child', rolloutSubDone, 'D:\\Work\\demo-core', 'Subagent slice', 'subagent', 'Codex Desktop', 1000, 2000);
    ins.run('th-main-user', rolloutUserRun, 'D:\\Work\\demo-core', 'Main Codex task', 'user', 'Codex Desktop', 1000, 2000);
    db.close();

    const codexSessions = new CodexAdapter(codexRoot).poll(3000);
    expect(codexSessions.map((s) => s.rawId)).toEqual(['th-main-user']);
    expect(codexSessions[0].phase).toBe('RUNNING');

    // 2. Claude mid-turn JSONL detection when sessions/*.json omits status or says "idle"
    const claudeRoot = makeTempDir('nexus-claude-midturn-');
    const sessionsDir = path.join(claudeRoot, 'sessions');
    const projectDir = path.join(claudeRoot, 'projects', 'D--Work-demo-core');
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });

    const nowSec = 1_800_100_000;
    const nowMs = nowSec * 1000;
    fs.writeFileSync(
      path.join(sessionsDir, 'sess-mid.json'),
      JSON.stringify({
        pid: 7777,
        sessionId: 'sess-mid',
        cwd: 'D:\\Work\\demo-core',
        entrypoint: 'claude-desktop',
        status: 'idle',
      }),
      'utf-8',
    );
    const jsonlPath = path.join(projectDir, 'sess-mid.jsonl');
    fs.writeFileSync(
      jsonlPath,
      [
        JSON.stringify({
          type: 'assistant',
          uuid: 'step-1',
          message: {
            stop_reason: 'tool_use',
            content: [
              { type: 'text', text: '第 1 步排查完毕，正在运行测试验证...' },
              { type: 'tool_use', name: 'PowerShell', input: { command: 'npm test' } },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          message: { content: [{ type: 'tool_result', content: 'PASS' }] },
        }),
        JSON.stringify({ type: 'api-request', timestamp: new Date(nowMs).toISOString() }),
      ].join('\n'),
      'utf-8',
    );
    fs.utimesSync(jsonlPath, nowSec, nowSec);

    const claudeAdapter = new ClaudeAdapter(claudeRoot, () => true);
    const midPoll = claudeAdapter.poll(nowMs + 5000);
    expect(midPoll[0].phase).toBe('RUNNING');

    // Once end_turn final text arrives -> transitions to READY_REVIEW
    fs.appendFileSync(
      jsonlPath,
      `\n${JSON.stringify({
        type: 'assistant',
        uuid: 'step-2-final',
        message: {
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: '全部修复与验证已完成。' }],
        },
      })}\n`,
      'utf-8',
    );
    fs.utimesSync(jsonlPath, nowSec + 10, nowSec + 10);
    const finalPoll = claudeAdapter.poll(nowMs + 12_000);
    expect(finalPoll[0].phase).toBe('READY_REVIEW');
  });

  it('excludes headless non-interactive Claude (sdk-cli / non-interactive kind / Temp cwd) and Codex (exec / Temp cwd) backend invocations while preserving real interactive terminals', () => {
    const claudeRoot = makeTempDir('nexus-claude-headless-');
    const sessionsDir = path.join(claudeRoot, 'sessions');
    const projectDir = path.join(claudeRoot, 'projects', 'D--Work-demo-trader');
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });

    // 1. Claude sdk-cli session (claude -p) -> MUST be excluded
    fs.writeFileSync(
      path.join(sessionsDir, 'sdk-1.json'),
      JSON.stringify({
        pid: 8101,
        sessionId: 'sess-sdk-cli',
        cwd: 'D:\\Work\\demo-trader',
        entrypoint: 'sdk-cli',
        status: 'idle',
      }),
      'utf-8',
    );
    fs.writeFileSync(
      path.join(projectDir, 'sess-sdk-cli.jsonl'),
      JSON.stringify({
        type: 'assistant',
        entrypoint: 'sdk-cli',
        message: { content: [{ type: 'text', text: 'Headless print output' }] },
      }),
      'utf-8',
    );

    // 2. Claude session whose JSON omitted entrypoint, but transcript JSONL records entrypoint="sdk-cli" -> MUST be excluded
    fs.writeFileSync(
      path.join(sessionsDir, 'sdk-2.json'),
      JSON.stringify({
        pid: 8102,
        sessionId: 'sess-jsonl-sdk',
        cwd: 'D:\\Work\\demo-trader',
        status: 'idle',
      }),
      'utf-8',
    );
    fs.writeFileSync(
      path.join(projectDir, 'sess-jsonl-sdk.jsonl'),
      [
        JSON.stringify({ type: 'user', entrypoint: 'sdk-cli' }),
        JSON.stringify({
          type: 'assistant',
          entrypoint: 'sdk-cli',
          message: { content: [{ type: 'text', text: 'SDK transcript output' }] },
        }),
      ].join('\n'),
      'utf-8',
    );

    // 3. Claude terminal session in AppData\Local\Temp -> MUST be excluded
    fs.writeFileSync(
      path.join(sessionsDir, 'temp-3.json'),
      JSON.stringify({
        pid: 8103,
        sessionId: 'sess-temp-cli',
        cwd: 'C:\\Users\\dev\\AppData\\Local\\Temp\\worker-9',
        entrypoint: 'cli',
        status: 'running',
      }),
      'utf-8',
    );

    // 4. Genuine interactive Claude CLI session -> MUST be kept
    fs.writeFileSync(
      path.join(sessionsDir, 'real-4.json'),
      JSON.stringify({
        pid: 8104,
        sessionId: 'sess-real-cli',
        cwd: 'D:\\Work\\demo-trader',
        kind: 'interactive',
        entrypoint: 'cli',
        status: 'running',
      }),
      'utf-8',
    );

    const claudeSessions = new ClaudeAdapter(claudeRoot, () => true).poll(10_000);
    expect(claudeSessions.map((s) => s.rawId)).toEqual(['sess-real-cli']);

    // 5. Codex headless exec & Temp CLI threads -> MUST be excluded
    const codexRoot = makeTempDir('nexus-codex-headless-');
    const dbPath = path.join(codexRoot, 'state_5.sqlite');
    const rolloutDone = path.join(codexRoot, 'rollout-done.jsonl');
    fs.writeFileSync(
      rolloutDone,
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'task_complete', turn_id: 't1', last_agent_message: 'Done' },
      }),
      'utf-8',
    );
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE threads (
        id text PRIMARY KEY,
        rollout_path text NOT NULL DEFAULT "",
        cwd text NOT NULL DEFAULT "",
        title text NOT NULL DEFAULT "",
        preview text NOT NULL DEFAULT "",
        name text,
        first_user_message text NOT NULL DEFAULT "",
        thread_source text NOT NULL DEFAULT "user",
        originator text NOT NULL DEFAULT "",
        approval_mode text NOT NULL DEFAULT "on-request",
        archived integer NOT NULL DEFAULT 0,
        created_at_ms integer NOT NULL DEFAULT 0,
        updated_at_ms integer NOT NULL DEFAULT 0
      );
    `);
    const ins = db.prepare(
      'INSERT INTO threads (id, rollout_path, cwd, title, thread_source, originator, archived, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, 0, 1000, 2000)',
    );
    ins.run('codex-exec-1', rolloutDone, 'D:\\Work\\demo-trader', 'Headless exec', 'exec', 'codex_exec');
    ins.run('codex-temp-2', rolloutDone, 'C:\\Users\\dev\\AppData\\Local\\Temp', 'Temp CLI', 'user', 'codex_cli_rs');
    ins.run('codex-real-3', rolloutDone, 'D:\\Work\\demo-trader', 'Interactive CLI', 'user', 'codex_cli_rs');
    db.close();

    const codexSessions = new CodexAdapter(codexRoot).poll(3000);
    expect(codexSessions.map((s) => s.rawId)).toEqual(['codex-real-3']);
  });

  it('reports which desktop session a Claude process belongs to and when its current turn began', () => {
    const claudeRoot = makeTempDir('nexus-claude-host-id-');
    const sessionsDir = path.join(claudeRoot, 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const nowMs = 1_797_804_830_126;
    const hostId = 'local_11111111-1111-4111-8111-111111111111';
    const write = (sessionId: string, extra: Record<string, unknown>) =>
      fs.writeFileSync(
        path.join(sessionsDir, `${sessionId}.json`),
        JSON.stringify({
          pid: 100,
          sessionId,
          cwd: 'D:\\Work\\demo-slides',
          startedAt: nowMs - 3_600_000,
          statusUpdatedAt: nowMs - 1000,
          entrypoint: 'claude-desktop',
          status: 'busy',
          ...extra,
        }),
        'utf-8',
      );
    write('good', { hostSessionId: hostId, promptedAt: nowMs - 90_000 });
    // The value ends up in a link, so anything but the expected shape is dropped
    write('odd', { hostSessionId: 'local_1&x=https://example.com', promptedAt: 'yesterday' });
    write('none', {});

    const byId = new Map(
      new ClaudeAdapter(claudeRoot, () => true).poll(nowMs).map((s) => [s.rawId, s]),
    );
    expect(byId.get('good')?.hostSessionId).toBe(hostId);
    expect(byId.get('good')?.turnStartedAtMs).toBe(nowMs - 90_000);
    expect(byId.get('odd')?.hostSessionId).toBeUndefined();
    expect(byId.get('odd')?.turnStartedAtMs).toBeUndefined();
    expect(byId.get('none')?.hostSessionId).toBeUndefined();
  });

  it('detects Claude Desktop status="waiting" and waitingFor="permission prompt" as WAITING_ACTION even after 180s mid-turn timeout', () => {
    const claudeRoot = makeTempDir('nexus-claude-waiting-');
    const sessionsDir = path.join(claudeRoot, 'sessions');
    const projectDir = path.join(claudeRoot, 'projects', 'D--Work-demo-slides');
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });

    const blockedAtMs = 1_797_804_830_126;
    const pollNowMs = blockedAtMs + 600_000; // 10 minutes later (>180s mid-turn window!)

    fs.writeFileSync(
      path.join(sessionsDir, '34532.json'),
      JSON.stringify({
        pid: 34532,
        sessionId: 'fe2fc5bf-wait',
        cwd: 'D:\\Work\\demo-slides',
        startedAt: blockedAtMs - 300_000,
        updatedAt: blockedAtMs,
        statusUpdatedAt: blockedAtMs,
        kind: 'interactive',
        entrypoint: 'claude-desktop',
        name: 'Slides-Claude',
        status: 'waiting',
        waitingFor: 'permission prompt',
      }),
      'utf-8',
    );
    const jsonlPath = path.join(projectDir, 'fe2fc5bf-wait.jsonl');
    fs.writeFileSync(
      jsonlPath,
      JSON.stringify({
        type: 'assistant',
        uuid: 'u-wait-1',
        message: {
          stop_reason: 'tool_use',
          content: [
            {
              type: 'tool_use',
              name: 'PowerShell',
              input: { command: 'npm run build' },
            },
          ],
        },
      }),
      'utf-8',
    );
    const blockedSec = Math.floor(blockedAtMs / 1000);
    fs.utimesSync(jsonlPath, blockedSec, blockedSec);

    const adapter = new ClaudeAdapter(claudeRoot, () => true);
    const waitingPoll = adapter.poll(pollNowMs);
    expect(waitingPoll).toHaveLength(1);
    expect(waitingPoll[0].phase).toBe('WAITING_ACTION');
    expect(waitingPoll[0].waitReason).toBe('permission');
    expect(waitingPoll[0].pendingActionText).toContain('PowerShell');
    expect(waitingPoll[0].pendingActionText).toContain('npm run build');
    expect(waitingPoll[0].turnMarker).toBe(`wait:${blockedAtMs}`);

    // Once approved and Claude flips back to running -> clears WAITING_ACTION immediately
    fs.writeFileSync(
      path.join(sessionsDir, '34532.json'),
      JSON.stringify({
        pid: 34532,
        sessionId: 'fe2fc5bf-wait',
        cwd: 'D:\\Work\\demo-slides',
        startedAt: blockedAtMs - 300_000,
        updatedAt: pollNowMs,
        statusUpdatedAt: pollNowMs,
        kind: 'interactive',
        entrypoint: 'claude-desktop',
        name: 'Slides-Claude',
        status: 'running',
      }),
      'utf-8',
    );
    const resumedPoll = adapter.poll(pollNowMs + 300);
    expect(resumedPoll[0].phase).toBe('RUNNING');
    expect(resumedPoll[0].waitReason).toBeUndefined();
  });

  it('tracks AdapterHealth schema drift for Codex (state_6.sqlite & broken threads table) and Claude (malformed sessions json & account switch quota clear)', () => {
    const nowMs = 1_800_500_000_000;

    // 1. Codex newer state_6.sqlite when state_5.sqlite is missing -> degraded
    const codexNewerRoot = makeTempDir('nexus-codex-newer-');
    const state6 = path.join(codexNewerRoot, 'state_6.sqlite');
    const db6 = new DatabaseSync(state6);
    db6.exec('CREATE TABLE threads (id text PRIMARY KEY);');
    db6.close();

    const codexNewerAdapter = new CodexAdapter(codexNewerRoot);
    codexNewerAdapter.poll(nowMs);
    expect(codexNewerAdapter.getHealth().status).toBe('degraded');
    expect(codexNewerAdapter.getHealth().degradedReason).toContain('state_6.sqlite');

    // 2. Codex threads table schema drift -> degraded
    const codexDriftRoot = makeTempDir('nexus-codex-drift-');
    const db5Path = path.join(codexDriftRoot, 'state_5.sqlite');
    const db5 = new DatabaseSync(db5Path);
    db5.exec('CREATE TABLE threads (id text PRIMARY KEY, archived integer DEFAULT 0);');
    db5.close();

    const codexDriftAdapter = new CodexAdapter(codexDriftRoot);
    codexDriftAdapter.poll(nowMs);
    expect(codexDriftAdapter.getHealth().status).toBe('degraded');
    expect(codexDriftAdapter.getHealth().degradedReason).toContain('state_5.sqlite');

    // 3. Claude malformed sessions/*.json -> degraded after consecutive failures / schema mismatch
    const claudeBadRoot = makeTempDir('nexus-claude-bad-');
    const badSessionsDir = path.join(claudeBadRoot, 'sessions');
    fs.mkdirSync(badSessionsDir, { recursive: true });
    fs.writeFileSync(path.join(badSessionsDir, '1.json'), JSON.stringify({ unexpected: true }), 'utf-8');
    const badClaude = new ClaudeAdapter(claudeBadRoot, () => true);
    badClaude.poll(nowMs);
    expect(badClaude.getHealth().status).toBe('degraded');
    expect(badClaude.getHealth().degradedReason).toContain('Claude');

    // 4. Claude account switch without cachedUsageUtilization clears previous account quota
    const claudeAcctRoot = makeTempDir('nexus-claude-acct-');
    const claudeCfg = path.join(claudeAcctRoot, '.claude.json');
    fs.mkdirSync(path.join(claudeAcctRoot, 'sessions'), { recursive: true });
    fs.writeFileSync(
      claudeCfg,
      JSON.stringify({
        oauthAccount: { accountUuid: 'acct-uuid-1', organizationUuid: 'org-1' },
        cachedUsageUtilization: {
          fetchedAtMs: nowMs,
          utilization: { five_hour: { utilization: 25 } },
        },
      }),
      'utf-8',
    );
    const acctAdapter = new ClaudeAdapter(claudeAcctRoot, () => true, claudeCfg);
    const q1 = acctAdapter.getLatestQuota(nowMs);
    expect(q1?.fiveHour?.remainingPct).toBe(75);
    expect(q1?.accountFingerprint).toMatch(/^claude:/);

    fs.writeFileSync(
      claudeCfg,
      JSON.stringify({
        oauthAccount: { accountUuid: 'acct-uuid-2', organizationUuid: 'org-2' },
      }),
      'utf-8',
    );
    const bumpSec = Math.floor(nowMs / 1000) + 10;
    fs.utimesSync(claudeCfg, bumpSec, bumpSec);
    const q2 = acctAdapter.getLatestQuota(nowMs + 10_000);
    expect(q2?.status).toBe('unavailable');
    expect(q2?.accountFingerprint).not.toBe(q1?.accountFingerprint);
  });
});
