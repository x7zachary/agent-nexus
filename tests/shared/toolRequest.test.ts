import { describe, expect, it } from 'vitest';
import { describeToolRequest, formatToolName } from '../../src/shared/toolRequest';

describe('describeToolRequest', () => {
  it('names the exact thing that needs approval', () => {
    expect(describeToolRequest('Bash', { command: 'npm run deploy', description: 'Deploy' })).toEqual({
      waitReason: 'permission',
      text: '等待授权 Bash: npm run deploy',
    });
    expect(describeToolRequest('Edit', { file_path: 'D:\\Work\\a.ts' }).text).toBe(
      '等待授权 Edit: D:\\Work\\a.ts',
    );
    expect(describeToolRequest('WebFetch', { url: 'https://example.com', prompt: 'x' }).text).toBe(
      '等待授权 WebFetch: https://example.com',
    );
    expect(describeToolRequest('Custom', {}).text).toBe('等待授权执行 Custom');
    expect(describeToolRequest('Custom', undefined).text).toBe('等待授权执行 Custom');
  });

  it('shows the question itself, and says when a plan is waiting for review', () => {
    expect(
      describeToolRequest('AskUserQuestion', { questions: [{ question: '用哪个方案？' }] }),
    ).toEqual({ waitReason: 'question', text: '用哪个方案？' });
    expect(describeToolRequest('AskUserQuestion', {})).toEqual({
      waitReason: 'question',
      text: '有问题等你回答',
    });
    expect(describeToolRequest('ExitPlanMode', { plan: '# Plan' })).toEqual({
      waitReason: 'plan_review',
      text: '方案已写好，等你审阅',
    });
  });
});

describe('formatToolName', () => {
  it('turns connector tool names into something readable', () => {
    expect(formatToolName('Bash')).toBe('Bash');
    expect(formatToolName('mcp__playwright-local__browser_click')).toBe('playwright-local · browser_click');
    expect(formatToolName('mcp__1a59c906-04da-521d-bda7-7f71b9f9e01c__batch')).toBe('batch');
    expect(describeToolRequest('mcp__db__query', {}).text).toBe('等待授权执行 db · query');
  });
});
