import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import type { ProviderKind, ProviderQuota, QuotaWindow } from '../../shared/types';

function hashFingerprint(raw: string): string {
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 12);
}

export function extractClaudeAccountFingerprint(
  root: Record<string, unknown>,
): string | undefined {
  const oauth =
    root.oauthAccount && typeof root.oauthAccount === 'object'
      ? (root.oauthAccount as Record<string, unknown>)
      : undefined;
  const parts: string[] = [];
  if (oauth) {
    if (typeof oauth.accountUuid === 'string' && oauth.accountUuid.trim()) {
      parts.push(oauth.accountUuid.trim());
    }
    if (typeof oauth.organizationUuid === 'string' && oauth.organizationUuid.trim()) {
      parts.push(oauth.organizationUuid.trim());
    }
  }
  if (parts.length === 0 && typeof root.userID === 'string' && root.userID.trim()) {
    parts.push(root.userID.trim());
  }
  if (parts.length === 0) {
    return undefined;
  }
  return `claude:${hashFingerprint(parts.join('|'))}`;
}

function clampPct(val: number): number {
  if (!Number.isFinite(val)) return 0;
  return Math.max(0, Math.min(100, Math.round(val)));
}

function parseIsoResetMs(raw: unknown): number | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const ms = Date.parse(raw.trim());
  // Ignore uninitialized epoch placeholder (e.g. 1970-01-01T00:00:00Z)
  if (!Number.isFinite(ms) || ms <= 86_400_000) return undefined;
  return ms;
}

function parseEpochSecResetMs(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 86_400) {
    return undefined;
  }
  // Handle both seconds and accidental milliseconds
  return raw > 10_000_000_000 ? Math.floor(raw) : Math.floor(raw * 1000);
}

function normalizeWindowForNow(win: QuotaWindow | undefined, nowMs: number): QuotaWindow | undefined {
  if (!win) return undefined;
  if (typeof win.resetsAtMs === 'number' && nowMs >= win.resetsAtMs) {
    return {
      ...win,
      remainingPct: 100,
      resetsAtMs: undefined,
      resetPassed: true,
    };
  }
  return { ...win };
}

export function normalizeQuotaForNow(quota: ProviderQuota, nowMs = Date.now()): ProviderQuota {
  return {
    ...quota,
    fiveHour: normalizeWindowForNow(quota.fiveHour, nowMs),
    weekly: normalizeWindowForNow(quota.weekly, nowMs),
  };
}

interface ParsedAgyGroup {
  name: string;
  fiveHour?: QuotaWindow;
  weekly?: QuotaWindow;
}

