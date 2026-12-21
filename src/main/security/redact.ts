const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)([^@\s/]+)(@)/gi, '$1[REDACTED]$3'],
  [/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]'],
  [/\bsk-ant-[A-Za-z0-9_-]{14,}\b/g, '[REDACTED]'],
  [/\bsk-[A-Za-z0-9_-]{14,}\b/g, '[REDACTED]'],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED]'],
  [/\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g, '[REDACTED]'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]'],
  [/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[REDACTED]'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, '[REDACTED]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED]'],
  [
    /\b([A-Za-z0-9_.-]*?(?:api[_-]?key|token|secret|password|passwd))(['"]?\s*[:=]\s*)(['"]?)[^\s'",;}\]]{6,}\3/gi,
    '$1$2[REDACTED]',
  ],
];

export function redactSecrets(input: string, maxLength = 240): string {
  if (!input) {
    return '';
  }
  let sanitized = input.replace(/\r?\n+/g, ' ').replace(/\s+/g, ' ').trim();
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    sanitized = sanitized.replace(pattern, replacement);
  }
  if (sanitized.length > maxLength) {
    return `${sanitized.slice(0, maxLength - 1)}…`;
  }
  return sanitized;
}
