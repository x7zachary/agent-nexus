import os from 'node:os';
import path from 'node:path';
import type { SurfaceKind } from '../../shared/types';

function normalizeSlashLower(rawPath: string): string {
  return path.resolve(rawPath).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function getCanonicalTempRoots(): string[] {
  const roots = new Set<string>();
  const candidates = [os.tmpdir(), process.env.TEMP, process.env.TMP];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) {
      roots.add(normalizeSlashLower(c.trim()));
    }
  }
  return Array.from(roots);
}

/**
 * Detects whether a workspace/cwd is inside a system temporary folder
 * (e.g. `C:\Users\...\AppData\Local\Temp`, `os.tmpdir()`, `/tmp`, `/var/tmp`).
 * Headless backend CLI calls (`agy -p`, `claude -p`, `codex exec`) commonly
 * run inside system Temp with no user-visible terminal window.
 */
export function isSystemTempCwd(cwd?: string): boolean {
  if (typeof cwd !== 'string' || !cwd.trim()) {
    return false;
  }
  const rawNorm = cwd.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  if (!rawNorm) {
    return false;
  }

  // Match explicit Windows / POSIX system Temp patterns across any user profile
  if (
    /(?:^|\/)appdata\/local\/temp(?:\/|$)/i.test(rawNorm) ||
    /^[a-z]:\/windows\/temp(?:\/|$)/i.test(rawNorm) ||
    /^\/(?:private\/)?(?:var\/)?tmp(?:\/|$)/i.test(rawNorm)
  ) {
    return true;
  }

  const resolvedNorm = normalizeSlashLower(cwd.trim());
  for (const tempRoot of getCanonicalTempRoots()) {
    if (resolvedNorm === tempRoot || resolvedNorm.startsWith(`${tempRoot}/`)) {
      return true;
    }
  }

  return false;
}

/**
 * Detects headless / non-interactive Claude invocations (`claude -p`, Agent SDK `sdk-cli` / `sdk-ts` / `sdk-py`).
 */
export function isHeadlessClaudeEntrypoint(entrypoint?: string, kind?: string): boolean {
  if (typeof kind === 'string' && kind.trim()) {
    if (kind.trim().toLowerCase() !== 'interactive') {
      return true;
    }
  }
  if (typeof entrypoint === 'string' && entrypoint.trim()) {
    const ep = entrypoint.trim().toLowerCase();
    if (
      ep.startsWith('sdk') ||
      ep === 'non-interactive' ||
      ep === 'noninteractive' ||
      ep === 'headless' ||
      ep === 'print'
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Detects headless / non-interactive Codex threads (`codex exec`, SDK subthreads, or Temp CLI runs).
 */
export function isHeadlessCodexOrigin(
  threadSource?: string,
  originator?: string,
  surface?: SurfaceKind,
  cwd?: string,
): boolean {
  const src = (threadSource || '').trim().toLowerCase();
  if (src === 'guardian_review' || src === 'subagent' || src === 'exec') {
    return true;
  }
  if (surface === 'terminal') {
    const orig = (originator || '').trim().toLowerCase();
    if (orig.includes('exec') || orig.includes('sdk') || orig.includes('headless')) {
      return true;
    }
    if (isSystemTempCwd(cwd)) {
      return true;
    }
  }
  return false;
}