export function parseAgyUsageJson(rawJson: string, nowMs = Date.now()): ProviderQuota | null {
  try {
    const trimmed = rawJson.trim();
    const jsonStart = trimmed.indexOf('{');
    if (jsonStart < 0) return null;
    const parsed = JSON.parse(trimmed.slice(jsonStart)) as Record<string, unknown>;
    const command =
      parsed.command && typeof parsed.command === 'object'
        ? (parsed.command as Record<string, unknown>)
        : parsed;
    const data =
      command.data && typeof command.data === 'object'
        ? (command.data as Record<string, unknown>)
        : command;
    const groupsRaw = Array.isArray(data.groups) ? data.groups : [];
    if (groupsRaw.length === 0) return null;

    const groups: ParsedAgyGroup[] = [];
    for (const g of groupsRaw) {
      if (!g || typeof g !== 'object') continue;
      const gObj = g as Record<string, unknown>;
      const gName =
        (typeof gObj.name === 'string' && gObj.name.trim()) ||
        (typeof gObj.id === 'string' && gObj.id.trim()) ||
        'Models';
      const buckets = Array.isArray(gObj.buckets) ? gObj.buckets : [];
      let fiveHour: QuotaWindow | undefined;
      let weekly: QuotaWindow | undefined;

      for (const b of buckets) {
        if (!b || typeof b !== 'object') continue;
        const bObj = b as Record<string, unknown>;
        const fracRaw =
          typeof bObj.remaining_fraction === 'number'
            ? bObj.remaining_fraction
            : typeof bObj.remainingFraction === 'number'
              ? bObj.remainingFraction
              : undefined;
        if (fracRaw === undefined) continue;

        const remainingPct = clampPct(fracRaw * 100);
        const resetsAtMs = parseIsoResetMs(bObj.reset_time ?? bObj.resetTime);
        const winStr = String(bObj.window ?? bObj.id ?? bObj.name ?? '').toLowerCase();

        if (winStr.includes('week') || winStr.includes('7d')) {
          weekly = { key: 'weekly', label: '周', remainingPct, resetsAtMs };
        } else if (winStr.includes('5h') || winStr.includes('five') || winStr.includes('hour')) {
          fiveHour = { key: '5h', label: '5H', remainingPct, resetsAtMs };
        }
      }

      if (fiveHour || weekly) {
        groups.push({ name: gName, fiveHour, weekly });
      }
    }

    if (groups.length === 0) {
      const topStatus = typeof parsed.status === 'string' ? parsed.status.toUpperCase() : '';
      const hasSuccess = topStatus === '' || topStatus === 'SUCCESS' || topStatus === 'OK';
      if (!hasSuccess) {
        return null;
      }
      const descLines: string[] = [];
      let combinedDesc = '';
      for (const g of groupsRaw) {
        if (!g || typeof g !== 'object') continue;
        const gObj = g as Record<string, unknown>;
        const gName =
          (typeof gObj.name === 'string' && gObj.name.trim()) ||
          (typeof gObj.id === 'string' && gObj.id.trim()) ||
          '';
        const gDesc = typeof gObj.description === 'string' ? gObj.description.trim() : '';
        if (gName || gDesc) {
          descLines.push(gDesc ? `${gName}: ${gDesc}` : gName);
          combinedDesc += ` ${gDesc}`;
        }
      }
      if (descLines.length === 0) {
        return null;
      }
      const isPaygOrTeam = /pay-as-you-go|administrator|overages|team|workspace|enterprise/i.test(
        combinedDesc,
      );
      return {
        provider: 'antigravity',
        status: 'ok',
        summaryLabel: isPaygOrTeam ? '团队/按量' : '已连通',
        detailsText: descLines.join('\n'),
        accountFingerprint: `agy:pool:${hashFingerprint(descLines.join('|'))}`,
        updatedAtMs: nowMs,
      };
    }

    const primaryGroup =
      groups.find((g) => g.name.toLowerCase().includes('gemini')) ?? groups[0];

    let chosenFiveHour = primaryGroup.fiveHour;
    let chosenWeekly = primaryGroup.weekly;

    // Surface critical bottleneck (<30%) from secondary model groups so low-quota alerts are never missed
    for (const g of groups) {
      if (
        g.fiveHour &&
        g.fiveHour.remainingPct < 30 &&
        (!chosenFiveHour || g.fiveHour.remainingPct < chosenFiveHour.remainingPct)
      ) {
        chosenFiveHour = g.fiveHour;
      }
      if (
        g.weekly &&
        g.weekly.remainingPct < 30 &&
        (!chosenWeekly || g.weekly.remainingPct < chosenWeekly.remainingPct)
      ) {
        chosenWeekly = g.weekly;
      }
    }

    const detailLines = groups.map((g) => {
      const segs: string[] = [];
      if (g.fiveHour) segs.push(`5H 剩${g.fiveHour.remainingPct}%`);
      if (g.weekly) segs.push(`周 剩${g.weekly.remainingPct}%`);
      return `${g.name}: ${segs.join(' · ')}`;
    });

    const bucketFpKey = groups
      .map((g) => g.name)
      .sort()
      .join('|');
    return normalizeQuotaForNow(
      {
        provider: 'antigravity',
        status: 'ok',
        fiveHour: chosenFiveHour,
        weekly: chosenWeekly,
        detailsText: detailLines.join('\n'),
        accountFingerprint: `agy:buckets:${hashFingerprint(bucketFpKey)}`,
        updatedAtMs: nowMs,
      },
      nowMs,
    );
  } catch {
    return null;
  }
}

