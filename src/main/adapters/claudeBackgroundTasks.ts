type TranscriptRecord = Record<string, unknown>;

const NOTIFICATION_TAG = '<task-notification>';
const NOTIFICATION_PATTERN = /<task-notification>([\s\S]*?)<\/task-notification>/g;

function getMessageContent(rec: TranscriptRecord): unknown {
  return rec.message && typeof rec.message === 'object'
    ? (rec.message as { content?: unknown }).content
    : undefined;
}

function isHumanMessage(rec: TranscriptRecord, isNotification: boolean): boolean {
  if (rec.type !== 'user' || rec.isMeta === true || isNotification) {
    return false;
  }
  const content = getMessageContent(rec);
  return !(
    Array.isArray(content) &&
    content.some((block) => (block as { type?: unknown } | null)?.type === 'tool_result')
  );
}

function getToolUseResult(rec: TranscriptRecord): TranscriptRecord | undefined {
  return rec.type === 'user' && rec.toolUseResult && typeof rec.toolUseResult === 'object'
    ? (rec.toolUseResult as TranscriptRecord)
    : undefined;
}

function getStartedTaskId(result: TranscriptRecord): string | undefined {
  const id =
    result.backgroundTaskId ??
    (result.isAsync === true || result.status === 'async_launched' ? result.agentId : undefined) ??
    ('persistent' in result ? result.taskId : undefined);
  return typeof id === 'string' && id ? id : undefined;
}

/**
 * Background shells, agents and monitors that the current turn started and that have not reported
 * their end. Tasks from before the latest user message do not count: they are mostly servers that
 * were left running, and no turn waits for those.
 */
export function countPendingBackgroundTasks(records: TranscriptRecord[]): number {
  const pending = new Set<string>();
  for (const rec of records) {
    const raw = rec.type === 'assistant' ? '' : JSON.stringify(rec);
    const isNotification = raw.includes(NOTIFICATION_TAG);
    if (isNotification) {
      for (const [, body] of raw.matchAll(NOTIFICATION_PATTERN)) {
        const id = /<task-id>([^<]+)<\/task-id>/.exec(body)?.[1];
        // Monitors also report progress this way; only a status means that the task is over
        if (id && /<status>[^<]+<\/status>/.test(body)) {
          pending.delete(id);
        }
      }
    }
    if (isHumanMessage(rec, isNotification)) {
      pending.clear();
    }
    const result = getToolUseResult(rec);
    if (result) {
      const startedId = getStartedTaskId(result);
      if (startedId) {
        pending.add(startedId);
      }
      if (typeof result.task_id === 'string' && /stopped/i.test(String(result.message ?? ''))) {
        pending.delete(result.task_id);
      }
    }
  }
  return pending.size;
}
