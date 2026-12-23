import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { readJsonlTail } from '../../src/main/adapters/jsonlTailReader';
import { AntigravityAdapter } from '../../src/main/adapters/antigravityAdapter';

const tempDirs: string[] = [];

function makeTempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-nexus-agy-'));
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

function initSummariesDb(dbPath: string): DatabaseSync {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id text PRIMARY KEY,
      title text NOT NULL DEFAULT "",
      preview text NOT NULL DEFAULT "",
      step_count integer NOT NULL DEFAULT 0,
      last_modified_time datetime NOT NULL,
      workspace_uris text NOT NULL,
      status text NOT NULL DEFAULT "",
      source text NOT NULL DEFAULT "",
      project_id text NOT NULL DEFAULT "",
      agent_name text NOT NULL DEFAULT "",
      parent_conversation_id text NOT NULL DEFAULT "",
      nesting_depth integer NOT NULL DEFAULT 0,
      not_fully_idle numeric NOT NULL DEFAULT false,
      killed numeric NOT NULL DEFAULT false,
      last_user_input_time datetime NOT NULL,
      last_user_input_step_index integer NOT NULL DEFAULT -1,
      app_data_dir text NOT NULL DEFAULT ""
    );
  `);
  return db;
}

function writeTranscript(appDir: string, convId: string, lines: string[]): void {
  const logDir = path.join(appDir, 'brain', convId, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(path.join(logDir, 'transcript.jsonl'), lines.join('\n'), 'utf-8');
}

describe('readJsonlTail', () => {
  it('gracefully skips a truncated partial JSON line at EOF while parsing complete lines', () => {
    const root = makeTempRoot();
    const file = path.join(root, 'partial.jsonl');
    fs.writeFileSync(
      file,
      [
        JSON.stringify({ step_index: 1, type: 'USER', status: 'DONE' }),
        JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE' }),
        '{"step_index": 3, "type": "PLANNER_RES',
      ].join('\n'),
      'utf-8',
    );

    const parsed = readJsonlTail(file, 4096);
    expect(parsed).toHaveLength(2);
    expect(parsed[0].step_index).toBe(1);
    expect(parsed[1].step_index).toBe(2);
  });
});

describe('AntigravityAdapter', () => {
  it('distinguishes desktop/terminal/ide surfaces, aggregates subagents, avoids false positives on long sandboxed tests, and detects ask_question & plan feedback', () => {
    const geminiRoot = makeTempRoot();
    const desktopDir = path.join(geminiRoot, 'antigravity');
    const cliDir = path.join(geminiRoot, 'antigravity-cli');
    const ideDir = path.join(geminiRoot, 'antigravity-ide');

    const nowIso = new Date(1_796_700_000_000).toISOString();

    // 1. Desktop App DB: one running session executing long sandboxed test + 2 subagents, and one plan review idle session
    const desktopDb = initSummariesDb(path.join(desktopDir, 'conversation_summaries.db'));
    const insertStmt = desktopDb.prepare(`
      INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time,
        workspace_uris, status, parent_conversation_id, nesting_depth, last_user_input_time
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    // Running test command (sandboxed, 30s elapsed) -> MUST stay RUNNING (not false-alarm WAITING_ACTION)
    insertStmt.run(
      'conv-long-test',
      'Run full pytest suite',
      'Executing pytest...',
      12,
      nowIso,
      JSON.stringify(['file:///D:/Work/demo-video-app']),
      'CASCADE_RUN_STATUS_RUNNING',
      '',
      0,
      nowIso,
    );
    insertStmt.run(
      'sub-1',
      'Worker 1',
      '',
      4,
      nowIso,
      '[]',
      'CASCADE_RUN_STATUS_RUNNING',
      'conv-long-test',
      1,
      nowIso,
    );
    insertStmt.run(
      'sub-2',
      'Worker 2',
      '',
      3,
      nowIso,
      '[]',
      'CASCADE_RUN_STATUS_IDLE',
      'conv-long-test',
      1,
      nowIso,
    );
    writeTranscript(desktopDir, 'conv-long-test', [
      JSON.stringify({
        step_index: 11,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(1_796_700_000_000 - 30_000).toISOString(),
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'pytest', BypassSandbox: false } }],
      }),
    ]);

    // Idle right after writing a plan artifact with RequestFeedback: true -> WAITING_ACTION (plan_review)
    insertStmt.run(
      'conv-plan',
      'Architecture refactor plan',
      'Created implementation_plan.md',
      8,
      nowIso,
      JSON.stringify(['file:///D:/Work/demo-core']),
      'CASCADE_RUN_STATUS_IDLE',
      '',
      0,
      nowIso,
    );
    writeTranscript(desktopDir, 'conv-plan', [
      JSON.stringify({
        step_index: 7,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [
          {
            name: 'write_file',
            args: {
              Path: 'C:/brain/implementation_plan.md',
              ArtifactMetadata: { RequestFeedback: true, UserFacing: true },
            },
          },
        ],
      }),
      JSON.stringify({
        step_index: 8,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'Please review the implementation plan.',
        tool_calls: [],
      }),
    ]);
    desktopDb.close();

    // 2. CLI DB: session currently paused on ask_question -> WAITING_ACTION (question)
    const cliDb = initSummariesDb(path.join(cliDir, 'conversation_summaries.db'));
    cliDb
      .prepare(
        `INSERT INTO conversation_summaries (
          conversation_id, title, preview, step_count, last_modified_time,
          workspace_uris, status, parent_conversation_id, nesting_depth, last_user_input_time
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'conv-ask',
        'Clarify deployment target',
        'Which cluster?',
        5,
        nowIso,
        JSON.stringify(['file:///D:/Work/demo-exchange']),
        'CASCADE_RUN_STATUS_RUNNING',
        '',
        0,
        nowIso,
      );
    writeTranscript(cliDir, 'conv-ask', [
      JSON.stringify({
        step_index: 5,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [
          {
            name: 'ask_question',
            args: { questions: [{ question: 'Select target environment?' }] },
          },
        ],
      }),
    ]);
    cliDb.close();

    // 3. IDE DB: normal finished session -> READY_REVIEW
    const ideDb = initSummariesDb(path.join(ideDir, 'conversation_summaries.db'));
    ideDb
      .prepare(
        `INSERT INTO conversation_summaries (
          conversation_id, title, preview, step_count, last_modified_time,
          workspace_uris, status, parent_conversation_id, nesting_depth, last_user_input_time
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'conv-done',
        'Fix chart tooltip',
        'Tooltip alignment fixed and verified.',
        6,
        nowIso,
        JSON.stringify(['file:///D:/Work/demo-docs']),
        'CASCADE_RUN_STATUS_IDLE',
        '',
        0,
        nowIso,
      );
    ideDb.close();

    const adapter = new AntigravityAdapter(geminiRoot);
    const sessions = adapter.poll(1_796_700_005_000);

    // Subagents sub-1 & sub-2 should NOT appear as standalone cards
    expect(sessions.map((s) => s.rawId).sort()).toEqual([
      'conv-ask',
      'conv-done',
      'conv-long-test',
      'conv-plan',
    ]);

    const longTest = sessions.find((s) => s.rawId === 'conv-long-test')!;
    expect(longTest.surface).toBe('desktop');
    expect(longTest.projectName).toBe('demo-video-app');
    expect(longTest.subagentCount).toBe(2);
    expect(longTest.phase).toBe('RUNNING');
    expect(longTest.activeTool).toBe('run_command');
    expect(longTest.turnStartedAtMs).toBe(longTest.startedAtMs);

    const planWait = sessions.find((s) => s.rawId === 'conv-plan')!;
    expect(planWait.surface).toBe('desktop');
    expect(planWait.phase).toBe('WAITING_ACTION');
    expect(planWait.waitReason).toBe('plan_review');

    const askWait = sessions.find((s) => s.rawId === 'conv-ask')!;
    expect(askWait.surface).toBe('terminal');
    expect(askWait.projectName).toBe('demo-exchange');
    expect(askWait.phase).toBe('WAITING_ACTION');
    expect(askWait.waitReason).toBe('question');
    expect(askWait.pendingActionText).toContain('Select target environment?');

    const ideDone = sessions.find((s) => s.rawId === 'conv-done')!;
    expect(ideDone.surface).toBe('ide');
    expect(ideDone.phase).toBe('READY_REVIEW');
  });

  it('keeps 0-step empty conversations IDLE, penetrates child subagent WAITING_ACTION onto parent card, and skips >24h stale RequestFeedback plans', () => {
    const geminiRoot = makeTempRoot();
    const cliDir = path.join(geminiRoot, 'antigravity-cli');
    const nowMs = 1_796_700_000_000;
    const nowIso = new Date(nowMs).toISOString();
    const staleIso = new Date(nowMs - 36 * 3600 * 1000).toISOString();

    const db = initSummariesDb(path.join(cliDir, 'conversation_summaries.db'));
    const ins = db.prepare(`
      INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time,
        workspace_uris, status, parent_conversation_id, nesting_depth, last_user_input_time
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    // 1. Brand new empty 0-step session -> MUST be IDLE, not READY_REVIEW
    ins.run('conv-empty', '', '', 0, nowIso, '[]', 'CASCADE_RUN_STATUS_IDLE', '', 0, nowIso);

    // 2. Parent RUNNING while child subagent is blocked on BypassSandbox permission
    ins.run(
      'conv-parent',
      'Orchestrate deploy',
      'Running subagents',
      4,
      nowIso,
      JSON.stringify(['file:///D:/Work/demo-ops']),
      'CASCADE_RUN_STATUS_RUNNING',
      '',
      0,
      nowIso,
    );
    ins.run(
      'conv-child-blocked',
      'Deploy worker',
      '',
      3,
      nowIso,
      '[]',
      'CASCADE_RUN_STATUS_RUNNING',
      'conv-parent',
      1,
      nowIso,
    );
    writeTranscript(cliDir, 'conv-child-blocked', [
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(nowMs - 5000).toISOString(),
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'pnpm install', BypassSandbox: true } }],
      }),
    ]);

    // 3. 36-hour-old abandoned RequestFeedback plan -> MUST not resurrect as WAITING_ACTION
    ins.run('conv-stale-plan', 'Old plan', 'Done', 5, staleIso, '[]', 'CASCADE_RUN_STATUS_IDLE', '', 0, staleIso);
    writeTranscript(cliDir, 'conv-stale-plan', [
      JSON.stringify({
        step_index: 5,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [
          {
            name: 'write_file',
            args: {
              Path: 'C:/brain/old_plan.md',
              ArtifactMetadata: { RequestFeedback: true, UserFacing: true },
            },
          },
        ],
      }),
    ]);
    db.close();

    const adapter = new AntigravityAdapter(geminiRoot);
    const sessions = adapter.poll(nowMs);

    expect(adapter.isKnownSubagent('conv-child-blocked')).toBe(true);
    expect(sessions.find((s) => s.rawId === 'conv-empty')?.phase).toBe('IDLE');
    expect(sessions.find((s) => s.rawId === 'conv-stale-plan')?.phase).not.toBe('WAITING_ACTION');

    const parent = sessions.find((s) => s.rawId === 'conv-parent')!;
    expect(parent.phase).toBe('WAITING_ACTION');
    expect(parent.waitReason).toBe('permission');
    expect(parent.pendingActionText).toContain('pnpm install');
  });

  it('deduplicates same conversation_id across multiple Antigravity DBs keeping newest timestamp, maps CORTEX_TRAJECTORY_SOURCE_CLI to terminal, and keeps not_fully_idle=1 as RUNNING', () => {
    const geminiRoot = makeTempRoot();
    const desktopDir = path.join(geminiRoot, 'antigravity');
    const ideDir = path.join(geminiRoot, 'antigravity-ide');

    const newerMs = 1_796_720_000_000;
    const olderMs = 1_796_600_000_000;

    const desktopDb = initSummariesDb(path.join(desktopDir, 'conversation_summaries.db'));
    desktopDb
      .prepare(
        `INSERT INTO conversation_summaries (
          conversation_id, title, preview, step_count, last_modified_time,
          workspace_uris, status, source, not_fully_idle, parent_conversation_id, nesting_depth, last_user_input_time
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', 0, ?)`,
      )
      .run(
        'shared-conv',
        'CLI task indexed in shared DB',
        'Finished output',
        10,
        new Date(newerMs).toISOString(),
        JSON.stringify(['file:///D:/Work/demo-exchange']),
        'CASCADE_RUN_STATUS_IDLE',
        'CORTEX_TRAJECTORY_SOURCE_CLI',
        0,
        new Date(newerMs).toISOString(),
      );

    desktopDb
      .prepare(
        `INSERT INTO conversation_summaries (
          conversation_id, title, preview, step_count, last_modified_time,
          workspace_uris, status, source, not_fully_idle, parent_conversation_id, nesting_depth, last_user_input_time
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', 0, ?)`,
      )
      .run(
        'bg-task-conv',
        'Demo background render',
        'Waiting for task...',
        25,
        new Date(newerMs).toISOString(),
        JSON.stringify(['file:///D:/Work/demo-media']),
        'CASCADE_RUN_STATUS_IDLE',
        '',
        1,
        new Date(newerMs).toISOString(),
      );
    desktopDb.close();

    const ideDb = initSummariesDb(path.join(ideDir, 'conversation_summaries.db'));
    ideDb
      .prepare(
        `INSERT INTO conversation_summaries (
          conversation_id, title, preview, step_count, last_modified_time,
          workspace_uris, status, source, not_fully_idle, parent_conversation_id, nesting_depth, last_user_input_time
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', 0, ?)`,
      )
      .run(
        'shared-conv',
        'CLI task old IDE snapshot',
        'Older output',
        6,
        new Date(olderMs).toISOString(),
        JSON.stringify(['file:///D:/Work/demo-exchange']),
        'CASCADE_RUN_STATUS_IDLE',
        '',
        0,
        new Date(olderMs).toISOString(),
      );
    ideDb.close();

    const adapter = new AntigravityAdapter(geminiRoot);
    const sessions = adapter.poll(newerMs + 1000);

    const sharedMatches = sessions.filter((s) => s.rawId === 'shared-conv');
    expect(sharedMatches).toHaveLength(1);
    expect(sharedMatches[0].updatedAtMs).toBe(newerMs);
    expect(sharedMatches[0].surface).toBe('terminal');
    expect(sharedMatches[0].projectId).toBe('');

    const bgConv = sessions.find((s) => s.rawId === 'bg-task-conv')!;
    expect(bgConv.phase).toBe('RUNNING');
  });

  it('never lets Desktop FTS mirror IDLE row (even with newer timestamp) override an active RUNNING CLI session, and keeps mid-turn tool-output transcripts in RUNNING', () => {
    const geminiRoot = makeTempRoot();
    const desktopDir = path.join(geminiRoot, 'antigravity');
    const cliDir = path.join(geminiRoot, 'antigravity-cli');

    const tStart = 1_796_723_000_000;
    const tMirrorNewer = tStart + 45_000;

    // Authoritative CLI DB says RUNNING at tStart
    const cliDb = initSummariesDb(path.join(cliDir, 'conversation_summaries.db'));
    cliDb
      .prepare(
        `INSERT INTO conversation_summaries (
          conversation_id, title, preview, step_count, last_modified_time,
          workspace_uris, status, source, not_fully_idle, parent_conversation_id, nesting_depth, last_user_input_time
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', 0, ?)`,
      )
      .run(
        'cli-live-1',
        'Active CLI build',
        'Working...',
        521,
        new Date(tStart).toISOString(),
        JSON.stringify([`file:///C:/Users/${os.userInfo().username}`]),
        'CASCADE_RUN_STATUS_RUNNING',
        'CORTEX_TRAJECTORY_SOURCE_CLI',
        1,
        new Date(tStart).toISOString(),
      );
    cliDb.close();

    // Desktop App FTS mirror indexes step 527 45s later with fake CASCADE_RUN_STATUS_IDLE and empty title!
    const desktopDb = initSummariesDb(path.join(desktopDir, 'conversation_summaries.db'));
    desktopDb
      .prepare(
        `INSERT INTO conversation_summaries (
          conversation_id, title, preview, step_count, last_modified_time,
          workspace_uris, status, source, not_fully_idle, parent_conversation_id, nesting_depth, last_user_input_time
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', 0, ?)`,
      )
      .run(
        'cli-live-1',
        '',
        'Step 527 output',
        527,
        new Date(tMirrorNewer).toISOString(),
        JSON.stringify([`file:///C:/Users/${os.userInfo().username}`]),
        'CASCADE_RUN_STATUS_IDLE',
        'CORTEX_TRAJECTORY_SOURCE_CLI',
        0,
        new Date(tStart).toISOString(),
      );

    // Also a Desktop session whose DB status flipped IDLE momentarily right after a GENERIC tool result step (before final PLANNER_RESPONSE)
    desktopDb
      .prepare(
        `INSERT INTO conversation_summaries (
          conversation_id, title, preview, step_count, last_modified_time,
          workspace_uris, status, source, not_fully_idle, parent_conversation_id, nesting_depth, last_user_input_time
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', 0, ?)`,
      )
      .run(
        'mid-turn-generic',
        'Mid-turn tool step',
        'Tool output...',
        15,
        new Date(tMirrorNewer).toISOString(),
        JSON.stringify(['file:///D:/Work/demo-media']),
        'CASCADE_RUN_STATUS_IDLE',
        '',
        0,
        new Date(tStart).toISOString(),
      );
    writeTranscript(desktopDir, 'mid-turn-generic', [
      JSON.stringify({
        step_index: 14,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'echo hi' } }],
      }),
      JSON.stringify({
        step_index: 15,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        content: 'hi',
      }),
    ]);
    desktopDb.close();

    const adapter = new AntigravityAdapter(geminiRoot);
    const sessions = adapter.poll(tMirrorNewer + 2000);

    const cliLive = sessions.find((s) => s.rawId === 'cli-live-1')!;
    expect(cliLive.phase).toBe('RUNNING');
    expect(cliLive.surface).toBe('terminal');
    expect(cliLive.title).toBe('Active CLI build');

    const midTurn = sessions.find((s) => s.rawId === 'mid-turn-generic')!;
    expect(midTurn.phase).toBe('RUNNING');
  });

  it('ignores SYSTEM_MESSAGE background-tasks-stopped service-restart turns on previously finished conversations', () => {
    const geminiRoot = makeTempRoot();
    const desktopDir = path.join(geminiRoot, 'antigravity');
    const yesterdayMs = 1_796_708_000_000;
    const bootRestartMs = 1_796_780_480_000;

    const db = initSummariesDb(path.join(desktopDir, 'conversation_summaries.db'));
    db.prepare(
      `INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time,
        workspace_uris, status, source, not_fully_idle, parent_conversation_id, nesting_depth, last_user_input_time
      ) VALUES (?, ?, ?, ?, ?, ?, ?, '', 0, '', 0, ?)`,
    ).run(
      'conv-daemon-restart',
      'DemoSocial workbench',
      '服务重启后已自动恢复审核工作台后台进程',
      287,
      new Date(bootRestartMs).toISOString(),
      JSON.stringify(['file:///D:/Work/demo-social']),
      'CASCADE_RUN_STATUS_IDLE',
      new Date(yesterdayMs).toISOString(),
    );
    writeTranscript(desktopDir, 'conv-daemon-restart', [
      JSON.stringify({
        step_index: 254,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: new Date(yesterdayMs).toISOString(),
      }),
      JSON.stringify({
        step_index: 282,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(yesterdayMs + 10_000).toISOString(),
        content: 'Workbench finished.',
        tool_calls: [],
      }),
      JSON.stringify({
        step_index: 283,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: new Date(bootRestartMs - 20_000).toISOString(),
        content:
          'The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n<SYSTEM_MESSAGE>\n[Message] sender=system content=[Notice] All your background tasks have been stopped due to service restart',
      }),
      JSON.stringify({
        step_index: 286,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(bootRestartMs).toISOString(),
        content: '服务重启后已自动恢复审核工作台后台进程',
        tool_calls: [],
      }),
    ]);
    db.close();

    const adapter = new AntigravityAdapter(geminiRoot);
    const sessions = adapter.poll(bootRestartMs + 2000);
    const target = sessions.find((s) => s.rawId === 'conv-daemon-restart')!;
    expect(target.phase).toBe('IDLE');
  });

  it('stops RequestFeedback backward scan at USER_EXPLICIT / USER_INPUT so completed post-plan conversations do not resurrect as WAITING_ACTION', () => {
    const geminiRoot = makeTempRoot();
    const cliDir = path.join(geminiRoot, 'antigravity-cli');
    const nowMs = 1_796_780_000_000;
    const nowIso = new Date(nowMs).toISOString();

    const db = initSummariesDb(path.join(cliDir, 'conversation_summaries.db'));
    db.prepare(
      `INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time,
        workspace_uris, status, parent_conversation_id, nesting_depth, last_user_input_time
      ) VALUES (?, ?, ?, ?, ?, ?, ?, '', 0, ?)`,
    ).run(
      'conv-plan-already-approved',
      'Approved plan implementation',
      'All changes deployed.',
      20,
      nowIso,
      JSON.stringify(['file:///D:/Work/demo-core']),
      'CASCADE_RUN_STATUS_IDLE',
      nowIso,
    );
    writeTranscript(cliDir, 'conv-plan-already-approved', [
      JSON.stringify({
        step_index: 10,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [
          {
            name: 'write_file',
            args: {
              Path: 'C:/brain/implementation_plan.md',
              ArtifactMetadata: { RequestFeedback: true, UserFacing: true },
            },
          },
        ],
      }),
      JSON.stringify({
        step_index: 11,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        content: 'Proceed with the plan.',
      }),
      JSON.stringify({
        step_index: 20,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'All changes deployed.',
        tool_calls: [],
      }),
    ]);
    db.close();

    const adapter = new AntigravityAdapter(geminiRoot);
    const sessions = adapter.poll(nowMs + 1000);
    const session = sessions.find((s) => s.rawId === 'conv-plan-already-approved')!;
    expect(session.phase).toBe('READY_REVIEW');
    expect(session.waitReason).toBeUndefined();
  });

  it('extracts single-turn contextTokens from latest PLANNER_RESPONSE and preserves it when Desktop FTS mirror lacks local transcript', () => {
    const geminiRoot = makeTempRoot();
    const desktopDir = path.join(geminiRoot, 'antigravity');
    const cliDir = path.join(geminiRoot, 'antigravity-cli');
    const nowMs = 1_796_790_000_000;

    const cliDb = initSummariesDb(path.join(cliDir, 'conversation_summaries.db'));
    cliDb
      .prepare(
        `INSERT INTO conversation_summaries (
          conversation_id, title, preview, step_count, last_modified_time,
          workspace_uris, status, source, not_fully_idle, parent_conversation_id, nesting_depth, last_user_input_time
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, '', 0, ?)`,
      )
      .run(
        'conv-ctx-merge',
        'Heavy context audit',
        'Analyzing...',
        40,
        new Date(nowMs).toISOString(),
        JSON.stringify(['file:///D:/Work/demo-core']),
        'CASCADE_RUN_STATUS_RUNNING',
        'CORTEX_TRAJECTORY_SOURCE_CLI',
        new Date(nowMs).toISOString(),
      );
    writeTranscript(cliDir, 'conv-ctx-merge', [
      JSON.stringify({
        step_index: 38,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        input_tokens: 20_000,
        cache_read_tokens: 80_000,
        output_tokens: 500,
      }),
      JSON.stringify({
        step_index: 40,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        input_tokens: 18_400,
        cache_read_tokens: 195_600,
        output_tokens: 900,
        tool_calls: [{ name: 'read_file', args: { Path: 'D:/Work/demo-core/README.md' } }],
      }),
    ]);
    cliDb.close();

    // Desktop FTS mirror has newer timestamp but no transcript file under desktopDir/brain
    const desktopDb = initSummariesDb(path.join(desktopDir, 'conversation_summaries.db'));
    desktopDb
      .prepare(
        `INSERT INTO conversation_summaries (
          conversation_id, title, preview, step_count, last_modified_time,
          workspace_uris, status, source, not_fully_idle, parent_conversation_id, nesting_depth, last_user_input_time
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, '', 0, ?)`,
      )
      .run(
        'conv-ctx-merge',
        'Heavy context audit',
        'Mirror preview',
        41,
        new Date(nowMs + 5000).toISOString(),
        JSON.stringify(['file:///D:/Work/demo-core']),
        'CASCADE_RUN_STATUS_IDLE',
        'CORTEX_TRAJECTORY_SOURCE_CLI',
        new Date(nowMs).toISOString(),
      );
    desktopDb.close();

    const adapter = new AntigravityAdapter(geminiRoot);
    const sessions = adapter.poll(nowMs + 6000);
    const merged = sessions.find((s) => s.rawId === 'conv-ctx-merge')!;
    expect(merged.contextTokens).toBe(214_000);
  });

  it('transitions WAITING_ACTION back to RUNNING via poll once approval tool output lands (no PostToolUse hook required)', () => {
    const geminiRoot = makeTempRoot();
    const cliDir = path.join(geminiRoot, 'antigravity-cli');
    const t0 = 1_796_800_000_000;

    const db = initSummariesDb(path.join(cliDir, 'conversation_summaries.db'));
    db.prepare(
      `INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time,
        workspace_uris, status, source, not_fully_idle, parent_conversation_id, nesting_depth, last_user_input_time
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, '', 0, ?)`,
    ).run(
      'conv-approve-poll',
      'Deploy check',
      'Waiting approval...',
      10,
      new Date(t0).toISOString(),
      JSON.stringify(['file:///D:/Work/agent-nexus']),
      'CASCADE_RUN_STATUS_RUNNING',
      'CORTEX_TRAJECTORY_SOURCE_CLI',
      new Date(t0).toISOString(),
    );
    writeTranscript(cliDir, 'conv-approve-poll', [
      JSON.stringify({
        step_index: 10,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(t0).toISOString(),
        tool_calls: [
          {
            name: 'run_command',
            args: { CommandLine: 'npm run pack', BypassSandbox: true },
          },
        ],
      }),
    ]);

    const adapter = new AntigravityAdapter(geminiRoot);
    // After 3s pending BypassSandbox -> WAITING_ACTION
    const beforeApproval = adapter.poll(t0 + 3000).find((s) => s.rawId === 'conv-approve-poll')!;
    expect(beforeApproval.phase).toBe('WAITING_ACTION');
    expect(beforeApproval.waitReason).toBe('permission');

    // User approves in terminal -> Antigravity appends GENERIC tool output step
    writeTranscript(cliDir, 'conv-approve-poll', [
      JSON.stringify({
        step_index: 10,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(t0).toISOString(),
        tool_calls: [
          {
            name: 'run_command',
            args: { CommandLine: 'npm run pack', BypassSandbox: true },
          },
        ],
      }),
      JSON.stringify({
        step_index: 11,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        content: 'Build succeeded',
      }),
    ]);
    db.close();

    const afterApproval = adapter.poll(t0 + 3300).find((s) => s.rawId === 'conv-approve-poll')!;
    expect(afterApproval.phase).toBe('RUNNING');
    expect(afterApproval.waitReason).toBeUndefined();
  });

  it('keeps RUNNING when turn yields for background run_command or invoke_subagent, but allows READY_REVIEW for IsDaemon:true server startup', () => {
    const geminiRoot = makeTempRoot();
    const desktopDir = path.join(geminiRoot, 'antigravity');
    const nowMs = 1_796_810_000_000;

    const db = initSummariesDb(path.join(desktopDir, 'conversation_summaries.db'));
    const insertStmt = db.prepare(
      `INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time,
        workspace_uris, status, source, not_fully_idle, parent_conversation_id, nesting_depth, last_user_input_time
      ) VALUES (?, ?, ?, ?, ?, ?, ?, '', 0, '', 0, ?)`,
    );

    // 1. Background run_command (GENERIC status: RUNNING) + yield PLANNER_RESPONSE -> MUST remain RUNNING
    insertStmt.run(
      'conv-bg-cmd',
      'Long test run',
      'Waiting for background command...',
      2707,
      new Date(nowMs).toISOString(),
      JSON.stringify(['file:///D:/Work/app']),
      'CASCADE_RUN_STATUS_IDLE',
      new Date(nowMs - 60_000).toISOString(),
    );
    writeTranscript(desktopDir, 'conv-bg-cmd', [
      JSON.stringify({
        step_index: 2704,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test', WaitMsBeforeAsync: 10000 } }],
      }),
      JSON.stringify({
        step_index: 2706,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        content: 'Tool is running as a background task with task id: task-1',
      }),
      JSON.stringify({
        step_index: 2707,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: '正在等待后台命令执行完成。',
        tool_calls: [],
      }),
    ]);

    // 2. invoke_subagent yield -> MUST remain RUNNING
    insertStmt.run(
      'conv-subagent-wait',
      'Parallel audit',
      'Subagent dispatched',
      50,
      new Date(nowMs).toISOString(),
      JSON.stringify(['file:///D:/Work/app']),
      'CASCADE_RUN_STATUS_IDLE',
      new Date(nowMs - 60_000).toISOString(),
    );
    writeTranscript(desktopDir, 'conv-subagent-wait', [
      JSON.stringify({
        step_index: 48,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Auditor' } }],
      }),
      JSON.stringify({
        step_index: 49,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        content: 'Subagent launched',
      }),
      JSON.stringify({
        step_index: 50,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: '已派发子代理，等待结果返回。',
        tool_calls: [],
      }),
    ]);

    // 3. Intentional IsDaemon:true dev server startup -> MUST NOT be suppressed, becomes READY_REVIEW
    insertStmt.run(
      'conv-daemon-done',
      'Start dev server',
      'Dev server running at http://localhost:5179',
      12,
      new Date(nowMs).toISOString(),
      JSON.stringify(['file:///D:/Work/app']),
      'CASCADE_RUN_STATUS_IDLE',
      new Date(nowMs - 30_000).toISOString(),
    );
    writeTranscript(desktopDir, 'conv-daemon-done', [
      JSON.stringify({
        step_index: 10,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm run dev', IsDaemon: true } }],
      }),
      JSON.stringify({
        step_index: 11,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        content: 'Tool is running as a background task with task id: daemon-1',
      }),
      JSON.stringify({
        step_index: 12,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'Dev server started on http://localhost:5179',
        tool_calls: [],
      }),
    ]);
    db.close();

    const adapter = new AntigravityAdapter(geminiRoot);
    const sessions = adapter.poll(nowMs + 2000);

    expect(sessions.find((s) => s.rawId === 'conv-bg-cmd')?.phase).toBe('RUNNING');
    expect(sessions.find((s) => s.rawId === 'conv-subagent-wait')?.phase).toBe('RUNNING');
    expect(sessions.find((s) => s.rawId === 'conv-daemon-done')?.phase).toBe('READY_REVIEW');
  });

  it('filters run_workflow agent_name="self" worker rows (even with empty parent_conversation_id), resolves isKnownSubagent via DB on cache miss, and keeps parent RUNNING across intermediate subagent/background wakeups', () => {
    const geminiRoot = makeTempRoot();
    const desktopDir = path.join(geminiRoot, 'antigravity');
    const nowMs = 1_797_000_000_000;

    const db = initSummariesDb(path.join(desktopDir, 'conversation_summaries.db'));
    const ins = db.prepare(
      `INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time,
        workspace_uris, status, source, agent_name, not_fully_idle, parent_conversation_id, nesting_depth, last_user_input_time
      ) VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?)`,
    );

    // 1. Workflow worker row: parent_conversation_id='', nesting_depth=0, but agent_name='self'
    ins.run(
      'wf-worker-self-1',
      'Slice 1 audit',
      'Slice 1 done',
      41,
      new Date(nowMs).toISOString(),
      JSON.stringify(['file:///D:/Work/demo-social']),
      'CASCADE_RUN_STATUS_IDLE',
      'self',
      0,
      '',
      0,
      '0001-01-01 00:00:00+00:00',
    );

    // 2. Parent session with 2 subagents: subagent A finished & replied via SYSTEM_MESSAGE, subagent B is still RUNNING in DB
    ins.run(
      'parent-multi-sub',
      'Demo demo-guide full audit',
      'Phase 1 subagent merged, waiting for subagent 2...',
      1100,
      new Date(nowMs).toISOString(),
      JSON.stringify(['file:///D:/Work/demo-guide']),
      'CASCADE_RUN_STATUS_IDLE',
      '',
      1,
      '',
      0,
      new Date(nowMs - 120_000).toISOString(),
    );
    ins.run(
      'child-sub-b-running',
      'Browser check',
      'Checking...',
      9,
      new Date(nowMs).toISOString(),
      JSON.stringify(['file:///D:/Work/demo-guide']),
      'CASCADE_RUN_STATUS_RUNNING',
      'browser',
      1,
      'parent-multi-sub',
      1,
      '0001-01-01 00:00:00+00:00',
    );
    writeTranscript(desktopDir, 'parent-multi-sub', [
      JSON.stringify({
        step_index: 1090,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: '[Message] sender=subagent-a content=Phase 1 findings',
      }),
      JSON.stringify({
        step_index: 1099,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: '已收到第 1 个子任务结果，继续等待第 2 个子任务完成。',
        tool_calls: [],
      }),
    ]);

    // 3. Parent session with background task still running after NotificationTimeoutSeconds ("still running") SYSTEM_MESSAGE wakeup + send_message to peer
    ins.run(
      'parent-bg-timeout-wake',
      'Long pipeline',
      'Still waiting for task-77...',
      210,
      new Date(nowMs).toISOString(),
      JSON.stringify(['file:///D:/Work/demo-docs']),
      'CASCADE_RUN_STATUS_IDLE',
      '',
      0,
      '',
      0,
      new Date(nowMs - 90_000).toISOString(),
    );
    writeTranscript(desktopDir, 'parent-bg-timeout-wake', [
      JSON.stringify({
        step_index: 201,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        content: 'Run full pipeline',
      }),
      JSON.stringify({
        step_index: 202,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'python build_all.py', WaitMsBeforeAsync: 5000 } }],
      }),
      JSON.stringify({
        step_index: 203,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        content: 'Tool is running as a background task with task id: conv/task-77',
      }),
      JSON.stringify({
        step_index: 204,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: '后台执行中...',
        tool_calls: [],
      }),
      JSON.stringify({
        step_index: 205,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: '[Message] sender=conv/task-77 content=Task id "conv/task-77" is still running after 30s',
      }),
      JSON.stringify({
        step_index: 206,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: '阶段进度正常，继续等待后台任务结束。',
        tool_calls: [],
      }),
    ]);
    db.close();

    const adapter = new AntigravityAdapter(geminiRoot);
    // Before poll() even runs, isKnownSubagent must detect wf-worker-self-1 and child-sub-b-running from SQLite!
    expect(adapter.isKnownSubagent('wf-worker-self-1')).toBe(true);
    expect(adapter.isKnownSubagent('child-sub-b-running')).toBe(true);
    expect(adapter.isKnownSubagent('parent-multi-sub')).toBe(false);
    expect(adapter.hasActiveChildSubagents('parent-multi-sub')).toBe(true);

    const sessions = adapter.poll(nowMs + 1000);
    expect(sessions.find((s) => s.rawId === 'wf-worker-self-1')).toBeUndefined();
    expect(sessions.find((s) => s.rawId === 'parent-multi-sub')?.phase).toBe('RUNNING');
    expect(sessions.find((s) => s.rawId === 'parent-bg-timeout-wake')?.phase).toBe('RUNNING');
  });

  it('filters out headless backend CLI invocations running inside system Temp directories across both antigravity-cli and antigravity mirror DBs', () => {
    const geminiRoot = makeTempRoot();
    const cliDir = path.join(geminiRoot, 'antigravity-cli');
    const desktopDir = path.join(geminiRoot, 'antigravity');
    const nowMs = 1_796_900_000_000;
    const nowIso = new Date(nowMs).toISOString();

    const cliDb = initSummariesDb(path.join(cliDir, 'conversation_summaries.db'));
    const insCli = cliDb.prepare(`
      INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time,
        workspace_uris, status, source, project_id, parent_conversation_id, nesting_depth, last_user_input_time
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', 0, ?)
    `);
    // Headless agy -p in AppData/Local/Temp (like f31a2397)
    insCli.run(
      'headless-temp-cli',
      'Backend JSON extraction',
      '{"ok":true}',
      4,
      nowIso,
      JSON.stringify(['file:///C:/Users/dev/AppData/Local/Temp']),
      'CASCADE_RUN_STATUS_IDLE',
      '',
      'default-cli-project',
      nowIso,
    );
    // Real interactive CLI session in user project
    insCli.run(
      'interactive-proj-cli',
      'Interactive CLI session',
      'Tests green.',
      18,
      nowIso,
      JSON.stringify(['file:///D:/Work/demo-trader']),
      'CASCADE_RUN_STATUS_IDLE',
      '',
      'default-cli-project',
      nowIso,
    );
    cliDb.close();

    // Mirrored row in Desktop DB with CORTEX_TRAJECTORY_SOURCE_CLI
    const deskDb = initSummariesDb(path.join(desktopDir, 'conversation_summaries.db'));
    deskDb
      .prepare(
        `INSERT INTO conversation_summaries (
          conversation_id, title, preview, step_count, last_modified_time,
          workspace_uris, status, source, project_id, parent_conversation_id, nesting_depth, last_user_input_time
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', 0, ?)`,
      )
      .run(
        'headless-temp-cli',
        'Backend JSON extraction',
        '{"ok":true}',
        4,
        nowIso,
        JSON.stringify(['file:///C:/Users/dev/AppData/Local/Temp']),
        'CASCADE_RUN_STATUS_IDLE',
        'CORTEX_TRAJECTORY_SOURCE_CLI',
        'default-cli-project',
        nowIso,
      );
    deskDb.close();

    const adapter = new AntigravityAdapter(geminiRoot);
    const sessions = adapter.poll(nowMs + 500);
    expect(sessions.map((s) => s.rawId)).toEqual(['interactive-proj-cli']);
  });

  it('short-circuits SQLite reads when idle DB+WAL stamp is unchanged, and refreshes immediately when DB changes', () => {
    const geminiRoot = makeTempRoot();
    const ideDir = path.join(geminiRoot, 'antigravity-ide');
    const dbPath = path.join(ideDir, 'conversation_summaries.db');
    const t0 = 1_796_900_000_000;

    const db = initSummariesDb(dbPath);
    db.prepare(
      `INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time,
        workspace_uris, status, parent_conversation_id, nesting_depth, last_user_input_time
      ) VALUES (?, ?, ?, ?, ?, ?, ?, '', 0, ?)`,
    ).run(
      'idle-cached-1',
      'First title',
      'Done',
      5,
      new Date(t0).toISOString(),
      JSON.stringify(['file:///D:/Work/demo-docs']),
      'CASCADE_RUN_STATUS_IDLE',
      new Date(t0).toISOString(),
    );
    db.close();

    const adapter = new AntigravityAdapter(geminiRoot);
    const p1 = adapter.poll(t0 + 1000);
    expect(p1.find((s) => s.rawId === 'idle-cached-1')?.title).toBe('First title');

    // Second poll with identical DB+WAL stamp reuses cached sessions without error
    const p2 = adapter.poll(t0 + 2000);
    expect(p2.find((s) => s.rawId === 'idle-cached-1')?.title).toBe('First title');

    // Update DB and bump mtime so stamp changes -> next poll MUST see new title immediately
    const db2 = new DatabaseSync(dbPath);
    db2
      .prepare(`UPDATE conversation_summaries SET title = ?, last_modified_time = ? WHERE conversation_id = ?`)
      .run('Updated title', new Date(t0 + 5000).toISOString(), 'idle-cached-1');
    db2.close();
    const futureSec = Math.floor(t0 / 1000) + 10;
    fs.utimesSync(dbPath, futureSec, futureSec);

    const p3 = adapter.poll(t0 + 10_000);
    expect(p3.find((s) => s.rawId === 'idle-cached-1')?.title).toBe('Updated title');
  });

  it('decodes JSON-stringified tool args, detects parallel ask_question after sibling GENERIC, propagates browser upload_files permission, and differentiates wait turnMarker', () => {
    const geminiRoot = makeTempRoot();
    const desktopDir = path.join(geminiRoot, 'antigravity');
    const cliDir = path.join(geminiRoot, 'antigravity-cli');
    const t0 = 1_797_100_000_000;
    const t0Iso = new Date(t0).toISOString();

    const db = initSummariesDb(path.join(desktopDir, 'conversation_summaries.db'));
    const ins = db.prepare(`
      INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time,
        workspace_uris, status, source, agent_name, not_fully_idle, parent_conversation_id, nesting_depth, last_user_input_time
      ) VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?)
    `);

    // 1. Parallel [update_focus, ask_question] with stringified questions JSON; update_focus GENERIC OK already landed
    ins.run(
      'conv-parallel-ask',
      'Parallel ask test',
      'Asking...',
      40,
      t0Iso,
      JSON.stringify(['file:///D:/Work/demo-portal']),
      'CASCADE_RUN_STATUS_RUNNING',
      '',
      1,
      '',
      0,
      t0Iso,
    );
    writeTranscript(desktopDir, 'conv-parallel-ask', [
      JSON.stringify({
        step_index: 39,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: t0Iso,
        tool_calls: [
          {
            name: 'update_focus',
            args: { focus: '"整理方案"' },
          },
          {
            name: 'ask_question',
            args: {
              questions: JSON.stringify([{ question: '示例项目优先发布哪个版本？' }]),
            },
          },
        ],
      }),
      JSON.stringify({
        step_index: 40,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        content: 'OK',
      }),
    ]);

    // 2. Parent + child browser subagent blocked on webview_browser upload_files (JSON-stringified array)
    ins.run(
      'conv-browser-parent',
      '示例项目在线',
      'Uploading logo...',
      1177,
      t0Iso,
      JSON.stringify(['file:///D:/Work/demo-portal']),
      'CASCADE_RUN_STATUS_RUNNING',
      '',
      1,
      '',
      0,
      t0Iso,
    );
    ins.run(
      'conv-browser-child',
      'Browser uploader',
      '',
      156,
      t0Iso,
      '[]',
      'CASCADE_RUN_STATUS_RUNNING',
      'browser',
      1,
      'conv-browser-parent',
      1,
      t0Iso,
    );
    writeTranscript(desktopDir, 'conv-browser-child', [
      JSON.stringify({
        step_index: 156,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: t0Iso,
        tool_calls: [
          {
            name: 'webview_browser',
            args: {
              action: '"upload"',
              upload_files: JSON.stringify(['demo-logo-512.png']),
            },
          },
        ],
      }),
    ]);

    // 3. Stringified ArtifactMetadata RequestFeedback + JSON-quoted Path
    ins.run(
      'conv-str-plan',
      'Stringified plan review',
      'Plan ready',
      22,
      t0Iso,
      JSON.stringify(['file:///D:/Work/agent-nexus']),
      'CASCADE_RUN_STATUS_IDLE',
      '',
      0,
      '',
      0,
      t0Iso,
    );
    writeTranscript(desktopDir, 'conv-str-plan', [
      JSON.stringify({
        step_index: 21,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [
          {
            name: 'write_file',
            args: {
              Path: JSON.stringify('C:\\brain\\implementation_plan.md'),
              ArtifactMetadata: JSON.stringify({ RequestFeedback: true, UserFacing: true }),
            },
          },
        ],
      }),
      JSON.stringify({
        step_index: 22,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'Please review the plan.',
        tool_calls: [],
      }),
    ]);

    // 4. Stringified BypassSandbox:"true" + JSON-quoted CommandLine
    ins.run(
      'conv-str-bypass',
      'Stringified bypass',
      'Running command...',
      15,
      t0Iso,
      JSON.stringify(['file:///D:/Work/agent-nexus']),
      'CASCADE_RUN_STATUS_RUNNING',
      '',
      1,
      '',
      0,
      t0Iso,
    );
    writeTranscript(desktopDir, 'conv-str-bypass', [
      JSON.stringify({
        step_index: 15,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: t0Iso,
        tool_calls: [
          {
            name: 'run_command',
            args: {
              CommandLine: JSON.stringify('npm run pack'),
              BypassSandbox: '"true"',
            },
          },
        ],
      }),
    ]);

    // 5. Stringified IsDaemon:"true" -> must NOT trap session in RUNNING
    ins.run(
      'conv-str-daemon',
      'Stringified daemon',
      'Server started',
      12,
      t0Iso,
      JSON.stringify(['file:///D:/Work/app']),
      'CASCADE_RUN_STATUS_IDLE',
      '',
      0,
      '',
      0,
      t0Iso,
    );
    writeTranscript(desktopDir, 'conv-str-daemon', [
      JSON.stringify({
        step_index: 10,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [
          {
            name: 'run_command',
            args: {
              CommandLine: JSON.stringify('npm run dev'),
              IsDaemon: '"true"',
            },
          },
        ],
      }),
      JSON.stringify({
        step_index: 11,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        content: 'Tool is running as a background task with task id: daemon-str-1',
      }),
      JSON.stringify({
        step_index: 12,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'Server running',
        tool_calls: [],
      }),
    ]);
    db.close();

    // Also add a mirror IDLE row in CLI DB for conv-browser-parent to ensure merge preserves wait turnMarker
    const cliDb = initSummariesDb(path.join(cliDir, 'conversation_summaries.db'));
    cliDb
      .prepare(
        `INSERT INTO conversation_summaries (
          conversation_id, title, preview, step_count, last_modified_time,
          workspace_uris, status, parent_conversation_id, nesting_depth, last_user_input_time
        ) VALUES (?, ?, ?, ?, ?, ?, ?, '', 0, ?)`,
      )
      .run(
        'conv-browser-parent',
        '示例项目在线',
        'Uploading...',
        1177,
        new Date(t0 + 1000).toISOString(),
        JSON.stringify(['file:///D:/Work/demo-portal']),
        'CASCADE_RUN_STATUS_IDLE',
        t0Iso,
      );
    cliDb.close();

    const adapter = new AntigravityAdapter(geminiRoot);

    // At +1500ms (< 2500ms threshold): upload_files and BypassSandbox stay RUNNING
    const early = adapter.poll(t0 + 1500);
    expect(early.find((s) => s.rawId === 'conv-browser-parent')?.phase).toBe('RUNNING');
    expect(early.find((s) => s.rawId === 'conv-str-bypass')?.phase).toBe('RUNNING');

    // Parallel ask_question with stringified questions is detected immediately
    const earlyAsk = early.find((s) => s.rawId === 'conv-parallel-ask')!;
    expect(earlyAsk.phase).toBe('WAITING_ACTION');
    expect(earlyAsk.waitReason).toBe('question');
    expect(earlyAsk.pendingActionText).toBe('示例项目优先发布哪个版本？');
    expect(earlyAsk.turnMarker).toBe('wait:40:question');

    // At +3000ms (>= 2500ms threshold): upload_files and BypassSandbox promote to WAITING_ACTION
    const after = adapter.poll(t0 + 3000);
    const browserParent = after.find((s) => s.rawId === 'conv-browser-parent')!;
    expect(browserParent.phase).toBe('WAITING_ACTION');
    expect(browserParent.waitReason).toBe('permission');
    expect(browserParent.pendingActionText).toContain('demo-logo-512.png');
    expect(browserParent.turnMarker).toBe('wait:1177:permission');

    const strPlan = after.find((s) => s.rawId === 'conv-str-plan')!;
    expect(strPlan.phase).toBe('WAITING_ACTION');
    expect(strPlan.waitReason).toBe('plan_review');
    expect(strPlan.pendingActionText).toBe('待审阅确认: implementation_plan.md');
    expect(strPlan.turnMarker).toBe('wait:22:plan_review');

    const strBypass = after.find((s) => s.rawId === 'conv-str-bypass')!;
    expect(strBypass.phase).toBe('WAITING_ACTION');
    expect(strBypass.waitReason).toBe('permission');
    expect(strBypass.pendingActionText).toContain('npm run pack');
    expect(strBypass.pendingActionText).not.toContain('"npm run pack"');
    expect(strBypass.turnMarker).toBe('wait:15:permission');

    const strDaemon = after.find((s) => s.rawId === 'conv-str-daemon')!;
    expect(strDaemon.phase).toBe('READY_REVIEW');
  });

  it('reports AdapterHealth degraded on SQLite SCHEMA_DRIFT or unknown status enum, and ok with schemaFingerprint on healthy DB', () => {
    const geminiRoot = makeTempRoot();
    const ideDir = path.join(geminiRoot, 'antigravity-ide');
    const dbPath = path.join(ideDir, 'conversation_summaries.db');
    const nowMs = 1_797_200_000_000;

    // 1. Healthy DB
    const db = initSummariesDb(dbPath);
    db.prepare(
      `INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time,
        workspace_uris, status, parent_conversation_id, nesting_depth, last_user_input_time
      ) VALUES (?, ?, ?, ?, ?, ?, ?, '', 0, ?)`,
    ).run(
      'healthy-1',
      'Healthy task',
      'Done',
      3,
      new Date(nowMs).toISOString(),
      JSON.stringify(['file:///D:/Work/app']),
      'CASCADE_RUN_STATUS_IDLE',
      new Date(nowMs).toISOString(),
    );
    db.close();

    const healthyAdapter = new AntigravityAdapter(geminiRoot);
    healthyAdapter.poll(nowMs + 500);
    expect(healthyAdapter.getHealth().status).toBe('ok');
    expect(healthyAdapter.getHealth().schemaFingerprint).toContain('conversation_summaries:');

    // 2. Unknown upstream status enum -> degraded
    const enumRoot = makeTempRoot();
    const enumDbPath = path.join(enumRoot, 'antigravity', 'conversation_summaries.db');
    const enumDb = initSummariesDb(enumDbPath);
    enumDb
      .prepare(
        `INSERT INTO conversation_summaries (
          conversation_id, title, preview, step_count, last_modified_time,
          workspace_uris, status, parent_conversation_id, nesting_depth, last_user_input_time
        ) VALUES (?, ?, ?, ?, ?, ?, ?, '', 0, ?)`,
      )
      .run(
        'new-enum-1',
        'Future enum task',
        'Paused',
        2,
        new Date(nowMs).toISOString(),
        '[]',
        'CASCADE_RUN_STATUS_AWAITING_USER_FUTURE',
        new Date(nowMs).toISOString(),
      );
    enumDb.close();

    const enumAdapter = new AntigravityAdapter(enumRoot);
    enumAdapter.poll(nowMs + 500);
    expect(enumAdapter.getHealth().status).toBe('degraded');
    expect(enumAdapter.getHealth().degradedReason).toContain('CASCADE_RUN_STATUS_AWAITING_USER_FUTURE');

    // 3. Schema drift (missing required column) -> degraded immediately
    const driftRoot = makeTempRoot();
    const driftDbPath = path.join(driftRoot, 'antigravity', 'conversation_summaries.db');
    fs.mkdirSync(path.dirname(driftDbPath), { recursive: true });
    const driftDb = new DatabaseSync(driftDbPath);
    driftDb.exec('CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, killed numeric DEFAULT 0);');
    driftDb.close();

    const driftAdapter = new AntigravityAdapter(driftRoot);
    driftAdapter.poll(nowMs + 500);
    expect(driftAdapter.getHealth().status).toBe('degraded');
    expect(driftAdapter.getHealth().parseErrors).toBeGreaterThan(0);
    expect(driftAdapter.getHealth().degradedReason).toContain('数据库结构变更');
  });
});
