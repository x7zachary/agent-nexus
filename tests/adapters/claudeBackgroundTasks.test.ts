import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ClaudeAdapter } from '../../src/main/adapters/claudeAdapter';
import { countPendingBackgroundTasks } from '../../src/main/adapters/claudeBackgroundTasks';

const ENDED_AT = 1_797_804_830_000;

const human = (text: string) => ({ type: 'user', message: { role: 'user', content: text } });
const toolResult = (toolUseResult: Record<string, unknown>) => ({
  type: 'user',
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] },
  toolUseResult,
});
const shellTask = (id: string) => toolResult({ stdout: '', backgroundTaskId: id });
const notification = (id: string, status?: string) => ({
  type: 'queue-operation',
  operation: 'enqueue',
  content: `<task-notification>\n<task-id>${id}</task-id>\n${
    status ? `<status>${status}</status>\n` : ''
  }<summary>s</summary>\n</task-notification>`,
});
const reply = (text: string, atMs = ENDED_AT) => ({
  type: 'assistant',
  uuid: `u-${text}`,
  timestamp: new Date(atMs).toISOString(),
  message: { stop_reason: 'end_turn', content: [{ type: 'text', text }] },
});

describe('countPendingBackgroundTasks', () => {
  it('counts shells, agents and monitors started in the current turn', () => {
    expect(
      countPendingBackgroundTasks([
        human('go'),
        shellTask('b1'),
        toolResult({ isAsync: true, status: 'async_launched', agentId: 'a1' }),
        toolResult({ taskId: 'm1', timeoutMs: 1000, persistent: false }),
        reply('waiting'),
      ]),
    ).toBe(3);
  });

  it('drops a task once its end is reported, but not on a mere progress event', () => {
    const started = [human('go'), shellTask('b1'), toolResult({ taskId: 'm1', persistent: true })];
    expect(countPendingBackgroundTasks([...started, notification('m1')])).toBe(2);
    expect(countPendingBackgroundTasks([...started, notification('m1'), notification('m1', 'completed')])).toBe(1);
    expect(countPendingBackgroundTasks([...started, notification('b1', 'failed')])).toBe(1);
    expect(
      countPendingBackgroundTasks([
        ...started,
        toolResult({ message: 'Successfully stopped task: b1', task_id: 'b1' }),
      ]),
    ).toBe(1);
  });

  it('reads the end of a task from a message delivered to the model as well', () => {
    const delivered = {
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: notification('b1', 'completed').content }] },
    };
    expect(countPendingBackgroundTasks([human('go'), shellTask('b1'), delivered])).toBe(0);
    // That message is not the user speaking, so other tasks of the turn stay in flight
    expect(countPendingBackgroundTasks([human('go'), shellTask('b1'), shellTask('b2'), delivered])).toBe(1);
  });

  it('ignores tasks from before the latest user message, such as a dev server left running', () => {
    expect(
      countPendingBackgroundTasks([human('start server'), shellTask('srv'), reply('up'), human('next')]),
    ).toBe(0);
  });

  it('ignores ordinary tool results', () => {
    expect(countPendingBackgroundTasks([human('go'), toolResult({ stdout: 'x' }), reply('done')])).toBe(0);
  });
});

describe('Claude turns that end while background work goes on', () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function pollWith(records: Array<Record<string, unknown>>, nowMs: number) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-claude-bg-'));
    tempDirs.push(root);
    fs.mkdirSync(path.join(root, 'sessions'), { recursive: true });
    fs.mkdirSync(path.join(root, 'projects', 'demo'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'sessions', '1.json'),
      JSON.stringify({
        pid: 1,
        sessionId: 's1',
        cwd: 'D:\\Work\\demo',
        startedAt: ENDED_AT - 600_000,
        statusUpdatedAt: ENDED_AT,
        entrypoint: 'claude-desktop',
        status: 'idle',
      }),
    );
    const transcript = path.join(root, 'projects', 'demo', 's1.jsonl');
    fs.writeFileSync(transcript, records.map((r) => JSON.stringify(r)).join('\n'));
    fs.utimesSync(transcript, ENDED_AT / 1000, ENDED_AT / 1000);
    return new ClaudeAdapter(root, () => true).poll(nowMs)[0];
  }

  it('stays running for ten minutes, then asks for a look while saying the work goes on', () => {
    const records = [human('go'), shellTask('b1'), reply('I will report when it is done')];

    const soon = pollWith(records, ENDED_AT + 60_000);
    expect(soon.phase).toBe('RUNNING');
    expect(soon.backgroundTaskCount).toBe(1);

    const late = pollWith(records, ENDED_AT + 10 * 60_000 + 1000);
    expect(late.phase).toBe('READY_REVIEW');
    expect(late.backgroundTaskCount).toBe(1);
  });

  it('is finished as usual when nothing is in flight', () => {
    const done = pollWith(
      [human('go'), shellTask('b1'), notification('b1', 'completed'), reply('all done')],
      ENDED_AT + 5000,
    );
    expect(done.phase).toBe('READY_REVIEW');
    expect(done.backgroundTaskCount).toBeUndefined();
  });
});