export function parseClaudeStatusLineQuota(
  payload: Record<string, unknown>,
  nowMs = Date.now(),
): { quota: ProviderQuota | null; contextTokens?: number } {
  let contextTokens: number | undefined;
  const ctxWin =
    payload.context_window && typeof payload.context_window === 'object'
      ? (payload.context_window as Record<string, unknown>)
      : undefined;
  if (ctxWin) {
    const curUsage =
      ctxWin.current_usage && typeof ctxWin.current_usage === 'object'
        ? (ctxWin.current_usage as Record<string, unknown>)
        : undefined;
    if (curUsage) {
      const sum =
        (Number(curUsage.input_tokens) || 0) +
        (Number(curUsage.cache_creation_input_tokens) || 0) +
        (Number(curUsage.cache_read_input_tokens) || 0);
      if (sum > 0) contextTokens = sum;
    } else if (typeof ctxWin.total_input_tokens === 'number' && ctxWin.total_input_tokens > 0) {
      contextTokens = Math.round(ctxWin.total_input_tokens);
    }
  }

  const rl =
    payload.rate_limits && typeof payload.rate_limits === 'object'
      ? (payload.rate_limits as Record<string, unknown>)
      : undefined;
  if (!rl) {
    return { quota: null, contextTokens };
  }

  const fh =
    rl.five_hour && typeof rl.five_hour === 'object'
      ? (rl.five_hour as Record<string, unknown>)
      : undefined;
  const sd =
    rl.seven_day && typeof rl.seven_day === 'object'
      ? (rl.seven_day as Record<string, unknown>)
      : undefined;

  let fiveHour: QuotaWindow | undefined;
  let weekly: QuotaWindow | undefined;

  if (fh && typeof fh.used_percentage === 'number') {
    fiveHour = {
      key: '5h',
      label: '5H',
      remainingPct: clampPct(100 - fh.used_percentage),
      resetsAtMs: parseEpochSecResetMs(fh.resets_at),
    };
  }
  if (sd && typeof sd.used_percentage === 'number') {
    weekly = {
      key: 'weekly',
      label: '周',
      remainingPct: clampPct(100 - sd.used_percentage),
      resetsAtMs: parseEpochSecResetMs(sd.resets_at),
    };
  }

  if (!fiveHour && !weekly) {
    return { quota: null, contextTokens };
  }

  const modelName =
    payload.model && typeof payload.model === 'object'
      ? String((payload.model as Record<string, unknown>).display_name ?? '')
      : '';
  const detailParts: string[] = [];
  if (modelName) detailParts.push(`模型: ${modelName}`);
  if (fiveHour) detailParts.push(`5H 窗口剩余 ${fiveHour.remainingPct}%`);
  if (weekly) detailParts.push(`7D 窗口剩余 ${weekly.remainingPct}%`);

  return {
    quota: normalizeQuotaForNow(
      {
        provider: 'claude',
        status: 'ok',
        fiveHour,
        weekly,
        detailsText: detailParts.join(' · '),
        updatedAtMs: nowMs,
      },
      nowMs,
    ),
    contextTokens,
  };
}

