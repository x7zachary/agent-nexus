import fs from 'node:fs';
import path from 'node:path';

const FORBIDDEN_BASENAME_RE = /^(\.env(\..+)?|\.credentials\.json|auth\.json)$/i;

export function readJsonlTail(
  filePath: string,
  maxBytes = 65536,
): Array<Record<string, unknown>> {
  if (!filePath) {
    return [];
  }
  const base = path.basename(filePath);
  if (FORBIDDEN_BASENAME_RE.test(base) || !fs.existsSync(filePath)) {
    return [];
  }

  let fd: number | null = null;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) {
      return [];
    }
    const readSize = Math.min(stat.size, maxBytes);
    const startOffset = stat.size - readSize;
    const buffer = Buffer.allocUnsafe(readSize);

    fd = fs.openSync(filePath, 'r');
    const bytesRead = fs.readSync(fd, buffer, 0, readSize, startOffset);
    const chunk = buffer.subarray(0, bytesRead).toString('utf-8');

    const rawLines = chunk.split(/\r?\n/);
    // If we sliced mid-file, the first segment may be a partial trailing fragment
    if (startOffset > 0 && rawLines.length > 0) {
      rawLines.shift();
    }

    const results: Array<Record<string, unknown>> = [];
    for (const line of rawLines) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith('{')) {
        continue;
      }
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          results.push(parsed as Record<string, unknown>);
        }
      } catch {
        // Safely ignore incomplete half-written JSON lines at EOF
      }
    }
    return results;
  } catch {
    return [];
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close failure
      }
    }
  }
}
