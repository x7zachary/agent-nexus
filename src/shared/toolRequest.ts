import type { WaitReasonKind } from './types';

export interface ToolRequest {
  waitReason: WaitReasonKind;
  text: string;
}

const PERMISSION_PREFIX = '等待授权';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-/i;

/** `mcp__server__tool` is how connectors name their tools; servers are sometimes just an ID. */
export function formatToolName(name: string): string {
  const [prefix, server, ...rest] = name.split('__');
  if (prefix !== 'mcp' || !server || rest.length === 0) {
    return name;
  }
  const tool = rest.join('__');
  return UUID_PATTERN.test(server) ? tool : `${server} · ${tool}`;
}

function firstText(...candidates: unknown[]): string | undefined {
  return candidates.find((c): c is string => typeof c === 'string' && c.trim() !== '');
}

/** Says what an approval prompt is about, from the tool call it belongs to. */
export function describeToolRequest(
  toolName: string,
  input: Record<string, unknown> | undefined,
): ToolRequest {
  if (toolName === 'AskUserQuestion') {
    const questions = Array.isArray(input?.questions)
      ? (input.questions as Array<{ question?: unknown } | null>)
      : [];
    return {
      waitReason: 'question',
      text: firstText(questions[0]?.question) ?? '有问题等你回答',
    };
  }
  if (toolName === 'ExitPlanMode') {
    return { waitReason: 'plan_review', text: '方案已写好，等你审阅' };
  }
  const label = formatToolName(toolName);
  const detail = firstText(
    input?.command,
    input?.file_path,
    input?.path,
    input?.pattern,
    input?.url,
  );
  return {
    waitReason: 'permission',
    text: detail ? `${PERMISSION_PREFIX} ${label}: ${detail}` : `${PERMISSION_PREFIX}执行 ${label}`,
  };
}

/** For places where an icon and a button already say that approval is needed. */
export function stripPermissionPrefix(text: string): string {
  return text.replace(new RegExp(`^${PERMISSION_PREFIX}(?:执行)?\\s*`), '');
}