export function parseClaudeCachedUsageQuota(
  rootOrCached: Record<string, unknown>,
  nowMs = Date.now(),
  fallbackUpdatedAtMs?: number,
): ProviderQuota | null {
  const cu =
    rootOrCached.cachedUsageUtilization && typeof rootOrCached.cachedUsageUtilization === 'object'
      ? (rootOrCached.cachedUsageUtilization as Record<string, unknown>)
      : rootOrCached;

  const util =
    cu.utilization && typeof cu.utilization === 'object'
      ? (cu.utilization as Record<string, unknown>)
      : undefined;
  if (!util) {
    return null;
  }

  const fh =
    util.five_hour && typeof util.five_hour === 'object'
      ? (util.five_hour as Record<string, unknown>)
      : undefined;
  const sd =
    util.seven_day && typeof util.seven_day === 'object'
      ? (util.seven_day as Record<string, unknown>)
      : undefined;

  let fiveHour: QuotaWindow | undefined;
  let weekly: QuotaWindow | undefined;

  const fhUsed =
    typeof fh?.utilization === 'number'
      ? fh.utilization
      : typeof fh?.utilization_precise === 'number'
        ? fh.utilization_precise
        : undefined;
  if (fh && fhUsed !== undefined) {
    fiveHour = {
      key: '5h',
      label: '5H',
      remainingPct: clampPct(100 - fhUsed),
      resetsAtMs: parseIsoResetMs(fh.resets_at) ?? parseEpochSecResetMs(fh.resets_at),
    };
  }

  const sdUsed =
    typeof sd?.utilization === 'number'
      ? sd.utilization
      : typeof sd?.utilization_precise === 'number'
        ? sd.utilization_precise
        : undefined;
  if (sd && sdUsed !== undefined) {
    weekly = {
      key: 'weekly',
      label: '周',
      remainingPct: clampPct(100 - sdUsed),
      resetsAtMs: parseIsoResetMs(sd.resets_at) ?? parseEpochSecResetMs(sd.resets_at),
    };
  }

  if (!fiveHour && !weekly) {
    return null;
  }

  const updatedAtMs =
    typeof cu.fetchedAtMs === 'number' && Number.isFinite(cu.fetchedAtMs) && cu.fetchedAtMs > 0
      ? Math.floor(cu.fetchedAtMs)
      : fallbackUpdatedAtMs ?? nowMs;

  const detailParts: string[] = [];
  if (fiveHour) detailParts.push(`5H 窗口剩余 ${fiveHour.remainingPct}%`);
  if (weekly) detailParts.push(`7D 窗口剩余 ${weekly.remainingPct}%`);

  return normalizeQuotaForNow(
    {
      provider: 'claude',
      status: 'ok',
      fiveHour,
      weekly,
      detailsText: detailParts.join(' · '),
      accountFingerprint: extractClaudeAccountFingerprint(rootOrCached),
      updatedAtMs,
    },
    nowMs,
  );
}

export function parseCodexRateLimits(
  rateLimits: Record<string, unknown>,
  nowMs = Date.now(),
): ProviderQuota | null {
  const primary =
    rateLimits.primary && typeof rateLimits.primary === 'object'
      ? (rateLimits.primary as Record<string, unknown>)
      : undefined;
  const secondary =
    rateLimits.secondary && typeof rateLimits.secondary === 'object'
      ? (rateLimits.secondary as Record<string, unknown>)
      : undefined;

  let fiveHour: QuotaWindow | undefined;
  let weekly: QuotaWindow | undefined;

  if (primary && typeof primary.used_percent === 'number') {
    const winMins = typeof primary.window_minutes === 'number' ? primary.window_minutes : 300;
    const isShort = winMins <= 360;
    const win: QuotaWindow = {
      key: isShort ? '5h' : 'weekly',
      label: isShort ? '5H' : winMins >= 20_000 ? '月' : '周',
      remainingPct: clampPct(100 - primary.used_percent),
      resetsAtMs: parseEpochSecResetMs(primary.resets_at),
    };
    if (isShort) {
      fiveHour = win;
    } else {
      weekly = win;
    }
  }

  if (secondary && typeof secondary.used_percent === 'number') {
    weekly = {
      key: 'weekly',
      label: '周',
      remainingPct: clampPct(100 - secondary.used_percent),
      resetsAtMs: parseEpochSecResetMs(secondary.resets_at),
    };
  }

  if (!fiveHour && !weekly) {
    return null;
  }

  const plan = typeof rateLimits.plan_type === 'string' ? rateLimits.plan_type : '';
  const credits =
    rateLimits.credits && typeof rateLimits.credits === 'object'
      ? (rateLimits.credits as Record<string, unknown>)
      : undefined;
  const details: string[] = [];
  if (plan) details.push(`Codex (${plan})`);
  if (fiveHour) details.push(`${fiveHour.label} 剩${fiveHour.remainingPct}%`);
  if (weekly) details.push(`${weekly.label} 剩${weekly.remainingPct}%`);
  if (credits && typeof credits.balance === 'number') {
    details.push(`Credits: ${credits.balance}`);
  }

  return normalizeQuotaForNow(
    {
      provider: 'codex',
      status: 'ok',
      fiveHour,
      weekly,
      detailsText: details.join(' · '),
      accountFingerprint: plan ? `codex:${plan.toLowerCase()}` : undefined,
      updatedAtMs: nowMs,
    },
    nowMs,
  );
}

