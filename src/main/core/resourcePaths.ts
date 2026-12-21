import path from 'node:path';

/**
 * Resolves a file inside `resources/...` across both local dev/test runs
 * and `@electron/packager` `--asar --asar.unpack` builds.
 */
export function resolveUnpackedPath(segments: string[], appPathOverride?: string): string {
  const base = appPathOverride ?? path.resolve(__dirname, '..', '..', '..');
  const normalized = path.normalize(base);
  const asarMarker = `${path.sep}app.asar`;
  const idx = normalized.toLowerCase().indexOf(asarMarker.toLowerCase());
  if (idx !== -1) {
    const prefix = normalized.slice(0, idx);
    return path.join(prefix, 'app.asar.unpacked', 'resources', ...segments);
  }
  return path.join(normalized, 'resources', ...segments);
}