export interface AgyExecSpec {
  file: string;
  args: string[];
  verbatim: boolean;
}

export function buildAgyExecSpec(bin: string): AgyExecSpec {
  if (bin.toLowerCase().endsWith('.cmd')) {
    return {
      file: 'cmd.exe',
      args: ['/d', '/s', '/c', `${bin} usage --json`],
      verbatim: true,
    };
  }
  return {
    file: bin,
    args: ['usage', '--json'],
    verbatim: false,
  };
}

function execAgyUsageCommand(bin: string): Promise<string> {
  const spec = buildAgyExecSpec(bin);
  return new Promise((resolve, reject) => {
    execFile(
      spec.file,
      spec.args,
      {
        timeout: 12_000,
        windowsHide: true,
        windowsVerbatimArguments: spec.verbatim,
        maxBuffer: 1_048_576,
      },
      (err, stdout) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(stdout);
      },
    );
  });
}

export async function defaultRunAgyUsageJson(): Promise<string> {
  const candidates = process.platform === 'win32' ? ['agy.exe', 'agy.cmd', 'agy'] : ['agy'];
  let lastErr: unknown;
  for (const bin of candidates) {
    try {
      return await execAgyUsageCommand(bin);
    } catch (err: unknown) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT' && code !== 'EINVAL') {
        throw err;
      }
    }
  }
  throw lastErr ?? new Error('agy CLI not found');
}

/** What `claude` needs to answer "how much is left" once and exit, without starting a turn. */
export interface ClaudeUsageExecSpec extends AgyExecSpec {
  env: NodeJS.ProcessEnv;
  input: string;
}

export function buildClaudeUsageExecSpec(
  bin: string,
  parentEnv: NodeJS.ProcessEnv,
): ClaudeUsageExecSpec {
  const args = [
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--no-session-persistence',
    '--safe-mode',
    // The CLI refuses to look up usage while CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC is set, so
    // leave the user's settings out of this one process and turn the other traffic off below
    '--setting-sources=',
  ];
  const isCmd = bin.toLowerCase().endsWith('.cmd');
  return {
    file: isCmd ? 'cmd.exe' : bin,
    args: isCmd ? ['/d', '/s', '/c', `${bin} ${args.join(' ')}`] : args,
    verbatim: isCmd,
    env: {
      // Nexus may itself have been started from inside a Claude session
      ...Object.fromEntries(
        Object.entries(parentEnv).filter(([key]) => !/^(CLAUDE|ANTHROPIC)/i.test(key)),
      ),
      DISABLE_TELEMETRY: '1',
      DISABLE_ERROR_REPORTING: '1',
      DISABLE_GROWTHBOOK: '1',
      DISABLE_AUTOUPDATER: '1',
    },
    input: `${JSON.stringify({
      type: 'control_request',
      request_id: 'usage',
      request: { subtype: 'get_usage', skip_behaviors: true },
    })}\n`,
  };
}

function execClaudeUsageCommand(bin: string): Promise<string> {
  const spec = buildClaudeUsageExecSpec(bin, process.env);
  return new Promise((resolve, reject) => {
    const child = execFile(
      spec.file,
      spec.args,
      {
        cwd: os.tmpdir(),
        env: spec.env,
        timeout: 15_000,
        windowsHide: true,
        windowsVerbatimArguments: spec.verbatim,
        maxBuffer: 1_048_576,
      },
      (err, stdout) => (err ? reject(err) : resolve(stdout)),
    );
    // A binary that never started reports that through the callback above
    child.stdin?.on('error', () => {});
    child.stdin?.end(spec.input);
  });
}

export async function defaultRunClaudeUsage(): Promise<string> {
  const candidates =
    process.platform === 'win32'
      ? ['claude.exe', path.join(os.homedir(), '.local', 'bin', 'claude.exe'), 'claude.cmd']
      : ['claude'];
  let lastErr: unknown;
  for (const bin of candidates) {
    try {
      return await execClaudeUsageCommand(bin);
    } catch (err: unknown) {
      lastErr = err;
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err;
      }
    }
  }
  throw lastErr ?? new Error('claude CLI not found');
}

export function parseClaudeUsageReply(raw: string, nowMs = Date.now()): ProviderQuota | null {
  for (const line of raw.split('\n')) {
    try {
      const message = JSON.parse(line) as {
        type?: string;
        response?: { response?: { rate_limits?: unknown } };
      };
      const limits = message.response?.response?.rate_limits;
      if (message.type === 'control_response' && limits && typeof limits === 'object') {
        return parseClaudeCachedUsageQuota({ utilization: limits, fetchedAtMs: nowMs }, nowMs);
      }
    } catch {
      // Other output on stdout is not the reply
    }
  }
  return null;
}

export interface QuotaPollerOptions {
  runner?: () => Promise<string>;
  minCooldownMs?: number;
  initialQuota?: ProviderQuota;
  onQuota: (quota: ProviderQuota) => void;
}

interface QuotaSource {
  provider: ProviderKind;
  runner: () => Promise<string>;
  parse: (raw: string, nowMs: number) => ProviderQuota | null;
}

class CliQuotaPoller {
  private readonly source: QuotaSource;
  private readonly runner: () => Promise<string>;
  private readonly minCooldownMs: number;
  private readonly onQuota: (quota: ProviderQuota) => void;
  private inFlight: Promise<ProviderQuota | null> | null = null;
  private lastAttemptAtMs = 0;
  private lastGood: ProviderQuota | null = null;

  constructor(source: QuotaSource, options: QuotaPollerOptions) {
    this.source = source;
    this.runner = options.runner ?? source.runner;
    this.minCooldownMs = options.minCooldownMs ?? 180_000;
    this.onQuota = options.onQuota;
    if (options.initialQuota && (options.initialQuota.fiveHour || options.initialQuota.weekly)) {
      this.lastGood = options.initialQuota;
    }
  }

  public refresh(force = false, nowMs?: number): Promise<ProviderQuota | null> {
    if (this.inFlight) {
      return this.inFlight;
    }

    const checkNow = nowMs ?? Date.now();
    if (
      !force &&
      this.lastAttemptAtMs > 0 &&
      checkNow - this.lastAttemptAtMs < this.minCooldownMs
    ) {
      return Promise.resolve(this.lastGood);
    }

    this.lastAttemptAtMs = checkNow;
    if (force) {
      this.onQuota(
        this.lastGood
          ? { ...this.lastGood, status: 'loading' }
          : { provider: this.source.provider, status: 'loading' },
      );
    }

    const task = (async (): Promise<ProviderQuota | null> => {
      try {
        const raw = await this.runner();
        const parsed = this.source.parse(raw, nowMs ?? Date.now());
        if (parsed) {
          this.lastGood = parsed;
          this.onQuota(parsed);
          return parsed;
        }
      } catch {
        // Degrade gracefully without unhandled rejection
      }

      if (this.lastGood) {
        const stale: ProviderQuota = { ...this.lastGood, status: 'stale' };
        this.lastGood = stale;
        this.onQuota(stale);
        return stale;
      }

      const unavail: ProviderQuota = {
        provider: this.source.provider,
        status: 'unavailable',
      };
      this.onQuota(unavail);
      return null;
    })();

    this.inFlight = task.finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }
}

export class AgyQuotaPoller extends CliQuotaPoller {
  constructor(options: QuotaPollerOptions) {
    super(
      { provider: 'antigravity', runner: defaultRunAgyUsageJson, parse: parseAgyUsageJson },
      options,
    );
  }
}

export class ClaudeQuotaPoller extends CliQuotaPoller {
  constructor(options: QuotaPollerOptions) {
    super(
      { provider: 'claude', runner: defaultRunClaudeUsage, parse: parseClaudeUsageReply },
      options,
    );
  }
}
